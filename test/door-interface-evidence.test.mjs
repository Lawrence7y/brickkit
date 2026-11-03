import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { verifyDoorInterfaceEvidence } from '../src/core/door-interface-evidence.mjs';
import { doorInterfaceReport } from '../src/core/door-interface-report.mjs';
import { validate, mergeCatalogParts } from '../src/core/core.js';

const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const IFACE = read('catalog/interfaces.json');
const cat = { parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts) };
const cottage = () => read('examples/cottage.brick.json');

test('运行时拒绝自报哈希、缩小销、挪孔、复制特征及延长销', () => {
  assert.equal(verifyDoorInterfaceEvidence(IFACE).ok, true);
  const mutations = [
    (f) => { f.parts['60623'].evidence.sha256 = 'tampered'; },
    (f) => { f.parts['60623'].interfaces.forEach((p) => { p.r = 0.001; }); },
    (f) => { f.parts['60596'].interfaces[0].c[0] += 0.1; },
    (f) => { f.parts['60596'].interfaces.push(structuredClone(f.parts['60596'].interfaces[0])); },
    (f) => { f.parts['60623'].interfaces[0].h = 100; f.parts['60623'].evidence.sha256 = 'same-input-hash'; },
  ];
  for (const mutate of mutations) {
    const iface = structuredClone(IFACE);
    mutate(iface);
    const report = doorInterfaceReport(cottage(), cat, iface);
    assert.ok(report.length > 0);
    assert.ok(report.every((r) => r.state === 'undecided' && r.reason === 'evidence-mismatch'), JSON.stringify(report));
    const result = validate(cottage(), cat, { doorReport: (m, c) => doorInterfaceReport(m, c, iface) });
    assert.ok(result.warnings.some((w) => w.code === 'door-interface-undecided'));
    assert.ok(result.warnings.some((w) => w.code === 'collision-incomplete' && /门轴销尚未纳入/.test(w.msg)));
  }
});

test('实际 .dat 内容改变、manifest 未变：运行时必须判证据不足', (t) => {
  fs.mkdirSync('.tmp', { recursive: true });
  const root = fs.mkdtempSync(path.resolve('.tmp/door-evidence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of ['catalog/parts.json', 'catalog/ldraw/manifest.json', 'catalog/ldraw/parts/60596.dat', 'catalog/ldraw/parts/60623.dat']) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(file, target);
  }
  assert.equal(verifyDoorInterfaceEvidence(IFACE, { root }).ok, true);
  fs.appendFileSync(path.join(root, 'catalog/ldraw/parts/60623.dat'), '\n0 modified source\n');
  assert.deepEqual(verifyDoorInterfaceEvidence(IFACE, { root }), { ok: false, reason: 'evidence-source-mismatch' });
});

test('从其他目录启动 CLI 仍加载仓库受信证据，不受 cwd 下的伪造接口文件影响', (t) => {
  fs.mkdirSync('.tmp', { recursive: true });
  const cwd = fs.mkdtempSync(path.resolve('.tmp/door-cli-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, 'catalog'));
  fs.writeFileSync(path.join(cwd, 'catalog/interfaces.json'), '{"version":1,"parts":{}}');
  const result = spawnSync(process.execPath, [path.resolve('cli/brickkit.mjs'), 'validate', path.resolve('examples/cottage.brick.json')], {
    cwd, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.ok(output.warnings.some((w) => w.code === 'collision-incomplete' && /销\/孔已按接口区判定/.test(w.msg)));
});
