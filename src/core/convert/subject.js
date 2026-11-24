/**
 * @fileoverview 照片主体自动框选与机位清单初始化（proposeSubject / initPhotoSet）。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { rgbaToLab, extractPhotoMask, frameClipped } from '../diff.js';

let sharpPromise = null;
async function loadSharp() {
  if (!sharpPromise) {
    sharpPromise = import('sharp').then((m) => m.default).catch((e) => {
      throw new Error(`照片转换工具链需要 sharp：npm i sharp（${e.message}）`);
    });
  }
  return sharpPromise;
}

export function angDist(a, b) {
  const d = Math.abs(((a - b) % 360 + 360) % 360);
  return d > 180 ? 360 - d : d;
}

function round2(v) {
  return Math.round(v * 100) / 100;
}

export function negateDir(dir) {
  return dir ? dir.replace('+', '\u0000').replace('-', '+').replace('\u0000', '-') : dir;
}

// ------------------------------------------------------------------ 主体框提议与初始化
/**
 * 智能主体框提议器（proposeSubject）：
 * 1. 先检查四边单基准洪泛是否干净且未退化（若 single-bg-flood 干净成立且未裁切，如干净白底/浅色桌面顶视图，则不强加截断式 subject）；
 * 2. 否则用四边外带 Lab 聚类 + Otsu 阈值 + 中心连通分量提取紧致候选框 [x, y, w, h]；
 * 3. 并用 extractPhotoMask(buf, { subject }) 验证是否消除了 degraded。
 */
export async function proposeSubject(photoBuf, opts = {}) {
  const buf = Buffer.isBuffer(photoBuf) ? photoBuf : fs.readFileSync(photoBuf);

  // 1. 初次提取掩膜，检查单基准洪泛是否干净成立
  const initialMask = await extractPhotoMask(buf);
  const isClipped = frameClipped(initialMask) !== null;

  // 若单基准 single-bg-flood 成立且未退化、未被边缘明显裁切，则前景完整无杂质干扰，不强加 subject
  if (!initialMask.degraded && initialMask.maskPath === 'single-bg-flood' && !isClipped) {
    return null;
  }

  // 2. 否则用外带 Lab 聚类 + Otsu + 中心连通分量提取候选框
  const sharp = await loadSharp();
  const meta = await sharp(buf).metadata();
  const workH = opts.height || 384;
  const workW = Math.max(1, Math.round((meta.width / meta.height) * workH));
  const { data: rawRgba } = await sharp(buf)
    .resize(workW, workH, { fit: 'fill' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const n = workW * workH;
  const lab = rgbaToLab(rawRgba, n);

  // 外带像素提取：取边缘 5% 环带（至少 8px）
  const band = Math.max(8, Math.round(Math.min(workW, workH) * 0.05));
  const buckets = new Map();
  for (let y = 0; y < workH; y++) {
    for (let x = 0; x < workW; x++) {
      if (!(x < band || x >= workW - band || y < band || y >= workH - band)) continue;
      const i = y * workW + x;
      const key =
        ((lab[i * 3] / 10) | 0) * 10000 +
        (((lab[i * 3 + 1] + 128) / 10) | 0) * 100 +
        (((lab[i * 3 + 2] + 128) / 10) | 0);
      const b = buckets.get(key) || { n: 0, L: 0, a: 0, b: 0 };
      b.n++;
      b.L += lab[i * 3];
      b.a += lab[i * 3 + 1];
      b.b += lab[i * 3 + 2];
      buckets.set(key, b);
    }
  }

  const refs = [...buckets.values()]
    .sort((a, b) => b.n - a.n)
    .slice(0, 10)
    .filter((b) => b.n >= 8)
    .map((b) => [b.L / b.n, b.a / b.n, b.b / b.n]);

  if (!refs.length) {
    // 无法提取背景基准，退回
    return null;
  }

  // 计算每个像素到最近背景基准的 Lab 距离
  const dist = new Float32Array(n);
  let maxD = 1;
  for (let i = 0; i < n; i++) {
    let best = Infinity;
    for (const r of refs) {
      const dl = lab[i * 3] - r[0];
      const da = lab[i * 3 + 1] - r[1];
      const db = lab[i * 3 + 2] - r[2];
      const d = dl * dl + da * da + db * db;
      if (d < best) best = d;
    }
    dist[i] = Math.sqrt(best);
    if (dist[i] > maxD) maxD = dist[i];
  }

  // 256 直方图 + Otsu 阈值计算
  const hist = new Int32Array(256);
  for (let i = 0; i < n; i++) {
    hist[Math.min(255, Math.round((dist[i] / maxD) * 255))]++;
  }

  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, bestOtsu = -1, thrIdx = 0;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = n - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const between = wB * wF * Math.pow(sumB / wB - (sum - sumB) / wF, 2);
    if (between > bestOtsu) {
      bestOtsu = between;
      thrIdx = t;
    }
  }
  const thr = (thrIdx / 255) * maxD;

  const fg = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (dist[i] > thr) fg[i] = 1;
  }

  // 从中心向外螺旋搜索中心连通分量种子
  const cx = workW >> 1, cy = workH >> 1;
  let seed = -1;
  outer: for (let rad = 0; rad < Math.min(workW, workH) / 2; rad += 2) {
    for (let dy = -rad; dy <= rad; dy += 2) {
      for (let dx = -rad; dx <= rad; dx += 2) {
        const x = cx + dx, y = cy + dy;
        if (x < 0 || y < 0 || x >= workW || y >= workH) continue;
        if (fg[y * workW + x]) {
          seed = y * workW + x;
          break outer;
        }
      }
    }
  }

  if (seed < 0) return null;

  // BFS 漫水获取连通块包围盒
  const keep = new Uint8Array(n);
  const q = new Int32Array(n);
  let qh = 0, qt = 0;
  keep[seed] = 1;
  q[qt++] = seed;

  let minX = workW, minY = workH, maxX = -1, maxY = -1;
  let count = 0;
  while (qh < qt) {
    const curr = q[qh++];
    const x = curr % workW, y = (curr / workW) | 0;
    count++;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;

    if (x > 0 && fg[curr - 1] && !keep[curr - 1]) {
      keep[curr - 1] = 1;
      q[qt++] = curr - 1;
    }
    if (x < workW - 1 && fg[curr + 1] && !keep[curr + 1]) {
      keep[curr + 1] = 1;
      q[qt++] = curr + 1;
    }
    if (curr >= workW && fg[curr - workW] && !keep[curr - workW]) {
      keep[curr - workW] = 1;
      q[qt++] = curr - workW;
    }
    if (curr + workW < n && fg[curr + workW] && !keep[curr + workW]) {
      keep[curr + workW] = 1;
      q[qt++] = curr + workW;
    }
  }

  // 若前景过小（小于整幅图 1%），视为无效
  if (count < n * 0.01 || maxX < minX || maxY < minY) {
    return null;
  }

  // 紧致外扩 3%
  const pad = 0.03;
  const rx = Math.max(0, minX / workW - pad);
  const ry = Math.max(0, minY / workH - pad);
  const rw = Math.min(1 - rx, (maxX - minX + 1) / workW + pad * 2);
  const rh = Math.min(1 - ry, (maxY - minY + 1) / workH + pad * 2);

  const candidateSubject = [round2(rx), round2(ry), round2(rw), round2(rh)];

  // 3. 验证候选主体框是否消除了 degraded
  const verified = await extractPhotoMask(buf, { subject: candidateSubject });
  if (!verified.degraded || verified.maskPath.startsWith('subject-flood')) {
    return candidateSubject;
  }

  return null;
}

/**
 * 扫描目录初始化 photos.json
 */
export async function initPhotoSet(photoDir, opts = {}) {
  const sharp = await loadSharp();
  const dir = path.resolve(photoDir);
  if (!fs.existsSync(dir)) {
    throw new Error(`照片目录不存在：${photoDir}`);
  }

  // 收集图片文件
  const validExts = new Set(['.jpg', '.jpeg', '.png', '.webp']);
  let fileList = [];
  if (Array.isArray(opts.files) && opts.files.length) {
    fileList = opts.files;
  } else {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (validExts.has(ext)) fileList.push(ent.name);
      } else if (ent.isDirectory()) {
        // 递归一层子目录
        const subEntries = fs.readdirSync(path.join(dir, ent.name), { withFileTypes: true });
        for (const sub of subEntries) {
          if (sub.isFile()) {
            const ext = path.extname(sub.name).toLowerCase();
            if (validExts.has(ext)) fileList.push(path.join(ent.name, sub.name));
          }
        }
      }
    }
  }

  fileList.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

  // 读取参考清单（若有）
  let refSet = null;
  if (opts.reference) {
    if (typeof opts.reference === 'string') {
      if (fs.existsSync(opts.reference)) {
        refSet = JSON.parse(fs.readFileSync(opts.reference, 'utf8'));
      }
    } else if (typeof opts.reference === 'object') {
      refSet = opts.reference;
    }
  }

  const photos = [];
  for (const relFile of fileList) {
    const normalizedRel = relFile.replace(/\\/g, '/');
    const fullPath = path.isAbsolute(relFile) ? relFile : path.join(dir, relFile);
    if (!fs.existsSync(fullPath)) continue;

    const fileBuf = fs.readFileSync(fullPath);
    const sha256 = crypto.createHash('sha256').update(fileBuf).digest('hex');
    const meta = await sharp(fileBuf).metadata();

    const baseName = path.basename(normalizedRel, path.extname(normalizedRel));
    const lowerName = baseName.toLowerCase();

    // 尝试从已有参考清单继承机位
    let matchedRef = null;
    if (refSet && Array.isArray(refSet.photos)) {
      matchedRef = refSet.photos.find(
        (p) =>
          p.file === normalizedRel ||
          p.id === baseName ||
          path.basename(p.file || '') === path.basename(normalizedRel)
      );
    }

    let id = matchedRef?.id || baseName.replace(/[^a-zA-Z0-9_-]/g, '_');
    let azimuth = matchedRef?.azimuth;
    let elevation = matchedRef?.elevation;
    let kind = matchedRef?.kind;

    // 若未继承，根据文件名关键词自动推断
    if (azimuth === undefined) {
      const azMatch = lowerName.match(/(?:^|[_\-])(?:az|a)(\d{1,3})(?:[_\-]|$)/);
      if (azMatch && Number(azMatch[1]) <= 360) {
        azimuth = Number(azMatch[1]);
      } else if (lowerName.includes('front') || lowerName.includes('正')) {
        azimuth = 0;
      } else if (lowerName.includes('right') || lowerName.includes('右')) {
        azimuth = 90;
      } else if (lowerName.includes('back') || lowerName.includes('背')) {
        azimuth = 180;
      } else if (lowerName.includes('left') || lowerName.includes('左')) {
        azimuth = 270;
      } else if (lowerName.includes('top') || lowerName.includes('顶')) {
        azimuth = 0;
      } else if (lowerName.includes('bottom') || lowerName.includes('底')) {
        azimuth = 0;
      } else {
        // 查找独立或被下划线隔开的角度：0/45/90/135/180/225/270/315
        const angleMatch = lowerName.match(/(?:^|[_\-])(0|45|90|135|180|225|270|315)(?:[_\-]|$)/);
        if (angleMatch) azimuth = Number(angleMatch[1]);
      }
    }

    if (elevation === undefined) {
      const elMatch = lowerName.match(/(?:^|[_\-])(?:el|e)(-?\d{1,2})(?:[_\-]|$)/);
      if (elMatch) {
        elevation = Number(elMatch[1]);
      } else if (lowerName.includes('top') || lowerName.includes('顶')) {
        elevation = 90;
      } else if (lowerName.includes('bottom') || lowerName.includes('底')) {
        elevation = -90;
      } else {
        elevation = 0;
      }
    }

    if (kind === undefined) {
      if (lowerName.includes('bottom') || lowerName.includes('底') || (elevation !== undefined && elevation <= -70)) {
        kind = 'bottom';
      } else if (lowerName.includes('manual') || lowerName.includes('说明书')) {
        kind = 'manual';
      } else if (lowerName.includes('interior') || lowerName.includes('内饰')) {
        kind = 'interior';
      } else if (lowerName.includes('module') || lowerName.includes('模块')) {
        kind = 'module';
      } else if (lowerName.includes('detail') || lowerName.includes('细节')) {
        kind = 'detail';
      } else if (lowerName.includes('layer') || lowerName.includes('分层')) {
        kind = 'layer';
      } else if (lowerName.includes('mech') || lowerName.includes('机关')) {
        kind = 'mechanism';
      } else {
        kind = 'exterior';
      }
    }

    azimuth = azimuth !== undefined ? azimuth : 0;
    elevation = elevation !== undefined ? elevation : 0;

    // 主体框提议
    let subject = matchedRef?.subject;
    if (subject === undefined && !opts.noSubject) {
      subject = await proposeSubject(fileBuf, opts);
    }

    const photoObj = {
      id,
      file: normalizedRel,
      kind,
      azimuth,
      elevation,
      width: meta.width,
      height: meta.height,
      sha256,
      ...(matchedRef?.state ? { state: matchedRef.state } : {}),
      ...(matchedRef?.mechanism ? { mechanism: matchedRef.mechanism } : {}),
      ...(matchedRef?.layer ? { layer: matchedRef.layer } : {}),
      ...(matchedRef?.note ? { note: matchedRef.note } : {}),
      ...(subject ? { subject } : {}),
    };

    photos.push(photoObj);
  }

  return {
    format: 'brickbuild-photos',
    version: '0.2',
    model: opts.model || 'model.brick.json',
    capture: {
      device: opts.device || 'Unknown',
      background: opts.background || 'Unknown',
      reference: opts.referenceNote || '8mm grid / lego baseplate',
      ...(opts.lighting ? { lighting: opts.lighting } : {}),
      ...(opts.frontMarker ? { frontMarker: opts.frontMarker } : {}),
      turntable: opts.turntable ?? true,
    },
    ...(refSet?.mechanisms ? { mechanisms: refSet.mechanisms } : {}),
    ...(refSet?.skipped ? { skipped: refSet.skipped } : {}),
    photos,
  };
}

