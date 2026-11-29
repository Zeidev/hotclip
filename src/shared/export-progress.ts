import type { ExportProgressEvent } from "./api-types";

/** Completion is confirmed by the export result, not an encoder reaching EOF. */
export function exportProgressPercent(progress: ExportProgressEvent | null): number {
  if (!progress || !Number.isFinite(progress.total) || progress.total <= 0) return 0;
  const fraction = Number.isFinite(progress.fraction) ? Math.max(0, Math.min(1, progress.fraction!)) : 0;
  const completed = progress.stage === "cutting" ? progress.current - 1 + fraction : progress.current;
  if (!Number.isFinite(completed)) return 0;
  return Math.min(99, Math.max(0, Math.round(completed / progress.total * 100)));
}

/**
 * Progress of a preparation step that reports its own decoder fraction
 * (currently only alignment). 0..1, or null when this event has none. The main
 * bar keeps counting whole clips, so this is rendered as the stage's own
 * percent instead of being folded into the clip count (which would make the bar
 * jump backwards when cutting starts).
 */
export function preparationFraction(progress: ExportProgressEvent | null): number | null {
  if (!progress || progress.stage !== "preparing" || progress.preparation !== "aligning") return null;
  if (!Number.isFinite(progress.fraction)) return null;
  return Math.max(0, Math.min(1, progress.fraction!));
}
