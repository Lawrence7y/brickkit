// Copy the current candidate tree, including uncommitted source, into an isolated build root.
// Do not borrow dependencies, dist or ignored local LDraw installations from this checkout.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const root = process.cwd();
const arg = process.argv[2];
if (!arg) throw new Error('用法：node tools/make-source-snapshot.mjs <工作区内的新目录>');
const dest = path.resolve(root, arg);
if (!dest.startsWith(root + path.sep) || fs.existsSync(dest)) throw new Error('目标必须是工作区内尚不存在的新目录');
const list = (args) => execFileSync('git', [...args, '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const tracked = list(['ls-files']);
const extra = list(['ls-files', '--others', '--exclude-standard']).filter((f) => /^(src|cli|tools|test|schema|catalog|examples|docs)\//.test(f)
  || /^(\.gitattributes|\.gitignore|package(?:-lock)?\.json|build\.mjs|README\.md|AGENTS\.md|SKILL\.md)$/.test(f));
const files = [...new Set([...tracked, ...extra])].filter((f) => !/^(node_modules|dist|out|audit|\.git|\.agents|\.tmp|\.tmpwork)\//.test(f) && !f.startsWith('catalog/ldraw-full/'));
const manifest = { kind: 'current-worktree-source-snapshot', node: process.version,
  excluded: ['node_modules', 'dist', 'out', 'audit', 'catalog/ldraw-full', 'local config and credentials'], files: [] };
fs.mkdirSync(dest, { recursive: true });
for (const rel of files.sort()) {
  const source = path.resolve(root, rel), target = path.resolve(dest, rel);
  if (!source.startsWith(root + path.sep) || !target.startsWith(dest + path.sep)) throw new Error(`非法路径：${rel}`);
  if (!fs.existsSync(source)) continue; // Respect candidate deletions.
  const stat = fs.lstatSync(source);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`快照拒绝链接或非普通文件：${rel}`);
  const data = fs.readFileSync(source);
  fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, data);
  manifest.files.push({ path: rel, bytes: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') });
}
fs.writeFileSync(path.join(dest, 'SOURCE-SNAPSHOT.json'), JSON.stringify(manifest, null, 2));
console.log(JSON.stringify({ directory: arg, files: manifest.files.length, bytes: manifest.files.reduce((n,f) => n+f.bytes,0) }));
