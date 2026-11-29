import { mkdtemp, readdir, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../align-whisper-cpp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../align-whisper-cpp")>();
  return { ...actual, createWhisperCppAligner: vi.fn() };
});

import { createWhisperCppAligner, type AlignTarget } from "../align-whisper-cpp";
import { createExportAligner, type ExportAlignTarget } from "../align-export";
import type { ClipAlignmentResult } from "../align";
import type { WhisperCppConfig } from "../transcribe/whisper-cpp";
import type { TranscriptWord } from "../../shared/api-types";

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const word = (text: string, startSec: number, endSec: number): TranscriptWord => ({
  text,
  startSec,
  endSec,
  timingSource: "estimated",
});

/** N evenly spread words inside [from, to). */
function wordsAt(from: number, to: number, n = 3): TranscriptWord[] {
  const step = (to - from) / n;
  return Array.from({ length: n }, (_, i) => word(`w${i}`, from + i * step, from + (i + 1) * step));
}

function target(id: number, over: Partial<ExportAlignTarget> = {}): ExportAlignTarget {
  return {
    id,
    startSec: 0,
    endSec: 10,
    words: [word("a", 0.1, 0.3), word("b", 0.3, 0.5), word("c", 0.5, 0.7)],
    ...over,
  };
}

/** A decoder answer that moved every word 50 ms later, as real alignment would. */
function aligned(list: readonly TranscriptWord[], shiftBy = 0.05, matchedFrac = 1): ClipAlignmentResult {
  return {
    words: list.map((w) => ({ ...w, startSec: w.startSec + shiftBy, endSec: w.endSec + shiftBy, timingSource: "aligned" })),
    report: { matchedFrac, alignedWords: list.length, interpolatedWords: 0, uncertainSpans: [] },
  };
}

async function fixture(): Promise<{ dir: string; source: string; config: WhisperCppConfig }> {
  const dir = await mkdtemp(join(tmpdir(), "hotclip-align-batch-"));
  dirs.push(dir);
  const source = join(dir, "source.mp4");
  await writeFile(source, Buffer.alloc(2048));
  const model = join(dir, "ggml-large-v3.bin");
  await writeFile(model, Buffer.alloc(1024));
  return { dir, source, config: { binary: join(dir, "whisper-cli.exe"), model } };
}

/** Wire the mocked decoder to a per-span answer; returns the spy. */
function decodeWith(answer: (span: AlignTarget) => ClipAlignmentResult | null) {
  const aligner = vi.fn(async (_file: string, spans: AlignTarget[]) => {
    const out = new Map<number, ClipAlignmentResult | null>();
    for (const span of spans) out.set(span.id, answer(span));
    return out;
  });
  vi.mocked(createWhisperCppAligner).mockReturnValue(aligner);
  return aligner;
}

describe("createExportAligner", () => {
  it("refines word times, then replays them from the cache without another decoder run", async () => {
    const { dir, source, config } = await fixture();
    const aligner = decodeWith((span) => aligned(span.words));

    const first = await createExportAligner({ cacheDir: dir, config })!(source, [target(1)]);
    expect(first.engine).toBe("whisper-cpp");
    expect(first.runs).toBe(1);
    expect(first.skipped.size).toBe(0);
    const refined = first.words.get(1);
    expect(refined?.words.map((w) => Number(w.startSec.toFixed(2)))).toEqual([0.15, 0.35, 0.55]);
    expect(refined?.report.matchedFrac).toBe(1);
    expect(aligner).toHaveBeenCalledTimes(1);
    expect((await readdir(dir)).filter((name) => name.endsWith(".json"))).toHaveLength(1);

    const replay = await createExportAligner({ cacheDir: dir, config })!(source, [target(1)]);
    expect(replay.runs).toBe(0);
    expect(aligner).toHaveBeenCalledTimes(1);
    expect(replay.words.get(1)?.words.map((w) => Number(w.startSec.toFixed(2)))).toEqual([0.15, 0.35, 0.55]);
  });

  it("ignores a cached result that no longer looks plausible for these words", async () => {
    const { dir, source, config } = await fixture();
    const aligner = decodeWith((span) => aligned(span.words));

    await createExportAligner({ cacheDir: dir, config })!(source, [target(1)]);
    const [cacheFile] = (await readdir(dir)).filter((name) => name.endsWith(".json"));
    const cached = JSON.parse(await readFile(join(dir, cacheFile), "utf8")) as ClipAlignmentResult;
    // Same text, but 6 s away: outside ALIGN_OUTLIER_SEC, so the cache must miss.
    await writeFile(
      join(dir, cacheFile),
      JSON.stringify({ ...cached, words: aligned(cached.words, 6).words }),
      "utf8"
    );

    await createExportAligner({ cacheDir: dir, config })!(source, [target(1)]);
    expect(aligner).toHaveBeenCalledTimes(2);
  });

  it("spends the audio budget in clip order and skips what does not fit", async () => {
    const { dir, source, config } = await fixture();
    const aligner = decodeWith((span) => aligned(span.words));
    const batch = createExportAligner({ cacheDir: dir, config })!;

    const outcome = await batch(source, [
      target(1, { startSec: 0, endSec: 500 }),
      target(2, { startSec: 0, endSec: 500 }),
    ]);

    // 900 s budget: the first 500 s clip runs, the second cannot fit in 400 s.
    expect(aligner).toHaveBeenCalledTimes(1);
    expect(aligner.mock.calls[0][1].map((span) => span.id)).toEqual([0]);
    expect(outcome.skipped.get(2)).toBe("budget");
    expect(outcome.words.has(2)).toBe(false);
    expect(outcome.words.has(1)).toBe(true);
  });

  it("keeps estimates and reports a failed run instead of failing the export", async () => {
    const { dir, source, config } = await fixture();
    vi.mocked(createWhisperCppAligner).mockReturnValue(
      vi.fn(async () => {
        throw new Error("decoder crashed");
      })
    );
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    const outcome = await createExportAligner({ cacheDir: dir, config })!(source, [target(1)]);

    expect(outcome.runs).toBe(0);
    expect(outcome.skipped.get(1)).toBe("failed");
    expect(outcome.words.has(1)).toBe(false);
    expect(errors).toHaveBeenCalledOnce();
  });

  it("folds a partial success back word by word and clears the skip", async () => {
    const { dir, source, config } = await fixture();
    decodeWith((span) => (span.startSec === 0 ? aligned(span.words) : null));
    const batch = createExportAligner({ cacheDir: dir, config })!;

    const outcome = await batch(source, [
      target(1, {
        startSec: 0,
        endSec: 10,
        cues: [
          { startSec: 0, endSec: 5 },
          { startSec: 5, endSec: 10 },
        ],
        words: wordsAt(0, 10, 6),
      }),
    ]);

    const merged = outcome.words.get(1);
    expect(merged).toBeDefined();
    // First cue moved 50 ms later; second cue keeps its estimated times.
    expect(merged!.words.slice(0, 3).map((w) => Number(w.startSec.toFixed(2)))).toEqual([0.05, 1.72, 3.38]);
    expect(merged!.words.slice(3).map((w) => Number(w.startSec.toFixed(2)))).toEqual([5, 6.67, 8.33]);
    // Only the first cue's three words are claimed as aligned; the failed cue
    // stays uncertain instead of being counted as a match.
    expect(merged!.report.alignedWords).toBe(3);
    expect(outcome.skipped.has(1)).toBe(false);
  });

  it("decodes every span in one run and reports the decoder's own progress", async () => {
    const { dir, source, config } = await fixture();
    let reportFraction: ((fraction: number) => void) | undefined;
    vi.mocked(createWhisperCppAligner).mockImplementation((_signal, _config, onFraction) => {
      reportFraction = onFraction;
      return async (_file, spans) => {
        onFraction?.(0.5);
        const out = new Map<number, ClipAlignmentResult | null>();
        for (const span of spans) out.set(span.id, aligned(span.words));
        return out;
      };
    });

    const seen: number[] = [];
    const targets = Array.from({ length: 21 }, (_, i) => target(i + 1, { startSec: 0, endSec: 5 }));
    const outcome = await createExportAligner({ cacheDir: dir, config, onProgress: (fraction) => seen.push(fraction) })!(
      source,
      targets
    );

    // 21 spans, one decoder process — never one chunk per 20 targets.
    expect(createWhisperCppAligner).toHaveBeenCalledTimes(1);
    expect(outcome.runs).toBe(1);
    expect(seen).toEqual([0.5, 1]);
    expect(reportFraction).toBeTypeOf("function");
  });

  it("hands the transcript's language to the decoder and to the cache identity", async () => {
    const { dir, source, config } = await fixture();
    const aligner = decodeWith((span) => aligned(span.words));
    const batch = createExportAligner({ cacheDir: dir, config, language: "tr" })!;
    // Only the target language itself reaches the decoder; the cache key it
    // wrote must not be replayed once the language changes.
    expect(createWhisperCppAligner).toHaveBeenCalledWith(undefined, config, expect.any(Function), "tr");

    await batch(source, [target(1)]);
    expect(aligner).toHaveBeenCalledTimes(1);

    const replay = await createExportAligner({ cacheDir: dir, config, language: "tr" })!(source, [target(1)]);
    expect(replay.runs).toBe(0);
    expect(aligner).toHaveBeenCalledTimes(1);

    const other = await createExportAligner({ cacheDir: dir, config, language: "en" })!(source, [target(1)]);
    expect(other.runs).toBe(1);
    expect(aligner).toHaveBeenCalledTimes(2);
  });
});
