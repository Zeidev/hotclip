/**
 * İki gerçek şikâyetin kilidi:
 *  1 "son cümlenin yarısında kesiliyor" — kesit sonu cümle sonuna tamamlanır
 *    (completeUtteranceTail)
 *  2 "çok kötü içerikler üretiyor" — kimsenin konuşmadığı "yüksek enerjili an"
 *    aday olamaz (fitMomentToSpeech + momentsToCandidates.recommended)
 *
 * Sayılar 21 gerçek projenin dökümünden ölçüldü (bkz. complete.ts başlığı):
 * noktasız kutu sınırlarının boşluk medyanı 0.00 sn, noktalı sınırların 0.46 sn.
 */
import { describe, it, expect } from "vitest";
import { completeUtteranceTail, CONTINUE_GAP_SEC, TAIL_EXTEND_MAX_SEC } from "../highlight/complete";
import { fitMomentToSpeech, MOMENT_MIN_SPEECH_SEC } from "../highlight/moments";
import { momentsToCandidates } from "../highlight/detect";
import type { Transcript, TranscriptSegment } from "../transcribe/types";

/** [start, end, text] üçlülerinden döküm kur. */
function transcript(rows: [number, number, string][], durationSec = 600): Transcript {
  const segments: TranscriptSegment[] = rows.map(([startSec, endSec, text], i) => ({
    id: i + 1,
    startSec,
    endSec,
    text,
    words: [],
  }));
  return { language: "tr", segments, engine: "test", durationSec };
}

describe("completeUtteranceTail", () => {
  it("noktasız kutu sınırında biten kesiti cümlenin sonuna kadar uzatır", () => {
    // Yüklenen SRT: bir cümle üç kutuya bölünmüş, kutular arası boşluk 0
    const tx = transcript([
      [10, 13, "ben çok küstüm night online"],
      [13, 16, "community'ye nedenini anlatıcam"],
      [16, 19, "neden küstüğümü çöktüm birader ya"],
      [20.2, 23, "başka bir konu"],
    ]);
    const out = completeUtteranceTail(tx, 13, { capSec: 60 });
    expect(out.endSec).toBe(19);
    expect(out.extendedSec).toBeCloseTo(6, 5);
  });

  it("noktayla biten kutuda durur", () => {
    const tx = transcript([
      [10, 13, "Boku yedik."],
      [13.05, 16, "Ev oldu okul."],
    ]);
    expect(completeUtteranceTail(tx, 13, { capSec: 60 }).endSec).toBe(13);
  });

  it("duraklama varsa uzatmaz (yeni cümle başlıyor)", () => {
    const tx = transcript([
      [10, 13, "noktasız biten kutu"],
      [13 + CONTINUE_GAP_SEC + 0.05, 20, "arada nefes var"],
    ]);
    expect(completeUtteranceTail(tx, 13, { capSec: 60 }).endSec).toBe(13);
  });

  it("kutu ortasında biten kesiti kutu sonuna indirir", () => {
    const tx = transcript([[10, 20, "uzun bir kutu"]]);
    expect(completeUtteranceTail(tx, 14, { capSec: 60 }).endSec).toBe(20);
  });

  it("uzunluk tavanını aşmaz ve tavanı bildirir", () => {
    const rows: [number, number, string][] = [];
    for (let i = 0; i < 20; i++) rows.push([10 + i * 3, 13 + i * 3, `kutu ${i}`]);
    const tx = transcript(rows);
    const out = completeUtteranceTail(tx, 13, { capSec: 25 });
    expect(out.endSec).toBeLessThanOrEqual(25);
    expect(out.truncatedByCap).toBe(true);
  });

  it("tavan zaten yeterliyse truncatedByCap false ve dokunulmaz", () => {
    const tx = transcript([[10, 13, "başka bir şey"]]);
    const out = completeUtteranceTail(tx, 13, { capSec: 60 });
    expect(out.endSec).toBe(13);
    expect(out.extendedSec).toBe(0);
    expect(out.truncatedByCap).toBe(false);
  });

  it("kutusuz (boş) dökümde girdiyi aynen döner", () => {
    const tx = transcript([]);
    const out = completeUtteranceTail(tx, 42, { capSec: 60 });
    expect(out.endSec).toBe(42);
  });

  it("uzatma tavanı TAIL_EXTEND_MAX_SEC ile sınırlı", () => {
    const rows: [number, number, string][] = [];
    for (let i = 0; i < 20; i++) rows.push([100 + i * 3, 103 + i * 3, `kutu ${i}`]);
    const tx = transcript(rows);
    const out = completeUtteranceTail(tx, 103, { capSec: 100000 });
    expect(out.endSec).toBe(103 + TAIL_EXTEND_MAX_SEC);
  });
});

describe("fitMomentToSpeech", () => {
  it("pencerede konuşma varsa pencereyi konuşma aralığına indirir", () => {
    const tx = transcript([
      [30, 33, "konuşma bir"],
      [33, 36, "konuşma iki"],
      [50, 53, "uzakta kalan"],
    ]);
    const fit = fitMomentToSpeech(tx, 20, 40);
    expect(fit).not.toBeNull();
    expect(fit!.startSec).toBe(30);
    expect(fit!.endSec).toBe(36);
    expect(fit!.coverage).toBeCloseTo(1, 5);
  });

  it("hiç konuşma yoksa null (boş aday üretilmez)", () => {
    const tx = transcript([[100, 103, "çok sonra"]]);
    expect(fitMomentToSpeech(tx, 0, 40)).toBeNull();
  });

  it("konuşma çok kısa ise null", () => {
    const tx = transcript([[10, 11, "tek kelime"]]);
    expect(fitMomentToSpeech(tx, 0, 40)).toBeNull();
  });

  it("pencerenin çoğu sessizse (müzik/ortam) null", () => {
    const tx = transcript([
      [0, 2.6, "iki buçuk saniye konuşma"],
      [60, 62, "sonra bir daha"],
    ]);
    expect(fitMomentToSpeech(tx, 0, 100)).toBeNull();
  });

  it("tam eşikteki konuşmayı kabul eder", () => {
    const tx = transcript([
      [0, MOMENT_MIN_SPEECH_SEC, "tam eşik"],
      [6, 6.01, "kuyruk"],
    ]);
    const fit = fitMomentToSpeech(tx, 0, MOMENT_MIN_SPEECH_SEC * 2.5);
    expect(fit).not.toBeNull();
    expect(fit!.speechSec).toBeGreaterThanOrEqual(MOMENT_MIN_SPEECH_SEC);
  });
});

describe("momentsToCandidates", () => {
  const moment = [{ id: 4, startSec: 30, endSec: 36, heat: 1, evidence: ["cut"] as const }];

  it("konuşma yoksa recommended=false (boş kesit önerilmez)", () => {
    const tx = transcript([[200, 203, "başka yerde konuşma"]]);
    const out = momentsToCandidates(tx, moment as never, [
      { momentId: 4, title: "40 saniye tek kesme yok", hook: "", score: 99, reason: "", keywords: [] },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].text).toBe("");
    expect(out[0].recommended).toBe(false);
  });

  it("konuşma varsa metni doldurur ve recommended=true", () => {
    const tx = transcript([[30, 33, "Ne dedin sen?"], [33, 36, "Bak şimdi."]]);
    const out = momentsToCandidates(tx, moment as never, [
      { momentId: 4, title: "Ne dedin sen?", hook: "Ne dedin sen?", score: 88, reason: "", keywords: [] },
    ]);
    expect(out[0].text).toContain("Ne dedin sen?");
    expect(out[0].recommended).toBe(true);
  });

  it("uydurma momentId atlanır", () => {
    const tx = transcript([[30, 33, "x y z"]]);
    const out = momentsToCandidates(tx, moment as never, [
      { momentId: 99, title: "yok", hook: "", score: 90, reason: "", keywords: [] },
    ]);
    expect(out).toHaveLength(0);
  });
});
