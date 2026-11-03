import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { staleAssetIndexSources } from '../src/core/assets-v1/lock.js';

test('可分发子集：四个审阅模型不得借整库才能补齐几何', () => {
  const r = spawnSync(process.execPath, ['tools/ensure-example-geometry.mjs'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout || r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.subsetOnly, true);
  assert.deepEqual(report.models.map((m) => m.name), ['cottage','lantern.reconstructed.v9','mecha','60239.fixed']);
  assert.ok(report.models.every((m) => !m.noDat.length && !m.incomplete.length));
});

test('官方子集清单的每个依赖文件均存在，字节与 SHA-256 不因打包而漂移', () => {
  const manifest = JSON.parse(fs.readFileSync('catalog/ldraw/manifest.json'));
  for (const [rel, entry] of Object.entries(manifest.files)) {
    const file = path.resolve('catalog/ldraw', rel);
    assert.ok(file.startsWith(path.resolve('catalog/ldraw') + path.sep));
    const data = fs.readFileSync(file);
    assert.equal(data.length, entry.bytes, rel);
    assert.equal(crypto.createHash('sha256').update(data).digest('hex'), entry.sha256, rel);
  }
});

test('几何清单改变或未登记时资产索引必须过期，不能继续核验旧锁', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-index-source-'));
  try {
    fs.mkdirSync(path.join(tmp, 'catalog/ldraw'), { recursive: true });
    const file = path.join(tmp, 'catalog/ldraw/manifest.json');
    fs.writeFileSync(file, '{}');
    const sha = crypto.createHash('sha256').update('{}').digest('hex');
    const index = { sourceHashes: { geometry: { file: 'catalog/ldraw/manifest.json', sha256: sha } } };
    assert.deepEqual(staleAssetIndexSources(index, tmp), []);
    fs.writeFileSync(file, '{"parts":{}}');
    assert.equal(staleAssetIndexSources(index, tmp)[0].file, 'catalog/ldraw/manifest.json');
    assert.equal(staleAssetIndexSources({ sourceHashes: {} }, tmp)[0].reason, 'source-not-recorded');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
