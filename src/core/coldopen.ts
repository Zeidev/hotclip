/**
 * 高潮前置(cold-open):把切片内最炸的钩子句剪成迷你片拼到开头,再接完整
 * 正片(播到原位置时原样重复——综艺/切片圈通行手法)。前 3 秒抓不住人就
 * 划走,这是短视频完播率的命门;商业工具把 AI Hook 锁在付费档。
 * 本模块只做纯决策(钩子句定位+取舍),拼接由导出层用 concatClips 完成。
 *
 * 两种迷你片:
 *  - planColdOpen:钩子**句**前置(1-4s,靠转写反查,信息型钩子)
 *  - planFlashForward:爆点**画面**闪现(下限 0.3s、上限 3s,靠响度峰值事件
 *    定位后按词边界扩到整句,视觉型钩子)——2026 调研:全网仅 0.04% 切片有
 *    visual hook,flash-forward(闪现结局再切回开头)是被人类工艺与开源实现
 *    互证的空白手法。素材优先级见 planCrucialLine:有最炸台词时闪那句话
 *    (原速可听清),没有才闪响度峰画面。
 */
import type { TranscriptWord } from "../shared/api-types";
import { buildTokenIndex, matchQuote } from "./highlight/match";

export interface ColdOpenPlan {
  startSec: number;
  endSec: number;
}

/** 迷你片太短观众接收不到信息(通行下限约 1 秒/半句话)。 */
export const COLD_OPEN_MIN_SEC = 1;
/** 超过 3-4 秒还没进正片就开始掉人(OpusClip 方法论:2-2.5 秒内交付完毕)。 */
export const COLD_OPEN_MAX_SEC = 4;
/**
 * 爆点距开头太近时再前置一遍显得机械重复,通行建议 <10-15 秒就跳过。
 *
 * 实测(本机 13 个项目 / 162 条真实候选):153 条钩子能在词流里定位,其中 149 条
 * 命中在切片开头 1 秒内(146 条逐字就是切片首句,首词延迟 0.00s),只有 4 条落在
 * 1-8 秒。原因是转写稿模式的选段提示词要求「钩子原文 = 切片的开场句」(见
 * highlight/prompt.ts),切片本身就从句首开剪——此时前置等于把开场句连着重播。
 * 所以拿 hook 当前置素材等于把开场句连着重播(守卫拒掉是对的);前置素材改从
 * coldOpenQuote 取(见下),hook 只在它缺席时兜底——那时这条路径基本只在提示词被
 * 违反时才会触发,闪现冷开场(planFlashForward)才是主力。两条实测样例钉在
 * __tests__/coldopen.test.ts 里。
 */
export const COLD_OPEN_SKIP_NEAR_START_SEC = 10;

/**
 * 前置迷你片用哪段文字(纯函数):
 * - 选段输出里明确标了 coldOpenQuote(「片段中段最炸、但不在开头的一句」)就用它;
 *   这条字段存在的理由:转写模式的 hook 按提示词定义就是**片段首句**,
 *   拿它当前置预览等于把开场句重播一遍(planColdOpen 的 near-start 守卫会拒掉)。
 * - 字段缺席/空白 → 退回 hook,与加这个字段之前**逐字一致**(旧项目文件、
 *   moment 通道的视觉描述都走这条)。
 */
export function coldOpenQuoteText(meta?: {
  hook?: string;
  coldOpenQuote?: string;
}): string | undefined {
  return coldOpenMaterial(meta)?.text;
}

/** 前置素材的出处:`quote` = coldOpenQuote(定义上不是片段第一句);`hook` = 退回开场句。 */
export interface ColdOpenMaterial {
  text: string;
  source: "quote" | "hook";
}

/**
 * 前置素材与出处(纯函数):coldOpenQuote 优先、hook 兜底,与 coldOpenQuoteText
 * 同一套取舍。出处决定 near-start 守卫用哪个口径——守卫在 quote 上套 10 秒会
 * 把合法引文整批丢掉(见 COLD_OPEN_QUOTE_MIN_LEAD_SEC)。
 */
export function coldOpenMaterial(meta?: {
  hook?: string;
  coldOpenQuote?: string;
}): ColdOpenMaterial | undefined {
  const quote = (meta?.coldOpenQuote ?? "").trim();
  if (quote) return { text: quote, source: "quote" };
  const hook = (meta?.hook ?? "").trim();
  return hook ? { text: hook, source: "hook" } : undefined;
}

/**
 * coldOpenQuote 的 near-start 守卫。这个字段的**定义**就是「片段中段最炸、
 * 但不在开头的一句」(见选段提示词),所以只要它不落在开场里就该成立;
 * 10 秒的守卫是给 hook(= 提示词定义的开场句)用的。把 10 秒套在 quote 上,
 * 13-20 秒的切片里 1.8-9.8 秒处的合法引文会被整批丢掉——实测 40 条真实候选
 * 11 条这样死,整批导出 47 条里只有 1 条真的出了前置。
 */
export const COLD_OPEN_QUOTE_MIN_LEAD_SEC = 2;

/** 没做前置的原因(进导出回执;静默失败等于没做)。 */
export type ColdOpenSkip =
  /** meta 里既没有 coldOpenQuote 也没有 hook。 */
  | "no-material"
  /** 这条切片没有词流(纯画面/无法转写),反查无从下手。 */
  | "no-words"
  /** 引文在词流里定位不到(LLM 引用与转写对不上)。 */
  | "unmatched"
  /** 定位到的就是切口那一句:前置等于把开场连着重播。 */
  | "at-start"
  /** 定位到了,但离切片开头还在守卫内。 */
  | "near-start"
  /** 收口后迷你片不足 COLD_OPEN_MIN_SEC。 */
  | "too-short"
  /** 拼接片:迷你片跨了被剪掉的空隙(不该把剪掉的内容当钩子放回来)。 */
  | "outside-piece"
  /** 只开了爆点闪现,但全程没有显著响度峰(视觉钩子无从下手)。 */
  | "no-peak"
  /** 定位到了也去拼了,但拼接/编码失败(已回退成原片,不拖垮该条)。 */
  | "render-failed";

export interface ColdOpenDecision {
  plan: ColdOpenPlan | null;
  skipped?: ColdOpenSkip;
}

/**
 * 决定这条切片的 cold-open 片段:在切片词流里反查钩子句(与选段同一套
 * 引用对齐),不满足任一条件返回 null(前置是锦上添花,宁可不做不可做错):
 * - 钩子句定位失败(LLM 引用偶尔与转写有出入)
 * - 钩子句离切片开头太近(已经是开场,重复没意义;守卫长度按出处给)
 * - 片段过短;过长则截到 MAX(按词边界收口)
 *
 * `minLeadSec` 由调用方按素材出处选:hook 用 COLD_OPEN_SKIP_NEAR_START_SEC,
 * coldOpenQuote 用 COLD_OPEN_QUOTE_MIN_LEAD_SEC。缺省保持历史口径(10 秒)。
 */
export function planColdOpenDetailed(
  clipWords: TranscriptWord[],
  hookText: string,
  clipStartSec: number,
  minLeadSec: number = COLD_OPEN_SKIP_NEAR_START_SEC
): ColdOpenDecision {
  const hook = (hookText ?? "").trim();
  if (!hook) return { plan: null, skipped: "no-material" };
  if (clipWords.length === 0) return { plan: null, skipped: "no-words" };
  const lead = Math.max(0, minLeadSec);
  const index = buildTokenIndex(clipWords);
  let m = matchQuote(index, hook, hook);
  const firstOffset = m ? m.startSec - clipStartSec : null;
  if (m && firstOffset! < lead) {
    // 同一句话在开头也出现过(转写复读/口头禅)时,第一次命中的是开场那次——
    // 那次确实「重复没意义」,但中段这次仍是全片最炸的钩子句:从窗口外再
    // 找一次,别把合法候选白白丢掉。词跨窗口边界命中时按仍然太近处理。
    m = matchQuote(index, hook, hook, clipStartSec + lead);
    if (m && m.startSec - clipStartSec < lead) m = null;
  }
  if (!m) {
    if (firstOffset === null) return { plan: null, skipped: "unmatched" };
    // 0.5 秒内 = 切口那一句本身;更远一点只是「贴着开场」,分开报才好排查
    return { plan: null, skipped: firstOffset < 0.5 ? "at-start" : "near-start" };
  }

  let endSec = m.endSec;
  if (endSec - m.startSec > COLD_OPEN_MAX_SEC) {
    // 从句首起截 MAX 秒,收口到不超界的最后一个词尾(卡拉OK不切半个词)
    const cap = m.startSec + COLD_OPEN_MAX_SEC;
    let snapped = m.startSec;
    for (const w of clipWords) {
      if (w.startSec >= m.startSec - 1e-3 && w.endSec <= cap + 1e-3) snapped = Math.max(snapped, w.endSec);
    }
    endSec = snapped;
  }
  if (endSec - m.startSec < COLD_OPEN_MIN_SEC) return { plan: null, skipped: "too-short" };
  return { plan: { startSec: m.startSec, endSec } };
}

/** 只要结论不要原因的旧入口(历史调用与测试用);口径与历史一致。 */
export function planColdOpen(
  clipWords: TranscriptWord[],
  hookText: string,
  clipStartSec: number,
  minLeadSec?: number
): ColdOpenPlan | null {
  return planColdOpenDetailed(clipWords, hookText, clipStartSec, minLeadSec).plan;
}

/**
 * 爆点闪现的首选素材:闪「全片最炸的那一句台词」,不是最响的那一下。
 *
 * 2026-11 改动:闪现不再变速(speed-ramp 的 1.4× 坡度已删),迷你片按原速播放。
 * 原速之下响度峰(笑声/掌声/音效)只是一段听不出信息的噪声,而用户要的是
 * 「把最关键的那个点说出来」——原速播出来的必须是一句话,观众才听得清。
 * coldOpenQuote 的定义正好是「片段中段最炸、但不在开头的一句」,所以先拿它
 * (缺席退回 hook)定位,窗口径与钩子句冷开场**逐字相同**(词边界收口、1-4 秒、
 * near-start 守卫按出处给,见 planColdOpenDetailed)。
 *
 * 返回 null 不是错误:引文缺席(纯画面/静音/无转写)、对不上转写、贴着开头或
 * 太短时都返回 null,由调用方回退到响度峰画面闪现。纯函数。
 */
export function planCrucialLine(
  clipWords: TranscriptWord[],
  material: ColdOpenMaterial | undefined,
  clipStartSec: number
): ColdOpenPlan | null {
  if (!material) return null;
  return planColdOpenDetailed(
    clipWords,
    material.text,
    clipStartSec,
    material.source === "quote" ? COLD_OPEN_QUOTE_MIN_LEAD_SEC : COLD_OPEN_SKIP_NEAR_START_SEC
  ).plan;
}

/** 闪现片段:峰值前带一点铺垫帧、峰值后留一点余韵(下限,实际按词边界扩,见 flashWindow)。 */
export const FLASH_LEAD_SEC = 0.35;
export const FLASH_TAIL_SEC = 0.8;
/**
 * 闪现最长期限。旧实现只有 0.2+0.5=0.7 秒,真实素材上量出来只截到半句话
 * (「…anlatsam」),信息量为零——观众看不懂发生了什么,冷开场就成了噪声。
 * 引子要能说清一件事,但也不能长到像正片已经开始。
 */
export const FLASH_MAX_SEC = 3;
/** 词间静音超过此值算句读:扩窗不跨过它(否则把前后两句无关的话粘一起)。 */
export const FLASH_UTTERANCE_GAP_SEC = 0.45;
/** 短于此的闪现观众根本看不清(调研口径 0.3-1s,取下限做门槛)。 */
export const FLASH_MIN_SEC = 0.3;
/** 爆点在成片输出时间上离开头太近就不闪——马上就要看到了,闪现即剧透。 */
export const FLASH_SKIP_NEAR_START_SEC = 6;

/**
 * 一个闪现候选:峰值事件的完整描述(见 audio-peaks 的 mapPeakMoments)。
 * 光给一个时刻也能用(旧测试/旧调用),但那样只能按 ±lead/tail 取窗,
 * 也给不出「谁更值得闪」的排序。
 */
export interface FlashCandidate {
  /** 峰值事件的中心(源片绝对时间)。 */
  srcSec: number;
  /** 该事件在成片输出时间轴上的位置——「闪结局」偏好和剧透守卫用它。 */
  outSec?: number;
  /** 持续能量分(越响越久越高)。 */
  score?: number;
  /** 事件的连续响区间(源片绝对时间):有它时窗盖整段爆发,不是纯 ±lead/tail。 */
  startSec?: number;
  endSec?: number;
}

/**
 * 近等候选算同一档:实测同一条切片前几名的分差本来就小(单块峰值只差 2%),
 * 挡在分差里的那点差别不如「闪更靠后的那个」有用。
 */
export const FLASH_PAYOFF_TIE_RATIO = 0.85;

/**
 * 决定爆点闪现(flash-forward)片段:在能在保留区间内装下完整闪现窗的候选
 * 里挑**最好的那一刻**——先按持续能量分,近分时挑成片里最靠后的那个
 * (闪现的意义是「把结局先摆出来」,不是再演一遍开头)。
 *
 * 旧实现按单块峰值排、挑第一个装得下的:实测 6 个事件峰值只差 2%
 * (0.536-0.566),等于随机;而且 33ms 的一下爆点能跟 2.5 秒的大笑并列。
 * 现在排序信号来自 findPeakEvents 的持续能量分,挑窗还会盖住事件的整段爆发。
 *
 * 传保留区间而不是切片首尾:跳剪/拼接后被剪掉的内容不该出现在闪现里
 * (拼接片的段间空隙也天然被排除——保留段不会跨段)。挑不出返回 null,
 * 与 planColdOpen 同一语义:锦上添花,宁可不做不可做错。纯函数。
 *
 * words 传切片的词流(源片绝对时间)时,窗会吸附到词边界并扩到整句(见
 * flashWindow)。
 */
export function planFlashForward(
  candidates: Array<number | FlashCandidate>,
  keptSegments: Array<{ startSec: number; endSec: number }>,
  words: TranscriptWord[] = []
): ColdOpenPlan | null {
  const fits: Array<{ win: ColdOpenPlan; score: number; position: number }> = [];
  for (const raw of candidates) {
    const cand: FlashCandidate = typeof raw === "number" ? { srcSec: raw } : raw;
    const seg = keptSegments.find((s) => cand.srcSec >= s.startSec && cand.srcSec < s.endSec);
    if (!seg) continue;
    const run =
      cand.startSec !== undefined && cand.endSec !== undefined && cand.endSec > cand.startSec
        ? { startSec: cand.startSec, endSec: cand.endSec }
        : undefined;
    const win = flashWindow(cand.srcSec, seg, words, run);
    // 1e-6 容差:边界夹取的浮点误差不该把恰好达标的窗判掉
    if (win.endSec - win.startSec < FLASH_MIN_SEC - 1e-6) continue;
    fits.push({ win, score: cand.score ?? 0, position: cand.outSec ?? cand.srcSec });
  }
  if (fits.length === 0) return null;
  const best = Math.max(...fits.map((f) => f.score));
  const band = fits.filter((f) => f.score >= best * FLASH_PAYOFF_TIE_RATIO - 1e-9);
  // 同档里取成片位置最靠后的:剧透结局(它后面正片会原样再放一遍)
  return band.reduce((a, b) => (b.position > a.position ? b : a)).win;
}

/**
 * 峰值周围的闪现窗:先取 [峰值-lead, 峰值+tail],再按词边界吸附、扩到整句。
 * 0.7 秒的窗只截到半句话,所以真正决定观感的是这里的扩窗:
 * - 只认完整落在本保留段内的词(跳剪剪掉的内容不该被引子带回来);
 * - 两端吸附到词边界(不切半个词),再顺着句读(词间静音 ≤ GAP)向两侧
 *   扩到整句,总长夹在 FLASH_MAX_SEC 内;
 * - 峰值在无人声处(笑声/掌声/音效)时不做词吸附,直接给下限窗——那时的
 *   画面本身就是钩子,硬贴一句话反而错位。
 * - 传了事件的响区间 run 时,下限窗按 run 取(爆发从头到尾),超上限就砍引子
 *   留余韵——真正的高潮不能被 FLASH_MAX_SEC 削掉。
 * 纯函数。
 */
export function flashWindow(
  atSec: number,
  seg: { startSec: number; endSec: number },
  words: TranscriptWord[],
  run?: { startSec: number; endSec: number }
): ColdOpenPlan {
  let base: ColdOpenPlan = {
    startSec: Math.max(seg.startSec, atSec - FLASH_LEAD_SEC),
    endSec: Math.min(seg.endSec, atSec + FLASH_TAIL_SEC),
  };
  if (run) {
    const endSec = Math.min(seg.endSec, run.endSec + FLASH_TAIL_SEC);
    base = { startSec: Math.max(seg.startSec, run.startSec - FLASH_LEAD_SEC, endSec - FLASH_MAX_SEC), endSec };
  }
  const segWords = words.filter((w) => w.startSec >= seg.startSec - 1e-3 && w.endSec <= seg.endSec + 1e-3);
  // 窗内没有词(峰值落在无人声处)→ 保持下限窗
  if (!segWords.some((w) => w.endSec > base.startSec && w.startSec < base.endSec)) return base;

  let i = segWords.findIndex((w) => w.endSec > base.startSec);
  if (i < 0) i = 0;
  let j = i;
  for (let k = 0; k < segWords.length; k++) {
    if (segWords[k].startSec < base.endSec) j = k;
  }
  if (j < i) j = i;

  const spanSec = (a: number, b: number): number => segWords[b].endSec - segWords[a].startSec;
  while (
    i > 0 &&
    segWords[i].startSec - segWords[i - 1].endSec <= FLASH_UTTERANCE_GAP_SEC &&
    spanSec(i - 1, j) <= FLASH_MAX_SEC + 1e-6
  ) {
    i--;
  }
  while (
    j + 1 < segWords.length &&
    segWords[j + 1].startSec - segWords[j].endSec <= FLASH_UTTERANCE_GAP_SEC &&
    spanSec(i, j + 1) <= FLASH_MAX_SEC + 1e-6
  ) {
    j++;
  }
  // 初始吸附就可能超上限:base 盖住整段爆发时,首词往回收会让总长到 3 秒以上
  // (实测真片 3.34s,而且开头是从上一句尾巴「olmayacak.」切进去的残句)。
  // 超了就从头部整词整词地丢,保住爆点和它后面的余韵,窗口不切半个词。
  while (i < j && spanSec(i, j) > FLASH_MAX_SEC + 1e-6) i++;
  const snapped: ColdOpenPlan = { startSec: segWords[i].startSec, endSec: segWords[j].endSec };
  return snapped.endSec - snapped.startSec >= FLASH_MIN_SEC ? snapped : base;
}
