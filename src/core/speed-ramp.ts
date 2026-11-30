/**
 * 变速滤镜串:画面 `setpts`、声音 `atempo`(改速度不改音高,440Hz 还是 440Hz;
 * `asetrate` 会变成卡通音)。调用方把倍率从 cut 的 `speedRate` 传进来。
 *
 * 关键约定:**setpts 放在视频滤镜链的最末尾(字幕烧录之后)**。字幕按源时间编
 * 时间轴,烧完再变速,卡拉OK 跟着画面一起快——字幕不需要单独压缩时间。
 *
 * 2026-11 删掉了 `planHookRamp`:爆点闪现的迷你片曾按 1.4× 坡度播放(「预告片
 * 快半拍」),语速被推快之后观众**听不清**闪的那句话,而闪现的素材已经改成
 * 「全片最炸的那句台词」(见 coldopen 的 planCrucialLine)——原速播出来才算说给
 * 观众听。迷你片因此一律原速,文档里「闪现是预告片所以要快」的旧理由不再成立。
 * 这里的滤镜串本身保留:它是 cut 的通用能力(README v0.40.0 记的已知缺口:
 * 速度斜坡还只能从 cut/导出选项传,渲染界面没有开关)。
 */

/** atempo 单个实例的合法范围(ffmpeg 限制 0.5–2.0;超出要串联,这里不做)。 */
const ATEMPO_MIN = 0.5;
const ATEMPO_MAX = 2;

/** 倍率可用吗:有限、为正、且不近似等于 1(等于 1 = 不变速,链路逐字节不变)。 */
function usableRate(rate: number | undefined): number | null {
  if (typeof rate !== "number" || !Number.isFinite(rate) || !(rate > 0)) return null;
  if (Math.abs(rate - 1) < 1e-6) return null;
  return Math.min(ATEMPO_MAX, Math.max(ATEMPO_MIN, rate));
}

/** 视频变速滤镜;倍率等于 1 或非法返回空串。 */
export function speedVideoStage(rate: number | undefined): string {
  const r = usableRate(rate);
  if (r === null) return "";
  // 只重排时间戳,不丢帧:输出帧率不变,帧数按倍率变少
  return `setpts=(PTS-STARTPTS)/${r.toFixed(4)}`;
}

/** 音频变速滤镜(改速度不改音高);倍率等于 1 或非法返回空串。 */
export function speedAudioStage(rate: number | undefined): string {
  const r = usableRate(rate);
  return r === null ? "" : `atempo=${r.toFixed(4)}`;
}
