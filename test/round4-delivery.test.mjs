// 通用交付校验器的独立契约测试：纯临时夹具、只读、无网络、无本机路径硬编码。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EXIT, parseManifest, safeRel, verify } from '../tools/verify-delivery.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = path.join(ROOT, 'tools/verify-delivery.mjs');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const header = 'source\trelpath\tbytes\tsha256\n';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-delivery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'root');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  const src = Buffer.from('source fixture\n');
  const built = Buffer.from('built fixture\n');
  fs.writeFileSync(path.join(root, 'src', 'a.txt'), src);
  fs.writeFileSync(path.join(root, 'dist', 'viewer.html'), built);
  const sourceManifest = path.join(dir, 'source.tsv');
  const builtManifest = path.join(dir, 'built.tsv');
  fs.writeFileSync(sourceManifest, `${header}source\tsrc/a.txt\t${src.length}\t${sha(src)}\n`);
  fs.writeFileSync(builtManifest, `${header}built\tdist/viewer.html\t${built.length}\t${sha(built)}\n`);
  return { dir, root, sourceManifest, builtManifest, src, built };
}

function cli(...args) {
  return spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', windowsHide: true });
}

test('safeRel 拒绝绝对路径、盘符、反斜线、穿越与空段', () => {
  for (const bad of ['/etc/hosts', 'C:/x', 'a\\b', '../x', 'a/../b', 'a//b', '', null]) {
    assert.equal(safeRel(bad), null, String(bad));
  }
  assert.equal(safeRel('src/a.txt'), 'src/a.txt');
});

test('源码与构建产物可分别校验，built-only CLI 不伪装成 source', (t) => {
  const f = fixture(t);
  const source = verify(f.root, parseManifest(f.sourceManifest, 'source'));
  const built = verify(f.root, parseManifest(f.builtManifest, 'built'));
  assert.equal(source.ok, true);
  assert.equal(built.ok, true);
  assert.deepEqual(source.counts, { expected: 1, checked: 1, source: 1, built: 0, problems: 0 });
  assert.deepEqual(built.counts, { expected: 1, checked: 1, source: 0, built: 1, problems: 0 });

  const onlyBuilt = cli('--root', f.root, '--built', f.builtManifest, '--json');
  assert.equal(onlyBuilt.status, EXIT.OK, onlyBuilt.stderr);
  const builtReport = JSON.parse(onlyBuilt.stdout);
  assert.deepEqual(builtReport.counts, { expected: 1, checked: 1, source: 0, built: 1, problems: 0 });
  assert.equal(builtReport.ok, true);

  const both = cli('--root', f.root, '--manifest', f.sourceManifest, '--built', f.builtManifest, '--json');
  assert.equal(both.status, EXIT.OK, both.stderr);
  const bothReport = JSON.parse(both.stdout);
  assert.equal(bothReport.counts.source, 1);
  assert.equal(bothReport.counts.built, 1);
});

test('拒绝缺文件、哈希不符、单清单重复项、空清单、错误表头', (t) => {
  const f = fixture(t);
  const badHashFile = path.join(f.dir, 'bad-hash.tsv');
  fs.writeFileSync(badHashFile, `${header}source\tsrc/a.txt\t${f.src.length}\t${'0'.repeat(64)}\n`);
  const missingFile = path.join(f.dir, 'missing.tsv');
  fs.writeFileSync(missingFile, `${header}source\tsrc/missing.txt\t1\t${'0'.repeat(64)}\n`);
  const dupFile = path.join(f.dir, 'dup.tsv');
  fs.writeFileSync(dupFile, `${header}source\tsrc/a.txt\t${f.src.length}\t${sha(f.src)}\nsource\tsrc/a.txt\t${f.src.length}\t${sha(f.src)}\n`);
  const emptyFile = path.join(f.dir, 'empty.tsv');
  fs.writeFileSync(emptyFile, header);
  const badHeader = path.join(f.dir, 'header.tsv');
  fs.writeFileSync(badHeader, 'a\tb\tc\n');

  for (const m of [badHashFile, missingFile]) {
    const r = verify(f.root, parseManifest(m, 'source'));
    assert.equal(r.ok, false, m);
    assert.equal(r.problems.length, 1, m);
  }
  for (const m of [dupFile, emptyFile, badHeader]) {
    const r = cli('--root', f.root, '--manifest', m);
    assert.equal(r.status, EXIT.USAGE, `${m}: ${r.stderr}`);
  }
  assert.equal(cli('--root', f.root, '--manifest', badHashFile).status, EXIT.FAIL);
});

test('跨清单重复路径（含 source/built 伪装）被拒绝', (t) => {
  const f = fixture(t);
  const alias = path.join(f.dir, 'alias-built.tsv');
  fs.writeFileSync(alias, `${header}built\tSRC/A.TXT\t${f.src.length}\t${sha(f.src)}\n`);
  const r = cli('--root', f.root, '--manifest', f.sourceManifest, '--built', alias);
  assert.equal(r.status, EXIT.USAGE, r.stderr);
  assert.match(r.stderr, /重复路径|duplicate/i);
});

test('目录符号链接/Junction 越界在读取前被拒绝', (t) => {
  const f = fixture(t);
  const outside = path.join(f.dir, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  const secret = Buffer.from('outside secret\n');
  fs.writeFileSync(path.join(outside, 'secret.txt'), secret);
  const linkDir = path.join(f.root, 'escape');
  fs.symlinkSync(outside, linkDir, 'junction');
  const manifest = path.join(f.dir, 'junction.tsv');
  fs.writeFileSync(manifest, `${header}source\tescape/secret.txt\t${secret.length}\t${sha(secret)}\n`);
  const r = cli('--root', f.root, '--manifest', manifest, '--json');
  assert.equal(r.status, EXIT.FAIL, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.ok, false);
  assert.ok(report.problems.some((p) => /symlink|escaped/i.test(`${p.reason} ${p.code}`)), JSON.stringify(report.problems));
  // 确认 fixture 里的真实文件仍可读，证明失败来自越界防护而不是哈希错误。
  assert.equal(verify(f.root, parseManifest(f.sourceManifest, 'source')).ok, true);
});

test('verify() 直接 API 拒绝空输入、不安全相对路径、重复行与无效行类型', (t) => {
  const f = fixture(t);
  const good = parseManifest(f.sourceManifest, 'source')[0];
  assert.equal(verify(f.root, []).ok, false);
  assert.equal(verify(f.root, [{ ...good, rel: '../outside' }]).ok, false);
  assert.equal(verify(f.root, [good, { ...good }]).ok, false);
  assert.equal(verify(f.root, [{ ...good, phase: 'weird' }]).ok, false);
  assert.equal(verify(f.root, [good]).ok, true);
});

test('参数、清单读取与帮助使用明确退出码', (t) => {
  const f = fixture(t);
  assert.equal(cli().status, EXIT.USAGE);
  assert.equal(cli('--root', f.root).status, EXIT.USAGE);
  assert.equal(cli('--nope').status, EXIT.USAGE);
  assert.equal(cli('--help').status, EXIT.OK);
  const missingManifest = cli('--root', f.root, '--manifest', path.join(f.dir, 'does-not-exist.tsv'));
  assert.equal(missingManifest.status, EXIT.IO, missingManifest.stderr);
});
