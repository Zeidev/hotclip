import { mkdir, readFile, rm } from "fs/promises";
import { join } from "path";
import { afterAll, describe, expect, it } from "vitest";
import { runFfmpeg } from "../cut";
import { exportClips, type ExportBatchAlignTarget } from "../export";
import type { TranscriptWord } from "../../shared/api-types";

/**
 * Real ffmpeg export, fake aligner: proves the batch pre-pass runs once for an
 * original + its variants, that its words reach every variant, and that a
 * missing aligner is reported instead of silently keeping estimates.
 *
 * Scratch lives under the workspace (not os.tmpdir()) because Windows temp ACLs
 * block ffmpeg output in this environment; `.test-tmp/` is gitignored.
 */
const root = join(process.cwd(), ".test-tmp", `align-export-${process.pid}`);

async function makeSource(path: string): Promise<void> {
  await runFfmpeg([
    "-hide_banner", "-y",
    "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:duration=1.6",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.6",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path,
  ]);
}

const words: TranscriptWord[] = [
  { text: "merhaba", startSec: 0.1, endSec: 0.4, timingSource: "estimated" },
  { text: "dünya", startSec: 0.4, endSec: 0.8, timingSource: "estimated" },
  { text: "nasılsın", startSec: 0.8, endSec: 1.2, timingSource: "estimated" },
];

const shift = (list: TranscriptWord[], by: number): TranscriptWord[] =>
  list.map((word) => ({ ...word, startSec: word.startSec + by, endSec: word.endSec + by }));

interface ClipRow {
  id: number;
  render: {
    preciseAligned: boolean;
    alignEngine?: string | null;
    alignSkipped?: string;
    alignment?: { matchedFrac: number } | null;
  } | null;
}

async function readClips(outDir: string): Promise<ClipRow[]> {
  const parsed = JSON.parse(await readFile(join(outDir, "clips.json"), "utf8")) as { clips: ClipRow[] };
  return parsed.clips;
}

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("export-time batch alignment", () => {
  it("aligns an original once and gives its variants the same timings", async () => {
    await mkdir(root, { recursive: true });
    const source = join(root, "source.mp4");
    const outDir = join(root, "batch-out");
    await makeSource(source);

    const calls: ExportBatchAlignTarget[][] = [];
    const results = await exportClips(
      source,
      [
        { id: 1, title: "original", startSec: 0, endSec: 1.4, words },
        { id: 2, title: "variant", startSec: 0, endSec: 1.4, words, variantOf: 1, variant: 2 },
      ],
      outDir,
      {
        vertical: false,
        qa: false,
        alignCues: [
          { startSec: 0, endSec: 0.7 },
          { startSec: 0.7, endSec: 1.4 },
        ],
        alignWordsBatch: async (_file, targets) => {
          calls.push(targets);
          return {
            engine: "whisper-cpp",
            runs: 1,
            skipped: new Map(),
            words: new Map(
              targets.map((target) => [
                target.id,
                {
                  words: shift(target.words, 0.05),
                  report: { matchedFrac: 0.5, alignedWords: target.words.length, interpolatedWords: 0, uncertainSpans: [] },
                },
              ])
            ),
          };
        },
      }
    );

    expect(results.map((clip) => clip.id)).toEqual([1, 2]);
    // Variants reuse the original's alignment: one target, not two.
    expect(calls).toHaveLength(1);
    expect(calls[0].map((target) => target.id)).toEqual([1]);
    // Cue windows are passed through so each sentence decodes on its own audio.
    expect(calls[0][0].cues).toHaveLength(2);

    const rows = await readClips(outDir);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.render?.preciseAligned).toBe(true);
      expect(row.render?.alignEngine).toBe("whisper-cpp");
      expect(row.render?.alignSkipped).toBeUndefined();
      expect(row.render?.alignment?.matchedFrac).toBe(0.5);
    }
  }, 60_000);

  it("records why no aligner ran instead of silently keeping estimates", async () => {
    await mkdir(root, { recursive: true });
    const source = join(root, "skip-source.mp4");
    const outDir = join(root, "skip-out");
    await makeSource(source);

    await exportClips(source, [{ id: 7, title: "no aligner", startSec: 0, endSec: 1.4, words }], outDir, {
      vertical: false,
      qa: false,
      alignSkipReason: "no-aligner",
    });

    const [row] = await readClips(outDir);
    expect(row.render?.preciseAligned).toBe(false);
    expect(row.render?.alignSkipped).toBe("no-aligner");
    expect(row.render?.alignEngine).toBeNull();
  }, 60_000);
});
