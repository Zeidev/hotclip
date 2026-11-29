import { describe, expect, it } from "vitest";
import { chooseAlignPlan } from "../align-choice";

const base = {
  preciseWanted: true,
  paraformerCompatible: true,
  alreadyParaformer: false,
  whisperConfigured: false,
};

describe("chooseAlignPlan", () => {
  it("uses Paraformer for Chinese/English text", () => {
    expect(chooseAlignPlan(base)).toEqual({ kind: "paraformer" });
  });

  it("uses the whisper.cpp batch for other scripts when it is configured", () => {
    expect(chooseAlignPlan({ ...base, paraformerCompatible: false, whisperConfigured: true })).toEqual({
      kind: "batch",
    });
  });

  it("keeps estimated times and names the missing aligner when whisper.cpp is unconfigured", () => {
    expect(chooseAlignPlan({ ...base, paraformerCompatible: false })).toEqual({
      kind: "none",
      reason: "no-aligner",
    });
  });

  it("skips when alignment was not requested or the transcript already has Paraformer times", () => {
    expect(chooseAlignPlan({ ...base, preciseWanted: false })).toEqual({ kind: "skip" });
    expect(chooseAlignPlan({ ...base, alreadyParaformer: true })).toEqual({ kind: "skip" });
    // Already-Paraformer wins over the text check: nothing left to re-align.
    expect(
      chooseAlignPlan({ ...base, alreadyParaformer: true, paraformerCompatible: false, whisperConfigured: true })
    ).toEqual({ kind: "skip" });
  });
});
