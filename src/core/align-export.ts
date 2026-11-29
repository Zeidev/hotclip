/**
 * Export-time forced alignment (whisper.cpp).
 *
 * Why this exists: an SRT-imported transcript carries cue-level times only, so
 * `rebuildWords` spreads each cue's words evenly across its span and every word
 * time is "estimated". The jump cut then sees no real gaps (intra-cue gaps are
 * exactly 0), cut points land inside words, and captions drift against the
 * audio. Aligning the clip's own audio against the already-known text fixes the
 * times without touching a single character of the text.
 *
 * Shape of the work:
 *  - a clip may be several pieces (stitched); only a piece's own audio contains
 *    its words, so each piece is an independent alignment span;
 *  - each cue inside that piece is its own span too, because every window's
 *    audio is concatenated into one WAV: the pause between two cues is not in
 *    the decoder's audio at all, and a clip-wide window lets the sentence before
 *    the pause stretch over it (see planAlignSpans). Span = cue ∩ piece ∩ clip,
 *    and fitToSpan holds each cue's words inside it;
 *  - whisper.cpp pays a large fixed startup per process (about 25 s on a Pascal
 *    CUDA build), so spans are batched into one process per prompt-sized chunk
 *    instead of one process per clip or per cue;
 *  - results are cached on disk (align-cache.ts): the same clip gets exported
 *    again and again (variants, re-renders, another cut of the same project) and
 *    alignment is the only export step that costs minutes rather than seconds.
 *
 * Fail-open everywhere. whisper.cpp unconfigured, no LCS match, an implausible
 * time shift, a chunk that threw, or an aborted run all leave the original
 * words in place. Alignment must never fail an export.
 */
import { stat } from "fs/promises";
import { basename } from "path";
import { alignmentCacheKey, readAlignmentCache, writeAlignmentCache } from "./align-cache";
import { createWhisperCppAligner, type AlignTarget } from "./align-whisper-cpp";
import type { ClipAlignmentResult } from "./align";
import { joinWords } from "./transcribe/segment";
import { resolveWhisperCpp, type WhisperCppConfig } from "./transcribe/whisper-cpp";
import type { ClipPiece } from "../shared/pieces";
import { summarizeTimingQuality } from "../shared/transcript-quality";
import type { TranscriptWord } from "../shared/api-types";

/** Same budget whisper-cli itself slices `--prompt` to (see transcribe/whisper-cpp.ts). */
export const ALIGN_PROMPT_CHARS = 800;
/** One whisper run never decodes more than this much concatenated cue audio. */
export const ALIGN_CHUNK_MAX_SEC = 150;
/** …nor more than this many spans (keep the token→span assignment cheap). */
export const ALIGN_CHUNK_MAX_TARGETS = 20;
/** Total source audio one export may spend on alignment. */
export const ALIGN_MAX_AUDIO_SEC = 900;
/** A word may not move further than this from its estimated time, or the run is discarded. */
export const ALIGN_OUTLIER_SEC = 5;
/** A clip with fewer words / less audio than this is not worth a decoder pass. */
const ALIGN_MIN_WORDS = 3;
const ALIGN_MIN_SPAN_SEC = 1.5;
/** A cue window smaller than this gets no decode of its own (its words stay estimated). */
const ALIGN_MIN_CUE_SEC = 0.5;
/** A word whose clamped span collapses below this becomes an interpolated sliver. */
export const ALIGN_MIN_WORD_SEC = 0.05;
/** The overlap the subtitle lint tolerates before it calls a pair an error. */
export const ALIGN_OVERLAP_SEC = 0.05;
/** Narrowest sliver a word the window squeezed out may still occupy. */
const ALIGN_HOLE_MIN_SEC = 0.001;

/** One subtitle cue's own span in the source file. */
export interface AlignCueSpan {
  startSec: number;
  endSec: number;
}

/** One clip's alignment request; mirrors the export clip spec's own fields. */
export interface ExportAlignTarget {
  id: number;
  startSec: number;
  endSec: number;
  pieces?: ClipPiece[];
  words: TranscriptWord[];
  /**
   * The transcript's cue spans (imported subtitles are cue-level: every word
   * time inside a cue is estimated). Each overlapping cue becomes its own decode
   * window — see planAlignSpans for why a clip-wide window is not enough.
   * Omit when the transcript already carries per-word times.
   */
  cues?: readonly AlignCueSpan[];
}

/** Why a clip kept its estimated word times. */
export type AlignSkipReason =
  | "too-short"
  | "budget"
  | "no-match"
  | "rejected"
  | "failed";

export interface BatchAlignOutcome {
  words: Map<number, ClipAlignmentResult | null>;
  /** Which aligner produced these timings (receipt evidence). */
  engine: string;
  skipped: Map<number, AlignSkipReason>;
  /** whisper.cpp processes actually started (0 = everything came from cache). */
  runs: number;
}

export type ExportAlignBatch = (filePath: string, targets: ExportAlignTarget[]) => Promise<BatchAlignOutcome>;

interface AlignSpan {
  clipId: number;
  /** Stable numeric id handed to the aligner. */
  key: number;
  startSec: number;
  endSec: number;
  words: TranscriptWord[];
  /** Cache filename for this span; filled in by the batch (null = file unknown). */
  cacheKey?: string | null;
}

/**
 * Split every clip into its contiguous alignment spans and drop the ones too
 * small to be worth decoding. Pure; `skipped` collects the reasons.
 *
 * A span is one decode window: cue ∩ piece ∩ clip. The cue part is not
 * cosmetic — the aligner concatenates every window's audio into a single WAV,
 * so the pause that separates two cues does not exist in the audio the decoder
 * hears. whisper.cpp takes a word's end from the NEXT token's start, so a
 * clip-wide window hands the pause to the sentence before it and the jump cut
 * loses the only silences it can cut on (measured: five real pauses over 0.6 s
 * became zero). With one window per cue the damage is bounded by the cue, and
 * fitToSpan holds every word inside it.
 */
export function planAlignSpans(targets: readonly ExportAlignTarget[], skipped?: Map<number, AlignSkipReason>): AlignSpan[] {
  const out: AlignSpan[] = [];
  let key = 0;
  for (const target of targets) {
    if (target.words.length < ALIGN_MIN_WORDS || target.endSec - target.startSec < ALIGN_MIN_SPAN_SEC) {
      skipped?.set(target.id, "too-short");
      continue;
    }
    const pieces = target.pieces && target.pieces.length > 1
      ? [...target.pieces].sort((a, b) => a.startSec - b.startSec)
      : [{ startSec: target.startSec, endSec: target.endSec }];
    // One window per cue; a clip-wide fallback for transcripts whose words
    // already have real times.
    const windows: readonly AlignCueSpan[] = target.cues && target.cues.length > 0
      ? target.cues
      : [{ startSec: target.startSec, endSec: target.endSec }];
    let placed = false;
    for (const window of windows) {
      for (const piece of pieces) {
        const startSec = Math.max(window.startSec, piece.startSec, target.startSec);
        const endSec = Math.min(window.endSec, piece.endSec, target.endSec);
        if (endSec - startSec < ALIGN_MIN_CUE_SEC) continue;
        const words = target.words
          .filter((w) => {
            const mid = (w.startSec + w.endSec) / 2;
            return mid >= startSec && mid <= endSec;
          })
          .sort((a, b) => a.startSec - b.startSec);
        if (words.length === 0) continue;
        out.push({ clipId: target.id, key: key++, startSec, endSec, words });
        placed = true;
      }
    }
    if (!placed) skipped?.set(target.id, "too-short");
  }
  return out;
}

/**
 * Fit one window's refined words into the window: same words, same order, every
 * time inside the cue (bar the millisecond a squeezed sliver may poke past it)
 * and none of them overlapping.
 *
 * Why each rule exists (all measured on real exports):
 *  - Window: the decoder's word ends run to the next token's start, so a
 *    window's last word otherwise stretches over the pause that follows it (or
 *    over the seam to the next concatenated cue) and reports speech where the
 *    audio is silent.
 *  - Monotonic, non-overlapping: the decoder gets this wrong on hard words
 *    ("başlamaya" ran 0.8 s past the start of "gerek"), and the subtitle lint
 *    calls every such pair an error — an export then reports status "error"
 *    over twelve timing complaints.
 *  - Kept words stay put; the rest are interpolated between their neighbours.
 *    Refusing a whole cue because one word could not be placed cost a measured
 *    40% of the aligned words (86 → 52 of 102) while still leaving the other
 *    words' real times on the table. Interpolated words are labelled
 *    "interpolated", so the receipt and the lint still say which times are not
 *    measured.
 *  - A word the window squeezed out gets a narrow sliver instead of taking the
 *    cue down with it. This is not hypothetical: an imported cue's declared end
 *    runs short of the speech it holds (measured: "…gelmem şu anda." spills
 *    0.9 s past its cue), so the cue's own tail is *outside* the window and the
 *    naively fitted words have no room left at all.
 *
 * Pure; returns words index-for-index with `refined`, or null when the lists do
 * not map onto each other.
 */
export function fitToSpan(
  original: readonly TranscriptWord[],
  refined: readonly TranscriptWord[],
  startSec: number,
  endSec: number
): TranscriptWord[] | null {
  if (refined.length !== original.length) return null;
  const n = refined.length;
  const slots: Array<{ start: number; end: number } | null> = new Array(n).fill(null);

  // 1) Place every word the decoder timed, in order, strictly without overlap.
  //    A word that cannot be placed at all becomes a hole.
  let previous = -1;
  let previousEnd = startSec;
  for (let i = 0; i < n; i++) {
    let start = Math.max(refined[i].startSec, startSec);
    let end = Math.min(Math.max(refined[i].endSec, start + ALIGN_MIN_WORD_SEC), endSec);
    if (end - start < ALIGN_MIN_WORD_SEC) continue;
    if (previous >= 0 && previousEnd > start) {
      // The decoder overlapped this word with the one before it. Shortening the
      // earlier word keeps this one's real start — and a real start is what the
      // cut points and the captions are built on, so it wins even when the
      // earlier word is left with nothing but a sliver. Only a true inversion
      // (this word starting before the previous one's start) is pushed forward.
      if (start > slots[previous]!.start) {
        slots[previous]!.end = start;
        previousEnd = start;
      } else {
        start = previousEnd;
        end = Math.min(Math.max(refined[i].endSec, start + ALIGN_MIN_WORD_SEC), endSec);
        if (end - start < ALIGN_MIN_WORD_SEC) continue;
      }
    }
    slots[i] = { start, end };
    previous = i;
    previousEnd = end;
  }

  // 2) Fill the holes between the neighbours that were placed: equal slices of
  //    the room left over, floored at a sliver and capped so a squeezed run
  //    cannot manufacture an overlap the subtitle lint calls an error.
  const interpolated = new Set<number>();
  for (let i = 0; i < n; ) {
    if (slots[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && !slots[j]) j++;
    const from = i > 0 ? slots[i - 1]!.end : startSec;
    const to = j < n ? slots[j]!.start : endSec;
    const holes = j - i;
    const room = Math.max(0, to - from);
    const width = Math.max(room / holes, Math.min(ALIGN_HOLE_MIN_SEC, (room + ALIGN_OVERLAP_SEC) / holes));
    for (let k = 0; k < holes; k++) {
      const start = from + k * width;
      slots[i + k] = { start, end: start + width };
      interpolated.add(i + k);
    }
    i = j;
  }

  return refined.map((word, i) => {
    const slot = slots[i]!;
    const timingSource = interpolated.has(i) ? ("interpolated" as const) : word.timingSource;
    if (slot.start === word.startSec && slot.end === word.endSec) return word;
    return { ...word, startSec: slot.start, endSec: slot.end, timingSource };
  });
}

/**
 * Batch spans into one whisper.cpp process each: the decoder's prompt is the
 * known text and is sliced to ALIGN_PROMPT_CHARS, so a chunk's text must fit
 * inside that budget or its tail cues would decode unhinted. Pure.
 */
export function groupAlignSpans(spans: readonly AlignSpan[]): AlignSpan[][] {
  const chunks: AlignSpan[][] = [];
  let current: AlignSpan[] = [];
  let chars = 0;
  let sec = 0;
  for (const span of spans) {
    const text = joinWords(span.words).length + 1;
    const spanSec = span.endSec - span.startSec;
    const full =
      current.length >= ALIGN_CHUNK_MAX_TARGETS ||
      chars + text > ALIGN_PROMPT_CHARS ||
      sec + spanSec > ALIGN_CHUNK_MAX_SEC;
    if (current.length > 0 && full) {
      chunks.push(current);
      current = [];
      chars = 0;
      sec = 0;
    }
    current.push(span);
    chars += text;
    sec += spanSec;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Accept a refined word list only if it is the same words in the same order and
 * no word jumped implausibly far. Pure — the guard that keeps a hallucinated or
 * mis-assigned decode from silently rewriting a clip's timeline.
 *
 * A word fitToSpan had to interpolate is exempt from the jump check: its time is
 * not a decode, it is where the words that *were* decoded left room for it, and
 * in a long cue that can sit seconds away from the estimate it replaced. Judging
 * it as a decode would throw away the whole cue's real times — the exact loss
 * fitToSpan interpolates to avoid. Text and order are still checked for it.
 */
export function alignmentLooksSafe(
  original: readonly TranscriptWord[],
  refined: readonly TranscriptWord[]
): boolean {
  if (refined.length !== original.length) return false;
  for (let i = 0; i < refined.length; i++) {
    const word = refined[i];
    if (word.text !== original[i].text) return false;
    if (!Number.isFinite(word.startSec) || !Number.isFinite(word.endSec) || word.endSec <= word.startSec) return false;
    if (word.timingSource === "interpolated") continue;
    if (
      Math.abs(word.startSec - original[i].startSec) > ALIGN_OUTLIER_SEC ||
      Math.abs(word.endSec - original[i].endSec) > ALIGN_OUTLIER_SEC
    ) {
      return false;
    }
  }
  return true;
}

export interface ExportAlignerOptions {
  /** Where aligned word times are cached; omit to disable the cache. */
  cacheDir?: string;
  signal?: AbortSignal;
  /** Overall fraction of the alignment work (0..1), for the export progress bar. */
  onProgress?: (fraction: number) => void;
  /** Defaults to the configured whisper.cpp; pass null to force the caller's fallback. */
  config?: WhisperCppConfig | null;
}

/** Binary + model + model file identity: a swapped model must not replay timings. */
async function modelIdentity(config: WhisperCppConfig): Promise<string> {
  const model = await stat(config.model).catch(() => null);
  return `${basename(config.binary)}|${basename(config.model)}|${model?.size ?? 0}|${Math.round(model?.mtimeMs ?? 0)}|${config.noGpu ? "cpu" : "gpu"}`;
}

/**
 * Build the export pre-pass aligner, or null when whisper.cpp is not wired up
 * (the caller then falls back to the Paraformer aligner or to no alignment).
 */
export function createExportAligner(options: ExportAlignerOptions = {}): ExportAlignBatch | null {
  const config = options.config === undefined ? resolveWhisperCpp() : options.config;
  if (!config) return null;

  // The aligner's own progress is per whisper run; the batch spreads it over
  // the chunks it queued, so the export bar moves once instead of resetting.
  let chunkIndex = 0;
  let chunkCount = 1;
  const align = createWhisperCppAligner(options.signal, config, (fraction) => {
    options.onProgress?.((chunkIndex + fraction) / chunkCount);
  });
  if (!align) return null;

  return async (filePath, targets) => {
    options.signal?.throwIfAborted();
    const outcome: BatchAlignOutcome = { words: new Map(), engine: "whisper-cpp", skipped: new Map(), runs: 0 };
    const spans = planAlignSpans(targets, outcome.skipped);
    if (spans.length === 0) return outcome;

    const file = await stat(filePath).catch(() => null);
    const identity = file ? await modelIdentity(config) : null;
    const cacheDir = file && identity ? options.cacheDir : undefined;

    // 1) Replay whatever is already on disk; only the misses cost a decoder run.
    const refinedByKey = new Map<number, ClipAlignmentResult>();
    const pending: AlignSpan[] = [];
    for (const span of spans) {
      const key = cacheDir && file && identity
        ? alignmentCacheKey({
            filePath,
            sizeBytes: file.size,
            mtimeMs: file.mtimeMs,
            modelIdentity: identity,
            startSec: span.startSec,
            endSec: span.endSec,
            words: span.words,
          })
        : null;
      const cached = key && cacheDir ? await readAlignmentCache(cacheDir, key) : undefined;
      if (cached && alignmentLooksSafe(span.words, cached.words)) {
        refinedByKey.set(span.key, cached);
        continue;
      }
      span.cacheKey = key;
      pending.push(span);
    }

    // 2) Spend the audio budget in clip order, so a huge export still aligns its first clips.
    const spending: AlignSpan[] = [];
    let budget = ALIGN_MAX_AUDIO_SEC;
    for (const span of pending) {
      const spanSec = span.endSec - span.startSec;
      if (spanSec > budget) {
        outcome.skipped.set(span.clipId, "budget");
        continue;
      }
      budget -= spanSec;
      spending.push(span);
    }

    const chunks = groupAlignSpans(spending);
    chunkCount = Math.max(1, chunks.length);
    for (let i = 0; i < chunks.length; i++) {
      options.signal?.throwIfAborted();
      chunkIndex = i;
      const chunk = chunks[i];
      const alignTargets: AlignTarget[] = chunk.map((span) => ({
        id: span.key,
        startSec: span.startSec,
        endSec: span.endSec,
        words: span.words,
      }));
      let decoded: Map<number, ClipAlignmentResult | null>;
      try {
        decoded = await align(filePath, alignTargets);
      } catch (error) {
        if (options.signal?.aborted) throw error;
        console.error("precise align chunk failed, keeping estimated word times:", error);
        for (const span of chunk) outcome.skipped.set(span.clipId, "failed");
        options.onProgress?.((i + 1) / chunkCount);
        continue;
      }
      outcome.runs++;
      for (const span of chunk) {
        const raw = decoded.get(span.key) ?? null;
        if (!raw || raw.words.length === 0) {
          outcome.skipped.set(span.clipId, "no-match");
          continue;
        }
        const fitted = fitToSpan(span.words, raw.words, span.startSec, span.endSec);
        if (!fitted || !alignmentLooksSafe(span.words, fitted)) {
          outcome.skipped.set(span.clipId, "rejected");
          continue;
        }
        const kept: ClipAlignmentResult = { words: fitted, report: raw.report };
        refinedByKey.set(span.key, kept);
        if (cacheDir && span.cacheKey) await writeAlignmentCache(cacheDir, span.cacheKey, kept);
      }
      options.onProgress?.((i + 1) / chunkCount);
    }

    // 3) Fold the spans back into whole clips, word by word, so a piece that
    //    failed keeps its estimated times while its neighbours get real ones.
    const byClip = new Map<number, AlignSpan[]>();
    for (const span of spans) {
      const list = byClip.get(span.clipId);
      if (list) list.push(span);
      else byClip.set(span.clipId, [span]);
    }
    for (const target of targets) {
      if (outcome.skipped.has(target.id) && !byClip.has(target.id)) continue;
      const clipSpans = byClip.get(target.id);
      if (!clipSpans) continue;
      const replaced = new Map<TranscriptWord, TranscriptWord>();
      let units = 0;
      let matchedUnits = 0;
      for (const span of clipSpans) {
        const refined = refinedByKey.get(span.key);
        if (!refined) continue;
        for (let i = 0; i < span.words.length; i++) replaced.set(span.words[i], refined.words[i]);
        units += span.words.length;
        matchedUnits += refined.report.matchedFrac * span.words.length;
      }
      if (replaced.size === 0) continue;
      const words = target.words.map((word) => replaced.get(word) ?? word);
      // Counts come from the merged list, not from the per-cue reports: a word
      // the clamp sent back to its estimated time is not an aligned word, and
      // the receipt must not claim it is.
      const timing = summarizeTimingQuality(words);
      outcome.words.set(target.id, {
        words,
        report: {
          matchedFrac: units > 0 ? matchedUnits / units : 0,
          alignedWords: timing.sourceCounts.aligned ?? 0,
          interpolatedWords: timing.sourceCounts.interpolated ?? 0,
          uncertainSpans: timing.uncertainSpans,
        },
      });
      outcome.skipped.delete(target.id);
    }
    return outcome;
  };
}
