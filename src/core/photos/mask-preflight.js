// 实拍掩膜碎片化预检（M1-preflight）：只看「掩膜拆成了几块、最大块占多少」，不改任何评分口径。
//
// 为什么要单独一层：`extractPhotoMask` 的 `maskConfidence` 实际是 `major`（≥5% 大块合计占比），
// 5 块各占 19% 的碎片合计 95% 也会被算成「高置信」；而下游真正需要的是「最大连通块占前景比例」。
// 本模块把该口径独立成 `maskMainRatio`（= main），并给出 ok / weak / fragmented 三档判据与
// 可执行中文建议，供 `check-photos --mask-preflight` 与 CLI 汇报直接消费。
//
// 连通块口径与 `src/core/diff/mask-extract.js` 的 `foregroundComponents` 逐条对齐：
//   4 邻域、忽略 < max(8, round(n*0.0005)) 像素的噪点、main = 最大块/前景、major = ≥5% 大块合计/前景。
// 刻意不在这里重设门槛（那会让同一张图在两处得到不同 verdict）。

import fs from 'node:fs';
import path from 'node:path';
import { extractPhotoMask, MASK_HEIGHT } from '../diff/mask-extract.js';

/** 参与预检的照片类型：正交外壳、仰视、细节图（interior/module 是局部拆解图，掩膜语义不同） */
export const PREFLIGHT_KINDS = Object.freeze(['exterior', 'bottom', 'detail']);

/** 判据默认值：main < 0.55 判碎片；count ≥ 4 且 main < 0.80 追加碎片触发；0.55 ≤ main < 0.80 且 count < 4 判 weak */
export const FRAGMENTATION_DEFAULTS = Object.freeze({ minMain: 0.55, maxFrags: 4, weakMain: 0.80 });

const isMask = (mask) => mask && typeof mask.length === 'number';

/**
 * 统计二值掩膜的连通块口径（与 mask-extract 的 foregroundComponents 同口径）。
 * @param {Uint8Array|Uint8ClampedArray} mask 1 = 前景
 * @returns {{total: number, count: number, main: number, major: number, largest: number, sizes: number[]}}
 */
export function measureMaskComponents(mask, w, h) {
  if (!isMask(mask)) throw new Error('measureMaskComponents：mask 必须是 Uint8Array（1 = 前景）');
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new Error(`measureMaskComponents：w/h 必须是正整数，收到 ${JSON.stringify([w, h])}`);
  }
  const n = w * h;
  if (mask.length < n) throw new Error(`measureMaskComponents：mask 长度 ${mask.length} 小于 w*h=${n}`);
  const minSize = Math.max(8, Math.round(n * 0.0005));
  const seen = new Uint8Array(n);
  const queue = new Int32Array(n);
  let total = 0;
  for (let i = 0; i < n; i++) if (mask[i]) total++;
  if (!total) return { total: 0, count: 0, main: 0, major: 0, largest: 0, sizes: [] };
  const sizes = [];
  for (let s = 0; s < n; s++) {
    if (!mask[s] || seen[s]) continue;
    let qh = 0, qt = 0, size = 0;
    queue[qt++] = s; seen[s] = 1;
    while (qh < qt) {
      const c = queue[qh++]; size++;
      const x = c % w;
      if (x > 0 && mask[c - 1] && !seen[c - 1]) { seen[c - 1] = 1; queue[qt++] = c - 1; }
      if (x < w - 1 && mask[c + 1] && !seen[c + 1]) { seen[c + 1] = 1; queue[qt++] = c + 1; }
      if (c >= w && mask[c - w] && !seen[c - w]) { seen[c - w] = 1; queue[qt++] = c - w; }
      if (c + w < n && mask[c + w] && !seen[c + w]) { seen[c + w] = 1; queue[qt++] = c + w; }
    }
    if (size >= minSize) sizes.push(size);
  }
  const largest = sizes.length ? Math.max(...sizes) : 0;
  const big = sizes.filter((s) => s >= total * 0.05).reduce((a, b) => a + b, 0);
  return {
    total,
    count: sizes.length,          // 连通块计数（与 mask-extract 一致：只数 ≥ minSize 的块）
    main: +(largest / total).toFixed(4),
    major: +(big / total).toFixed(4),
    largest,
    sizes: sizes.sort((a, b) => b - a),
  };
}

/**
 * 碎片化分类：与设计文档 M1 的两条独立触发规则逐字一致。
 *   T1 main < minMain                → fragmented, triggers: ['main-below-floor']
 *   T2 count ≥ maxFrags && main < weakMain → fragmented, triggers 追加 'too-many-fragments'
 *   minMain ≤ main < weakMain && count < maxFrags → weak（不告警，只留字段）
 *   其余 → ok
 * @returns {{verdict: 'ok'|'weak'|'fragmented', triggers: string[], main: number, major: number, count: number}}
 */
export function classifyMaskFragmentation(components, opts = {}) {
  if (!components || typeof components !== 'object') {
    throw new Error('classifyMaskFragmentation：components 必须是 { main, major, count } 对象');
  }
  const minMain = opts.minMain ?? FRAGMENTATION_DEFAULTS.minMain;
  const maxFrags = opts.maxFrags ?? FRAGMENTATION_DEFAULTS.maxFrags;
  const weakMain = opts.weakMain ?? FRAGMENTATION_DEFAULTS.weakMain;
  for (const [k, v] of Object.entries({ minMain, maxFrags, weakMain })) {
    if (!Number.isFinite(v) || v < 0) {
      throw new Error(`classifyMaskFragmentation：${k} 必须是非负有限数，收到 ${JSON.stringify(v)}`);
    }
  }
  const main = Number.isFinite(components.main) ? components.main : 0;
  const major = Number.isFinite(components.major) ? components.major : 0;
  const count = Number.isFinite(components.count) ? components.count : 0;
  const triggers = [];
  if (main < minMain) triggers.push('main-below-floor');
  if (count >= maxFrags && main < weakMain) triggers.push('too-many-fragments');
  const fragmented = triggers.length > 0;
  const verdict = fragmented ? 'fragmented' : (main < weakMain && count < maxFrags ? 'weak' : 'ok');
  return { verdict, triggers, main: +main.toFixed(4), major: +major.toFixed(4), count };
}

/** 给出一条可执行的中文建议（不做过度承诺：碎片化是「该重拍或该外部标注」的信号） */
export function maskAdvice(entry) {
  const pct = (v) => `${(v * 100).toFixed(1)}%`;
  if (entry.warning === 'mask-missing-file') {
    return `照片文件缺失：请确认 photos[].file 与 --dir 指向同一目录（当前 dir=${entry.dir ?? '(未提供)'}），`
      + '或把该条照片从清单里移除；缺文件的照片不会参与对账。';
  }
  if (entry.warning === 'mask-ellipse-fallback') {
    return `${entry.id} 的掩膜退化成中心椭圆保底（背景建模失败），分数不可信。建议：`
      + '① 给该照片写 subject: [x,y,w,h]（归一化、左上角原点）走主体框通道；'
      + '② 或运行 `brickkit mask-gen` 产出外部掩膜并绑定 sha256（需人工核对 reviewed）；'
      + '③ 或重拍时换深色哑光底垫、让模型完整入画。';
  }
  if (entry.fragmentation?.verdict === 'fragmented') {
    const t = entry.fragmentation.triggers.join('+');
    return `${entry.id} 掩膜碎成 ${entry.fragmentation.count} 块（最大块仅 ${pct(entry.fragmentation.main)}，触发 ${t}），`
      + '通常是白底上的浅色件（白翼/米色机鼻）被当成背景吞掉。建议：'
      + '① 用 `brickkit mask-gen` 产出外部掩膜并绑定 sha256；'
      + '② 或重拍时在模型下方垫深色卡纸；'
      + '③ 若模型确有分离部件（螺旋桨、天线），请给该照片写 subject 框说明范围。';
  }
  if (entry.fragmentation?.verdict === 'weak') {
    return `${entry.id} 掩膜偏碎（最大块 ${pct(entry.fragmentation.main)}，${entry.fragmentation.count} 块）但仍可用：`
      + '结果会按 degraded 降权参与对账，建议顺手补一张更干净的机位。';
  }
  return null;
}

const photoKind = (p) => (typeof p.kind === 'string' && p.kind ? p.kind : 'exterior');

/**
 * 遍历照片清单做掩膜预检（异步，会解码图片；纯读取，不改入参）。
 *
 * @param {object} photosSet 照片清单（{ photos: [...] }）
 * @param {{dir?: string|null, height?: number, photoIds?: string[]|null, minMain?: number,
 *          kinds?: string[], readFile?: Function}} opts
 * @returns {Promise<{ok: boolean, summary: object, photos: object[], warnings: object[]}>}
 */
export async function preflightPhotoMasks(photosSet, opts = {}) {
  const {
    dir = null, height = MASK_HEIGHT, photoIds = null, minMain = FRAGMENTATION_DEFAULTS.minMain,
    kinds = PREFLIGHT_KINDS, readFile = fs.readFileSync,
  } = opts;
  if (!photosSet || !Array.isArray(photosSet.photos)) {
    throw new Error('preflightPhotoMasks：photosSet 必须有 photos 数组（见 docs/数据格式.md 的照片清单）');
  }
  const wanted = photoIds ? new Set(photoIds) : null;
  const kindSet = new Set(kinds);
  const photos = [];
  const warnings = [];
  for (const p of photosSet.photos) {
    if (!p || typeof p.id !== 'string') continue;
    if (wanted && !wanted.has(p.id)) continue;
    if (!kindSet.has(photoKind(p))) continue;
    const file = typeof p.file === 'string' ? p.file : null;
    const entry = {
      id: p.id,
      file,
      kind: photoKind(p),
      dir,
      action: 'ok',
      maskPath: null,
      degraded: null,
      width: null,
      height: null,
      maskMainRatio: null,
      components: null,
      fragmentation: null,
      advice: null,
    };
    if (!file) {
      entry.action = 'missing-file';
      entry.advice = maskAdvice({ ...entry, warning: 'mask-missing-file' });
      photos.push(entry);
      warnings.push({ code: 'mask-missing-file', photo: p.id, msg: `${p.id} 缺少 photos[].file，无法读取照片` });
      continue;
    }
    const abs = path.isAbsolute(file) ? file : (dir ? path.join(dir, file) : file);
    let buf;
    try {
      buf = readFile(abs);
    } catch (e) {
      entry.action = 'missing-file';
      entry.advice = maskAdvice({ ...entry, warning: 'mask-missing-file' });
      photos.push(entry);
      warnings.push({ code: 'mask-missing-file', photo: p.id, msg: `${p.id} 的照片文件读不到：${path.basename(abs)}` });
      continue;
    }
    let res;
    try {
      res = await extractPhotoMask(buf, {
        height,
        subject: p.subject ?? null,
        foregroundMask: p.foregroundMask ?? null,
        dir: dir ?? undefined,
      });
    } catch (e) {
      // 解码失败等价于「这张图拿不到掩膜」：按缺文件处理，绝不静默跳过
      entry.action = 'missing-file';
      entry.degraded = true;
      entry.advice = maskAdvice({ ...entry, warning: 'mask-missing-file' });
      photos.push(entry);
      warnings.push({ code: 'mask-missing-file', photo: p.id, msg: `${p.id} 无法解码为掩膜：${e.message}` });
      continue;
    }
    const comps = measureMaskComponents(res.mask, res.w, res.h);
    const fragmentation = classifyMaskFragmentation(comps, { minMain });
    entry.maskPath = res.maskPath;
    entry.degraded = Boolean(res.degraded);
    entry.width = res.w;
    entry.height = res.h;
    entry.maskMainRatio = comps.main;
    entry.components = comps;
    entry.fragmentation = fragmentation;
    if (res.maskPath === 'ellipse-fallback') {
      entry.action = 'ellipse-fallback';
      entry.advice = maskAdvice({ ...entry, warning: 'mask-ellipse-fallback' });
      warnings.push({
        code: 'mask-ellipse-fallback',
        photo: p.id,
        msg: `${p.id} 掩膜退化为椭圆保底（maskPath=ellipse-fallback，背景占比 ${(res.bgRatio ?? 0).toFixed(3)}）`,
      });
    } else if (fragmentation.verdict === 'fragmented') {
      entry.action = 'fragmented';
      entry.advice = maskAdvice(entry);
      warnings.push({
        code: 'mask-fragmented',
        photo: p.id,
        msg: `${p.id} 掩膜碎片化：最大连通块 ${(comps.main * 100).toFixed(1)}%，共 ${comps.count} 块（触发 ${fragmentation.triggers.join('+')}）`,
        maskMainRatio: comps.main,
        components: { count: comps.count, main: comps.main, major: comps.major },
      });
    } else if (fragmentation.verdict === 'weak') {
      entry.advice = maskAdvice(entry);
    }
    photos.push(entry);
  }
  const summary = {
    checked: photos.length,
    ok: photos.filter((x) => x.action === 'ok').length,
    weak: photos.filter((x) => x.fragmentation?.verdict === 'weak').length,
    fragmented: photos.filter((x) => x.action === 'fragmented').length,
    fallback: photos.filter((x) => x.action === 'ellipse-fallback').length,
    missing: photos.filter((x) => x.action === 'missing-file').length,
    totalPhotos: Array.isArray(photosSet.photos) ? photosSet.photos.length : 0,
    minMain,
    height,
  };
  return { ok: warnings.length === 0, summary, photos, warnings };
}
