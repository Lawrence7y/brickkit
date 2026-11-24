// 快速对账探针：复现 brickkit diff --mode joint 的打分口径（同一浏览器会话、多模型快评）
import fs from 'node:fs';
import { createRenderSession, scorePair, evaluateStructuralGate } from '../src/core/diff.js';
import { buildModelGeometries } from '../src/ldraw/loader.mjs';

const cat = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8'));
const photosSet = JSON.parse(fs.readFileSync('examples/lantern.photos.gt.json', 'utf8'));
const dir = 'examples/lantern-photos-gt';

const norm = (d) => ((d % 360) + 360) % 360;
const cdist = (a, b) => { const d = Math.abs(norm(a) - norm(b)) % 360; return Math.min(d, 360 - d); };
function circMedian(samples) {
  if (!samples.length) return 0;
  const cand = new Set(samples.map((s) => norm(s.delta)));
  const sorted = [...cand].sort((x, y) => x - y);
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i], b = sorted[(i + 1) % sorted.length];
    cand.add(norm(a + ((b - a + 360) % 360) / 2));
  }
  let best = null;
  for (const c of cand) {
    let cost = 0;
    for (const s of samples) cost += s.weight * cdist(c, s.delta);
    if (!best || cost < best.cost - 1e-9) best = { at: c, cost };
  }
  return best.at;
}
function circDisp(samples) {
  if (samples.length < 2) return 0;
  const c = circMedian(samples);
  let s = 0, w = 0;
  for (const v of samples) { s += cdist(v.delta, c) * v.weight; w += v.weight; }
  return w ? s / w : 0;
}
function circMode(samples, bin = 15) {
  const buckets = new Map();
  for (const s of samples) { const k = Math.round(norm(s.delta) / bin) * bin % 360; buckets.set(k, (buckets.get(k) || 0) + s.weight); }
  let bk = null, bw = -1;
  for (const [k, w] of [...buckets].sort((a, b) => a[0] - b[0])) if (w > bw + 1e-9) { bw = w; bk = k; }
  return bk ?? 0;
}

export async function evaluate(modelPath, { verbose = false, fast = false } = {}) {
  const model = JSON.parse(fs.readFileSync(modelPath, 'utf8'));
  const baked = buildModelGeometries(model, cat);
  const ses = await createRenderSession(model, baked);
  const items = [];
  for (const p of photosSet.photos) {
    if (!['exterior', 'bottom', 'detail'].includes(p.kind)) continue;
    const buf = fs.readFileSync(dir + '/' + p.file);
    items.push({ p, buf, az: p.azimuth ?? 0, el: p.elevation ?? 0 });
  }
  // 1) 320px 粗扫（az 偏移 × 4 滚转）；fast 模式跳过，直接用清单姿态
  if (fast) {
    for (const it of items) it.coarse = { m: { jointScore: 0 }, az: it.az, roll: it.p.roll ?? 0 };
  } else
  for (const it of items) {
    const topDown = Math.abs(it.el) >= 70;
    const offs = topDown ? [-60, -45, -30, -15, 0, 15, 30, 45, 60] : [-45, -30, -15, 0, 15, 30, 45];
    const rolls = it.p.roll !== undefined ? [it.p.roll] : [0, 90, 180, 270];
    let best = null;
    for (const d of offs) {
      const az = norm(it.az + d);
      const rbuf = await ses.shot({ az, el: it.el, w: 320, h: 320, ortho: true });
      for (const r of rolls) {
        const m = await scorePair(it.buf, rbuf, { height: 512, kind: it.p.kind, subject: it.p.subject ?? null, roll: r, fast: true });
        if (!best || m.jointScore > best.m.jointScore) best = { m, az, roll: r };
      }
    }
    it.coarse = best;
  }
  // 2) 全局 yaw / roll
  const deltas = items.filter((it) => Math.abs(it.el) < 70).map((it) => ({ delta: ((it.coarse.az - it.az + 540) % 360) - 180, weight: Math.max(0.05, it.coarse.m.jointScore) }));
  const disp = circDisp(deltas);
  const yaw = (!fast && deltas.length >= 2 && disp <= 12) ? circMedian(deltas) : 0;
  const rollVotes = items.filter((it) => Math.abs(it.el) < 70).map((it) => ({ delta: it.p.roll !== undefined ? it.p.roll : it.coarse.roll, weight: Math.max(0.05, it.coarse.m.jointScore) }));
  const roll = rollVotes.length >= 2 ? circMode(rollVotes) : 0;
  // 3) 正式打分
  let sum = 0, n = 0, out = [];
  for (const it of items) {
    const topDown = Math.abs(it.el) >= 70;
    const poseAz = topDown ? it.coarse.az : norm(it.az + yaw);
    const shotRoll = it.p.roll !== undefined ? it.p.roll : (topDown ? it.coarse.roll : roll);
    const rbuf = await ses.shot({ az: poseAz, el: it.el, w: 640, h: 640, ortho: true });
    const m = await scorePair(it.buf, rbuf, { height: 512, kind: it.p.kind, subject: it.p.subject ?? null, roll: shotRoll });
    sum += m.jointScore; n++;
    out.push({
      id: it.p.id,
      kind: it.p.kind,
      score: m.jointScore,
      s: m.jointScore,
      silhouetteIoU: m.silhouetteIoU,
      iou: m.silhouetteIoU,
      raw: m.silhouetteIoURaw,
      asp: m.bboxAspectSim,
      colorSim: m.colorSim,
      col: m.colorSim,
      structureSim: m.structureSim,
      st: m.structureSim,
      positionSim: m.positionSim,
      pos: m.positionSim,
      peripheralIoU: m.peripheralIoU,
      periph: m.peripheralIoU,
      chiralMismatch: m.chiralMismatch,
    });
  }
  await ses.close();
  const score = sum / n;
  const gateInfo = evaluateStructuralGate(out);
  const gate = gateInfo.passed;
  return { score, gate, gateInfo, yaw, out };
}

if (process.argv[1] && process.argv[1].endsWith('lantern-probe.mjs')) {
  const path = process.argv[2];
  const r = await evaluate(path, { verbose: true, fast: process.argv.includes('--fast') });
  console.log('mean', r.score.toFixed(4), 'gate', r.gate, 'yaw', r.yaw);
  for (const p of r.out) console.log(' ', p.id.padEnd(24), 's', p.s.toFixed(3), 'iou', p.iou.toFixed(3), 'raw', p.raw.toFixed(3), 'periph', p.periph.toFixed(3), 'pos', p.pos.toFixed(3), 'st', p.st.toFixed(3), 'col', p.col.toFixed(3), p.chiralMismatch ? 'CHIRAL_MISMATCH!' : '');
  if (!r.gate) {
    for (const f of r.gateInfo.failedViews) console.log('  [GATE FAIL]', f.id, f.reason);
  }
}