import { describe, expect, it } from "vitest";
import {
  ALIGN_CHUNK_MAX_TARGETS,
  ALIGN_OUTLIER_SEC,
  ALIGN_PROMPT_CHARS,
  alignmentLooksSafe,
  clampToSpan,
  groupAlignSpans,
  planAlignSpans,
  type AlignSkipReason,
  type ExportAlignTarget,
} from "../align-export";
import type { TranscriptWord } from "../../shared/api-types";

const word = (text: string, startSec: number, endSec: number): TranscriptWord => ({ text, startSec, endSec });

/** N evenly spread words inside [from, to). */
function words(from: number, to: number, n: number): TranscriptWord[] {
  const step = (to - from) / n;
  return Array.from({ length: n }, (_, i) => word(`w${i}`, from + i * step, from + (i + 1) * step));
}

function target(over: Partial<ExportAlignTarget> & { id: number }): ExportAlignTarget {
  return { startSec: 0, endSec: 10, words: [], ...over };
}

describe("planAlignSpans", () => {
  it("gives a single span for a plain clip", () => {
    const spans = planAlignSpans([target({ id: 7, startSec: 100, endSec: 110, words: words(100, 110, 6) })]);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ clipId: 7, startSec: 100, endSec: 110 });
    expect(spans[0].words).toHaveLength(6);
  });

  it("splits a stitched clip per piece and assigns words by midpoint", () => {
    const targetWords = [...words(10, 13, 3), ...words(50, 53, 3)];
    const spans = planAlignSpans([
      target({ id: 1, startSec: 10, endSec: 53, pieces: [{ startSec: 10, endSec: 13 }, { startSec: 50, endSec: 53 }], words: targetWords }),
    ]);
    expect(spans).toHaveLength(2);
    expect(spans.map((s) => s.words.length)).toEqual([3, 3]);
    // Placeholder gap audio is never asked for: spans stay inside their piece.
    expect(spans.map((s) => `${s.startSec}-${s.endSec}`)).toEqual(["10-13", "50-53"]);
  });

  it("gives every cue its own window, so a pause between two cues stays in the audio", () => {
    const spans = planAlignSpans([
      target({
        id: 2,
        startSec: 10,
        endSec: 20,
        cues: [{ startSec: 10, endSec: 12 }, { startSec: 12, endSec: 17 }, { startSec: 17, endSec: 20 }],
        words: words(10, 20, 10),
      }),
    ]);
    expect(spans.map((s) => `${s.startSec}-${s.endSec}`)).toEqual(["10-12", "12-17", "17-20"]);
    expect(spans.map((s) => s.words.length)).toEqual([2, 5, 3]);
    expect(spans.flatMap((s) => s.words).map((w) => w.text)).toEqual(words(10, 20, 10).map((w) => w.text));
  });

  it("clips a cue window to the piece it falls in", () => {
    const spans = planAlignSpans([
      target({
        id: 3,
        startSec: 10,
        endSec: 20,
        pieces: [{ startSec: 10, endSec: 13 }, { startSec: 15, endSec: 20 }],
        cues: [{ startSec: 12, endSec: 17 }],
        words: words(10, 20, 10),
      }),
    ]);
    expect(spans.map((s) => `${s.startSec}-${s.endSec}`)).toEqual(["12-13", "15-17"]);
    expect(spans.map((s) => s.words.length)).toEqual([1, 2]);
  });

  it("leaves a cue too short to decode on its estimated times", () => {
    const spans = planAlignSpans([
      target({
        id: 4,
        startSec: 10,
        endSec: 20,
        cues: [{ startSec: 10, endSec: 12 }, { startSec: 13.5, endSec: 13.9 }, { startSec: 14, endSec: 20 }],
        words: words(10, 20, 10),
      }),
    ]);
    expect(spans.map((s) => `${s.startSec}-${s.endSec}`)).toEqual(["10-12", "14-20"]);
  });

  it("keeps the alignable piece when the other is too short", () => {
    const skipped = new Map<number, AlignSkipReason>();
    const spans = planAlignSpans([
      target({
        id: 5,
        startSec: 10,
        endSec: 51,
        pieces: [{ startSec: 10, endSec: 10.3 }, { startSec: 50, endSec: 52 }],
        words: [word("a", 10.1, 10.3), word("b", 10.3, 10.5), ...words(50, 51, 4)],
      }),
    ], skipped);
    expect(spans).toHaveLength(1);
    expect(spans[0].startSec).toBe(50);
    expect(skipped.size).toBe(0);
  });

  it("reports a clip with too few words instead of aligning it", () => {
    const skipped = new Map<number, AlignSkipReason>();
    const spans = planAlignSpans([target({ id: 9, words: [word("hi", 1, 1.4), word("there", 1.4, 1.9)] })], skipped);
    expect(spans).toEqual([]);
    expect(skipped.get(9)).toBe("too-short");
  });

  it("reports a clip too short for one decode", () => {
    const skipped = new Map<number, AlignSkipReason>();
    const spans = planAlignSpans([target({ id: 8, startSec: 0, endSec: 1, words: words(0, 1, 4) })], skipped);
    expect(spans).toEqual([]);
    expect(skipped.get(8)).toBe("too-short");
  });
});

describe("clampToSpan", () => {
  const original = [word("merhaba", 10, 10.5), word("dünya", 10.5, 11)];

  it("cuts a word the decoder stretched over the pause that follows the cue", () => {
    const refined = [word("merhaba", 10.1, 10.6), word("dünya", 10.6, 16)];
    const fitted = clampToSpan(original, refined, 10, 11);
    expect(fitted[1]).toMatchObject({ text: "dünya", startSec: 10.6, endSec: 11 });
    expect(fitted[0]).toEqual(refined[0]);
  });

  it("cuts a word the decoder pulled before the cue", () => {
    const fitted = clampToSpan(original, [word("merhaba", 8, 10.2), word("dünya", 10.2, 10.9)], 10, 11);
    expect(fitted[0]).toMatchObject({ startSec: 10, endSec: 10.2 });
  });

  it("keeps the estimated time when nothing of the word fits the window", () => {
    const fitted = clampToSpan(original, [word("merhaba", 10.1, 10.6), word("dünya", 12, 12.4)], 10, 11);
    expect(fitted[1]).toEqual(original[1]);
  });

  it("leaves words already inside their window untouched", () => {
    const refined = [word("merhaba", 10, 10.5), word("dünya", 10.5, 11)];
    expect(clampToSpan(original, refined, 10, 11)).toEqual(refined);
  });
});

describe("groupAlignSpans", () => {
  const span = (key: number, chars: number, sec: number) => ({
    clipId: key,
    key,
    startSec: 0,
    endSec: sec,
    // One word whose text length sets the prompt budget it consumes.
    words: [word("x".repeat(chars), 0, sec)],
  });

  it("breaks a chunk when the text would outrun whisper's prompt budget", () => {
    const half = Math.floor(ALIGN_PROMPT_CHARS / 2);
    const chunks = groupAlignSpans([span(0, half, 10), span(1, half, 10), span(2, half, 10)]);
    expect(chunks.map((c) => c.map((s) => s.key))).toEqual([[0], [1], [2]]);
  });

  it("keeps a single oversized span in a chunk of its own", () => {
    const chunks = groupAlignSpans([span(0, ALIGN_PROMPT_CHARS * 2, 10)]);
    expect(chunks).toHaveLength(1);
  });

  it("caps how many spans ride one whisper process", () => {
    const many = Array.from({ length: ALIGN_CHUNK_MAX_TARGETS + 2 }, (_, i) => span(i, 4, 1));
    expect(groupAlignSpans(many)).toHaveLength(2);
  });
});

describe("alignmentLooksSafe", () => {
  const original = [word("merhaba", 10, 10.5), word("dünya", 10.5, 11)];

  it("accepts the same words shifted to their real times", () => {
    expect(alignmentLooksSafe(original, [word("merhaba", 10.2, 10.6), word("dünya", 10.7, 11.3)])).toBe(true);
  });

  it("refuses a decoder that rewrote the text or the word count", () => {
    expect(alignmentLooksSafe(original, [word("meraba", 10, 10.5), word("dünya", 10.5, 11)])).toBe(false);
    expect(alignmentLooksSafe(original, [word("merhaba", 10, 11)])).toBe(false);
  });

  it("refuses an implausible jump", () => {
    const far = original.map((w) => word(w.text, w.startSec + ALIGN_OUTLIER_SEC + 1, w.endSec + ALIGN_OUTLIER_SEC + 1));
    expect(alignmentLooksSafe(original, far)).toBe(false);
  });

  it("refuses zero-length or non-finite times", () => {
    expect(alignmentLooksSafe(original, [word("merhaba", 10, 10), word("dünya", 10.5, 11)])).toBe(false);
    expect(alignmentLooksSafe(original, [word("merhaba", Number.NaN, 10.5), word("dünya", 10.5, 11)])).toBe(false);
  });
});
