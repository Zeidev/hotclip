import { describe, expect, it } from "vitest";
import { exportProgressPercent, preparationFraction } from "../export-progress";
import { exportNeedsTranscript } from "../export-transcript";
import type { ExportProgressEvent } from "../api-types";

const event = (over: Partial<ExportProgressEvent>): ExportProgressEvent => ({
  current: 0,
  total: 1,
  clipId: 1,
  stage: "cutting",
  ...over,
});

describe("truthful export progress", () => {
  it("does not invent encoding progress during preparation or report completion before delivery", () => {
    const event = { current: 1, total: 2, clipId: 1 };
    expect(exportProgressPercent(null)).toBe(0);
    expect(exportProgressPercent({ ...event, current: 0, stage: "preparing" })).toBe(0);
    expect(exportProgressPercent({ ...event, stage: "cutting" })).toBe(0);
    expect(exportProgressPercent({ ...event, stage: "cutting", fraction: 0.5 })).toBe(25);
    expect(exportProgressPercent({ ...event, stage: "done" })).toBe(50);
    expect(exportProgressPercent({ ...event, current: 2, stage: "finalizing" })).toBe(99);
    expect(exportProgressPercent({ ...event, total: 0, stage: "done" })).toBe(0);
  });

  it("reports the alignment decoder fraction as a stage-local 0-1 value", () => {
    expect(
      preparationFraction(event({ stage: "preparing", preparation: "aligning", fraction: 0.42 }))
    ).toBeCloseTo(0.42);
    expect(
      preparationFraction(event({ stage: "preparing", preparation: "aligning", fraction: 1.7 }))
    ).toBe(1);
    expect(
      preparationFraction(event({ stage: "preparing", preparation: "aligning", fraction: -0.2 }))
    ).toBe(0);
  });

  it("has no preparation fraction when the stage reports none", () => {
    expect(preparationFraction(null)).toBeNull();
    expect(preparationFraction(event({ stage: "cutting", fraction: 0.5 }))).toBeNull();
    expect(preparationFraction(event({ stage: "preparing", preparation: "media" }))).toBeNull();
    expect(preparationFraction(event({ stage: "preparing", preparation: "aligning" }))).toBeNull();
    expect(
      preparationFraction(event({ stage: "preparing", preparation: "aligning", fraction: Number.NaN }))
    ).toBeNull();
  });

  it("retains word timing for sidecar-only captions and speech muting", () => {
    expect(exportNeedsTranscript({ captionStyle: "none", subtitleFile: true })).toBe(true);
    expect(exportNeedsTranscript({ captionStyle: "none", muteTerms: ["private"] })).toBe(true);
    expect(exportNeedsTranscript({ captionStyle: "none", subtitleFile: false })).toBe(false);
  });
});
