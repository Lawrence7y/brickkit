import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validate, partBoxes, unionBox, partConnectors, partsConnected } from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';
import {
  SEAM_CORE_DEFAULTS,
  touchingSeamPairs,
  localHopsInWindow,
  seamDisconnected,
  verticalThroughSeams,
} from '../src/core/audit/seam-core.js';
import { auditStructure } from '../src/core/audit/structure-audit.js';
import { analyzeSeamContinuity } from '../src/core/convert/seam-symmetry.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CAT = readJSON('catalog/parts.json');

function detachedKeySetFromValidate(vResult) {
  return new Set(
    vResult.warnings
      .filter((w) => w.code === 'seam-disconnected')
      .map((w) => {
        const m = w.msg.match(/\s([xz])=([-0-9.]+)\s处/);
        const axis = m ? m[1] : '?';
        const coord = m ? Number(m[2]).toFixed(3) : '?';
        return `${[...w.parts].sort().join('|')}|${axis}|${coord}`;
      })
  );
}

function detachedKeySetFromAnalyze(seam) {
  return new Set(
    seam.detachedPairs.map((d) => `${[d.a, d.b].sort().join('|')}|${d.seamAxis}|${Number(d.seamCoord).toFixed(3)}`)
  );
}

function throughKeySetFromValidate(vResult) {
  return new Set(
    vResult.warnings
      .filter((w) => w.code === 'vertical-through-seam')
      .map((w) => {
        const m = w.msg.match(/^([xz])=([-0-9.]+)\s+处存在\s+[-0-9.]+\s+片高（y\s+([-0-9.]+)\.\.([-0-9.]+)）/);
        assert.ok(m, `无法解析 vertical-through-seam 文案: ${w.msg}`);
        return `${m[1]}|${Number(m[2]).toFixed(2)}|${Number(m[3]).toFixed(2)}|${Number(m[4]).toFixed(2)}`;
      })
  );
}

function throughKeySetFromAnalyze(seam) {
  return new Set(
    seam.throughSeams.map((s) => `${s.axis}|${Number(s.coord).toFixed(2)}|${Number(s.y0).toFixed(2)}|${Number(s.y1).toFixed(2)}`)
  );
}

test('seam-core.js：纯 JS 约束与默认阈值常量校验', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/core/audit/seam-core.js'), 'utf8');
  assert.doesNotMatch(src, /node:fs|require\(['"]fs['"]\)|document\.|window\.|fetch\(/,
    'seam-core.js 必须保持纯 JS，禁止 fs / DOM / network');
  assert.deepEqual(SEAM_CORE_DEFAULTS, {
    window: 6,
    gap: 0.05,
    minOverlap: 0.5,
    throughRun: 6,
  });
});

test('SNOT 侧挂跨缝跳数：侧凸点砖 + 跨缝侧甲板通过 localHopsInWindow(2 跳) 消除误报，无跨缝板时两侧同步检出', () => {
  // 基座 2×4 砖 + 上方两颗背靠背/并排 11211 侧凸点砖（z=0..1 与 z=1..2，接缝在 z=1）
  // 使用两个独立柱子支撑 S1/S2 使其在地面以上（y=13..16）且不靠下方砖直接连通：
  const buildSnotSeam = (withCrossCladding) => {
    const b = createBuilder({ catalog: CAT });
    b.add('3958', 0, { at: [0, 0, 0], step: 1 }); // 6×6 底板
    for (let i = 0; i < 4; i++) {
      b.add('3005', 4, { at: [0, 1 + i * 3, 0], step: 2 + i });
      b.add('3005', 14, { at: [1, 1 + i * 3, 0], step: 2 + i });
    }
    // 两侧立柱顶部各承托一块 1×1 侧凸点砖 87087（+z 方向有侧凸点，或者朝 +x/-x 方向）
    // 改为沿 x=1 接缝：sL 在 x=[0,1), z=[0,1), y=[13,16)；sR 在 x=[1,2), z=[0,1), y=[13,16)
    // 两颗 87087 侧凸点均朝 +z（rot=0），因此侧凸点落在 z=1 面。
    const sL = b.add('87087', 4, { at: [0, 13, 0], rot: 0, step: 6 });
    b.add('87087', 14, { at: [1, 13, 0], rot: 0, step: 6 });
    if (withCrossCladding) {
      // 在 +z 侧贴一块 1×2 板 3023（up: '+z', snot: 0）同时扣住 sL 和 sR 的侧凸点，横跨 x=1
      b.add('3023', 15, { on: sL.id, stud: 1, rot: 0, step: 7 });
    }
    b.assert();
    return b.model();
  };

  const unbridged = buildSnotSeam(false);
  const vUn = validate(unbridged, CAT, { seamAudit: true });
  const sUn = analyzeSeamContinuity(unbridged, CAT);
  assert.deepEqual(detachedKeySetFromValidate(vUn), detachedKeySetFromAnalyze(sUn));
  assert.ok(sUn.detachedPairs.length >= 1, '无跨缝侧甲板时 sL/sR 应检出断连');
  assert.equal(sUn.detachedPairs[0].localPathHops, null);
  for (const w of vUn.warnings.filter((w) => w.code === 'seam-disconnected')) {
    assert.ok(Object.hasOwn(w, 'localPathHops'), 'validate warning 必须携带 localPathHops 字段');
    assert.equal(w.localPathHops, null);
  }

  const bridged = buildSnotSeam(true);
  const vBr = validate(bridged, CAT, { seamAudit: true });
  const sBr = analyzeSeamContinuity(bridged, CAT);
  assert.deepEqual(detachedKeySetFromValidate(vBr), detachedKeySetFromAnalyze(sBr));
  assert.equal(sBr.detachedPairs.length, 0, 'SNOT 侧挂板横跨 x=1 扣住两颗 87087 后不得再报断连');

  // 直接验证 localHopsInWindow 对 SNOT 边返回 2 跳
  const entries = bridged.parts.map((p) => ({ id: p.id, box: unionBox(partBoxes(p, CAT.parts[p.part])) }));
  const adj = new Map(bridged.parts.map((p) => [p.id, new Set()]));
  const conn = new Map(bridged.parts.map((p) => [p.id, partConnectors(p, CAT.parts[p.part])]));
  for (let i = 0; i < bridged.parts.length; i++) {
    for (let j = i + 1; j < bridged.parts.length; j++) {
      const a = bridged.parts[i], b = bridged.parts[j];
      if (partsConnected(a, CAT.parts[a.part], b, CAT.parts[b.part], conn.get(a.id), conn.get(b.id))) {
        adj.get(a.id).add(b.id);
        adj.get(b.id).add(a.id);
      }
    }
  }
  const sLId = bridged.parts.find((p) => p.part === '87087' && p.at[0] === 0).id;
  const sRId = bridged.parts.find((p) => p.part === '87087' && p.at[0] === 1).id;
  assert.equal(localHopsInWindow(entries, adj, sLId, sRId, 7, 22), 2, 'SNOT 跨缝板应构成 2 跳连接');
});

test('>=6 片竖直通缝阈值统一（<6 片不报、>=6 片两边一致报出）', () => {
  // 用 2×2 砖 3003 在 6×6 底板 (y=[0,1)) 上沿 x=2 拼缝（x=[0,2) 与 x=[2,4)）。
  // 底板在 y=[0,1) 横跨 x=2，故紧邻底板的第 1 层 y=[1,4) 受 ±1 片跨接规则保护；
  // 2 层（y=[1,7)）仅 y=[4,7) 3 片未跨缝（<6）不报；3 层（y=[1,10)）则 y=[4,10) 达 6 片连续未跨缝，两边一致检出。
  const buildTightWall = (layers, { bridge = false } = {}) => {
    const parts = [{ id: 'base', part: '3958', color: 0, at: [0, 0, 0], step: 1 }];
    let idx = 0;
    for (let L = 0; L < layers; L++) {
      const y = 1 + L * 3;
      parts.push({ id: `l${idx}`, part: '3003', color: 4, at: [0, y, 0], step: 2 + L });
      parts.push({ id: `r${idx}`, part: '3003', color: 14, at: [2, y, 0], step: 2 + L });
      idx++;
    }
    if (bridge) {
      parts.push({ id: 'cap', part: '3020', color: 15, at: [0, 1 + layers * 3, 0], step: 2 + layers });
    }
    return { format: 'brickkit/1', parts };
  };

  // 2 层（y=[4,7) 为 3 片未跨缝）< 6 片阈值：两边均不报 vertical-through-seam
  const wall2 = buildTightWall(2);
  assert.equal(validate(wall2, CAT, { seamAudit: true }).warnings.filter((w) => w.code === 'vertical-through-seam').length, 0);
  assert.equal(analyzeSeamContinuity(wall2, CAT).throughSeams.length, 0);

  // 3 层（y=[4,10) 为 6 片未跨缝）>= 6 片阈值：两边均精确检出 x=2 y[4..10)
  const wall3 = buildTightWall(3);
  const v3 = validate(wall3, CAT, { seamAudit: true });
  const s3 = analyzeSeamContinuity(wall3, CAT);
  assert.deepEqual(throughKeySetFromValidate(v3), throughKeySetFromAnalyze(s3));
  assert.deepEqual([...throughKeySetFromAnalyze(s3)], ['x|2.00|4.00|10.00']);

  // 3 层顶补跨缝板后未跨缝高度回落到 3 片（< 6），两边均消除
  const wall3Bridged = buildTightWall(3, { bridge: true });
  assert.deepEqual([...throughKeySetFromValidate(validate(wall3Bridged, CAT, { seamAudit: true }))], []);
  assert.deepEqual([...throughKeySetFromAnalyze(analyzeSeamContinuity(wall3Bridged, CAT))], []);
});

test('跨模型完全对等：validate --seam-audit 与 analyzeSeamContinuity 在 6 个真实/夹具模型上产出完全一致的断连与通缝集合', () => {
  const files = [
    'examples/fixtures/lantern.v10.seam-defects.brick.json',
    'examples/lantern.reconstructed.v10.brick.json',
    'examples/cottage.brick.json',
    'examples/mecha.brick.json',
    'examples/fixtures/cottage.pin-incomplete.brick.json',
    'examples/fixtures/mecha.motion-defect.brick.json',
  ];

  for (const rel of files) {
    const model = readJSON(rel);
    const v = validate(model, CAT, { seamAudit: true });
    const s = analyzeSeamContinuity(model, CAT);

    const vDet = detachedKeySetFromValidate(v);
    const sDet = detachedKeySetFromAnalyze(s);
    assert.deepEqual(vDet, sDet, `${rel}: detachedPairs 集合必须一致`);

    const vVts = throughKeySetFromValidate(v);
    const sVts = throughKeySetFromAnalyze(s);
    assert.deepEqual(vVts, sVts, `${rel}: throughSeams 集合必须一致`);

    for (const w of v.warnings.filter((x) => x.code === 'seam-disconnected')) {
      assert.ok(Object.hasOwn(w, 'localPathHops'), `${rel}: validate seam-disconnected 必须含 localPathHops`);
      assert.ok(w.localPathHops === null || typeof w.localPathHops === 'number');
    }
  }
});

test('auditStructure 返回的 seamDisconnected 条目附带 localPathHops', () => {
  const model = readJSON('examples/fixtures/lantern.v10.seam-defects.brick.json');
  const entries = model.parts.map((p) => ({ id: p.id, box: unionBox(partBoxes(p, CAT.parts[p.part])) }));
  const adj = new Map(model.parts.map((p) => [p.id, new Set()]));
  const conn = new Map(model.parts.map((p) => [p.id, partConnectors(p, CAT.parts[p.part])]));
  for (let i = 0; i < model.parts.length; i++) {
    for (let j = i + 1; j < model.parts.length; j++) {
      const a = model.parts[i], b = model.parts[j];
      if (partsConnected(a, CAT.parts[a.part], b, CAT.parts[b.part], conn.get(a.id), conn.get(b.id))) {
        adj.get(a.id).add(b.id);
        adj.get(b.id).add(a.id);
      }
    }
  }
  const res = auditStructure({
    entries,
    adj,
    studPairCount: new Map(),
    groundY: 0,
    boxesMap: new Map(model.parts.map((p) => [p.id, partBoxes(p, CAT.parts[p.part])])),
  });
  assert.equal(res.seamDisconnected.length, 8);
  for (const f of res.seamDisconnected) {
    assert.ok(Object.hasOwn(f, 'localPathHops'));
    assert.equal(f.localPathHops, null);
  }
  assert.deepEqual(seamDisconnected(entries, adj, touchingSeamPairs(entries), { groundY: 0 }).length, 8);
  assert.equal(verticalThroughSeams(entries, touchingSeamPairs(entries), { groundY: 0 }).length, 4);
});
