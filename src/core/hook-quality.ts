/**
 * 钩子/标题的本地质检(纯函数,零 API):教义(hook-craft.ts)说什么,这里查
 * 什么。目的只有一个——把「模型写歪了」的几种可判定情形抓出来,交给发布文案
 * 的一次返工(publish.ts),或直接丢掉不合格的变体包装(variants.ts)。
 *
 * 判定都是确定性的字符串处理,不调模型:
 *  - empty/too-long:字段硬上限(prompt 里写死的字数/词数口径),超一个字就算错;
 *  - generic-opener:开场套话("本视频""bugün sizlere""in this video")——观众
 *    看到开头就知道要浪费时间,这是最常见的自毁写法;
 *  - hashtag-in-title:标题里塞话题标签(标签有单独字段);
 *  - duplicate:同一批里两条标题几乎是同一句话(发布提示词明说过整批要换着写);
 *  - angle-repeat:整批反复用同一个钩子角度(同上);
 *  - risk-word:复用 content-lint 的平台风险词表,不另写一份黑名单。
 *
 * 第二组是**强度**判据(stage-1 标题 / stage-1 开场句专用,v0.38):
 *  - no-anchor / topic-label / flat-close:标题写成了话题条目或中性陈述;
 *  - hook-filler-open / hook-fragment / hook-interjection:开场句是口头语碎片
 *    ("Vallahi billahi."、"bi kardeşiniz var")。
 * 强度判据只当「值不值得让模型返工」的信号,不当否决票——误伤一条好标题比漏掉
 * 三条坏标题更贵。所以 needsTitleRepair/needsHookRepair 用它,采纳与否另有一道
 * 更严的关(detect.ts:新文本必须真的少一个弱点)。
 *
 * 开场句的「小写起句」判据随片段文本走:句子是逐字引文,大小写属于转写稿的
 * 风格。稿子全小写时这条判据整批误报(实测 75%),所以 HookCandidate.clipText
 * 判定该稿的句首规范后再决定用不用它(见 sentenceCasedOf)。
 *
 * 刻意不做的事:不在这里判定「承诺是否兑现」——missingHookPayoffs(qa.ts)要
 * 全片文本,而发布链路手上只有 300 字节选(publish.ts),拿它判会造出假的
 * 「没兑现」;也不做 too-short/filler-only(一个词的合法钩子会被误伤)。
 *
 * 土耳其语的正规化必须用显式字母表:"İ".toLowerCase() 得到 i + U+0307 组合符,
 * 直接 toLowerCase 后永远匹配不到 ASCII 的 "i"。
 */
import type { AppLang } from "../shared/ui-lang";
import { lintText } from "./content-lint";
import type { HookAngleId } from "./copy-templates";

/** 质检的出口:不同出口的字段上限不同,对应提示词里各自的说明。 */
export type HookSurface = "stage1" | "stage1Hook" | "teaser" | "publish" | "variantTitle" | "variantTeaser";

export type HookWarnCode =
  | "empty"
  | "too-long"
  | "generic-opener"
  | "hashtag-in-title"
  | "duplicate"
  | "angle-repeat"
  | "risk-word"
  | "no-anchor"
  | "topic-label"
  | "flat-close"
  | "hook-filler-open"
  | "hook-fragment"
  | "hook-interjection";

/** 强度判据(第三组):只出现在 stage1 / stage1Hook,决定要不要返工。 */
export const STRENGTH_CODES: readonly HookWarnCode[] = [
  "no-anchor",
  "topic-label",
  "flat-close",
  "hook-filler-open",
  "hook-fragment",
  "hook-interjection",
];

/** 开场句(引文)专用的强度码。 */
const HOOK_CODES: readonly HookWarnCode[] = ["hook-filler-open", "hook-fragment", "hook-interjection"];

/** 硬伤:命中就是不合格,与强度无关。 */
export function hardCodes(codes: readonly HookWarnCode[]): HookWarnCode[] {
  return codes.filter((c) => !STRENGTH_CODES.includes(c));
}

/** 强度码数量(采纳返工时要求它严格下降)。 */
export function weaknessCount(codes: readonly HookWarnCode[]): number {
  return codes.filter((c) => STRENGTH_CODES.includes(c)).length;
}

/**
 * 标题值不值得返工:有硬伤,或者「没有锚点」叠上一条结构性弱点。
 * 单独一个 no-anchor 不返工——片里确实没有数字/专名的片段本来就存在,
 * 为它返工只会把好标题改坏。
 */
export function needsTitleRepair(codes: readonly HookWarnCode[]): boolean {
  if (hardCodes(codes).length > 0) return true;
  return codes.includes("no-anchor") && (codes.includes("topic-label") || codes.includes("flat-close"));
}

/** 开场句值不值得返工:任何开场句弱点都值得在评审那一趟顺手换一句更好的。 */
export function needsHookRepair(codes: readonly HookWarnCode[]): boolean {
  return codes.some((c) => HOOK_CODES.includes(c));
}

export interface HookFlag {
  id: number;
  /** 命中的字段(标题/悬念句/开场句),告警文案里点名用。 */
  field: "title" | "teaser" | "hook";
  codes: HookWarnCode[];
  /** 具体到数字/对比对象的细节(进返工提示词给模型看)。 */
  detail?: string;
}

export interface HookCandidate {
  id: number;
  title: string;
  /** 发布文案的简介:风险词要一起扫。 */
  description?: string;
  /** 悬念句出口(teaser/variantTeaser)读这个字段。 */
  teaser?: string;
  /** 开场句出口(stage1Hook)读这个字段:片段第一句的逐字原文。 */
  hook?: string;
  /**
   * 片段正文(stage1Hook 的可选上下文):用来判这份转写稿自己的句首大小写
   * 规范。开场句是**逐字引文**,大小写不是模型的选择——详见 sentenceCasedOf。
   */
  clipText?: string;
  angle?: HookAngleId;
}

/** 计数口径:中文按字符(码点),tr/en 的片名按词,标题卡/发布标题按字符。 */
export type CountUnit = "chars" | "words";

interface Cap {
  unit: CountUnit;
  max: number;
}

/** 各出口的字数上限——数字必须与提示词里的说明一致(改提示词就改这里)。 */
const CAPS: Record<HookSurface, Record<AppLang, Cap>> = {
  stage1: {
    zh: { unit: "chars", max: 20 },
    tr: { unit: "words", max: 8 },
    en: { unit: "words", max: 12 },
  },
  // 开场句是**引文**,不是模型写的:上限只用来挡异常(整段被抄进 hook),
  // 正常一句话永远碰不到,免得本该逐字复制的字段被长度判据误报。
  stage1Hook: {
    zh: { unit: "chars", max: 120 },
    tr: { unit: "words", max: 40 },
    en: { unit: "words", max: 40 },
  },
  teaser: {
    zh: { unit: "chars", max: 15 },
    tr: { unit: "words", max: 6 },
    en: { unit: "words", max: 8 },
  },
  publish: {
    zh: { unit: "chars", max: 30 },
    tr: { unit: "chars", max: 60 },
    en: { unit: "chars", max: 60 },
  },
  variantTitle: {
    zh: { unit: "chars", max: 20 },
    tr: { unit: "chars", max: 40 },
    en: { unit: "chars", max: 40 },
  },
  variantTeaser: {
    zh: { unit: "chars", max: 18 },
    tr: { unit: "chars", max: 36 },
    en: { unit: "chars", max: 36 },
  },
};

/** 悬念句的另一道硬闸:detect.ts 会 slice(0, 30),超了会被无声截断。 */
const TEASER_HARD_UNITS = 30;
/** 太短的标题不参与相似度判定(「差价10倍」这类短标题容易撞 bigram)。 */
const DUPLICATE_MIN_UNITS = 4;
/** 相似度阈值(Dice 系数)。 */
const DUPLICATE_THRESHOLD = 0.75;
/** 角度重复只在成规模的批次里算问题(两三条撞一次不算「整批一个套路」)。 */
const ANGLE_REPEAT_MIN_ITEMS = 3;

/** 计数:chars 用码点(不会把 emoji 劈成半个),words 按空白切。 */
export function countUnits(text: string, unit: CountUnit): number {
  const t = text.trim();
  if (!t) return 0;
  return unit === "chars" ? Array.from(t).length : t.split(/\s+/).length;
}

/**
 * 土耳其语显式折叠(İ→i、I→ı),其余语言普通小写。
 * 导出给别处的「文本里有没有这个词」判断复用——JS 的 `"İ".toLowerCase()`
 * 会留下一个组合点符(i + U+0307),拿它去 includes 永远匹配不上字幕里的 i。
 */
export function fold(text: string, lang: AppLang): string {
  return lang === "tr" ? text.replace(/İ/g, "i").replace(/I/g, "ı").toLowerCase() : text.toLowerCase();
}

/** 数字里的千分位/小数点折叠:「50.000」「50,000」「50000」都算同一个数。 */
function foldNumber(text: string): string {
  return text.replace(/(\d)[.,](?=\d)/g, "$1");
}

/** 标题/开场句里的引文片段(中英土三种引号都收)。 */
const QUOTED_SPAN_RE = /["“”'‘’「」『』]([^"“”'‘’「」『』]{2,})["“”'‘’「」『』]/gu;

/** 数字序列:区分 50 与 500,把它们拼平后直接做子串比较。 */
const NUMBER_RE = /\d+(?:[.,]\d+)*/g;

/**
 * 改后的标题里有哪些「片段里没有的东西」——凭空出现的数字或引文。
 *
 * 为什么需要:复评顺手改标题时,模型很爱补一个片段里根本不存在的锚点
 * (「50 bin liralık vantilatör」这种),读起来最像爆款,却无法兑现。标题是
 * 承诺,承诺必须有出处;数字和引文是唯一可以机器核对的锚点,所以这两类
 * 一律要求在片段文本里逐字(数字容千分位/小数点差异)找得到。
 * 返回违规片段(空数组 = 全部有出处)。
 */
export function ungroundedSpans(title: string, clipText: string, lang: AppLang = "en"): string[] {
  const hayNumbers = foldNumber(clipText);
  const hayText = fold(clipText, lang);
  const out: string[] = [];
  for (const number of title.match(NUMBER_RE) ?? []) {
    if (!hayNumbers.includes(foldNumber(number))) out.push(number);
  }
  for (const quoted of title.match(QUOTED_SPAN_RE) ?? []) {
    const inner = quoted.slice(1, -1).trim();
    if (inner && !hayText.includes(fold(inner, lang))) out.push(inner);
  }
  return [...new Set(out)];
}

/** 开头的引号/括号/标点/emoji——套话判定前先剥掉。 */
const LEAD_NOISE_RE = /^(?:\s|["'“”‘’「」『』《》〈〉【】[\]()<>*·•\-–—_:;,。、,.;:!?！?])+/u;
const LEAD_EMOJI_RE = /^(?:[\p{Extended_Pictographic}\p{Emoji_Component}️]+\s*)+/u;

function stripLead(text: string): string {
  let out = text;
  for (let i = 0; i < 3; i++) {
    const next = out.replace(LEAD_EMOJI_RE, "").replace(LEAD_NOISE_RE, "");
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * 开场套话(前缀匹配,已 fold+stripLead)。只列真正的填充式开场:
 * 单独一个「bugün」不列(「Bugün 40 derece」是好标题),列的是
 * 「bugün sizlere」这种整句填充。
 */
const GENERIC_OPENERS: Record<AppLang, string[]> = {
  zh: [
    "今天聊聊", "今天给大家", "今天跟大家", "今天我们来", "大家好", "哈喽", "各位",
    "我们来", "让我们", "接下来", "本期", "这个视频", "本视频", "话不多说", "废话不多说", "众所周知",
  ],
  tr: [
    "merhaba", "selam", "iyi akşamlar", "iyi günler", "günaydın", "hoş geldiniz",
    "bugün sizlere", "bugün sizlerle", "bugün size", "bu videoda", "bu bölümde",
    "hadi bakalım", "haydi bakalım", "şimdi bakalım", "öncelikle", "arkadaşlar",
    "konuşacağız", "bakalım", "sizlere",
  ],
  en: [
    "today i", "today we", "today let", "hello", "hi everyone", "hi guys", "hey guys",
    "hey everyone", "welcome back", "welcome to", "in this video", "in today's video",
    "in this episode", "let's talk", "lets talk", "let's get into", "i want to talk",
    "a lot of people", "many people", "check this out",
  ],
};

/**
 * 开场句的口头填充词:说话人起句时的口头语。第一句从这些词开始,观众听到的
 * 头一秒就是"还没开始"——而这些片段恰恰要靠第一句留人。
 * 单独一个 "bugün" 不列(「Bugün 40 derece」是好开场),列的是纯填充。
 * "şimdi" 算填充:口语里起句的 "şimdi" 十次有九次是"现在我来说"而不是内容
 * (「Şimdi sektördeki birçok insan PVP」就是这么起头的);真当内容用的
 * "Şimdi 40 derece" 极少,认错也只是让评审从片里另挑一句,代价低。
 */
const HOOK_FILLER_WORDS: Record<AppLang, string[]> = {
  zh: ["嗯", "呃", "那个", "然后", "其实", "就是", "好吧", "这一期", "咱们", "咱"],
  tr: [
    "kardeşim", "kardeş", "ya", "bak", "bakın", "vallahi", "billahi", "efendim", "yani", "işte",
    "şey", "tamam", "arkadaşlar", "abi", "abicim", "be", "hocam", "ee", "eee", "hmm", "diyorum",
    "hop", "hadi", "şimdi",
  ],
  en: [
    "um", "uh", "well", "so", "okay", "ok", "yeah", "like", "you know", "listen", "guys", "man",
    "dude", "actually", "basically", "alright",
  ],
};

/** 悬空连接词:句子说到一半停在这些词上,下一句被切掉了。 */
const HOOK_TRAIL_CONNECTORS: Record<AppLang, string[]> = {
  zh: [],
  tr: ["ve", "ama", "ki", "çünkü", "ya", "veya", "de", "da"],
  en: ["and", "but", "because", "so", "or", "that", "which", "if"],
};

/** 标题锚点词:数字之外还能当锚点的量与时间(土耳其语标题常写词不写数字)。 */
const ANCHOR_WORDS: Record<AppLang, string[]> = {
  zh: [],
  tr: [
    "milyon", "milyar", "bin", "yüzde", "sene", "yıl", "ay", "hafta", "gün", "saat", "dakika",
    "saniye", "yaş", "kilo", "ton", "lira", "dolar", "euro", "kat", "kişi", "kez", "sefer",
  ],
  en: [
    "million", "billion", "thousand", "percent", "year", "years", "month", "months", "week",
    "weeks", "day", "days", "hour", "hours", "minute", "minutes", "second", "seconds", "kilos",
    "dollars", "euros", "times", "people",
  ],
};

/** 话题条目/模板问句的写法(命中就说明这是条目,不是有人非说不可的话)。 */
const TOPIC_LABEL_RE: Record<AppLang, RegExp> = {
  zh: /(是什么|那些事|那些事儿|盘点|科普|介绍|怎么回事|小知识|讲讲|聊聊|关于)/,
  tr: /\b(nedir|ne demek|neden olur|hakkında|ile ilgili|konusu|rehberi|nelerdir|nasıl yapılır|nasıl olur|ne işe yarar)\b/i,
  en: /\b(what is|all about|explained|a guide to|guide to|tips for|thoughts on|everything about)\b/i,
};

/** 模板问句的收尾(与锚点联合判定:有锚点的问句是好标题)。 */
const TEMPLATE_QUESTION_RE: Record<AppLang, RegExp> = {
  zh: /[吗呢]\s*[?？]*$/,
  tr: /\b(mı|mi|mu|mü|mıdır|midir)\s*[?？]*$/i,
  en: /\?$/,
};

/** 中性过程描述收尾("…yapıyorum/oluyor"),读完没有要补上的空。 */
const FLAT_CLOSE_RE: Record<AppLang, RegExp> = {
  zh: /(我在|正在|说一下|聊一下)\s*[。.!！]*$/,
  tr: /(yor|makta|mekte)\s*[.!]*$/i,
  en: /\b(i am|i'm|it is|it's|we are|we're)\s+\w+ing\s*[.!]*$/i,
};

/**
 * 反转/对照的转折词:标题里出现它,读者已经知道「和常识相反」,悬念成立。
 * 这类标题本来就不该被 no-anchor 单独判弱——实测 27/40 条真实标题只挂
 * no-anchor,其中大半是「X 不是…」「… ama …」这类结构,返工反而没东西可改。
 */
const REVERSAL_RE: Record<AppLang, RegExp> = {
  zh: /(不是|而是|反而|竟然|其实|却|只会|居然|并不是)/,
  // Türkçede olumsuzluk çoğu zaman sözcük değil ek: "bitmiyor", "yetmez",
  // "olmaz" — ek kalıbı da bir dönüş işaretidir.
  tr: /\b(değil|değilmiş|ama|fakat|rağmen|meğer|oysa|halbuki|yoksa|sanıyordum|sanıyorsun|zannediyorsun)\b|\p{L}+(m[ıi]yor|m[uü]yor|maz|mez|madı|medi)\b/iu,
  en: /\b(but|yet|instead|actually|never|turns out|isn't|wasn't|doesn't|didn't|don't|can't|won't)\b/i,
};

/**
 * 标题里有没有锚点:数字、引号里的原话、数量/时间词、专名(全大写也算),
 * 或者一个反转转折(不是「讲什么」,是「和你想的不一样」)。
 */
function hasAnchor(text: string, lang: AppLang): boolean {
  if (/\d/.test(text)) return true;
  if (/["“”'‘’«»]/.test(text)) return true;
  const folded = fold(text, lang).replace(/[\p{P}\p{S}]+/gu, " ").split(/\s+/).filter(Boolean);
  if (folded.some((t) => ANCHOR_WORDS[lang].includes(t))) return true;
  if (REVERSAL_RE[lang].test(text)) return true;
  if (lang === "zh") return false;
  // 专名:首词之后的、以大写字母开头的词,或者整词全大写(PVP)
  const raw = text.replace(/[\p{P}\p{S}]+/gu, " ").split(/\s+/).filter(Boolean);
  return raw.slice(1).some((t) => /^[A-ZÇĞİÖŞÜ][\p{L}]+$/u.test(t) || (/^[A-ZÇĞİÖŞÜ]{2,}$/u.test(t) && raw.indexOf(t) > 0));
}

/**
 * 这份转写稿自己用不用句首大写?返回 undefined = 判不了(没有片段文本),
 * 调用方沿用旧口径。
 *
 * 为什么要它:开场句是**逐字引文**——模型不写它,只从稿里挑。所以「小写起句
 * = 从句子中间切出来的碎片」这条推理只在稿子本身句首大写的稿里成立。实测
 * 18 个项目里 15 个的片段文本 100% 小写开头(Whisper 的写法),这条规则于
 * 是对整批开火:162 条 hook-fragment 里 122 条(75%)只因为小写命中,而那些
 * 句子大多是完整的。误报的代价不只是噪声:开场句返工要求「弱点数量严格
 * 变少」,小写稿里换哪句都还挂着一个 hook-fragment,返工因此永远采纳不了。
 * 判定只看第一个字母(İ 的大写是它自己,小写是 i+组合点,不能用 toUpperCase
 * 反推,这里的比较两个方向都成立才算大写)。
 */
function sentenceCasedOf(clipText: string | undefined): boolean | undefined {
  // 片段的第一个「带字母的词」定规范:数字开头的片段(「15 telefonla…」)也是
  // 句首大写稿,不能因为第一个字符是数字就判成小写稿。
  const token = stripLead(clipText ?? "").split(/\s+/).find((t) => /\p{L}/u.test(t));
  const first = token?.match(/\p{L}/u)?.[0];
  if (!first) return undefined;
  return first !== first.toLowerCase() && first === first.toUpperCase();
}

/**
 * 开场句是不是"还没开始":填充词起句、碎片、纯口头语。
 * `sentenceCased === false` 时跳过「小写起句」这条(该稿本来就不大写句首)。
 */
function hookOpeningCodes(
  text: string,
  lang: AppLang,
  sentenceCased?: boolean
): { codes: HookWarnCode[]; notes: string[] } {
  const codes: HookWarnCode[] = [];
  const notes: string[] = [];
  const head = fold(stripLead(text), lang);
  if (!head) return { codes, notes };
  const tokens = head.replace(/[\p{P}\p{S}]+/gu, " ").split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { codes, notes };

  const filler = HOOK_FILLER_WORDS[lang];
  if (filler.includes(tokens[0])) {
    codes.push("hook-filler-open");
    notes.push(`"${tokens[0]}"`);
  }
  // 纯口头语:每个词都是填充词
  if (tokens.length <= 4 && tokens.every((t) => filler.includes(t))) codes.push("hook-interjection");

  const minUnits = lang === "zh" ? 6 : 4;
  const lead = stripLead(text);
  // 小写起句只在「稿子本身大写句首」的稿里才是碎片信号(见 sentenceCasedOf)
  if (lang !== "zh" && sentenceCased !== false && /^[a-zçğıöşü]/.test(lead)) codes.push("hook-fragment");
  else if (countUnits(text, lang === "zh" ? "chars" : "words") < minUnits) codes.push("hook-fragment");
  else if (HOOK_TRAIL_CONNECTORS[lang].includes(tokens[tokens.length - 1])) codes.push("hook-fragment");

  return { codes, notes };
}

/** 相似度判定时忽略的常见虚词(词级 Dice 用)。 */
const STOPWORDS: Record<AppLang, Set<string>> = {
  zh: new Set<string>(),
  tr: new Set(["bir", "bu", "ve", "ile", "için", "çok", "daha", "en", "da", "de", "ama", "ki", "mi", "mı"]),
  en: new Set(["the", "a", "an", "and", "or", "for", "with", "this", "that", "you", "your", "it", "is", "are", "of", "to", "in", "on"]),
};

/**
 * 相似度用的 token 集合:中文取相邻两字的 bigram(中文没有词边界),tr/en
 * 取折叠后的实词(丢掉两字母以下与虚词)。
 */
function shingles(text: string, lang: AppLang): Set<string> {
  const stripped = fold(text, lang).replace(/[\p{P}\p{S}]+/gu, lang === "zh" ? "" : " ").trim();
  if (!stripped) return new Set();
  if (lang === "zh") {
    const chars = Array.from(stripped.replace(/\s+/g, ""));
    if (chars.length === 1) return new Set(chars);
    const out = new Set<string>();
    for (let i = 0; i < chars.length - 1; i++) out.add(chars[i] + chars[i + 1]);
    return out;
  }
  return new Set(stripped.split(/\s+/).filter((w) => w.length >= 3 && !STOPWORDS[lang].has(w)));
}

/** Dice 系数(2|A∩B| / (|A|+|B|));任一方为空按 0。 */
function dice(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return (2 * inter) / (a.size + b.size);
}

/** 归一化比较键(标点/符号/空白全剥,整段完全一样 = 必然重复)。 */
function dupKey(text: string, lang: AppLang): string {
  return fold(text, lang).replace(/[\p{P}\p{S}\s]+/gu, "");
}

/**
 * 引文比对键:折叠大小写、标点换成空白、空白压成一个。
 * 用来校验评审交回的 hookFix 是不是片段里真实存在的一句话——模型可以差在
 * 标点上,但不能自己造句子。
 */
export function quoteKey(text: string, lang: AppLang): string {
  return fold(text, lang)
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const CODE_LABEL: Record<AppLang, Record<HookWarnCode, string>> = {
  zh: {
    empty: "字段是空的",
    "too-long": "超长",
    "generic-opener": "开头是套话(观众一看就知道要浪费时间)",
    "hashtag-in-title": "标题里塞了话题标签",
    duplicate: "与本批另一条几乎是同一句话",
    "angle-repeat": "与前面某条用了同一个钩子角度",
    "risk-word": "命中平台风险词",
    "no-anchor": "没有任何锚点(片里的数字/专名/原话一个都没进标题)",
    "topic-label": "写成了话题条目或模板问句",
    "flat-close": "以中性过程描述收尾(读完没有要补上的空)",
    "hook-filler-open": "开场句以口头语起句(第一秒等于没开始)",
    "hook-fragment": "开场句是半截话",
    "hook-interjection": "开场句整句都是口头语",
  },
  tr: {
    empty: "alan boş",
    "too-long": "çok uzun",
    "generic-opener": "açılış kalıp söz (izleyici zaman kaybedeceğini anlar)",
    "hashtag-in-title": "başlıkta hashtag var",
    duplicate: "partideki başka bir başlıkla neredeyse aynı",
    "angle-repeat": "önceki bir kayıtla aynı kanca açısı",
    "risk-word": "platform risk sözcüğü var",
    "no-anchor": "hiçbir çapa yok (klipteki sayı/isim/alıntı başlığa girmemiş)",
    "topic-label": "konu etiketi ya da kalıp soru olmuş",
    "flat-close": "nötr süreç tarifiyle bitiyor (kapatılacak bir boşluk kalmıyor)",
    "hook-filler-open": "açılış cümlesi dolgu sözcükle başlıyor (ilk saniye başlamamış gibi)",
    "hook-fragment": "açılış cümlesi yarım",
    "hook-interjection": "açılış cümlesinin tamamı dolgu",
  },
  en: {
    empty: "the field is empty",
    "too-long": "too long",
    "generic-opener": "generic opener (the viewer knows time is about to be wasted)",
    "hashtag-in-title": "the title carries a hashtag",
    duplicate: "nearly the same line as another item in this batch",
    "angle-repeat": "reuses the same hook angle as an earlier item",
    "risk-word": "hits a platform risk term",
    "no-anchor": "no anchor at all (none of the clip's numbers/names/quotes made it in)",
    "topic-label": "reads as a topic entry or a template question",
    "flat-close": "ends on a neutral process description (nothing left to close)",
    "hook-filler-open": "the opening line starts on filler (second one never begins)",
    "hook-fragment": "the opening line is a fragment",
    "hook-interjection": "the opening line is all filler",
  },
};

/**
 * 一批候选(同一提示词一次调用产出的)逐条质检。
 * 返回只含**有问题的**条目;干净的一批返回空数组(调用方据此省掉返工)。
 */
export function checkHookQuality(items: HookCandidate[], opts: { lang: AppLang; surface: HookSurface }): HookFlag[] {
  const { lang, surface } = opts;
  const cap = CAPS[surface];
  const field: "title" | "teaser" | "hook" =
    surface === "teaser" || surface === "variantTeaser" ? "teaser" : surface === "stage1Hook" ? "hook" : "title";
  const unitLabel = cap[lang].unit === "chars" ? (lang === "zh" ? "字" : "char") : lang === "zh" ? "词" : "words";
  // 强度判据只对 stage-1 的标题与开场句生效:发布文案/变体的既有行为一点不能动
  // (publish 那条路一有 flag 就多花一次返工调用,误报会直接变成成本)。
  const strengthOnTitle = surface === "stage1";
  const strengthOnHook = surface === "stage1Hook";
  const seen: Array<{ id: number; key: string; set: Set<string> }> = [];
  const seenAngles = new Map<HookAngleId, number>();
  const out: HookFlag[] = [];

  for (const item of items) {
    const text = (
      (field === "teaser" ? item.teaser : field === "hook" ? item.hook : item.title) ?? ""
    ).trim();
    const codes = new Set<HookWarnCode>();
    const notes: string[] = [];

    if (!text) {
      codes.add("empty");
    } else {
      const n = countUnits(text, cap[lang].unit);
      if (n > cap[lang].max) {
        codes.add("too-long");
        notes.push(`${n} > ${cap[lang].max} ${unitLabel}`);
      }
      if (field === "teaser" && countUnits(text, "chars") > TEASER_HARD_UNITS) {
        codes.add("too-long");
        notes.push(`> ${TEASER_HARD_UNITS} char (on-screen slice)`);
      }

      const head = fold(stripLead(text), lang);
      const opener = GENERIC_OPENERS[lang].find((p) => head.startsWith(p));
      if (opener) {
        codes.add("generic-opener");
        notes.push(`"${opener}"`);
      }
      if (text.includes("#")) codes.add("hashtag-in-title");

      // 风险词:标题与简介一起扫(与 lint 共用同一份规则表)
      const risky = [...lintText(text), ...(item.description ? lintText(item.description) : [])];
      if (risky.length > 0) {
        codes.add("risk-word");
        notes.push(risky.map((h) => `"${h.term}"`).join("/"));
      }

      // 强度判据(stage-1 专用):标题是不是写成了条目/中性陈述,开场句是不是
      // 口头语碎片。只做返工信号——采纳与否在 detect.ts 另有关(新文本必须真的
      // 少一个弱点),所以这里可以宽松一点,宁可多送一条去返工。
      if (strengthOnTitle) {
        const anchored = hasAnchor(text, lang);
        if (!anchored) codes.add("no-anchor");
        if (TOPIC_LABEL_RE[lang].test(text) || (TEMPLATE_QUESTION_RE[lang].test(text) && !anchored)) {
          codes.add("topic-label");
        }
        if (FLAT_CLOSE_RE[lang].test(text)) codes.add("flat-close");
      }
      if (strengthOnHook) {
        const opened = hookOpeningCodes(text, lang, sentenceCasedOf(item.clipText));
        for (const c of opened.codes) codes.add(c);
        notes.push(...opened.notes);
      }

      // 重复与角度:短标题不参与(误报太多)
      const units = countUnits(text, cap[lang].unit);
      if (units >= DUPLICATE_MIN_UNITS) {
        const key = dupKey(text, lang);
        const set = shingles(text, lang);
        const hit = seen.find((s) => s.key === key || dice(s.set, set) >= DUPLICATE_THRESHOLD);
        if (hit) {
          codes.add("duplicate");
          notes.push(`[${hit.id}]`);
        }
        seen.push({ id: item.id, key, set });
      }
      if (item.angle) {
        const first = seenAngles.get(item.angle);
        if (first !== undefined && items.length >= ANGLE_REPEAT_MIN_ITEMS) {
          codes.add("angle-repeat");
          notes.push(`${item.angle} = [${first}]`);
        } else if (first === undefined) {
          seenAngles.set(item.angle, item.id);
        }
      }
    }

    if (codes.size > 0) {
      out.push({ id: item.id, field, codes: [...codes], ...(notes.length > 0 ? { detail: notes.join("; ") } : {}) });
    }
  }
  return out;
}

/** 把质检结论写成给模型看的返工清单(简短、原生、带具体数字)。 */
export function hookFlagNotes(flags: HookFlag[], lang: AppLang): string {
  return flags
    .map((f) => {
      const label = f.codes.map((c) => CODE_LABEL[lang][c]).join("; ");
      return lang === "zh"
        ? `[${f.id}] ${label}${f.detail ? `(${f.detail})` : ""}`
        : `[${f.id}] ${label}${f.detail ? ` (${f.detail})` : ""}`;
    })
    .join("\n");
}

/**
 * 丢掉没有差异化价值的包装(变体):与原版或已保留的同批包装标题几乎一样、
 * 或者角度撞了。第一个满足条件的留下,后面的丢——顺序与 coverRank 因此不变。
 *
 * get/original 用取值函数传,避免变体模块的结构(angle 埋在 post 里)渗进来。
 */
export function filterDuplicatePackagings<T>(
  items: T[],
  get: (item: T) => { title: string; angle?: HookAngleId },
  original: { title: string; angle?: HookAngleId },
  lang: AppLang
): T[] {
  const keptKeys: Array<{ key: string; set: Set<string> }> = [];
  const keptAngles = new Set<HookAngleId>();
  const out: T[] = [];

  const originalKey = dupKey(original.title, lang);
  const originalSet = shingles(original.title, lang);
  if (originalKey) keptKeys.push({ key: originalKey, set: originalSet });
  if (original.angle) keptAngles.add(original.angle);

  for (const item of items) {
    const v = get(item);
    const title = v.title.trim();
    if (!title) continue;
    const key = dupKey(title, lang);
    const set = shingles(title, lang);
    const units = countUnits(title, "chars");
    const dup =
      keptKeys.some((s) => s.key === key) ||
      (units >= DUPLICATE_MIN_UNITS && keptKeys.some((s) => dice(s.set, set) >= DUPLICATE_THRESHOLD));
    if (dup) continue;
    if (v.angle && keptAngles.has(v.angle)) continue;
    keptKeys.push({ key, set });
    if (v.angle) keptAngles.add(v.angle);
    out.push(item);
  }
  return out;
}
