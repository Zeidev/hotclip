import { mkdtemp, readFile, rm } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { afterEach, describe, expect, it } from "vitest";
import { exportClips, type ExportClipSpec } from "../export";
import { runFfmpeg } from "../cut";
import type { TranscriptWord } from "../../shared/api-types";

// 2026-11 用户要求:爆点闪现「hızlandırma olmasın ve en can alıcı noktayı söylesin」。
// 真 FFmpeg 跑一条完整导出,钉住三件事:
//  1) 迷你片素材 = 全片最炸的那句台词(coldOpenQuote),不是响度峰;
//  2) 迷你片按**原速**装配——回执 coldOpenSec 与台词的源时长一致(1.4× 坡度
//     会落在 2/1.4=1.43s 附近,离这里差半个秒以上);
//  3) 成片总长 = 正片 + coldOpenSec(时间轴没有被压缩)。

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function workspace(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "hotclip-flash-test-"));
  folders.push(folder);
  return folder;
}

/** 每字 0.5s 的等宽词流,从 startSec 起。 */
function words(text: string, startSec: number, perChar = 0.5): TranscriptWord[] {
  return Array.from(text).map((ch, i) => ({
    text: ch,
    startSec: startSec + i * perChar,
    endSec: startSec + (i + 1) * perChar,
  }));
}

describe("flash-forward 真实导出(原速 + 闪最炸的那句)", () => {
  it("闪的是 coldOpenQuote 那句,迷你片按原速装配,成片时长=正片+迷你片", async () => {
    const folder = await workspace();
    const source = join(folder, "source.mp4");
    const outDir = join(folder, "out");
    // 30 秒合成源:小画面 + 连续 440Hz(响度平坦,响度峰路径挑不出东西,
    // 所以这条片只能靠引文路径出闪现)
    await runFfmpeg([
      "-hide_banner", "-y",
      "-f", "lavfi", "-i", "color=c=0x203040:size=160x90:rate=24",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=30",
      "-t", "30", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", source,
    ]);

    // 切片 0-30s:开场句在 0s,中段那句在最炸的 15s(2.5s 长)
    const quote = "最关键台词";
    const clipWords = [...words("开场一句先垫", 0), ...words(quote, 15)];
    const specs: ExportClipSpec[] = [
      {
        id: 1,
        title: "flash",
        startSec: 0,
        endSec: 30,
        words: clipWords,
        meta: {
          hook: "开场一句先垫",
          coldOpenQuote: quote,
          text: "",
          score: 80,
          reason: "test",
          recommended: true,
          reviewNote: "",
        },
      },
    ];
    await exportClips(source, specs, outDir, {
      vertical: false,
      qa: false,
      flashForward: true,
      coldOpen: false,
    });

    const receipt = JSON.parse(await readFile(join(outDir, "clips.json"), "utf8")) as {
      clips: Array<{ durationSec: number; render: Record<string, unknown> }>;
    };
    const clip = receipt.clips[0];
    const miniSourceSec = quote.length * 0.5; // 2.5s:词流的真实源时长
    const coldOpenSec = clip.render.coldOpenSec as number;

    expect(clip.render.flashForward).toBe(true);
    expect(clip.render.flashSource).toBe("line"); // 引文路径,不是响度峰
    expect(clip.render.coldOpenSkipped).toBeUndefined();
    // 原速:迷你片源时长 2.5s;接缝走 xfade 时 coldOpenSec 会短一个交叠(0.3s),
    // 两端吸附静音只会把窗**往外**扩,所以下限是 miniSource−交叠。
    // 1.4× 坡度下这里会是 2.5/1.4−0.3 ≈ 1.49s,落在下限之外。
    expect(coldOpenSec).toBeGreaterThan(miniSourceSec - 0.3 - 0.05);
    expect(coldOpenSec).toBeLessThan(miniSourceSec + 1.0);
    // 成片总长:正片 30s + 迷你片在时间轴上的实际占位(coldOpenSec 已扣掉交叠)
    expect(clip.durationSec).toBeGreaterThan(30 + coldOpenSec - 0.3);
    expect(clip.durationSec).toBeLessThan(30 + coldOpenSec + 0.3);
  }, 120_000);
});