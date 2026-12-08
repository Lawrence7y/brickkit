import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { classifyShowcaseModel, frontVector3 } from '../src/editor/showcase/classifier.js';
import {
  createShowcaseDirector, computeBulletTimeScale, smootherstep,
} from '../src/editor/showcase/director.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG = JSON.parse(fs.readFileSync(path.join(REPO, 'catalog/parts.json'), 'utf8'));
const readModel = (rel) => JSON.parse(fs.readFileSync(path.join(REPO, rel), 'utf8'));

const PLATE = 0.4;

/** 把 `.brick.json` 摊成 classifier 接受的 mock objs（`{ p, def, box }`）。 */
function makeMockObjs(model, catalog = CATALOG) {
  return (model.parts || []).map((p, idx) => {
    const def = catalog.parts?.[p.part] || { size: [1, 1], h: 3, kind: 'brick' };
    const [sx, sz] = def.size || [1, 1];
    const h = (def.h || 3) * PLATE;
    const rot = ((p.rot || 0) % 360 + 360) % 360;
    const dx = (rot === 90 || rot === 270) ? sz : sx;
    const dz = (rot === 90 || rot === 270) ? sx : sz;
    const [ax, ay, az] = p.at || [0, 0, 0];
    const y0 = ay * PLATE;
    return {
      p,
      idx,
      def,
      box: {
        min: { x: ax, y: y0, z: az },
        max: { x: ax + dx, y: y0 + h, z: az + dz },
      },
    };
  });
}

const classifyModel = (rel, extra = {}) => {
  const model = readModel(rel);
  return classifyShowcaseModel({ objs: makeMockObjs(model), model, catalog: CATALOG, ...extra });
};

// ---------------------------------------------------------------- classifier

test('classifier: 带轮车辆 → vehicle，前后轮各 2、2 个道具簇、人仔含可掀盖与警灯', () => {
  const res = classifyModel('examples/60239.brick.json');
  assert.equal(res.archetype, 'vehicle');
  assert.equal(res.wheelGroups.length, 4);
  assert.equal(res.frontWheels.length, 2);
  assert.equal(res.rearWheels.length, 2);
  assert.equal(res.propClusters.length, 2, '两个路障锥各自底座+锥体必须合并成一个簇');
  assert.equal(res.minifigGroups.length, 1);
  assert.ok(res.minifigGroups[0].canopyObjs.length >= 1, '人仔头顶应识别出可掀车顶');
  assert.ok(res.lightObjs.length >= 1);
  assert.equal(res.hasEmergencyLightbar, true);
  assert.ok(res.wheelRadius >= 0.4);
  assert.ok(res.scale >= 6);
});

test('classifier: 每个道具簇内部必须合并（底座与锥体同属一簇）', () => {
  const res = classifyModel('examples/60239.brick.json');
  for (const cluster of res.propClusters) {
    assert.ok(cluster.objs.length >= 2, '锥桶由底座 + 锥体两个零件组成，必须是同一个刚体簇');
    assert.ok(Number.isFinite(cluster.groundY));
    assert.ok(cluster.center && Number.isFinite(cluster.center.y));
  }
});

test('classifier: 楔形翼板喷气机 → aircraft，有尾喷口与左右翼尖锚点', () => {
  const jet = {
    meta: { front: '+z' },
    parts: [
      { id: 'f1', part: '3001', color: 71, at: [4, 0, 2] },
      { id: 'f2', part: '3001', color: 71, at: [4, 0, 6] },
      { id: 'f3', part: '3001', color: 71, at: [4, 0, 10] },
      { id: 'wL', part: '41769', color: 71, at: [0, 1, 5] },
      { id: 'wR', part: '41770', color: 71, at: [6, 1, 5] },
      { id: 'tipL', part: '3024', color: 4, at: [-2, 1, 6] },
      { id: 'tipR', part: '3024', color: 4, at: [10, 1, 6] },
      { id: 'noz1', part: '4073', color: 72, at: [4, 1, 0] },
    ],
  };
  const res = classifyShowcaseModel({ objs: makeMockObjs(jet), model: jet, catalog: CATALOG });
  assert.equal(res.archetype, 'aircraft');
  assert.ok(res.nozzleAnchors.length >= 1);
  assert.equal(res.wingtipAnchors.length, 2);
  const [a, b] = res.wingtipAnchors;
  assert.ok(Math.abs(a.x - b.x) >= 10, '两个翼尖必须在机体两侧');
  assert.equal(Math.sign(a.x - b.x), -Math.sign(b.x - a.x));
});

test('classifier: 瘦高圆筒 + 底部尾锥 → rocket，有底部主喷口锚点', () => {
  const parts = [];
  for (let i = 0; i < 12; i += 1) parts.push({ id: `body${i}`, part: '3941', color: 15, at: [0, i * 3 + 3, 0] });
  parts.push({ id: 'nose', part: '3942c', color: 4, at: [0, 39, 0] });
  parts.push({ id: 'eng', part: '3942c', color: 72, at: [0, 0, 0] });
  const rocket = { meta: { front: '+z' }, parts };
  const res = classifyShowcaseModel({ objs: makeMockObjs(rocket), model: rocket, catalog: CATALOG });
  assert.equal(res.archetype, 'rocket');
  assert.ok(res.thrusterAnchors.length >= 1);
});

test('classifier: 机甲与机器鸟 → creature', () => {
  for (const file of ['examples/mecha.brick.json', 'examples/31062-bird.brick.json']) {
    assert.equal(classifyModel(file).archetype, 'creature', `${file} 应判为 creature`);
  }
});

test('classifier: 小屋与灯笼 → architecture', () => {
  for (const file of ['examples/cottage.brick.json', 'examples/lantern.reconstructed.v10.brick.json']) {
    assert.equal(classifyModel(file).archetype, 'architecture', `${file} 应判为 architecture`);
  }
});

test('classifier: showcase 声明式覆盖优先于启发式', () => {
  const overridden = {
    meta: { front: '+z' },
    showcase: {
      archetype: 'rocket',
      anchors: { thrusters: [[1, 0, 2]] },
      bulletTime: false,
      events: { knockProp: 1, minifigWave: false },
    },
    parts: [{ id: 'b1', part: '3001', color: 15, at: [0, 0, 0] }],
  };
  const rOver = classifyShowcaseModel({ objs: makeMockObjs(overridden), model: overridden, catalog: CATALOG });
  assert.equal(rOver.archetype, 'rocket');
  assert.deepEqual(rOver.thrusterAnchors[0], { x: 1, y: 0, z: 2 });
  assert.equal(rOver.bulletTimeEnabled, false);
  assert.equal(rOver.events.knockProp, 1);
  assert.equal(rOver.events.minifigWave, false);

  const disabled = { meta: { front: '+z' }, showcase: { archetype: 'none' }, parts: overridden.parts };
  assert.equal(classifyShowcaseModel({ objs: makeMockObjs(disabled), model: disabled, catalog: CATALOG }).archetype, 'none');
  assert.equal(classifyShowcaseModel({ objs: [], model: { meta: {}, parts: [] }, catalog: CATALOG }).archetype, 'none');
  assert.equal(classifyShowcaseModel().archetype, 'none');
  assert.deepEqual(frontVector3('-x'), { x: -1, y: 0, z: 0 });
  assert.deepEqual(frontVector3(undefined), { x: 0, y: 0, z: 1 });
});

test('classifier: 坐标系、缺省值与非三种输入的包围盒来源都成立', () => {
  const model = readModel('examples/60239.brick.json');
  const withBox = classifyShowcaseModel({ objs: makeMockObjs(model), model, catalog: CATALOG });
  // boxes 走 Map 通道：结果必须与 o.box 通道一致。
  const objs = makeMockObjs(model);
  const map = new Map(objs.map((o) => [o, o.box]));
  const viaMap = classifyShowcaseModel({ objs: objs.map(({ box, ...rest }) => rest), boxes: map, model, catalog: CATALOG });
  assert.equal(viaMap.archetype, withBox.archetype);
  assert.equal(viaMap.wheelGroups.length, withBox.wheelGroups.length);
  assert.equal(viaMap.propClusters.length, withBox.propClusters.length);

  const { right, axleAxis, fwd, frontAz } = withBox;
  assert.equal(Math.abs(right.x * fwd.x + right.y * fwd.y + right.z * fwd.z) < 1e-9, true, 'right ⟂ fwd');
  assert.equal(Math.abs(axleAxis.x * fwd.x + axleAxis.y * fwd.y + axleAxis.z * fwd.z) < 1e-9, true, 'axleAxis ⟂ fwd');
  assert.equal(Math.round(frontAz), Math.round((Math.atan2(fwd.x, fwd.z) * 180) / Math.PI));
  assert.equal(withBox.bulletTimeEnabled, true);
  assert.equal(withBox.events.knockProp, 0.45);
  assert.equal(withBox.events.minifigWave, true);
  // bodyObjs 不得混入轮子
  const wheelObjs = new Set(withBox.wheelGroups.flatMap((g) => g.objs));
  assert.equal(withBox.bodyObjs.some((o) => wheelObjs.has(o)), false, 'bodyObjs 不能包含轮组零件');
});

// ---------------------------------------------------------------- director

test('director: smootherstep 为钳制在 [0,1] 的五次 Hermite 曲线', () => {
  assert.equal(smootherstep(-1), 0);
  assert.equal(smootherstep(0), 0);
  assert.equal(smootherstep(1), 1);
  assert.equal(smootherstep(2), 1);
  assert.equal(smootherstep(0.5), 0.5);
  let prev = -1;
  for (let i = 0; i <= 20; i += 1) {
    const y = smootherstep(i / 20);
    assert.ok(y >= prev - 1e-12, '必须单调不减');
    assert.ok(y >= 0 && y <= 1, '必须落在 [0,1]');
    prev = y;
  }
});

test('director: 子弹时间窗口两端 1.0、中心 0.20、斜坡对称无过冲', () => {
  const win = { simStart: 1.0, simEnd: 1.2, minScale: 0.2, rampFrac: 0.25 };
  assert.equal(computeBulletTimeScale(0.9, win), 1);
  assert.equal(computeBulletTimeScale(1.3, win), 1);
  assert.ok(Math.abs(computeBulletTimeScale(1.1, win) - 0.2) < 1e-9, '窗口中心应达 minScale');
  const u1 = computeBulletTimeScale(1.0 + 0.025, win);
  const u2 = computeBulletTimeScale(1.2 - 0.025, win);
  assert.ok(Math.abs(u1 - u2) < 1e-9, '进出斜坡必须对称');
  let prev = 1;
  for (let i = 0; i <= 20; i += 1) {
    const t = 1.0 + (i / 20) * 0.05;
    const s = computeBulletTimeScale(t, win);
    assert.ok(s <= prev + 1e-12, '入场斜坡必须单调下降');
    assert.ok(s >= 0.2 - 1e-12);
    prev = s;
  }
  // 缺省 rampFrac/minScale
  assert.ok(Math.abs(computeBulletTimeScale(1.1, { simStart: 1.0, simEnd: 1.2 }) - 0.2) < 1e-9);
  assert.equal(computeBulletTimeScale(5, null), 1);
});

test('director: 入场全生命周期 → 子弹时间生效 → 自然结束进入 rest', () => {
  const d = createShowcaseDirector();
  d.configure({ archetype: 'vehicle', entranceDuration: 0.5, idleDuration: 1.0, entranceBt: { simStart: 0.2, simEnd: 0.4 } });
  assert.equal(d.getState().phase, 'idle');
  assert.equal(d.playEntrance({ runId: 1 }), true);
  assert.equal(d.getState().phase, 'entrance');

  let sawSlow = false;
  let simSum = 0;
  let realSum = 0;
  let finished = false;
  for (let i = 0; i < 2000 && !finished; i += 1) {
    const r = d.step(1 / 60, { nowMs: 1000 + i * 16 });
    assert.equal(r.changed, true);
    if (r.bulletTimeActive) {
      sawSlow = true;
      assert.ok(r.timeScale < 1 && r.timeScale >= 0.2 - 1e-9);
      assert.ok(r.btIntensity > 0 && r.btIntensity <= 1);
    }
    simSum += r.simDt;
    realSum += r.realDt;
    finished = r.finished;
  }
  assert.equal(finished, true, '入场必须自然结束');
  assert.equal(sawSlow, true, '必须进入子弹时间窗口');
  assert.ok(realSum > simSum * 1.2, '子弹时间必须把真实时长拉长');
  assert.equal(d.getState().phase, 'rest');
  assert.equal(d.getState().running, false);
  assert.equal(d.step(1 / 60).changed, false, 'rest 阶段不得触发渲染');
});

test('director: 12 秒闲置调度——未到不触发、到点触发、静音不触发、活动重置计时', () => {
  const d = createShowcaseDirector({ idleDelayMs: 12000 });
  d.configure({ archetype: 'vehicle', entranceDuration: 0.1, idleDuration: 0.2 });
  d.markActivity(0);
  d.playEntrance();
  // 时间轴推进必须用同一个时钟推进 nowMs，否则 restEnteredAt 会落在过去的单调基准上。
  let now = 100;
  let restAt = null;
  while (d.getState().phase === 'entrance' && now < 10000) {
    const before = d.getState().phase;
    d.step(1 / 60, { nowMs: now });
    if (before === 'entrance' && d.getState().phase === 'rest') restAt = now;
    now += 16;
  }
  assert.equal(d.getState().phase, 'rest');
  assert.ok(Number.isFinite(restAt), '必须记录到进入 rest 的时刻');
  assert.equal(d.shouldTriggerIdle(restAt + 11999, true), false, '未满 12s 不得触发');
  assert.equal(d.shouldTriggerIdle(restAt + 12000, true), true, '满 12s 触发');
  assert.equal(d.shouldTriggerIdle(restAt + 99999, false), false, 'canAutoPlay=false 不得触发');
  d.setMuted(true);
  assert.equal(d.shouldTriggerIdle(restAt + 99999, true), false, '静音后不得自动触发');
  d.setMuted(false);
  d.markActivity(restAt + 20000);
  assert.equal(d.shouldTriggerIdle(restAt + 25000, true), false, '活动后必须重置倒计时');
  assert.equal(d.shouldTriggerIdle(restAt + 32000, true), true);
  // 手动播放不受静音限制
  d.setMuted(true);
  assert.equal(d.playEntrance(), true, '静音只关自动播放，手动重播仍可用');
  assert.equal(d.getState().phase, 'entrance');
});

test('director: 交互打断 → returning 在 returnDuration 内衰减到 0 后回 rest', () => {
  const d = createShowcaseDirector({ returnDuration: 0.28 });
  d.configure({ archetype: 'aircraft', entranceDuration: 5, idleDuration: 5 });
  d.playEntrance();
  d.step(1 / 60);
  assert.equal(d.getState().active, true);
  d.interrupt();
  assert.equal(d.getState().phase, 'returning');
  let last = d.getState().returnAlpha;
  assert.ok(Math.abs(last - 1) < 1e-9, 'returning 起点 alpha 必须是 1');
  let steps = 0;
  while (d.getState().phase === 'returning' && steps < 2000) {
    const r = d.step(1 / 60);
    assert.ok(r.returnAlpha <= last + 1e-12, 'returnAlpha 必须单调衰减');
    last = r.returnAlpha;
    steps += 1;
  }
  assert.equal(d.getState().phase, 'rest');
  assert.equal(d.getState().returnAlpha, 0);
  assert.ok(steps * (1 / 60) >= 0.28 - 0.02 && steps * (1 / 60) <= 0.28 + 0.05, `衰减应约 0.28s，实得 ${steps / 60}s`);
});

test('director: stop({immediate:true}) 瞬时归位，stop() 走平滑中断', () => {
  const d = createShowcaseDirector();
  d.configure({ archetype: 'rocket', entranceDuration: 5, idleDuration: 5 });
  d.playEntrance();
  d.step(1 / 60);
  d.stop();
  assert.equal(d.getState().phase, 'returning');
  d.stop({ immediate: true });
  const st = d.getState();
  assert.equal(st.phase, 'rest');
  assert.equal(st.returnAlpha, 0);
  assert.equal(st.active, false);
});

test('director: reduceMotion 与 archetype=none 阻断播放', () => {
  const d = createShowcaseDirector();
  d.configure({ archetype: 'vehicle', entranceDuration: 1, idleDuration: 1 });
  assert.equal(d.playEntrance(), true);
  const r = d.step(1 / 60, { reduceMotion: true });
  assert.equal(r.changed, false);
  assert.equal(d.getState().active, false);
  assert.equal(d.step(1 / 60, { reduceMotion: true }).changed, false);

  const none = createShowcaseDirector();
  none.configure({ archetype: 'none' });
  assert.equal(none.playEntrance(), false);
  assert.equal(none.playIdleCue(), false);
  assert.equal(none.step(1 / 60).changed, false);
  // 规格 §4.1：`none` 从不下场，停留在 idle（= 未进入展示态），而不是 rest。
  assert.equal(none.getState().phase, 'idle');
  assert.equal(none.getState().active, false);
  assert.equal(none.shouldTriggerIdle(1e9, true), false);
});

test('director: 后台标签页 dt 钳制到 0.05，闲置彩蛋可播放', () => {
  const d = createShowcaseDirector();
  d.configure({ archetype: 'vehicle', entranceDuration: 1.0, idleDuration: 1.0 });
  d.playEntrance();
  const r = d.step(5.0);
  assert.ok(r.realDt <= 0.05 + 1e-12, `realDt 必须钳到 0.05，实得 ${r.realDt}`);
  assert.ok(r.simDt <= r.realDt + 1e-12);
  assert.equal(d.step(0).realDt, 0);
  assert.equal(d.step(-3).realDt, 0);

  const idle = createShowcaseDirector();
  idle.configure({ archetype: 'vehicle', entranceDuration: 0.2, idleDuration: 0.3 });
  assert.equal(idle.playIdleCue({ tag: 'idle' }), true);
  assert.equal(idle.getState().phase, 'idle_cue');
  let done = false;
  for (let i = 0; i < 500 && !done; i += 1) done = idle.step(1 / 60).finished;
  assert.equal(done, true);
  assert.equal(idle.getState().phase, 'rest');
});

test('director: step 返回契约完整（changed/phase/simT/.../runOptions）', () => {
  const d = createShowcaseDirector();
  d.configure({ archetype: 'aircraft', entranceDuration: 0.3, idleDuration: 0.3 });
  const opts = { forceKnockProp: true };
  d.playEntrance(opts);
  const r = d.step(1 / 60, { nowMs: 1234 });
  for (const k of ['changed', 'phase', 'simT', 'simDt', 'realDt', 'timeScale', 'btIntensity', 'bulletTimeActive', 'returnAlpha', 'finished', 'runOptions']) {
    assert.equal(Object.prototype.hasOwnProperty.call(r, k), true, `step() 缺少字段 ${k}`);
  }
  assert.deepEqual(r.runOptions, opts, 'runOptions 必须是 playEntrance 传入的同一对象');
  const st = d.getState();
  for (const k of ['phase', 'active', 'running', 'archetype', 'muted', 'timeScale', 'btIntensity', 'bulletTimeActive', 'simT', 'returnAlpha']) {
    assert.equal(Object.prototype.hasOwnProperty.call(st, k), true, `getState() 缺少字段 ${k}`);
  }
  assert.equal(st.archetype, 'aircraft');
});

test('director: 末帧保留 runOptions、simT 不被推过剧本末尾、finished 是边沿信号', () => {
  const d = createShowcaseDirector();
  d.configure({ archetype: 'vehicle', entranceDuration: 0.2, idleDuration: 0.2 });
  const opts = { forceKnockProp: true };
  d.playEntrance(opts);
  let last = null;
  for (let i = 0; i < 100; i += 1) {
    const r = d.step(1 / 60);
    if (r.finished) { last = r; break; }
  }
  assert.ok(last, '必须拿到结束那一帧');
  assert.deepEqual(last.runOptions, opts, '结束帧仍须携带 runOptions，否则最后一帧姿态算不出来');
  assert.ok(last.simT <= 0.2 + 1e-9, `simT 不得推过剧本末尾，实得 ${last.simT}`);
  assert.ok(last.simDt >= 0);
  // rest 之后必须是边沿信号，不能每帧都报 finished。
  const after = d.step(1 / 60);
  assert.equal(after.finished, false, 'rest 里不得继续报 finished');
  assert.equal(after.changed, false);
});

test('director: stop({immediate:true}) 不会让闲置彩蛋被立刻触发', () => {
  const d = createShowcaseDirector({ idleDelayMs: 12000 });
  d.configure({ archetype: 'rocket', entranceDuration: 5, idleDuration: 5 });
  d.playEntrance();
  d.step(1 / 60, { nowMs: 1000 });
  d.stop({ immediate: true });
  assert.equal(d.getState().phase, 'rest');
  // 入静时刻是新记录的「现在」，不是 0：刚停下不该视为已闲满 12s。
  assert.equal(d.shouldTriggerIdle(Date.now() + 10, true), false);
});
