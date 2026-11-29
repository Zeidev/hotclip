/**
 * Forced alignment through whisper.cpp — the transcript is already known
 * (imported subtitles, hand-edited cues), so nothing is transcribed: the cue
 * audio is decoded once and only the returned token timings are used.
 * `refineWordTimings` (character-level LCS) maps those timings onto the
 * existing words and keeps the text untouched.
 *
 * Why batched: whisper.cpp pays a large fixed startup cost per process (about
 * 25 s on a Pascal CUDA build, ~2 s on CPU). Aligning cue-by-cue would pay it
 * once per sentence. Instead every selected cue is cut out, concatenated into
 * one 16 kHz WAV, decoded in a single run, and the token times are mapped back
 * through the segment offsets — one process for the whole calibration batch.
 *
 * Cutting each cue out with its own ffmpeg call is the second cost, and it is
 * the same shape of mistake: on a real 5.8 GB source, 96 per-cue cuts cost
 * 15.8 s against 3.1 s for one cut per run of nearby cues. `planAlignExtraction`
 * seeks once per run of windows and trims them apart inside that one process,
 * so the decoder's input is still the cue windows only — a pause between two
 * cues stays out of the audio, which is what keeps a jump cut able to cut there.
 *
 * Returns null per cue when whisper.cpp is not wired up or the LCS match is too
 * weak; callers keep the original words in that case.
 */
import { execFile } from "child_process";
import { promisify } from "util";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { resolveFfmpegPath } from "./binaries";
import { joinWords } from "./transcribe/segment";
import {
  ALIGN_DECODE_OPTIONS,
  WHISPER_CPP_PROMPT_CHARS,
  resolveWhisperCppAlign,
  runWhisperCpp,
  whisperCppWords,
  type WhisperCppConfig,
} from "./transcribe/whisper-cpp";
import { refineWordTimings, type ClipAlignmentResult } from "./align";
import { summarizeTimingQuality } from "../shared/transcript-quality";
import type { TranscriptWord } from "../shared/api-types";

const execFileAsync = promisify(execFile);
/** Decode margin on both sides so boundary words are complete. */
const ALIGN_PAD_SEC = 0.4;
/**
 * Cue windows closer than this share one ffmpeg seek/decode. A clip's cues sit
 * a pause apart, so this decodes each clip's audio once instead of once per
 * cue; measured on a real 5.8 GB source, 96 per-cue calls cost 15.8 s against
 * 3.1 s for 12 clip spans. Two clips that happen to be adjacent may merge — the
 * output is identical either way, only the audio skipped between windows grows.
 */
export const ALIGN_EXTRACT_GROUP_GAP_SEC = 2;
/** Slack on a group's `-t`, so `-t` never truncates the last atrim end. */
const ALIGN_EXTRACT_SLACK_SEC = 0.05;
/**
 * LCS match floor for accepting an aligned cue. Lower than the Paraformer/Qwen
 * aligners on purpose: whisper.cpp re-spells hard words ("Eczacı" → "Ecacı"),
 * and a 0.5 floor rejected half of an otherwise perfectly timed Turkish cue
 * batch. 0.35 still refuses cues the decoder missed entirely.
 */
export const WHISPER_CPP_MIN_MATCH_FRAC = 0.35;

export interface AlignTarget {
  id: number;
  startSec: number;
  endSec: number;
  words: TranscriptWord[];
}

export type WhisperCppAligner = (
  filePath: string,
  targets: AlignTarget[]
) => Promise<Map<number, ClipAlignmentResult | null>>;

/**
 * One cue window placed in the concatenated decode WAV: `concatSec` is where its
 * audio starts, `coreSec`/`coreDurationSec` its own span without the decode
 * padding (token assignment uses those — padded windows of neighbouring cues
 * overlap, and a strict overlap lets a boundary token land in the wrong cue).
 */
export interface AlignPart {
  id: number;
  concatSec: number;
  durationSec: number;
  coreSec: number;
  coreDurationSec: number;
  fromSec: number;
}

export interface AlignExtraction {
  /** ffmpeg argv (without the binary) that writes the concatenated WAV. */
  args: string[];
  /** Where each cue's audio landed, in input order. */
  parts: AlignPart[];
  /** Length of the concatenated audio, in seconds. */
  durationSec: number;
}

/**
 * Build the one ffmpeg call that cuts every cue window out of `filePath` and
 * concatenates them into a single 16 kHz mono WAV at `outPath`.
 *
 * Windows within `ALIGN_EXTRACT_GROUP_GAP_SEC` of each other become one input
 * (`-ss`/`-t` before `-i`, so the seek is cheap and no more of the file is
 * decoded than the run covers), and each window is then trimmed out of that
 * input with `atrim` inside the same process. `asetpts=PTS-STARTPTS` before the
 * `atrim` makes the trim times relative to the input's first frame whatever the
 * demuxer hands over after an input seek.
 *
 * Pure: the same targets always produce the same argv, and the caller can place
 * its own binary in front of it.
 */
export function planAlignExtraction(filePath: string, outPath: string, targets: readonly AlignTarget[]): AlignExtraction {
  interface Window { target: AlignTarget; from: number; to: number }
  const windows: Window[] = targets.map((target) => {
    const from = Math.max(0, target.startSec - ALIGN_PAD_SEC);
    // A window is never shorter than 0.2 s, exactly as the per-cue cut was.
    const to = Math.max(from + 0.2, target.endSec + ALIGN_PAD_SEC);
    return { target, from, to };
  });

  // Nothing to cut: an empty argv, so a caller that forgot the check cannot
  // spawn an ffmpeg with neither input nor output.
  if (windows.length === 0) return { args: [], parts: [], durationSec: 0 };

  const runs: Window[][] = [];
  for (const window of windows) {
    const current = runs.at(-1);
    const previous = current?.at(-1);
    if (!current || !previous || window.from - previous.to > ALIGN_EXTRACT_GROUP_GAP_SEC) runs.push([window]);
    else current.push(window);
  }

  const args: string[] = ["-hide_banner", "-y"];
  const graph: string[] = [];
  const labels: string[] = [];
  const parts: AlignPart[] = [];
  let concatSec = 0;
  const single = windows.length === 1;
  runs.forEach((run, index) => {
    const runStart = run[0].from;
    const runEnd = Math.max(...run.map((window) => window.to));
    args.push("-ss", runStart.toFixed(3), "-t", (runEnd - runStart + ALIGN_EXTRACT_SLACK_SEC).toFixed(3), "-i", filePath);
    for (const window of run) {
      // The search index is the first audio stream, like ffmpeg's own default
      // pick for the single-stream recordings this path sees.
      const label = single ? "out" : `w${parts.length}`;
      const from = window.from - runStart;
      const to = window.to - runStart;
      graph.push(`[${index}:a]asetpts=PTS-STARTPTS,atrim=start=${from.toFixed(3)}:end=${to.toFixed(3)},asetpts=PTS-STARTPTS[${label}]`);
      labels.push(`[${label}]`);
      const durationSec = window.to - window.from;
      parts.push({
        id: window.target.id,
        concatSec,
        durationSec,
        coreSec: concatSec + (window.target.startSec - window.from),
        coreDurationSec: Math.max(0.1, window.target.endSec - window.target.startSec),
        fromSec: window.from,
      });
      concatSec += durationSec;
    }
  });
  const filter = single
    ? graph[0]
    : `${graph.join(";")};${labels.join("")}concat=n=${labels.length}:v=0:a=1[out]`;
  args.push("-filter_complex", filter, "-map", "[out]", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", outPath);
  return { args, parts, durationSec: concatSec };
}

export function createWhisperCppAligner(
  signal?: AbortSignal,
  config: WhisperCppConfig | null = resolveWhisperCppAlign(),
  /** Decoder progress of the current call's single whisper run (0..1). */
  onFraction?: (fraction: number) => void,
  /** Language hint for the decode (`-l`); undefined = let the model detect it. */
  language?: string
): WhisperCppAligner | null {
  if (!config) return null;

  return async (filePath, targets) => {
    signal?.throwIfAborted();
    const result = new Map<number, ClipAlignmentResult | null>();
    const usable = targets.filter((target) => target.words.length > 0);
    for (const target of targets) if (!target.words.length) result.set(target.id, null);
    if (usable.length === 0) return result;

    const targetById = new Map(usable.map((target) => [target.id, target]));
    const temp = await mkdtemp(join(tmpdir(), "hotclip-align-wcpp-"));
    try {
      const wav = join(temp, "all.wav");
      const extraction = planAlignExtraction(filePath, wav, usable);
      const { parts, durationSec } = extraction;
      if (parts.length === 0) return result;
      signal?.throwIfAborted();
      await execFileAsync(resolveFfmpegPath(), extraction.args, { maxBuffer: 32 * 1024 * 1024, signal });

      // Prompt = the known text. It only steers the decoder; the emitted words
      // are never used, only their timings.
      const prompt = usable.map((target) => joinWords(target.words)).join(" ").slice(0, WHISPER_CPP_PROMPT_CHARS);
      const payload = await runWhisperCpp(config, wav, join(temp, "out"), {
        prompt,
        language,
        signal,
        maxContext: 0,
        onFraction,
        ...ALIGN_DECODE_OPTIONS,
      });
      const { words: refs } = whisperCppWords(payload, durationSec);
      if (refs.length === 0) return result;

      // Assign every token to the cue window it belongs to. Distance-based
      // rather than strict range containment: an imported subtitle can be a
      // second or two off, and a strict filter would drop every token of that
      // cue and call it "no match".
      const assigned = new Map<number, TranscriptWord[]>();
      for (const part of parts) assigned.set(part.id, []);
      for (const ref of refs) {
        let best: AlignPart | null = null;
        let bestDistance = Number.POSITIVE_INFINITY;
        for (const part of parts) {
          const start = part.coreSec;
          const end = part.coreSec + part.coreDurationSec;
          const distance = ref.startSec < start ? start - ref.startSec : ref.startSec > end ? ref.startSec - end : 0;
          if (distance < bestDistance) {
            bestDistance = distance;
            best = part;
          }
        }
        if (best) assigned.get(best.id)?.push(ref);
      }

      for (const part of parts) {
        const inPart = assigned.get(part.id) ?? [];
        if (inPart.length === 0) {
          result.set(part.id, null);
          continue;
        }
        const shifted: TranscriptWord[] = inPart.map((ref) => ({
          ...ref,
          startSec: Math.max(0, ref.startSec - part.concatSec + part.fromSec),
          endSec: Math.max(0, ref.endSec - part.concatSec + part.fromSec),
        }));
        const refined = refineWordTimings(targetById.get(part.id)?.words ?? [], shifted);
        if (refined.matchedFrac < WHISPER_CPP_MIN_MATCH_FRAC) {
          result.set(part.id, null);
          continue;
        }
        const timing = summarizeTimingQuality(refined.words);
        result.set(part.id, {
          words: refined.words,
          report: {
            matchedFrac: refined.matchedFrac,
            alignedWords: timing.sourceCounts.aligned ?? 0,
            interpolatedWords: timing.sourceCounts.interpolated ?? 0,
            uncertainSpans: timing.uncertainSpans,
          },
        });
      }
      return result;
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => {});
    }
  };
}