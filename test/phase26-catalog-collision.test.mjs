/**
 * Phase 26：全目录碰撞回归检查
 *
 * 用项目实际合并逻辑加载全部零件，检查 partBoxes 健全性；对 19 件薄玻璃/窗扇与
 * 4585 / 42446 / 28974a 三件支架逐个验证真实碰撞行为（同坐标拒绝、validate overlap、
 * 远处合法）。自定义 occupies:false 的非实体语义单独验证，不把目录玻璃的已知漏检当预期。
 *
 * 复验：node --test test/phase26-catalog-collision.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { loadRepoCatalog } from '../src/core/builder/catalog-source.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { partConnectors, validate } from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';

/** 19 件薄玻璃/窗扇（目录里被误标 occupies:false，修复后应为实体） */
const THIN_GLASS_IDS = Object.freeze([
  '2494', '2529', '3762', '3854', '4133', '6237', '7757', '30045', '30046', '30321',
  '38320', '42509', '51266', '57895', '60601', '60602', '65066', '3855a', '3855b',
]);
/** 三件缺 vH/dir 的支架 */
const BRACKET_IDS = Object.freeze(['4585', '42446', '28974a']);
const TARGET_IDS = Object.freeze([...THIN_GLASS_IDS, ...BRACKET_IDS]);

/** 代表性朝向：默认 + 三个旋转 + 四个侧装 */
const POSES = Object.freeze([
  { name: 'default', rot: 0, up: '+y' },
  { name: 'rot90', rot: 90, up: '+y' },
  { name: 'rot180', rot: 180, up: '+y' },
  { name: 'rot270', rot: 270, up: '+y' },
  { name: 'side+z', rot: 0, up: '+z' },
  { name: 'side-z', rot: 0, up: '-z' },
  { name: 'side+x', rot: 0, up: '+x' },
  { name: 'side-x', rot: 0, up: '-x' },
]);

const probe = (id, pose) => ({ id: `probe_${id}`, part: id, at: [0, 0, 0], rot: pose.rot, up: pose.up, snot: 0 });
const clone = (v) => JSON.parse(JSON.stringify(v));

/** 校验一块盒：有限且正尺寸；返回问题描述或 null */
function boxIssue(b, i) {
  if (!b || typeof b !== 'object') return `box#${i} 非对象`;
  const vals = [b.x0, b.x1, b.y0, b.y1, b.z0, b.z1];
  if (vals.some((v) => typeof v !== 'number' || !Number.isFinite(v))) return `box#${i} 非有限：${JSON.stringify(b)}`;
  if (b.x1 <= b.x0 || b.y1 <= b.y0 || b.z1 <= b.z0) return `box#${i} 退化：${JSON.stringify(b)}`;
  return null;
}

/** 对指定 def 在全部朝向下取 partBoxes，返回 {throw, nonfinite, degenerate, empty} 分类失败项 */
function scanDef(id, def) {
  const failures = [];
  for (const pose of POSES) {
    let boxes;
    try { boxes = partBoxes(probe(id, pose), def); }
    catch (err) { failures.push({ category: 'throw', pose: pose.name, detail: err?.message || String(err) }); continue; }
    if (!Array.isArray(boxes)) { failures.push({ category: 'not-array', pose: pose.name, detail: typeof boxes }); continue; }
    if (!boxes.length) { failures.push({ category: 'empty', pose: pose.name, detail: `occupies=${def.occupies}` }); continue; }
    for (let i = 0; i < boxes.length; i++) {
      const issue = boxIssue(boxes[i], i);
      if (issue) { failures.push({ category: issue.includes('非有限') ? 'non-finite' : 'degenerate', pose: pose.name, detail: issue }); break; }
    }
  }
  return failures;
}

function reportFailures(label, failures) {
  const byCat = new Map();
  for (const f of failures) {
    if (!byCat.has(f.category)) byCat.set(f.category, new Map());
    const m = byCat.get(f.category);
    if (!m.has(f.id)) m.set(f.id, []);
    m.get(f.id).push(`${f.pose}:${f.detail}`);
  }
  const lines = [];
  for (const [cat, m] of byCat) {
    lines.push(`${cat}(${m.size} 件): ${[...m.keys()].join(',')}`);
    for (const [id, msgs] of m) lines.push(`  ${id} ${msgs[0].slice(0, 110)}`);
  }
  return `${label}：${failures.length} 处异常\n${lines.join('\n')}`;
}

// ── 1. 目录完整性（防删目录绕过）──
test('全目录由项目合并逻辑加载，22 件目标件号存在', () => {
  const catalog = loadRepoCatalog();
  assert.ok(catalog?.parts && typeof catalog.parts === 'object', 'loadRepoCatalog 必须返回 parts');
  assert.ok(Object.keys(catalog.parts).length > 4000, '合并目录零件数应 >4000，疑似被删减');
  assert.ok(catalog.curated && catalog.ext, '应返回 curated/ext 两套来源，证明用真实合并口径');
  const missing = TARGET_IDS.filter((id) => !catalog.parts[id]);
  assert.equal(missing.length, 0, `目标件号被删出目录：${missing.join(',')}`);
});

// ── 2. 全目录 partBoxes 健全性（目录件一律要实体盒，空盒不算通过）──
test('全目录 partBoxes 在 8 种朝向下无抛错 / 非有限值 / 空盒 / 退化盒', () => {
  const catalog = loadRepoCatalog();
  const failures = [];
  for (const [id, def] of Object.entries(catalog.parts)) {
    for (const f of scanDef(id, def)) failures.push({ id, ...f });
  }
  assert.equal(failures.length, 0, reportFailures('全目录扫描', failures));
});

// ── 3. 自定义非实体语义 vs 目录玻璃实体（不把已知漏检当预期）──
test('自定义 occupies:false 空盒合法；19 件目录玻璃必须是有实体的碰撞盒', () => {
  // 自定义件显式声明非实体：partBoxes 返回 [] 是项目语义（合法嵌窗等场景）。
  const customDef = { name: 'custom non-entity glass', kind: 'panel', size: [2, 1], h: 1, occupies: false };
  assert.deepEqual(partBoxes({ part: 'custom-glass', at: [0, 0, 0] }, customDef), [], '自定义非实体件允许空盒');

  // 目录里的 19 件玻璃是实物玻璃，修复后必须给出实体盒；不能用 occupies:false 漏检。
  const catalog = loadRepoCatalog();
  for (const id of THIN_GLASS_IDS) {
    const def = catalog.parts[id];
    assert.ok(def, `${id} 不在目录`);
    const boxes = partBoxes(probe(id, POSES[0]), def);
    assert.ok(boxes.length > 0, `${id} 目录玻璃应有实体盒，实测 occupies=${def.occupies} 且 partBoxes=[]（已知漏检，不是预期）`);
    for (let i = 0; i < boxes.length; i++) assert.equal(boxIssue(boxes[i], i), null, `${id} ${boxIssue(boxes[i], i)}`);
  }
});

// ── 4. 22 件逐个验证真实碰撞行为 ──
test('19 件玻璃 + 3 件支架：首件可放置、同坐标 collision、validate overlap、远处合法', () => {
  const catalog = loadRepoCatalog();
  for (const id of TARGET_IDS) {
    // 首件可放置
    const b = createBuilder({ catalog, meta: { name: `place-${id}` } });
    assert.doesNotThrow(() => b.add(id, 0, { at: [0, 0, 0], step: 1, id: 'first' }), `${id} 首件应能放置`);

    // 同坐标重复放置必须被 collision 拒绝（防「空盒吞掉碰撞」）
    const dup = b.tryAdd(id, 0, { at: [0, 0, 0], step: 2, id: 'duplicate' });
    assert.equal(dup.ok, false, `${id} 同坐标 tryAdd 必须被拒，实测 ok=true（碰撞漏检）`);
    assert.equal(dup.error, 'collision', `${id} 拒绝原因应为 collision，实测 ${dup.error}`);

    // 正常构建两件（远处），复制模型后仅改位置交给独立 validate
    const two = createBuilder({ catalog, meta: { name: `validate-${id}` } });
    two.add(id, 0, { at: [0, 0, 0], step: 1, id: 'left' });
    two.add(id, 0, { at: [100, 0, 100], step: 2, id: 'right' });
    const farModel = clone(two.model());
    const farResult = validate(farModel, catalog);
    assert.equal(farResult.errors.filter((e) => e.code === 'overlap').length, 0, `${id} 远处两件不应 overlap`);

    const overlapModel = clone(farModel);
    overlapModel.parts.find((p) => p.id === 'right').at = [0, 0, 0];
    const overlapResult = validate(overlapModel, catalog);
    assert.ok(
      overlapResult.errors.some((e) => e.code === 'overlap' && e.parts.includes('left') && e.parts.includes('right')),
      `${id} 同坐标应报 overlap（实测 errors=${JSON.stringify(overlapResult.errors.slice(0, 2))}）`,
    );
  }
});

// ── 5. 支架反隐藏：按目录真实接口配对，候选能落位且 validate 无误 ──
test('4585 / 42446 / 28974a 用真实接口配对，findCandidates 不隐藏且落位合法', () => {
  const catalog = loadRepoCatalog();
  for (const id of BRACKET_IDS) {
    const def = catalog.parts[id];
    assert.ok(def, `${id} 不在目录`);

    // 从目录连接器取真实接口：支架底部 antistud 受体 + 侧凸点，二者至少其一可用。
    const conn = partConnectors(probe(id, POSES[0]), def);
    const bottomRec = conn.receptors.find((r) => r.kind === 'antistud' && r.dir === '+y');
    const sideStud = conn.studs.find((s) => s.kind === 'side');
    assert.ok(bottomRec || sideStud, `${id} 目录既无底部 antistud 也无侧凸点，无法做真实接口核查`);

    // 用 3001 顶凸点作为配对证据：其 studs 与支架底部 antistud 同属 stud/antistud 族。
    if (bottomRec) {
      const baseDef = catalog.parts['3001'];
      const baseConn = partConnectors({ id: 'base', part: '3001', at: [0, 0, 0], rot: 0, up: '+y', snot: 0 }, baseDef);
      assert.ok(baseConn.studs.some((s) => s.kind === 'top'), '3001 应有顶凸点，可与支架底部 antistud 配对');
    }

    const b = createBuilder({ catalog, meta: { name: `candidates-${id}` } });
    const base = b.add('3001', 0, { at: [0, 0, 0], step: 1, id: 'base' });
    const candidates = b.findCandidates(id, { on: base.id });
    assert.ok(Array.isArray(candidates) && candidates.length > 0, `${id} 应有可用扣合候选（findCandidates 不得隐藏）`);

    let placed = false;
    for (const cand of candidates.slice(0, 4)) {
      const res = b.tryAdd(id, 0, {
        on: cand.on, stud: cand.stud, receptor: cand.receptor,
        ...(cand.rot !== undefined ? { rot: cand.rot } : {}),
        ...(cand.up !== undefined ? { up: cand.up } : {}),
        step: 2,
      });
      if (res.ok) { placed = true; break; }
    }
    assert.ok(placed, `${id} 候选均无法真实落位`);
    assert.equal(b.validate().errors.length, 0, `${id} 落位后 validate 应无 errors`);
  }
});
