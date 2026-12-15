// 照片基准的**评分类代码指纹**回归：三份真实基准必须把本轮新增的 diff 子模块锁进 manifest，
// 且「删一条绑定 / 换一个路径 / 改一个字节」都必须让门禁变红。
//
// 为什么单独一个文件而不是并进 `test/photo-benchmark.test.mjs`：那份文件的历史夹具只测
// 「绑定/锚/freeze 机制」（它们不 import 也不运行这些评分子模块），且本任务禁止改其断言。
// 这里用独立的绑定表 `SCORING_BINDING_PATHS`（唯一真源在 bench/run-photo-benchmark.mjs）
// 对三份真实基准逐份核对：表内容、绑定是否齐全、路径是否被替换、blob 是否与工作树一致。
//
// 分工（与 runner 一致）：
//   · 结构（缺槽位 / 路径替换 / 条目破损）→ checkScoringBindings + checkBindingSlots + freeze 拒绝；
//   · 内容（字节漂移）→ verifyBindings 的 blob 比对（freeze 必须能重绑，所以结构检查不碰字节）。
//
// 正式清单判别：不能靠「manifest 里还剩几条评分绑定」来判断是否启用（整组删光会看不见）。
// runner 用 `officialBenchmarkSignals()` 的两类可审计信号（仓库代码绑定路径 / 受判定标准指纹保护的
// 多视角 + scale 配置特征）兼定正式基准，这里逐份断言三份真实基准都有信号，而合成夹具一条都没有。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ROOT,
  SCORING_BINDING_PATHS,
  checkScoringBindings,
  scoringBindingTrails,
  requiredFixedTrails,
  checkBindingSlots,
  verifyBindings,
  runFreeze,
  officialBenchmarkSignals,
  isOfficialBenchmarkManifest,
} from '../bench/run-photo-benchmark.mjs';
import { hashFile } from '../bench/lib/blob-hash.mjs';

const readJSON = (abs) => JSON.parse(fs.readFileSync(abs, 'utf8'));
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const clone = (v) => JSON.parse(JSON.stringify(v));
const sorted = (list) => list.slice().sort();
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bk-astra-bindings-'));

const MANIFESTS = [
  'bench/manifests/lantern-gt.v1.json',
  'bench/manifests/cottage.v1.json',
  'bench/manifests/mecha.v1.json',
];

/** 与 SCORING_BINDING_PATHS 逐字对照的期望值。删掉表里任何一项（连同 manifest 里的绑定）
 *  都会让这条断言先红——否则「表 + 绑定」一起删就能悄悄绕过门禁。 */
const EXPECTED_SCORING = {
  'code.diffPhotoScope': 'src/core/diff/photo-scope.js',
  'code.diffRollEvidence': 'src/core/diff/roll-evidence.js',
  'code.diffMaskEvidence': 'src/core/diff/mask-evidence.js',
  'code.diffPoseRecord': 'src/core/diff/pose-record.js',
  'code.diffCalibrate': 'src/core/diff/calibrate.js',
  'code.diffReport': 'src/core/diff/report.js',
  'code.diffExt': 'src/core/diff/diff-ext.js',
  'code.mechanismPose': 'src/core/mechanism-pose.js',
};

test('绑定表：本轮 8 个评分子模块的 trail 与路径被逐字钉住', () => {
  assert.deepEqual(SCORING_BINDING_PATHS, EXPECTED_SCORING);
  const trails = Object.keys(SCORING_BINDING_PATHS);
  const paths = Object.values(SCORING_BINDING_PATHS);
  assert.equal(trails.length, 8);
  assert.equal(new Set(paths).size, 8, '8 个槽位必须指向 8 个不同文件（不允许两槽共用一份源码）');
  for (const p of paths) {
    assert.ok(fs.existsSync(path.join(ROOT, p)), `绑定表指向的文件必须存在：${p}`);
    assert.ok(fs.statSync(path.join(ROOT, p)).size > 0, `绑定表指向的文件不能是空文件：${p}`);
  }
});

test('评分子模块真的在评分链路上：绑定指向的是 diff 门面与 CPU 渲染的 import 目标', () => {
  // 只核对「绑的是评分链路实际 import 的模块」，防止有人把绑定换成名字相近的旁路文件。
  const diffFacade = readText('src/core/diff.js');
  for (const mod of ['photo-scope', 'roll-evidence', 'mask-evidence', 'pose-record', 'report', 'calibrate', 'diff-ext']) {
    assert.match(diffFacade, new RegExp(`from '\\./diff/${mod}\\.js'`),
      `src/core/diff.js 必须 import ./diff/${mod}.js（否则绑定锁的不是评分链路）`);
  }
  assert.match(readText('src/core/diff/render-session.js'), /from '\.\.\/mechanism-pose\.js'/,
    'render-session.js（code.viewerHtml 绑定目标）必须 import ../mechanism-pose.js');
});

for (const rel of MANIFESTS) {
  test(`${rel}：8 条评分模块绑定齐全、路径唯一、blob/bytes 与工作树一致`, () => {
    const manifest = readJSON(path.join(ROOT, rel));

    // 1) 槽位齐全（声明了任意一条 → 8 条全必填）
    assert.deepEqual(sorted(scoringBindingTrails(manifest)), sorted(Object.keys(EXPECTED_SCORING)),
      `${rel} 必须绑定全部 8 个评分子模块（少一条就说明本轮指纹没补齐）`);
    const scoring = checkScoringBindings(manifest);
    assert.equal(scoring.enforced, true);
    assert.equal(scoring.checked, 8);
    assert.deepEqual(scoring.problems, [], `${rel} 评分模块绑定结构不合法：${JSON.stringify(scoring.problems)}`);
    assert.equal(scoring.ok, true);

    // 2) 逐条核对路径 / blob / bytes（内容漂移在这里提前失败，而不是等 --verify 才发现）
    for (const [trail, expectedPath] of Object.entries(EXPECTED_SCORING)) {
      const key = trail.replace(/^code\./, '');
      const binding = manifest.code[key];
      assert.ok(binding, `${rel} 缺 code.${key}`);
      assert.equal(binding.path, expectedPath, `${rel} 的 ${trail} 路径被替换`);
      const actual = hashFile(ROOT, expectedPath);
      assert.equal(binding.blob, actual.blob,
        `${rel} 的 ${trail} blob 与工作树不符：改动 ${expectedPath} 后需要 --freeze 重冻`);
      assert.equal(binding.bytes, actual.bytes, `${rel} 的 ${trail} bytes 与实际文件长度不符`);
      assert.ok(binding.bytes > 0);
    }

    // 3) verifyBindings 对这 8 条逐条 ok（与 runner 的 hash 阶段同口径）
    const rows = verifyBindings(manifest).filter((r) => r.trail in EXPECTED_SCORING);
    assert.equal(rows.length, 8);
    assert.deepEqual(rows.filter((r) => !r.ok).map((r) => `${r.trail}:${r.reason}`), []);

    // 4) 槽位完整性门禁与 freeze 共用同一份推导：8 条必须出现在 requiredFixedTrails 里
    assert.deepEqual(sorted(requiredFixedTrails(manifest).filter((t) => t.startsWith('code.') && t in EXPECTED_SCORING)),
      sorted(Object.keys(EXPECTED_SCORING)));
    const slots = checkBindingSlots(manifest);
    assert.equal(slots.ok, true, `${rel} 绑定槽位不完整：${JSON.stringify(slots.problems)}`);
  });
}

test('真实基准：删掉任意一条评分绑定都必须被三重检出（结构 / 槽位 / freeze 拒绝）', () => {
  const anchorDir = tmpDir();
  try {
    for (const rel of MANIFESTS) {
      const manifest = readJSON(path.join(ROOT, rel));
      for (const [trail, expectedPath] of Object.entries(EXPECTED_SCORING)) {
        const dropped = clone(manifest);
        delete dropped.code[trail.replace(/^code\./, '')];

        const scoring = checkScoringBindings(dropped);
        assert.equal(scoring.ok, false, `${rel} 删掉 ${trail} 后评分模块表必须失守`);
        assert.deepEqual(scoring.problems.map((p) => [p.trail, p.reason, p.expected]), [[trail, 'missing-slot', expectedPath]]);

        const slots = checkBindingSlots(dropped);
        assert.equal(slots.ok, false, `${rel} 删掉 ${trail} 后槽位检查必须失守`);
        assert.ok(slots.problems.some((p) => p.trail === trail && p.reason === 'missing-slot'));

        // freeze 不得把「少一条绑定」当成无漂移（不写盘：槽位检查在写盘前抛错）。
        // 临时 manifest 路径只用于解析外部锚（不存在 → 走 manifest 内 digest 分支）。
        const manifestPath = path.join(anchorDir, `${rel.split('/').pop()}-${trail}.json`);
        assert.throws(
          () => runFreeze(manifestPath, dropped, { reason: '删除评分绑定' }),
          /绑定槽位不完整/,
          `${rel} 删掉 ${trail} 后 freeze 必须拒绝`,
        );
      }
    }
  } finally { fs.rmSync(anchorDir, { recursive: true, force: true }); }
});

test('正式清单判别：三份真实基准都有可审计信号，历史合成夹具一条都没有', () => {
  for (const rel of MANIFESTS) {
    const manifest = readJSON(path.join(ROOT, rel));
    const signals = officialBenchmarkSignals(manifest);
    assert.ok(signals.includes('code.runner=bench/run-photo-benchmark.mjs'),
      `${rel} 必须能通过 code.runner 路径识别为仓库正式基准：${JSON.stringify(signals)}`);
    assert.ok(signals.some((s) => s.startsWith('multi-view-scale:')),
      `${rel} 必须带受判定标准指纹保护的多视角 + scale 信号（删评分绑定不能同时抹掉它）：${JSON.stringify(signals)}`);
    assert.equal(isOfficialBenchmarkManifest(manifest), true);

    // 冗余性：把三条仓库代码绑定路径都换成别的真实文件（固定槽位仍“齐全”），
    // 受 expectationDigest + 外部锚保护的多视角 + scale 信号仍在，不得降级。
    const repointed = clone(manifest);
    repointed.code.runner.path = 'src/core/diff/metrics.js';
    repointed.code.test.path = 'src/core/diff/metrics.js';
    repointed.code.implementationDoc.path = 'src/core/diff/metrics.js';
    assert.deepEqual(officialBenchmarkSignals(repointed), [`multi-view-scale:requiredPhotoIds=${manifest.expectation.diff.requiredPhotoIds.length}`],
      `${rel} 代码绑定路径被重指后，配置信号仍必须能独立识别正式基准`);
    assert.equal(scoringBindingTrails(repointed).length, 8, `${rel} 重指代码绑定后仍必须要求 8 条评分绑定`);
  }

  // 与 test/photo-benchmark-anchor.test.mjs 同形的合成夹具：真实绑定形状 + 占位路径 → 不是正式清单。
  const synthetic = {
    kind: 'brickkit-photo-benchmark', schemaVersion: '1.1', id: 'fixture.v1',
    code: {
      runner: { path: 'bench/runner.mjs', blob: 'a'.repeat(40) },
      test: { path: 'test/code.test.mjs', blob: 'a'.repeat(40) },
      implementationDoc: { path: 'docs/code.md', blob: 'a'.repeat(40) },
      diff: { path: 'src/code.js', blob: 'a'.repeat(40) },
    },
    expectation: { diff: { requiredPhotoIds: ['p'] }, scale: { expected: { xStuds: 2, zStuds: 2, yPlates: 2 } } },
  };
  assert.deepEqual(officialBenchmarkSignals(synthetic), [], '合成夹具不得被判别成正式基准（历史夹具兼容）');
  assert.equal(checkScoringBindings(synthetic).enforced, false);

  // 但非正式清单若把 8 个键显式占位成 null（= 声明过又破损），同样不能被当成「一条都没绑」。
  const nulled = clone(synthetic);
  for (const trail of Object.keys(EXPECTED_SCORING)) nulled.code[trail.replace(/^code\./, '')] = null;
  assert.equal(checkScoringBindings(nulled).enforced, true);
  assert.deepEqual(sorted(checkScoringBindings(nulled).problems.map((p) => p.reason)),
    sorted(Object.keys(EXPECTED_SCORING).map(() => 'corrupt-entry')));
});

test('真实基准：8 条评分绑定**整组删除**不能被当成「未启用」（继续 8 条全必填）', () => {
  const anchorDir = tmpDir();
  try {
    for (const rel of MANIFESTS) {
      const manifest = readJSON(path.join(ROOT, rel));
      const wiped = clone(manifest);
      for (const trail of Object.keys(EXPECTED_SCORING)) delete wiped.code[trail.replace(/^code\./, '')];

      // 旧实现的退路：整组删光 → collectBindings 看不见 → 误判成历史夹具。现在必须仍然启用。
      assert.deepEqual(sorted(scoringBindingTrails(wiped)), sorted(Object.keys(EXPECTED_SCORING)),
        `${rel} 整组删除后仍必须要求 8 条评分绑定`);
      const scoring = checkScoringBindings(wiped);
      assert.equal(scoring.enforced, true, `${rel} 整组删除不得把正式清单降级成「未启用」`);
      assert.equal(scoring.problems.length, 8);
      assert.ok(scoring.problems.every((p) => p.reason === 'missing-slot'), JSON.stringify(scoring.problems));

      const slots = checkBindingSlots(wiped);
      assert.equal(slots.ok, false, `${rel} 整组删除后槽位检查必须失守`);
      assert.deepEqual(sorted(slots.problems.filter((p) => p.trail in EXPECTED_SCORING).map((p) => p.reason)),
        sorted(Object.keys(EXPECTED_SCORING).map(() => 'missing-slot')));

      const manifestPath = path.join(anchorDir, `${rel.split('/').pop()}-wiped.json`);
      assert.throws(() => runFreeze(manifestPath, wiped, { reason: '整组删除评分绑定' }), /绑定槽位不完整/,
        `${rel} 整组删除后 freeze 必须拒绝写盘`);
    }
  } finally { fs.rmSync(anchorDir, { recursive: true, force: true }); }
});

test('真实基准：8 条评分绑定**整组破损**（字段被抽/类型错）不能被当成「未启用」', () => {
  const anchorDir = tmpDir();
  const corruptors = [
    ['抽掉 blob 字段', (entry) => { delete entry.blob; return entry; }],
    ['blob 置 null', (entry) => { entry.blob = null; return entry; }],
    ['blob 置数字', (entry) => { entry.blob = 42; return entry; }],
    ['抽掉 path 字段', (entry) => { delete entry.path; return entry; }],
    ['条目降级成字符串', () => 'x'],
    ['条目置 null', () => null],
    ['条目清空成 {}', () => ({})],
  ];
  try {
    for (const rel of MANIFESTS) {
      const manifest = readJSON(path.join(ROOT, rel));
      for (const [label, corrupt] of corruptors) {
        const broken = clone(manifest);
        for (const trail of Object.keys(EXPECTED_SCORING)) {
          const key = trail.replace(/^code\./, '');
          broken.code[key] = corrupt(broken.code[key]);
        }

        // 破损条目对 collectBindings 不可见（只剩 path 或缺 blob）——正是「整组消失」的形态。
        assert.deepEqual(sorted(scoringBindingTrails(broken)), sorted(Object.keys(EXPECTED_SCORING)),
          `${rel} ${label}：整组破损后仍必须要求 8 条评分绑定`);
        const scoring = checkScoringBindings(broken);
        assert.equal(scoring.enforced, true, `${rel} ${label}：整组破损不得被当成「未启用」`);
        assert.equal(scoring.problems.length, 8, JSON.stringify(scoring.problems));
        assert.ok(scoring.problems.every((p) => p.reason === 'corrupt-entry'),
          `${rel} ${label}：必须报 corrupt-entry，而不是静默跳过：${JSON.stringify(scoring.problems)}`);
        assert.equal(checkBindingSlots(broken).ok, false, `${rel} ${label}：槽位检查必须失守`);

        const manifestPath = path.join(anchorDir, `${rel.split('/').pop()}-${label}.json`);
        assert.throws(() => runFreeze(manifestPath, broken, { reason: '整组破损评分绑定' }), /绑定槽位不完整/,
          `${rel} ${label}：freeze 必须拒绝写盘`);
      }

      // 整组换路径（条目形状完好但指向别的真实模块）也必须报 path-mismatch。
      // 目标故意选不在评分模块表里的真实源码（metrics.js），否则 diffReport 自身会“没有变化”。
      const swappedAll = clone(manifest);
      const target = 'src/core/diff/metrics.js';
      assert.ok(!Object.values(EXPECTED_SCORING).includes(target));
      for (const trail of Object.keys(EXPECTED_SCORING)) {
        const key = trail.replace(/^code\./, '');
        swappedAll.code[key] = { ...swappedAll.code[key], path: target, blob: hashFile(ROOT, target).blob };
      }
      const swapped = checkScoringBindings(swappedAll);
      assert.equal(swapped.enforced, true);
      assert.equal(swapped.problems.length, 8);
      assert.ok(swapped.problems.every((p) => p.reason === 'path-mismatch'), JSON.stringify(swapped.problems));
    }
  } finally { fs.rmSync(anchorDir, { recursive: true, force: true }); }
});

test('真实基准：评分绑定被换成别的路径（哪怕是另一个真实模块）必须报 path-mismatch', () => {
  for (const rel of MANIFESTS) {
    const manifest = readJSON(path.join(ROOT, rel));
    const swapped = clone(manifest);
    // 把 photo-scope 的绑定挪到 report.js 上：文件真实存在、也能算出 blob，但路径不是评分链路的那个。
    swapped.code.diffPhotoScope.path = EXPECTED_SCORING['code.diffReport'];
    swapped.code.diffPhotoScope.blob = hashFile(ROOT, EXPECTED_SCORING['code.diffReport']).blob;
    swapped.code.diffPhotoScope.bytes = hashFile(ROOT, EXPECTED_SCORING['code.diffReport']).bytes;

    const scoring = checkScoringBindings(swapped);
    assert.equal(scoring.ok, false, `${rel} 路径被替换必须失守`);
    assert.deepEqual(scoring.problems.map((p) => [p.trail, p.reason, p.expected, p.actual]), [[
      'code.diffPhotoScope', 'path-mismatch',
      EXPECTED_SCORING['code.diffPhotoScope'], EXPECTED_SCORING['code.diffReport'],
    ]]);
    assert.equal(checkBindingSlots(swapped).ok, false, `${rel} 路径替换必须在槽位检查里被点名`);
  }
});

test('真实基准：绑定的字节被改（内容漂移）必须被 verifyBindings 点名 blob-mismatch', () => {
  for (const rel of MANIFESTS) {
    const manifest = readJSON(path.join(ROOT, rel));
    const drifted = clone(manifest);
    drifted.code.diffReport.blob = 'f'.repeat(40);

    const rows = verifyBindings(drifted).filter((r) => r.trail in EXPECTED_SCORING);
    const bad = rows.filter((r) => !r.ok);
    assert.deepEqual(bad.map((r) => [r.trail, r.reason]), [['code.diffReport', 'blob-mismatch']],
      `${rel} 内容漂移必须被逐条点名（不能只在总计数里报一个数字）`);
    assert.equal(bad[0].expected, 'f'.repeat(40));
    assert.notEqual(bad[0].actual, 'f'.repeat(40));
  }
});

test('内容漂移的端到端口径：临时工作树里改一个字节 → 只有那一条 blob-mismatch', () => {
  const dir = tmpDir();
  try {
    const manifest = { code: {} };
    for (const [trail, rel] of Object.entries(EXPECTED_SCORING)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, `// ${rel}\nexport const x = 1;\n`);
      manifest.code[trail.replace(/^code\./, '')] = { path: rel, blob: hashFile(dir, rel).blob, bytes: hashFile(dir, rel).bytes };
    }
    assert.deepEqual(checkScoringBindings(manifest).problems, []);
    assert.deepEqual(verifyBindings(manifest, dir).filter((r) => !r.ok), []);

    // 结构检查不看字节（freeze 必须能重绑），字节漂移交给 verifyBindings。
    fs.appendFileSync(path.join(dir, EXPECTED_SCORING['code.diffExt']), '// drift\n');
    assert.deepEqual(checkScoringBindings(manifest).problems, [], '结构检查不得因字节漂移而卡死 freeze');
    const bad = verifyBindings(manifest, dir).filter((r) => !r.ok);
    assert.deepEqual(bad.map((r) => [r.trail, r.reason]), [['code.diffExt', 'blob-mismatch']]);

    // 文件消失同样要点名（不是「读不到就当通过」）
    fs.rmSync(path.join(dir, EXPECTED_SCORING['code.mechanismPose']));
    const gone = verifyBindings(manifest, dir).filter((r) => !r.ok);
    assert.deepEqual(sorted(gone.map((r) => `${r.trail}:${r.reason}`)),
      ['code.diffExt:blob-mismatch', 'code.mechanismPose:missing-file']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('历史夹具兼容：没有声明评分模块绑定的最小 manifest 不被强制（既有 photo-benchmark 夹具契约不变）', () => {
  const minimal = {
    kind: 'brickkit-photo-benchmark',
    model: { path: 'm.json', blob: 'a'.repeat(40) },
    code: { diff: { path: 'src/core/diff.js', blob: 'b'.repeat(40) } },
    expectation: { diff: {} },
  };
  assert.deepEqual(scoringBindingTrails(minimal), [], '一条都没绑 → 不启用评分模块表');
  assert.deepEqual(checkScoringBindings(minimal), { ok: true, enforced: false, checked: 0, problems: [] });
  assert.deepEqual(requiredFixedTrails(minimal).filter((t) => t in EXPECTED_SCORING), [],
    '最小夹具不得被迫绑定 8 个评分子模块（否则历史 freeze 夹具全红）');
});
