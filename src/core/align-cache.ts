/**
 * Persistent forced-alignment cache.
 *
 * Alignment is the only step in an export that costs minutes instead of
 * seconds (one whisper.cpp pass per prompt-sized chunk), and its result is
 * pure: same source file + same window + same words + same model ⇒ same word
 * times. Re-exporting a clip, exporting a variant of it, or cutting another
 * clip from the same project must not pay for it again.
 *
 * Key = file identity (path, size, mtime) + model identity + window + a hash of
 * the words' own text (a hand-edited transcript must miss) + a format version.
 * Everything is best-effort: a cache fault must never fail an export.
 */
import { mkdir, readFile, writeFile } from "fs/promises";
import { join } from "path";
import type { TranscriptWord } from "../shared/api-types";
import type { ClipAlignmentResult } from "./align";
import { pruneCache } from "./transcribe/cache";

/** Bump when the cached shape or the accepted-timing policy changes. */
export const ALIGN_CACHE_VERSION = 4;
/**
 * Cap the cache directory; oldest entries are pruned on write. An entry is one
 * decode window and windows are subtitle cues, so a single clip can add dozens
 * (a 46 s clip carried 21) — the cap has to be sized in cues, not clips.
 */
const MAX_ALIGN_CACHE_ENTRIES = 5000;

/** FNV-1a over a string → base36. */
function fnv(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

export interface AlignmentCacheInput {
  filePath: string;
  sizeBytes: number;
  mtimeMs: number;
  /** Binary + model + model file size/mtime — a swapped model must miss. */
  modelIdentity: string;
  startSec: number;
  endSec: number;
  /** The words the aligner was asked to time; only their text matters. */
  words: readonly Pick<TranscriptWord, "text">[];
}

/** Deterministic cache filename for one (file version, window, words, model). Pure. */
export function alignmentCacheKey(input: AlignmentCacheInput): string {
  const wordsHash = fnv(input.words.map((w) => w.text).join("\u0001"));
  const from = Math.round(input.startSec * 100);
  const to = Math.round(input.endSec * 100);
  return [
    fnv(input.filePath),
    input.sizeBytes,
    Math.round(input.mtimeMs),
    fnv(input.modelIdentity),
    from,
    to,
    wordsHash,
    `v${ALIGN_CACHE_VERSION}`,
  ].join("_") + ".json";
}

/** Cached alignment for this exact file+window+words+model, or undefined. */
export async function readAlignmentCache(dir: string, key: string): Promise<ClipAlignmentResult | undefined> {
  try {
    const parsed = JSON.parse(await readFile(join(dir, key), "utf8")) as ClipAlignmentResult;
    if (parsed && Array.isArray(parsed.words) && parsed.words.length > 0 && parsed.report) return parsed;
  } catch {
    /* miss / unreadable / bad JSON → realign */
  }
  return undefined;
}

/** Store one clip's alignment; best-effort, prunes afterwards. */
export async function writeAlignmentCache(dir: string, key: string, value: ClipAlignmentResult): Promise<void> {
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, key), JSON.stringify(value), "utf8");
    await pruneCache(dir, MAX_ALIGN_CACHE_ENTRIES);
  } catch {
    /* best-effort: never block an export */
  }
}