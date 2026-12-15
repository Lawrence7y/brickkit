// test/astra-pose.test.mjs
// 回归：只有 restAngle 的铰链，默认静止姿态必须与几何校验一致。
//
// 被修的口径（唯一实现：src/core/mechanism-pose.js）：
//   显示/载入姿态 = pose > default > restAngle > range 下界
//   复位/逃生基准 = default > restAngle > range 下界（排除 pose）
//
// 为什么这是硬约束：core.validate 会把 mechanisms[].restAngle 的动件搬到静态姿态再做
// 零穿模/扣合判定（src/core/geom/angled-subassembly.js），所以「校验通过的几何」就是
// restAngle 下的姿态。显示层若在没有 pose/default 时退回 range[0]，屏幕上的模型与
// 校验通过的几何就差一个角度。
//
// 实模真值样本：out/astra-ab/kit/model.brick.json（四翼机甲 Astra，default 与 restAngle
// 同为 ±44°）。把它复制一份、删掉每个 mechanism 的 default 即可复现：validate 仍 ok
// （按 ±44° 判），而修复前查看器/编辑器显示 ±50° / 0°。该样本是本地 out/ 产物，
// 存在时才跑；常跑用例用 harness-boost / physics-audit 同款 48336+63868 真实铰接夹具，
// 不依赖任何 out/ 文件。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

import { validate, partBoxes, PLATE } from '../src/core/core.js';
import { initialJointValue, homeJointValue } from '../src/core/mechanism-pose.js';
import {
  collectAngledSubassemblies, transformBoxesToObbs, obbToAabb,
} from '../src/core/geom/angled-subassembly.js';
import { createModelScene } from '../src/editor/model-scene.js';
import { poseValues } from '../src/editor/motion-check.js';
import { jointPoseOf } from '../src/editor/engine-adapter.js';
import { createDocument } from '../src/editor/document-store.js';
import { createEvents } from '../src/editor/events.js';
import { cat, baseMatrix, mechMatrix } from '../src/viewer/geom.js';
import { Booklet } from '../src/viewer/booklet.js';
import { mechanismShotPose, prepareDiffPhotoItem } from '../src/core/diff/diff-ext.js';
import { mechanismPreviewAngles, renderMechanismPreview } from '../src/core/mcp-visual.js';
import { createCpuRenderSession, resolveShotSubModel } from '../src/core/diff/render-session.js';
import { projectModelBoxesOrtho } from '../src/core/cpu-raster.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASTRA_MODEL = path.join(ROOT, 'out/astra-ab/kit/model.brick.json');

/** 48336 + 63868 真实铰接夹具（与 harness-boost / physics-audit 同一份几何真值）。 */
const hingeModel = (over = {}) => ({
  format: 'brickbuild',
  version: '0.2',
  meta: { name: 'restAngle pose fixture' },
  steps: [{ n: 1 }, { n: 2 }],
  modules: [{ id: 'base', label: '底' }],
  parts: [
    { id: 'p1', color: 4, step: 1, module: 'base', part: '48336', at: [0, 0, 0], rot: 0, up: '+y' },
    { id: 'p2', color: 4, step: 2, module: 'base', part: '63868', at: [0.5, -5.25, 1.1], rot: 180, up: '+z', snot: 0 },
  ],
  mechanisms: [{
    id: 'm1', type: 'hinge', parts: ['p2'], pivot: [1, 1, 1.5], axis: [1, 0, 0],
    range: [-30, 30], restAngle: 15, evidence: ['e1'], ...over,
  }],
});

/** 离线建模场景（不建 WebGL：scene=null + 最小 root 桩，与 fix-viewer-shell 同法）。 */
function makeScene(model) {
  const ms = createModelScene({
    scene: null,
    root: { children: [], position: { set() {} }, clear() {}, add() {} },
  });
  ms.load(model, { keepView: true });
  return ms;
}

const matrixOf = (m) => m.elements;
function assertMatrixNear(actual, expected, tol, message) {
  const a = matrixOf(actual), b = matrixOf(expected);
  for (let i = 0; i < 16; i++) {
    assert.ok(Math.abs(a[i] - b[i]) <= tol, `${message}（元素 ${i}：${a[i]} vs ${b[i]}）`);
  }
}
const maxDiff = (a, b) => Math.max(...['x0', 'x1', 'y0', 'y1', 'z0', 'z1'].map((k) => Math.abs(a[k] - b[k])));

/** 世界盒（x/z 格、y 片）的 8 个角点绕 mech 旋转 v 度后，逐盒取米制→世界 AABB。 */
function rotateBoxesByMech(boxes, mech, deg) {
  const M = mechMatrix(mech, deg);
  return boxes.map((b) => {
    const pts = [];
    for (const x of [b.x0, b.x1]) {
      for (const y of [b.y0, b.y1]) {
        for (const z of [b.z0, b.z1]) {
          const v = new THREE.Vector3(x, y * PLATE, z).applyMatrix4(M);
          pts.push([v.x, v.y / PLATE, v.z]);
        }
      }
    }
    return {
      x0: Math.min(...pts.map((p) => p[0])), x1: Math.max(...pts.map((p) => p[0])),
      y0: Math.min(...pts.map((p) => p[1])), y1: Math.max(...pts.map((p) => p[1])),
      z0: Math.min(...pts.map((p) => p[2])), z1: Math.max(...pts.map((p) => p[2])),
    };
  });
}

// ─────────────────────────────────────────────── 口径函数

test('[AstraPose-A] 默认姿态唯一口径：pose > default > restAngle > range 下界', () => {
  const base = { type: 'hinge', range: [-50, 50] };
  // 旧模型（无 restAngle / default）：保持 range 下界，行为不变
  assert.equal(initialJointValue(base), -50);
  assert.equal(homeJointValue(base), -50);
  // restAngle 0 是显式声明，不能当「缺失」丢掉：range 下界 -50 表示完全展开
  assert.equal(initialJointValue({ ...base, restAngle: 0 }), 0);
  assert.equal(initialJointValue({ ...base, restAngle: -44 }), -44);
  // 显式 default / pose 优先，restAngle 只在前两者缺失时生效
  assert.equal(initialJointValue({ ...base, restAngle: -44, default: -20 }), -20);
  assert.equal(initialJointValue({ ...base, restAngle: -44, default: -20, pose: 5 }), 5);
  // 复位/逃生基准排除 pose
  assert.equal(homeJointValue({ ...base, restAngle: -44, default: -20, pose: 5 }), -20);
  // removable 没有 range：语义 0=在位 / 1=移开
  assert.equal(initialJointValue({ type: 'removable', offset: [0, 1, 0] }), 0);
  // 不可信输入不得变成 NaN 或字符串
  assert.equal(initialJointValue(null), 0);
  assert.equal(initialJointValue({ restAngle: '15', range: ['x', 2] }), 0);
});

// ─────────────────────────────────────────────── 常跑夹具：仅 restAngle

test('[AstraPose-B] 仅 restAngle 的铰链：编辑器/渲染初始姿态 = 静态校验角，且只旋转一次', () => {
  const model = hingeModel();
  const res = validate(model, cat);
  assert.equal(res.ok, true, `夹具本身必须通过几何校验：${res.errors.map((e) => e.msg).join('; ')}`);

  // 几何校验实际采用的静态姿态就是 restAngle（不是 range 端点）
  const specs = collectAngledSubassemblies(model);
  assert.equal(specs.length, 1);
  assert.equal(specs[0].restAngle, 15);
  assert.notEqual(15, model.mechanisms[0].range[0]);

  // 编辑器 / CLI 渲染共用的场景初始姿态
  const ms = makeScene(model);
  assert.equal(ms.jointValues().m1, 15);
  assert.equal(ms.S.mechs[0].cur, 15);
  assert.equal(ms.S.mechs[0].target, 15);

  // 单次旋转：group.matrix === base × R(15)。
  // 若某处又补了一次 restAngle（二次旋转），矩阵会等于 base × R(30)，这里必须不成立。
  const p2 = model.parts[1];
  const o = ms.objOf('p2');
  const baseMat = baseMatrix(p2, cat.parts[p2.part]);
  const once = baseMat.clone().premultiply(mechMatrix(model.mechanisms[0], 15));
  const twice = baseMat.clone().premultiply(mechMatrix(model.mechanisms[0], 30));
  assertMatrixNear(o.group.matrix, once, 1e-9, '关节初始姿态必须只施加一次 restAngle');
  assert.ok(!o.group.matrix.equals(twice), '二次旋转（base × R(30)）不得与渲染矩阵相同');
});

test('[AstraPose-C] 显示姿态与几何校验用的是同一个单次旋转（逐盒 AABB 对账）', () => {
  const model = hingeModel();
  const mech = model.mechanisms[0];
  const spec = collectAngledSubassemblies(model).find((s) => s.id === mech.id);
  const part = model.parts.find((p) => p.id === 'p2');
  const boxes = partBoxes(part, cat.parts[part.part]);
  assert.ok(boxes.length > 0);

  // validate 的静态姿态：transformBoxesToObbs（core.js 的 rest 判定同源）
  const restAabbs = transformBoxesToObbs(boxes, spec).map(obbToAabb);
  // 显示姿态：模型场景在载入后实际施加的 mechMatrix(restAngle)
  const shownAabbs = rotateBoxesByMech(boxes, mech, 15);
  assert.equal(shownAabbs.length, restAabbs.length);
  for (let i = 0; i < boxes.length; i++) {
    assert.ok(maxDiff(restAabbs[i], shownAabbs[i]) < 1e-6,
      `第 ${i} 个碰撞盒：校验姿态 ${JSON.stringify(restAabbs[i])} ≠ 显示姿态 ${JSON.stringify(shownAabbs[i])}`);
  }
  // 反面校对：换成 range 下界（修复前的显示值）必须明显不同，证明上面的对账有区分度
  const loAabbs = rotateBoxesByMech(boxes, mech, model.mechanisms[0].range[0]);
  assert.ok(maxDiff(restAabbs[0], loAabbs[0]) > 0.1, 'range 下界与 restAngle 应能区分');
});

test('[AstraPose-D] 显式 default / pose / 旧模型不被 restAngle 覆盖；行程仍然生效', () => {
  // 显式 default 优先
  const withDefault = hingeModel({ default: -20 });
  assert.equal(initialJointValue(withDefault.mechanisms[0]), -20);
  assert.equal(poseValues(withDefault).m1, -20);
  assert.equal(makeScene(withDefault).jointValues().m1, -20);
  // 显式 pose 最优先（且优先于会话态）
  const withPose = hingeModel({ default: -20, pose: 5 });
  assert.equal(initialJointValue(withPose.mechanisms[0]), 5);
  assert.equal(poseValues(withPose).m1, 5);
  assert.equal(jointPoseOf(withPose, { m1: 7 }).m1, 5);
  assert.equal(makeScene(withPose).jointValues().m1, 5);
  // 会话态优先于 home（restAngle），但不覆盖 pose
  assert.equal(jointPoseOf(hingeModel(), { m1: 7 }).m1, 7);
  // 旧模型（没有 restAngle）：保持 range 下界，零回归
  const legacy = hingeModel();
  delete legacy.mechanisms[0].restAngle;
  assert.equal(initialJointValue(legacy.mechanisms[0]), -30);
  assert.equal(poseValues(legacy).m1, -30);
  assert.equal(makeScene(legacy).jointValues().m1, -30);
  // restAngle 越界：validate 报错，显示仍被夹在 range 内（行程优先）
  const bad = hingeModel({ restAngle: 90 });
  const rep = validate(bad, cat);
  assert.equal(rep.ok, false);
  assert.ok(rep.errors.some((e) => e.code === 'mech-rest-angle'), '越界 restAngle 必须报 mech-rest-angle');
  const badScene = makeScene(bad);
  assert.equal(badScene.jointValues().m1, 30);
  assert.equal(badScene.S.mechs[0].clampedFrom, 90);
});

test('[AstraPose-E] 编辑器保存静止姿态：准入从 home 出发，落盘后姿态可往返', () => {
  const events = createEvents();
  const doc = createDocument({ cat, events, model: hingeModel() });
  const save = doc.commitTransaction({ label: '保存静止姿态', ops: [{ op: 'set-joint', jointId: 'm1', value: 15 }] });
  assert.equal(save.ok, true, `保存 restAngle 姿态失败：${save.errors?.map((e) => e.msg || e.code).join('; ')}`);
  assert.equal(doc.modelSnapshot().mechanisms[0].pose, 15);
  const open = doc.commitTransaction({ label: '打开到 30', ops: [{ op: 'set-joint', jointId: 'm1', value: 30 }] });
  assert.equal(open.ok, true, `从静止姿态打开失败：${open.errors?.map((e) => e.msg || e.code).join('; ')}`);
  assert.equal(doc.modelSnapshot().mechanisms[0].pose, 30);
});

test('[AstraPose-F] 查看器读同一份口径：savedPoseOf 不再自带 pose > default > range[0] 的旧链', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/viewer/main.js'), 'utf8');
  assert.match(src, /import \{ initialJointValue \} from '\.\.\/core\/mechanism-pose\.js'/);
  assert.match(src, /function savedPoseOf\(mech\) \{[\s\S]{0,240}?initialJointValue\(mech\)/);
  assert.doesNotMatch(src, /Number\.isFinite\(mech\.default\) \? mech\.default : jointRange\(mech\)\[0\]/);
});

// ─────────────────────────────────────────────── 实模样本（本地 out/ 产物，存在才跑）

test('[AstraPose-G] 实模回归：四翼机甲删掉 default 后，四个翼铰链仍对齐 restAngle', (t) => {
  if (!fs.existsSync(ASTRA_MODEL)) {
    t.skip(`缺少本地样本 ${path.relative(ROOT, ASTRA_MODEL)}（out/ 不入库）；AstraPose-A~F 已覆盖同一回归`);
    return;
  }
  const raw = JSON.parse(fs.readFileSync(ASTRA_MODEL, 'utf8'));
  const stripped = structuredClone(raw);
  for (const m of stripped.mechanisms) delete m.default;

  // 前提：样本里每个铰链都声明了 restAngle（不是靠 default 蒙对）
  assert.ok(stripped.mechanisms.length >= 4);
  assert.ok(stripped.mechanisms.every((m) => Number.isFinite(m.restAngle)));

  const rawRep = validate(raw, cat);
  const strippedRep = validate(stripped, cat);
  assert.equal(rawRep.ok, true, `原始样本应通过校验：${rawRep.errors.map((e) => e.msg).join('; ')}`);
  assert.equal(strippedRep.ok, true, `删掉 default 后仍按 restAngle 校验通过：${strippedRep.errors.map((e) => e.msg).join('; ')}`);

  // 几何校验采用的静态姿态
  const specs = collectAngledSubassemblies(stripped);
  assert.equal(specs.length, 4);

  // 查看器/编辑器/CLI 渲染的初始姿态
  const ms = makeScene(stripped);
  const values = ms.jointValues();
  assert.deepEqual(values, { wingp062: -44, wingp064: 44, wingp066: 44, wingp068: -44 });
  for (const m of stripped.mechanisms) {
    const spec = specs.find((s) => s.id === m.id);
    // 样本必须有区分度：restAngle 恰好等于 range 下界时，修复前的旧显示值也会「蒙对」，
    // 这条断言保证本用例真的能抓住回归（旧链路退回 range[0]）
    assert.notEqual(m.restAngle, m.range[0], `${m.id}：restAngle 与 range 下界相同，样本无法区分修复前后的显示值`);
    assert.equal(spec.restAngle, m.restAngle, `${m.id}：校验角与显示角不是同一个`);
    assert.equal(values[m.id], spec.restAngle, `${m.id}：初始显示必须等于校验角`);
    assert.ok(values[m.id] >= m.range[0] && values[m.id] <= m.range[1], `${m.id}：显示值必须落在行程内`);
    // 与带 default 的原始样本逐个一致：删除冗余字段不得改变姿态
    assert.equal(values[m.id], initialJointValue(raw.mechanisms.find((x) => x.id === m.id)));
  }

  // 单次旋转 + 与 validate 的静态姿态逐盒一致（抽查每条翼的末端翼面件）
  for (const m of stripped.mechanisms) {
    const spec = specs.find((s) => s.id === m.id);
    const pid = m.parts[m.parts.length - 1];
    const part = stripped.parts.find((p) => p.id === pid);
    const o = ms.objOf(pid);
    const once = baseMatrix(part, cat.parts[part.part]).clone().premultiply(mechMatrix(m, m.restAngle));
    assertMatrixNear(o.group.matrix, once, 1e-9, `${m.id}/${pid}：初始姿态必须只施加一次 restAngle`);
    const boxes = partBoxes(part, cat.parts[part.part]);
    const restAabbs = transformBoxesToObbs(boxes, spec).map(obbToAabb);
    const shownAabbs = rotateBoxesByMech(boxes, m, m.restAngle);
    for (let i = 0; i < boxes.length; i++) {
      assert.ok(maxDiff(restAabbs[i], shownAabbs[i]) < 1e-6,
        `${m.id}/${pid} 第 ${i} 盒：显示姿态与校验姿态不一致`);
    }
  }
});

// ─────────────────────────────────────────────── 图纸 PDF / 照片对账 / 机关预览（同为姿态读取点）

/** 只有 restAngle 的机关夹具（3001 底板 + 3004 动件），不依赖 out/ 产物，也不建 WebGL。 */
const previewModel = (mechOver = {}) => ({
  format: 'brickbuild',
  version: '0.2',
  meta: { name: 'mechanism pose fixture' },
  steps: [{ n: 1 }, { n: 2 }],
  modules: [{ id: 'base', label: '底' }],
  parts: [
    { id: 'b1', color: 71, step: 1, module: 'base', part: '3001', at: [0, 0, 0], rot: 0 },
    { id: 'b2', color: 4, step: 2, module: 'base', part: '3004', at: [0, 3, 0], rot: 0 },
  ],
  mechanisms: [{
    id: 'wing', type: 'hinge', parts: ['b2'], pivot: [1, 3, 0], axis: [0, 1, 0],
    range: [-50, 50], restAngle: 40, ...mechOver,
  }],
});

/** 只装一个动件的最小图纸场景（pose 不需要 WebGL：与 probeBookletPoseCapability 同法）。 */
function bookletWithMech(mech) {
  const bk = new Booklet();
  bk.subMin = new Map();
  bk.mat = () => ({ solid: null, line: null });
  bk.objs = [{
    p: { id: 'b2', color: 4 },
    base: new THREE.Matrix4(),
    group: new THREE.Object3D(),
    localBox: new THREE.Box3(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 1, 1)),
    extras: [],
    mesh: {},
    mechs: [{ m: mech, lo: -50, hi: 50 }],
    sub: null,
  }];
  return bk;
}

test('[AstraPose-H] 图纸默认姿态走共享口径；可开合页显式给出的行程端点不被覆盖', () => {
  const mech = {
    id: 'wing', type: 'hinge', parts: ['b2'], pivot: [1, 3, 0], axis: [0, 1, 0],
    range: [-50, 50], restAngle: 40,
  };
  // 默认：图纸步骤页/封面/整机图必须画在 restAngle（= validate 的静态角），不是 range 下界
  const bk = bookletWithMech(mech);
  bk.pose({ show: () => true });
  assertMatrixNear(bk.objs[0].group.matrix, mechMatrix(mech, 40), 1e-9,
    '图纸默认姿态必须是 restAngle（旧实现退回 mm.lo=-50）');
  assert.ok(!bk.objs[0].group.matrix.equals(mechMatrix(mech, -50)), '不得再画在 range 下界');

  // 可开合设计页显式给出行程端点（booklet.js 的 `mech: { [m.id]: mm.hi }`）必须原样生效
  bk.pose({ show: () => true, mech: { wing: 50 } });
  assertMatrixNear(bk.objs[0].group.matrix, mechMatrix(mech, 50), 1e-9, '显式打开角必须原样生效');
  bk.pose({ show: () => true, mech: { wing: 0 } });
  assertMatrixNear(bk.objs[0].group.matrix, mechMatrix(mech, 0), 1e-9, '显式 0° 也是显式值，不能当缺失');

  // 旧模型（无 restAngle / default）：行为不变，仍是 range 下界
  const legacy = { id: 'wing', type: 'hinge', parts: ['b2'], pivot: [1, 3, 0], axis: [0, 1, 0], range: [-50, 50] };
  const bkLegacy = bookletWithMech(legacy);
  bkLegacy.pose({ show: () => true });
  assertMatrixNear(bkLegacy.objs[0].group.matrix, mechMatrix(legacy, -50), 1e-9, '旧模型必须保持 range 下界');
});

test('[AstraPose-I] 照片对账：闭合基准走共享口径，显式 mechValue/angle 与闭合态照片保持原语义', async (t) => {
  // 纯函数：只有 restAngle 的铰链，open 取「离闭合更远」的端点，half 取中点
  const m = previewModel().mechanisms[0];
  assert.deepEqual(mechanismShotPose(m, { state: 'open' }), { closedVal: 40, openVal: -50, value: -50 });
  assert.deepEqual(mechanismShotPose(m, { state: 'half' }), { closedVal: 40, openVal: -50, value: -5 });
  // 显式 default 优先（旧模型/手工指定闭合角的行为不变）
  assert.deepEqual(mechanismShotPose({ ...m, default: -20 }, { state: 'open' }), { closedVal: -20, openVal: 50, value: 50 });
  // 显式 mechValue / angle 永远优先
  assert.equal(mechanismShotPose(m, { state: 'open', mechValue: 12 }).value, 12);
  assert.equal(mechanismShotPose(m, { state: 'half', angle: -7 }).value, -7);
  // removable 仍是 0→1；无 range 的铰链仍按旧默认 [0, 90]
  assert.deepEqual(mechanismShotPose({ type: 'removable' }, { state: 'open' }), { closedVal: 0, openVal: 1, value: 1 });
  assert.deepEqual(mechanismShotPose({ type: 'hinge' }, { state: 'open' }), { closedVal: 0, openVal: 90, value: 90 });
  assert.deepEqual(mechanismShotPose(null, { state: 'open' }), { closedVal: 0, openVal: 0, value: 0 }, '非法机关定义不得变成 NaN');

  // 接线：真的走 prepareDiffPhotoItem（照片文件用 sharp 现场生成，不依赖外部素材）
  let sharp;
  try {
    sharp = (await import('sharp')).default;
  } catch {
    t.skip('缺少 sharp，跳过照片对账的接线断言（纯函数部分已覆盖）');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-pose-diff-'));
  try {
    const png = await sharp({
      create: { width: 64, height: 64, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } },
    }).composite([{
      input: { create: { width: 24, height: 24, channels: 4, background: { r: 200, g: 40, b: 40, alpha: 1 } } },
      left: 20, top: 20,
    }]).png().toBuffer();
    const files = ['open.png', 'half.png', 'closed.png', 'explicit.png', 'angle.png'];
    for (const f of files) fs.writeFileSync(path.join(dir, f), png);
    const model = previewModel();
    const prepare = (photo) => prepareDiffPhotoItem(photo, {
      model, cat, dir, includeMechanismStates: true,
    });

    const open = await prepare({ id: 'open', file: 'open.png', kind: 'mechanism', mechanism: 'wing', state: 'open', azimuth: 0, elevation: 5 });
    assert.equal(open.action, 'ready');
    assert.equal(open.prepared.row.mechValue, -50, 'open 必须相对 restAngle 取更远端点（旧实现是 +50）');
    assert.deepEqual(open.prepared.shotOpts.mech, { wing: -50 });

    const half = await prepare({ id: 'half', file: 'half.png', kind: 'mechanism', mechanism: 'wing', state: 'half', azimuth: 0, elevation: 5 });
    assert.equal(half.prepared.row.mechValue, -5, 'half 必须是 restAngle 与 open 的中点（旧实现是 0）');

    // 显式闭合态照片：不传 mech 覆盖，由查看器按模型默认姿态（restAngle）渲染
    const closed = await prepare({ id: 'closed', file: 'closed.png', kind: 'exterior', mechanism: 'wing', state: 'closed', azimuth: 0, elevation: 5 });
    assert.equal(closed.action, 'ready');
    assert.equal(closed.prepared.row.mechValue, undefined, '闭合态照片不得推导出姿态角');
    assert.equal(closed.prepared.shotOpts.mech, undefined, '闭合态照片必须渲染模型默认姿态');
    assert.equal(closed.prepared.shotModel, model, '闭合态照片不得换成机关子模型');

    const explicit = await prepare({ id: 'explicit', file: 'explicit.png', kind: 'mechanism', mechanism: 'wing', state: 'open', mechValue: 12, azimuth: 0, elevation: 5 });
    assert.equal(explicit.prepared.row.mechValue, 12, '照片显式 mechValue 必须优先');
    const angle = await prepare({ id: 'angle', file: 'angle.png', kind: 'mechanism', mechanism: 'wing', state: 'half', angle: -7, azimuth: 0, elevation: 5 });
    assert.equal(angle.prepared.row.mechValue, -7, '照片显式 angle 必须优先于 open/half 推导');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('[AstraPose-J] 机关预览：闭合取模型声明初始姿态，显式 default 优先，打开仍是远端端点', async () => {
  const m = previewModel().mechanisms[0];
  // 纯函数
  assert.deepEqual(mechanismPreviewAngles(m), { closedVal: 40, openVal: -50 });
  assert.deepEqual(mechanismPreviewAngles({ ...m, default: -20 }), { closedVal: -20, openVal: 50 });
  assert.deepEqual(mechanismPreviewAngles({ id: 'r', type: 'removable' }), { closedVal: 0, openVal: 1 });
  assert.deepEqual(mechanismPreviewAngles({ id: 'h', type: 'hinge' }), { closedVal: 0, openVal: 60 });
  assert.deepEqual(mechanismPreviewAngles(null), { closedVal: 0, openVal: 0 }, '非法机关定义不得抛错/变成 NaN');

  // 接线：真实渲染返回的 closedVal/openVal 必须与纯函数一致（noBrowser 走 CPU 渲染，离线可跑）
  const model = previewModel();
  const preview = await renderMechanismPreview(model, cat, model.mechanisms[0], { width: 128, noBrowser: true });
  assert.equal(preview.ok, true);
  assert.equal(preview.closedVal, 40, '预览闭合图必须画在 restAngle（旧实现是 0）');
  assert.equal(preview.openVal, -50, '预览打开图必须取离闭合更远的端点（旧实现是 +50）');
  assert.ok(preview.pngBuffer.length > 0);
});

// ─────────────────────────────────────────────── CPU 渲染（diff --no-browser / Chromium 回退路径）

/** 两个机关 + 一个静态子组件：wingL 用 restAngle，wingR 用 default，stat 只属于 subassemblies。 */
const cpuPoseModel = () => ({
  format: 'brickbuild',
  version: '0.2',
  meta: { name: 'cpu pose fixture' },
  steps: [{ n: 1 }, { n: 2 }, { n: 3 }],
  modules: [{ id: 'base', label: '底' }],
  parts: [
    { id: 'base', color: 71, step: 1, module: 'base', part: '3001', at: [0, 0, 0], rot: 0 },
    { id: 'wingL', color: 4, step: 2, module: 'base', part: '3004', at: [-3, 3, 0], rot: 0 },
    { id: 'wingR', color: 4, step: 3, module: 'base', part: '3004', at: [4, 3, 0], rot: 0 },
    { id: 'stat', color: 1, step: 2, module: 'base', part: '3005', at: [2, 6, 0], rot: 0 },
  ],
  mechanisms: [
    { id: 'wingL', type: 'hinge', parts: ['wingL'], pivot: [-2, 3, 0], axis: [0, 1, 0], range: [-50, 50], restAngle: 40 },
    { id: 'wingR', type: 'hinge', parts: ['wingR'], pivot: [5, 3, 0], axis: [0, 1, 0], range: [-50, 50], default: 30 },
  ],
  // 静态斜装子组件：CPU 路径本来就不应用它（旧行为），本轮补齐默认角时也不得开始二次旋转
  subassemblies: [{ id: 'tilt', parts: ['stat'], pivot: [2, 6, 0], axis: [1, 0, 0], restAngle: 25 }],
});

test('[AstraPose-K] CPU 渲染补齐未显式机关的默认姿态，显式 0 与静态子组件保持原语义', async (t) => {
  let sharp;
  try {
    sharp = (await import('sharp')).default;
  } catch {
    t.skip('缺少 sharp，CPU 渲染不可用');
    return;
  }
  const W = 128, H = 128;
  const shot = (model, params = {}) => createCpuRenderSession(model, cat).shot({ az: 0, el: 5, w: W, h: H, ...params });
  const raster = async (model) => {
    const proj = projectModelBoxesOrtho(model, cat, { az: 0, el: 5, roll: 0, w: W, h: H });
    return sharp(Buffer.from(proj.rgba.buffer, proj.rgba.byteOffset, proj.rgba.byteLength), {
      raw: { width: W, height: H, channels: 4 },
    }).png().toBuffer();
  };

  const model = cpuPoseModel();
  const snapshot = JSON.stringify(model);

  // ① 默认角：未传 mech 必须等于「显式写出全部初始角」，并且等于只施加一次的单次参考图
  const byDefault = await shot(model);
  assert.ok(byDefault.equals(await shot(model, { mech: { wingL: 40, wingR: 30 } })),
    '未传 mech 时必须按模型初始姿态渲染（旧实现把所有机关画在装配态）');
  assert.ok(byDefault.equals(await raster(resolveShotSubModel(model, cat, { mech: { wingL: 40, wingR: 30 } }))),
    '默认姿态必须只施加一次（二次旋转会与单次参考图不同）');

  // ② 空对象 / 字符串形式同样补齐：不能因为“传了 mech”就把其他机关留在 0°
  assert.ok(byDefault.equals(await shot(model, { mech: {} })), '空 mech 对象不得退回装配态');
  assert.ok(byDefault.equals(await shot(model, { mech: 'wingL:40' })), '字符串 mech 也必须补齐其他机关的默认角');

  // ③ 显式 0 优先：部分指定时其他机关仍走默认角
  const explicitZero = await shot(model, { mech: { wingL: 0 } });
  assert.ok(!explicitZero.equals(byDefault), '显式 0 必须与默认角 40 有区别（不得被默认角覆盖）');
  assert.ok(explicitZero.equals(await shot(model, { mech: { wingL: 0, wingR: 30 } })),
    '只显式指定 wingL=0 时，wingR 必须仍按默认 30');

  // ④ 输入不被修改；静态子组件保持 CPU 旧行为（不应用 subassemblies 的 restAngle，也不二次旋转）
  assert.equal(JSON.stringify(model), snapshot, '渲染不得修改输入模型');
  const subOnly = { ...cpuPoseModel(), mechanisms: [] };
  assert.ok((await shot(subOnly)).equals(await raster(subOnly)), 'CPU 不应用静态子组件 restAngle，行为必须保持原样');
});
