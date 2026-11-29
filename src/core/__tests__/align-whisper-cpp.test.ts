import { describe, it, expect } from "vitest";
import { createWhisperCppAligner, planAlignExtraction, type AlignTarget } from "../align-whisper-cpp";

const target = (id: number, startSec: number, endSec: number): AlignTarget => ({ id, startSec, endSec, words: [] });

/** The `-ss`/`-t` pairs, so the grouping reads in one assertion. */
const seeks = (args: string[]): string[] =>
  args.flatMap((arg, i) => (arg === "-ss" ? [`${args[i + 1]} → ${args[i + 3]}`] : []));

const filterOf = (args: string[]): string => args[args.indexOf("-filter_complex") + 1];

describe("whisper.cpp forced aligner", () => {
  it("is unavailable when whisper.cpp is not wired up", () => {
    expect(createWhisperCppAligner(undefined, null)).toBeNull();
  });

  it("does not touch the model for an empty word list", async () => {
    const align = createWhisperCppAligner(undefined, { binary: "/nope/whisper-cli", model: "/nope/ggml.bin" });
    expect(align).not.toBeNull();
    const result = await align!("/nope/media.mp4", [{ id: 1, startSec: 0, endSec: 1, words: [] }]);
    expect(result.get(1)).toBeNull();
  });
});

describe("planAlignExtraction", () => {
  it("seeks once per run of nearby cues and trims each cue apart in that one process", () => {
    // A clip's cues: 10-12 s and 13-15 s, i.e. windows 9.6-12.4 and 12.6-15.4.
    const extraction = planAlignExtraction("in.mp4", "out.wav", [target(1, 10, 12), target(2, 13, 15)]);

    expect(seeks(extraction.args)).toEqual(["9.600 → 5.850"]);
    expect(extraction.args.filter((arg) => arg === "-i")).toHaveLength(1);
    const filter = filterOf(extraction.args);
    // Both trims address input 0, and their times are relative to the seek —
    // which is what asetpts=PTS-STARTPTS in front of the atrim buys.
    expect(filter).toContain("[0:a]asetpts=PTS-STARTPTS,atrim=start=0.000:end=2.800,asetpts=PTS-STARTPTS[w0]");
    expect(filter).toContain("[0:a]asetpts=PTS-STARTPTS,atrim=start=3.000:end=5.800,asetpts=PTS-STARTPTS[w1]");
    expect(filter.endsWith("[w0][w1]concat=n=2:v=0:a=1[out]")).toBe(true);
    expect(extraction.args.slice(-9)).toEqual(["-map", "[out]", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "out.wav"]);
  });

  it("locates every cue in the concatenated audio and keeps its own unpadded span for token assignment", () => {
    const extraction = planAlignExtraction("in.mp4", "out.wav", [target(1, 10, 12), target(2, 13, 15)]);
    const [first, second] = extraction.parts;

    // Padded windows overlap a neighbour; the core span is what a token is
    // matched against, so a boundary token cannot land in the wrong cue.
    expect([first.id, second.id]).toEqual([1, 2]);
    expect(first.fromSec).toBeCloseTo(9.6, 5);
    expect(first.concatSec).toBeCloseTo(0, 5);
    expect(first.durationSec).toBeCloseTo(2.8, 5);
    expect(first.coreSec).toBeCloseTo(0.4, 5);
    expect(first.coreDurationSec).toBeCloseTo(2, 5);
    expect(second.fromSec).toBeCloseTo(12.6, 5);
    expect(second.concatSec).toBeCloseTo(2.8, 5);
    expect(second.coreSec).toBeCloseTo(3.2, 5);
    expect(extraction.durationSec).toBeCloseTo(5.6, 5);
  });

  it("opens a second input when two cues are a real pause apart", () => {
    const extraction = planAlignExtraction("in.mp4", "out.wav", [target(1, 10, 12), target(2, 20, 22)]);

    expect(seeks(extraction.args)).toEqual(["9.600 → 2.850", "19.600 → 2.850"]);
    expect(extraction.args.filter((arg) => arg === "-i")).toHaveLength(2);
    const filter = filterOf(extraction.args);
    expect(filter).toContain("[0:a]");
    expect(filter).toContain("[1:a]");
    expect(filter.endsWith("[w0][w1]concat=n=2:v=0:a=1[out]")).toBe(true);
  });

  it("writes the single cue's trim straight to [out], with no concat in the graph", () => {
    const extraction = planAlignExtraction("in.mp4", "out.wav", [target(1, 10, 12)]);

    expect(extraction.args).toEqual([
      "-hide_banner", "-y",
      "-ss", "9.600", "-t", "2.850", "-i", "in.mp4",
      "-filter_complex", "[0:a]asetpts=PTS-STARTPTS,atrim=start=0.000:end=2.800,asetpts=PTS-STARTPTS[out]",
      "-map", "[out]", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "out.wav",
    ]);
    expect(extraction.parts[0].coreSec).toBeCloseTo(0.4, 5);
  });

  it("clamps the decode padding at the start of the file", () => {
    const extraction = planAlignExtraction("in.mp4", "out.wav", [target(1, 0.1, 1)]);

    expect(extraction.parts[0].fromSec).toBe(0);
    expect(seeks(extraction.args)).toEqual(["0.000 → 1.450"]);
    // 0.1 - 0 = the cue's own start inside the window, not a negative offset.
    expect(extraction.parts[0].coreSec).toBeCloseTo(0.1, 5);
  });

  it("plans nothing for an empty batch", () => {
    expect(planAlignExtraction("in.mp4", "out.wav", [])).toEqual({ args: [], parts: [], durationSec: 0 });
  });
});
