/**
 * Highlight detection orchestrator: transcript → LLM selections → reverse
 * matching → validated HighlightCandidate list.
 */
import type { Transcript, TranscriptSegment } from "../transcribe/types";
import type { MediaSignals } from "../signals";
import type { ReferenceProfile } from "../reference";
import type { ReviewRecord } from "../review-memory";
import type { PerformanceEntry } from "../performance-memory";
import type {
  HighlightCandidate,
  LlmConfig,
  PrefilterConfig,
  FunnelStats,
  ClipLength,
  PromptLangChoice,
  DetectStage,
} from "../../shared/api-types";
import {
  highlightSystemPrompt,
  buildHighlightPrompt,
  reviewSystemPrompt,
  buildReviewPrompt,
  extractJson,
  CLIP_LENGTH_RANGES,
  promptLanguage,
  type PromptLang,
  momentSystemPrompt,
  buildMomentPrompt,
  untitledTitle,
} from "./prompt";
import { resolveSelection, type RawSelection, type RawPart } from "./match";
import { prefilterTranscript } from "./prefilter";
import { detectClipCommands } from "./commands";
import { applyRuleGate, type GateTier } from "./gate";
import {
  checkHookQuality,
  fold,
  hardCodes,
  needsHookRepair,
  quoteKey,
  ungroundedSpans,
  weaknessCount,
  type HookWarnCode,
} from "../hook-quality";
import { utilityDensity, utilityBoost, UTILITY_SAVE_WORTHY } from "../../shared/utility-density";
import { clipDurationSec, MAX_PIECES, type ClipPiece } from "../../shared/pieces";
import { snapSelectionToCues } from "../../shared/boundary";
import { isLocalBaseUrl } from "../../shared/llm-preflight";
import { LLM_LOCAL_TIMEOUT_MS, LLM_REMOTE_TIMEOUT_MS, LlmTransportError, llmRequestBudget, modelErrorDetail, requestLlmText, retryAfterMs, type LlmRequestBudget } from "../llm-transport";
import { genrePreset, normalizeGenreId, type EvidenceClass } from "../genre";
import { normalizeMaxClips, normalizePromptLang } from "../../shared/detection-options";
import {
  fitMomentToSpeech,
  fuseMoments,
  shouldRunMoments,
  speechRatio,
  MOMENT_WEIGHTS,
  topMoments,
  type SignalMoment,
} from "./moments";
import { completeUtteranceTail, growUtteranceWindow } from "./complete";

/**
 * Pollinations' keyless tier serves a reasoning model with a small output
 * budget — without reasoning_effort:"low" it spends every token thinking and
 * returns empty content. Scoped to that host; real OpenAI rejects the param.
 */
export function extraParams(baseUrl: string): Record<string, unknown> {
  return /pollinations\.ai/i.test(baseUrl) ? { reasoning_effort: "low" } : {};
}

/**
 * Hybrid Qwen models default to thinking on several OpenAI-compatible hosts.
 * Highlight detection needs a short structured answer; spending the whole
 * completion budget on hidden reasoning produces an empty `content` field.
 * Keep this scoped to model ids that document the switch so ordinary OpenAI
 * compatible providers are not sent an unsupported parameter.
 */
export function thinkingParams(model: string): Record<string, unknown> {
  return /(?:^|[/:-])qwen3(?:[.:-]|$)|(?:^|[/:-])qwq(?:[.:-]|$)/i.test(model)
    ? { enable_thinking: false }
    : {};
}

/** 单次调用的输出预算。注意:思考型模型的推理 token 也计入这份预算。 */
export const MAX_TOKENS = 4000;

/**
 * 结构化抽取(爆点/复评)的温度:这些调用要的是**判读**,不是创作——0.6 的
 * 采样温度会让同一份转写两次跑出不同的 id 与分数,重跑对不上账。0.2 仍留一点
 * 余地(同一段话换种说法),但 score/momentId 这种字段基本稳定。
 */
export const JSON_TEMPERATURE = 0.2;
/** 创作类调用(标题/开场句)的温度:这里要的是措辞多样,不是复现。 */
export const CHAT_TEMPERATURE = 0.6;
/** 空正文重试的放大预算:思考型模型把常规预算全烧在推理上时,给足空间再试一次。 */
export const RETRY_MAX_TOKENS = 16000;

/** 一次 chat 调用的三元结果:正文之外还带推理轨迹与收尾原因,供空响应诊断。 */
interface ChatAttempt {
  content: string;
  /** 思考型模型的推理轨迹(reasoning_content 或 OpenRouter 风格的 reasoning)。 */
  reasoning: string;
  finishReason: string;
}

/** 发一次 OpenAI 兼容请求。网络/HTTP/解析错误都带可执行的指引。 */
async function chatAttempt(
  llm: LlmConfig,
  system: string,
  user: string,
  signal: AbortSignal | undefined,
  maxTokens: number,
  budget: LlmRequestBudget,
  includeThinkingParam = true,
  /** JSON 模式:要判读结果而不是措辞,见 JSON_TEMPERATURE。 */
  json = false,
  /** 允许发 response_format;服务商拒绝时由调用方关掉再来一次。 */
  includeJsonParam = json
): Promise<ChatAttempt> {
  const url = `${llm.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  let res: Awaited<ReturnType<typeof requestLlmText>>;
  try {
    res = await requestLlmText(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${llm.apiKey}`,
      },
      body: JSON.stringify({
        model: llm.model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        temperature: json ? JSON_TEMPERATURE : CHAT_TEMPERATURE,
        max_tokens: maxTokens,
        // 结构化调用让服务端自己保证「这是 JSON」——提示词做不到这件事,
        // 实测主流服务商偶发在 JSON 中间吐杂质 token。不支持的网关见下。
        ...(includeJsonParam ? { response_format: { type: "json_object" } } : {}),
        ...extraParams(llm.baseUrl),
        ...(includeThinkingParam ? thinkingParams(llm.model) : {}),
      }),
    }, { signal, budget });
  } catch (e) {
    signal?.throwIfAborted();
    if (e instanceof LlmTransportError) throw e;
    // 连不上最常见的场景是「选了本地 Ollama 但没装/没启动」(issue #6)——
    // 报错必须告诉用户下一步做什么,一句 fetch failed 只会把人留在原地
    const hint = isLocalBaseUrl(llm.baseUrl)
      ? "本机 LLM 服务没有响应:若用 Ollama,请先到 ollama.com 安装并启动,再运行 ollama pull 拉取模型;或点「连接 AI 模型」换云端供应商,填 API Key 即用。/ Local LLM not responding: install & start Ollama (ollama.com) and pull the model, or switch to a cloud provider with an API key."
      : "请检查网络连接,并确认 Base URL 填写正确。/ Check your network and verify the Base URL.";
    throw new Error(`无法连接 LLM 服务 / cannot reach LLM endpoint\n${hint}`);
  }
  const text = res.text;
  if (!res.ok) {
    // Ollama 在跑但模型没拉:404 补一句拉取命令,免得用户以为软件坏了
    const retryWait = retryAfterMs(res.headers.get("retry-after"));
    const hint = isLocalBaseUrl(llm.baseUrl) && res.status === 404
      ? `\n本机可能还没拉取这个模型:先运行 ollama pull ${llm.model} / model likely not pulled yet: run ollama pull ${llm.model}`
      : res.status === 429 || res.status === 503
        ? retryWait !== null && retryWait > 0
          ? `\n服务商建议等待 ${Math.ceil(retryWait / 1000)} 秒后重试。/ Retry after ${Math.ceil(retryWait / 1000)} seconds.`
          : "\n服务暂时不可用或额度受限，请稍后重试并检查服务状态与额度。/ Check service availability and quota, then retry later."
        : "";
    throw new Error(`LLM 请求失败 / LLM request failed (HTTP ${res.status}): ${modelErrorDetail(text, llm.apiKey)}${hint}`);
  }
  let data: {
    choices?: Array<{
      finish_reason?: string;
      text?: string;
      message?: {
        content?: string | Array<{ type?: string; text?: unknown }>;
        reasoning_content?: string;
        reasoning?: string;
      };
    }>;
  };
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("LLM 返回非 JSON 响应，请检查 Base URL。/ Non-JSON response; check the Base URL.");
  }
  const choice = data?.choices?.[0];
  const msg = choice?.message;
  const content = Array.isArray(msg?.content)
    ? msg.content
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .join("")
    : typeof msg?.content === "string"
      ? msg.content
      : typeof choice?.text === "string"
        ? choice.text
        : "";
  return {
    content: content.trim(),
    reasoning: (
      (typeof msg?.reasoning_content === "string" && msg.reasoning_content) ||
      (typeof msg?.reasoning === "string" && msg.reasoning) ||
      "").trim(),
    finishReason: String(choice?.finish_reason ?? ""),
  };
}

/**
 * Call an OpenAI-compatible chat endpoint. Throws with an actionable message.
 *
 * 空正文的三层处理(issue #8,多家平台的「深度思考」模型都会踩):
 * 1. 思考型模型把 4k 预算全烧在推理上(finish=length、只有 reasoning 没有
 *    content)——换 4 倍预算自动重试一次,多数场景直接救活;
 * 2. 个别网关把正文错放进 reasoning 字段(模型正常收尾但 content 为空)——
 *    直接取 reasoning 交给下游解析,解析不动自会走既有重试;
 * 3. 仍然空:按证据分因报错(思考模型烧预算/安全审查拦截/服务端偶发),
 *    每条都告诉用户下一步换什么。
 */
export async function chatComplete(
  llm: LlmConfig,
  system: string,
  user: string,
  signal?: AbortSignal,
  /** 结构化调用:发 response_format 并降温度(见 JSON_TEMPERATURE)。 */
  json = false
): Promise<string> {
  // 参数回退与空正文重试共用时限和一次限流重试额度，不逐层放大请求次数。
  const budget = llmRequestBudget(isLocalBaseUrl(llm.baseUrl) ? LLM_LOCAL_TIMEOUT_MS : LLM_REMOTE_TIMEOUT_MS, 1);
  let includeThinkingParam = Object.keys(thinkingParams(llm.model)).length > 0;
  let includeJsonParam = json;
  let first: ChatAttempt;
  for (;;) {
    try {
      first = await chatAttempt(llm, system, user, signal, MAX_TOKENS, budget, includeThinkingParam, json, includeJsonParam);
      break;
    } catch (e) {
      // A strict OpenAI-compatible gateway may reject an optional parameter.
      // Drop only the one it named and send again; ordinary HTTP/auth failures
      // still throw. Each switch is dropped at most once, so this ends.
      const message = e instanceof Error ? e.message : String(e);
      if (!/HTTP 400/i.test(message)) throw e;
      // 网关不认 response_format(不少自建/中转端点直接 400):关掉它再来一次,
      // 提示词里的 JSON 说明还在,解析层照旧兜底。
      // 点名的参数优先;只说「不支持某参数」时先丢 response_format——它没了
      // 提示词里的 JSON 说明还在,而 enable_thinking 关系着思考模型会不会吐空。
      const namesJson = /response_format|json_object|json mode/i.test(message);
      const namesThinking = /thinking/i.test(message);
      const generic = /unknown parameter|unsupported/i.test(message);
      const dropJson = includeJsonParam && (namesJson || generic);
      const dropThinking = !dropJson && includeThinkingParam && (namesThinking || generic);
      if (!dropJson && !dropThinking) throw e;
      if (dropJson) includeJsonParam = false;
      if (dropThinking) includeThinkingParam = false;
    }
  }
  // 结构化调用撞上输出预算时拿到的是**半份 JSON**:原样返回,解析层必然失败,
  // 而 JSON 重试用的是同一份预算、会撞在同一处(实测:6 条复评就要 3900/4000 token)。
  // 当成"没拿到结果"处理,交给下面的放大预算重试一次。
  if (first.content && !(json && first.finishReason === "length")) return first.content;
  if (first.reasoning && first.finishReason !== "length") return first.reasoning;
  // 大预算重试自身的报错(比如超过模型输出上限的 400)不覆盖「空响应」这个
  // 更准的诊断;用户主动取消照常中断
  let retry: ChatAttempt | null = null;
  try {
    retry = await chatAttempt(llm, system, user, signal, RETRY_MAX_TOKENS, budget, includeThinkingParam, json, includeJsonParam);
  } catch (e) {
    if (signal?.aborted) throw e;
    if (e instanceof LlmTransportError) throw e;
  }
  if (retry?.content) return retry.content;
  if (retry?.reasoning && retry.finishReason !== "length") return retry.reasoning;
  const filtered = first.finishReason === "content_filter" || retry?.finishReason === "content_filter";
  // 没吐 reasoning 也可能在思考:部分服务商隐藏推理轨迹,但 finish=length
  // 且正文为空,预算只可能是被思考吃掉的
  const thinking =
    Boolean(first.reasoning || retry?.reasoning) ||
    first.finishReason === "length" ||
    retry?.finishReason === "length";
  const hint = filtered
    ? "内容被服务商的安全审查拦截了,请换一家供应商或换一段素材。/ Blocked by the provider's content filter — try another provider or different footage."
    : thinking
      ? "当前模型是「深度思考」模型,思考过程就把输出预算烧完了。请在模型列表换它的非思考版本(通常带 instruct/chat 字样,或平台上可关闭深度思考),或换常规对话模型。/ This is a reasoning model that spends the whole output budget thinking — switch to its non-thinking variant (usually named instruct/chat) or a regular chat model."
      : "服务商返回了空内容,可点重试;若持续出现请换个模型。/ The provider returned empty content — retry, or switch models if it persists.";
  throw new Error(`LLM 未返回内容 / empty LLM response\n${hint}`);
}

/** 要 JSON 的调用最多试几次(1 次重试)。 */
export const JSON_ATTEMPTS = 2;

/**
 * 要 JSON 的调用:解析失败就重来一次。
 *
 * 为什么需要:实测主流服务商会**偶发在 JSON 中间吐出杂质 token**——
 * `"score":数和 90`、`"endSegmentId": to 3`、`"momentId": vii`、`"score": —`
 * 都真实出现过,整份响应因此不是合法 JSON。这不是提示词能修的(同一份提示词
 * 重发一次就干净了),而不重试的代价是用户看到「找爆点失败」、整轮白跑。
 *
 * 只重试解析失败;网络/鉴权错误直接抛(重试也没用),用户取消立即中断。
 */
export async function chatCompleteJson<T>(
  llm: LlmConfig,
  system: string,
  user: string,
  parse: (content: string) => T,
  signal?: AbortSignal
): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < JSON_ATTEMPTS; i++) {
    // json:true → 服务端收 response_format,温度降到 0.2,判读结果更稳定。
    const content = await chatComplete(llm, system, user, signal, true);
    try {
      return parse(content);
    } catch (e) {
      if (signal?.aborted) throw e;
      lastErr = e;
    }
  }
  throw lastErr;
}

/**
 * 解析多片段拼接的 parts 数组(缺省/畸形一律当作没写,退回单段)。
 * 每段至少要有引文或有效句 id 才收;超过 MAX_PIECES 的多余段在 normalizePieces
 * 里按时长取舍,这里只做防爆量截断。
 */
export function parseParts(raw: unknown): RawPart[] | undefined {
  if (!Array.isArray(raw) || raw.length < 2) return undefined;
  const out: RawPart[] = [];
  for (const p of raw.slice(0, MAX_PIECES * 2)) {
    if (typeof p !== "object" || p === null) continue;
    const o = p as Record<string, unknown>;
    const quoteStart = String(o.quoteStart ?? "").trim();
    const startSegmentId = Number(o.startSegmentId);
    const endSegmentId = Number(o.endSegmentId);
    if (!quoteStart && !Number.isFinite(startSegmentId)) continue;
    out.push({
      startSegmentId: Number.isFinite(startSegmentId) ? startSegmentId : -1,
      endSegmentId: Number.isFinite(endSegmentId) ? endSegmentId : -1,
      quoteStart,
      quoteEnd: String(o.quoteEnd ?? "").trim(),
    });
  }
  return out.length >= 2 ? out : undefined;
}

/** Parse + validate the LLM's clips JSON into RawSelections (drops malformed rows). */
export function parseSelections(content: string, lang: PromptLang = "en"): RawSelection[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(content));
  } catch {
    throw new Error(`LLM 返回的内容不是合法 JSON / invalid JSON: ${content.slice(0, 200)}`);
  }
  const clips = (parsed as { clips?: unknown[] })?.clips;
  if (!Array.isArray(clips)) throw new Error("LLM 输出缺少 clips 数组 / missing clips array");
  const out: RawSelection[] = [];
  for (const c of clips) {
    if (typeof c !== "object" || c === null) continue;
    const r = c as Record<string, unknown>;
    const quoteStart = String(r.quoteStart ?? "").trim();
    const quoteEnd = String(r.quoteEnd ?? "").trim();
    const startSegmentId = Number(r.startSegmentId);
    const endSegmentId = Number(r.endSegmentId);
    if (!quoteStart && !Number.isFinite(startSegmentId)) continue;
    out.push({
      parts: parseParts(r.parts),
      title: String(r.title ?? "").trim() || untitledTitle(lang),
      hook: String(r.hook ?? "").trim(),
      coldOpenQuote: String(r.coldOpenQuote ?? "").trim() || undefined,
      score: Math.max(0, Math.min(100, Number(r.score) || 0)),
      reason: String(r.reason ?? "").trim(),
      startSegmentId: Number.isFinite(startSegmentId) ? startSegmentId : -1,
      endSegmentId: Number.isFinite(endSegmentId) ? endSegmentId : -1,
      quoteStart,
      quoteEnd,
      keywords: Array.isArray(r.keywords)
        ? r.keywords.map((k) => String(k).trim()).filter(Boolean).slice(0, 8)
        : [],
    });
  }
  return out;
}

/** 信号通道的一条选择:LLM 只报时刻编号,不引用原话。 */
export interface RawMomentPick {
  momentId: number;
  title: string;
  hook: string;
  score: number;
  reason: string;
  keywords: string[];
}

/** 解析信号通道的输出(畸形行丢弃)。 */
export function parseMomentPicks(content: string, lang: PromptLang = "en"): RawMomentPick[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(content));
  } catch {
    throw new Error(`LLM 返回的内容不是合法 JSON / invalid JSON: ${content.slice(0, 200)}`);
  }
  const clips = (parsed as { clips?: unknown[] })?.clips;
  if (!Array.isArray(clips)) throw new Error("LLM 输出缺少 clips 数组 / missing clips array");
  const out: RawMomentPick[] = [];
  for (const c of clips) {
    if (typeof c !== "object" || c === null) continue;
    const r = c as Record<string, unknown>;
    const momentId = Number(r.momentId);
    if (!Number.isFinite(momentId)) continue;
    out.push({
      momentId,
      title: String(r.title ?? "").trim() || untitledTitle(lang),
      hook: String(r.hook ?? "").trim(),
      score: Math.max(0, Math.min(100, Number(r.score) || 0)),
      reason: String(r.reason ?? "").trim(),
      keywords: Array.isArray(r.keywords)
        ? r.keywords.map((k) => String(k).trim()).filter(Boolean).slice(0, 8)
        : [],
    });
  }
  return out;
}

/** 落在 [startSec, endSec] 内的整句文本(信号候选的展示文本)。 */
export function textInRange(transcript: Transcript, startSec: number, endSec: number): string {
  return transcript.segments
    .filter((s) => s.endSec > startSec && s.startSec < endSec)
    .map((s) => s.text)
    .join(" ");
}

/**
 * 把 LLM 的时刻选择落成候选。时间完全由信号给定(不做任何反查),
 * boundary 标 "signal" —— UI 和回执要能看出这条不是按原话切的。
 */
export function momentsToCandidates(
  transcript: Transcript,
  moments: SignalMoment[],
  picks: RawMomentPick[]
): HighlightCandidate[] {
  const byId = new Map(moments.map((m) => [m.id, m]));
  const out: HighlightCandidate[] = [];
  for (const p of picks) {
    const m = byId.get(p.momentId);
    if (!m) continue; // 编号是编的,丢弃——绝不猜时间
    const text = textInRange(transcript, m.startSec, m.endSec);
    out.push({
      id: out.length + 1,
      startSec: m.startSec,
      endSec: m.endSec,
      text,
      title: p.title,
      hook: p.hook,
      score: p.score,
      reason: p.reason,
      boundary: "signal",
      // 关键词可能来自画面描述而非原话,所以这里不做"必须在片内出现"的过滤
      keywords: p.keywords,
      // 没有说话就没有字幕可配:这种候选一律不进推荐(窗口已按说话收拢,
      // 这里是最后一道防线——空片从来没有资格排在有内容的候选前面)
      recommended: text.trim().length > 0,
      reviewNote: "",
      signalEvidence: m.evidence,
    });
  }
  return out;
}

export interface ScoreDims {
  hook: number;
  flow: number;
  value: number;
  trend: number;
}

export interface ReviewVerdict {
  id: number;
  keep: boolean;
  /** 质量门三档(v0.13)。老模型不吐 verdict 时由 keep 推导(true→publish,false→review 保守档)。 */
  gate: GateTier;
  score: number;
  note: string;
  dims?: ScoreDims;
  dimNotes?: { hook: string; flow: string; value: string; trend: string };
  teaser?: string;
  /** 兑现分(v0.34):开头许诺的东西在片内有没有兑现,0-100。缺省=老模型没吐。 */
  payoff?: number;
  /** 兑现说明:哪一句兑现的(或「没有兑现」)。 */
  payoffNote?: string;
  /** 无缝循环(只对 ≤30 秒片段有意义);缺省=模型没判。 */
  loop?: boolean;
  /** 标题返工:评审顺手改掉套话/超长/条目式的候选标题;标题够好时留空。 */
  titleFix?: string;
  /**
   * 开场句返工:开场句是口头语碎片时,评审从片段文本里逐字挑出的更硬的一句。
   * 采纳前会校验它确实逐字存在于片段文本里(detect.ts applyReviews)。
   */
  hookFix?: string;
}

/** Hook rules the scroll; trend is the softest signal. */
const DIM_WEIGHTS: ScoreDims = { hook: 0.35, flow: 0.25, value: 0.25, trend: 0.15 };

/**
 * 兑现分下限(v0.34):低于此分说明开头抛的悬念/承诺在片内一直没落地。
 * 平台排序看的是「看完没有」,开头许诺不兑现正是划走的头号原因——所以
 * 这类片段从 publish 档降级到 review 档(只降不 drop,与 gate.ts 同规矩,
 * fail-open:模型没吐 payoff 就完全不干预)。
 */
export const PAYOFF_FLOOR = 45;

/** ≤此秒数的片段才判循环(30 秒以内一条就看完,复看几乎无成本)。 */
const LOOP_MAX_SEC = 30;

/** 循环干净的短片段加分:复看是白送的观看时长(排序看观看时长/次曝光)。 */
const LOOP_BOOST = 4;

/** Weighted composite of the four dimensions, 0-100. */
export function compositeScore(dims: ScoreDims): number {
  return Math.round(
    dims.hook * DIM_WEIGHTS.hook + dims.flow * DIM_WEIGHTS.flow + dims.value * DIM_WEIGHTS.value + dims.trend * DIM_WEIGHTS.trend
  );
}

/** Parse the stage-2 reviewer output (drops malformed rows). */
export function parseReviews(content: string): ReviewVerdict[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(content));
  } catch {
    throw new Error(`reviewer returned invalid JSON: ${content.slice(0, 200)}`);
  }
  const reviews = (parsed as { reviews?: unknown[] })?.reviews;
  if (!Array.isArray(reviews)) throw new Error("reviewer output missing reviews array");
  const out: ReviewVerdict[] = [];
  for (const r of reviews) {
    if (typeof r !== "object" || r === null) continue;
    const v = r as Record<string, unknown>;
    const id = Number(v.id);
    if (!Number.isFinite(id)) continue;
    const clamp = (x: unknown): number => Math.max(0, Math.min(100, Number(x) || 0));
    // four-dimension shape, with legacy single-score fallback
    const hasDims = ["hook", "flow", "value", "trend"].some((k) => Number.isFinite(Number(v[k])));
    const dims = hasDims
      ? { hook: clamp(v.hook), flow: clamp(v.flow), value: clamp(v.value), trend: clamp(v.trend) }
      : undefined;
    // 三档判决:非法/缺省时由 keep 推导——keep=false 走保守的 review 档
    // (老模型没见过 verdict 字段,不能把它的否决直接判成 drop)
    const rawVerdict = String(v.verdict ?? "");
    const gate: GateTier =
      rawVerdict === "publish" || rawVerdict === "review" || rawVerdict === "drop"
        ? rawVerdict
        : v.keep !== false
          ? "publish"
          : "review";
    out.push({
      id,
      keep: gate === "publish",
      gate,
      score: dims ? compositeScore(dims) : clamp(v.score),
      note: String(v.note ?? "").trim(),
      dims,
      dimNotes: dims
        ? {
            hook: String(v.hookNote ?? "").trim(),
            flow: String(v.flowNote ?? "").trim(),
            value: String(v.valueNote ?? "").trim(),
            trend: String(v.trendNote ?? "").trim(),
          }
        : undefined,
      teaser: String(v.teaser ?? "").trim().slice(0, 30) || undefined,
      // 兑现分:只在真吐了数字时收(缺省=老模型,不干预降级判断)
      payoff: Number.isFinite(Number(v.payoff)) ? clamp(v.payoff) : undefined,
      payoffNote: String(v.payoffNote ?? "").trim() || undefined,
      // 循环:只收真正的布尔值("false"/"no" 这类字符串不猜,宁可不加分)
      loop: typeof v.loop === "boolean" ? v.loop : undefined,
      // 标题返工:上限与 stage-1 标题同量级,超长直接丢(不给它机会写长)
      titleFix: String(v.titleFix ?? "").trim().slice(0, 40) || undefined,
      // 开场句返工:引文可能比标题长(一句话),上限放宽;是否真存在于片段见 applyReviews
      hookFix: String(v.hookFix ?? "").trim().slice(0, 200) || undefined,
    });
  }
  return out;
}

/** Merge verdicts onto candidates. Unreviewed ids stay recommended (fail-open). */
export function applyReviews(
  candidates: HighlightCandidate[],
  reviews: ReviewVerdict[],
  lang: PromptLang = "en"
): HighlightCandidate[] {
  const byId = new Map(reviews.map((r) => [r.id, r]));
  // 降级理由要给人看懂,所以跟着转写语言走(与 prompt.ts 同一套判断)
  const unpaidLabel = lang === "zh" ? "开头许诺未兑现" : lang === "tr" ? "Açılışın sözü tutulmuyor" : "hook promise never paid off";
  return candidates.map((c) => {
    const r = byId.get(c.id);
    if (!r) return c;
    const gateNotes = r.note ? [r.note] : [];
    // 兑现分不及线:从 publish 降到 review(只降不 drop,与 gate.ts 同规矩)。
    // 依据:平台排序看观看完成度,开头许诺不兑现的片段正是划走的主要来源。
    let gate: GateTier = r.gate;
    if (r.payoff !== undefined && r.payoff < PAYOFF_FLOOR && gate === "publish") {
      gate = "review";
      gateNotes.push(
        r.payoffNote ? `${unpaidLabel}(${r.payoff}/100):${r.payoffNote}` : `${unpaidLabel}(${r.payoff}/100)`
      );
    }
    // 无缝循环的短片段:复看是白送的观看时长,小幅加分(归一化前生效才影响排序)
    const score =
      r.loop === true && clipDurationSec(c) <= LOOP_MAX_SEC
        ? Math.min(100, (r.score || c.score) + LOOP_BOOST)
        : r.score || c.score;
    // 标题返工:评审顺手改的标题,采纳条件 = 不犯硬伤,并且真的更好(硬伤没了,
    // 或者强度弱点严格变少)。评审这一路是白捡的机会——stage-1 的标题没有第二
    // 次生成(再调一次 LLM 只为标题不值),但评审本来就在读这条片。
    const codesOf = (text: string): HookWarnCode[] =>
      checkHookQuality([{ id: c.id, title: text }], { lang, surface: "stage1" })[0]?.codes ?? [];
    // clipText 一起传:开场句的「小写起句」判据随这份稿的句首规范走,新旧两句
    // 必须用同一把尺子判,否则小写稿里返工永远谈不上「弱点变少」(见
    // hook-quality 的 sentenceCasedOf)。
    const hookCodesOf = (text: string): HookWarnCode[] =>
      checkHookQuality([{ id: c.id, title: c.title, hook: text, clipText: c.text }], {
        lang,
        surface: "stage1Hook",
      })[0]?.codes ?? [];
    const fix = r.titleFix?.trim();
    const oldTitleCodes = codesOf(c.title);
    const newTitleCodes = fix ? codesOf(fix) : [];
    // 出处检查:数字/引文必须真的在片段文本里。改标题最容易「补一个片段里
    // 没有的锚点」——那种标题最像爆款,却兑现不了,比原来的平标题更糟。
    const fixGrounded = fix ? ungroundedSpans(fix, c.text, lang).length === 0 : false;
    const titleFix =
      fix &&
      fix !== c.title &&
      fixGrounded &&
      hardCodes(newTitleCodes).length === 0 &&
      (hardCodes(oldTitleCodes).length > 0 || weaknessCount(newTitleCodes) < weaknessCount(oldTitleCodes))
        ? fix
        : undefined;
    // 开场句返工:必须是片段文本里逐字存在的一句话(只容标点差异),而且比现在
    // 这句在开场句判据上真的少一个弱点。换掉之后 cold-open 的兜底句也变成它
    // (coldopen.ts coldOpenQuoteText),片头预告顺手一起修好。
    const hookFixRaw = r.hookFix?.trim();
    const oldHookCodes = hookCodesOf(c.hook ?? "");
    const newHookCodes = hookFixRaw ? hookCodesOf(hookFixRaw) : [];
    const hookQuoteKey = quoteKey(hookFixRaw ?? "", lang);
    const hookFix =
      hookFixRaw &&
      hookFixRaw !== c.hook &&
      needsHookRepair(oldHookCodes) &&
      newHookCodes.length < oldHookCodes.length &&
      hookQuoteKey.length > 0 &&
      quoteKey(c.text, lang).includes(hookQuoteKey)
        ? hookFixRaw
        : undefined;
    return {
      ...c,
      ...(titleFix ? { title: titleFix } : {}),
      ...(hookFix ? { hook: hookFix } : {}),
      score,
      recommended: gate === "publish",
      reviewNote: r.note,
      // 质量门三档落进候选;drop 的理由必须让人看得见(UI 弃片折叠区展示)
      gate,
      gateNotes: gateNotes.length > 0 ? gateNotes : undefined,
      scoreDims: r.dims,
      dimNotes: r.dimNotes,
      teaser: r.teaser || undefined,
      payoff: r.payoff,
      payoffNote: r.payoffNote,
      loop: r.loop,
    };
  });
}

/**
 * Hold candidates the reviewer never saw at the review tier. A failed or
 * truncated review batch used to leave its ids `recommended`, so a broken call
 * became silent consent and hands-off export published them. Downgrade exactly
 * those ids (drop is never undone): a human still sees them, auto-export skips
 * them. Pure. */
export function holdUnreviewed(
  candidates: HighlightCandidate[],
  ids: Set<number>,
  lang: PromptLang = "en"
): HighlightCandidate[] {
  if (ids.size === 0) return candidates;
  const note =
    lang === "zh"
      ? "复评未覆盖这条,先降为待审"
      : lang === "tr"
        ? "Değerlendirme turu bu kesite ulaşmadı, incelemeye alındı"
        : "reviewer did not cover this clip — held for a human look";
  return candidates.map((c) =>
    ids.has(c.id)
      ? {
          ...c,
          recommended: false,
          gate: c.gate === "drop" ? "drop" : "review",
          gateNotes: [...(c.gateNotes ?? []), note],
        }
      : c
  );
}

/**
 * Rank-normalise scores the way commercial tools do: the displayed number is
 * a RANK dressed as a score, which sidesteps LLM score drift between runs.
 * Recommended clips land in 76-99 (single clip → 97); rejected ones in 50-70
 * so they always sort below every recommended clip. Order is preserved.
 */
export function normalizeScores(candidates: HighlightCandidate[]): HighlightCandidate[] {
  const assign = (group: HighlightCandidate[], top: number, bottom: number, single: number): Map<number, number> => {
    const ranked = [...group].sort((a, b) => b.score - a.score);
    const m = new Map<number, number>();
    ranked.forEach((c, i) => {
      m.set(c.id, ranked.length === 1 ? single : Math.round(top - ((top - bottom) * i) / (ranked.length - 1)));
    });
    return m;
  };
  const rec = assign(candidates.filter((c) => c.recommended), 99, 76, 97);
  const rej = assign(candidates.filter((c) => !c.recommended), 70, 50, 62);
  return candidates.map((c) => ({ ...c, score: (c.recommended ? rec : rej).get(c.id) ?? c.score }));
}

/** 实际占用的源片区间:多段拼接按段比,否则按整段跨度。 */
function occupiedRanges(c: HighlightCandidate): ClipPiece[] {
  return c.pieces && c.pieces.length > 1 ? c.pieces : [{ startSec: c.startSec, endSec: c.endSec }];
}

/**
 * Drop overlapping candidates, keeping higher scores (they arrive score-sorted).
 * 多段拼接按「段与段」比重叠——否则一条横跨十几分钟的拼接片会把中间所有
 * 候选全吃掉,而它其实只占用了两小段。
 */
export function dropOverlaps(candidates: HighlightCandidate[]): HighlightCandidate[] {
  const kept: HighlightCandidate[] = [];
  for (const c of [...candidates].sort((a, b) => b.score - a.score)) {
    const mine = occupiedRanges(c);
    const overlaps = kept.some((k) =>
      occupiedRanges(k).some((b) => mine.some((a) => a.startSec < b.endSec && a.endSec > b.startSec))
    );
    if (!overlaps) kept.push(c);
  }
  return kept.sort((a, b) => a.startSec - b.startSec).map((c, i) => ({ ...c, id: i + 1 }));
}

export interface DetectOutcome {
  candidates: HighlightCandidate[];
  /** 本地初筛生效时的漏斗统计;未启用或回退全文时缺省。 */
  funnel?: FunnelStats;
  /**
   * 复评有批次失败或漏评:这些 id 已降为 review 档,不会自动发布。
   * 无遗漏时缺省 —— 把「评审没看过」和「评审看过并放行」分开。
   */
  reviewIncomplete?: boolean;
}

/** Full detection pass. */
/**
 * 商品词确定性并入候选 keywords:片文本真实包含才算命中(拉丁忽略大小写),
 * 去重保序——关键词字幕的商品强调、发布文案的话题都从这里受益。纯函数。
 */
export function mergeProductKeywords(
  keywords: string[],
  clipText: string,
  products: string[],
  lang: PromptLang = "en"
): string[] {
  if (products.length === 0) return keywords;
  // Turkish folding, not toLowerCase(): "İ".toLowerCase() keeps a combining dot
  // (U+0307), so "İstanbul" would never match the "istanbul" captions spell.
  const lower = fold(clipText, lang);
  const hits = products.map((p) => p.trim()).filter((p) => p && lower.includes(fold(p, lang)));
  const seen = new Set(keywords.map((k) => fold(k, lang)));
  return [...keywords, ...hits.filter((h) => !seen.has(fold(h, lang)))];
}

/** 信号通道拿到的时间刻石上限:提示词里最多给 8 个选项(见 moments.MOMENT_PROMPT_MAX)。 */
export const MOMENT_CHANNEL_MAX = 12;

/**
 * 一次 stage-1 调用里最多要多少条候选。超过就分窗口(v0.35):此前无论要多少条都
 * 只有一次调用,长视频里模型只会挑「全场最好的 N 条」,其余部分等于没被读过——
 * 而条数调大的目的恰恰是覆盖面(不同话题/环节/时段的爆点各来一条)。
 */
export const STAGE1_PASS_MAX = 12;
/** 窗口数硬上限:候选再多也不把逐句稿切成碎片(切太碎就看不到上下文)。 */
export const MAX_STAGE1_PASSES = 4;
/** 一个窗口至少要这么多句,否则少切几刀——短片不该被硬切成 4 份。 */
export const MIN_WINDOW_SEGMENTS = 8;
/** 在途 LLM 请求上限(与 prefilter 的 PREFILTER_CONCURRENCY 同一思路)。 */
export const LLM_PARALLEL = 2;
/**
 * stage-2 每批复评多少条:单批输出必须留在 MAX_TOKENS(4000)之内。
 *
 * 实测(2026-11,真实端点 + 6 条真实候选):复评一条约 650 token——四维各带一句
 * 理由,加上 payoff/teaser/titleFix/note,比注释里老估的 200-250 高得多。12 条一批
 * 需要约 7800 token,必然被 max_tokens 截断成半份 JSON,整批复评 fail-open 掉,
 * 用户看到的是「一条都不可发布」。5 条 ≈ 3300 token,留出余量。
 */
export const REVIEW_BATCH = 5;

export interface Stage1Plan {
  windows: TranscriptSegment[][];
  /** 每个窗口向模型要多少条(单窗口时就是用户要的条数,行为与旧版一致)。 */
  cap: number;
}

/**
 * 把逐句稿按时间切成 stage-1 的窗口(纯函数,可单测)。
 * 条数 ≤ STAGE1_PASS_MAX 时只返回一个窗口 = 旧行为。
 */
export function planStage1(segments: TranscriptSegment[], limit: number): Stage1Plan {
  if (limit <= STAGE1_PASS_MAX) return { windows: [segments], cap: limit };
  const bySegments = Math.floor(segments.length / MIN_WINDOW_SEGMENTS);
  const passes = Math.max(1, Math.min(MAX_STAGE1_PASSES, Math.ceil(limit / STAGE1_PASS_MAX), bySegments));
  if (passes <= 1) return { windows: [segments], cap: limit };
  const size = Math.ceil(segments.length / passes);
  const windows: TranscriptSegment[][] = [];
  for (let i = 0; i < segments.length; i += size) windows.push(segments.slice(i, i + size));
  // 每窗留一点余量:窗口不重叠,给少了某一窗会因为「宁缺毋滥」直接交白卷
  return { windows, cap: Math.ceil(limit / windows.length) + 2 };
}

/** 有界并发跑一组任务:单个失败不影响其余,结果按输入顺序回填。 */
async function runPool<T>(
  tasks: Array<() => Promise<T>>,
  concurrency: number
): Promise<Array<{ value?: T; error?: unknown }>> {
  const out: Array<{ value?: T; error?: unknown }> = tasks.map(() => ({}));
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(concurrency, tasks.length)) }, async () => {
      while (next < tasks.length) {
        const i = next++;
        try {
          out[i] = { value: await tasks[i]() };
        } catch (e) {
          out[i] = { error: e };
        }
      }
    })
  );
  return out;
}

export async function detectHighlights(
  transcript: Transcript,
  llm: LlmConfig,
  signal?: AbortSignal,
  signals?: MediaSignals,
  prefilter?: PrefilterConfig | null,
  length?: ClipLength,
  products?: string[],
  reference?: ReferenceProfile,
  reviewMemory?: ReviewRecord[],
  /** 直播品类判据(内置预设 id + 用户自定义文本,见 core/genre.ts)。 */
  genre?: { id?: string; custom?: string },
  /** 用户点题:重点找什么/明确排除什么(v0.13,见 prompt.briefSection)。 */
  brief?: { focus?: string; exclude?: string },
  /** 用户导入的真实发布表现(本地记忆,只注入高/低表现摘要)。 */
  performanceMemory?: PerformanceEntry[],
  maxClips?: number,
  /** 提示词语言覆盖(auto/zh/tr/en);导入字幕没有引擎语言时靠它兜底。 */
  promptLang?: PromptLangChoice,
  /**
   * 粗粒度阶段回调(桌面进度提示用)。只报这个函数自己能看见的三步:预筛、
   * 逐句挑段、盲评复核;参考片/信号/转写这些发生在本函数之外或在其它模块。
   */
  onStage?: (stage: DetectStage) => void
): Promise<DetectOutcome> {
  if (transcript.segments.length === 0) return { candidates: [] };
  // 语言一次判定,贯穿提示词、规则门与加分理由(zh/tr/en,tr 不再借 en 文案)
  const lang = promptLanguage(transcript, normalizePromptLang(promptLang));
  const limit = normalizeMaxClips(maxClips);

  // 主播口令打点(v0.13):「这段剪下来/clip that」是主播自证的爆点,纯文本
  // 扫描零成本,所有调用方(桌面/watch/MCP)自动获得。滞后标记的用法交给
  // 提示词交代(内容在口令之前)。
  const commandMarks = detectClipCommands(transcript);
  if (commandMarks.length > 0) {
    signals = { loudPeaks: [], cutDense: [], ...signals, clipCommandMarks: commandMarks };
  }

  // 两级漏斗第一级:本地小模型圈入围区间,云端只精读入围部分。
  // 任何失败静默回退全文(反查仍然用全量转写,所以下游完全无感)。
  let promptTranscript = transcript;
  let funnel: FunnelStats | undefined;
  if (prefilter?.baseUrl && prefilter.model) {
    onStage?.("prefilter");
    const local: LlmConfig = { baseUrl: prefilter.baseUrl, apiKey: "ollama", model: prefilter.model };
    const outcome = await prefilterTranscript(transcript, local, chatComplete, signal, lang).catch((e) => {
      // 上游主动取消要中断整个检测;其余错误回退全文
      if (signal?.aborted) throw e;
      return null;
    });
    if (outcome) {
      promptTranscript = outcome.transcript;
      funnel = outcome.funnel;
    }
  }

  // 条数多时按窗口分别精读(见 planStage1):单次调用只挑得出「全场最好的 N 条」,
  // 长视频的其余部分等于没读过。窗口切的是漏斗之后的稿(不然漏斗白做),而候选
  // 反查永远走全量转写,所以窗口边界不会影响落地。
  // 已知取舍:窗口之间不重叠,横跨窗口边界的「立誓→打脸」远距拼接可能漏掉;
  // 默认路径(≤ STAGE1_PASS_MAX 条)仍是单次全文,那种远距拼接照旧能选。
  const system = highlightSystemPrompt(promptTranscript, length, products ?? [], reference, reviewMemory, genre, brief, performanceMemory, lang);
  const plan = planStage1(promptTranscript.segments, limit);
  const multi = plan.windows.length > 1;
  onStage?.("select");
  const passes = await runPool(
    plan.windows.map((windowSegments, i) => () =>
      chatCompleteJson(
        llm,
        system,
        multi
          ? buildHighlightPrompt(
              // 语言写死成已判定的 lang:子集里 auto 会被重新猜一遍,多说话人标记也可能丢
              { ...promptTranscript, language: lang, segments: windowSegments },
              plan.cap,
              signals,
              { index: i + 1, total: plan.windows.length },
              lang
            )
          : buildHighlightPrompt(promptTranscript, limit, signals, undefined, lang),
        (content) => parseSelections(content, lang),
        signal
      )
    ),
    LLM_PARALLEL
  );
  signal?.throwIfAborted();
  const passed = passes.filter((p) => p.value !== undefined).map((p) => p.value!);
  // 一个窗口挂了只少一份覆盖面;全挂才等于旧版的失败
  if (passed.length === 0) throw passes[0].error ?? new Error("highlight selection failed");
  const selections = passed.flat();

  // 档位区间就是硬界。下界过去是 0.5× 容差(标准档 4 秒)——那正是 6–10 秒的
  // 碎片活下来的原因;现在短于下限的候选先按整句长大(见 growUtteranceWindow),
  // 长不起来才丢。
  const { minSec: lo, maxSec: hi } = CLIP_LENGTH_RANGES[length ?? "standard"];
  const candidates: HighlightCandidate[] = [];
  for (const sel of selections) {
    const resolved = resolveSelection(transcript, sel);
    if (!resolved) continue;
    // Imported subtitles carry real cue times but estimated word times: a cut
    // snapped to such a word can land mid-sentence. Snap only short hops to the
    // cue boundary; cuts with real word timings are untouched.
    const snappedToCues = snapSelectionToCues(transcript, resolved);
    // 尾部补齐:导入字幕里一句话常被切成好几个 kutu,切在 kutu 尾=最后一句只
    // 剩一半。多段拼接不补——各段的尾本来就是 LLM 挑的完整意思。
    const tailed =
      (snappedToCues.pieces?.length ?? 0) > 1
        ? snappedToCues
        : (() => {
            const tail = completeUtteranceTail(transcript, snappedToCues.endSec, {
              capSec: snappedToCues.startSec + hi,
            });
            return tail.extendedSec <= 0
              ? snappedToCues
              : {
                  ...snappedToCues,
                  endSec: tail.endSec,
                  text: textInRange(transcript, snappedToCues.startSec, tail.endSec),
                };
          })();
    // 短窗口按整句长大:LLM 引的常常只有一句(实测 30 个候选里 12 个短于 15 秒),
    // 按长度直接丢掉等于把它挑中的爆点白扔。多段拼接不长大——各段的边界就是
    // LLM 分开框出来的「对照」,往外扩会把中间那段无关的话又吃回来。
    const bounded =
      (tailed.pieces?.length ?? 0) > 1
        ? tailed
        : (() => {
            const grown = growUtteranceWindow(transcript, tailed.startSec, tailed.endSec, { minSec: lo, maxSec: hi });
            return grown.addedCues <= 0
              ? tailed
              : {
                  ...tailed,
                  startSec: grown.startSec,
                  endSec: grown.endSec,
                  text: textInRange(transcript, grown.startSec, grown.endSec),
                };
          })();
    // 时长按「成片时长」算:多段拼接是各段之和,不是跨度(跨度可能有十几分钟)
    const dur = clipDurationSec(bounded);
    if (dur < lo || dur > hi) continue;
    candidates.push({
      id: candidates.length + 1,
      startSec: bounded.startSec,
      endSec: bounded.endSec,
      pieces: bounded.pieces,
      text: bounded.text,
      title: sel.title,
      hook: sel.hook,
      coldOpenQuote: sel.coldOpenQuote,
      score: sel.score,
      reason: sel.reason,
      boundary: resolved.boundary,
      // keep only keywords the clip actually contains — hallucinated ones
      // would silently no-op in caption highlighting anyway;商品词命中的
      // 确定性补齐(不依赖 LLM 记得写),关键词字幕/发布文案都能吃到
      keywords: mergeProductKeywords(
        sel.keywords.filter((k) => fold(resolved.text, lang).includes(fold(k, lang))),
        resolved.text,
        products ?? [],
        lang
      ),
      recommended: true,
      reviewNote: "",
    });
  }
  const textKept = dropOverlaps(candidates);

  // 信号驱动通道:文字稿没内容的品类(舞见/萌宠/美食/户外/游戏/电台…)靠
  // 引用原话根本挑不出东西,改从视听信号融合出的「高能时刻」里挑。
  // fail-open:这一路任何失败都只是没有额外候选,绝不拖垮文本通道的结果。
  const evidence: EvidenceClass = genrePreset(normalizeGenreId(genre?.id)).evidence;
  const ratio = speechRatio(transcript);
  let momentKept: HighlightCandidate[] = [];
  if (signals && shouldRunMoments(evidence, ratio, textKept.length)) {
    momentKept = await detectMoments(transcript, llm, signals, evidence, length, signal, Math.min(limit, MOMENT_CHANNEL_MAX), lang).catch((e) => {
      if (signal?.aborted) throw e;
      return [];
    });
  }

  const kept = dropOverlaps([...textKept, ...momentKept].filter((candidate) =>
    length !== "extended" || (clipDurationSec(candidate) >= lo && clipDurationSec(candidate) <= hi)
  ));
  if (kept.length === 0) return { candidates: kept, funnel };

  // Stage 2: adversarial review — a stricter pass judges each clip's hook,
  // completeness and standalone value; weak clips get flagged (not silently
  // dropped) so the UI can default-deselect them and hands-off mode skips
  // them. Fail-open: a broken review call must never take down detection.
  // 复评的上下文用全量转写(不是漏斗后的)——评审要看片段前后文防断章取义。
  //
  // 信号候选**不送复评**:复评的四个维度(钩子/结构/价值/热点)全部按"读文本"
  // 打分,拿它去评一段跳舞或萌宠,必然全判死刑——那正是这条通道要救的品类。
  // applyReviews 对没评到的 id 本来就保持原样(fail-open),所以直接跳过即可。
  // 质量门规则层收尾:无论复评走不走/成不成,确定性硬伤检查都要跑
  // (只降档到 review、不 drop,fail-open 见 gate.ts)。
  // 实用密度在复评之后加分(复评会覆写 score),在归一化之前(要影响排序)。
  const publishable = (c: HighlightCandidate): number => Number(c.recommended && (c.gate === undefined || c.gate === "publish"));
  const finish = (list: HighlightCandidate[]): HighlightCandidate[] =>
    applyRuleGate(transcript, normalizeScores(applyUtilitySignal(list, lang)), lang)
      // Choose the strongest usable candidates before restoring timeline order.
      // Taking the earliest N first can discard every publishable late highlight.
      .sort((a, b) => publishable(b) - publishable(a) || b.score - a.score)
      .slice(0, limit)
      .sort((a, b) => a.startSec - b.startSec);
  // 画面品类(跳舞/才艺/美食)的信号候选仍然不送复评:复评的四个维度全靠读
  // 文本打分,拿它评一段跳舞必然全判死刑——那正是这条通道要救的品类。
  // 但反应/对话品类里信号只负责「选窗口」,窗口里的话值不值得发复评有资格说话:
  // 实测(漂流直播项目)不评就让一条空文本的信号候选以 99 分压过所有真实内容。
  const reviewSignals = evidence !== "visual";
  const reviewable = kept.filter((c) => reviewSignals || c.boundary !== "signal");
  if (reviewable.length === 0) return { candidates: finish(kept), funnel };
  const allReviewableIds = new Set(reviewable.map((c) => c.id));
  try {
    // 分批复评:REVIEW_SHAPE 每条约 200-250 token,40 条挤一次会撞上 MAX_TOKENS
    // 截断 JSON(整轮复评 fail-open 掉)。分批后单批仍留在预算内,并且能并行。
    const batches = Array.from(
      { length: Math.ceil(reviewable.length / REVIEW_BATCH) },
      (_, i) => reviewable.slice(i * REVIEW_BATCH, (i + 1) * REVIEW_BATCH)
    );
    onStage?.("review");
    const settled = await runPool(
      batches.map((batch) => () =>
        chatCompleteJson(llm, reviewSystemPrompt(transcript, lang), buildReviewPrompt(transcript, batch, lang), parseReviews, signal)
      ),
      LLM_PARALLEL
    );
    signal?.throwIfAborted();
    // applyReviews 按 id 认领,所以跨批合并安全;缺评的 id 走 holdUnreviewed
    const reviews = settled.flatMap((s) => s.value ?? []);
    const reviewedIds = new Set(reviews.map((r) => r.id));
    const missing = new Set([...allReviewableIds].filter((id) => !reviewedIds.has(id)));
    const reviewed = reviews.length === 0 ? kept : applyReviews(kept, reviews, lang);
    return {
      candidates: finish(holdUnreviewed(reviewed, missing, lang)),
      funnel,
      ...(missing.size > 0 ? { reviewIncomplete: true } : {}),
    };
  } catch (e) {
    if (signal?.aborted) throw e;
    return {
      candidates: finish(holdUnreviewed(kept, allReviewableIds, lang)),
      funnel,
      reviewIncomplete: true,
    };
  }
}

/**
 * 实用密度第十路信号(v0.14,纯函数):文本候选测「值得收藏」的信息浓度
 * (步骤/清单/具体数字/方法论),达线小幅加分、打标 utility、理由追加说明。
 * 依据:收藏率已是第一权重(慢推流 7 天评估看收藏与回搜),「有用」是与
 * 「精彩」不同的维度——密度只做加分项,不推翻爆点排序。信号候选跳过
 * (它们不是按文本立身的)。
 */
export function applyUtilitySignal(candidates: HighlightCandidate[], lang: PromptLang): HighlightCandidate[] {
  return candidates.map((c) => {
    if (c.boundary === "signal") return c;
    const u = utilityDensity(c.text);
    if (u.score < UTILITY_SAVE_WORTHY) return c;
    const note =
      lang === "zh"
        ? `实用密度 ${u.score}/10(${u.hits.slice(0, 3).join("/")}),可收藏内容`
        : lang === "tr"
          ? `bilgi yoğunluğu ${u.score}/10 (${u.hits.slice(0, 3).join("/")}), kaydedilesi içerik`
          : `utility density ${u.score}/10 (${u.hits.slice(0, 3).join("/")}), save-worthy`;
    return {
      ...c,
      score: Math.min(99, c.score + utilityBoost(u.score)),
      utility: u,
      reason: c.reason ? `${c.reason};${note}` : note,
    };
  });
}

/**
 * 信号通道的一趟检测:融合信号取时刻 → LLM 按编号挑 → 落成候选。
 * 时间全程由信号给定,LLM 不需要(也不允许)引用原话。
 */
export async function detectMoments(
  transcript: Transcript,
  llm: LlmConfig,
  signals: MediaSignals,
  evidence: EvidenceClass,
  length: ClipLength | undefined,
  signal?: AbortSignal,
  maxClips?: number,
  /** 已判定的提示词语言;省略时按 döküm 自行判定(旧的直接调用方式)。 */
  langOverride?: PromptLang | PromptLangChoice
): Promise<HighlightCandidate[]> {
  const range = CLIP_LENGTH_RANGES[length ?? "standard"];
  // words 类走到这里说明是"说话太少/文本通道没产出"触发的,按 reaction 权重兜底
  const weights = MOMENT_WEIGHTS[evidence === "visual" ? "visual" : "reaction"];
  // 融合出来的全量时刻按热度收敛到提示词上限——给太多选项反而让模型交白卷
  const moments = topMoments(
    fuseMoments(signals, transcript.durationSec, {
      weights,
      minSec: range.minSec,
      maxSec: range.maxSec,
    })
      .map((m) => {
        // 窗口里没人说话的"高能时刻"不是切片:收拢到说话区间,空了就丢
        const fit = fitMomentToSpeech(transcript, m.startSec, m.endSec);
        if (!fit) return null;
        const endSec = Math.min(fit.endSec, fit.startSec + range.maxSec);
        // 信号窗口和文本通道同一套长度规则:短了先按整句长大,长不到下限才丢
        const grown = growUtteranceWindow(transcript, fit.startSec, endSec, {
          minSec: range.minSec,
          maxSec: range.maxSec,
        });
        return grown.ok ? { ...m, startSec: grown.startSec, endSec: grown.endSec } : null;
      })
      .filter((m): m is SignalMoment => m !== null)
  );
  if (moments.length === 0) return [];

  const lang = promptLanguage(transcript, langOverride);
  const picks = await chatCompleteJson(
    llm,
    momentSystemPrompt(lang),
    buildMomentPrompt(
      moments.map((m) => ({
        id: m.id,
        startSec: m.startSec,
        endSec: m.endSec,
        evidence: m.evidence,
        text: textInRange(transcript, m.startSec, m.endSec),
      })),
      maxClips === undefined ? 4 : Math.min(normalizeMaxClips(maxClips), MOMENT_CHANNEL_MAX),
      lang
    ),
    (content) => parseMomentPicks(content, lang),
    signal
  );
  return momentsToCandidates(transcript, moments, picks).map((c) => {
    // 信号切点是热度曲线的,不是句子的:尾部同样要补齐到句子结束
    const tail = completeUtteranceTail(transcript, c.endSec, { capSec: c.startSec + range.maxSec });
    if (tail.extendedSec <= 0) return c;
    return { ...c, endSec: tail.endSec, text: textInRange(transcript, c.startSec, tail.endSec) };
  });
}
