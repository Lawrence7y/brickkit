/**
 * @fileoverview M17b 环绕短视频关键帧抽取与去重优选（video-init）。
 *
 * 纯 JS 帧清晰度评估（Laplacian 方差）+ 64 位 dHash 感知哈希去重 + 轨道均匀选帧；
 * 调用宿主机 `ffmpeg` 抽帧，若未安装 `ffmpeg` 则抛出清晰可执行中文提示。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function assertRgba(rgba, w, h, fnName) {
  if (!rgba || typeof rgba.length !== 'number') {
    throw new Error(`${fnName}：rgba 必须是字节数组`);
  }
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new Error(`${fnName}：w/h 必须是正整数，收到 ${JSON.stringify([w, h])}`);
  }
  if (rgba.length < w * h * 4) {
    throw new Error(`${fnName}：rgba 长度 ${rgba.length} 小于 w*h*4=${w * h * 4}`);
  }
}

function lumaAt(rgba, idx4) {
  return 0.299 * rgba[idx4] + 0.587 * rgba[idx4 + 1] + 0.114 * rgba[idx4 + 2];
}

/**
 * 计算帧清晰度（Laplacian 方差）。数值越大越清晰；纯色或过小图像返回 0。
 */
export function scoreFrameSharpness(rgba, w, h) {
  assertRgba(rgba, w, h, 'scoreFrameSharpness');
  if (w < 3 || h < 3) return 0;

  const gray = new Float64Array(w * h);
  for (let i = 0; i < w * h; i++) {
    gray[i] = lumaAt(rgba, i * 4);
  }

  let sum = 0;
  let sum2 = 0;
  let count = 0;
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const p = row + x;
      const lap = 4 * gray[p] - gray[p - 1] - gray[p + 1] - gray[p - w] - gray[p + w];
      sum += lap;
      sum2 += lap * lap;
      count++;
    }
  }
  if (!count) return 0;
  const mean = sum / count;
  const variance = Math.max(0, sum2 / count - mean * mean);
  return +variance.toFixed(4);
}

/**
 * 计算 64 位差值感知哈希（9×8 灰度降采样 → 8×8 横向亮度比较），返回 16 位小写十六进制串。
 */
export function computeDHash(rgba, w, h) {
  assertRgba(rgba, w, h, 'computeDHash');
  const gw = 9;
  const gh = 8;
  const grid = new Float64Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    const y0 = Math.floor((gy * h) / gh);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * h) / gh));
    for (let gx = 0; gx < gw; gx++) {
      const x0 = Math.floor((gx * w) / gw);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * w) / gw));
      let acc = 0;
      let n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          acc += lumaAt(rgba, (y * w + x) * 4);
          n++;
        }
      }
      grid[gy * gw + gx] = n ? acc / n : 0;
    }
  }

  let bits = 0n;
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < 8; gx++) {
      const left = grid[gy * gw + gx];
      const right = grid[gy * gw + gx + 1];
      bits = (bits << 1n) | (left > right ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, '0');
}

/**
 * 计算两个十六进制哈希串（或 BigInt）之间的汉明距离（不同比特数）。
 */
export function hammingDistance(a, b) {
  const toBig = (v) => {
    if (typeof v === 'bigint') return v;
    if (typeof v === 'string') {
      const clean = v.trim().replace(/^0x/i, '');
      if (!/^[0-9a-f]+$/i.test(clean)) {
        throw new Error(`hammingDistance：无效十六进制哈希 ${JSON.stringify(v)}`);
      }
      return BigInt(`0x${clean}`);
    }
    throw new Error(`hammingDistance：仅支持 hex 字符串或 BigInt，收到 ${typeof v}`);
  };
  let xor = toBig(a) ^ toBig(b);
  let dist = 0;
  while (xor > 0n) {
    dist += Number(xor & 1n);
    xor >>= 1n;
  }
  return dist;
}

/**
 * 从视频帧序列中按环绕轨道均匀挑选最清晰且非冗余（hamming >= minHamming）的关键帧。
 */
export function selectDiverseKeyframes(frames, { maxFrames = 16, minHamming = 6 } = {}) {
  if (!Array.isArray(frames)) {
    throw new Error('selectDiverseKeyframes：frames 必须是数组');
  }
  if (!Number.isInteger(maxFrames) || maxFrames < 1) {
    throw new Error(`selectDiverseKeyframes：maxFrames 必须是 >=1 的整数，收到 ${JSON.stringify(maxFrames)}`);
  }
  if (!Number.isFinite(minHamming) || minHamming < 0) {
    throw new Error(`selectDiverseKeyframes：minHamming 必须是非负有限数，收到 ${JSON.stringify(minHamming)}`);
  }
  if (!frames.length) return [];

  const enriched = frames.map((f, i) => {
    const sharpness = Number.isFinite(f.sharpness)
      ? f.sharpness
      : scoreFrameSharpness(f.rgba, f.w, f.h);
    const dhash = typeof f.dhash === 'string' && f.dhash
      ? f.dhash
      : computeDHash(f.rgba, f.w, f.h);
    return { ...f, index: f.index ?? i, sharpness, dhash };
  });

  // 第一阶段：按清晰度降序做 dHash 非冗余去重，保证相邻重复帧组里总是保留最清晰的那一帧
  const bySharpness = [...enriched].sort((a, b) => (b.sharpness - a.sharpness) || (a.index - b.index));
  const distinct = [];
  for (const cand of bySharpness) {
    if (distinct.every((sel) => hammingDistance(cand.dhash, sel.dhash) >= minHamming)) {
      distinct.push(cand);
    }
  }

  // 按时间/轨道顺序排列
  distinct.sort((a, b) => a.index - b.index);
  if (distinct.length <= maxFrames) {
    return distinct;
  }

  // 第二阶段：去重后仍超过 maxFrames 时，沿轨道均匀分桶并在每桶挑最清晰帧
  const picked = [];
  for (let b = 0; b < maxFrames; b++) {
    const lo = Math.floor((b * distinct.length) / maxFrames);
    const hi = Math.floor(((b + 1) * distinct.length) / maxFrames);
    const slice = distinct.slice(lo, Math.max(lo + 1, hi));
    slice.sort((a, c) => (c.sharpness - a.sharpness) || (a.index - c.index));
    if (slice[0]) picked.push(slice[0]);
  }
  picked.sort((a, b) => a.index - b.index);
  return picked;
}

/**
 * 调用宿主机 ffmpeg 从环绕短视频抽帧并筛选高清晰度、非冗余关键帧落盘到 outDir。
 */
export async function extractVideoKeyframes(
  videoPath,
  { outDir, fps = 2, maxFrames = 16, minHamming = 6, ffmpegBin = 'ffmpeg', spawnSyncFn = spawnSync } = {}
) {
  if (!videoPath || typeof videoPath !== 'string') {
    throw new Error('extractVideoKeyframes：必须提供 videoPath 字符串');
  }
  if (!outDir || typeof outDir !== 'string') {
    throw new Error('extractVideoKeyframes：必须提供 outDir 输出目录');
  }
  if (!fs.existsSync(videoPath)) {
    throw new Error(`extractVideoKeyframes：找不到视频文件 ${videoPath}`);
  }

  const probe = spawnSyncFn(ffmpegBin, ['-version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    throw new Error(
      `未检测到 ffmpeg，无法自动抽帧（命令 ${ffmpegBin} 不可用）。`
      + `请先安装 ffmpeg 并加入 PATH，或手动执行 `
      + `ffmpeg -i "${videoPath}" -vf fps=${fps} "${outDir}/frame_%04d.png" 抽帧后再运行 photo-init。`
    );
  }

  fs.mkdirSync(outDir, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(outDir, '.tmp-frames-'));
  try {
    const pattern = path.join(tmpDir, 'raw_%05d.png');
    const run = spawnSyncFn(ffmpegBin, ['-y', '-i', videoPath, '-vf', `fps=${fps}`, pattern], {
      encoding: 'utf8',
    });
    if (run.error || run.status !== 0) {
      throw new Error(`ffmpeg 抽帧失败（exit=${run.status}）：${(run.stderr || run.error?.message || '').slice(0, 300)}`);
    }

    const rawFiles = fs.readdirSync(tmpDir)
      .filter((name) => name.toLowerCase().endsWith('.png'))
      .sort();
    if (!rawFiles.length) {
      throw new Error(`ffmpeg 未抽取到任何 PNG 帧：${videoPath}`);
    }

    const { createCanvas, loadImage } = await import('@napi-rs/canvas');
    const frames = [];
    for (let i = 0; i < rawFiles.length; i++) {
      const fullPath = path.join(tmpDir, rawFiles[i]);
      const img = await loadImage(fs.readFileSync(fullPath));
      const w = img.width;
      const h = img.height;
      const canvas = createCanvas(w, h);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);
      const rgba = ctx.getImageData(0, 0, w, h).data;
      frames.push({
        index: i,
        timestampSec: +(i / fps).toFixed(3),
        srcFile: fullPath,
        w,
        h,
        rgba,
      });
    }

    const chosen = selectDiverseKeyframes(frames, { maxFrames, minHamming });
    const selected = [];
    for (let k = 0; k < chosen.length; k++) {
      const item = chosen[k];
      const outName = `keyframe_${String(k + 1).padStart(2, '0')}.png`;
      const destPath = path.join(outDir, outName);
      fs.copyFileSync(item.srcFile, destPath);
      selected.push({
        file: outName,
        path: destPath,
        index: item.index,
        timestampSec: item.timestampSec,
        sharpness: item.sharpness,
        dhash: item.dhash,
        width: item.w,
        height: item.h,
      });
    }

    return {
      outDir,
      ffmpegBin,
      fps,
      totalExtracted: frames.length,
      selected,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
