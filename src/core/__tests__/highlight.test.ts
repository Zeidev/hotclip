import { describe, it, expect } from "vitest";
import { normalizeText, buildTokenIndex, matchQuote, resolveSelection } from "../highlight/match";
import { parseSelections, dropOverlaps, parseReviews, applyReviews, holdUnreviewed, normalizeScores, mergeProductKeywords, PAYOFF_FLOOR } from "../highlight/detect";
import { growUtteranceWindow } from "../highlight/complete";
import { CLIP_LENGTH_RANGES } from "../../shared/detection-options";
import {
  buildHighlightPrompt,
  buildMomentPrompt,
  buildReviewPrompt,
  renderTranscriptLines,
  extractJson,
  isChineseTranscript,
  isMultiSpeaker,
  highlightSystemPrompt,
  looksTurkish,
  momentSystemPrompt,
  promptLanguage,
  renderSignals,
  reviewSystemPrompt,
} from "../highlight/prompt";
import type { Transcript, TranscriptWord } from "../transcribe/types";
import type { HighlightCandidate } from "../../shared/api-types";

/** Build a transcript from sentences: each char = one 0.2s token (zh-style). */
function makeTranscript(sentences: string[]): Transcript {
  let t = 0;
  let id = 0;
  const segments = sentences.map((text) => {
    id++;
    const words: TranscriptWord[] = Array.from(text).map((ch, i) => ({
      text: ch,
      startSec: t + i * 0.2,
      endSec: t + (i + 1) * 0.2,
    }));
    const seg = { id, startSec: words[0].startSec, endSec: words[words.length - 1].endSec, text, words };
    t = seg.endSec + 0.5;
    return seg;
  });
  return { language: "zh", segments, engine: "test", durationSec: t };
}

describe("normalizeText", () => {
  it("drops punctuation/whitespace, lowercases latin, keeps CJK", () => {
    expect(normalizeText("你好，世界！ Hello, World!")).toBe("你好世界helloworld");
  });
});

describe("matchQuote", () => {
  const tx = makeTranscript(["今天天气真好。", "我们来聊聊赚钱这件事。", "记住这三个字:别上头。"]);
  const index = buildTokenIndex(tx.segments.flatMap((s) => s.words));

  it("exact contiguous match returns precise token times", () => {
    const m = matchQuote(index, "我们来聊聊", "赚钱这件事。");
    expect(m).not.toBeNull();
    expect(m!.boundary).toBe("exact");
    expect(m!.startSec).toBeCloseTo(tx.segments[1].startSec, 3);
    expect(m!.endSec).toBeCloseTo(tx.segments[1].endSec, 3);
  });

  it("anchored match spans head→tail across sentences", () => {
    const m = matchQuote(index, "我们来聊聊赚钱", "别上头。");
    expect(m).not.toBeNull();
    expect(m!.boundary).toBe("anchored");
    expect(m!.startSec).toBeCloseTo(tx.segments[1].startSec, 3);
    expect(m!.endSec).toBeCloseTo(tx.segments[2].endSec, 3);
  });

  it("quote punctuation differences do not break matching", () => {
    const m = matchQuote(index, "记住这三个字", "别上头");
    expect(m).not.toBeNull();
  });

  it("returns null when text is absent", () => {
    expect(matchQuote(index, "根本不存在的话", "也不存在")).toBeNull();
  });
});

describe("resolveSelection", () => {
  const tx = makeTranscript(["开场白很平淡。", "但是接下来这句话炸了。", "这就是全网疯传的那个观点。", "后面又归于平静。"]);

  it("resolves via quotes scoped to declared segments", () => {
    const r = resolveSelection(tx, {
      title: "t", hook: "h", score: 90, reason: "r", keywords: [],
      startSegmentId: 2, endSegmentId: 3,
      quoteStart: "但是接下来", quoteEnd: "那个观点。",
    });
    expect(r).not.toBeNull();
    expect(r!.boundary).toBe("anchored");
    expect(r!.startSec).toBeCloseTo(tx.segments[1].startSec, 3);
    expect(r!.endSec).toBeCloseTo(tx.segments[2].endSec, 3);
    expect(r!.text).toContain("炸了");
  });

  it("falls back to segment boundaries when quotes are hallucinated", () => {
    const r = resolveSelection(tx, {
      title: "t", hook: "h", score: 50, reason: "r", keywords: [],
      startSegmentId: 2, endSegmentId: 3,
      quoteStart: "LLM自己编的话", quoteEnd: "完全对不上",
    });
    expect(r).not.toBeNull();
    expect(r!.boundary).toBe("segment");
    expect(r!.startSec).toBeCloseTo(tx.segments[1].startSec, 3);
  });

  it("returns null when nothing is locatable", () => {
    const r = resolveSelection(tx, {
      title: "t", hook: "h", score: 50, reason: "r", keywords: [],
      startSegmentId: 99, endSegmentId: 98,
      quoteStart: "不存在", quoteEnd: "也不存在",
    });
    expect(r).toBeNull();
  });
});

describe("parseSelections", () => {
  it("parses fenced JSON and clamps score", () => {
    const out = parseSelections('```json\n{"clips":[{"title":"钩子","score":150,"startSegmentId":1,"endSegmentId":2,"quoteStart":"开头","quoteEnd":"结尾"}]}\n```');
    expect(out).toHaveLength(1);
    expect(out[0].score).toBe(100);
  });

  it("drops rows without any locator and throws on non-JSON", () => {
    const out = parseSelections('{"clips":[{"title":"没定位"},{"quoteStart":"有引文","startSegmentId":1,"endSegmentId":1,"quoteEnd":"x"}]}');
    expect(out).toHaveLength(1);
    expect(() => parseSelections("总之就是不输出JSON")).toThrow();
  });
});

describe("parseReviews / applyReviews", () => {
  it("parses verdicts and tolerates fenced JSON", () => {
    const out = parseReviews('```json\n{"reviews":[{"id":1,"keep":false,"score":30,"note":"平淡"},{"id":2,"keep":true,"score":88}]}\n```');
    expect(out).toEqual([
      // 老输出没有 verdict:keep=false 推导为保守的 review 档(不是 drop)
      { id: 1, keep: false, gate: "review", score: 30, note: "平淡" },
      { id: 2, keep: true, gate: "publish", score: 88, note: "" },
    ]);
  });

  it("parses the three-tier verdict field and keep follows it", () => {
    const out = parseReviews(
      '{"reviews":[{"id":1,"verdict":"publish","score":90},{"id":2,"verdict":"review","keep":true,"score":70,"note":"结尾没收住"},{"id":3,"verdict":"drop","score":20,"note":"凑数"},{"id":4,"verdict":"胡说","keep":true,"score":50}]}'
    );
    // keep 一律由 verdict 推导(publish 才 true),模型把 keep 填错也不影响档位
    expect(out.map((r) => [r.gate, r.keep])).toEqual([
      ["publish", true],
      ["review", false],
      ["drop", false],
      ["publish", true], // 非法 verdict 回退 keep 推导
    ]);
  });

  it("applies verdicts and fails open for unreviewed ids", () => {
    const base = {
      startSec: 0, endSec: 10, text: "", title: "", hook: "", reason: "",
      boundary: "exact" as const, keywords: [], recommended: true, reviewNote: "",
    };
    const cands = [
      { ...base, id: 1, score: 90 },
      { ...base, id: 2, score: 80 },
    ];
    const out = applyReviews(cands, [{ id: 1, keep: false, gate: "drop", score: 35, note: "弱钩子" }]);
    expect(out[0]).toMatchObject({ recommended: false, score: 35, reviewNote: "弱钩子", gate: "drop", gateNotes: ["弱钩子"] });
    expect(out[1]).toMatchObject({ recommended: true, score: 80 });
    expect(out[1].gate).toBeUndefined();
  });

  it("holds the ids a failed review batch never judged instead of auto-publishing them", () => {
    const base = {
      startSec: 0, endSec: 10, text: "", title: "", hook: "", reason: "",
      boundary: "exact" as const, keywords: [], recommended: true, reviewNote: "",
    };
    const cands = [
      { ...base, id: 1, score: 90 },
      { ...base, id: 2, score: 80 },
      { ...base, id: 3, score: 70, gate: "drop" as const, recommended: false },
    ];
    const out = holdUnreviewed(cands, new Set([2, 3]), "tr");
    // reviewed → untouched
    expect(out[0]).toMatchObject({ recommended: true });
    expect(out[0].gate).toBeUndefined();
    // unjudged → review tier, out of the auto-export set
    expect(out[1]).toMatchObject({ recommended: false, gate: "review" });
    expect(out[1].gateNotes?.length).toBe(1);
    // an LLM drop is never softened back to review
    expect(out[2]).toMatchObject({ recommended: false, gate: "drop" });
  });

  it("is a no-op when every id is reviewed", () => {
    const cands = [{ startSec: 0, endSec: 10, text: "", title: "", hook: "", reason: "", boundary: "exact" as const, keywords: [], recommended: true, reviewNote: "", id: 1, score: 90 }];
    expect(holdUnreviewed(cands, new Set())).toBe(cands);
  });

  it("throws on malformed reviewer output", () => {
    expect(() => parseReviews("完全不是JSON")).toThrow();
  });

  it("parses four-dimension verdicts into a weighted composite", () => {
    const out = parseReviews(
      '{"reviews":[{"id":1,"keep":true,"hook":80,"hookNote":"强","flow":60,"flowNote":"顺","value":100,"valueNote":"高","trend":40,"trendNote":"一般","teaser":"倒半杯水会怎样?","note":"总评"}]}'
    );
    expect(out[0].dims).toEqual({ hook: 80, flow: 60, value: 100, trend: 40 });
    // 80*.35 + 60*.25 + 100*.25 + 40*.15 = 74
    expect(out[0].score).toBe(74);
    expect(out[0].dimNotes?.value).toBe("高");
    expect(out[0].teaser).toBe("倒半杯水会怎样?");
  });

  it("carries dims and teaser onto candidates via applyReviews", () => {
    const base = {
      startSec: 0, endSec: 10, text: "", title: "", hook: "", reason: "",
      boundary: "exact" as const, keywords: [], recommended: true, reviewNote: "",
    };
    const out = applyReviews(
      [{ ...base, id: 1, score: 90 }],
      [{ id: 1, keep: true, gate: "publish", score: 74, note: "", dims: { hook: 80, flow: 60, value: 100, trend: 40 }, teaser: "钩子句" }]
    );
    expect(out[0].scoreDims).toEqual({ hook: 80, flow: 60, value: 100, trend: 40 });
    expect(out[0].teaser).toBe("钩子句");
  });
});

describe("hook 兑现 ve loop(v0.34)", () => {
  const base = {
    startSec: 0, endSec: 10, text: "", title: "", hook: "", reason: "",
    boundary: "exact" as const, keywords: [], recommended: true, reviewNote: "",
  };

  it("payoff ve loop alanlarını okur, boolean olmayan loop'u yok sayar", () => {
    const out = parseReviews(
      '{"reviews":[{"id":1,"verdict":"publish","payoff":30,"payoffNote":"ödeyen yok","loop":false},{"id":2,"verdict":"publish","payoff":90,"loop":"true"}]}'
    );
    expect(out[0].payoff).toBe(30);
    expect(out[0].payoffNote).toBe("ödeyen yok");
    expect(out[0].loop).toBe(false);
    expect(out[1].payoff).toBe(90);
    expect(out[1].loop).toBeUndefined(); // 字符串 "true" 不猜
  });

  it("ödenmeyen kancayı publish'ten düşürür ve gerekçeyi yazar", () => {
    const out = applyReviews(
      [{ ...base, id: 1, score: 90 }],
      [{ id: 1, keep: true, gate: "publish", score: 90, note: "kanca güçlü", payoff: 30, payoffNote: "kesitte ödeyen cümle yok" }],
      "tr"
    );
    expect(out[0].gate).toBe("review");
    expect(out[0].recommended).toBe(false);
    expect(out[0].payoff).toBe(30);
    expect(out[0].gateNotes?.[0]).toBe("kanca güçlü");
    expect(out[0].gateNotes?.[1]).toContain("Açılışın sözü tutulmuyor(30/100)");
    expect(out[0].gateNotes?.[1]).toContain("kesitte ödeyen cümle yok");
  });

  it("sınırda veya eksik payoff'a dokunmaz", () => {
    const out = applyReviews(
      [{ ...base, id: 1, score: 90 }, { ...base, id: 2, score: 88 }],
      [
        { id: 1, keep: true, gate: "publish", score: 90, note: "", payoff: PAYOFF_FLOOR },
        { id: 2, keep: true, gate: "publish", score: 88, note: "" },
      ],
      "en"
    );
    expect(out[0].gate).toBe("publish");
    expect(out[0].recommended).toBe(true);
    expect(out[1].gate).toBe("publish");
    expect(out[1].payoff).toBeUndefined();
  });

  it("drop 档ı yukarı da aşağı da çekmez", () => {
    const out = applyReviews(
      [{ ...base, id: 1, score: 20 }],
      [{ id: 1, keep: false, gate: "drop", score: 20, note: "凑数", payoff: 10 }],
      "en"
    );
    expect(out[0].gate).toBe("drop");
    expect(out[0].gateNotes).toEqual(["凑数"]); // 已经是 drop,不重复贴理由
  });

  it("yalnız kısa ve dikişsiz döngülü kesite puan ekler", () => {
    const out = applyReviews(
      [{ ...base, id: 1, endSec: 25, score: 80 }, { ...base, id: 2, endSec: 90, score: 80 }],
      [
        { id: 1, keep: true, gate: "publish", score: 80, note: "", loop: true },
        { id: 2, keep: true, gate: "publish", score: 80, note: "", loop: true },
      ],
      "zh"
    );
    expect(out[0].score).toBe(84);
    expect(out[1].score).toBe(80);
  });
});

describe("normalizeScores", () => {
  const base = {
    startSec: 0, endSec: 10, text: "", title: "", hook: "", reason: "",
    boundary: "exact" as const, keywords: [], recommended: true, reviewNote: "",
  };

  it("maps recommended clips onto 76-99 by rank, preserving order", () => {
    const out = normalizeScores([
      { ...base, id: 1, score: 74 },
      { ...base, id: 2, score: 88 },
      { ...base, id: 3, score: 60 },
    ]);
    expect(out.map((c) => c.id)).toEqual([1, 2, 3]); // array order untouched
    expect(out.find((c) => c.id === 2)?.score).toBe(99); // best
    expect(out.find((c) => c.id === 1)?.score).toBe(88); // middle: 99-23*1/2 rounded
    expect(out.find((c) => c.id === 3)?.score).toBe(76); // worst
  });

  it("a single recommended clip gets 97, rejected clips sit below 75", () => {
    const out = normalizeScores([
      { ...base, id: 1, score: 40 },
      { ...base, id: 2, score: 90, recommended: false },
    ]);
    expect(out.find((c) => c.id === 1)?.score).toBe(97);
    expect(out.find((c) => c.id === 2)?.score).toBe(62);
  });
});

describe("dropOverlaps", () => {
  const c = (id: number, s: number, e: number, score: number): HighlightCandidate => ({
    id, startSec: s, endSec: e, text: "", title: "", hook: "", score, reason: "", boundary: "exact", keywords: [], recommended: true, reviewNote: "",
  });

  it("keeps higher-scored clip among overlaps, renumbers by time order", () => {
    const kept = dropOverlaps([c(1, 0, 20, 70), c(2, 10, 30, 90), c(3, 40, 60, 50)]);
    expect(kept).toHaveLength(2);
    expect(kept[0].score).toBe(90);
    expect(kept.map((k) => k.id)).toEqual([1, 2]);
  });
});

describe("prompt builders", () => {
  const tx = makeTranscript(["第一句。", "第二句。"]);

  it("renders [id] MM:SS lines", () => {
    const lines = renderTranscriptLines(tx).split("\n");
    expect(lines[0]).toMatch(/^\[1\] 00:00 第一句。$/);
    expect(lines[1]).toMatch(/^\[2\] 00:0\d 第二句。$/);
  });

  it("prompt forbids timestamps and demands verbatim quotes", () => {
    const p = buildHighlightPrompt(tx);
    expect(p).toContain("quoteStart");
    expect(p).toContain("startSegmentId");
    expect(p).toContain("逐句稿");
  });

  it("extractJson handles fences and prose-wrapped objects", () => {
    expect(extractJson('```json\n{"a":1}\n```')).toBe('{"a":1}');
    expect(extractJson('好的,结果如下 {"a":1} 请查收')).toBe('{"a":1}');
  });

  it("prefixes speaker labels and injects attribution guidance when multi-speaker", () => {
    const multi = makeTranscript(["嘉宾说的。", "主持人问的。"]);
    multi.segments[0].speaker = 0;
    multi.segments[1].speaker = 1;
    expect(isMultiSpeaker(multi)).toBe(true);
    const lines = renderTranscriptLines(multi).split("\n");
    expect(lines[0]).toContain("S1: 嘉宾说的。");
    expect(lines[1]).toContain("S2: 主持人问的。");
    expect(buildHighlightPrompt(multi)).toContain("多人对谈");
  });

  it("stays single-speaker (no S-prefix) when only one speaker present", () => {
    const one = makeTranscript(["只有一个人。", "还是这个人。"]);
    one.segments[0].speaker = 0;
    one.segments[1].speaker = 0;
    expect(isMultiSpeaker(one)).toBe(false);
    expect(renderTranscriptLines(one)).not.toContain("S1:");
    expect(buildHighlightPrompt(one)).not.toContain("多人对谈");
  });

  it("review prompt asks for payoff and loop (zh + en)", () => {
    expect(reviewSystemPrompt(tx)).toContain("payoff 兑现");
    expect(reviewSystemPrompt(tx)).toContain("loop(只对 ≤30 秒的片段有意义");
    const zhUser = buildReviewPrompt(tx, [{ id: 1, title: "钩子", startSec: 0, endSec: 4, text: "第一句。" }]);
    expect(zhUser).toContain("payoff=");
    expect(zhUser).toContain("loop=≤30秒片段");
    const en = { ...tx, language: "en" };
    expect(reviewSystemPrompt(en)).toContain("payoff (0-100)");
    expect(reviewSystemPrompt(en)).toContain("loop (a boolean");
    expect(buildReviewPrompt(en, [{ id: 1, title: "hook", startSec: 0, endSec: 4, text: "First." }])).toContain("loop = can a ≤30s clip");
  });
});

describe("prompt language routing（中英分流）", () => {
  const zhTx = makeTranscript(["今天聊聊怎么把长视频切成爆款。", "关键就三个字。"]);
  const enTx: Transcript = {
    language: "en",
    engine: "test",
    durationSec: 10,
    segments: [
      {
        id: 1,
        startSec: 0,
        endSec: 4,
        text: "Today we talk about turning long videos into viral shorts.",
        words: [{ text: "Today", startSec: 0, endSec: 0.4 }],
      },
    ],
  };

  it("zh transcript → Chinese system + user prompt", () => {
    expect(isChineseTranscript(zhTx)).toBe(true);
    expect(highlightSystemPrompt(zhTx)).toContain("切片操盘手");
    expect(buildHighlightPrompt(zhTx)).toContain("逐句稿");
  });

  it("en transcript → English system + user prompt, no Chinese leakage", () => {
    expect(isChineseTranscript(enTx)).toBe(false);
    const sys = highlightSystemPrompt(enTx);
    const user = buildHighlightPrompt(enTx);
    expect(sys).toContain("clipping strategist");
    expect(user).toContain("Transcript");
    expect(/[一-鿿]/.test(sys)).toBe(false);
    // user prompt carries only the transcript text itself, which here is English
    expect(/[一-鿿]/.test(user)).toBe(false);
  });

  it("auto language falls back to CJK-dominance detection", () => {
    const autoTx: Transcript = { ...zhTx, language: "auto" };
    expect(isChineseTranscript(autoTx)).toBe(true);
    const autoEn: Transcript = { ...enTx, language: "auto" };
    expect(isChineseTranscript(autoEn)).toBe(false);
  });
});

describe("Türkçe prompt yolu", () => {
  const trTx: Transcript = {
    engine: "test",
    language: "tr",
    durationSec: 12,
    segments: [
      { id: 1, startSec: 0, endSec: 4, text: "Bunu kimse söylemiyor ama indirim asla gelmiyor.", words: [] },
      { id: 2, startSec: 4, endSec: 8, text: "Şimdi her şeye yüzde elli indirim yapıyoruz.", words: [] },
      { id: 3, startSec: 8, endSec: 12, text: "Iğdır'dan gelen siparişler de dahil.", words: [] },
    ],
  };

  it("promptLanguage: tr / zh / en ayrımı", () => {
    expect(promptLanguage(trTx)).toBe("tr");
    expect(promptLanguage({ ...trTx, language: "en" })).toBe("en");
    expect(promptLanguage({ ...makeTranscript(["这是一句中文。"]), language: "auto" })).toBe("zh");
  });

  it("auto dilde Türkçe harflerden tanınır", () => {
    expect(promptLanguage({ ...trTx, language: "auto" })).toBe("tr");
    expect(promptLanguage({ ...trTx, language: "auto", segments: [{ id: 1, startSec: 0, endSec: 4, text: "The discount never comes, honestly.", words: [] }] })).toBe("en");
  });

  it("girişi Türkçe harf taşımayan döküm de Türkçe sayılır", () => {
    // Uzun bir döküm, ilk 20 cümlede tek bir ı/İ/ğ/Ğ/ş/Ş yok (selamlama +
    // fiyat listesi); Türkçe harfler çok sonra geliyor.
    const opening = Array.from({ length: 20 }, (_, i) => ({
      id: i + 1, startSec: i * 4, endSec: i * 4 + 4,
      text: "Merhaba arkadaslar bugun cok guzel bir konu var, hemen basliyoruz.", words: [],
    }));
    const tail = Array.from({ length: 12 }, (_, i) => ({
      id: 21 + i, startSec: 80 + i * 4, endSec: 80 + i * 4 + 4,
      text: "Sipariş verirken şunu unutmayın, ışığı da kapatmayın.", words: [],
    }));
    const tx: Transcript = {
      engine: "subtitle-srt", language: "auto", durationSec: 130,
      segments: [...opening, ...tail],
    };
    expect(looksTurkish(opening.map((s) => s.text).join(" "))).toBe(false);
    expect(promptLanguage(tx)).toBe("tr");
  });

  it("yabancı dökümdeki birkaç Türkçe harf dili çevirmez", () => {
    const base =
      "Today we talk about turning long videos into viral shorts, and we cover pacing, captions, thumbnails, " +
      "retention curves, publishing cadence and what actually moves a clip out of a cold audience.";
    const rep = (n: number) => Array.from({ length: n }, () => base).join(" ");
    // İsabet sayısı eşiğin altında: uzun İngilizce metin İngilizce kalır
    const few = `${rep(3)} I interviewed Işık from a small studio in Berlin.`;
    expect(looksTurkish(few)).toBe(false);
    // İsabet sayısı yeter ama yoğunluk %1'in altında: yine İngilizce kalır
    const sparse = `${rep(5)} Işık, Işık, Işık.`;
    expect(looksTurkish(sparse)).toBe(false);
    expect(
      promptLanguage({
        engine: "subtitle-srt", language: "auto", durationSec: 60,
        segments: [{ id: 1, startSec: 0, endSec: 60, text: sparse, words: [] }],
      }),
    ).toBe("en");
  });

  it("Türkçe hook formülleri İngilizce metinle karışmaz", () => {
    const sys = highlightSystemPrompt(trTx);
    expect(sys).toContain("kurgu stratejistsin");
    expect(sys).toContain("yapmayı bırak"); // TR hook formula, not a translation
    expect(sys).toContain("parts");
    expect(sys).not.toContain("clipping strategist");
    expect(/[一-鿿]/.test(sys)).toBe(false);
  });

  it("kullanıcı promptu Türkçe alan adlarını taşır", () => {
    const user = buildHighlightPrompt(trTx, 6);
    expect(user).toContain("【Döküm】");
    expect(user).toContain("Alanlar: title");
    expect(/[一-鿿]/.test(user)).toBe(false);
  });

  it("açık prompt dili tahmini geçersiz kılar", () => {
    const en: Transcript = {
      engine: "subtitle-srt", language: "en", durationSec: 4,
      segments: [{ id: 1, startSec: 0, endSec: 4, text: "The discount never comes, honestly.", words: [] }],
    };
    // Tahmin "en" derdi ama kullanıcı tr dedi: system, user ve inceleme promptu tr olur
    expect(promptLanguage(en, "tr")).toBe("tr");
    expect(highlightSystemPrompt(en, "standard", [], undefined, undefined, undefined, undefined, undefined, "tr"))
      .toContain("kurgu stratejistsin");
    expect(buildHighlightPrompt(en, 6, undefined, undefined, "tr")).toContain("【Döküm】");
    expect(reviewSystemPrompt(en, "tr")).toContain("acımasız bir kısa video içerik denetçisi");
    expect(buildReviewPrompt(en, [], "tr")).toContain("【Çıktı biçimi】");
    // auto hiçbir şeyi değiştirmez: tahmin aynen çalışır
    expect(promptLanguage(en, "auto")).toBe("en");
    expect(promptLanguage({ ...trTx, language: "auto" }, "auto")).toBe("tr");
    // ters yön de mümkün: Türkçe sanılan döküm için en/zh zorlanabilir
    expect(promptLanguage(trTx, "en")).toBe("en");
    expect(promptLanguage(en, "zh")).toBe("zh");
  });

  it("süre kademesi Türkçe satırı da yeniden yazar", () => {
    expect(highlightSystemPrompt(trTx)).toContain("Süre 15–60 saniye");
    expect(highlightSystemPrompt(trTx, "short")).toContain("Süre 10–30 saniye");
    expect(highlightSystemPrompt(trTx, "extended")).toContain("Süre 60–120 saniye");
  });

  it("Türkçe prompt'ta kategori ölçütleri de Türkçe gelir", () => {
    const out = highlightSystemPrompt(trTx, "standard", [], undefined, undefined, { id: "shopping" }, undefined, undefined, "tr");
    expect(out).toContain("[Yayın türü ve ölçütler]");
    expect(out).toContain("canlı satış");
    // İngilizce gövdeye düşmemeli (eski davranış) ve CJK sızmamalı
    expect(out).not.toContain("[Stream type & criteria]");
    expect(out).not.toMatch(/[一-鿿]/);
  });

  it("değerlendirme ve moment kanalı da Türkçe", () => {
    expect(reviewSystemPrompt(trTx)).toContain("denetçisisin");
    expect(momentSystemPrompt("tr")).toContain("yüksek enerjili");
    const mp = buildMomentPrompt(
      [{ id: 7, startSec: 10, endSec: 14, evidence: ["loud", "danmaku"], text: "of yok artık" }],
      3,
      "tr"
    );
    expect(mp).toContain("Kanıt: ses yüksekliği zirvesi, canlı sohbet patlaması");
    expect(mp).toContain("momentId = yukarıdaki listedeki gerçek numara");
    expect(/[一-鿿]/.test(mp)).toBe(false);
  });

  it("Türkçe dökümde aday blokları Türkçe etiketlenir", () => {
    const p = buildReviewPrompt(trTx, [{ id: 1, title: "İndirim çelişkisi", startSec: 0, endSec: 12, text: trTx.segments.map((s) => s.text).join(" ") }]);
    expect(p).toContain("【Aday 1】");
    expect(p).toContain("Öncesi:");
  });

  it("Türkçe denetçi payoff ve loop da ister", () => {
    const sys = reviewSystemPrompt(trTx);
    expect(sys).toContain("payoff / ödeme (0-100)");
    expect(sys).toContain("ödemeyen kanca");
    expect(sys).toContain("Son olarak loop yaz");
    const p = buildReviewPrompt(trTx, [{ id: 1, title: "İndirim çelişkisi", startSec: 0, endSec: 12, text: trTx.segments.map((s) => s.text).join(" ") }]);
    expect(p).toContain("payoffNote");
    expect(p).toContain("loop = ≤30 sn kesit dikişsiz");
  });

  it("viral öğreti üç dilde de var(puan çıpası + sözün ödenmesi + tek başına anlaşılırlık)", () => {
    const tr = highlightSystemPrompt(trTx);
    expect(tr).toContain("【Puan nasıl verilir】");
    expect(tr).toContain("Açılışın kurduğu söz");
    expect(tr).toContain("Kesit tek başına anlaşılmalı");
    expect(tr).toContain("【Yorumlar yayılma alanıdır】");
    expect(tr).toContain("【Göndermeden önce】");
    const zh = highlightSystemPrompt(makeTranscript(["第一句话。"]));
    expect(zh).toContain("【分数怎么打】");
    expect(zh).toContain("只挖坑不填坑");
    expect(zh).toContain("【评论区就是传播面】");
    expect(zh).toContain("片段必须单独看得懂");
    expect(zh).toContain("【交卷前自检】");
    const en: Transcript = { ...makeTranscript(["First sentence here."]), language: "en" };
    expect(highlightSystemPrompt(en)).toContain("【How to score】");
    expect(highlightSystemPrompt(en)).toContain("【Comments are distribution】");
    expect(highlightSystemPrompt(en)).toContain("The clip must stand alone");
    expect(highlightSystemPrompt(en)).toContain("【Before you submit】");
  });

  it("Türkçe koşuda yardımcı bölümler de Türkçe(en'e düşmez)", () => {
    const sys = highlightSystemPrompt(trTx, "standard", ["deterjan"], undefined, undefined, undefined, { focus: "kampanya fiyatı" });
    expect(sys).toContain("[Ürün anlatımı modu]");
    expect(sys).toContain("[Kullanıcı notu]");
    expect(sys).not.toContain("[Product mode]");
    expect(sys).not.toContain("[User brief]");
    expect(/[一-鿿]/.test(sys)).toBe(false);
  });
});

describe("钩子写法教义与 titleFix(v0.38)", () => {
  const zhTx = makeTranscript(["第一句话。"]);
  const enTx: Transcript = { ...makeTranscript(["First sentence here."]), language: "en" };
  const trTx: Transcript = {
    engine: "test",
    language: "tr",
    durationSec: 4,
    segments: [{ id: 1, startSec: 0, endSec: 4, text: "İndirim hiç gelmiyor, gerçekten.", words: [] }],
  };

  it("三语的 stage-1 系统提示词都带写法教义,英文/土耳其语块不夹中文", () => {
    expect(highlightSystemPrompt(zhTx)).toContain("【钩子与标题:让人非点不可的写法】");
    expect(highlightSystemPrompt(enTx)).toContain("【Hooks and titles: how to write them】");
    expect(highlightSystemPrompt(trTx)).toContain("【Kanca ve başlık: nasıl yazılır】");
    expect(/[一-鿿]/.test(highlightSystemPrompt(enTx))).toBe(false);
    expect(/[一-鿿]/.test(highlightSystemPrompt(trTx))).toBe(false);
  });

  it("moment / 评审通道也带(评审是短版)", () => {
    expect(momentSystemPrompt("zh")).toContain("【钩子与标题:让人非点不可的写法】");
    expect(momentSystemPrompt("tr")).toContain("【Kanca ve başlık: nasıl yazılır】");
    expect(reviewSystemPrompt(zhTx)).toContain("【悬念句写法】");
    expect(reviewSystemPrompt(enTx)).toContain("How to write the on-screen hook");
    expect(reviewSystemPrompt(trTx)).toContain("Merak cümlesi nasıl yazılır");
  });

  it("加了教义块也没破时长改写(档位字符串仍被替换)", () => {
    expect(highlightSystemPrompt(zhTx)).toContain("时长 15~60 秒");
    expect(highlightSystemPrompt(zhTx, "short")).toContain("时长 10~30 秒(硬性区间");
    expect(highlightSystemPrompt(trTx, "extended")).toContain("Süre 60–120 saniye");
    expect(highlightSystemPrompt(enTx, "long")).toContain("Length 40–90 seconds");
  });

  it("评审的 titleFix 过了本地质检才采纳", () => {
    const base = {
      startSec: 0, endSec: 10, text: "", title: "今天聊聊吸水性", hook: "", reason: "",
      boundary: "exact" as const, keywords: [], recommended: true, reviewNote: "",
    };
    const fixed = applyReviews(
      [{ ...base, id: 1, score: 90 }],
      [{ id: 1, keep: true, gate: "publish", score: 74, note: "", titleFix: "半杯水都不渗,这张纸凭什么" }],
      "zh"
    );
    expect(fixed[0].title).toBe("半杯水都不渗,这张纸凭什么");
    // 改成一个新的套话 → 不采纳,保留原标题
    const worse = applyReviews(
      [{ ...base, id: 1, score: 90 }],
      [{ id: 1, keep: true, gate: "publish", score: 74, note: "", titleFix: "本视频聊聊吸水性" }],
      "zh"
    );
    expect(worse[0].title).toBe("今天聊聊吸水性");
    // 与现标题相同 / 评审没给这个字段 → 一律不动
    const noop = applyReviews(
      [{ ...base, id: 1, score: 90 }],
      [{ id: 1, keep: true, gate: "publish", score: 74, note: "", titleFix: "今天聊聊吸水性" }],
      "zh"
    );
    expect(noop[0].title).toBe("今天聊聊吸水性");
    const absent = applyReviews([{ ...base, id: 1, score: 90 }], [{ id: 1, keep: true, gate: "publish", score: 74, note: "" }], "zh");
    expect(absent[0].title).toBe("今天聊聊吸水性");
  });

  it("parseReviews 读得出 titleFix,超长截到 40 字", () => {
    const out = parseReviews('{"reviews":[{"id":1,"keep":true,"titleFix":"半杯水都不渗,这张纸凭什么"}]}');
    expect(out[0].titleFix).toBe("半杯水都不渗,这张纸凭什么");
    const long = parseReviews(`{"reviews":[{"id":1,"keep":true,"titleFix":"${"差".repeat(60)}"}]}`);
    expect(Array.from(long[0].titleFix!).length).toBe(40);
  });
});

describe("时长档 (clip length)", () => {
  it("standard 保持原 system prompt;short/long 改写时长行(中英)", () => {
    const zh = makeTranscript(["第一句话。", "第二句话。"]);
    expect(highlightSystemPrompt(zh)).toContain("时长 15~60 秒");
    expect(highlightSystemPrompt(zh, "short")).toContain("时长 10~30 秒(硬性区间");
    expect(highlightSystemPrompt(zh, "long")).toContain("时长 40~90 秒");
    const en: Transcript = { ...makeTranscript(["First sentence here.", "Second sentence there."]), language: "en" };
    expect(highlightSystemPrompt(en, "short")).toContain("Length 10–30 seconds (hard window");
    expect(highlightSystemPrompt(en, "long")).toContain("Length 40–90 seconds");
  });

  it("档位区间就是硬界:standard 15–60,下界不再打 0.5× 折扣", () => {
    expect(CLIP_LENGTH_RANGES.standard).toEqual({ minSec: 15, maxSec: 60 });
    expect(CLIP_LENGTH_RANGES.short).toEqual({ minSec: 10, maxSec: 30 });
    expect(CLIP_LENGTH_RANGES.long).toEqual({ minSec: 40, maxSec: 90 });
    expect(CLIP_LENGTH_RANGES.extended).toEqual({ minSec: 60, maxSec: 120 });
  });
});

describe("短窗口按整句长大 (growUtteranceWindow)", () => {
  // makeTranscript:每字 0.2 秒,句间 0.5 秒 → 2 秒的话 + 0.5 秒空隙 = 每句 2.5 秒
  const tx = makeTranscript(Array.from({ length: 8 }, (_, i) => `第${i + 1}句独立完整的话`));
  const cueStarts = tx.segments.map((s) => s.startSec);
  const cueEnds = tx.segments.map((s) => s.endSec);

  it("够长就不动", () => {
    expect(growUtteranceWindow(tx, 0, 20, { minSec: 15, maxSec: 60 })).toEqual({
      startSec: 0, endSec: 20, addedCues: 0, ok: true,
    });
  });
  it("短了往后接整句,落点永远是整句边界", () => {
    const first = tx.segments[0]!;
    const grown = growUtteranceWindow(tx, first.startSec, first.endSec, { minSec: 15, maxSec: 60 });
    expect(grown.addedCues).toBeGreaterThan(0);
    expect(grown.endSec - grown.startSec).toBeGreaterThanOrEqual(15);
    expect(grown.ok).toBe(true);
    expect(cueEnds).toContain(grown.endSec);
    // 起点没动:往后接就够了(钩子的兑现句在后面)
    expect(grown.startSec).toBe(first.startSec);
  });
  it("往后接不到下限时往回接铺垫", () => {
    const last = tx.segments[tx.segments.length - 1]!;
    const grown = growUtteranceWindow(tx, last.startSec, last.endSec, { minSec: 15, maxSec: 60 });
    expect(grown.ok).toBe(true);
    expect(grown.endSec).toBe(last.endSec);
    expect(grown.startSec).toBeLessThan(last.startSec);
    expect(cueStarts).toContain(grown.startSec);
  });
  it("上限一到就停,不越档", () => {
    const grown = growUtteranceWindow(tx, 0, 2, { minSec: 15, maxSec: 12 });
    expect(grown.endSec - grown.startSec).toBeLessThanOrEqual(12);
    expect(grown.ok).toBe(false); // 长不到下限 → 调用方按长度丢掉
  });
  it("整条稿都不够长时如实报告长不到位", () => {
    const tiny = makeTranscript(["甲乙丙丁戊"]);
    const grown = growUtteranceWindow(tiny, 0, tiny.segments[0]!.endSec, { minSec: 15, maxSec: 60 });
    expect(grown.ok).toBe(false);
    expect(grown.addedCues).toBe(0);
  });
});

describe("renderSignals / signal injection", () => {
  const signals = {
    loudPeaks: [{ startSec: 192, endSec: 198 }],
    cutDense: [{ startSec: 500, endSec: 515 }],
  };

  it("renders bilingual signal blocks with MM:SS ranges", () => {
    const zh = renderSignals(signals, "zh");
    expect(zh).toContain("画面与声音信号");
    expect(zh).toContain("03:12-03:18");
    const en = renderSignals(signals, "en");
    expect(en).toContain("Audiovisual signals");
    expect(en).toContain("08:20-08:35");
  });

  it("empty signals render nothing", () => {
    expect(renderSignals({ loudPeaks: [], cutDense: [] }, "zh")).toBe("");
    expect(renderSignals(undefined, "zh")).toBe("");
  });

  it("emotionPeaks 存在时渲染表情峰值行", () => {
    const withEmotion = { ...signals, emotionPeaks: [{ startSec: 30, endSec: 42 }] };
    const zh = renderSignals(withEmotion, "zh");
    expect(zh).toContain("人脸表情峰值时段");
    expect(zh).toContain("00:30-00:42");
    expect(renderSignals(withEmotion, "en")).toContain("Facial-emotion peaks");
    expect(renderSignals(signals, "zh")).not.toContain("表情峰值");
  });

  it("visualPeaks 存在时渲染视觉爆点行", () => {
    const withVision = { ...signals, visualPeaks: [{ startSec: 60, endSec: 72 }] };
    const zh = renderSignals(withVision, "zh");
    expect(zh).toContain("视觉模型判定的画面爆点时刻");
    expect(zh).toContain("01:00-01:12");
    expect(renderSignals(withVision, "en")).toContain("Vision-model visual peaks");
    // 不带 visualPeaks 时该行不出现(老调用方零感知)
    expect(renderSignals(signals, "zh")).not.toContain("视觉模型");
  });

  it("土耳其语信号清单原生渲染(不落回英文,也不留 CJK)", () => {
    const tr = renderSignals({ ...signals, emotionPeaks: [{ startSec: 30, endSec: 42 }] }, "tr");
    expect(tr).toContain("Görüntü ve ses sinyalleri");
    expect(tr).toContain("Yüz ifadesi zirveleri");
    expect(tr).toContain("03:12-03:18");
    expect(tr).not.toContain("Audiovisual signals");
    expect(tr).not.toMatch(/[一-鿿]/);
  });

  it("buildHighlightPrompt embeds the signal section when provided", () => {
    const tx = makeTranscript(["第一句话。", "第二句话。"]);
    expect(buildHighlightPrompt(tx, 6, signals)).toContain("画面与声音信号");
    expect(buildHighlightPrompt(tx)).not.toContain("画面与声音信号");
  });
});

describe("商品讲解模式 (product mode)", () => {
  it("传商品词时 system prompt 追加商品段(中英),不传时不追加", () => {
    const zh = makeTranscript(["第一句话。", "第二句话。"]);
    expect(highlightSystemPrompt(zh)).not.toContain("商品讲解模式");
    const zhSys = highlightSystemPrompt(zh, "standard", ["抽纸", "面霜"]);
    expect(zhSys).toContain("【商品讲解模式】");
    expect(zhSys).toContain("抽纸、面霜");
    expect(zhSys).toContain("憋单");
    expect(zhSys).toContain("keywords 必须包含");
    const en: Transcript = { ...makeTranscript(["First sentence here.", "Second sentence there."]), language: "en" };
    const enSys = highlightSystemPrompt(en, "standard", ["tissue"]);
    expect(enSys).toContain("[Product mode]");
    expect(enSys).toContain("tissue");
    // 英文稿的商品段不夹带中文
    expect(/[一-鿿]/.test(enSys)).toBe(false);
  });

  it("商品段与时长档改写可叠加", () => {
    const zh = makeTranscript(["第一句话。", "第二句话。"]);
    const sys = highlightSystemPrompt(zh, "short", ["抽纸"]);
    expect(sys).toContain("时长 10~30 秒(硬性区间");
    expect(sys).toContain("【商品讲解模式】");
  });

  it("mergeProductKeywords:命中的商品词确定性并入 keywords", () => {
    expect(mergeProductKeywords(["吸水", "实测"], "这款抽纸的吸水速度你们看", ["抽纸", "面霜"])).toEqual([
      "吸水",
      "实测",
      "抽纸",
    ]);
  });

  it("mergeProductKeywords:空商品词表原样返回;未命中不并入", () => {
    expect(mergeProductKeywords(["a"], "任意文本", [])).toEqual(["a"]);
    expect(mergeProductKeywords(["a"], "没提到商品", ["抽纸"])).toEqual(["a"]);
  });

  it("mergeProductKeywords:拉丁词大小写不敏感命中且去重", () => {
    // 命中匹配大小写不敏感
    expect(mergeProductKeywords([], "The new iPhone case is great", ["iphone"])).toEqual(["iphone"]);
    // 已在 keywords 里(大小写不同)不重复并入
    expect(mergeProductKeywords(["iPhone"], "the iphone case", ["IPHONE"])).toEqual(["iPhone"]);
    // 空白商品词被忽略
    expect(mergeProductKeywords([], "some text", ["  ", ""])).toEqual([]);
  });

  it("mergeProductKeywords:Türkçe İ/I 折叠(JS toLowerCase 的 U+0307 陷阱)", () => {
    // "İ".toLowerCase() = "i" + U+0307 — plain includes() never matches "istanbul"
    expect(mergeProductKeywords([], "İstanbul'da yeni bir telefon aldım", ["istanbul"], "tr")).toEqual(["istanbul"]);
    // I→ı folding both ways
    expect(mergeProductKeywords([], "ISITICI çok iyi", ["ısıtıcı"], "tr")).toEqual(["ısıtıcı"]);
    // Dedupe under the same fold
    expect(mergeProductKeywords(["İstanbul"], "istanbul harika", ["istanbul"], "tr")).toEqual(["İstanbul"]);
  });
});
