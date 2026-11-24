// B1（M5）原子对称挂装原语 addMirroredPair 的单测。
//
// 契约（docs/工具链演进任务拆分与外派清单-20261119.md 第三节 B1 / 设计文档 M5）：
//   · 自动镜像 X 坐标（关于 centerX）、自动镜像 rot、SNOT up '-x' ↔ '+x'
//   · 内置手性件互换表，并兼容显式 mirrorPart 覆盖
//   · 严格原子性：先双侧预检，任一侧失败则两侧都不入模，错误必须指明是哪一侧、根因是什么
//   · 成功返回 { left, right } 两个已入模零件对象
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, partCenter, validate } from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';
import { CHIRAL_PAIR_TABLE, chiralPartner, mirrorPlacement, mirrorRotY, mirrorUp } from '../src/core/builder/mirror-pair.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extFile = path.join(ROOT, 'catalog/parts-ldraw.json');
const ext = fs.existsSync(extFile) ? JSON.parse(fs.readFileSync(extFile, 'utf8')).parts : {};
const curated = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts;
const colors = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors;
const cat = { parts: mergeCatalogParts(ext, curated), colors, curated, ext };
const def = (p) => cat.parts[p];
const centerOf = (p) => partCenter(p, def(p.part));

const mk = (name = 'mirror-rig') => createBuilder({ catalog: cat, meta: { name } });

test('[MP-0] 纯几何助手：手性表双向、旋转/法向镜像规则', () => {
  assert.equal(CHIRAL_PAIR_TABLE['41769'], '41770');
  assert.equal(CHIRAL_PAIR_TABLE['41770'], '41769');
  assert.equal(CHIRAL_PAIR_TABLE['24299'], '24307');
  assert.equal(CHIRAL_PAIR_TABLE['29119'], '29120');

  // 目录 chiralPair 优先于内置表；allowChiralSwap:false 时不换件
  assert.equal(chiralPartner('41769', { def: def('41769') }), '41770');
  assert.equal(chiralPartner('41769', { def: def('41769'), allowChiralSwap: false }), '41769');
  // 目录里没有的件号走内置表（仅换件号，不校验存在性）
  assert.equal(chiralPartner('65426', {}), '65429');
  assert.equal(chiralPartner('3001', { def: def('3001') }), '3001', '对称件不换件号');

  assert.equal(mirrorUp('+x', 'x'), '-x');
  assert.equal(mirrorUp('-x', 'x'), '+x');
  assert.equal(mirrorUp('+y', 'x'), '+y');
  assert.equal(mirrorUp('+z', 'z'), '-z');
  assert.equal(mirrorUp('+z', 'x'), '+z');

  assert.equal(mirrorRotY(0, 'x'), 0);
  assert.equal(mirrorRotY(90, 'x'), 270);
  assert.equal(mirrorRotY(270, 'x'), 90);
  assert.equal(mirrorRotY(0, 'z'), 180);
  assert.equal(mirrorRotY(90, 'z'), 90);
});

test('[MP-1] 偶数 centerX：两侧坐标严格对称、rot 取反、手性件互换（41769 → 41770）', () => {
  const b = mk();
  const { left, right } = b.addMirroredPair('41769', 4, { at: [0, 1, 0], centerX: 4, step: 2 });

  assert.equal(left.part, '41769', '基准侧保持原件号');
  assert.equal(right.part, '41770', '镜像侧必须换手性件');
  assert.deepEqual(left.at, [0, 1, 0]);
  assert.deepEqual(right.at, [6, 1, 0], 'x 跨度 [0,2] 关于 x=4 镜像 → [6,8]');

  // 中心严格对称（不是「大致对称」）
  const cl = centerOf(left);
  const cr = centerOf(right);
  assert.equal(cl[0] + cr[0], 8, `两件中心必须关于 x=4 对称：${cl[0]} + ${cr[0]}`);
  assert.equal(cl[1], cr[1]);
  assert.equal(cl[2], cr[2]);

  assert.equal(b.parts().length, 2, '两侧都必须已在模型里');
  assert.equal(validate(b.model(), cat).errors.length, 0);
});

test('[MP-2] 半整数 centerX：坐标仍是整数格，中心仍严格对称', () => {
  const b = mk();
  // 3001 是 4 格宽（x 跨度 [0,4]）；关于 x=4.5 镜像 → 最小角点 5
  const { left, right } = b.addMirroredPair('3001', 15, { at: [0, 0, 0], centerX: 4.5, step: 1 });
  assert.deepEqual(left.at, [0, 0, 0]);
  assert.deepEqual(right.at, [5, 0, 0], '4 宽件关于 x=4.5 镜像 → 最小角点 5');
  const cl = centerOf(left);
  const cr = centerOf(right);
  assert.equal(cl[0] + cr[0], 9);
  assert.ok(right.at.every(Number.isInteger), '镜像后仍必须是整数格');
});

test('[MP-3] rot 镜像：rot=90 的对侧为 rot=270，且镜像后足迹仍对称', () => {
  const b = mk();
  const { left, right } = b.addMirroredPair('3795', 0, { at: [0, 2, 0], rot: 90, centerX: 0, step: 1 });
  assert.equal(left.rot, 90);
  assert.equal(right.rot, 270, '绕 x 镜像 rot → -rot');
  const cl = centerOf(left);
  const cr = centerOf(right);
  assert.equal(cl[0] + cr[0], 0);
  assert.equal(b.model().parts.length, 2);
});

test('[MP-4] SNOT 法向镜像：up "+x" → "-x"（且 snot 层号保持）', () => {
  const b = mk();
  b.add('87087', 15, { at: [0, 0, 0], step: 1, id: 'core' });
  // 侧装板贴在核心砖 +x 侧凸点外侧：up '+x' 的件其 at[0] 就是零件中面 x（snot: 0）
  const { left, right } = b.addMirroredPair('3023', 4, {
    at: [1.8, 0, 0], up: '+x', snot: 0, centerX: 0, step: 2,
  });
  assert.equal(left.up, '+x');
  assert.equal(right.up, '-x', 'SNOT 法向必须镜像');
  assert.equal(right.snot, left.snot, 'snot 层号不因镜像改变');
  const cl = centerOf(left);
  const cr = centerOf(right);
  assert.ok(Math.abs(cl[0] + cr[0]) < 1e-6, `SNOT 两侧 x 中心必须关于 0 对称：${cl[0]} vs ${cr[0]}`);
});

test('[MP-5] 显式 mirrorPart 覆盖内置手性表；allowChiralSwap:false 强制同件', () => {
  const b1 = mk();
  const forced = b1.addMirroredPair('41769', 4, { at: [0, 0, 0], centerX: 4, mirrorPart: '41769' });
  assert.equal(forced.right.part, '41769', 'mirrorPart 覆盖必须生效');

  const b2 = mk();
  const noSwap = b2.addMirroredPair('41769', 4, { at: [0, 0, 0], centerX: 4, allowChiralSwap: false });
  assert.equal(noSwap.right.part, '41769', 'allowChiralSwap:false 时不得换件');

  const b3 = mk();
  const auto = b3.addMirroredPair('41769', 4, { at: [0, 0, 0], centerX: 4 });
  assert.equal(auto.right.part, '41770', '缺省必须自动换手性件');

  const b4 = mk();
  assert.throws(() => b4.addMirroredPair('41769', 4, { at: [0, 0, 0], mirrorPart: '99999' }), /不在目录中/);
});

test('[MP-6] 原子性：右侧撞已有零件 → 抛错说明「右侧」，且左侧也不在模型里', () => {
  const b = mk();
  // 在右侧镜像落点上先占住位置（3024 是 1×1；关于 x=4 镜像 → 最小角点 7）
  b.add('3024', 15, { at: [7, 0, 0], step: 1, id: 'blocker' });

  const err = (() => { try { b.addMirroredPair('3024', 4, { at: [0, 0, 0], centerX: 4, step: 2 }); return null; } catch (e) { return e; } })();
  assert.ok(err, '右侧预检失败必须抛错');
  assert.match(err.message, /右侧/, `错误必须指明失败侧：${err.message}`);
  assert.match(err.message, /3024/, '错误必须含零件号');
  assert.deepEqual(b.parts().map((p) => p.id), ['blocker'], '左侧不得残留半成品');
});

test('[MP-7] 原子性：左侧撞已有零件 → 抛错说明「左侧」，模型完全不增件', () => {
  const b = mk();
  b.add('3024', 15, { at: [0, 0, 0], step: 1, id: 'blocker' });
  const before = b.parts().length;
  assert.throws(
    () => b.addMirroredPair('3024', 4, { at: [0, 0, 0], centerX: 4, step: 2 }),
    (e) => /左侧/.test(e.message) && /3024/.test(e.message),
  );
  assert.equal(b.parts().length, before, '失败后模型不得增件');
});

test('[MP-8] 双侧互撞：centerX 让两侧重叠时整体失败（错误指出对侧的碰撞对手）', () => {
  const b = mk();
  const err = (() => { try { b.addMirroredPair('3001', 4, { at: [0, 0, 0], centerX: 1, step: 1 }); return null; } catch (e) { return e; } })();
  assert.ok(err, '两侧重叠必须失败');
  assert.match(err.message, /右侧/);
  assert.match(err.message, /回滚|不再|撤销|整体/, `错误须说明已整体回滚：${err.message}`);
  assert.equal(b.parts().length, 0, '严格原子性：一件都不留');
});

test('[MP-9] 非对称父件：镜像侧接不上 → 抛错，且不留半成品', () => {
  const b = mk();
  // 只有一件 2×4 板当父件，左右两件 1×2 板都扣在它上面：左侧合法，右侧越界无扣合
  const parent = b.add('3001', 15, { at: [0, 0, 0], step: 1, id: 'deck' });
  // 左侧放在 deck 边缘内（on 只用于扣合校验），右侧镜像后落在 deck 之外
  const err = (() => {
    try {
      b.addMirroredPair('3024', 4, { at: [0, 3, 0], centerX: 0, step: 2, on: parent.id });
      return null;
    } catch (e) { return e; }
  })();
  assert.ok(err, '右侧落在父件之外必须失败');
  assert.match(err.message, /右侧|父件/, `错误须指明根因：${err.message}`);
  assert.deepEqual(b.parts().map((p) => p.id), ['deck'], '不得留下左侧半成品');
});

test('[MP-10] 成功返回 { left, right }：step/module/note 透传，两件都可被 validate 认可', () => {
  const b = mk();
  const base = b.add('3001', 15, { at: [0, 0, 0], step: 1, id: 'base' });
  const { left, right } = b.addMirroredPair('3024', 4, {
    at: [0, 3, 0], centerX: 2, step: 2, module: 'wings', on: base.id,
  });
  assert.equal(left.step, 2);
  assert.equal(right.step, 2);
  assert.equal(left.module, 'wings');
  assert.equal(right.module, 'wings');
  assert.ok(left.id && right.id && left.id !== right.id, '两侧 id 必须不同');
  assert.equal(right.id, `m_${left.id}`, '镜像侧沿用 mirror() 的 m_ 前缀约定');

  const res = validate(b.model(), cat);
  assert.equal(res.errors.length, 0, `两侧都合法时 validate 必须零错误：${JSON.stringify(res.errors)}`);
});

test('[MP-11] 显式 id：左侧用给定 id，右侧加 m_ 前缀（不撞号）', () => {
  const b = mk();
  const { left, right } = b.addMirroredPair('3024', 4, { at: [0, 0, 0], centerX: 4, id: 'wing_l' });
  assert.equal(left.id, 'wing_l');
  assert.equal(right.id, 'm_wing_l');
});

test('[MP-12] 参数校验：缺 at / 非法 axis / 未知零件 / 未知颜色 都必须抛中文错误', () => {
  const b = mk();
  assert.throws(() => b.addMirroredPair('3024', 4, { centerX: 0 }), /必须传入基准件的 3 个数字坐标/);
  assert.throws(() => b.addMirroredPair('3024', 4, { at: [0, 0, 0], axis: 'y' }), /axis 只支持/);
  assert.throws(() => b.addMirroredPair('99999', 4, { at: [0, 0, 0] }), /不在目录中/);
  assert.throws(() => b.addMirroredPair('3024', 9999, { at: [0, 0, 0] }), /颜色代码/);
});

test('[MP-13] mirrorPlacement 纯函数：非整数格 centerX 给出明确根因，而不是让 tryAdd 报含糊错误', () => {
  const r = mirrorPlacement({
    part: '3001', at: [0, 0, 0], def: def('3001'), mirroredDef: def('3001'),
    axis: 'x', centerX: 0.25,
  });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'non-integer-at');
  assert.match(r.message, /整数格/);
  assert.match(r.message, /centerX=0\.25/);
});

test('[MP-14] 绕 z 轴镜像（axis = "z"）：前后成对，手性件同样互换', () => {
  const b = mk();
  const { left, right } = b.addMirroredPair('41769', 4, { at: [0, 0, 0], axis: 'z', centerZ: 4 });
  assert.deepEqual(left.at, [0, 0, 0]);
  assert.equal(right.part, '41770');
  const cl = centerOf(left);
  const cr = centerOf(right);
  assert.equal(cl[2] + cr[2], 8, `z 中心必须关于 4 对称：${cl[2]} + ${cr[2]}`);
});
