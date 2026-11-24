// P17-D 回归：`src/ldraw/ldraw.js` 的 `ANTISTUD_PRIMITIVES` 必须覆盖带壁缺口的反孔圆管变体。
//
// 问题根因（P16 核验遗留局限 1）：
//   旧集合只有 `stud3/stud3a/stud4/stud4a`，漏掉官方 `stud4f1w.dat` / `stud4f2w.dat`
//   等「带壁缺口」变体。后果不是报错，而是**静默丢底孔**——
//   `28324` 引用 `stud4f1w.dat`、`22889` 引用 `stud4f2w.dat`，
//   重跑 `tools/gen-parts-catalog.mjs` 时这些底管不会被 `connectorInstancesFromText` 分类成
//   antistud，于是 `antistudCells` 从实测值退化成空数组/默认满格，发动机舱与倒斜面侧围的
//   真实底孔就没了。
//
// 本文件守护三件事：
//   ① 白名单同时含「必须收」的带缺口变体与「绝不能收」的顶凸点图元；
//   ② 直接用官方 .dat 解析，实测出的底孔**实例**确实来自这些变体；
//   ③ 按 `tools/gen-parts-catalog.mjs` 的格点展开口径复算，22889 = 8 格，与已落盘目录逐格一致。
//
// 单位口径（与 P16 各文件一致）：`antistudCells` 第三位 ly = 片（管口离零件底面）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  connectorInstancesFromText,
  ANTISTUD_PRIMITIVES,
  STUD_PRIMITIVES,
  bboxFromText,
  refCandidates,
  safeJoin,
} from '../src/ldraw/ldraw.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIB = path.join(ROOT, 'catalog', 'ldraw');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

/** 与 catalog 生成器同口径的库解析器：按候选路径依次找 .dat。 */
function readLib(ref) {
  for (const c of refCandidates(ref)) {
    const p = safeJoin(LIB, c);
    if (p && fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
  }
  return null;
}

const partText = (id) => fs.readFileSync(path.join(LIB, 'parts', `${id}.dat`), 'utf8');

/** 反孔实例：白名单命中且管口朝下（yUp < -0.7，与生成器分类判据一致）。 */
const antistudsOf = (id) =>
  connectorInstancesFromText(partText(id), readLib).filter(
    (c) => ANTISTUD_PRIMITIVES.has(c.prim) && c.yUp < -0.7
  );

// ─────────────────────────── ① 白名单内容 ───────────────────────────

test('P17-D ⑴ 白名单收录带壁缺口反孔变体，且不含顶凸点图元', () => {
  // 这两件是本轮修复的直接触发者：28324 → stud4f1w，22889 → stud4f2w
  assert.ok(ANTISTUD_PRIMITIVES.has('stud4f1w.dat'), 'stud4f1w.dat（28324 底盘底管）必须在反孔白名单');
  assert.ok(ANTISTUD_PRIMITIVES.has('stud4f2w.dat'), 'stud4f2w.dat（22889 倒斜面底管）必须在反孔白名单');

  // 官方还有同族带缺口/开口变体，真实出现在 parts/ 的引用里
  for (const prim of ['stud4o.dat', 'stud4od.dat', 'stud18a.dat']) {
    assert.ok(ANTISTUD_PRIMITIVES.has(prim), `${prim} 是被真实引用的反孔变体，必须收录`);
  }

  // 原有四件不能丢（旧回归）
  for (const prim of ['stud3.dat', 'stud3a.dat', 'stud4.dat', 'stud4a.dat']) {
    assert.ok(ANTISTUD_PRIMITIVES.has(prim), `原有的 ${prim} 不能从白名单里消失`);
  }

  // 顶凸点图元绝不能进反孔集合，否则所有砖的顶面都会被误判成底孔
  for (const prim of ['stud.dat', 'stud2.dat', 'stud2a.dat', 'studa.dat']) {
    assert.equal(ANTISTUD_PRIMITIVES.has(prim), false, `${prim} 是顶凸点，绝不能进 ANTISTUD_PRIMITIVES`);
    assert.ok(STUD_PRIMITIVES.has(prim), `${prim} 应留在 STUD_PRIMITIVES`);
  }

  // 两个集合必须互斥：同一图元不能既算顶凸点又算底孔
  const both = [...ANTISTUD_PRIMITIVES].filter((p) => STUD_PRIMITIVES.has(p));
  assert.deepEqual(both, [], `顶凸点与反孔集合不能有交集，实际交集：${JSON.stringify(both)}`);
});

test('P17-D ⑵ 白名单里的每个反孔变体在官方库中真实存在', () => {
  // 防止把拼错/臆造的文件名塞进白名单（会永久失效却看不出来）
  for (const prim of ANTISTUD_PRIMITIVES) {
    const found = [...refCandidates(prim)].some((c) => {
      const p = safeJoin(LIB, c);
      return p && fs.existsSync(p);
    });
    assert.ok(found, `白名单里的 ${prim} 在 catalog/ldraw 下找不到对应文件，疑似拼写错误`);
  }
});

// ─────────────────── ② 实测：变体确实被解析成底孔实例 ───────────────────

test('P17-D ⑶ 28324 的 stud4f1w 实例被正确分类为朝下反孔', () => {
  const anti = antistudsOf('28324');
  const prims = new Set(anti.map((c) => c.prim));

  // 修复前 stud4f1w 不在白名单 → 这 2 个实例完全不会出现在结果里
  assert.ok(prims.has('stud4f1w.dat'), '28324 的 stud4f1w.dat 实例必须被识别为反孔');
  assert.ok(prims.has('stud4.dat'), '28324 的 stud4.dat 实例应被识别');
  assert.ok(prims.has('stud4a.dat'), '28324 的 stud4a.dat 实例应被识别');

  // 修复直接带来的增量：stud4f1w 两个实例（x = ±80 LDU，底盘前后端）
  const f1w = anti.filter((c) => c.prim === 'stud4f1w.dat');
  assert.equal(f1w.length, 2, `28324 实测 2 个 stud4f1w 实例（前后各一），实际 ${f1w.length}`);
  for (const c of f1w) {
    assert.ok(c.yUp < -0.7, `stud4f1w 必须朝下（yUp=${c.yUp}）`);
    assert.equal(Math.abs(c.pos[0]), 80, `stud4f1w 应位于 x=±80 LDU，实际 ${c.pos[0]}`);
    assert.equal(c.pos[2], 0, `stud4f1w 应在中列 z=0，实际 ${c.pos[2]}`);
  }

  // 28324 顶凸点 40 颗（三档 ly），与 P16 实测一致——底孔修复不得影响顶面
  const top = connectorInstancesFromText(partText('28324'), readLib).filter(
    (c) => STUD_PRIMITIVES.has(c.prim) && c.yUp > 0.7
  );
  assert.equal(top.length, 40, `28324 顶凸点应为 40，实际 ${top.length}`);
});

test('P17-D ⑷ 22889 的 stud4f2w 实例被正确分类，且展开成 8 格底孔', () => {
  const anti = antistudsOf('22889');
  assert.equal(anti.length, 3, `22889 实测 3 个 stud4f2w 实例（沿长向均布），实际 ${anti.length}`);
  assert.deepEqual(
    [...new Set(anti.map((c) => c.prim))],
    ['stud4f2w.dat'],
    '22889 的反孔实例应全部来自 stud4f2w.dat'
  );
  for (const c of anti) {
    assert.ok(c.yUp < -0.7, `stud4f2w 必须朝下（yUp=${c.yUp}）`);
    assert.equal(c.pos[0], 0, `22889 的底管在中列 x=0，实际 ${c.pos[0]}`);
  }

  // 按生成器口径做格点展开：每个管落在格心 → 单格；落在半格边界 → 展开 2×2
  const cat = readJson('catalog/parts.json').parts['22889'];
  const [sx, sz] = cat.size;
  const bb = bboxFromText(partText('22889'), readLib);
  const cells = new Set();
  for (const c of anti) {
    const fi = (c.pos[0] - bb.min[0]) / 20 - 0.5;
    const fk = (bb.max[2] - c.pos[2]) / 20 - 0.5;
    const ni = Math.round(fi);
    const nk = Math.round(fk);
    const iCells = Math.abs(fi - ni) <= 0.35 ? [ni] : [Math.floor(fi), Math.floor(fi) + 1];
    const kCells = Math.abs(fk - nk) <= 0.35 ? [nk] : [Math.floor(fk), Math.floor(fk) + 1];
    for (const i of iCells) {
      for (const k of kCells) if (i >= 0 && i < sx && k >= 0 && k < sz) cells.add(`${i},${k}`);
    }
  }

  assert.equal(cells.size, 8, `22889 展开后应为 8 格底孔（沿长向 4 格 × 2 列），实际 ${cells.size}`);

  // 与已落盘目录逐格一致（不是只比数量）
  const catalogCells = new Set((cat.antistudCells || []).map(([i, k]) => `${i},${k}`));
  assert.equal(catalogCells.size, 8, `catalog/parts.json 里 22889 应为 8 格，实际 ${catalogCells.size}`);
  assert.deepEqual(
    [...cells].sort(),
    [...catalogCells].sort(),
    '解析出的 22889 底孔格位必须与 catalog/parts.json 完全一致'
  );
  assert.equal(cat.antistudSource, 'measured', '22889 底孔来源应为官方 .dat 实测');
});
