// 跨平台一致的「内容指纹」：git blob SHA-1 作用于 **显式 LF 规范化后的文本**。
//
// 与 `git hash-object <path>`（裸命令）**同口径**（本会话实测 5/5 相等：src/core/diff.js、
// src/core/core.js、README.md、package.json、catalog/parts.json）。不要改用
// `git -c core.autocrlf=false hash-object`：那会绕开工作树的 eol 过滤器，同一份 CRLF 工作树在
// Linux 上会算出另一个 blob（实测 core.js：裸命令 339f309d…，`-c core.autocrlf=false` f858e58e…）。
// 更不要用裸 sha256 —— 行尾一变全部失配。
//
// 本模块的口径（manifest.hashAlgorithm = "sha1-git-blob-lf-v1"）：
//   · 文本扩展名（.js/.mjs/.json/.md/.html/...）→ 先把 CRLF 规范化为 LF，再算 git blob；
//   · 其它（.jpg/.dat/二进制）→ 按原始字节算 git blob（.gitattributes 对 .dat 是 `-text`）。
// 该口径与「同一内容、git 视角的 blob」逐位一致：同一文件 CRLF/LF 两份文本算出的
// blob 相同（实测 diff.js 两种行尾都得 c154ecb9…），jpg 原始字节算出的 blob
// 与索引里的 blob 相同（实测 5b69a540…，见 docs/photo-benchmark-implementation.md §3）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const HASH_ALGORITHM = 'sha1-git-blob-lf-v1';

/** 视为文本、需要 CRLF→LF 规范化的扩展名。故意**不含** `.dat`（LDraw 官方几何按原始字节）。 */
const TEXT_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.json', '.jsonc', '.md', '.css', '.html', '.htm',
  '.txt', '.ndjson', '.svg', '.yml', '.yaml', '.csv',
]);

export function isTextFile(relPath) {
  const ext = path.posix.extname(String(relPath).replace(/\\/g, '/')).toLowerCase();
  return TEXT_EXTENSIONS.has(ext);
}

/** CRLF→LF；没有 CR 时原样返回（不复制大文件）。 */
export function normalizeForHash(buf, relPath) {
  if (!isTextFile(relPath)) return buf;
  if (buf.indexOf(0x0d) < 0) return buf;
  const out = Buffer.allocUnsafe(buf.length);
  let n = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0x0d && buf[i + 1] === 0x0a) continue;   // 丢掉 CR，保留 LF
    out[n++] = b;
  }
  return out.subarray(0, n);
}

/** git blob 哈希：sha1("blob <byteLen>\0" + bytes)。空文件 = e69de29b…（与 git 一致）。 */
export function gitBlobHash(buf) {
  const h = crypto.createHash('sha1');
  h.update(`blob ${buf.length}\0`, 'utf8');
  h.update(buf);
  return h.digest('hex');
}

/** 内存缓冲区的指纹（relPath 决定是否按文本规范化）。 */
export function hashBuffer(buf, relPath = '') {
  const normalized = normalizeForHash(buf, relPath);
  return {
    blob: gitBlobHash(normalized),
    bytes: buf.length,
    hashBytes: normalized.length,
    text: isTextFile(relPath),
  };
}

/** 磁盘文件指纹；repoRoot 为仓库根，relPath 用 POSIX 分隔符写进返回值。 */
export function hashFile(repoRoot, relPath) {
  const abs = path.resolve(repoRoot, relPath);
  const raw = fs.readFileSync(abs);
  return { path: String(relPath).replace(/\\/g, '/'), ...hashBuffer(raw, relPath) };
}
