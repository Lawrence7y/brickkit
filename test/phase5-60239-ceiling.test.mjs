// Phase 5 包 C：60239 synthetic-control 六向输入 + B2 上界夹具诚实性。
//
// 本文件钉的是**「合成控制图不能被读成实拍证据」这条边界**，以及「60239 上界确实由工具算出、
// 且由独立预测产物而非真值复制」这两件事。它刻意不钉具体分数：
//   · 上界数值随工具改动会变（B2 家族覆盖、平移搜索都可能有微小变动），钉死数字只会变成维护负担；
//   · 真正必须钉死的是不变式：`available:true` / 字段完整 / `provenance.source='synthetic-control'`
//     / 既有 lantern·cottage·mecha 三条逐字不变 / 上界能由当前算法复算出来。
//
// 1) 合成清单：6 张、每张 `source:'synthetic-control'`、方位角/俯仰角/kind 正确、文件存在且 sha256 对得上、
//    **不得**出现 `kind:'interior'`（那是拆解实拍的语义，合成图冒充它就是伪造证据）。
// 2) 夹具：60239 B2 条目字段完整、`available:true`、带 `synthetic-control` 来源标注；
//    既有三条模型的数值逐字不变、且**不得**被塞进 `provenance`（历史条目没有来源声明，不能替它补）。
// 3) `bench-model-tiers --suite --pred-dir`：60239 不再 `ceiling-missing`、`selfCompareSamples` 为空、
//    `pendingRealPhotoEvidence` 明确保留。
// 4) 纯函数：`ceilingSourceKind` / `buildReproduce` 的边界（缺省不写 provenance、reproduce 不丢条目）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  computeReachCeiling, buildReproduce, PART_F1_CEILINGS_SCHEMA, DEFAULT_SEARCH,
} from '../tools/part-reach-ceiling.mjs';
import { ceilingSourceKind, runPlaybookSuiteBenchmark } from '../tools/bench-model-tiers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const SYN_PHOTOS = 'bench/fixtures/60239.synthetic.photos.json';
const SYN_DIR = 'bench/fixtures/60239-synthetic-photos';
const CEILINGS = 'bench/fixtures/part-f1-ceilings.v1.json';

/** 六向控制图的规范机位：四向平视 el=5 + 顶视 el=88 + 底视 el=-88。 */
const EXPECTED_VIEWS = [
  { id: 'flat_0', azimuth: 0, elevation: 5, kind: 'exterior' },
  { id: 'flat_90', azimuth: 90, elevation: 5, kind: 'exterior' },
  { id: 'flat_180', azimuth: 180, elevation: 5, kind: 'exterior' },
  { id: 'flat_270', azimuth: 270, elevation: 5, kind: 'exterior' },
  { id: 'top', azimuth: 0, elevation: 88, kind: 'top' },
  { id: 'bottom', azimuth: 0, elevation: -88, kind: 'bottom' },
];

// ---------------------------------------------------------------- 1) 合成控制图清单

test('合成清单：六向齐备、逐张标 source=synthetic-control、绝不冒充 interior 实拍拆解', () => {
  const set = readJSON(SYN_PHOTOS);
  assert.equal(set.model, '60239');
  assert.equal(set.source, 'synthetic-control', '清单顶层必须自发声明来源，读者不必逐张推断');
  assert.equal(set.photos.length, EXPECTED_VIEWS.length, '必须恰好六张：四向平视 + 顶 + 底');

  for (const want of EXPECTED_VIEWS) {
    const p = set.photos.find((x) => x.id === want.id);
    assert.ok(p, `缺少机位 ${want.id}`);
    assert.equal(p.source, 'synthetic-control', `${want.id}: 每张都必须显式标注 synthetic-control`);
    assert.equal(p.azimuth, want.azimuth, `${want.id}: 方位角`);
    assert.equal(p.elevation, want.elevation, `${want.id}: 俯仰角`);
    assert.equal(p.kind, want.kind, `${want.id}: kind 必须与机位一致（顶/底不能写成 exterior）`);
  }

  // `interior` 是「拆开拍内部」的实拍语义：合成图写它就是伪造证据。
  assert.ok(
    set.photos.every((p) => p.kind !== 'interior'),
    '合成控制图不得标 interior——那是实物拆解照的语义',
  );
  // 同样的理由：`poseSource:'measured'` 会声称机位是量测出来的。
  for (const p of set.photos) assert.notEqual(p.poseSource, 'measured', `${p.id}: 合成图不得声称机位是实测`);
});

test('合成清单：每张文件都在盒内、sha256 与声明一致、尺寸与 capture.render 自洽', () => {
  const set = readJSON(SYN_PHOTOS);
  const render = set.capture?.render;
  assert.ok(render, 'capture.render 必须写明渲染参数，读者才能复现同一组图');
  assert.ok(typeof render.command === 'string' && render.command.includes('cli/brickkit.mjs render'), '必须给出可照抄的渲染命令');

  for (const p of set.photos) {
    const abs = path.join(ROOT, SYN_DIR, p.file);
    assert.ok(fs.existsSync(abs), `${p.id}: 文件 ${SYN_DIR}/${p.file} 不存在`);
    const sha = createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    assert.equal(p.sha256, sha, `${p.id}: sha256 与磁盘文件不符（改图必须同步改清单）`);
    assert.equal(p.width, render.width, `${p.id}: width 必须与渲染参数一致`);
    assert.equal(p.height, render.height, `${p.id}: height 必须与渲染参数一致`);
  }
});

// ---------------------------------------------------------------- 2) B2 上界夹具

test('夹具：60239 B2 条目字段完整、available:true、带 synthetic-control 来源标注', () => {
  const c = readJSON(CEILINGS);
  assert.equal(c.schema, PART_F1_CEILINGS_SCHEMA);
  const e = c.models['60239'];
  assert.ok(e, '夹具里必须有 60239 条目（否则 bench-model-tiers 会以 ceiling-missing fail-closed）');

  // schema 依赖的必填字段：少任何一个都会被 part-f1-gate 判成 ceiling-missing。
  for (const key of ['tier', 'truth', 'occupancy', 'available', 'gtParts', 'reach', 'reachColor',
    'gtEdges', 'inducedEdges', 'partOnlyMax', 'partColorMax', 'connMax', 'shift']) {
    assert.ok(Object.prototype.hasOwnProperty.call(e, key), `60239 条目缺字段 ${key}`);
  }
  assert.equal(e.tier, 'B2', '60239 是全家族件模型，层级必须是 B2');
  assert.equal(e.available, true, '可用性必须是 true——false 会被门禁读成「上界为 0」而不是「没标定」');
  assert.equal(e.truth, 'examples/60239.brick.json');
  assert.equal(e.gtParts, 91, '真值件数必须是 60239 的 91 件');
  assert.ok(Number.isFinite(e.partOnlyMax) && e.partOnlyMax >= 0 && e.partOnlyMax <= 1);
  assert.ok(Number.isFinite(e.partColorMax) && e.partColorMax >= 0 && e.partColorMax <= 1);
  assert.ok(Number.isFinite(e.connMax) && e.connMax >= 0 && e.connMax <= 1);
  assert.equal(e.shift.length, 3);
  assert.ok(e.reach <= e.gtParts, 'reach 不得超过真值件数');
  assert.ok(e.reachColor <= e.reach, 'reachColor 不得超过 reach');

  // 诚实性标注：合成控制图算出来的上界必须自带来源，下游才可能把它和实拍分开读。
  assert.equal(e.provenance?.source, 'synthetic-control', '60239 的上界来自合成控制图，必须标注');
  assert.ok(typeof e.provenance?.note === 'string' && e.provenance.note.length > 0, 'provenance.note 要写清占据体怎么来的');
  assert.equal(ceilingSourceKind(e), 'synthetic-control');

  // 占据体必须是**独立预测产物**，不能是真值自己：路径同源就是自比，上界失去意义。
  assert.notEqual(e.occupancy, e.truth, 'occupancy 不得等于 truth（那就是自比冒充当上界）');
  assert.ok(e.occupancy.includes('60239.pa.brick.json'), 'occupancy 必须指向独立生成的 .pa.brick.json 产物');
});

test('夹具：既有 lantern / cottage / mecha 三条数值逐字不变，且不得被塞入 provenance', () => {
  const c = readJSON(CEILINGS);
  // 冻结的 2026-12-04 实测值（见 test/part-f1-ceiling.test.mjs 同表）：包 C 只允许新增 60239 条目，
  // 不许顺手改别人的上界——那会让「上界为什么变了」无从追溯。
  const frozen = {
    lantern: { tier: 'B1a', reach: 84, reachColor: 6, gtParts: 88, gtEdges: 112, inducedEdges: 100, partOnlyMax: 0.977, partColorMax: 0.128, connMax: 0.943 },
    cottage: { tier: 'B1b', reach: 66, reachColor: 31, gtParts: 77, gtEdges: 203, inducedEdges: 96, partOnlyMax: 0.923, partColorMax: 0.574, connMax: 0.642 },
    mecha: { tier: 'B2', reach: 57, reachColor: 16, gtParts: 87, gtEdges: 481, inducedEdges: 191, partOnlyMax: 0.792, partColorMax: 0.311, connMax: 0.568 },
  };
  for (const [id, want] of Object.entries(frozen)) {
    const e = c.models[id];
    assert.ok(e, `既有条目 ${id} 不得被删除`);
    for (const [k, v] of Object.entries(want)) assert.equal(e[k], v, `${id}.${k} 必须逐字不变`);
    assert.equal(Object.prototype.hasOwnProperty.call(e, 'provenance'), false,
      `${id}: 历史条目没有声明来源，不能替它补一个 provenance（那是在给出没有依据的断言）`);
    assert.equal(ceilingSourceKind(e), 'unknown', `${id}: 无来源声明只能读成 unknown，不得默认读成 real-photo`);
  }
});

test('夹具：60239 上界能由当前算法从独立产物复算出来（不是手填数字）', () => {
  const c = readJSON(CEILINGS);
  const e = c.models['60239'];
  assert.ok(fs.existsSync(path.join(ROOT, e.truth)), `真值 ${e.truth} 必须存在`);
  if (!fs.existsSync(path.join(ROOT, e.occupancy))) {
    // `out/` 是本地中间产物（.gitignore）：缺失时只能跳过复算，不能把数字当成已验证。
    assert.ok(e.occupancy.startsWith('out/'), `只有 out/ 下的产物允许缺失（本地中间物不入库），收到 ${e.occupancy}`);
    return;
  }
  const r = computeReachCeiling({ truthPath: e.truth, occupancyPath: e.occupancy, familyTier: e.tier });
  assert.equal(r.gtParts, e.gtParts, '真值件数必须与夹具一致');
  assert.equal(r.partOnlyMax, e.partOnlyMax, 'Part-only 上界与夹具不一致（改算法就要重跑夹具，别改表）');
  assert.equal(r.partColorMax, e.partColorMax, 'Part+Color 上界与夹具不一致');
  assert.equal(r.connMax, e.connMax, '连接上界与夹具不一致');
  assert.deepEqual(r.shift, e.shift, '平移必须可复现');
});

// ---------------------------------------------------------------- 3) 上界工具的可选 provenance（向后兼容）

test('上界工具：不给 source 时不产出 provenance（历史回包口径逐字不变）', () => {
  const tower = {
    format: 'brickbuild',
    version: '0.3',
    meta: { name: 'solid', front: '+z' },
    parts: [
      { id: 'a1', part: '3001', color: 71, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'a2', part: '3001', color: 71, at: [0, 3, 0], rot: 0, step: 2 },
    ],
    steps: [{ n: 1 }, { n: 2 }],
  };
  const plain = computeReachCeiling({ truthModel: tower, occupancyModel: tower, familyTier: 'B2' });
  assert.equal(Object.prototype.hasOwnProperty.call(plain, 'provenance'), false,
    '缺省不得出现 provenance：历史三条条目就是靠这一点保持逐字不变');
  assert.deepEqual(plain.search, { ...DEFAULT_SEARCH });

  // 给了 source 才出现，且只带 source（或 source+note）——它绝不参与任何上界计算。
  const tagged = computeReachCeiling({
    truthModel: tower, occupancyModel: tower, familyTier: 'B2', source: 'synthetic-control',
  });
  assert.deepEqual(tagged.provenance, { source: 'synthetic-control' });
  for (const k of ['reach', 'reachColor', 'partOnlyMax', 'partColorMax', 'connMax', 'shift']) {
    assert.deepEqual(tagged[k], plain[k], `provenance 只做标注，不得改变 ${k}`);
  }

  const withNote = computeReachCeiling({
    truthModel: tower, occupancyModel: tower, familyTier: 'B2', source: 'synthetic-control', provenanceNote: '六向控制图',
  });
  assert.deepEqual(withNote.provenance, { source: 'synthetic-control', note: '六向控制图' });
});

test('ceilingSourceKind：合成/未知/其它来源三分类，绝不把「无声明」默认读成实拍', () => {
  assert.equal(ceilingSourceKind({ provenance: { source: 'synthetic-control' } }), 'synthetic-control');
  assert.equal(ceilingSourceKind({ provenance: { source: '  synthetic-control  ' } }), 'synthetic-control', '首尾空白不得破坏判定');
  assert.equal(ceilingSourceKind({ provenance: { source: 'real-photo' } }), 'real-photo');
  assert.equal(ceilingSourceKind({ provenance: { source: 'some-new-source' } }), 'some-new-source', '未知来源原样回包，不白名单放行');
  assert.equal(ceilingSourceKind({}), 'unknown');
  assert.equal(ceilingSourceKind(null), 'unknown');
  assert.equal(ceilingSourceKind({ provenance: { source: '' } }), 'unknown', '空串不等于声明');
  assert.equal(ceilingSourceKind({ provenance: { source: 42 } }), 'unknown', '非字符串不得被 String() 强行变成来源名');
});

test('buildReproduce：基线四条永远在、既有条目不被覆盖、追加项按字符串去重', () => {
  const base = buildReproduce(null, []);
  assert.equal(base.length, 4, '缺省包含脚手架、搭建、冻结取色与上界复算');
  assert.ok(base.some((cmd) => cmd.startsWith('node tools/restore-trackb-scaffold-colors.mjs lantern ')));

  const kept = buildReproduce({ reproduce: ['node tools/part-reach-ceiling.mjs --model 60239'] }, []);
  assert.equal(kept.length, 5, '既有条目必须保留（重写一次不能丢掉别人加的命令）');
  assert.ok(kept.includes('node tools/part-reach-ceiling.mjs --model 60239'));

  const dedup = buildReproduce({ reproduce: ['node a.mjs'] }, ['node a.mjs', ' node b.mjs ', 'node b.mjs', '']);
  assert.deepEqual(dedup.filter((x) => x.startsWith('node a.mjs') || x.startsWith('node b.mjs')),
    ['node a.mjs', 'node b.mjs'], '重复与空白项必须被折掉');
});

// ---------------------------------------------------------------- 4) bench-model-tiers 的诚实语义

/**
 * 在仓库内 `.tmp/` 下建一个「独立预测产物」目录：`60239.pa.brick.json` 是一个**与真值不同**的
 * 最小合法模型（两件 3001 塔）。它只用来触发 `--pred-dir` 的换 pred 路径，不需要与真值相似——
 * 本组测试钉的是「上界条目能被读到、合成来源被诚实标注」，不是分数。
 */
function makeIndependentPredDir(t) {
  const root = path.join(ROOT, '.tmp');
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'pkg-c-60239-pred-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const model = {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: '60239-pa-placeholder', front: '+z' },
    parts: [
      { id: 'p1', part: '3001', color: 71, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'p2', part: '3001', color: 71, at: [0, 3, 0], rot: 0, step: 2 },
    ],
    steps: [{ n: 1 }, { n: 2 }],
  };
  fs.writeFileSync(path.join(dir, '60239.pa.brick.json'), `${JSON.stringify(model, null, 2)}\n`);
  return dir;
}

test('suite --pred-dir：60239 不再 ceiling-missing、selfCompareSamples 为空、实拍证据仍 pending', async (t) => {
  const predDir = makeIndependentPredDir(t);
  const bench = await runPlaybookSuiteBenchmark({
    predDir, ceilingsPath: CEILINGS, maxCallsPerSample: 6, maxTimeMs: 60000,
  });

  const s = bench.samples.find((x) => x.id === '60239');
  assert.ok(s, '套组必须含 60239 样本');
  assert.equal(s.predSource, 'pred-dir', '给了 --pred-dir 且目录里有产物时必须真的换 pred');
  assert.equal(s.pendingTruthModel, false, '60239 现在有独立产物 + 真值，必须真评测');

  // 核心断言：上界条目被读到 → 门禁不再 ceiling-missing，而是按真实门槛判。
  assert.ok(s.partF1Gate, '有上界时评过的样本必须透出门禁结论');
  assert.notEqual(s.partF1Gate.code, 'ceiling-missing', '60239 的上界必须已被夹具覆盖');
  assert.ok(['part-only-low', 'part-color-low', 'conn-low', 'regression', null].includes(s.partF1Gate.code),
    `门禁 code 只能是真实门槛类或 null，收到 ${s.partF1Gate.code}`);
  assert.ok(s.partF1Gate.required.partOnlyMin > 0, '门槛必须由真实上界算出，而不是 ceiling-missing 时的 0');

  // 诚实语义：就算门禁绿了，也还是「合成控制图」，实拍证据依旧 pending。
  assert.equal(s.ceilingSource, 'synthetic-control', '样本必须自带来源类别');
  assert.deepEqual(bench.syntheticControlSamples, ['60239'], '合成来源样本名单必须逐条对上');
  assert.equal(bench.pendingRealPhotoEvidence.length, 1);
  assert.equal(bench.pendingRealPhotoEvidence[0].id, '60239');
  assert.ok(typeof bench.pendingRealPhotoEvidence[0].reason === 'string' && bench.pendingRealPhotoEvidence[0].reason.length > 0,
    'pending 实拍证据必须写清理由，不能只给一个裸 id');

  // 自比必须为空：60239 的 pred 与 gt 是两份不同文件，不能出现「拿真值当产物」的假绿。
  assert.deepEqual(bench.selfCompareSamples, [], '套组里不得出现自比样本');

  // 逐模型汇总也要能看到上界来自合成控制图。
  const entry = bench.partF1Summary.models.find((m) => m.id === '60239');
  assert.equal(entry.ceilingSource, 'synthetic-control');
  assert.equal(entry.ceilings.partOnlyMax, readJSON(CEILINGS).models['60239'].partOnlyMax,
    '门禁用的上界必须与夹具同值');
});

test('suite 默认路径：不输出新增的合成/实拍字段（既有回包口径不变）', async () => {
  const bench = await runPlaybookSuiteBenchmark({ maxCallsPerSample: 6, maxTimeMs: 60000 });
  for (const key of ['syntheticControlSamples', 'pendingRealPhotoEvidence', 'predDirSamples', 'partF1Summary']) {
    assert.equal(Object.prototype.hasOwnProperty.call(bench, key), false,
      `默认路径不得输出 ${key}（新字段只在 --pred-dir 模式下出现）`);
  }
  // 默认路径下 60239 没有独立产物 → 继续 pending-truth-model，而不是凭空多一条满分为 1 的样本。
  const s = bench.samples.find((x) => x.id === '60239');
  assert.equal(s.pendingTruthModel, true);
  assert.equal(s.failureStage, 'pending-truth-model');
  assert.equal(Object.prototype.hasOwnProperty.call(s, 'ceilingSource'), false);
});

test('suite --ceilings -：没有上界时仍 fail-closed 成 ceiling-missing（不得因为条目存在就放行）', async (t) => {
  const predDir = makeIndependentPredDir(t);
  const bench = await runPlaybookSuiteBenchmark({
    predDir, ceilingsPath: '-', maxCallsPerSample: 6, maxTimeMs: 60000,
  });
  const s = bench.samples.find((x) => x.id === '60239');
  assert.equal(s.partF1Gate.code, 'ceiling-missing', '`--ceilings -` 必须仍然 fail-closed');
  assert.deepEqual(bench.pendingRealPhotoEvidence, [], '没有上界条目就无从判断来源，不得凭空报合成来源');
});
