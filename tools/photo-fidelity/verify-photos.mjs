#!/usr/bin/env node
/**
 * A1：原图字节核验 + 修正清单生成。
 *
 * 逐张重算 SHA-256 与实拍分辨率，和清单声明值对账；把核实后的哈希写进新清单，
 * 并把「原声明值 / 实际值 / 声明长度 / 来源」留档到清单的 `integrity` 字段。
 * 存在的意义：旧清单 back_180 的 sha256 只有 63 位（第 11..16 位字符转置且少 1 位），
 * 直接拿它当「原图指纹」会让后续所有「同一批照片」的前提失效。本脚本只修清单指纹，
 * 不改动原图、不改动机位/主体框/掩膜等任何影响评分的字段。
 *
 * 用法：
 *   node tools/photo-fidelity/verify-photos.mjs \
 *     --photos out/spaceship/spaceship.photos.json \
 *     --dir 'D:\bingdown\黄灰小飞船' \
 *     --out out/photo-fidelity/baseline-local/photos.verified.json --pretty
 *
 * 退出码：0 = 全部照片可读且清单已修正；1 = 有照片缺失（无法核验）。
 * 声明值不符不算失败（正是本脚本要修的东西），但会在 audit[].match 里如实记为 false。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const argv = process.argv.slice(2);
const argOf = (k, d = undefined) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 ? argv[i + 1] : d;
};
const has = (k) => argv.includes('--' + k);

const photosFile = argOf('photos');
const photoDir = argOf('dir');
const outFile = argOf('out');
if (!photosFile || !photoDir || !outFile) {
  console.error('用法：node tools/photo-fidelity/verify-photos.mjs --photos <photos.json> --dir <照片目录> --out <verified.json> [--pretty]');
  process.exit(2);
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isHex64 = (s) => typeof s === 'string' && /^[a-fA-F0-9]{64}$/.test(s);

const rawSetBuf = fs.readFileSync(photosFile);
const photoSet = JSON.parse(rawSetBuf.toString('utf8'));
const photos = Array.isArray(photoSet.photos) ? photoSet.photos : [];

let sharp = null;
try { sharp = (await import('sharp')).default; } catch { sharp = null; }

const audit = [];
const repaired = [];
const missing = [];
const outPhotos = [];

for (const p of photos) {
  const file = p.file && !path.isAbsolute(p.file) ? path.join(photoDir, p.file) : p.file;
  const entry = {
    id: p.id,
    file: p.file,
    resolvedPath: file || null,
    declared: p.sha256 ?? null,
    declaredLength: typeof p.sha256 === 'string' ? p.sha256.length : null,
    declaredFormatValid: isHex64(p.sha256),
    declaredWidth: p.width ?? null,
    declaredHeight: p.height ?? null,
    declaredSource: photosFile.replace(/\\/g, '/'),
    actual: null,
    actualWidth: null,
    actualHeight: null,
    exists: false,
    match: null,
    resolutionMatch: null,
    fix: null,
  };
  if (!file || !fs.existsSync(file)) {
    missing.push({ id: p.id, file: p.file });
    audit.push(entry);
    outPhotos.push(p);
    continue;
  }
  const buf = fs.readFileSync(file);
  const actual = sha256(buf);
  entry.exists = true;
  entry.actual = actual;
  entry.match = isHex64(p.sha256) && p.sha256.toLowerCase() === actual;
  if (sharp) {
    try {
      const meta = await sharp(buf).metadata();
      entry.actualWidth = meta.width ?? null;
      entry.actualHeight = meta.height ?? null;
    } catch { /* 分辨率不可读时留 null */ }
  }
  if (entry.actualWidth != null && entry.declaredWidth != null) {
    entry.resolutionMatch = entry.actualWidth === entry.declaredWidth && entry.actualHeight === entry.declaredHeight;
  }
  if (!entry.match) {
    const why = !isHex64(p.sha256)
      ? `声明值不是合法的 64 位十六进制（长度 ${entry.declaredLength}），已按实测值修正`
      : '声明值与实测字节指纹不符，已按实测值修正';
    entry.fix = why;
    repaired.push({ id: p.id, declared: p.sha256 ?? null, actual, reason: why });
  }
  audit.push(entry);
  outPhotos.push({ ...p, sha256: actual, ...(entry.actualWidth ? { width: entry.actualWidth } : {}), ...(entry.actualHeight ? { height: entry.actualHeight } : {}) });
}

const verified = {
  ...photoSet,
  photos: outPhotos,
  integrity: {
    auditedAt: new Date().toISOString(),
    auditedBy: 'tools/photo-fidelity/verify-photos.mjs',
    sourceManifest: photosFile.replace(/\\/g, '/'),
    sourceManifestSha256: sha256(rawSetBuf),
    photoDir: path.resolve(photoDir).replace(/\\/g, '/'),
    note: 'sha256 一律取本机原图实测值；integrity.audit[] 保留原声明值、声明长度与修正原因，便于回溯旧清单的 63 位哈希问题。',
    audit: audit.map((a) => ({
      id: a.id,
      file: a.file,
      declared: a.declared,
      declaredLength: a.declaredLength,
      declaredFormatValid: a.declaredFormatValid,
      actual: a.actual,
      match: a.match,
      resolutionMatch: a.resolutionMatch,
      actualWidth: a.actualWidth,
      actualHeight: a.actualHeight,
      fix: a.fix,
    })),
  },
};

fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(verified, null, has('pretty') ? 2 : 0) + '\n');

const summary = { total: photos.length, matched: audit.filter((a) => a.match).length, repaired: repaired.length, missing: missing.length };
const result = {
  ok: missing.length === 0,
  out: outFile.replace(/\\/g, '/'),
  summary,
  repaired,
  missing,
};
if (has('pretty')) console.log(JSON.stringify(result, null, 2));
else console.log(JSON.stringify(result));
process.exit(missing.length === 0 ? 0 : 1);
