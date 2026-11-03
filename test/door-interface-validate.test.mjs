// 接线：validate 通过 opts.doorReport 接收接口判定，把结论映射成 error / warning。
// 这是「精确到具体销孔」的落地断言——旧的 collision-incomplete 只说「门轴销尚未纳入」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { validate, mergeCatalogParts } from '../src/core/core.js';
import { doorInterfaceReport } from '../src/core/door-interface-report.mjs';

const curated = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts;
const ext = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts;
const cat = { parts: mergeCatalogParts(ext, curated) };
const IFACE = JSON.parse(fs.readFileSync('catalog/interfaces.json', 'utf8'));
const cottage = () => JSON.parse(fs.readFileSync('examples/cottage.brick.json', 'utf8'));
const run = (m, iface = IFACE) => validate(m, cat, { doorReport: (model, c) => doorInterfaceReport(model, c, iface) });

test('cottage：warning 精确到每一处销，且不再出现「门轴销尚未纳入」这种自相矛盾的措辞', () => {
  const r = run(cottage());
  assert.deepEqual(r.errors, []);
  const warn = r.warnings.find((w) => w.code === 'collision-incomplete');
  assert.ok(warn, '其余局限仍应如实报出');
  assert.match(warn.msg, /销\/孔已按接口区判定/);
  assert.match(warn.msg, /第1处残余空/);
  assert.match(warn.msg, /第2处残余空/);
  assert.match(warn.msg, /径向 0\.05 格/, '实测偏心必须出现在文案里');
  assert.ok(!/门轴销尚未纳入/.test(warn.msg), '已覆盖的销不能再报「尚未纳入」');
  assert.match(warn.msg, /倒角与底部内腔|把手与面板浮雕/, '其余局限不得被一起抹掉');
});

test('错位门：validate 必须给出 door-interface error（配对错误按穿透处理）', () => {
  const m = cottage();
  const door = m.parts.find((p) => p.part === '60623');
  door.at = [door.at[0], door.at[1], door.at[2] + 0.5];
  const r = run(m);
  const err = r.errors.find((e) => e.code === 'door-interface');
  assert.ok(err, `错位门必须报 door-interface：${JSON.stringify(r.errors.map((e) => e.code))}`);
  assert.match(err.msg, /axis-mismatch/);
  assert.equal(r.ok, false);
});

test('证据缺失：validate 报 door-interface-undecided，且文案写明「不得视为通过」', () => {
  const r = run(cottage(), { parts: {} });
  const warn = r.warnings.find((w) => w.code === 'door-interface-undecided');
  assert.ok(warn, `缺证据必须是 undecided：${JSON.stringify(r.warnings.map((w) => w.code))}`);
  assert.match(warn.msg, /missing-feature/);
  assert.match(warn.msg, /不得视为通过/);
  assert.equal(r.ok, true, 'undecided 不是 error，但也绝不等于通过（文案已写明）');
});

test('证据缺失时不得"升级"措辞：collision-incomplete 仍保留「门轴销尚未纳入」，另有 undecided', () => {
  const r = run(cottage(), { parts: {} });
  const ci = r.warnings.find((w) => w.code === 'collision-incomplete');
  assert.match(ci.msg, /门轴销尚未纳入/, '没证据就不能说已纳入');
  assert.ok(r.warnings.some((w) => w.code === 'door-interface-undecided'));
});

test('CLI：validate 默认加载 catalog/interfaces.json 并接线', () => {
  const res = spawnSync(process.execPath, ['cli/brickkit.mjs', 'validate', 'examples/cottage.brick.json'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  const warn = out.warnings.find((w) => w.code === 'collision-incomplete');
  assert.match(warn.msg, /销\/孔已按接口区判定/, 'CLI 必须真的接线，而不是只在库里可用');
  assert.ok(!/门轴销尚未纳入/.test(warn.msg));
});
