import { describe, expect, it } from "vitest";
import {
  ALIGN_CHUNK_MAX_TARGETS,
  ALIGN_OUTLIER_SEC,
  ALIGN_PROMPT_CHARS,
  alignmentLooksSafe,
  fitToSpan,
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

describe("fitToSpan", () => {
  const original = [word("merhaba", 10, 10.5), word("dünya", 10.5, 11)];

  it("cuts a word the decoder stretched over the pause that follows the cue", () => {
    const refined = [word("merhaba", 10.1, 10.6), word("dünya", 10.6, 16)];
    const fitted = fitToSpan(original, refined, 10, 11);
    expect(fitted?.[1]).toMatchObject({ text: "dünya", startSec: 10.6, endSec: 11 });
    expect(fitted?.[0]).toEqual(refined[0]);
  });

  it("cuts a word the decoder pulled before the cue", () => {
    const fitted = fitToSpan(original, [word("merhaba", 8, 10.2), word("dünya", 10.2, 10.9)], 10, 11);
    expect(fitted?.[0]).toMatchObject({ startSec: 10, endSec: 10.2 });
  });

  it("trims a word the decoder overlapped with the next one", () => {
    // "başlamaya" ran 0.8 s past the start of "gerek" in a real decode.
    const refined = [word("başlamaya", 10.68, 11.5), word("gerek", 10.7, 10.94)];
    const fitted = fitToSpan([word("başlamaya", 10.5, 11), word("gerek", 11, 11.5)], refined, 10, 12);
    // "gerek" keeps its real start; the earlier word is cut back to it.
    expect(fitted?.[0]).toMatchObject({ startSec: 10.68, endSec: 10.7 });
    expect(fitted?.[1]).toEqual(refined[1]);
  });

  it("keeps the order when the decoder put a word before its predecessor", () => {
    // The two decodes contradict each other; the earlier word's span wins and
    // the later word is pushed after it rather than the cue being thrown away.
    const fitted = fitToSpan(original, [word("merhaba", 10.4, 10.8), word("dünya", 10.2, 10.9)], 10, 11);
    expect(fitted?.[0]).toEqual(word("merhaba", 10.4, 10.8));
    expect(fitted?.[1]).toMatchObject({ text: "dünya", startSec: 10.8, endSec: 10.9 });
  });

  it("interpolates a word the decoder put outside its window", () => {
    const fitted = fitToSpan(original, [word("merhaba", 10.1, 10.6), word("dünya", 12, 12.4)], 10, 11);
    expect(fitted?.[0]).toEqual(word("merhaba", 10.1, 10.6));
    expect(fitted?.[1]).toMatchObject({ text: "dünya", startSec: 10.6, endSec: 11, timingSource: "interpolated" });
  });

  it("gives the tail of an under-declared cue the room that is left", () => {
    // Real shape: the cue's own text runs past the cue's declared end, so the
    // last words fall outside the window and only a sliver of room remains.
    const original = [word("bir", 10, 10.5), word("iki", 10.5, 11), word("üç", 11, 11.5), word("dört", 11.5, 12)];
    const refined = [word("bir", 10.1, 10.5), word("iki", 10.5, 10.9), word("üç", 11.2, 11.4), word("dört", 11.4, 11.6)];
    const fitted = fitToSpan(original, refined, 10, 11);
    expect(fitted?.slice(2)).toEqual([
      { ...original[2], startSec: 10.9, endSec: 10.95, timingSource: "interpolated" },
      { ...original[3], startSec: 10.95, endSec: 11, timingSource: "interpolated" },
    ]);
  });

  it("places a squeezed word as a sliver rather than dropping the cue", () => {
    const three = [word("bir", 10, 10.4), word("iki", 10.4, 10.8), word("üç", 10.8, 11)];
    const outside = [word("bir", 20, 20.4), word("iki", 20.4, 20.8), word("üç", 20.8, 21)];
    const fitted = fitToSpan(three, outside, 10, 10.1);
    expect(fitted?.map((w) => w.timingSource)).toEqual(["interpolated", "interpolated", "interpolated"]);
    expect(fitted?.[0].startSec).toBe(10);
    expect(fitted?.[2].endSec).toBeCloseTo(10.1, 3);
    expect(fitted?.every((w) => w.endSec > w.startSec)).toBe(true);
  });

  it("still places a word when the window has no room left at all", () => {
    // The lint tolerates 0.05 s of overlap; a millisecond sliver stays inside it.
    const fitted = fitToSpan(original, [word("merhaba", 10, 11), word("dünya", 20, 21)], 10, 11);
    expect(fitted?.[0]).toEqual(word("merhaba", 10, 11));
    expect(fitted?.[1]).toMatchObject({ startSec: 11, timingSource: "interpolated" });
    expect(fitted![1].endSec - fitted![1].startSec).toBeCloseTo(0.001, 4);
  });

  it("refuses a word list of a different length", () => {
    expect(fitToSpan(original, [word("merhaba", 10, 11)], 10, 11)).toBeNull();
  });

  it("leaves words already inside their window untouched", () => {
    const refined = [word("merhaba", 10, 10.5), word("dünya", 10.5, 11)];
    expect(fitToSpan(original, refined, 10, 11)).toEqual(refined);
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

  it("does not judge an interpolated word by its distance from the estimate", () => {
    const far = { ...word("dünya", 20, 21), timingSource: "interpolated" as const };
    expect(alignmentLooksSafe(original, [word("merhaba", 10.2, 10.6), far])).toBe(true);
  });
});
