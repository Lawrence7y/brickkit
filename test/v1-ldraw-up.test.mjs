// P0-2：LDraw 导出必须与查看器姿态一致（六向 up × 四种 rot + 非零 at）。
//
// 真值来源：仓库自带的 LDraw 加载器（src/ldraw/loader.mjs）。查看器的烘焙几何与它共用
// 同一套换算（local = (x/20, -y/20, -z/20) + origin），所以「导出行用同一个 loader 解析
// 回来，是否等于查看器按 baseMatrix 摆出的世界几何」是闭环判据，不依赖任何手推矩阵。
//
// 旧实现的缺陷（本测试先红后绿）：
//   ① 完全忽略 up —— 侧装件导出后平躺；
//   ② 位置只按 rot 旋转了 ldrawOrigin，没有考虑 up 对本地偏移的旋转，
//      而且 +y 在 at[1]≠0 时也与查看器差出整数格。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { ldrawLine, mergeCatalogParts, partCenter, PLATE, ldrawExt, toLDraw } from '../src/core/core.js';
import { buildPartFromText } from '../src/ldraw/loader.mjs';
import { cat as viewerCat } from '../src/viewer/geom.js';

const ext = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts;
const curated = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts;
const cat = mergeCatalogParts(ext, curated);

const resolve = (name) => {
  for (const d of ['catalog/ldraw/parts', 'catalog/ldraw/p']) {
    const p = `${d}/${name}`;
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
  }
  return null;
};
const groupsOf = (text) => buildPartFromText(text, { resolve, color: 4, origin: [0, 0, 0], fileName: 'probe.ldr' }).groups;
const boxOf = (groups) => {
  let b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (const arr of Object.values(groups)) for (let i = 0; i < arr.length; i += 3) {
    b = [Math.min(b[0], arr[i]), Math.min(b[1], arr[i + 1]), Math.min(b[2], arr[i + 2]),
      Math.max(b[3], arr[i]), Math.max(b[4], arr[i + 1]), Math.max(b[5], arr[i + 2])];
  }
  return b;
};
const near = (a, b, tol = 1e-3) => Math.abs(a - b) <= tol;
const boxNear = (a, b, tol = 1e-3) => a.every((v, i) => near(v, b[i], tol));

/** 查看器侧的世界 bbox（本地几何来自同一个 loader，再用 baseMatrix 的四元数摆到世界）
 *
 *  注意 loader 的 `origin` 是**加**在换算结果上的，而零件 .dat 自身几何在 y∈[-h*0.4, +0.2]：
 *  也就是说 .dat 的原点位于「底面中心」上方 h*0.4。查看器的世界原点在 `at` 的格点（底面），
 *  所以把 .dat 几何摆进查看器世界时，要先把这段偏移加回去（等价于 origin=[0,h,0]）。 */
async function viewerBox(p, def) {
  const THREE = await import('three');
  const Y = new THREE.Vector3(0, 1, 0), X = new THREE.Vector3(1, 0, 0), Z = new THREE.Vector3(0, 0, 1);
  const UP_QUAT = {
    '+y': new THREE.Quaternion(),
    '-y': new THREE.Quaternion().setFromAxisAngle(X, Math.PI),
    '+z': new THREE.Quaternion().setFromAxisAngle(X, Math.PI / 2),
    '-z': new THREE.Quaternion().setFromAxisAngle(X, -Math.PI / 2),
    '+x': new THREE.Quaternion().setFromAxisAngle(Z, -Math.PI / 2),
    '-x': new THREE.Quaternion().setFromAxisAngle(Z, Math.PI / 2),
  };
  const q = new THREE.Quaternion().setFromAxisAngle(Y, ((p.rot || 0) * Math.PI) / 180);
  if (p.up && UP_QUAT[p.up]) q.premultiply(UP_QUAT[p.up]);
  const c = partCenter(p, def);
  const o = def.ldrawOrigin || [0, def.h, 0];
  // .dat 几何（底面中心为原点）→ 查看器本地几何（at 格点的底面为原点）
  const local = boxOf(groupsOf(`1 ${p.color} 0 0 0 1 0 0 0 1 0 0 0 1 ${p.part}.dat`));
  const localOrigin = [o[0], o[1] * PLATE, o[2]];
  const pts = [];
  for (const x of [local[0], local[3]]) for (const y of [local[1], local[4]]) for (const z of [local[2], local[5]]) {
    const v = new THREE.Vector3(x + localOrigin[0], y + localOrigin[1], z + localOrigin[2])
      .applyQuaternion(q).add(new THREE.Vector3(c[0], c[1] * PLATE, c[2]));
    pts.push(v.toArray());
  }
  return [Math.min(...pts.map((v) => v[0])), Math.min(...pts.map((v) => v[1])), Math.min(...pts.map((v) => v[2])),
    Math.max(...pts.map((v) => v[0])), Math.max(...pts.map((v) => v[1])), Math.max(...pts.map((v) => v[2]))];
}

const PARTS = ['3001', '3024', '3005', '3062b', '4070'];   // 含非对称件与圆件
const UPS = ['+y', '-y', '+z', '-z', '+x', '-x'];
const ROTS = [0, 90, 180, 270];

test('P0-2 +y 基准不回归：at 非零时导出行与查看器一致', async () => {
  for (const part of PARTS) {
    for (const at of [[0, 0, 0], [3, 5, 7], [-2, 1, 4]]) {
      const p = { id: 't', part, color: 4, at, rot: 0, up: '+y' };
      const want = await viewerBox(p, cat[part]);
      const got = boxOf(groupsOf(ldrawLine(p, cat[part])));
      assert.ok(boxNear(got, want), `${part} at ${JSON.stringify(at)}：导出 ${JSON.stringify(got.map((v) => +v.toFixed(2)))} ≠ 查看器 ${JSON.stringify(want.map((v) => +v.toFixed(2)))}`);
    }
  }
});

test('P0-2 六向 up × 四种 rot：导出行与查看器世界几何重合', async () => {
  for (const part of PARTS) {
    for (const up of UPS) {
      for (const rot of ROTS) {
        const p = { id: 't', part, color: 4, at: [1, 2, 3], rot, up };
        const want = await viewerBox(p, cat[part]);
        const got = boxOf(groupsOf(ldrawLine(p, cat[part])));
        assert.ok(boxNear(got, want), `${part} up=${up} rot=${rot}：导出 ${JSON.stringify(got.map((v) => +v.toFixed(2)))} ≠ 查看器 ${JSON.stringify(want.map((v) => +v.toFixed(2)))}`);
      }
    }
  }
});

test('P0-2 旋转矩阵：正交、det=+1、up 与 rot 组合后方向正确', async () => {
  for (const up of UPS) {
    for (const rot of ROTS) {
      const line = ldrawLine({ id: 't', part: '3001', color: 4, at: [0, 0, 0], rot, up }, cat['3001']);
      const m = line.split(/\s+/).slice(5, 14).map(Number);
      const M = [[m[0], m[1], m[2]], [m[3], m[4], m[5]], [m[6], m[7], m[8]]];
      for (const v of m) assert.ok(Number.isFinite(v), `${up}/${rot} 矩阵含非有限值`);
      const MtM = [0, 1, 2].map((r) => [0, 1, 2].map((c) => [0, 1, 2].reduce((s, k) => s + M[k][r] * M[k][c], 0)));
      assert.deepEqual(MtM.map((r) => r.map((v) => Math.round(v))), [[1, 0, 0], [0, 1, 0], [0, 0, 1]], `${up}/${rot} 不正交`);
      const det = M[0][0] * (M[1][1] * M[2][2] - M[1][2] * M[2][1]) - M[0][1] * (M[1][0] * M[2][2] - M[1][2] * M[2][0]) + M[0][2] * (M[1][0] * M[2][1] - M[1][1] * M[2][0]);
      assert.equal(Math.round(det), 1, `${up}/${rot} det=${det}（不允许镜像）`);
    }
  }
});

test('P0-2 非对称件的实际朝向：2×4 砖的 4×2 占格随 up 改变', async () => {
  const def = cat['3001'];
  // 用导出行（而非查看器）判断实际朝向：侧装时 4 格长边必须离开水平面
  const span = async (up) => {
    const b = boxOf(groupsOf(ldrawLine({ id: 't', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up }, def)));
    // loader 框架：x 格、y 格、z 格
    return [ +(b[3] - b[0]).toFixed(3), +(b[4] - b[1]).toFixed(3), +(b[5] - b[2]).toFixed(3) ];
  };
  assert.deepEqual(await span('+y'), [4, 1.4, 2], '+y：4 格长 × 1.4 格高 × 2 格深');
  assert.deepEqual(await span('+z'), [4, 2, 1.4], '+z：4 格长 × 2 格深（高度转到 z）× 1.4 格厚（厚度转到 y）');
  assert.deepEqual(await span('+x'), [1.4, 4, 2], '+x：1.4 格厚 → x，4 格长 → y（高度转到 x），2 格深 → z');
});

test('P0-2 导出入口：LDraw 与 MPD 都走同一套姿态', async () => {
  const model = {
    format: 'brickbuild', version: '0.2', meta: { name: 'snot-export' },
    parts: [
      { id: 'a', part: '3001', color: 4, at: [0, 0, 0], step: 1 },
      { id: 'b', part: '3024', color: 4, at: [5, 0, 0], up: '+z', step: 2 },
    ],
  };
  const catWrap = { parts: cat, colors: JSON.parse(fs.readFileSync('catalog/colors.json', 'utf8')).colors };
  const text = toLDraw(model, catWrap);
  assert.equal(ldrawExt(model), '.ldr');
  const lines = text.split(/\r?\n/).filter((l) => l.startsWith('1 '));
  assert.equal(lines.length, 2);
  const gotB = boxOf(groupsOf(lines[1]));
  const wantB = await viewerBox(model.parts[1], cat['3024']);
  assert.ok(boxNear(gotB, wantB), `MPD/LDR 中的侧装件与查看器不一致：${JSON.stringify(gotB)} vs ${JSON.stringify(wantB)}`);
});

test('P0-2 查看器与引擎共用同一份目录：合并后的 3001 定义一致', () => {
  assert.deepEqual(viewerCat.parts['3001'].size, cat['3001'].size);
  assert.deepEqual(viewerCat.parts['3001'].ldrawOrigin, cat['3001'].ldrawOrigin);
});
