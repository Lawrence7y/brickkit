#!/usr/bin/env node
/**
 * verify-delivery.mjs — 通用、只读的交付快照校验器。
 *
 * 输入：源目录 + 至少一个哈希清单（`--manifest` 和/或 `--built`）。清单列固定为：
 *   source<TAB>relpath<TAB>bytes<TAB>sha256
 * 表头第一列字面量永远是 `source`；数据行第一列为行类型：`source` 或 `built`。
 *
 * 约定：
 *   - `source` 行表示构建前源码/输入；`built` 行表示构建后产物。
 *   - 只接受仓库内相对 POSIX 路径；拒绝绝对路径、盘符、反斜线、`..`、空段、NUL、重复项。
 *   - 读文件前逐级 lstat 根下各段，拒绝符号链接/Junction，并用 realpath 复核边界。
 *   - 严格比较字节数与 SHA-256；缺文件/哈希不符/越界/重复均失败。
 *   - 只读：不写源目录、不修改清单、不解码或解释文件内容。
 *
 * 退出码：0=通过；1=校验失败；2=参数/清单格式错误；3=清单或根目录读取错误。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HEADER = ['source', 'relpath', 'bytes', 'sha256'];
const HELP = `用法：
  node tools/verify-delivery.mjs --root <dir> (--manifest <tsv> | --built <tsv>)... [--json]

--manifest 读取 source 行；--built 读取 built 行；二者至少一项，均可重复。
固定表头：source<TAB>relpath<TAB>bytes<TAB>sha256
数据行第一列为行类型：source 或 built。
退出码：0=通过 1=校验失败 2=参数/清单格式错误 3=清单/根目录读取错误
`;

export const EXIT = Object.freeze({ OK: 0, FAIL: 1, USAGE: 2, IO: 3 });

class CliError extends Error {
  constructor(message, exitCode) { super(message); this.exitCode = exitCode; }
}

function parseArgs(argv) {
  const out = { root: null, manifests: [], builtManifests: [], json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (a === '--json') { out.json = true; continue; }
    if (a === '--root' || a === '--manifest' || a === '--built') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw new CliError(`${a} 缺少取值`, EXIT.USAGE);
      if (a === '--root') out.root = v;
      else if (a === '--manifest') out.manifests.push(v);
      else out.builtManifests.push(v);
      continue;
    }
    throw new CliError(`未知参数：${a}`, EXIT.USAGE);
  }
  if (!out.help && (!out.root || (!out.manifests.length && !out.builtManifests.length))) {
    throw new CliError('必须提供 --root 与 --manifest/--built 至少一项', EXIT.USAGE);
  }
  return out;
}

/** 只接受 POSIX 风格、仓库内相对路径；Windows 反斜线与盘符都拒绝。 */
export function safeRel(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.includes('\\')) return null;
  if (path.posix.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return null;
  const parts = rel.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return null;
  return rel;
}

/** Windows 大小写不敏感；统一用小写键检测跨清单重复。 */
const dupKey = (rel) => (process.platform === 'win32' ? rel.toLowerCase() : rel);

export function parseManifest(file, phase) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { throw new CliError(`无法读取清单 ${file}: ${e.message}`, EXIT.IO); }
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length <= 1) throw new CliError(`空清单或无数据行：${file}`, EXIT.USAGE);
  const header = lines[0].split('\t');
  if (header.length !== HEADER.length || header.some((h, i) => h !== HEADER[i])) {
    throw new CliError(`清单表头必须是 source<TAB>relpath<TAB>bytes<TAB>sha256：${file}`, EXIT.USAGE);
  }
  const seen = new Set();
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split('\t');
    if (cols.length !== HEADER.length) throw new CliError(`${file}:${i + 1} 列数不是 ${HEADER.length}`, EXIT.USAGE);
    const [kind, relRaw, bytesRaw, shaRaw] = cols;
    const expectedKind = phase === 'built' ? 'built' : 'source';
    if (kind !== expectedKind) throw new CliError(`${file}:${i + 1} 期望 ${expectedKind}，实际 ${kind}`, EXIT.USAGE);
    const rel = safeRel(relRaw);
    if (!rel) throw new CliError(`${file}:${i + 1} 不安全路径：${relRaw}`, EXIT.USAGE);
    if (seen.has(dupKey(rel))) throw new CliError(`${file}:${i + 1} 重复路径：${rel}`, EXIT.USAGE);
    seen.add(dupKey(rel));
    if (!/^\d+$/.test(bytesRaw)) throw new CliError(`${file}:${i + 1} bytes 非法：${bytesRaw}`, EXIT.USAGE);
    if (!/^[0-9a-f]{64}$/.test(shaRaw)) throw new CliError(`${file}:${i + 1} sha256 非法：${shaRaw}`, EXIT.USAGE);
    rows.push({ phase, rel, bytes: Number(bytesRaw), sha256: shaRaw });
  }
  return rows;
}

export function aggregateRows(...groups) {
  const rows = groups.flat();
  const seen = new Set();
  for (const row of rows) {
    const rel = safeRel(row?.rel);
    if (!rel) throw new CliError(`聚合清单含不安全路径：${String(row?.rel)}`, EXIT.USAGE);
    const key = dupKey(rel);
    if (seen.has(key)) throw new CliError(`跨清单重复路径：${rel}`, EXIT.USAGE);
    seen.add(key);
  }
  return rows;
}

function problem(phase, rel, reason, code = 'mismatch') {
  return { phase, rel: rel ?? null, reason: String(reason), code };
}

function sha256File(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

function report(root, rows, problems, checked) {
  return {
    ok: problems.length === 0,
    root,
    counts: {
      expected: rows.length,
      checked: checked.length,
      source: rows.filter((r) => r.phase === 'source').length,
      built: rows.filter((r) => r.phase === 'built').length,
      problems: problems.length,
    },
    problems,
  };
}

/** 逐级检查 root 与相对路径各段；拒绝符号链接/Junction，并用 realpath 防止父目录链接越界。 */
function safeTarget(root, rel) {
  const parts = rel.split('/');
  let cur = path.resolve(root);
  const rootLstat = fs.lstatSync(cur);
  if (rootLstat.isSymbolicLink()) throw problem('root', root, 'root-is-symlink', 'unsafe');
  if (!rootLstat.isDirectory()) throw problem('root', root, 'root-not-directory', 'unsafe');
  const realRoot = fs.realpathSync(cur);
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    let st;
    try { st = fs.lstatSync(cur); }
    catch (e) { throw problem('target', rel, `lstat-failed:${e.code || e.message}`, e.code === 'ENOENT' ? 'missing' : 'io'); }
    if (st.isSymbolicLink()) throw problem('target', rel, `symlink-component:${parts[i]}`, 'unsafe');
    if (i < parts.length - 1 && !st.isDirectory()) throw problem('target', rel, `parent-not-directory:${parts[i]}`, 'unsafe');
    if (i === parts.length - 1 && !st.isFile()) throw problem('target', rel, 'not-regular-file', 'unsafe');
  }
  const realTarget = fs.realpathSync(cur);
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    throw problem('target', rel, 'realpath-escaped-root', 'unsafe');
  }
  return { abs: cur, st: fs.lstatSync(cur) };
}

export function verify(root, rows) {
  const problems = [];
  const checked = [];
  if (!Array.isArray(rows) || rows.length === 0) {
    return report(root, [], [problem('input', null, 'empty-rows', 'usage')], []);
  }
  const seen = new Set();
  for (const row of rows) {
    const rel = safeRel(row?.rel);
    if (!rel) return report(root, rows, [problem('input', row?.rel ?? null, 'unsafe-path', 'usage')], []);
    const key = dupKey(rel);
    if (seen.has(key)) return report(root, rows, [problem('input', rel, 'duplicate-rows', 'usage')], []);
    seen.add(key);
  }
  try {
    const st = fs.lstatSync(path.resolve(root));
    if (st.isSymbolicLink()) throw problem('root', root, 'root-is-symlink', 'unsafe');
    if (!st.isDirectory()) throw problem('root', root, 'root-not-directory', 'unsafe');
  } catch (e) {
    if (e && e.rel !== undefined) return report(root, rows, [e], []);
    return report(root, rows, [problem('root', root, String(e?.message || e), 'io')], []);
  }
  for (const row of rows) {
    try {
      if (row.phase !== 'source' && row.phase !== 'built') throw problem('input', row.rel, `invalid-phase:${row.phase}`, 'usage');
      if (!/^\d+$/.test(String(row.bytes))) throw problem('input', row.rel, 'invalid-bytes', 'usage');
      if (!/^[0-9a-f]{64}$/.test(String(row.sha256))) throw problem('input', row.rel, 'invalid-sha256', 'usage');
      const target = safeTarget(root, row.rel);
      if (target.st.size !== Number(row.bytes)) throw problem(row.phase, row.rel, `bytes ${target.st.size} != ${row.bytes}`, 'mismatch');
      const actualSha = sha256File(target.abs);
      if (actualSha !== row.sha256) throw problem(row.phase, row.rel, `sha256 ${actualSha} != ${row.sha256}`, 'mismatch');
      checked.push({ phase: row.phase, rel: row.rel, bytes: target.st.size, sha256: actualSha });
    } catch (e) {
      problems.push(e && e.code && e.rel !== undefined ? e : problem(row.phase, row.rel, String(e?.message || e), 'io'));
    }
  }
  return report(root, rows, problems, checked);
}

export function main(argv = process.argv.slice(2)) {
  let args;
  try { args = parseArgs(argv); }
  catch (e) { console.error(`${e.message}\n\n${HELP}`); return e.exitCode ?? EXIT.USAGE; }
  if (args.help) { console.log(HELP); return EXIT.OK; }
  let rows;
  try {
    rows = aggregateRows(
      args.manifests.flatMap((f) => parseManifest(f, 'source')),
      args.builtManifests.flatMap((f) => parseManifest(f, 'built')),
    );
  } catch (e) { console.error(`[verify-delivery] ${e.message}`); return e.exitCode ?? EXIT.USAGE; }
  const result = verify(args.root, rows);
  const output = { schema: 'brickkit-delivery-verification/1', ...result };
  if (args.json) console.log(JSON.stringify(output, null, 2));
  else {
    console.log(`[verify-delivery] ${result.ok ? 'PASS' : 'FAIL'} root=${result.root} expected=${result.counts.expected} checked=${result.counts.checked} source=${result.counts.source} built=${result.counts.built} problems=${result.counts.problems}`);
    for (const p of result.problems) console.log(`  ${p.code}\t${p.phase}\t${p.rel}\t${p.reason}`);
  }
  if (result.problems.some((p) => p.code === 'io')) return EXIT.IO;
  return result.ok ? EXIT.OK : EXIT.FAIL;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
