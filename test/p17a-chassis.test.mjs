// P17-A 回归：60239 底盘、行走系与座舱围框（Step 1~15 + Step 45，34 件）。
//
// 这一层守的是**落位精度**，不是目录数值（目录数值由 p16a 守）：
//   · 26 件底盘零件必须全部精确落在 `.5` 层高的目标坐标上；
//   · 关键接口的高度关系必须成立（前拱顶面 6.5 / 后拱顶面 5.5 的 1 片落差、
//     18892 两档顶凸点、50745 底孔 ly=2 / 顶凸点 ly=5）；
//   · 四组车轮必须真的套在轮销上并与轮拱同轴；
//   · 全程零穿模、零错误、单一连通块。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBuilder } from '../src/core/builder.js';
import { partConnectors, partBoxes, partsCollide, validate } from '../src/core/core.js';
import { loadCatalog, buildChassisAndCabin, buildWheels, KNOWN_CONTACT_PAIRS } from '../scripts/modules/60239-chassis.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalog = await loadCatalog();

/** 搭好整个 P17-A 模块，返回 builder 与 refs。 */
function build() {
  // allowCollision：22889 侧围 6 格装不进 5.375 格轮距，各端 0.31 格贴合（见模块内 KNOWN_CONTACT_PAIRS 注释）。
  // 同时写进 meta，让 validate 走同一份声明（builder 即时碰撞与 validate 全量审计口径一致）。
  const b = createBuilder({
    catalog,
    meta: { name: '60239 P17-A 底盘', front: '+x', allowCollision: KNOWN_CONTACT_PAIRS },
    allowCollision: KNOWN_CONTACT_PAIRS,
  });
  const refs = buildChassisAndCabin(b, {});
  buildWheels(b, refs);
  return { b, refs };
}

const { b, refs } = build();
const model = b.model();
const P = (id) => model.parts.find((p) => p.id === id);
const at = (id) => P(id).at;
const conn = (id) => partConnectors(P(id), catalog.parts[P(id).part]);

// ─────────────────────────── ① 件数与精确落位 ───────────────────────────

test('P17-A ⑴ 26 件底盘 + 8 件车轮，全部落在目标坐标', () => {
  const chassis = model.parts.filter((p) => p.step <= 15);
  const wheels = model.parts.filter((p) => p.step === 45);
  assert.equal(chassis.length, 26, `Step 1~15 应为 26 件，实际 ${chassis.length}`);
  assert.equal(wheels.length, 8, `Step 45 应为 8 件（4 轮辋 + 4 轮胎），实际 ${wheels.length}`);
  assert.equal(model.parts.length, 34, `合计应为 34 件，实际 ${model.parts.length}`);

  // 逐件钉死目标坐标（这些值已用 snapPart 实测复现，改动即回归）
  const expect = {
    p001: [0, 0, 0],        // 28324 底盘
    p002: [4, 1.5, 0],      // 3710 左翼
    p003: [4, 1.5, 5],      // 3710 右翼
    p004: [0, 0.5, 2],      // 3023b 前端底板（under）
    p005: [9, 0.5, 2],      // 3021 后端垫板（under）
    p006: [11, 2.5, 2],     // 52107 车尾 SNOT
    p007: [4, 0.5, 2],      // 73081 方向盘
    p008: [7, 0.5, 2],      // 2432 副驾夹板
    p009: [1, 2.5, 2],      // 3002 发动机
    p010: [0, 2.5, 1],      // 30414 车头 SNOT
    p011: [3, 2.5, 0],      // 22889 左侧围
    p012: [3, 2.5, 4],      // 22889 右侧围
    p013: [1, 0.5, 1],      // 18892 前轮架
    p014: [9, -0.5, 1],     // 18892 后轮架
    p015: [0, 5.5, 2],      // 3021 车头红板
    p016: [4, 3.5, 1],      // 15207 左护板
    p017: [4, 3.5, 4],      // 15207 右护板
    p018: [4, 3.5, 0],      // 3010 左车门
    p019: [4, 3.5, 5],      // 3010 右车门
    p020: [3, 5.5, 0],      // 3666 前过桥
    p021: [8, 5.5, 0],      // 3666 后过桥
    p022: [0, 1.5, 0],      // 50745 前左轮拱
    p023: [0, 1.5, 4],      // 50745 前右轮拱
    p024: [8, 0.5, 0],      // 50745 后左轮拱
    p025: [8, 0.5, 4],      // 50745 后右轮拱
    p026: [3, 6.5, 2],      // 85984 仪表盘
  };
  for (const [id, want] of Object.entries(expect)) {
    const got = at(id);
    assert.ok(got, `${id} 未被放置`);
    assert.deepEqual([...got], want, `${id}（${P(id).part}）落位应为 ${JSON.stringify(want)}，实际 ${JSON.stringify(got)}`);
  }
});

test('P17-A ⑵ 每件都有真实扣合来源（不是靠 at 硬塞）', () => {
  for (const p of model.parts) {
    if (p.id === 'p001') continue;         // 根零件无父件
    assert.ok(p.snap, `${p.id}（${p.part}）缺少 snap 扣合记录，说明是直接给 at 硬塞的`);
    assert.ok(p.snap.on, `${p.id} 的 snap 缺 on`);
    assert.equal(typeof p.snap.stud, 'number', `${p.id} 的 snap 缺 stud 编号`);
  }
  // 倒扣件必须显式标 under
  for (const id of ['p004', 'p005', 'p013', 'p014']) {
    assert.equal(P(id).snap.under, true, `${id}（${P(id).part}）是底面孔扣合，snap.under 应为 true`);
  }
});

// ─────────────────────── ② 关键接口的高度关系 ───────────────────────

test('P17-A ⑶ 18892 两档顶凸点：前轮架 y=3.5 / 后轮架 y=2.5（差 1 片）', () => {
  const front = conn('p013').studs.filter((s) => s.dir === '+y');
  const rear = conn('p014').studs.filter((s) => s.dir === '+y');

  // 18892 的顶凸点分两档：中央凹槽 4 颗在 ly=1，外翼 4 颗在 ly=3。
  // 前轮架 at.y=0.5 → 世界高度 1.5 / 3.5；后轮架 at.y=-0.5 → 0.5 / 2.5。两档差恒为 2 片。
  const frontLevels = [...new Set(front.map((s) => s.pos[1]))].sort((a, b) => a - b);
  assert.deepEqual(frontLevels, [1.5, 3.5], `前轮架顶凸点应分 1.5 / 3.5 两档，实际 ${JSON.stringify(frontLevels)}`);
  const rearLevels = [...new Set(rear.map((s) => s.pos[1]))].sort((a, b) => a - b);
  assert.deepEqual(rearLevels, [0.5, 2.5], `后轮架顶凸点应分 0.5 / 2.5 两档，实际 ${JSON.stringify(rearLevels)}`);
  // 外翼顶凸点（ly=3）正好是轮拱底孔的安装面：前 3.5 / 后 2.5 —— 这就是前后轮拱差 1 片的根因
  const frontWingTop = Math.max(...front.map((s) => s.pos[1]));
  const rearWingTop = Math.max(...rear.map((s) => s.pos[1]));
  assert.equal(frontWingTop, 3.5, '前轮架外翼顶凸点应在 y=3.5（前轮拱底孔面）');
  assert.equal(rearWingTop, 2.5, '后轮架外翼顶凸点应在 y=2.5（后轮拱底孔面，比前拱低 1 片）');

  // 后轮架整体比前轮架低 1 片（因为多压了一块 3021 垫板）
  assert.equal(at('p014')[1], at('p013')[1] - 1, '后轮架应比前轮架低 1 片（3021 垫板所致）');
});

test('P17-A ⑷ 轮拱顶面：前拱 y=6.5 / 后拱 y=5.5，二者差 1 片供 32059 车尾甲板', () => {
  for (const id of ['p022', 'p023']) {
    const ys = [...new Set(conn(id).studs.map((s) => s.pos[1]))];
    assert.deepEqual(ys, [6.5], `${id}（前轮拱）顶凸点应在 y=6.5，实际 ${JSON.stringify(ys)}`);
  }
  for (const id of ['p024', 'p025']) {
    const ys = [...new Set(conn(id).studs.map((s) => s.pos[1]))];
    assert.deepEqual(ys, [5.5], `${id}（后轮拱）顶凸点应在 y=5.5，实际 ${JSON.stringify(ys)}`);
  }

  // 50745 底孔在 ly=2（at[1]+2），顶凸点在 ly=5（at[1]+5）
  const def = catalog.parts['50745'];
  const rec = partConnectors({ id: 'probe', part: '50745', at: [0, 0, 0], rot: 0, up: '+y', snot: 0 }, def);
  assert.deepEqual([...new Set(rec.receptors.map((r) => r.ly))], [2], '50745 底孔应在 ly=2');
  assert.deepEqual([...new Set(rec.studs.map((s) => s.ly))], [5], '50745 顶凸点应在 ly=5');
});

test('P17-A ⑸ 全车上沿共面于 y=6.5（车门 / 过桥 / 前拱 / 仪表盘）', () => {
  const tops = {
    p018: 6.5, // 左车门 3010
    p019: 6.5, // 右车门 3010
    p020: 6.5, // 前过桥 3666
    p021: 6.5, // 后过桥 3666
    p022: 6.5, // 前左轮拱
    p023: 6.5, // 前右轮拱
    p026: 6.5, // 仪表盘 85984
  };
  for (const [id, want] of Object.entries(tops)) {
    // 只校验**可扣合面**（有顶凸点的件）。85984 是斜面件，包围盒顶面 8.5 是斜面外沿，
    // 它的安装基面在 at.y=6.5，不能用包围盒顶面来判「共面」。
    const ys = [...new Set(conn(id).studs.map((s) => s.pos[1]))];
    if (!ys.length) continue;
    assert.ok(ys.every((y) => Math.abs(y - want) < 1e-6), `${id}（${P(id).part}）顶面应在 y=${want}，实际 ${JSON.stringify(ys)}`);
  }
  // 仪表盘 85984 单独校验安装基面
  assert.equal(at('p026')[1], 6.5, '仪表盘 85984 的安装基面应在 y=6.5（与前过桥共面）');
});

// ─────────────────────────── ③ 车轮 ───────────────────────────

test('P17-A ⑹ 四组车轮：轮辋套在轮销上，轮胎与轮辋同轴且轮轴水平', () => {
  const rims = model.parts.filter((p) => p.part === '11208');
  const tyres = model.parts.filter((p) => p.part === '11209');
  assert.equal(rims.length, 4, `应有 4 个轮辋，实际 ${rims.length}`);
  assert.equal(tyres.length, 4, `应有 4 条轮胎，实际 ${tyres.length}`);

  // 每个轮辋都必须扣在 18892 的轮销（stud 8 或 9）上
  for (const rim of rims) {
    assert.equal(rim.snap.on === 'p013' || rim.snap.on === 'p014', true,
      `${rim.id} 应扣在前/后轮架上，实际 on=${rim.snap.on}`);
    assert.ok([8, 9].includes(rim.snap.stud), `${rim.id} 应扣在轮销 stud 8/9 上，实际 ${rim.snap.stud}`);
    // up:"-y" 才能把 11208 的轴孔从 +z 翻到 -z，与 18892 轮销同向（见 buildWheels 注释）
    assert.equal(rim.up, '-y', `${rim.id} 必须 up:"-y" 让轴孔与轮销同向`);
  }

  // 每条轮胎都必须套在对应轮辋上，且轮轴同轴。
  // 注意「轮心」与「件心」不是一回事：11208 轮辋 size[2,1]、11209 轮胎 size[3,1]，
  // 轮胎在本地 x（径向直径方向）比轮辋多 1 格，snap 后件心沿 x 差 0.5 格，这是**正常**的。
  // 真正的同轴判据是：两者轮轴所在的 z 面必须一致（盘轴沿世界 z）。
  for (const tyre of tyres) {
    const rim = P(tyre.snap.on);
    assert.equal(rim.part, '11208', `${tyre.id} 应套在 11208 轮辋上，实际 on=${rim.part}`);
    assert.ok(Math.abs(tyre.at[2] - rim.at[2]) < 1e-6,
      `${tyre.id} 与 ${rim.id} 的轮轴 z 面应一致，实际 ${tyre.at[2]} vs ${rim.at[2]}`);
    // 轮胎轮心（由 wheel.cy 决定）与轮辋轮心必须同高：两者都 up:"-y"，本地轮心都从底面起算
    const rimCy = rim.at[1] + catalog.parts['11208'].wheel.cy;
    const tyreCy = tyre.at[1] + catalog.parts['11209'].wheel.cy;
    assert.ok(Math.abs(rimCy - tyreCy) < 0.3,
      `${tyre.id} 与 ${rim.id} 的轮心高度应相近，实际 ${tyreCy.toFixed(3)} vs ${rimCy.toFixed(3)}`);
  }

  // 四个轮心应落在两个 x 位置（前轴 x=2 附近、后轴 x=10 附近）与两个 z 位置（车左 / 车右）
  const xs = [...new Set(rims.map((r) => r.at[0]))].sort((a, b) => a - b);
  assert.equal(xs.length, 2, `四个轮辋应只有 2 个 x 位置（前后轴），实际 ${JSON.stringify(xs)}`);
  const zs = [...new Set(rims.map((r) => r.at[2]))].sort((a, b) => a - b);
  assert.equal(zs.length, 2, `四个轮辋应只有 2 个 z 位置（左右侧），实际 ${JSON.stringify(zs)}`);
});

test('P17-A ⑺ 轮拱真正罩住轮胎（拱洞跨过胎顶，不是坐在胎上）', () => {
  // 轮胎外径包络必须落在对应轮拱的 x 跨度内，且拱脚起点低于胎顶
  for (const mudId of ['p022', 'p023', 'p024', 'p025']) {
    const mud = P(mudId);
    const mudBoxes = partBoxes(mud, catalog.parts['50745']);
    const mudX0 = Math.min(...mudBoxes.map((bx) => bx.x0));
    const mudX1 = Math.max(...mudBoxes.map((bx) => bx.x1));
    const mudY0 = Math.min(...mudBoxes.map((bx) => bx.y0));

    // 找到与轮拱 x 区间重叠的轮胎
    const nearTyre = tyresNear(mudX0, mudX1, mudId);
    assert.ok(nearTyre, `${mudId} 附近没有找到轮胎`);
    const tyreBoxes = partBoxes(nearTyre, catalog.parts['11209']);
    const tyreTop = Math.max(...tyreBoxes.map((bx) => bx.y1));
    const tyreX0 = Math.min(...tyreBoxes.map((bx) => bx.x0));
    const tyreX1 = Math.max(...tyreBoxes.map((bx) => bx.x1));

    // 拱脚起点必须低于胎顶 —— 否则是「坐在轮胎上」而不是「罩住轮胎」
    assert.ok(mudY0 < tyreTop - 0.1,
      `${mudId} 拱脚起点 y=${mudY0} 应低于胎顶 y=${tyreTop}（否则没罩住轮胎）`);
    // 轮胎的 x 跨度必须落在拱的 x 跨度内
    assert.ok(tyreX0 >= mudX0 - 1e-6 && tyreX1 <= mudX1 + 1e-6,
      `${mudId} 的 x 跨度 [${mudX0}, ${mudX1}] 应包住轮胎 x 跨度 [${tyreX0}, ${tyreX1}]`);
  }

  function tyresNear(x0, x1, mudId) {
    const tyres = model.parts.filter((p) => p.part === '11209');
    for (const t of tyres) {
      const tb = partBoxes(t, catalog.parts['11209']);
      const tx0 = Math.min(...tb.map((b) => b.x0));
      const tx1 = Math.max(...tb.map((b) => b.x1));
      if (tx0 >= x0 - 1e-6 && tx1 <= x1 + 1e-6) {
        // 前后拱各对应一个 x 段：前拱 x≈0..4，后拱 x≈8..12
        const mud = P(mudId);
        if (Math.abs((tx0 + tx1) / 2 - (mud.at[0] + 2)) < 4) return t;
      }
    }
    return null;
  }
});

// ─────────────────────────── ④ 结构校验 ───────────────────────────

test('P17-A ⑻ validate：零错误、零警告、单一连通块', () => {
  const res = validate(model, catalog, { seamAudit: true, motionAudit: true });
  const dump = (list) => list.map((e) => `${e.code}: ${e.msg}`).join('\n  ');
  assert.equal(res.errors.length, 0, `不应有 errors：\n  ${dump(res.errors)}`);
  assert.equal(res.warnings.length, 0, `不应有 warnings：\n  ${dump(res.warnings)}`);
  assert.equal(res.stats.connectedComponents, 1,
    `应为单一连通刚体，实际 ${res.stats.connectedComponents} 个连通块`);
});

test('P17-A ⑼ 零穿模：逐对校验，已声明贴合对的重叠量钉死', () => {
  // 必须用引擎的 partsCollide 而不是裸盒比较：
  // 轮件（11208/11209）是圆柱/圆环，外接方盒在 45° 方向比真实圆多出 r*(√2-1)。
  //
  // 已声明对（KNOWN_CONTACT_PAIRS）不豁免——而是**逐对量出实际重叠**并断言它落在
  // 实测的已知范围内（0.05~0.35 格）。这样一旦某个尺寸被改坏、重叠突然变大，测试立刻失败；
  // 而不是像「全量放行」那样把缺陷静默吞掉。
  const declared = new Set();
  for (const [a, rest] of KNOWN_CONTACT_PAIRS) {
    for (const b of Array.isArray(rest) ? rest : [rest]) declared.add([a, b].sort().join('|'));
  }

  const parts = model.parts;
  const measured = [];
  for (let i = 0; i < parts.length; i++) {
    const a = parts[i];
    const aDef = catalog.parts[a.part];
    const ab = partBoxes(a, aDef);
    for (let j = i + 1; j < parts.length; j++) {
      const c = parts[j];
      const cDef = catalog.parts[c.part];
      const cb = partBoxes(c, cDef);
      const key = [a.id, c.id].sort().join('|');
      const isDeclared = declared.has(key);
      const hit = partsCollide(a, aDef, ab, c, cDef, cb, isDeclared ? { wheelProximity: true } : {});
      if (!isDeclared) {
        assert.equal(hit, null, `${a.id}（${a.part}）与 ${c.id}（${c.part}）穿模，命中格 ${JSON.stringify(hit)}`);
      } else {
        // 已声明对：量出最大单轴重叠，确认它仍是「薄壁贴合级」而不是真的穿模
        let maxOv = 0;
        for (const x of ab) for (const y of cb) {
          const ox = Math.min(x.x1, y.x1) - Math.max(x.x0, y.x0);
          const oy = Math.min(x.y1, y.y1) - Math.max(x.y0, y.y0);
          const oz = Math.min(x.z1, y.z1) - Math.max(x.z0, y.z0);
          if (ox > 0 && oy > 0 && oz > 0) maxOv = Math.max(maxOv, Math.min(ox, oz));
        }
        measured.push({ a: a.id, b: c.id, overlap: maxOv });
      }
    }
  }

  // 已声明对必须真的存在重叠（否则声明是多余的，应删掉）
  assert.ok(measured.length > 0, 'KNOWN_CONTACT_PAIRS 里至少应有一对真实存在盒重叠，否则请清理声明');
  for (const m of measured) {
    assert.ok(m.overlap > 0.02,
      `${m.a} 与 ${m.b} 声明为贴合对，但实测重叠仅 ${m.overlap.toFixed(3)} 格——声明已失效，请从 KNOWN_CONTACT_PAIRS 删掉`);
    assert.ok(m.overlap < 0.36,
      `${m.a} 与 ${m.b} 的重叠达 ${m.overlap.toFixed(3)} 格，超出薄壁贴合上限 0.36——疑似零件尺寸被改坏`);
  }
});
