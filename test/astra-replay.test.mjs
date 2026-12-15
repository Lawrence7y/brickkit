import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { structuralDigest, diffModelFields, compareArtifactToExpected } from '../scripts/replay-astra-mecha.mjs';

/**
 * 四翼机甲 · Astra：从唯一原稿离线复现 C → C2 → C2 split → C3。
 *
 * 为什么要有这组用例：`out/` 被 `.gitignore` 忽略，干净检出里既没有 `out/astra-ab/raw/model.brick.json`
 * 也没有 C2 split 中间稿；v1/v2/v3 三个修复脚本默认都读写 `out/astra-ab/**`。若不在无 `out/` 的
 * 环境里真正跑一遍，就无法证明「C 到 C3 的结构修复」可复现。
 *
 * 做法：把仓库的**最小可运行子集**（src / 三个零件表 / 四个脚本 / 原稿夹具）复制到临时目录，
 * 得到一个**不含 out/、不含 node_modules、不含照片**的干净检出；再从一个与仓库无关的 cwd 调用
 * `scripts/replay-astra-mecha.mjs`，把产物写进另一个临时目录。这样任何隐藏的「读本机 out/」
 * 都会直接让复现失败，而不是被本机残留产物掩盖。
 *
 * 本文件覆盖的是**结构复现**（件数 / 零穿模 / 零悬空 / 连通块 / 机关 / 结构指纹）；
 * 视觉复测（diff 六面 + 结构门禁）必须用原始实拍，照片不入库，边界见 docs/astra-replay.md。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DIR = path.join(ROOT, 'test/fixtures/astra-mecha');
const FIXTURE_RAW = path.join(FIXTURE_DIR, 'raw/model.brick.json');
const REPAIR_SCRIPTS = ['repair-astra-mecha.mjs', 'repair-astra-mecha-v2.mjs', 'repair-astra-mecha-v3.mjs'];
const REPLAY_SCRIPT = 'replay-astra-mecha.mjs';
const CATALOG_FILES = ['parts.json', 'parts-ldraw.json', 'colors.json'];
// catalog 覆盖层（`loadCatalogOverrides` 会自动读 `catalog/assets-v1/overrides`）：干净检出里复制它，
// 否则夹具以外新增的覆盖件会与真实仓库行为不一致。
const CATALOG_OVERRIDES = 'catalog/assets-v1/overrides';

// 与夹具 expected.json 同源的口径（脚本自报数字，本文件只做独立复核）。
// C 是**预期失败的负样本**：通用 T2 收紧连接器家族口径后，4081b + 44302 不再算真实铰接，
// 四翼悬空、机构轴也失去真实铰接支撑。C2 / C2 split / C3 仍是**严格成功**，断言不放宽。
const EXPECTED_PARTS = { c: 96, c2: 96, c2Split: 113, c3: 98 };
const EXPECTED_ERRORS = { c: 5, c2: 0, c2Split: 0, c3: 0 };
const EXPECTED_WARNINGS = { c: 9, c2: 8, c2Split: 4, c3: 0 };
const EXPECTED_COMPONENTS = { c: 5, c2: 1, c2Split: 1, c3: 1 };
const EXPECTED_MECHANISMS = 4;
const EXPECTED_STEPS = 19;
const C_DIGEST = '2ddda0a1207bfe5b2dbdd6a02cdde20829c937f7be8c4cb3d3212e3fde8a98ae';
const WING_PARTS = ['r89', 'r90', 'r91', 'r92', 'r93', 'r94', 'r95', 'r96'];
const WING_PAIRS = [['r89', 'r90'], ['r91', 'r92'], ['r93', 'r94'], ['r95', 'r96']];
const C_FAILURE_SIGNATURE = [
  { code: 'floating', parts: WING_PARTS },
  ...WING_PAIRS.map((parts) => ({ code: 'mech-axis', parts })),
];

const LOCAL_ARTIFACTS = {
  raw: 'out/astra-ab/raw/model.brick.json',
  c: 'out/astra-ab/c/model.brick.json',
  c2: 'out/astra-ab/c2/model.brick.json',
  c2Split: 'out/astra-ab/c2/model.split.brick.json',
  c3: 'out/astra-ab/c3/model.brick.json',
};

const readJSON = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function copyFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

/** 最小干净检出：没有 out/、没有 node_modules、没有照片，只有跑通复现需要的文件。 */
function buildCleanCheckout(dest) {
  fs.cpSync(path.join(ROOT, 'src'), path.join(dest, 'src'), { recursive: true });
  fs.cpSync(FIXTURE_DIR, path.join(dest, 'test/fixtures/astra-mecha'), { recursive: true });
  for (const name of [...REPAIR_SCRIPTS, REPLAY_SCRIPT]) {
    copyFile(path.join(ROOT, 'scripts', name), path.join(dest, 'scripts', name));
  }
  for (const name of CATALOG_FILES) copyFile(path.join(ROOT, 'catalog', name), path.join(dest, 'catalog', name));
  const overridesFrom = path.join(ROOT, CATALOG_OVERRIDES);
  if (fs.existsSync(overridesFrom)) fs.cpSync(overridesFrom, path.join(dest, CATALOG_OVERRIDES), { recursive: true });
  fs.writeFileSync(
    path.join(dest, 'package.json'),
    `${JSON.stringify({ name: 'astra-replay-clean-checkout', private: true, type: 'module' }, null, 2)}\n`,
  );
}

function snapshotEvidence() {
  return Object.entries(LOCAL_ARTIFACTS).map(([key, rel]) => {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) return { key, rel, exists: false };
    const st = fs.statSync(abs);
    return { key, rel, exists: true, size: st.size, mtimeMs: st.mtimeMs };
  });
}

let sandbox;
let outDir;
let evidenceBefore;
let run;
let summary;
let parseError;

before(() => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-astra-replay-test-'));
  sandbox = path.join(tmp, 'clean-checkout');
  outDir = path.join(tmp, 'out');
  const cwd = path.join(tmp, 'unrelated-cwd');
  fs.mkdirSync(cwd, { recursive: true });
  buildCleanCheckout(sandbox);
  evidenceBefore = snapshotEvidence();
  run = spawnSync(
    process.execPath,
    [path.join(sandbox, 'scripts', REPLAY_SCRIPT), '--out-dir', outDir, '--json'],
    { cwd, encoding: 'utf8', timeout: 300_000, maxBuffer: 32 * 1024 * 1024 },
  );
  // 即使退出码非 0 也要解析摘要：失败时正确写出“哪一项不符”比单纯“退出码 1”有用得多。
  if (run.stdout?.trim()) {
    try {
      summary = JSON.parse(run.stdout);
    } catch (error) {
      parseError = error;
    }
  }
});

after(() => {
  if (sandbox) fs.rmSync(path.dirname(sandbox), { recursive: true, force: true });
});

// 失败时优先展示对账问题清单（summary 就算退出码非 0 也会被解析），而不是巨量 JSON。
const output = () => {
  if (summary?.problems?.length) return summary.problems.join('\n');
  return [run?.stdout, run?.stderr].filter(Boolean).join('\n').trim().slice(-4000);
};

test('离线复现：干净检出（无 out/、无原图）能生成 C / C2 / C2 split / C3', () => {
  assert.equal(run?.error, undefined, `复现入口启动失败：${run?.error?.message ?? ''}`);
  assert.equal(run.status, 0, `复现入口退出码 ${run.status}：\n${output()}`);
  assert.equal(parseError, undefined, `--json 摘要不是合法 JSON：${parseError?.message ?? ''}`);
  assert.equal(summary.ok, true, `复现自检失败：\n${(summary.problems ?? []).join('\n')}`);
  assert.deepEqual(summary.problems, []);
  assert.deepEqual(summary.artifacts.map((a) => a.key), ['c', 'c2', 'c2Split', 'c3']);
  assert.deepEqual(summary.expectedFailures, ['c'], '只有 C 是预期失败的负样本');

  for (const artifact of summary.artifacts) {
    assert.equal(artifact.missing ?? false, false, `${artifact.key} 没产出（${artifact.file}）`);
    assert.ok(fs.existsSync(path.join(outDir, artifact.file)), `${artifact.key} 产物文件不存在：${artifact.file}`);
    assert.equal(artifact.parts, EXPECTED_PARTS[artifact.key], `${artifact.key} 件数不符`);
    assert.equal(artifact.steps, EXPECTED_STEPS, `${artifact.key} 步数不符`);
    assert.equal(artifact.mechanisms, EXPECTED_MECHANISMS, `${artifact.key} 机关数不符`);
    assert.equal(artifact.connectedComponents, EXPECTED_COMPONENTS[artifact.key], `${artifact.key} 连通块数不符`);
    assert.equal(artifact.errors, EXPECTED_ERRORS[artifact.key], `${artifact.key} error 数与预期不符`);
    assert.equal(artifact.warnings, EXPECTED_WARNINGS[artifact.key], `${artifact.key} warning 数与预期不符`);
    assert.equal(artifact.matchesExpected, true, `${artifact.key} 与夹具期望元数据不符（件数/校验/失败签名/结构指纹）`);
    // 正样本必须真的通过，负样本必须真的失败——两个方向都不允许含糊
    assert.equal(artifact.ok, artifact.expectation === 'success', `${artifact.key} 的 ok=${artifact.ok} 与 expectation=${artifact.expectation} 不符`);
  }

  const byKey = Object.fromEntries(summary.artifacts.map((a) => [a.key, a]));
  // ── 正样本（不放宽）：C2 / C2 split / C3 必须 0 error、单一连通刚体、4 个 hinge ──
  for (const key of ['c2', 'c2Split', 'c3']) {
    assert.equal(byKey[key].expectation, 'success', `${key} 必须是严格成功样本`);
    assert.equal(byKey[key].errors, 0, `${key} 必须 0 error（不允许放宽）`);
    assert.deepEqual(byKey[key].errorCodes, [], `${key} 不允许出现 error code`);
    assert.equal(byKey[key].connectedComponents, 1, `${key} 必须是单一连通刚体`);
  }
  assert.deepEqual(byKey.c2.warningCodes, ['vertical-through-seam'], 'C2 基准应只余通缝（8 条）');
  assert.deepEqual(byKey.c2Split.warningCodes, ['vertical-through-seam'], 'C2 split 应只余外缝（4 条）');
  assert.deepEqual(byKey.c3.warningCodes, [], 'C3 必须 0 error / 0 warning');

  // ── 负样本：C 必须因「4081b + 44302 不再算真实铰接」而失败，且失败到具体零件与连通块 ──
  assert.equal(byKey.c.expectation, 'failure', 'C 必须是预期失败的负样本');
  assert.equal(byKey.c.ok, false, 'C 不允许再显示为通过');
  assert.equal(byKey.c.errors, 5, 'C 必须是 5 个 error（1 悬空 + 4 机构轴）');
  assert.deepEqual(byKey.c.errorCodes, ['floating', 'mech-axis'], 'C 的失败原因必须落在 floating + mech-axis');
  assert.deepEqual(byKey.c.errorSignature, C_FAILURE_SIGNATURE, 'C 的失败签名（原因 + 零件）必须逐项吻合');
  assert.equal(byKey.c.connectedComponents, 5, 'C 必须因四翼断连成 5 个连通块');
  assert.equal(byKey.c.largestComponentRatio, 0.916667, 'C 最大块占比必须是 91.67%（主体 88/96）');
  assert.deepEqual(byKey.c.warningCodes, ['scattered-parts', 'vertical-through-seam'], 'C 的 warning 分类必须吻合');
  assert.equal(byKey.c.digest, C_DIGEST, 'C 的结构指纹不能被改（几何未变，变的只是连接语义）');
  assert.ok(byKey.c.why && byKey.c.why.includes('4081b'), 'C 的失败原因必须写明是 4081b + 44302 不再算真实铰接');
});

test('C3 与本机 98 件稿逐字段一致；其余稿的结构指纹也一致', {
  skip: fs.existsSync(path.join(ROOT, LOCAL_ARTIFACTS.c3)) ? false : '本机没有 out/astra-ab（git 忽略），跳过与本机稿的对比',
}, () => {
  assert.equal(summary?.ok, true, `复现本身未通过，无法对比：\n${output()}`);
  const local = readJSON(path.join(ROOT, LOCAL_ARTIFACTS.c3));
  const replay = readJSON(path.join(outDir, 'c3/model.brick.json'));
  assert.equal(replay.parts.length, 98, '复现 C3 不是 98 件');
  const diffs = diffModelFields(replay, local);
  assert.deepEqual(
    diffs.slice(0, 12).map((d) => `${d.path}: 复现=${JSON.stringify(d.a)} 本机=${JSON.stringify(d.b)}`),
    [],
    `复现 C3 与本机 98 件稿存在 ${diffs.length} 处字段差异`,
  );

  const digests = Object.fromEntries(summary.artifacts.map((a) => [a.key, a.digest]));
  for (const key of ['c', 'c2', 'c2Split', 'c3']) {
    const file = path.join(ROOT, LOCAL_ARTIFACTS[key]);
    if (!fs.existsSync(file)) continue;
    assert.equal(structuralDigest(readJSON(file)), digests[key], `${key} 与本机稿的结构指纹不一致（几何/连接/机关字段被改动）`);
  }
});

test('复现入口只写临时目录、不依赖 cwd，仓库根一律用 fileURLToPath 解析', () => {
  assert.equal(run?.status, 0, `复现入口未成功：\n${output()}`);
  assert.ok(summary, '缺少 --json 摘要');
  assert.deepEqual(snapshotEvidence(), evidenceBefore, '本机 out/astra-ab 证据被改动（复现只能写临时目录）');
  assert.equal(fs.existsSync(path.join(sandbox, 'out')), false, '干净检出里不应出现 out/ 目录');
  assert.equal(path.resolve(summary.outDir), path.resolve(outDir), '摘要里的输出目录与传入 --out-dir 不一致');
  assert.equal(
    path.resolve(outDir).startsWith(path.resolve(ROOT, 'out') + path.sep),
    false,
    '复现输出不得落在仓库 out/ 下',
  );
  for (const name of [...REPAIR_SCRIPTS, REPLAY_SCRIPT]) {
    const source = fs.readFileSync(path.join(ROOT, 'scripts', name), 'utf8');
    assert.match(source, /fileURLToPath\(import\.meta\.url\)/, `${name} 必须用 fileURLToPath 解析仓库根`);
    assert.doesNotMatch(source, /import\.meta\.url\)\.pathname/, `${name} 不得用 URL.pathname 解析路径（盘符/空格/非 ASCII 会失效）`);
  }
});

test('结构指纹对几何字段敏感、对备注散文不敏感', () => {
  const model = readJSON(path.join(outDir, 'c3/model.brick.json'));
  const baseline = structuralDigest(model);

  const shifted = structuredClone(model);
  shifted.parts[0].at = [shifted.parts[0].at[0], shifted.parts[0].at[1] + 0.4, shifted.parts[0].at[2]];
  assert.notEqual(structuralDigest(shifted), baseline, '零件 at 偏 0.4 格必须改变结构指纹');
  const diffs = diffModelFields(model, shifted);
  assert.ok(diffs.length >= 1 && diffs.every((d) => d.path.startsWith('parts[0]')), `差异路径应落在 parts[0]：${JSON.stringify(diffs)}`);

  const annotated = structuredClone(model);
  annotated.parts[0].note = '纯备注，不应参与结构指纹';
  assert.equal(structuralDigest(annotated), baseline, '备注字段不应影响结构指纹');
});

test('负样本门禁只认登记的失败签名：换原因 / 换零件 / 改回通过都必须被判不符', () => {
  const expected = readJSON(path.join(FIXTURE_DIR, 'expected.json'));
  const exp = expected.models.c;
  const base = { ...exp, ok: false };
  assert.deepEqual(compareArtifactToExpected(base, exp), [], '原样登记的负样本必须通过对账');

  const wrongCode = { ...base, errorCodes: ['overlap'], errorSignature: base.errorSignature.map((s) => ({ ...s, code: 'overlap' })) };
  assert.ok(compareArtifactToExpected(wrongCode, exp).length > 0, '换掉失败原因（overlap ≠ floating/mech-axis）必须被检出');

  const missingPart = {
    ...base,
    errorSignature: base.errorSignature.map((s) => (s.code === 'floating' ? { ...s, parts: s.parts.slice(0, 7) } : s)),
  };
  assert.ok(compareArtifactToExpected(missingPart, exp).length > 0, '悬空零件少一件必须被检出');

  const oneMoreError = { ...base, errors: base.errors + 1 };
  assert.ok(compareArtifactToExpected(oneMoreError, exp).length > 0, 'error 数量不对必须被检出');

  const reunited = {
    ...base,
    ok: true,
    errors: 0,
    errorCodes: [],
    errorSignature: [],
    warnings: 8,
    warningCodes: ['vertical-through-seam'],
    connectedComponents: 1,
    largestComponentRatio: 1,
  };
  assert.ok(compareArtifactToExpected(reunited, exp).length > 0, 'C 静默变回「通过」必须被检出（负样本不得被悄悄升级为正样本）');

  const wrongComponents = { ...base, connectedComponents: 3 };
  assert.ok(compareArtifactToExpected(wrongComponents, exp).length > 0, '连通块数不对必须被检出');

  const c2 = { ...expected.models.c2, ok: false, errors: 1, errorCodes: ['floating'] };
  assert.ok(compareArtifactToExpected(c2, expected.models.c2).length > 0, '正样本出现 error 必须被检出（不能放宽）');
});

test('夹具原稿与期望元数据自洽：sha256 登记、且不含照片/本机路径', () => {
  const expected = readJSON(path.join(FIXTURE_DIR, 'expected.json'));
  assert.equal(expected.raw, 'test/fixtures/astra-mecha/raw/model.brick.json');
  const bytes = fs.readFileSync(FIXTURE_RAW);
  assert.equal(
    crypto.createHash('sha256').update(bytes).digest('hex'),
    expected.rawSha256,
    '夹具原稿 sha256 与 expected.json 登记值不符',
  );
  const text = bytes.toString('utf8');
  assert.doesNotMatch(text, /[A-Za-z]:[\\/]/, '夹具不得包含本机绝对路径');
  assert.doesNotMatch(text, /\.(jpg|jpeg|png|webp)\b/i, '夹具不得包含照片引用');
  assert.deepEqual(Object.keys(expected.models), ['c', 'c2', 'c2Split', 'c3']);
});
