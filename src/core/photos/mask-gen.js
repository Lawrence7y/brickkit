// 外部二值掩膜生成器（M3）：把现有前景提取结果落盘成**可审阅**的 .mask.png，并绑定 SHA-256。
//
// 三条硬纪律（与 src/core/external-photo-mask.js 的读取侧严格对称）：
//   1) **绝不替人签字**：产出的 foregroundMask 一律 `reviewed: false`。读取侧只有 reviewed === true
//      才解除降权，所以本模块生成的掩膜天生是「待审」状态——这是刻意的门禁，不是疏漏。
//   2) **生成即自检**：落盘后立刻用 `loadExternalPhotoMask()` 回读一遍。任何 EXTERNAL_MASK_ERROR_CODES
//      命中都视为本次生成失败，删掉半成品并如实报错——CLI 不能产出「看起来生成了但 diff 会拒绝」的掩膜。
//   3) **双向绑定**：patch 里同时写 sha256（掩膜字节）与 photoSha256（照片字节）。换了照片却沿用旧掩膜
//      是本类证据最典型的污染方式；若目标文件已存在且其绑定指向**另一张照片**，默认拒绝覆盖（需 force）。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { extractPhotoMask, MASK_HEIGHT } from '../diff/mask-extract.js';
import { loadExternalPhotoMask, EXTERNAL_MASK_ERROR_CODES } from '../external-photo-mask.js';
import { measureMaskComponents, classifyMaskFragmentation } from './mask-preflight.js';
import { extractMatForegroundMask } from './calibration-mat-detect.js';
import { extractChromaBaseplateMask } from './chroma-mask.js';

/** 生成侧标识：写进 photos[].foregroundMask.source，便于回查「这份掩膜是谁产的」 */
export const MASK_GEN_SOURCE = 'mask-gen';

let sharpPromise = null;
async function loadSharp() {
  if (!sharpPromise) {
    sharpPromise = import('sharp').then((m) => m.default).catch(() => {
      throw new Error('mask-gen 需要 sharp（npm i sharp），当前环境无法动态加载');
    });
  }
  return sharpPromise;
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** 掩膜文件名：`<photoId>.mask.png`（photoId 里的路径分隔符必须清掉，避免写出 outDir 之外） */
export function maskFileName(photoId) {
  const safe = String(photoId).replace(/[\\/:*?"<>|]/g, '_');
  if (!safe) throw new Error('maskFileName：photoId 不能为空');
  return `${safe}.mask.png`;
}

/** 叠加审阅图文件名：`<photoId>.overlay.png` */
export function overlayFileName(photoId) {
  return `${String(photoId).replace(/[\\/:*?"<>|]/g, '_')}.overlay.png`;
}

/** 把 1=前景 的掩膜编码成 0/255 单通道 PNG（灰度、不透明、无抗锯齿——读取侧只认纯黑纯白） */
async function encodeMaskPng(mask, w, h) {
  const sharp = await loadSharp();
  const raw = Buffer.allocUnsafe(w * h);
  for (let i = 0; i < w * h; i++) raw[i] = mask[i] ? 255 : 0;
  return sharp(raw, { raw: { width: w, height: h, channels: 1 } }).png({ compressionLevel: 9 }).toBuffer();
}

/** 红绿半透明叠加审阅图：前景绿、背景红，方便肉眼核对「掩膜是否吃掉了浅色零件」 */
async function encodeOverlayPng(rgba, mask, w, h) {
  const sharp = await loadSharp();
  const out = Buffer.allocUnsafe(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    const p = i * 4;
    const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
    // 前景：往绿偏（0,200,80）；背景：往红偏并压暗（220,30,30），半透明混合 45%
    const tint = mask[i] ? [0, 200, 80] : [220, 30, 30];
    const a = mask[i] ? 0.35 : 0.28;
    out[i * 3] = Math.round(r * (1 - a) + tint[0] * a);
    out[i * 3 + 1] = Math.round(g * (1 - a) + tint[1] * a);
    out[i * 3 + 2] = Math.round(b * (1 - a) + tint[2] * a);
  }
  return sharp(out, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
}

const photoKind = (p) => (typeof p.kind === 'string' && p.kind ? p.kind : 'exterior');
const SKIP_KINDS = new Set(['interior', 'module']);   // 局部拆解图的掩膜语义不同，默认不生成

/**
 * 为照片清单生成外部二值掩膜。
 *
 * @param {object} photosSet 照片清单（不会被就地修改）
 * @param {{dir: string, outDir: string, photoIds?: string[]|null, height?: number,
 *          writeOverlay?: boolean, force?: boolean, method?: string|null,
 *          strategy?: 'default'|'auto'|'mat'|'chroma-baseplate', chromaColor?: 'auto'|'green'|'blue'|'gray'}} opts
 * @returns {Promise<{generated: object[], failed: object[], warnings: object[], updatedPhotosSet: object}>}
 *          generated[] 每项：{ id, file, maskFile, maskPath, bytes, width, height, sha256, photoSha256,
 *                              components, fragmentation, patch, overlayFile, selfCheck }
 */
export async function generateExternalMasks(photosSet, opts = {}) {
  const {
    dir, outDir, photoIds = null, height = MASK_HEIGHT, writeOverlay = true, force = false, method = null,
    strategy = 'default', chromaColor = 'auto',
  } = opts;
  if (!['default', 'auto', 'mat', 'chroma-baseplate'].includes(strategy)) {
    throw new Error(`generateExternalMasks：未知 strategy ${strategy}（可选 default / auto / mat / chroma-baseplate）`);
  }
  if (!dir || typeof dir !== 'string') throw new Error('generateExternalMasks：必须给 dir（照片目录），否则相对 file 无法解析');
  if (!outDir || typeof outDir !== 'string') throw new Error('generateExternalMasks：必须给 outDir（掩膜输出目录）');
  if (!photosSet || !Array.isArray(photosSet.photos)) {
    throw new Error('generateExternalMasks：photosSet 必须有 photos 数组（见 docs/数据格式.md 的照片清单）');
  }
  fs.mkdirSync(outDir, { recursive: true });
  const wanted = photoIds ? new Set(photoIds) : null;
  const generated = [];
  const failed = [];
  const warnings = [];
  const photos = photosSet.photos.map((p) => (p && typeof p === 'object' ? { ...p } : p));

  for (let i = 0; i < photos.length; i++) {
    const p = photos[i];
    if (!p || typeof p.id !== 'string') continue;
    if (wanted && !wanted.has(p.id)) continue;
    if (!wanted && SKIP_KINDS.has(photoKind(p))) {
      warnings.push({ code: 'mask-gen-skipped', photo: p.id, msg: `${p.id}（kind=${photoKind(p)}）是局部拆解图，默认不生成外部掩膜；需要时用 photoIds 显式指定` });
      continue;
    }
    const file = typeof p.file === 'string' ? p.file : null;
    if (!file) {
      failed.push({ id: p.id, error: 'mask-missing-file', msg: `${p.id} 缺少 photos[].file` });
      warnings.push({ code: 'mask-missing-file', photo: p.id, msg: `${p.id} 缺少 photos[].file，跳过` });
      continue;
    }
    const absPhoto = path.isAbsolute(file) ? file : path.join(dir, file);
    let photoBuf;
    try {
      photoBuf = fs.readFileSync(absPhoto);
    } catch {
      failed.push({ id: p.id, error: 'mask-missing-file', msg: `${p.id} 的照片文件读不到：${path.basename(absPhoto)}` });
      warnings.push({ code: 'mask-missing-file', photo: p.id, msg: `${p.id} 的照片文件读不到：${path.basename(absPhoto)}` });
      continue;
    }

    // 幂等与防错：目标已存在且其**已绑定**的 photoSha256 指向另一张照片 → 拒绝覆盖（需 force）
    const photoSha = sha256(photoBuf);
    const maskFile = maskFileName(p.id);
    const overlayFile = overlayFileName(p.id);
    const maskAbs = path.join(outDir, maskFile);
    const boundPhotoSha = p.foregroundMask && typeof p.foregroundMask.photoSha256 === 'string'
      ? p.foregroundMask.photoSha256.trim().toLowerCase() : null;
    if (fs.existsSync(maskAbs) && boundPhotoSha && boundPhotoSha !== photoSha && force !== true) {
      const msg = `${p.id} 的掩膜文件已存在且绑定的是另一张照片（声明 ${boundPhotoSha.slice(0, 12)}… ≠ 当前 ${photoSha.slice(0, 12)}…）：`
        + '拒绝覆盖，请确认后传 force: true（换照片必须重新标注，不能沿用旧掩膜）';
      failed.push({ id: p.id, error: 'mask-photo-changed', msg });
      warnings.push({ code: 'mask-photo-changed', photo: p.id, msg });
      continue;
    }

    let res;
    try {
      if (strategy === 'mat') {
        res = await extractMatForegroundMask(photoBuf, { height });
        if (!res.ok) {
          const msg = `${p.id} 未检测到标定垫（${res.reason || 'mat-not-detected'}）`;
          failed.push({ id: p.id, error: 'mat-not-detected', msg });
          warnings.push({ code: 'mat-not-detected', photo: p.id, msg });
          continue;
        }
      } else if (strategy === 'chroma-baseplate') {
        res = await extractChromaBaseplateMask(photoBuf, {
          height,
          chromaColor,
          subject: p.subject ?? null,
        });
      } else if (strategy === 'auto') {
        const matRes = await extractMatForegroundMask(photoBuf, { height });
        if (matRes.ok && !matRes.degraded) {
          res = matRes;
        } else {
          res = await extractPhotoMask(photoBuf, {
            height,
            subject: p.subject ?? null,
            foregroundMask: null,
            dir: undefined,
          });
        }
      } else {
        res = await extractPhotoMask(photoBuf, {
          height,
          subject: p.subject ?? null,
          foregroundMask: null,          // 生成侧永远从原图重算，不吃旧掩膜（否则「换个参数再生成」会自我循环）
          dir: undefined,
        });
      }
    } catch (e) {
      failed.push({ id: p.id, error: 'extract-failed', msg: `${p.id} 前景提取失败：${e.message}` });
      warnings.push({ code: 'mask-extract-failed', photo: p.id, msg: `${p.id} 前景提取失败：${e.message}` });
      continue;
    }

    let maskPng;
    let overlayPng = null;
    try {
      maskPng = await encodeMaskPng(res.mask, res.w, res.h);
      if (writeOverlay) overlayPng = await encodeOverlayPng(res.rgba, res.mask, res.w, res.h);
    } catch (e) {
      failed.push({ id: p.id, error: 'encode-failed', msg: `${p.id} 掩膜编码失败：${e.message}` });
      warnings.push({ code: 'mask-encode-failed', photo: p.id, msg: `${p.id} 掩膜编码失败：${e.message}` });
      continue;
    }

    fs.writeFileSync(maskAbs, maskPng);
    if (overlayPng) fs.writeFileSync(path.join(outDir, overlayFile), overlayPng);

    // 落盘后按**实际字节**重算 sha256（不是内存里的 maskPng），保证声明值与磁盘一致
    const onDisk = fs.readFileSync(maskAbs);
    const maskSha = sha256(onDisk);
    const patch = {
      file: maskFile,
      sha256: maskSha,
      photoSha256: photoSha,
      // 绝不自动置 true：外部掩膜必须人工核对才能解除降权
      reviewed: false,
      source: MASK_GEN_SOURCE,
      method: method || `mask-gen:${res.maskPath}`,
    };

    // 往返自检：用读取侧的严格校验器回读，逐条命中 EXTERNAL_MASK_ERROR_CODES 即判本次生成失败
    let selfCheck;
    try {
      const back = await loadExternalPhotoMask(photoBuf, patch, outDir, { height });
      const sameDims = back.w === res.w && back.h === res.h;
      let diff = 0;
      if (sameDims) {
        for (let k = 0; k < res.w * res.h; k++) if (back.mask[k] !== (res.mask[k] ? 1 : 0)) diff++;
      }
      const ok = sameDims && diff === 0 && back.maskPath === 'external-mask-png';
      selfCheck = {
        ok,
        maskPath: back.maskPath,
        degraded: back.degraded,
        maskConfidence: back.maskConfidence,
        width: back.w,
        height: back.h,
        pixelDiff: diff,
        externalMask: back.externalMask,
      };
      if (!ok) {
        throw new Error(`往返自检不一致（尺寸 ${back.w}x${back.h} vs ${res.w}x${res.h}，差异像素 ${diff}）`);
      }
    } catch (e) {
      // 生成即自检失败 → 清理半成品，绝不留「看起来生成了」的文件
      fs.rmSync(maskAbs, { force: true });
      if (overlayPng) fs.rmSync(path.join(outDir, overlayFile), { force: true });
      const code = e && typeof e.code === 'string' && EXTERNAL_MASK_ERROR_CODES.includes(e.code) ? e.code : 'self-check-failed';
      failed.push({ id: p.id, error: code, msg: `${p.id} 往返自检失败：${e.message}` });
      warnings.push({ code: 'mask-self-check-failed', photo: p.id, msg: `${p.id} 往返自检失败（${code}）：${e.message}` });
      continue;
    }

    photos[i] = { ...photos[i], foregroundMask: patch };
    const comps = measureMaskComponents(res.mask, res.w, res.h);
    const fragmentation = classifyMaskFragmentation(comps);
    generated.push({
      id: p.id,
      file,
      maskFile,
      overlayFile: overlayPng ? overlayFile : null,
      maskAbs,
      maskPath: res.maskPath,
      bytes: onDisk.length,
      width: res.w,
      height: res.h,
      sha256: maskSha,
      photoSha256: photoSha,
      degraded: Boolean(res.degraded),
      patch,
      selfCheck,
      components: comps,
      fragmentation,
    });
  }

  return {
    generated,
    failed,
    warnings,
    updatedPhotosSet: { ...photosSet, photos },
  };
}
