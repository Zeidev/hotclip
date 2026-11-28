/**
 * Kesit sonunu cümle sonuna tamamlar.
 *
 * Neden: seçim alıntıyla yapılıyor ama döküm her zaman cümle sonunda kesmiyor.
 * Yüklenen SRT/VTT dökümlerinde noktalama ya hiç yok (otomatik altyazı) ya da
 * cümle birkaç kutuya bölünmüş oluyor: kesit bir kutunun sonunda bitiyor,
 * bir sonraki kutu aynı cümlenin devamı oluyor ve izleyici cümleyi yarım
 * duyuyor ("son cümlenin yarısında kesiliyor").
 *
 * Kural (ölçümle seçildi): kesitin bittiği kutu noktayla bitmiyorsa ve bir
 * sonraki kutu `continueGapSec` içinde başlıyorsa cümle sürüyor demektir —
 * sonu bir sonraki gerçek duraklamaya kadar uzat. Ölçüm (21 gerçek proje,
 * 37667 kutu sınırı): noktasız sınırların boşluk medyanı 0.00 sn, noktalı
 * sınırların 0.46 sn — 0.35 sn eşiği noktalı sınırların %47'sini, noktasız
 * sınırların %71'ini "devam" sayıyor, yani devamı kaçırma tarafında güvenli.
 */
import type { Transcript } from "../transcribe/types";

/** Bu boşluktan kısa aralıkta gelen kutu aynı cümlenin devamı sayılır (sn). */
export const CONTINUE_GAP_SEC = 0.35;
/** Tek seferde en fazla bu kadar uzatılır — kaçak bir döngü kesiti şişirmesin (sn). */
export const TAIL_EXTEND_MAX_SEC = 12;
/** Nokta/virgül dışı bitişler cümle sonu sayılmaz; tırnak ve parantez yok sayılır. */
const SENTENCE_END = /[.!?…:]["'”’»)\]]*$/;
const EPS = 0.02;
/** Emniyet valfi: bozuk bir döküm sonsuz döngü yapmasın. */
const MAX_STEPS = 32;

export interface TailCompletion {
  /** Tamamlanmış bitiş (tamamlanamadıysa girdi değeri). */
  endSec: number;
  /** Ne kadar uzatıldı (sn; 0 = dokunulmadı). */
  extendedSec: number;
  /** Uzatma uzunluk tavanına dayandı — cümle hâlâ yarım olabilir. */
  truncatedByCap: boolean;
}

export interface TailOptions {
  /** Kesitin büyüyebileceği en son an (sn). */
  capSec: number;
  continueGapSec?: number;
  extendMaxSec?: number;
}

/** `sec` anı bir kutunun içine düşüyorsa o kutunun bitişi, yoksa null. */
function cueEndAround(transcript: Transcript, sec: number): number | null {
  for (const s of transcript.segments) {
    if (sec > s.startSec + EPS && sec < s.endSec - EPS) return s.endSec;
  }
  return null;
}

/**
 * `endSec`'i, cümle bitene kadar ileri taşır (kutular üzerinden yürüyerek).
 * Noktalama varsa ona uyar; yoksa yalnızca duraklamayı ölçüt alır.
 */
export function completeUtteranceTail(transcript: Transcript, endSec: number, options: TailOptions): TailCompletion {
  const continueGapSec = options.continueGapSec ?? CONTINUE_GAP_SEC;
  const cap = Math.min(options.capSec, endSec + (options.extendMaxSec ?? TAIL_EXTEND_MAX_SEC));
  const segs = transcript.segments;
  let end = endSec;
  let truncatedByCap = false;
  for (let step = 0; step < MAX_STEPS; step++) {
    // kutu ortasında bitiyorsa önce o kutunun sonuna in
    const inside = cueEndAround(transcript, end);
    const next = inside ?? nextCueEnd(segs, end, continueGapSec);
    if (next === null || next <= end + EPS) break;
    if (next > cap + EPS) {
      // cümle daha ileride bitiyor ama uzunluk tavanı yetmiyor: kesiti yerinde bırak
      if (step > 0) truncatedByCap = true;
      break;
    }
    end = next;
  }
  return {
    endSec: end,
    extendedSec: Math.max(0, end - endSec),
    truncatedByCap,
  };
}

/**
 * `end` bir kutu bitişinde/boşlukta ise: o kutu cümle sonuyla bitmiyorsa ve
 * sonraki kutu duraklama eşiği içinde başlıyorsa sonraki kutunun bitişini döner.
 */
function nextCueEnd(segs: Transcript["segments"], end: number, continueGapSec: number): number | null {
  let idx = -1;
  for (let i = 0; i < segs.length; i++) {
    if (segs[i].endSec <= end + EPS) idx = i;
    else break;
  }
  if (idx < 0) return null;
  const cur = segs[idx];
  if (SENTENCE_END.test(cur.text.trim())) return null;
  const next = segs[idx + 1];
  if (!next) return null;
  if (next.startSec - end >= continueGapSec) return null;
  return next.endSec;
}
