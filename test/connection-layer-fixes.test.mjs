// 连接层修复（2026-11-01）的回归基线。
//
// 起因：一次「各模型连接层体检」发现 validate 的绿色并不代表零件真的连上了：
//   C1 门↔门框铰接只比中心重合，4×1×18 的门能装进 4×1×9 的框（门高出 9 片）却 0E/0W；
//   C3 默认模式下多连通块完全静默（车 + 没插进去的 4 个轮子 + 摆地上的人仔 = 0E/0W）；
//   C4 模块级子组件（modules[].subassembly）的装配步只校验声明与顺序，没有任何几何校验；
//   C7 网格凸点用 at+h 登记，与实测凸点层脱节（399/4609 件不符），悬空 3 片也能被判连上。
// 本文件把这四条修复各钉一个正例/反例；任何一条被改回去，这里立刻红。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { validate, doorHingeMatches, mergeCatalogParts } from '../src/core/core.js';

const ext = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts;
const curated = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts;
const cat = {
  parts: mergeCatalogParts(ext, curated),
  colors: JSON.parse(fs.readFileSync('catalog/colors.json', 'utf8')).colors,
};
const mk = (id, part, at, extra = {}) => ({ id, part, color: 1, at, step: 1, ...extra });
const model = (parts, meta = {}, extra = {}) => ({ format: 'brickbuild', version: '0.2', meta: { name: 'fixture', ...meta }, parts, ...extra });
const codes = (r) => r.errors.map((e) => e.code);

// ── C1：门↔门框必须尺寸/高度匹配 ────────────────────────────────────────────
test('C1 门↔门框：同高同规格才判铰接，超高门框装不下高门', () => {
  const doorDef = cat.parts['60623'];      // 门 1×4×6（h=18）
  const frame18 = cat.parts['60596'];      // 门框 1×4×6（h=18）
  const frame9 = cat.parts['60594'];       // 窗框/门框 1×4×3（h=9）
  assert.equal(doorDef.h, 18);
  assert.equal(frame18.h, 18);
  assert.equal(frame9.h, 9);

  const frame = mk('f', '60596', [0, 0, 0]);
  const doorOk = mk('d', '60623', [0, 0, 0], { mount: 'f' });
  assert.equal(doorHingeMatches(frame, frame18, doorOk, doorDef), true, '同规格必须判铰接');

  const badFrame = mk('f', '60594', [0, 0, 0]);
  const doorBad = mk('d', '60623', [0, 0, 0], { mount: 'f' });
  assert.equal(doorHingeMatches(badFrame, frame9, doorBad, doorDef), false, 'h18 门不得装进 h9 框（旧实现只比中心，判 true）');

  const v = validate(model([badFrame, doorBad]), cat);
  assert.ok(
    v.errors.some((e) => e.code === 'mount-disconnected' && e.parts.includes('d')),
    '校验器必须报门扇与门框未正确铰接，而不是只比中心就放行',
  );
  const vOk = validate(model([frame, doorOk]), cat);
  assert.deepEqual(vOk.errors, [], '正确配套的门与框不得报错');
});

// ── C3：多连通块默认要说话（warning），严格模式为 error，可显式豁免 ─────────
test('C3 默认门禁：多个连通块默认出 scattered-parts warning，可豁免、严格模式升级为 error', () => {
  const near = mk('a', '3001', [0, 0, 0]);
  const far = mk('b', '3001', [30, 0, 0], { step: 2 });
  const m = model([near, far]);
  const v = validate(m, cat);
  assert.equal(v.ok, true, '默认模式不因散件把模型判死（仍只算 warning）');
  const w = v.warnings.filter((x) => x.code === 'scattered-parts');
  assert.equal(w.length, 1, '默认模式必须出一条 scattered-parts 警告');
  assert.ok(w[0].parts.includes('b'), '警告要点名没连到主体的零件');
  assert.equal(v.stats.connectedComponents, 2);

  const strict = validate(m, cat, { strictAssembly: true });
  assert.ok(codes(strict).includes('scattered-parts-tray'), '--strict-assembly 仍须升级为 error');

  const allowed = validate({ ...m, meta: { ...m.meta, allowScattered: true } }, cat);
  assert.equal(allowed.warnings.filter((x) => x.code === 'scattered-parts').length, 0, 'meta.allowScattered 可显式豁免');

  const acc = validate(model([near, mk('b', '3001', [30, 0, 0], { step: 2, accessory: true })]), cat);
  assert.equal(acc.warnings.filter((x) => x.code === 'scattered-parts').length, 0, 'parts[].accessory 可单个豁免（道具/配件）');
});

// ── C4：模块级子组件必须有真实跨边界连接，且组内是单一刚体 ──────────────────
test('C4 模块级子组件：与主体无真实连接必须报错；组内裂块必须出 warning', () => {
  const body = mk('b1', '3001', [0, 0, 0]);
  const roofA = mk('r1', '3001', [8, 3, 0], { step: 2, module: 'roof' });
  const detached = model([body, roofA], {}, {
    modules: [{ id: 'roof', label: '屋顶', subassembly: true }],
    steps: [{ n: 1 }, { n: 2 }, { n: 3, title: '装上屋顶', attach: 'roof' }],
  });
  const v = validate(detached, cat);
  assert.ok(codes(v).includes('sub-attach-disconnected'), '远离主体、无任何连接边的子组件必须报错（旧实现只看声明与顺序）');

  // 组内裂块：两块屋顶相隔很远，但其中一块接在主体上
  const roofB = mk('r2', '3001', [12, 6, 0], { step: 2, module: 'roof' });
  const split = model([body, mk('r1', '3001', [0, 3, 0], { step: 2, module: 'roof' }), roofB], {}, {
    modules: [{ id: 'roof', label: '屋顶', subassembly: true }],
    steps: [{ n: 1 }, { n: 2 }, { n: 3, attach: 'roof' }],
  });
  const v2 = validate(split, cat);
  const w = v2.warnings.filter((x) => x.code === 'sub-not-rigid');
  assert.equal(w.length, 1, '子组件内部裂成两块必须出 sub-not-rigid 警告');
  assert.ok(w[0].parts.includes('r2'), '警告要点名裂出去的零件');
});

// ── C7：网格凸点按实测层登记，不再用 at+h 造出「悬空 3 片也算连上」 ─────────
test('C7 凸点层：967 的真实凸点在 ly=1，放在目录顶面(at+h)必须判悬空', () => {
  const def = cat.parts['967'];
  assert.ok(def, '967 必须在合并目录里');
  const base = mk('base', '967', [0, 0, 0]);
  const onReal = mk('ok', '3001', [0, 1, 0], { step: 2 });   // 坐在真实凸点层
  const onCatalogTop = mk('bad', '3001', [0, 4, 0], { step: 2 }); // 目录顶面 at+h，实际悬空 3 片

  const vOk = validate(model([base, onReal]), cat);
  assert.equal(vOk.errors.filter((e) => e.code === 'floating').length, 0, '坐在真实凸点层必须连上');

  const vBad = validate(model([base, onCatalogTop]), cat);
  const floating = vBad.errors.filter((e) => e.code === 'floating');
  assert.ok(floating.length && floating[0].parts.includes('bad'), 'at+h 与实际凸点层不符时必须判悬空（旧实现靠网格键放行）');
});
