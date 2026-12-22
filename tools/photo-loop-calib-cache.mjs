/**
 * 交付级校准缓存：指纹计算、读取与写入。
 *
 * 从 tools/photo-loop-delivery-verify.mjs 抽出，供 CLI 与测试共用；本模块只定义函数，
 * import 时不解析参数、不建目录、不执行校准。默认 repoRoot/缓存目录与原 CLI 完全一致。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaultCacheDir = (repoRoot) => path.join(repoRoot, 'out', 'photo-loop-delivery-validation', 'calib-cache');

/** 指纹 = 模型字节 + 照片字节 + 引擎字节 + 目录件字节 + 扫描宽度，分隔符仍是运行时 NUL 字节。 */
export function calibFingerprint({ modelFile, photoFile, width, repoRoot = DEFAULT_REPO_ROOT }) {
  const h = crypto.createHash('sha256');
  for (const f of [modelFile, photoFile, path.join(repoRoot, 'src', 'core', 'diff.js'), path.join(repoRoot, 'src', 'ldraw', 'loader.mjs')]) {
    h.update(fs.readFileSync(f));
    h.update('\0');
  }
  // 目录（件号集）也影响渲染几何：用 parts.json + parts-ldraw.json + manifest.json 的 sha 代表。
  for (const f of ['catalog/parts.json', 'catalog/parts-ldraw.json', 'catalog/ldraw/manifest.json']) {
    h.update(fs.readFileSync(path.join(repoRoot, f)));
    h.update('\0');
  }
  h.update(`width=${width}`);
  return h.digest('hex');
}

/** 读缓存：缺文件、坏 JSON、文件名/内部指纹不符、缺 best 都按未命中处理（与原实现一致）。 */
export function readCalibCache(fingerprint, { repoRoot = DEFAULT_REPO_ROOT, cacheDir = defaultCacheDir(repoRoot) } = {}) {
  const file = path.join(cacheDir, `${fingerprint}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    const body = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (body?.fingerprint !== fingerprint || !body.result?.best) return null;
    return { file, body };
  } catch { return null; }
}

/** 写缓存：文件名=指纹，写入内容与换行格式与原实现逐字节一致。 */
export function writeCalibCache(fingerprint, payload, { repoRoot = DEFAULT_REPO_ROOT, cacheDir = defaultCacheDir(repoRoot) } = {}) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const file = path.join(cacheDir, `${fingerprint}.json`);
  fs.writeFileSync(file, `${JSON.stringify({ fingerprint, ...payload }, null, 2)}\n`, 'utf8');
  return file;
}
