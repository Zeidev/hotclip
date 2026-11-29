import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
  alignmentCacheKey,
  ALIGN_CACHE_VERSION,
  readAlignmentCache,
  writeAlignmentCache,
} from "../align-cache";
import type { ClipAlignmentResult } from "../align";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "hotclip-align-cache-"));
  dirs.push(dir);
  return dir;
}

const aligned: ClipAlignmentResult = {
  words: [{ text: "merhaba", startSec: 1, endSec: 1.4, timingSource: "aligned" }],
  report: { matchedFrac: 1, alignedWords: 1, interpolatedWords: 0, uncertainSpans: [] },
};

const base = {
  filePath: "D:/video/stream.mp4",
  sizeBytes: 1234,
  mtimeMs: 1_700_000_000_000,
  modelIdentity: "whisper-cli.exe|ggml-large-v3.bin|3000000|1700000000000|gpu",
  startSec: 10599.3,
  endSec: 10646,
  words: [{ text: "merhaba" }, { text: "dünya" }],
};

describe("alignmentCacheKey", () => {
  it("is stable for the same file, window, words and model", () => {
    expect(alignmentCacheKey(base)).toBe(alignmentCacheKey({ ...base, words: [...base.words] }));
    expect(alignmentCacheKey(base)).toContain(`v${ALIGN_CACHE_VERSION}`);
  });

  it("misses when the source file changed", () => {
    expect(alignmentCacheKey(base)).not.toBe(alignmentCacheKey({ ...base, mtimeMs: base.mtimeMs + 1 }));
    expect(alignmentCacheKey(base)).not.toBe(alignmentCacheKey({ ...base, sizeBytes: base.sizeBytes + 1 }));
  });

  it("misses when the window moved", () => {
    expect(alignmentCacheKey(base)).not.toBe(alignmentCacheKey({ ...base, startSec: base.startSec + 0.5 }));
  });

  it("misses when a word was edited or swapped", () => {
    expect(alignmentCacheKey(base)).not.toBe(
      alignmentCacheKey({ ...base, words: [{ text: "merhaba" }, { text: "dunya" }] })
    );
    // Order matters: the same words in another order are a different cue list.
    expect(alignmentCacheKey(base)).not.toBe(alignmentCacheKey({ ...base, words: [...base.words].reverse() }));
  });

  it("misses when the model changed", () => {
    expect(alignmentCacheKey(base)).not.toBe(alignmentCacheKey({ ...base, modelIdentity: "whisper-cli.exe|turbo.bin|1|1|gpu" }));
  });
});

describe("alignment cache storage", () => {
  it("round-trips a result and creates the cache directory on first write", async () => {
    const dir = join(await tempDir(), "nested");
    await writeAlignmentCache(dir, "clip.json", aligned);
    await expect(readAlignmentCache(dir, "clip.json")).resolves.toEqual(aligned);
  });

  it("misses on unreadable, malformed or empty entries instead of failing the export", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "bad.json"), "{not json", "utf8");
    await writeFile(join(dir, "empty.json"), JSON.stringify({ words: [], report: aligned.report }), "utf8");

    await expect(readAlignmentCache(dir, "bad.json")).resolves.toBeUndefined();
    await expect(readAlignmentCache(dir, "empty.json")).resolves.toBeUndefined();
    await expect(readAlignmentCache(dir, "missing.json")).resolves.toBeUndefined();
  });

  it("never throws when the cache location cannot be written", async () => {
    const dir = await tempDir();
    const file = join(dir, "not-a-directory");
    await writeFile(file, "x", "utf8");

    await expect(writeAlignmentCache(file, "clip.json", aligned)).resolves.toBeUndefined();
  });
});
