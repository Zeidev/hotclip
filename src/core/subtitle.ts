/**
 * Karaoke caption generation: word-level transcript timestamps → an ASS file
 * with per-word `\k` highlighting, burned into clips via ffmpeg's subtitles
 * filter (libass). Everything here is a pure string builder — unit-testable
 * without ffmpeg; only the caller touches the filesystem.
 */
import type { Transcript, TranscriptWord } from "../shared/api-types";
import type { AppLang } from "../shared/ui-lang";
import { DEFAULT_HIGHLIGHT_HEX, hexToAssColor, hexToAssInline, isValidHex } from "./brand";

export interface AssLayout {
  playResX: number;
  playResY: number;
  fontSize: number;
  /** Distance from the bottom edge to the caption block. */
  marginV: number;
  marginH: number;
  outline: number;
  /** Max visual width units per line (CJK char = 2 units, latin char = 1). */
  maxLineUnits: number;
}

/**
 * 9:16 output — caption baseline lands at ~71% of frame height, inside the
 * 62-72% band that clears every major platform's UI overlays (Douyin/Kuaishou
 * bottom bars, TikTok's taller action zone, Shorts' right rail).
 */
export const VERTICAL_LAYOUT: AssLayout = {
  playResX: 1080,
  playResY: 1920,
  fontSize: 78,
  marginV: 560,
  marginH: 60,
  outline: 4,
  maxLineUnits: 22,
};

/** 16:9 output — classic bottom-center captions. */
export const HORIZONTAL_LAYOUT: AssLayout = {
  playResX: 1920,
  playResY: 1080,
  fontSize: 66,
  marginV: 90,
  marginH: 120,
  outline: 3,
  maxLineUnits: 36,
};

/**
 * The bundled caption fonts (resources/fonts, all OFL).
 * Shipping our own fonts + passing fontsdir to the subtitles filter is the only
 * way to get identical rendering on every machine — fontconfig fallback is a
 * lottery (missing fonts render as tofu boxes on bare Windows installs).
 *
 * Three faces, because one cannot cover both scripts:
 *  - SourceHanSansSC-Bold.otf — CJK. Verified with ffmpeg drawtext (fontfile,
 *    so no fontconfig fallback can mask it): ğ Ğ ş Ş ı all come back as the
 *    same 32.74-ink .notdef box, and İ renders as plain "I". It is Latin-1
 *    only, so Turkish, Czech and Polish text must never use it.
 *  - NotoSans-Bold.ttf — full Latin incl. Latin Extended-A (Turkish ı İ ğ ş
 *    verified present), used for captions.
 *  - Montserrat-ExtraBold.ttf — display face for the title card and the
 *    opening hook: heavy geometric sans, Turkish-complete, the face Turkish
 *    social video is set in. Cards need a face that reads in one glance.
 */
export const BUNDLED_FONT_FAMILY = "Source Han Sans SC";
export const LATIN_FONT_FAMILY = "Noto Sans";
export const DISPLAY_FONT_FAMILY = "Montserrat";

/** CJK ratio at which the CJK face is the right choice (the ASR segment joiner uses the same bar). */
const CJK_FONT_MIN_RATIO = 0.5;

/**
 * Pick the bundled face that actually has the glyphs `text` needs. Takes the
 * text itself, not the clip: a title card and a caption line inside the same
 * ASS can need different faces (the title of a Chinese clip can be Turkish).
 * Empty text gets the Latin face — a wordless clip is no reason to bet on CJK.
 */
export function fontNameForText(text: string): string {
  let cjk = 0;
  let total = 0;
  for (const ch of text) {
    total++;
    if (CJK_RE.test(ch)) cjk++;
  }
  return total > 0 && cjk / total > CJK_FONT_MIN_RATIO ? BUNDLED_FONT_FAMILY : LATIN_FONT_FAMILY;
}

/** Caption face for a clip's words (kept for callers that only have the words). */
export function fontNameForWords(words: readonly TranscriptWord[]): string {
  return fontNameForText(words.map((w) => w.text).join(""));
}

/** Display face for a title/hook: the heavy face on Latin, the CJK face on CJK. */
export function displayFontForText(text: string): string {
  return fontNameForText(text) === LATIN_FONT_FAMILY ? DISPLAY_FONT_FAMILY : BUNDLED_FONT_FAMILY;
}

const CJK_RE = /[぀-ヿ㐀-鿿豈-﫿가-힯]/;

/** Visual width units of a token: CJK chars count double. */
export function widthUnits(text: string): number {
  let units = 0;
  for (const ch of text) units += CJK_RE.test(ch) ? 2 : 1;
  return units;
}

/** Pull the words a clip covers out of the full transcript (by word midpoint). */
export function sliceWords(transcript: Transcript, startSec: number, endSec: number): TranscriptWord[] {
  const out: TranscriptWord[] = [];
  for (const seg of transcript.segments) {
    if (seg.endSec < startSec || seg.startSec > endSec) continue;
    for (const w of seg.words) {
      const mid = (w.startSec + w.endSec) / 2;
      if (mid >= startSec && mid <= endSec) out.push(w);
    }
  }
  return out.sort((a, b) => a.startSec - b.startSec);
}

const HARD_PUNCT_END = /[。.!?！？…]$/;
/**
 * Clause-boundary punctuation (comma / ideographic comma / semicolon / colon).
 * The ASR punctuation model places these at real syntactic pauses, so breaking
 * here is the keyless equivalent of an LLM-inserted semantic [br] — no extra
 * model call, no cloud key, works on every clip. Only fires once the line is
 * substantial (SOFT_BREAK_MIN_FRAC of the width cap) so short clauses still
 * merge into one readable line instead of fragmenting on every comma.
 */
const SOFT_PUNCT_END = /[，,、；;：]$/;
const SOFT_BREAK_MIN_FRAC = 0.5;
/**
 * Structural / aspectual / modal particles a Chinese line may safely end on.
 * When a comma-free clause is longer than the width cap it would otherwise
 * split mid-phrase; backing the break up to the nearest such particle keeps
 * phrases intact ("…十几块的 / 到底…" not "…十几块的到 / 底…"). Keyless stand-in
 * for an LLM semantic break on long clauses; falls back to a width cut when the
 * run has no particle either.
 */
const BREAK_AFTER_PARTICLE = /(的|了|着|过|地|得|吧|呢|吗|啊|嘛|呀)$/;
const LOOKBACK_MIN_FRAC = 0.35;

/**
 * 拉丁文行尾禁忌词(连词/介词/冠词/系动词)。中文有粒子回退,拉丁文没有:
 * 「… geldi ve」这种行尾等于把悬空的 `ve` 甩到下一行开头,读起来像断句错。
 * 只在调用方给了 lang("tr"/"en")时启用——默认路径仍是纯中文粒子规则。
 */
const LATIN_LINE_END_STOP: Record<"tr" | "en", Set<string>> = {
  tr: new Set([
    "ve", "veya", "ya", "ama", "fakat", "ancak", "ki", "çünkü", "eğer", "ise",
    "ile", "için", "gibi", "olarak", "de", "da", "mi", "mı", "mu", "mü",
    "bir", "bu", "şu", "o", "hem", "en", "daha", "ne",
  ]),
  en: new Set([
    "a", "an", "the", "and", "or", "but", "of", "to", "in", "on", "at", "for",
    "with", "from", "as", "is", "are", "was", "were", "be", "that", "this", "it",
  ]),
};

/**
 * 关键词/停用词比对用的小写折叠:比的两侧必须走同一套规则,否则 LLM 写出
 * 的大写专名(「İstanbul」)永远匹配不上 ASR 的小写正文(「istanbul」)——
 * 高亮就这么静默丢掉,不报错也不打日志。土耳其语走 locale 折叠
 * (İ→i、I→ı,与 hook-quality 同一套规则);其余语言保持 toLowerCase(),
 * 英文/中文行为逐字节不变。纯函数,可单测。
 */
export function lowerForLang(text: string, lang: AppLang | undefined): string {
  return lang === "tr" ? text.toLocaleLowerCase("tr") : text.toLowerCase();
}

/** 去掉标点后再比对:ASR 常把逗号粘在词尾(「ve,」)。 */
function foldStopWord(text: string, lang: "tr" | "en"): string {
  const bare = text.replace(/[^\p{L}\p{N}]+/gu, "");
  // 土耳其语折叠:İ→i、I→ı(与 hook-quality 同一套规则)
  return lowerForLang(bare, lang);
}

/**
 * 全大写要按语言走:土耳其语 i→İ、ı→I。JS 默认 toUpperCase 把 i 写成 I
 * (无点),在土耳其语观众眼里就是拼写错误,而 hormozi 风格会把整块字幕全大写。
 */
function upperForLang(text: string, lang: AppLang | undefined): string {
  return lang === "tr" ? text.toLocaleUpperCase("tr") : text.toUpperCase();
}

/** 只有 tr/en 有拉丁文行尾规则;zh 与未指定语言返回 undefined。 */
function latinStopWords(lang: AppLang | undefined): { lang: "tr" | "en"; stop: Set<string> } | undefined {
  if (lang !== "tr" && lang !== "en") return undefined;
  return { lang, stop: LATIN_LINE_END_STOP[lang] };
}

/**
 * 拉丁文的宽度溢出回退:行尾落在连词/介词上就往前退到最近一个「能收尾」
 * 的词,退掉的词整体带到下一行(词本身永不拆开)。行尾本来就合法、或退到
 * 头都不剩像样的行(≥ LOOKBACK_MIN_FRAC)时返回 -1,退回纯宽度切。
 */
function latinBreakIndex(
  line: TranscriptWord[],
  maxLineUnits: number,
  stop: Set<string>,
  lang: "tr" | "en"
): number {
  if (!stop.has(foldStopWord(line[line.length - 1].text, lang))) return -1;
  const min = maxLineUnits * LOOKBACK_MIN_FRAC;
  let prefix = 0;
  // Rendered width includes the spaces the layout inserts between latin tokens.
  const prefixUnits = line.map((wd, i) => {
    if (i > 0 && needsSpaceAfter(line[i - 1].text, wd.text)) prefix += 1;
    return (prefix += widthUnits(wd.text));
  });
  for (let k = line.length - 1; k >= 0; k--) {
    if (prefixUnits[k] < min) break;
    if (!stop.has(foldStopWord(line[k].text, lang))) return k;
  }
  return -1;
}

/**
 * How long a caption line may hold on screen waiting for the next one. A line
 * ends the instant its last word does, which flashes a blank frame between
 * consecutive lines of continuous speech (the default karaoke/keyword styles
 * showed this). Holding until the next line begins removes the flicker — but
 * only across a gap the line grouper did NOT treat as a real pause
 * (≤ GAP_BREAK_SEC); a longer, genuine pause still clears the caption.
 */
export const CAPTION_HOLD_MAX_SEC = 0.8;

/**
 * 拉丁文(非 CJK)每秒可读字符数:汉字一屏一个词位的信息密度远高于拉丁词,
 * 20 CPS 是中文口径——搬到 Türkçe/English 上等于默许一行挤到读不完。
 * 17 是拉丁文的常见可读上限(Netflix 类指南的 17 CPS),土耳其语词更长,
 * 更需要这个上限。`lang` 缺省(未指定语言)仍按 20——CLI/MCP 老路径不变。
 */
const LATIN_READING_CPS: Record<"tr" | "en", number> = { tr: 17, en: 17 };

/**
 * Product defaults for reading speed, not an accuracy/confidence score.
 * `lang` only refines the Latin (non-CJK) branch: the script of the text still
 * wins, so a Chinese line inside a Turkish project keeps the Chinese budget.
 */
export function captionReadingCps(text: string, lang?: AppLang): number {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return 7;
  if (/\p{Script=Han}/u.test(text)) return 9;
  if (/\p{Script=Hangul}/u.test(text)) return 12;
  return lang === "tr" || lang === "en" ? LATIN_READING_CPS[lang] : 20;
}

export function captionReadableChars(text: string): number {
  return Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)).filter((part) => !/^\s+$/u.test(part.segment)).length;
}

export interface CaptionReadabilityOptions {
  readability?: boolean;
  endSec?: number;
  /**
   * 字幕语言(AppLang)。只影响「拉丁文」那一条路径:行尾禁忌词回退
   * (ve/bir/ile… 不落行尾)与拉丁文 CPS 预算。缺省 = 老的中文路径,
   * 输出逐字节不变。
   */
  lang?: AppLang;
  /**
   * Overlap warning floor. Cross-faded jump cuts legitimately overlap captions
   * by the transition length, so the caller raises this when one is in use.
   */
  overlapToleranceSec?: number;
}
export interface PlannedCaptionLine { words: TranscriptWord[]; startSec: number; endSec: number; maxCps: number }

/** Only display events change: speech/karaoke word timestamps remain intact.
 * Short neighboring lines may merge within width, speaker and splice bounds. */
export function planReadableCaptions(
  words: TranscriptWord[],
  maxUnits: number,
  forcedBreaks: number[] = [],
  endSec = Infinity,
  lang?: AppLang,
  keywords: string[] = []
): PlannedCaptionLine[] {
  const breaks = [...forcedBreaks].filter(Number.isFinite).sort((a, b) => a - b);
  const grouped = groupWordsIntoLines(words, maxUnits, breaks, lang, keywords);
  const merged: TranscriptWord[][] = [];
  for (const line of grouped) {
    const previous = merged[merged.length - 1];
    const prevEnd = previous?.[previous.length - 1].endSec;
    const start = line[0].startSec;
    const short = previous && prevEnd - previous[0].startSec < 0.7;
    const sameSpeaker = previous && new Set([...previous, ...line].map((w) => w.speaker ?? -1)).size === 1;
    const crosses = previous && breaks.some((b) => b > previous[0].startSec && b <= start + 1e-6);
    if (short && sameSpeaker && !crosses && start >= prevEnd - 0.001 && start - prevEnd <= 0.25 &&
        lineWidthUnits([...previous, ...line], keywords, lang) <= maxUnits) previous.push(...line);
    else merged.push([...line]);
  }
  return merged.map((line, i) => {
    const startSec = line[0].startSec;
    const lastEnd = line[line.length - 1].endSec;
    const text = line.map((w) => w.text).join("");
    const maxCps = captionReadingCps(text, lang);
    const wanted = Math.max(lastEnd, startSec + 0.7, startSec + captionReadableChars(text) / maxCps);
    const nextStart = merged[i + 1]?.[0].startSec ?? Infinity;
    const splice = breaks.find((b) => b > startSec + 1e-6) ?? Infinity;
    const boundary = Math.min(endSec, nextStart, splice);
    const hold = Math.min(lastEnd + CAPTION_HOLD_MAX_SEC, Math.max(wanted, Math.min(nextStart, lastEnd + 0.2)));
    return { words: line, startSec, endSec: Math.max(startSec, Math.min(hold, boundary)), maxCps };
  });
}

/**
 * On a width-overflow break, find the latest word inside `line` that ends on a
 * particle boundary and still leaves a substantial head (≥ LOOKBACK_MIN_FRAC of
 * the cap). Returns the break-after index, or -1 when no good boundary exists.
 */
function particleBreakIndex(line: TranscriptWord[], maxLineUnits: number): number {
  const min = maxLineUnits * LOOKBACK_MIN_FRAC;
  let prefix = 0;
  // Rendered width includes the spaces the layout inserts between latin tokens.
  const prefixUnits = line.map((wd, i) => {
    if (i > 0 && needsSpaceAfter(line[i - 1].text, wd.text)) prefix += 1;
    return (prefix += widthUnits(wd.text));
  });
  for (let k = line.length - 2; k >= 0; k--) {
    if (prefixUnits[k] >= min && BREAK_AFTER_PARTICLE.test(line[k].text)) return k;
  }
  return -1;
}

/**
 * Break the word stream into caption lines: width cap, silence-gap breaks,
 * sentence-final punctuation breaks, clause-boundary (soft-punctuation) breaks
 * once a line is substantial, and forced breaks (e.g. jump-cut splice points,
 * where the silence that used to separate sentences no longer exists).
 *
 * `lang` selects the wording rule for a width-overflow break: Chinese backs up
 * to the nearest particle, Turkish/English to the nearest word that may end a
 * line. Omitting it keeps the Chinese path exactly as it was.
 */
export function groupWordsIntoLines(
  words: TranscriptWord[],
  maxLineUnits: number,
  forcedBreaks: number[] = [],
  lang?: AppLang,
  keywords: string[] = []
): TranscriptWord[][] {
  const GAP_BREAK_SEC = 0.8;
  const softBreakMin = maxLineUnits * SOFT_BREAK_MIN_FRAC;
  const latinBreak = latinStopWords(lang);
  const lines: TranscriptWord[][] = [];
  let line: TranscriptWord[] = [];
  let units = 0;
  let bi = 0;
  const flush = (): void => {
    if (line.length > 0) lines.push(line);
    line = [];
    units = 0;
  };
  for (const w of words) {
    let forced = false;
    while (bi < forcedBreaks.length && w.startSec >= forcedBreaks[bi] - 1e-6) {
      forced = true;
      bi++;
    }
    const wUnits = keywordScaled(w.text, keywords, lang) ? widthUnits(w.text) * KEYWORD_WIDTH_SCALE : widthUnits(w.text);
    const prev = line[line.length - 1];
    const gapBreak = prev !== undefined && w.startSec - prev.endSec > GAP_BREAK_SEC;
    const speakerBreak = prev !== undefined && prev.speaker !== w.speaker && (prev.speaker !== undefined || w.speaker !== undefined);
    // The renderer inserts a space between latin tokens; it is part of the width.
    const gapUnits = prev !== undefined && needsSpaceAfter(prev.text, w.text) ? 1 : 0;
    const overflow = units + gapUnits + wUnits > maxLineUnits;
    if (line.length > 0 && (forced || overflow || gapBreak || speakerBreak)) {
      // Width-only overflow backs the break up to the nearest particle boundary
      // so a long comma-free clause doesn't split mid-phrase; the trailing words
      // carry onto the next line with `w`. Forced (jump-cut) and silence-gap
      // breaks are real boundaries — honor them exactly, no look-back.
      let carry: TranscriptWord[] = [];
      if (overflow && !forced && !gapBreak && !speakerBreak) {
        // 行内出现汉字就仍走中文粒子回退:语言参数说的是「这条字幕的语言」,
        // 一行里混进中文(引用/人名)不该把中文断行规则丢掉。
        const latin = line.some((t) => CJK_RE.test(t.text)) ? undefined : latinBreak;
        const useLatin = latin !== undefined;
        const k = latin
          ? latinBreakIndex(line, maxLineUnits, latin.stop, latin.lang)
          : particleBreakIndex(line, maxLineUnits);
        if (k >= 0 && k < line.length - 1) {
          const tail = line.slice(k + 1);
          // 拉丁文特有的兜底:退掉的词若和「进来的这个词」一起还是放不下,
          // 下一轮就会把连词单独晾成一行——比行尾留个连词更难看。这种情况
          // 不退,照宽度切(中文粒子路径不受影响,行为不变)。
          const stranded = useLatin &&
            lineWidthUnits(tail, keywords, lang) +
              (tail.length > 0 && needsSpaceAfter(tail[tail.length - 1].text, w.text) ? 1 : 0) +
              wUnits >
              maxLineUnits;
          if (!stranded) carry = line.splice(k + 1);
        }
      }
      flush();
      if (carry.length > 0) {
        line = carry;
        units = lineWidthUnits(carry, keywords, lang);
      }
    }
    line.push(w);
    // Post-break the line may be a carried tail, so take the gap from the
    // word actually preceding `w` now — not from the pre-break `prev`.
    units += wUnits + (line.length > 1 && needsSpaceAfter(line[line.length - 2].text, w.text) ? 1 : 0);
    // Hard sentence end always flushes; a clause boundary flushes only once the
    // line already carries enough to stand on its own (avoids one-word lines).
    if (HARD_PUNCT_END.test(w.text)) flush();
    else if (SOFT_PUNCT_END.test(w.text) && units >= softBreakMin) flush();
  }
  flush();
  return lines;
}

/**
 * Merge each run of words covered by a keyword into ONE word so line breaking
 * can never split a keyword (which would silently kill its highlight).
 */
export function mergeKeywordWords(words: TranscriptWord[], keywords: string[], lang?: AppLang): TranscriptWord[] {
  if (keywords.length === 0 || words.length === 0) return words;
  const spans: Array<{ from: number; to: number }> = [];
  let joined = "";
  for (let i = 0; i < words.length; i++) {
    const from = joined.length;
    joined += words[i].text;
    spans.push({ from, to: joined.length });
    if (needsSpaceAfter(words[i].text, words[i + 1]?.text)) joined += " ";
  }
  const haystack = lowerForLang(joined, lang);
  const covered = new Array<boolean>(words.length).fill(false);
  for (const kw of keywords) {
    const needle = lowerForLang(kw.trim(), lang);
    if (!needle) continue;
    for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
      const to = at + needle.length;
      spans.forEach((s, i) => {
        if (s.from < to && s.to > at) covered[i] = true;
      });
    }
  }
  const out: TranscriptWord[] = [];
  for (let i = 0; i < words.length; i++) {
    const prev = out[out.length - 1];
    if (covered[i] && i > 0 && covered[i - 1] && prev) {
      const space = needsSpaceAfter(prev.text, words[i].text) ? " " : "";
      prev.text += space + words[i].text;
      prev.endSec = words[i].endSec;
    } else {
      out.push({ ...words[i] });
    }
  }
  return out;
}

/** ASS timestamp: H:MM:SS.CC (centiseconds). */
export function toAssTime(sec: number): string {
  const clamped = Math.max(0, sec);
  const cs = Math.round(clamped * 100);
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  const c = cs % 100;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(c).padStart(2, "0")}`;
}

/** ASS override braces / backslashes would corrupt the event line — strip them. */
function escapeAssText(text: string): string {
  return text.replace(/[{}\\]/g, "").replace(/[\r\n]+/g, " ");
}

/** Latin↔latin token boundaries need a space; CJK joins bare. */
export function needsSpaceAfter(current: string, next: string | undefined): boolean {
  if (!next) return false;
  return !CJK_RE.test(current.slice(-1)) && !CJK_RE.test(next.charAt(0));
}

/** 关键词高亮在 ASS 里是 \fscx108,行宽必须按放大后的字形算。 */
const KEYWORD_WIDTH_SCALE = 1.08;

function keywordScaled(text: string, keywords: string[], lang?: AppLang): boolean {
  if (keywords.length === 0) return false;
  const t = lowerForLang(text, lang);
  return keywords.some((k) => {
    const kw = lowerForLang(k.trim(), lang);
    return kw.length > 0 && t.includes(kw);
  });
}

/**
 * 一行真正渲染出来有多宽:词宽 + 词间空格 + 关键词高亮的 108% 放大。
 * 断行只看 widthUnits(w.text) 会漏掉空格(5 个词的拉丁行少算近 20%)和
 * 高亮放大,行尾就顶出画面。纯函数,可单测。
 */
export function lineWidthUnits(line: TranscriptWord[], keywords: string[] = [], lang?: AppLang): number {
  let units = 0;
  for (let i = 0; i < line.length; i++) {
    const w = widthUnits(line[i].text);
    units += keywordScaled(line[i].text, keywords, lang) ? w * KEYWORD_WIDTH_SCALE : w;
    if (i + 1 < line.length && needsSpaceAfter(line[i].text, line[i + 1].text)) units += 1;
  }
  return units;
}

/**
 * One line of karaoke text: `{\k<cs>}word` per word. Each word's sweep runs
 * until the NEXT word starts (absorbing inter-word silence) so the highlight
 * moves continuously instead of stalling mid-line.
 */
function karaokeText(line: TranscriptWord[]): string {
  const parts: string[] = [];
  for (let i = 0; i < line.length; i++) {
    const w = line[i];
    const next = line[i + 1];
    const sweepEnd = next ? next.startSec : w.endSec;
    const cs = Math.max(1, Math.round((sweepEnd - w.startSec) * 100));
    const space = needsSpaceAfter(w.text, next?.text) ? " " : "";
    parts.push(`{\\k${cs}}${escapeAssText(w.text)}${space}`);
  }
  return parts.join("");
}

/**
 * 说话人标签色板(与 bubble 模板的说话人配色同源;标签不用白色——要和
 * 白色正文区分开)。按「首次发言顺序」循环取色。
 */
const SPEAKER_LABEL_HEX = ["#7FD4FF", "#FFD36B", "#9DFF8F", "#FF9DC4"];

/** 行/块的主导说话人:按词时长多数票;没有任何说话人标注返回 undefined。 */
export function lineSpeaker(line: TranscriptWord[]): number | undefined {
  const byId = new Map<number, number>();
  for (const w of line) {
    if (w.speaker === undefined) continue;
    byId.set(w.speaker, (byId.get(w.speaker) ?? 0) + Math.max(0, w.endSec - w.startSec));
  }
  let best: number | undefined;
  let bestSec = -1;
  for (const [id, sec] of byId) {
    if (sec > bestSec) { best = id; bestSec = sec; }
  }
  return best;
}

/**
 * 说话人标签器(v0.14「对谈静音观看」):词表里 ≥2 个说话人才激活;每当
 * 行/块的主导说话人相对上一行变化,行首加一个彩色「A:」小标签(字母按
 * 整段词表的首次发言顺序分配,跨行稳定)。标签只在换人时出现不刷屏——
 * 静音刷对谈切片时能看清是谁在说,这是 2026 对谈类切片的标配。
 * 返回的函数带状态(记住上一行的说话人),每条切片新建一个。
 */
export function createSpeakerLabeler(
  words: TranscriptWord[],
  enabled: boolean
): (line: TranscriptWord[]) => string {
  const order = new Map<number, number>();
  for (const w of words) {
    if (w.speaker !== undefined && !order.has(w.speaker)) order.set(w.speaker, order.size);
  }
  if (!enabled || order.size < 2) return () => "";
  let prev: number | undefined;
  return (line) => {
    const sp = lineSpeaker(line);
    if (sp === undefined || sp === prev) return "";
    prev = sp;
    const idx = order.get(sp) ?? order.size;
    const letter = String.fromCharCode(65 + (idx % 26));
    const color = hexToAssInline(SPEAKER_LABEL_HEX[idx % SPEAKER_LABEL_HEX.length]) ?? WHITE_INLINE;
    // 小一号的彩色「A:」;裸 \c / \fscx100 把颜色和缩放交还给样式默认值
    return `{\\c${color}\\fscx85\\fscy85}${letter}:{\\c\\fscx100\\fscy100}`;
  };
}

/** ASS colors are &HAABBGGRR. Highlight = flame orange, base = white. */
const EMBER_COLOR = "&H000D6EFF"; // #FF6E0D
const WHITE_COLOR = "&H00FFFFFF";
const OUTLINE_COLOR = "&H00201510";
/** Inline override forms (no alpha byte). */
const EMBER_INLINE = "&H0D6EFF&";
const WHITE_INLINE = "&HFFFFFF&";

/**
 * Caption style presets (2026 short-video canon):
 *  - karaoke: whole line visible, words light up as spoken
 *  - keyword: whole line visible, LLM-picked keywords tinted & slightly larger
 *  - pop: 2-4 character chunks appear one at a time with a damped bounce,
 *    current word lit in the highlight color (word-by-word emphasis)
 *  - hormozi: 大字爆点——短块、特大加粗、硬阴影、居中偏上,逐词卡拉OK点亮,
 *    拉丁词全大写(海外带货/营销短视频通行的 Hormozi 风格)
 *  - minimal: 动态极简——2026 年 Hormozi 疲劳后的主流:短块卡点上屏、白字
 *    细描边软阴影、不全大写、每块至多 1 个词高亮成品牌色(数字/关键词优先),
 *    克制的 96%→100% 顶入(调研出处:RESEARCH-2026-08-CLIP-QUALITY.md 第二节)
 *  - kinetic: 逐词动力字幕——整块不是「出现」而是逐词长出来(每个词在自己的
 *    时刻淡入),当前词品牌色 +12% 放大,下一词接棒时回到白字原尺寸。与 pop
 *    的区别:pop 是整块弹入后块内换色,kinetic 连入场都是逐词的,一个字一个字
 *    跟着语音长出来,副歌式的节奏感。
 */
export type CaptionStyle = "karaoke" | "keyword" | "pop" | "hormozi" | "minimal" | "kinetic";

export interface CaptionOptions extends CaptionReadabilityOptions {
  fontName?: string;
  /** Verbatim keywords to emphasize (keyword style). */
  keywords?: string[];
  /** Timeline positions that must start a new line/chunk (jump-cut splices). */
  forcedBreaks?: number[];
  /** Burn the clip title into the top safe zone for the whole clip. */
  titleCard?: { text: string; durationSec: number };
  /**
   * Opening hook: the AI teaser (悬念句) burned big in the upper third for the
   * clip's first seconds — the 黄金3秒 text hook the teaser was written for.
   */
  openingHook?: { text: string; durationSec: number };
  /** 品牌主高亮色 "#RRGGBB"(卡拉OK点亮/关键词强调/钩子文字);缺省火焰橙。 */
  highlightHex?: string;
  /**
   * 双语字幕的译文行(整句级),时间基与 words 一致(clipStartSec 同样平移)。
   * 渲染为主字幕下方的小号 Trans 轨。
   */
  translation?: Array<{ startSec: number; endSec: number; text: string }>;
  /** AIGC 显式标识:左上角小字全程可见(《标识办法》显式标识);text 缺省中文「AI 生成」。 */
  aigcBadge?: { durationSec: number; text?: string };
  /**
   * 说话人标签(v0.14):多说话人切片换人时行首加彩色「A:」标签,
   * 对谈静音观看不迷路。只在词表带 ≥2 个说话人标注时生效。
   */
  speakerLabels?: boolean;
}

/** Title block sits below platform top overlays (~8% of height) with air. */
function titleMarginV(layout: AssLayout): number {
  return Math.round(layout.playResY * 0.1);
}

/** Opening hook sits in the upper third — below the title, clear of center faces. */
function hookMarginV(layout: AssLayout): number {
  return Math.round(layout.playResY * 0.3);
}

/** 译文轨字号:主字幕的 0.6 倍——双语字幕的主从层级。 */
export function transFontSize(layout: AssLayout): number {
  return Math.round(layout.fontSize * 0.6);
}

/** 译文轨位置:主字幕块正下方(marginV 更小 = 更靠底边),保底不贴边。 */
export function transMarginV(layout: AssLayout): number {
  return Math.max(14, layout.marginV - Math.round(transFontSize(layout) * 1.7));
}

/** 一条 ASS 里三条轨各用哪个字面:标题/钩子可以跟字幕不是同一张脸。 */
interface CardFonts {
  caption: string;
  title: string;
  hook: string;
}

/** 卡片底板按字宽估出来的一单位像素数(见下)。 */
const CARD_WIDTH_PER_UNIT = 0.56;
/**
 * 展示字体每行能放多少宽度单位:可用宽度 ÷ 约 0.56 倍字号的字宽。
 * 标题卡和钩子卡的字号不同,所以行宽上限必须各自算,不能共用一个常数。
 *
 * 这里**不**减底板内边距:0.56 已经比实际墨迹宽约两成,底板宽度是拿它算的,
 * 再减一遍内边距等于把卡片压窄两层(实测会把一句 39 字的钩子顶成三行独词塔)。
 * 底板本身在 cardWidth 里夹到安全边距以内,所以文字不会顶出画幅。
 *
 * 0.56 是量出来的(ffmpeg drawtext 在 100px 上画真实土耳其句子,再数墨迹列宽):
 * Montserrat ExtraBold 0.53 / Noto Sans 0.50 / Source Han 排拉丁 0.62;CJK 一字两单位
 * 约 0.5。取最大的一档再留一点余量,所以是这几种情况的保守上界。
 */
function cardWrapUnits(layout: AssLayout, size: number): number {
  const usable = layout.playResX - layout.marginH * 2;
  return Math.max(12, Math.floor(usable / (size * CARD_WIDTH_PER_UNIT)));
}

/**
 * 卡片入场:标题轻顶入(97%→100%),钩子带一点过冲的弹入(92%→104%→100%)。
 * 底板形状与文字共用同一段动画:形状绕自己的中心缩放,和文字的缩放叠在一起。
 */
function cardAnim(kind: "title" | "hook"): string {
  return kind === "title"
    ? "\\fad(280,340)\\fscx97\\fscy97\\t(0,360,\\fscx100\\fscy100)"
    : "\\fad(200,320)\\fscx92\\fscy92\\t(0,240,\\fscx104\\fscy104)\\t(240,420,\\fscx100\\fscy100)";
}
/**
 * 卡片文字的标签串。`\fs` 必须排在最前:不然 Style 里的固定字号会盖掉卡片自适应
 * 算出来的字号。`top` 是文字块顶边(在底板内边距之内),`cx` 是画幅中线。
 */
function cardTextTag(size: number, anim: string, top: number, cx: number): string {
  return `{\\fs${size}${anim}\\an8\\pos(${Math.round(cx)},${Math.round(top)})}`;
}

/**
 * 卡片自适应:真实转写里标题 p90 45 字符、钩子 p90 55 字符,固定字号必然越出画幅
 * (上一版渲染里钩子两侧被切掉就是这个原因)。这里在「行数不超过 maxLines」的前提下
 * 逐步缩小字号,到 floorFactor 倍为止;行宽上限随字号重算,所以缩一次就多放得下一些。
 * 返回最终字号和按该字号折好的文本;调用方用同一个字号算底牌高度,装饰条才不会错位。
 */
function fitCard(
  text: string,
  layout: AssLayout,
  baseSize: number,
  maxLines: number,
  floorFactor: number
): { size: number; wrapped: string } {
  const floor = Math.max(24, Math.round(baseSize * floorFactor));
  // 少一行总比多一行好看(两行大卡胜过三行高塔),但只在字号还够大的时候才换
  const comfort = Math.max(floor, Math.round(baseSize * COMFORT_SIZE_FACTOR));
  let fallback: { size: number; wrapped: string } | undefined;
  for (let budget = 1; budget <= maxLines; budget++) {
    const fit = shrinkToLines(text, layout, baseSize, budget, floor);
    if (!fit) continue;
    if (budget === maxLines) fallback = fit;
    else if (fit.size >= comfort) return fit;
  }
  if (fallback) return fallback;
  return { size: floor, wrapped: wrapCard(text, cardWrapUnits(layout, floor), maxLines) };
}

/** 从 baseSize 逐档缩小,直到这一段排进 budget 行;缩到 floor 还排不下就返回 undefined。 */
function shrinkToLines(
  text: string,
  layout: AssLayout,
  baseSize: number,
  budget: number,
  floor: number
): { size: number; wrapped: string } | undefined {
  for (let size = baseSize; ; size = Math.max(floor, Math.round(size * 0.94))) {
    const wrapped = wrapCard(text, cardWrapUnits(layout, size), budget);
    if (wrapped.split("\\N").length <= budget) return { size, wrapped };
    if (size <= floor) return undefined;
  }
}

/**
 * Display-card geometry. The title and the hook are set in the display face
 * (heavier than the caption face), so their size, box padding and letter
 * spacing are their own — a card that reused caption metrics read as a
 * caption line, not as a card.
 *
 * 底板不再交给 libass 的 `BorderStyle=3`:那个是**逐行**画框,而行距里不含边框,
 * 所以两行卡的框互相压 2×pad(本机实测 32px),看上去像两个叠在一起的方块。
 * 现在一张卡 = 我们自己画的圆角底板 + 贴在底板下沿的品牌色脚条,一张卡一个形状组。
 */
const TITLE_SIZE_FACTOR = 0.9;
const HOOK_SIZE_FACTOR = 1.28;
/** 底板的侧/上下内边距与圆角按字号取比例:大卡片配固定的小内边距会显得勒紧。 */
const CARD_PAD_X_FACTOR = 0.44;
const CARD_PAD_Y_FACTOR = 0.3;
const CARD_RADIUS_FACTOR = 0.24;
/** 品牌色脚条高度(字号比例):它是卡片的「脚」,不是一条独立的装饰线。 */
const CARD_FOOT_FACTOR = 0.15;
/** 卡片与下一张卡之间的留白(脚本像素):整块要读成一个卡片组。 */
const ACCENT_GAP = 30;
/** 为少排一行,字号最多让到这个比例;再小就不划算,宁可多一行。 */
const COMFORT_SIZE_FACTOR = 0.85;
/** 标题字距(脚本像素):展示字体排小标题时拉开一点更「卡片」 */
const TITLE_LETTER_SPACING = 3;
const HOOK_LETTER_SPACING = 1;
/**
 * libass 的行距按字体的 typo 度量算,本机实测就是 **1.00 × 字号**(Montserrat 与
 * Source Han 都是):原先写的 1.25 让底板高度多算了一层,脚条于是漂在底板下方
 * 80px 处,看着像一条没人要的横线。
 */
const LINE_HEIGHT_FACTOR = 1;
/** 底板填充:60% 不透明黑(与旧 BorderStyle=3 的 &H66 同色)。 */
const PLATE_FILL = "\\1c&H000000&\\1a&H66&";
/** 卡片文字描边:底板上一圈细描边只为兜住字缘(底板负责压住花哨画面)。 */
const CARD_TEXT_OUTLINE = 3;

function cardPadX(size: number): number {
  return Math.max(14, Math.round(size * CARD_PAD_X_FACTOR));
}
function cardPadY(size: number): number {
  return Math.max(12, Math.round(size * CARD_PAD_Y_FACTOR));
}
function cardRadius(size: number): number {
  return Math.max(6, Math.round(size * CARD_RADIUS_FACTOR));
}
function cardFootHeight(size: number): number {
  return Math.max(6, Math.round(size * CARD_FOOT_FACTOR));
}

/** 一行文字的估算宽度(脚本像素):宽度单位 × 字宽 + 字距。0.56 是保守上界。 */
function lineWidthPx(line: string, size: number, spacing: number): number {
  return widthUnits(line) * size * CARD_WIDTH_PER_UNIT + Math.max(0, Array.from(line).length - 1) * spacing;
}
/** 底板宽度:取最宽的一行,再外扩左右内边距(所以文字永远在底板里)。 */
function cardWidth(wrapped: string, size: number, spacing: number, layout: AssLayout): number {
  const widest = Math.max(...wrapped.split("\\N").map((line) => lineWidthPx(line, size, spacing)));
  const plate = Math.round(widest) + cardPadX(size) * 2;
  // 0.56 是上界,底板通常比墨迹宽;真到最宽一档时宁可让内边距变窄,也不能顶出安全边距
  return Math.min(plate, layout.playResX - layout.marginH * 2);
}
/** 底板高度:行数 × 行高 + 上下内边距。 */
function cardHeight(lines: number, size: number): number {
  return Math.round(lines * size * LINE_HEIGHT_FACTOR) + cardPadY(size) * 2;
}

/**
 * 圆角矩形路径:坐标是**正的**(0..w、0..h),四角半径各给一个——底板用上方两角、
 * 脚条用下方两角,两张拼起来才是一条无缝的卡片边。四角用 0.5523r 的贝塞尔近似。
 */
function roundedRectPath(w: number, h: number, radii: [number, number, number, number]): string {
  const clamp = (r: number): number => Math.max(0, Math.round(Math.min(r, w / 2, h / 2)));
  const [tl, tr, br, bl] = radii.map(clamp) as [number, number, number, number];
  const k = (r: number): number => Math.round(r * 0.5523);
  const seg: string[] = [`m ${tl} 0`, `l ${w - tr} 0`];
  if (tr) seg.push(`b ${w - tr + k(tr)} 0 ${w} ${tr - k(tr)} ${w} ${tr}`);
  seg.push(`l ${w} ${h - br}`);
  if (br) seg.push(`b ${w} ${h - br + k(br)} ${w - br + k(br)} ${h} ${w - br} ${h}`);
  seg.push(`l ${bl} ${h}`);
  if (bl) seg.push(`b ${bl - k(bl)} ${h} 0 ${h - bl + k(bl)} 0 ${h - bl}`);
  seg.push(`l 0 ${tl}`);
  if (tl) seg.push(`b 0 ${tl - k(tl)} ${tl - k(tl)} 0 ${tl} 0`);
  return seg.join("");
}

/**
 * 画一个形状(底板/脚条):\p1 绘图,无形字,不需要字体覆盖。
 *
 * 路径必须是正坐标:libass 把绘图路径从「笔位」原样画出来,而笔位是
 * `pos − 包围盒/2`(本机实测:\an5\pos(540,300) 上一条 −100..100 的横线画在
 * 340..538,整块左移 100px)。负坐标不被计入对齐,正坐标才让形状真的落在
 * `\an5\pos` 的中心上。
 */
function cardShape(
  cx: number,
  cy: number,
  w: number,
  h: number,
  radii: [number, number, number, number],
  fill: string,
  anim: string
): string {
  const path = roundedRectPath(w, h, radii);
  return `{\\an5\\pos(${Math.round(cx)},${Math.round(cy)})${anim}\\p1\\bord0\\shad0${fill}}${path}{\\p0}`;
}

function assHeader(style: CaptionStyle, layout: AssLayout, fonts: CardFonts, highlightHex?: string): string[] {
  // 品牌高亮色覆盖默认火焰橙(卡拉OK点亮色 + 开场钩子文字色同源)
  const highlight = (highlightHex && hexToAssColor(highlightHex)) || EMBER_COLOR;
  // karaoke/hormozi: Primary = sung color, Secondary = not-yet-sung; others: plain white
  const primary = style === "karaoke" || style === "hormozi" ? highlight : WHITE_COLOR;
  const fontSize =
    style === "pop" ? Math.round(layout.fontSize * 1.45)
    : style === "hormozi" ? Math.round(layout.fontSize * 1.5)
    : style === "minimal" ? Math.round(layout.fontSize * 1.12)
    : style === "kinetic" ? Math.round(layout.fontSize * 1.28)
    : layout.fontSize;
  // hormozi:更厚的描边 + 硬阴影撑住大字;位置抬到 60% 高度线(比底部字幕
  // 醒目、又避开中心人脸)——固定占位,不随品牌位置档位走
  // minimal:细描边 + 一点软阴影——「白字柔和阴影」的动态极简质感
  // kinetic:描边比默认厚一档 + 硬阴影——逐词放大时字缘要撑得住
  const outline =
    style === "hormozi" ? layout.outline + 3
    : style === "minimal" ? Math.max(2, layout.outline - 2)
    : style === "kinetic" ? layout.outline + 1
    : layout.outline;
  const shadow = style === "hormozi" ? 3 : style === "minimal" || style === "kinetic" ? 1 : 0;
  const captionMarginV = style === "hormozi" ? Math.round(layout.playResY * 0.4) : layout.marginV;
  const titleSize = Math.round(layout.fontSize * TITLE_SIZE_FACTOR);
  const hookSize = Math.round(layout.fontSize * HOOK_SIZE_FACTOR);
  return [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${layout.playResX}`,
    `PlayResY: ${layout.playResY}`,
    "ScaledBorderAndShadow: yes",
    "WrapStyle: 2",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Caption,${fonts.caption},${fontSize},${primary},${WHITE_COLOR},${OUTLINE_COLOR},&H7F000000,-1,0,0,0,100,100,0,0,1,${outline},${shadow},2,${layout.marginH},${layout.marginH},${captionMarginV},1`,
    // 标题卡:展示字体 + 我们自己画的底板(BorderStyle=1,底板是 Card 轨上的形状);
    // 字距拉开一点当小标题排版,细描边只用来兜住字缘
    `Style: Title,${fonts.title},${titleSize},${WHITE_COLOR},${WHITE_COLOR},${OUTLINE_COLOR},${WHITE_COLOR},-1,0,0,0,100,100,${TITLE_LETTER_SPACING},0,1,${CARD_TEXT_OUTLINE},0,8,${layout.marginH},${layout.marginH},${titleMarginV(layout)},1`,
    // 开场钩子:品牌色大字压在深底板上,上三分之一(位置由 \an8\pos 覆写)
    `Style: Hook,${fonts.hook},${hookSize},${highlight},${WHITE_COLOR},${OUTLINE_COLOR},${WHITE_COLOR},-1,0,0,0,100,100,${HOOK_LETTER_SPACING},0,1,${CARD_TEXT_OUTLINE},0,8,${layout.marginH},${layout.marginH},${hookMarginV(layout)},1`,
    // 卡片形状轨:纯绘图(底板/脚条),不用字形;对齐与边距都被 \an5\pos 覆写
    `Style: Card,${fonts.title},${titleSize},${WHITE_COLOR},${WHITE_COLOR},&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1`,
    // 双语译文轨:小号白字,主字幕块正下方(整句级,不参与卡拉OK)
    `Style: Trans,${fonts.caption},${transFontSize(layout)},${WHITE_COLOR},${WHITE_COLOR},${OUTLINE_COLOR},&H7F000000,-1,0,0,0,100,100,0,0,1,${Math.max(2, layout.outline - 1)},0,2,${layout.marginH},${layout.marginH},${transMarginV(layout)},1`,
    // AIGC 显式标识:左上角半透明小字(Alignment 7;避开右上角默认水印位)
    `Style: Aigc,${fonts.caption},${Math.round(layout.fontSize * 0.42)},&H55FFFFFF,${WHITE_COLOR},&H55000000,&H7F000000,0,0,0,0,100,100,0,0,1,2,0,7,${Math.round(layout.marginH * 0.7)},${layout.marginH},${Math.round(layout.playResY * 0.035)},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];
}

/**
 * Balanced two-line wrap. Overflow is the hard fault (weighted heavily),
 * even lines are the aesthetic — so the split stays inside the cap whenever
 * any split can, and otherwise takes the least-bad one. A tail line holding a
 * single short word ("… iki") reads as truncated text, so it carries a small
 * penalty of its own.
 */
function wrapBalanced(tokens: string[], maxUnits: number, join: string): string {
  const gap = join.length;
  const width = (ts: string[]): number => ts.reduce((u, t, i) => u + widthUnits(t) + (i > 0 ? gap : 0), 0);
  if (tokens.length < 2 || width(tokens) <= maxUnits) return tokens.join(join);
  let best = 0;
  let bestCost = Infinity;
  for (let i = 1; i < tokens.length; i++) {
    const a = width(tokens.slice(0, i));
    const b = width(tokens.slice(i));
    const overflow = Math.max(0, a - maxUnits) + Math.max(0, b - maxUnits);
    const lonely = b * 3 < maxUnits ? 6 : 0;
    const cost = overflow * 40 + Math.abs(a - b) + lonely;
    if (cost < bestCost) {
      bestCost = cost;
      best = i;
    }
  }
  return `${tokens.slice(0, best).join(join)}\\N${tokens.slice(best).join(join)}`;
}

/**
 * Manual title/hook wrapping (no libunibreak in ffmpeg-static): at most two
 * lines, balanced. CJK has no word boundary and breaks per character; Latin
 * breaks on spaces only — a per-character cut split a Turkish title
 * ("… iğdı / rlı çığlık") mid-word, which reads as a rendering bug.
 */
export function wrapTitle(text: string, maxUnits = 28): string {
  const clean = escapeAssText(text).trim();
  if (!clean) return "";
  if (CJK_RE.test(clean)) return wrapBalanced(Array.from(clean), maxUnits, "");
  const tokens = clean.split(/\s+/);
  // 单个长词(URL、德语复合词)没有可用的空格切点,只能按字切
  if (tokens.length === 1 && widthUnits(tokens[0]) > maxUnits) return wrapBalanced(Array.from(tokens[0]), maxUnits, "");
  return wrapBalanced(tokens, maxUnits, " ");
}

/** 把一个没有空格切点的长串(URL、超长单词)按宽度单位硬切成 ≤ cap 的片段。 */
function splitByWidth(text: string, cap: number): string[] {
  const out: string[] = [];
  let cur = "";
  for (const ch of text) {
    if (cur && widthUnits(cur + ch) > cap) {
      out.push(cur);
      cur = ch;
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * 卡片折行:先贪心铺行,保证**每一行都不超过 cap**(超长单词按字硬切),行数超预算就
 * 返回超行的结果,让 `fitCard` 继续缩字号。`wrapTitle` 的平衡折行只切一刀(最多两行),
 * 所以一条 89 字的钩子在字号下限上仍然是两行、仍然越出画幅——这道硬上限才是保证。
 * 行数落在预算内时改用平衡折行,排版更整齐。
 */
function wrapCard(text: string, cap: number, maxLines: number): string {
  const clean = escapeAssText(text).trim();
  if (!clean) return "";
  const join = CJK_RE.test(clean) ? "" : " ";
  const tokens = join === "" ? Array.from(clean) : clean.split(/\s+/);
  // 没有空格切点的一整串(URL、德语复合词、工具名):只能按字硬切,不能原样返回
  if (tokens.length < 2) return widthUnits(clean) > cap ? splitByWidth(clean, cap).join("\\N") : clean;
  const lines: string[] = [];
  let cur = "";
  for (const token of tokens) {
    if (widthUnits(token) > cap) {
      if (cur) {
        lines.push(cur);
        cur = "";
      }
      lines.push(...splitByWidth(token, cap));
      continue;
    }
    const next = cur ? `${cur}${join}${token}` : token;
    if (widthUnits(next) <= cap) cur = next;
    else {
      lines.push(cur);
      cur = token;
    }
  }
  if (cur) lines.push(cur);
  if (lines.length <= maxLines) {
    const balanced = wrapBalanced(tokens, cap, join).split("\\N");
    if (balanced.every((l) => widthUnits(l) <= cap)) return balanced.join("\\N");
  }
  return lines.join("\\N");
}

function dialogue(startSec: number, endSec: number, text: string): string {
  return `Dialogue: 0,${toAssTime(startSec)},${toAssTime(endSec)},Caption,,0,0,0,,${text}`;
}

/**
 * Keyword style: mark which words fall inside any keyword occurrence, then
 * wrap those runs with a color+scale override. Matching runs on the joined
 * line text (same spacing rules as display), case-insensitive — `lang`
 * selects the folding rule, so a Turkish keyword keeps its highlight on ASR
 * text that spells it lower-case (see lowerForLang).
 */
export function keywordText(
  line: TranscriptWord[],
  keywords: string[],
  highlightHex?: string,
  lang?: AppLang
): string {
  // 品牌高亮色覆盖默认火焰橙(行内 \c 覆写形式)
  const highlightInline = (highlightHex && hexToAssInline(highlightHex)) || EMBER_INLINE;
  // joined text + each word's [start,end) position inside it
  const spans: Array<{ from: number; to: number }> = [];
  let joined = "";
  for (let i = 0; i < line.length; i++) {
    const from = joined.length;
    joined += line[i].text;
    spans.push({ from, to: joined.length });
    if (needsSpaceAfter(line[i].text, line[i + 1]?.text)) joined += " ";
  }
  const haystack = lowerForLang(joined, lang);
  const covered = new Array<boolean>(line.length).fill(false);
  for (const kw of [...new Set(keywords)].sort((a, b) => b.length - a.length)) {
    const needle = lowerForLang(kw.trim(), lang);
    if (!needle) continue;
    for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
      const to = at + needle.length;
      spans.forEach((s, i) => {
        if (s.from < to && s.to > at) covered[i] = true;
      });
    }
  }
  const parts: string[] = [];
  for (let i = 0; i < line.length; i++) {
    if (covered[i] && (i === 0 || !covered[i - 1])) parts.push(`{\\c${highlightInline}\\fscx108\\fscy108}`);
    if (!covered[i] && i > 0 && covered[i - 1]) parts.push(`{\\c${WHITE_INLINE}\\fscx100\\fscy100}`);
    parts.push(escapeAssText(line[i].text));
    if (needsSpaceAfter(line[i].text, line[i + 1]?.text)) parts.push(" ");
  }
  return parts.join("");
}

/** Pop 阻尼弹入:0.8→1.04→1.0 共 165ms——弹而不贱(拟合重阻尼 spring 手感)。 */
const POP_INTRO = "{\\fscx80\\fscy80\\t(0,90,\\fscx104\\fscy104)\\t(90,165,\\fscx100\\fscy100)}";

/** Pop chunks: 2-4 CJK chars (or 1-2 latin words) shown one at a time. */
const POP_MAX_UNITS = 8;

/** 当前词提前点亮的毫秒数:高亮先于语音 50-100ms 时「跟手感」最好。 */
const POP_HIGHLIGHT_LEAD_MS = 80;

/**
 * Pop 块文本:块内「当前词」品牌色点亮,下一词接棒时切回白。
 * 逐词换色是当下逐词字幕的主流强调方式(优于整句扫色/背景块/放大)。
 * \t 零时长即瞬时切换;时间相对块事件起点(=块首词起点)。纯函数,可单测。
 */
export function popText(unit: TranscriptWord[], chunkStartSec: number, highlightHex?: string): string {
  const highlightInline = (highlightHex && hexToAssInline(highlightHex)) || EMBER_INLINE;
  const onAt = (j: number): number =>
    Math.max(0, Math.round((unit[j].startSec - chunkStartSec) * 1000) - POP_HIGHLIGHT_LEAD_MS);
  const parts: string[] = [];
  for (let j = 0; j < unit.length; j++) {
    const on = onAt(j);
    const off = Math.max(
      on + 1,
      j + 1 < unit.length ? onAt(j + 1) : Math.round((unit[j].endSec - chunkStartSec) * 1000)
    );
    const tags =
      on > 0
        ? `{\\c${WHITE_INLINE}\\t(${on},${on},\\c${highlightInline})\\t(${off},${off},\\c${WHITE_INLINE})}`
        : `{\\c${highlightInline}\\t(${off},${off},\\c${WHITE_INLINE})}`;
    parts.push(tags + escapeAssText(unit[j].text));
    if (needsSpaceAfter(unit[j].text, unit[j + 1]?.text)) parts.push(" ");
  }
  return parts.join("");
}

/** Hormozi punch-in:快速顶入定格(比 pop 的弹跳更硬更利落)。 */
const HORMOZI_INTRO = "{\\fscx82\\fscy82\\t(0,70,\\fscx100\\fscy100)}";

/** Hormozi 短块宽度:约 5 个汉字/2-3 个英文词一屏。 */
const HORMOZI_MAX_UNITS = 10;

/** Kinetic 逐词入场淡入时长:一个字长出来 120ms——跟得上语音,又不跳。 */
const KINETIC_ENTRY_MS = 120;

/** Kinetic 当前词提前点亮的毫秒数(与 pop 同款跟手感)。 */
const KINETIC_HIGHLIGHT_LEAD_MS = 80;

/** Kinetic 当前词的放大倍率(%):比 keyword 高亮的 108% 更明确。 */
const KINETIC_SCALE = 112;

/** Kinetic 块宽:比 pop 稍宽——逐词长出来时观众是在读节奏,不是读整块。 */
const KINETIC_MAX_UNITS = 12;

/**
 * Kinetic 逐词字幕:整块不是整块出现,而是每个词在自己的时刻淡入(一句
 * 一个字一个字长出来);当前词品牌色 + 12% 放大,下一词接棒瞬间回白字原尺寸。
 * 入场与强调都是「相对块事件起点」的时间(块首词起点),零时长 \t 即瞬时切换。
 * 纯函数,可单测。
 */
export function kineticText(unit: TranscriptWord[], chunkStartSec: number, highlightHex?: string): string {
  const highlightInline = (highlightHex && hexToAssInline(highlightHex)) || EMBER_INLINE;
  const onAt = (j: number): number =>
    Math.max(0, Math.round((unit[j].startSec - chunkStartSec) * 1000) - KINETIC_HIGHLIGHT_LEAD_MS);
  const parts: string[] = [];
  for (let j = 0; j < unit.length; j++) {
    const on = onAt(j);
    const off = Math.max(
      on + 1,
      j + 1 < unit.length ? onAt(j + 1) : Math.round((unit[j].endSec - chunkStartSec) * 1000)
    );
    // 基准态就带 \alpha&HFF&(透明):不写它的话词在自己的时刻之前就已经
    // 可见,「逐词长出来」就退化成整块出现
    const tags =
      `{\\alpha&HFF&\\c${highlightInline}\\fscx${KINETIC_SCALE}\\fscy${KINETIC_SCALE}` +
      `\\t(${on},${on + KINETIC_ENTRY_MS},\\alpha&H00&)` +
      `\\t(${off},${off},\\c${WHITE_INLINE}\\fscx100\\fscy100)}`;
    parts.push(tags + escapeAssText(unit[j].text));
    if (needsSpaceAfter(unit[j].text, unit[j + 1]?.text)) parts.push(" ");
  }
  return parts.join("");
}

/** 动态极简的顶入:96%→100%,80ms——有生气但不抢戏。 */
const MINIMAL_INTRO = "{\\fad(80,0)\\fscx96\\fscy96\\t(0,80,\\fscx100\\fscy100)}";

/** 动态极简短块宽度:与 Hormozi 同档(约 5 汉字),字号小一号所以更透气。 */
const MINIMAL_MAX_UNITS = 10;

/** The exact width budget used by each rendered caption style. */
export function captionMaxLineUnits(style: CaptionStyle, layout: AssLayout): number {
  if (style === "pop") return POP_MAX_UNITS;
  if (style === "hormozi") return HORMOZI_MAX_UNITS;
  if (style === "minimal") return MINIMAL_MAX_UNITS;
  if (style === "kinetic") return KINETIC_MAX_UNITS;
  return layout.maxLineUnits;
}

/** 数字类 token(含百分号/价格):没有关键词命中时的高亮兜底。 */
const DIGIT_TOKEN_RE = /[0-9][0-9.,]*%?/;

/**
 * 动态极简的块文本:每块至多高亮 1 个词(调研口径「每句最多 1 词,数字/
 * 关键词优先」)。优先级:关键词命中的第一段连续区 > 第一个含数字的 token;
 * 都没有就全白。高亮 = 品牌色 + 8% 放大(与 keyword 风格同款强调语汇)。
 * 纯函数,可单测。
 */
export function minimalText(
  line: TranscriptWord[],
  keywords: string[],
  highlightHex?: string,
  lang?: AppLang
): string {
  const highlightInline = (highlightHex && hexToAssInline(highlightHex)) || EMBER_INLINE;
  // 关键词覆盖判定(与 keywordText 同一套拼接/匹配规则)
  const spans: Array<{ from: number; to: number }> = [];
  let joined = "";
  for (let i = 0; i < line.length; i++) {
    const from = joined.length;
    joined += line[i].text;
    spans.push({ from, to: joined.length });
    if (needsSpaceAfter(line[i].text, line[i + 1]?.text)) joined += " ";
  }
  const haystack = lowerForLang(joined, lang);
  const covered = new Array<boolean>(line.length).fill(false);
  for (const kw of [...new Set(keywords)].sort((a, b) => b.length - a.length)) {
    const needle = lowerForLang(kw.trim(), lang);
    if (!needle) continue;
    for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
      const to = at + needle.length;
      spans.forEach((s, i) => {
        if (s.from < to && s.to > at) covered[i] = true;
      });
    }
  }
  // 只保留第一段连续命中,其余降回白字——「每块 ≤1 处高亮」
  let inFirstRun = false;
  let runDone = false;
  for (let i = 0; i < line.length; i++) {
    if (covered[i] && !runDone) {
      inFirstRun = true;
    } else if (inFirstRun) {
      runDone = true;
      inFirstRun = false;
    }
    if (runDone) covered[i] = false;
  }
  // 关键词一处都没有:高亮第一个数字 token(价格/百分比是天然强调点)
  if (!covered.some(Boolean)) {
    const di = line.findIndex((w) => DIGIT_TOKEN_RE.test(w.text));
    if (di >= 0) covered[di] = true;
  }
  const parts: string[] = [];
  for (let i = 0; i < line.length; i++) {
    if (covered[i] && (i === 0 || !covered[i - 1])) parts.push(`{\\c${highlightInline}\\fscx108\\fscy108}`);
    if (!covered[i] && i > 0 && covered[i - 1]) parts.push(`{\\c${WHITE_INLINE}\\fscx100\\fscy100}`);
    parts.push(escapeAssText(line[i].text));
    if (needsSpaceAfter(line[i].text, line[i + 1]?.text)) parts.push(" ");
  }
  return parts.join("");
}

/**
 * Build a complete ASS document for one clip in the given style. Word
 * timestamps are absolute (source time); `clipStartSec` shifts them.
 */
export function buildCaptionAss(
  words: TranscriptWord[],
  clipStartSec: number,
  layout: AssLayout,
  style: CaptionStyle = "karaoke",
  options: CaptionOptions = {}
): string {
  const captionFont = options.fontName ?? fontNameForWords(words);
  const titleText = options.titleCard?.text.trim() ?? "";
  const hookText = options.openingHook?.text.trim() ?? "";
  // 每个轨挑自己那份文字的字体:中文片的土耳其语标题不该用 CJK 字面
  // (Source Han 的 ğ ş ı 是 .notdef 豆腐块,见 BUNDLED_FONT_FAMILY 注释)
  const fonts: CardFonts = {
    caption: captionFont,
    title: titleText ? displayFontForText(titleText) : captionFont,
    hook: hookText ? displayFontForText(hookText) : captionFont,
  };
  const highlightHex = isValidHex(options.highlightHex) ? options.highlightHex : undefined;
  const accent = hexToAssInline(highlightHex ?? DEFAULT_HIGHLIGHT_HEX) ?? EMBER_INLINE;
  const events: string[] = [];
  /** 有标题卡时,钩子卡要接在标题卡下方;否则仍旧按 Style 的固定 MarginV 悬在上三分之一。 */
  let hookTop: number | undefined;
  const cx = layout.playResX / 2;

  if (titleText && options.titleCard) {
    const tc = options.titleCard;
    // 真实标题 p90 45 字符:字号先按卡片尺寸给,排不下就自动缩,绝不越出画幅
    const fit = fitCard(titleText, layout, Math.round(layout.fontSize * TITLE_SIZE_FACTOR), 2, 0.7);
    const lines = fit.wrapped.split("\\N").length;
    const w = cardWidth(fit.wrapped, fit.size, TITLE_LETTER_SPACING, layout);
    const h = cardHeight(lines, fit.size);
    const foot = cardFootHeight(fit.size);
    const radius = cardRadius(fit.size);
    const top = titleMarginV(layout);
    const anim = cardAnim("title");
    hookTop = top + h + foot + ACCENT_GAP;
    events.push(
      // 底板:上方两角圆、下方两角方——脚条接在它下沿,拼接处不留缝
      `Dialogue: 0,${toAssTime(0)},${toAssTime(tc.durationSec)},Card,,0,0,0,,${cardShape(cx, top + h / 2, w, h, [radius, radius, 0, 0], PLATE_FILL, anim)}`,
      // 品牌色脚条:贴在底板下沿(上移 1px 盖住接缝),下方两角才圆
      `Dialogue: 0,${toAssTime(0)},${toAssTime(tc.durationSec)},Card,,0,0,0,,${cardShape(cx, top + h - 1 + foot / 2, w, foot + 1, [0, 0, radius, radius], `\\1c${accent}`, anim)}`,
      `Dialogue: 1,${toAssTime(0)},${toAssTime(tc.durationSec)},Title,,0,0,0,,${cardTextTag(fit.size, anim, top + cardPadY(fit.size), cx)}${fit.wrapped}`
    );
  }

  // Opening hook (layer 2, above title & captions): the teaser, springs in.
  if (hookText && options.openingHook) {
    const hk = options.openingHook;
    // 真实钩子 p50 39 / p90 55 字符,三行以内让字号自己让位
    const fit = fitCard(hookText, layout, Math.round(layout.fontSize * HOOK_SIZE_FACTOR), 3, 0.6);
    const lines = fit.wrapped.split("\\N").length;
    const w = cardWidth(fit.wrapped, fit.size, HOOK_LETTER_SPACING, layout);
    const h = cardHeight(lines, fit.size);
    const radius = cardRadius(fit.size);
    // 有标题卡就接在它下面,没有就按 Style 的固定位置(上三分之一)悬着
    const top = hookTop ?? hookMarginV(layout);
    const anim = cardAnim("hook");
    events.push(
      `Dialogue: 0,${toAssTime(0)},${toAssTime(hk.durationSec)},Card,,0,0,0,,${cardShape(cx, top + h / 2, w, h, [radius, radius, radius, radius], PLATE_FILL, anim)}`,
      `Dialogue: 2,${toAssTime(0)},${toAssTime(hk.durationSec)},Hook,,0,0,0,,${cardTextTag(fit.size, anim, top + cardPadY(fit.size), cx)}${fit.wrapped}`
    );
  }

  // AIGC 显式标识:左上角全程小字(layer 3,压在所有轨之上)
  if (options.aigcBadge && options.aigcBadge.durationSec > 0) {
    events.push(`Dialogue: 3,${toAssTime(0)},${toAssTime(options.aigcBadge.durationSec)},Aigc,,0,0,0,,${options.aigcBadge.text ?? "AI 生成"}`);
  }

  // 双语译文轨:整句级 Dialogue,时间与 words 同基(同样被 clipStartSec 平移);
  // WrapStyle=2 不自动换行,译文行手动折行(阈值按小号字换算)
  if (options.translation) {
    const transUnits = Math.round(layout.maxLineUnits / 0.6);
    for (const line of options.translation) {
      if (!line.text.trim() || line.endSec <= line.startSec) continue;
      const start = Math.max(0, line.startSec - clipStartSec);
      const end = Math.max(start, line.endSec - clipStartSec);
      if (end <= start) continue;
      events.push(`Dialogue: 0,${toAssTime(start)},${toAssTime(end)},Trans,,0,0,0,,${wrapTitle(line.text, transUnits)}`);
    }
  }

  const forcedBreaks = options.forcedBreaks ?? [];
  // 说话人标签器:每条切片一个(带「上一行是谁」的状态);单人/没开不生效
  const speakerTag = createSpeakerLabeler(words, Boolean(options.speakerLabels));
  if (style === "pop" || style === "hormozi" || style === "minimal" || style === "kinetic") {
    const maxUnits = captionMaxLineUnits(style, layout);
    // 动态极简与 keyword 同款:先把关键词连成一个词,断块永远不劈开高亮词
    const chunkWords = style === "minimal" ? mergeKeywordWords(words, options.keywords ?? [], options.lang) : words;
    // minimal 会给命中词加 108% 放大,行宽要按放大后的字形算;其余风格不缩放关键词
    const scaleKeywords = style === "minimal" ? (options.keywords ?? []) : [];
    const planned = options.readability ? planReadableCaptions(chunkWords, maxUnits, forcedBreaks, options.endSec, options.lang, scaleKeywords) : undefined;
    const units = planned ? planned.map((line) => line.words) : groupWordsIntoLines(chunkWords, maxUnits, forcedBreaks, options.lang, scaleKeywords);
    for (let i = 0; i < units.length; i++) {
      const unit = units[i];
      const start = unit[0].startSec - clipStartSec;
      const lastEnd = unit[unit.length - 1].endSec;
      const next = units[i + 1]?.[0].startSec;
      const end = (planned?.[i].endSec ?? (next !== undefined ? Math.min(next, lastEnd + CAPTION_HOLD_MAX_SEC) : lastEnd + 0.2)) - clipStartSec;
      // 说话人标签放在动效标签之前:标签字符不参与顶入/弹入缩放动画,
      // 后续正文的动效覆写不受影响
      const tag = speakerTag(unit);
      if (style === "hormozi") {
        // 大字爆点:短块顶入 + 块内逐词卡拉OK点亮;拉丁词全大写(CJK 不受影响)
        const caps = unit.map((w) => ({ ...w, text: upperForLang(w.text, options.lang) }));
        events.push(dialogue(start, end, tag + HORMOZI_INTRO + karaokeText(caps)));
      } else if (style === "minimal") {
        // 动态极简:短块轻顶入,块内至多 1 处品牌色高亮(关键词/数字优先)
        events.push(dialogue(start, end, tag + MINIMAL_INTRO + minimalText(unit, options.keywords ?? [], highlightHex, options.lang)));
      } else if (style === "kinetic") {
        // 逐词动力:块不进动画,每个词在自己的时刻淡入;当前词放大换色
        events.push(dialogue(start, end, tag + kineticText(unit, unit[0].startSec, highlightHex)));
      } else {
        // pop:阻尼弹入 + 块内当前词换色(品牌高亮色跟手点亮)
        events.push(dialogue(start, end, tag + POP_INTRO + popText(unit, unit[0].startSec, highlightHex)));
      }
    }
  } else {
    // keyword style: fuse keyword runs first so line breaks can't split them
    const lineWords = style === "keyword" ? mergeKeywordWords(words, options.keywords ?? [], options.lang) : words;
    // keyword 风格把命中词渲染成 108% 宽(见 keywordText),行宽须跟着算
    const scaleKeywords = style === "keyword" ? (options.keywords ?? []) : [];
    const planned = options.readability ? planReadableCaptions(lineWords, layout.maxLineUnits, forcedBreaks, options.endSec, options.lang, scaleKeywords) : undefined;
    const lines = planned ? planned.map((line) => line.words) : groupWordsIntoLines(lineWords, layout.maxLineUnits, forcedBreaks, options.lang, scaleKeywords).filter((l) => l.length > 0);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const start = line[0].startSec - clipStartSec;
      const lastEnd = line[line.length - 1].endSec;
      // Hold the line until the next one begins (anti-flicker), capped so a real
      // pause still clears it; the last line ends with its final word.
      const nextStart = lines[i + 1]?.[0].startSec;
      const end =
        (planned?.[i].endSec ?? (nextStart !== undefined ? Math.min(nextStart, lastEnd + CAPTION_HOLD_MAX_SEC) : lastEnd)) - clipStartSec;
      const text =
        style === "karaoke" ? karaokeText(line) : keywordText(line, options.keywords ?? [], highlightHex, options.lang);
      events.push(dialogue(start, end, speakerTag(line) + text));
    }
  }

  return [...assHeader(style, layout, fonts, highlightHex), ...events, ""].join("\n");
}

/** Back-compat wrapper (karaoke style). Omitted fontName means the script-appropriate bundled face. */
export function buildKaraokeAss(
  words: TranscriptWord[],
  clipStartSec: number,
  layout: AssLayout,
  fontName?: string
): string {
  return buildCaptionAss(words, clipStartSec, layout, "karaoke", fontName ? { fontName } : {});
}
