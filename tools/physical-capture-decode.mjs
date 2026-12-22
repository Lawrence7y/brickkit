#!/usr/bin/env node
/**
 * 不可信 PNG/JPEG 字节的独立解码子进程（被 physical-capture.mjs 以子进程 + 管道调用）。
 *
 * 主进程用 lstat 校验、按上限读入字节 → 以管道把字节喂给本子进程（不传路径，子进程不读盘）→
 * 本子进程调用本机已有解码器 sharp 做真实像素解码。标准输出只回一行脱敏 JSON
 * {ok, format, width, height} 或 {ok:false, code, msg}；不输出路径、字节或堆栈。
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const MAX_EDGE = 12000;
const MAX_PIXELS = 80_000_000;

const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', async () => {
  const buffer = Buffer.concat(chunks);
  let out;
  try {
    const sharp = require('sharp');
    const meta = await sharp(buffer, { failOn: 'error', limitInputPixels: MAX_PIXELS }).metadata();
    const actual = meta && meta.format === 'png' ? 'png' : (meta && (meta.format === 'jpeg' || meta.format === 'jpg') ? 'jpeg' : null);
    if (!actual) {
      out = { ok: false, code: 'photo-not-image', msg: '不是 PNG/JPEG 图片' };
    } else {
      const width = Number(meta.width);
      const height = Number(meta.height);
      if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
        out = { ok: false, code: 'photo-decode-failed', msg: '解码后尺寸无效' };
      } else if (width > MAX_EDGE || height > MAX_EDGE || width * height > MAX_PIXELS) {
        out = { ok: false, code: 'photo-too-large', msg: `尺寸 ${width}×${height} 超过上限` };
      } else if (meta.pages !== undefined && Number(meta.pages) > 1) {
        out = { ok: false, code: 'photo-format-mismatch', msg: '多页/动图不是单张 PNG/JPEG 照片' };
      } else {
        const raw = await sharp(buffer, { failOn: 'error', limitInputPixels: MAX_PIXELS }).raw().toBuffer();
        out = raw && raw.length > 0
          ? { ok: true, format: actual, width, height }
          : { ok: false, code: 'photo-decode-failed', msg: '像素解码为空' };
      }
    }
  } catch (err) {
    const message = String(err && err.message ? err.message : err);
    out = /corrupt|premature|read error|unsupported|Invalid|Unable to decode|bad/i.test(message)
      ? { ok: false, code: 'photo-decode-failed', msg: '解码器拒绝（内容损坏/截断）' }
      : { ok: false, code: 'photo-decode-failed', msg: '解码失败' };
  }
  process.stdout.write(JSON.stringify(out));
});
