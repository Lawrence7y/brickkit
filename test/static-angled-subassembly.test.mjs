import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  subassemblyRotationMatrix,
  rotatePointAboutPivot,
  transformBoxesToObbs,
  collectAngledSubassemblies,
  buildPartToRestMap,
  ldrawRestTransform,
  applyRestAngleToLdrawLine,
} from '../src/core/geom/angled-subassembly.js';
import {
  restPosePartsCollide,
  checkAngledSubassemblyClearance,
} from '../src/core/collision/sweep.js';
import {
  validate,
  toLDraw,
  partBoxes,
  mergeCatalogParts,
} from '../src/core/core.js';

const curated = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts;
const ext = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts;
const cat = {
  parts: mergeCatalogParts(ext, curated),
  colors: JSON.parse(fs.readFileSync('catalog/colors.json', 'utf8')).colors,
};

function det3(m) {
  return (
    m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
    - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
    + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
  );
}

function matMul3(a, b) {
  return [0, 1, 2].map((r) => [0, 1, 2].map((c) => a[r][0] * b[0][c] + a[r][1] * b[1][c] + a[r][2] * b[2][c]));
}

function transpose3(m) {
  return [0, 1, 2].map((r) => [0, 1, 2].map((c) => m[c][r]));
}

test('M12 几何核：旋转矩阵正交性 det=+1、R^T R=I 与枢轴不变性', () => {
  for (const deg of [22.5, 30, -37.5, 45]) {
    const R = subassemblyRotationMatrix([0, 0, 1], deg);
    assert.ok(R);
    assert.ok(Math.abs(det3(R) - 1) < 1e-12, `det=${det3(R)} 应为 +1`);
    const RtR = matMul3(transpose3(R), R);
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        assert.ok(Math.abs(RtR[r][c] - (r === c ? 1 : 0)) < 1e-12, `R^T R[${r}][${c}]=${RtR[r][c]}`);
      }
    }
    const pivot = [2, 3.5, 1];
    assert.deepEqual(rotatePointAboutPivot(pivot, [0, 0, 1], deg, pivot), pivot, '枢轴点自身旋转必须保持不变');
  }

  // 验证 restAngle=0 / 缺省时不收集
  const m0 = {
    subassemblies: [
      { id: 's0', parts: ['p1'], pivot: [0, 0, 0], axis: [0, 0, 1], restAngle: 0 },
      { id: 'sNone', parts: ['p2'], pivot: [0, 0, 0], axis: [0, 0, 1] },
      { id: 'sActive', parts: ['p3'], pivot: [0, 0, 0], axis: [0, 0, 1], restAngle: 22.5 },
    ],
  };
  const specs = collectAngledSubassemblies(m0);
  assert.equal(specs.length, 1);
  assert.equal(specs[0].id, 'sActive');
  const map = buildPartToRestMap(m0);
  assert.equal(map.has('p1'), false);
  assert.equal(map.has('p2'), false);
  assert.equal(map.get('p3')?.restAngle, 22.5);
});

test('M12 OBB 净空与穿模：30° 斜翼避开 AABB 假阳性空隙、准确抓出斜向实体碰撞', () => {
  // 机翼 w1 (3020: 4x2x1) 位于 x∈[2,6), y∈[3,4), z∈[0,2)，绕 pivot=[2, 3.5, 1] 沿 +z 转 +30° 上翘
  // 上翘后，w1 在 x=5..6 处底部 y 已抬高到 3.5 + 3*sin(30°)/0.4 - 0.5*cos(30°) ≈ 6.8 片以上，
  // 但其世界外接 AABB 覆盖 x∈[1.7, 5.7], y∈[2.9, 9.6]。
  const baseModel = (extraPart) => ({
    format: 'brickbuild',
    version: '1.0',
    meta: { name: 'angled-wing', front: '+z' },
    steps: [{ n: 1 }, { n: 2 }],
    modules: [{ id: 'body', label: '机身' }],
    parts: [
      { id: 'f0', part: '3001', color: 71, at: [0, 0, 0], step: 1, module: 'body' },
      extraPart,
      { id: 'w1', part: '3020', color: 15, at: [2, 3, 0], step: 2, module: 'body' },
    ],
    subassemblies: [
      { id: 'wing_r', parts: ['w1'], pivot: [2, 3.5, 1], axis: [0, 0, 1], restAngle: 30 },
    ],
  });

  // 1) AABB 假阳性测试：在 [5, 3, 0] 放 1×1 砖 (x∈[5,6), y∈[3,6))。
  //    在未旋转位或用斜翼外接 AABB 都会相撞，但 30° 真实 OBB 下方净空充足 → 不应报穿模！
  const clearModel = baseModel({ id: 'f_clear', part: '3005', color: 4, at: [5, 3, 0], step: 1, module: 'body' });
  assert.deepEqual(checkAngledSubassemblyClearance(clearModel, cat), []);
  const vClear = validate(clearModel, cat);
  assert.equal(vClear.errors.some((e) => e.code === 'overlap'), false, `30° 真实 OBB 有净空，不应误报 overlap: ${JSON.stringify(vClear.errors)}`);

  // 2) 真实穿模测试：在 [4, 6, 0] 放 1×1 砖 (x∈[4,5), y∈[6,9))。
  //    未旋转时 w1 在 y∈[3,4) 完全碰不到它；但上翘 30° 后翼体正穿过 y≈6.4..7.4 → 必须报穿模！
  const hitModel = baseModel({ id: 'f_hit', part: '3005', color: 4, at: [4, 6, 0], step: 1, module: 'body' });
  const hits = checkAngledSubassemblyClearance(hitModel, cat);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].a, 'f_hit');
  assert.equal(hits[0].b, 'w1');
  const vHit = validate(hitModel, cat);
  assert.ok(vHit.errors.some((e) => e.code === 'overlap' && e.parts.includes('w1') && e.parts.includes('f_hit')),
    `30° 斜翼穿进 f_hit 必须被 validate 检出 overlap，实际: ${JSON.stringify(vHit.errors)}`);

  // 3) 22.5° 直接调用 restPosePartsCollide 对比未旋转 vs 22.5°
  const wPart = { id: 'w1', part: '3020', color: 15, at: [2, 3, 0], step: 2 };
  const blk = { id: 'blk', part: '3005', color: 4, at: [5, 5, 0], step: 1 };
  const spec225 = { id: 'w', type: 'subassembly', parts: ['w1'], pivot: [2, 3.5, 1], axis: [0, 0, 1], restAngle: 22.5 };
  assert.ok(restPosePartsCollide(
    wPart, cat.parts['3020'], partBoxes(wPart, cat.parts['3020']), spec225,
    blk, cat.parts['3005'], partBoxes(blk, cat.parts['3005']), null,
  ), '22.5° 上翘翼在 x=5..6 高度 y≈6.5 片，必须撞上 y∈[5,8) 挡块');
});

test('M12 LDraw 导出：非 90° 斜装子组件导出正交 3×3 矩阵（det=+1、R^T R=I）与枢轴不变性，普通件保持标准矩阵', () => {
  const model = {
    format: 'brickbuild',
    version: '1.0',
    meta: { name: 'angled-ldraw', front: '+z' },
    steps: [{ n: 1 }, { n: 2 }],
    parts: [
      { id: 'base', part: '3001', color: 71, at: [0, 0, 0], step: 1 },
      // 3022 的 LDraw 原点在顶面中心 [2, 4, 1]，与 pivot=[2, 4, 1] 重合（导出坐标严格不变）
      { id: 'hub', part: '3022', color: 4, at: [1, 3, 0], step: 2 },
      // 偏离枢轴的斜翼：at=[2, 3, 0]
      { id: 'wing', part: '3020', color: 15, at: [2, 3, 0], step: 2 },
    ],
    subassemblies: [
      { id: 'tilt', parts: ['hub', 'wing'], pivot: [2, 4, 1], axis: [0, 0, 1], restAngle: 22.5 },
    ],
  };

  const ldr = toLDraw(model, cat);
  const lines = ldr.split('\n').filter((l) => l.startsWith('1 '));
  assert.equal(lines.length, 3);

  // 普通底座件保持标准单位阵
  assert.match(lines[0], / 1 0 0 0 1 0 0 0 1 3001\.dat$/);

  // 枢轴重合件坐标严格不变，仅矩阵旋转 22.5°
  const modelZero = { ...model, subassemblies: [{ ...model.subassemblies[0], restAngle: 0 }] };
  const ldrZero = toLDraw(modelZero, cat);
  const zeroLines = ldrZero.split('\n').filter((l) => l.startsWith('1 '));
  const hub0 = zeroLines[1].split(/\s+/);
  const hubTilt = lines[1].split(/\s+/);
  assert.equal(hubTilt[2], hub0[2]);
  assert.equal(hubTilt[3], hub0[3]);
  assert.equal(hubTilt[4], hub0[4]);

  // 斜翼矩阵：非整数、正交、det = +1
  const tok = lines[2].split(/\s+/);
  const M = [
    [Number(tok[5]), Number(tok[6]), Number(tok[7])],
    [Number(tok[8]), Number(tok[9]), Number(tok[10])],
    [Number(tok[11]), Number(tok[12]), Number(tok[13])],
  ];
  assert.ok(Math.abs(M[0][0] - Math.cos((22.5 * Math.PI) / 180)) < 0.002);
  assert.ok(Math.abs(det3(M) - 1) < 0.003, `导出矩阵 det=${det3(M)} 应≈+1`);
  const MtM = matMul3(transpose3(M), M);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      assert.ok(Math.abs(MtM[r][c] - (r === c ? 1 : 0)) < 0.003, `导出矩阵正交性误差 [${r}][${c}]=${MtM[r][c]}`);
    }
  }

  // 直接验证 applyRestAngleToLdrawLine 与 ldrawRestTransform
  const xf = ldrawRestTransform(model.subassemblies[0]);
  assert.ok(xf);
  assert.equal(applyRestAngleToLdrawLine(zeroLines[2], model.subassemblies[0]), lines[2]);
});

test('M12 正交模型零回归：restAngle=0 或缺省时 validate 与 toLDraw 逐字一致', () => {
  const cottage = JSON.parse(fs.readFileSync('examples/cottage.brick.json', 'utf8'));
  const vBase = validate(cottage, cat);
  const lBase = toLDraw(cottage, cat);

  const cottageZeroSub = {
    ...cottage,
    subassemblies: [
      { id: 'noop', parts: [cottage.parts[0].id], pivot: [0, 0, 0], axis: [0, 0, 1], restAngle: 0 },
    ],
  };
  const vZero = validate(cottageZeroSub, cat);
  const lZero = toLDraw(cottageZeroSub, cat);
  assert.deepEqual(vZero.errors, vBase.errors);
  assert.deepEqual(vZero.warnings, vBase.warnings);
  assert.equal(lZero, lBase);
});
