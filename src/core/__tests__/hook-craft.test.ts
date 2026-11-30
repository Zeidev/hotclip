/**
 * 写法教义(hook-craft):它是直接拼进系统提示词的字符串,一旦漏了某个语言
 * 的分支、或者英文块里混进中文,提示词就悄悄坏掉(品类判据踩过这个坑),
 * 所以这里把「三语都在、语言不串、不含时长档位字符串」钉死。
 */
import { describe, it, expect } from "vitest";
import { HOOK_MECHANICS, hookCraftSection, onScreenHookRules, pickLineRules } from "../hook-craft";

const LANGS = ["zh", "tr", "en"] as const;
const CJK = /[一-鿿]/;
const TURKISH_LETTERS = /[ğĞıİşŞçÇöÖüÜ]/;
/** highlightSystemPrompt 会 replace 这些时长档位字符串——教义块里绝不能有。 */
const LENGTH_TIERS = ["15~60 秒", "15–60 seconds", "15–60 saniye", "60~120 秒", "40~90 秒"];

describe("hookCraftSection", () => {
  it("三语区块都非空、以标题行开头、同一语言稳定同文", () => {
    for (const lang of LANGS) {
      const s = hookCraftSection(lang);
      expect(s.trim().length).toBeGreaterThan(200);
      expect(s.startsWith("\n\n【")).toBe(true);
      expect(hookCraftSection(lang)).toBe(s);
    }
  });

  it("五种机制齐全,各自的名称/规则/正反例都在块里", () => {
    expect(HOOK_MECHANICS).toHaveLength(5);
    expect(new Set(HOOK_MECHANICS.map((m) => m.id)).size).toBe(5);
    for (const lang of LANGS) {
      const s = hookCraftSection(lang);
      for (const m of HOOK_MECHANICS) {
        expect(m.name[lang].trim()).not.toBe("");
        expect(s).toContain(m.name[lang]);
        expect(s).toContain(m.rule[lang]);
        expect(s).toContain(m.fix.bad[lang]);
        expect(s).toContain(m.fix.good[lang]);
      }
    }
  });

  it("语言不串:en/tr 块无中文,zh 块无土耳其语字母", () => {
    expect(CJK.test(hookCraftSection("en"))).toBe(false);
    expect(CJK.test(hookCraftSection("tr"))).toBe(false);
    expect(TURKISH_LETTERS.test(hookCraftSection("zh"))).toBe(false);
    expect(TURKISH_LETTERS.test(hookCraftSection("en"))).toBe(false);
  });

  it("机制名与正反例按语言原生,不是互抄", () => {
    for (const m of HOOK_MECHANICS) {
      expect(m.name.zh).not.toBe(m.name.en);
      expect(m.fix.good.zh).not.toBe(m.fix.good.en);
      expect(m.fix.good.tr).not.toBe(m.fix.good.en);
    }
  });

  it("不含时长档位字符串(否则会被时长改写误伤)", () => {
    for (const lang of LANGS) {
      const s = hookCraftSection(lang);
      for (const tier of LENGTH_TIERS) expect(s).not.toContain(tier);
    }
  });
});

describe("onScreenHookRules", () => {
  it("三语都短,且明显短于完整教义(评审提示词塞不下长块)", () => {
    for (const lang of LANGS) {
      const short = onScreenHookRules(lang);
      expect(short.trim().length).toBeGreaterThan(20);
      expect(short.length).toBeLessThan(hookCraftSection(lang).length);
    }
  });

  it("en/tr 短块同样不夹中文", () => {
    expect(CJK.test(onScreenHookRules("en"))).toBe(false);
    expect(CJK.test(onScreenHookRules("tr"))).toBe(false);
  });
});

// 2026-11 真实数据:243 条标题里 207 条没有任何「缺口」标记——一批平铺陈述。
// 可判定的硬判据会误伤好标题(「烧了四十九万美元」也没标记),所以改进放在
// 生成端:把「怎么凭空加缺口」写成三种改法。
describe("陈述改缺口教义(GAP_MOVES)", () => {
  it("三语块里都有「说法」和三种改法(不是互抄)", () => {
    expect(hookCraftSection("zh")).toContain("把陈述句改成缺口");
    expect(hookCraftSection("tr")).toContain("Düz cümleyi boşluğa çevir");
    expect(hookCraftSection("en")).toContain("Turn a statement into a gap");
    for (const lang of LANGS) {
      const s = hookCraftSection(lang);
      expect(s).toContain("1.");
      expect(s).toContain("2.");
      expect(s).toContain("3.");
    }
  });
  it("新增块没把语言串掉或混进时长档位(既有断言覆盖全文,这里点名字)", () => {
    expect(CJK.test(hookCraftSection("tr"))).toBe(false);
    expect(CJK.test(hookCraftSection("en"))).toBe(false);
    expect(TURKISH_LETTERS.test(hookCraftSection("en"))).toBe(false);
  });
});

// 挑句子(不是写句子)的判据:开场句 hookFix 与片头预告 coldOpenQuote 共用。
describe("pickLineRules", () => {
  it("三语都非空、原生、无中文泄漏,且短于完整教义", () => {
    for (const lang of LANGS) {
      const s = pickLineRules(lang);
      expect(s.trim().length).toBeGreaterThan(20);
      expect(s.length).toBeLessThan(hookCraftSection(lang).length);
      expect(s).not.toContain("15~60 秒");
      expect(s).not.toContain("15–60 seconds");
      expect(s).not.toContain("15–60 saniye");
    }
    expect(CJK.test(pickLineRules("en"))).toBe(false);
    expect(CJK.test(pickLineRules("tr"))).toBe(false);
  });
  it("每条判据都点到:自己站得住 / 收在爆点 / 逐字引文 / 开场句之后", () => {
    expect(pickLineRules("tr")).toContain("Kendi başına");
    expect(pickLineRules("tr")).toContain("Birebir alıntı");
    expect(pickLineRules("tr")).toContain("sonraki");
    expect(pickLineRules("en")).toContain("Stands alone");
    expect(pickLineRules("en")).toContain("Verbatim");
    expect(pickLineRules("zh")).toContain("单独成立");
    expect(pickLineRules("zh")).toContain("逐字引用");
  });
});
