/**
 * Pick the aligner for one export.
 *
 * Paraformer's integrated timestamps only cover Chinese/English text; for any
 * other script the batch whisper.cpp aligner is the only path, and when it is
 * not configured the honest outcome is to keep the estimated word times and
 * say why — not to run Paraformer over text it cannot match.
 */
export type AlignPlan =
  | { kind: "batch" }
  | { kind: "paraformer" }
  | { kind: "none"; reason: "no-aligner" }
  | { kind: "skip" };

export interface AlignPlanInput {
  /** The user asked for precise alignment and the export has words to fix. */
  preciseWanted: boolean;
  /** The transcript text is Chinese/English (see paraformerSupportsText). */
  paraformerCompatible: boolean;
  /** The main transcript already came from Paraformer, so its times are exact. */
  alreadyParaformer: boolean;
  /** whisper.cpp resolved a binary + model. */
  whisperConfigured: boolean;
}

/** Pure: the aligner choice is testable without Electron, ffmpeg or models. */
export function chooseAlignPlan(input: AlignPlanInput): AlignPlan {
  if (!input.preciseWanted || input.alreadyParaformer) return { kind: "skip" };
  if (input.paraformerCompatible) return { kind: "paraformer" };
  return input.whisperConfigured ? { kind: "batch" } : { kind: "none", reason: "no-aligner" };
}
