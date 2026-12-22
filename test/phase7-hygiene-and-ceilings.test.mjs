/**
 * Phase 7 包 B —— 仓库级「零套装条件分支」不变量 + 上界夹具可复现契约。
 *
 * ## 为什么需要这个文件
 *
 * Phase 6 的独立对抗复审（`out/phase6-audit/AUDIT-REPORT.md` / `REAUDIT-REPORT.md`）留下两条
 * 治理观察，本条包负责关掉：
 *
 *   1. `src/manual-v2/extractor.js:86,114` 与 `src/mcp/server.js:160` 里硬编码的 `60239` 判断
 *      ——「输入路径里有 60239 就走这套逻辑」「生成器叫这个名字就开人仔空腔标定」。
 *      这类写法的危害不是风格问题：它让**一套具体模型的事实**决定通用算法行为，于是同一份
 *      代码对别的套装必然走错路；更糟的是它把「给某个模型特调」伪装成「通用能力」。
 *      改造后事实全部来自数据文件（`src/manual-v2/set-registry.json`、
 *      `src/core/minifig-cavity-boxes.json`），本文件用**静态回归绊线（tripwire）**拦截
 *      已知字面量/正则形式的套装条件分支（注：行级静态检查并非针对刻意混淆拼接的完备证明，
 *      而是防止历史分支形态回流的第一道防线）。
 *   2. `bench/fixtures/part-f1-ceilings.v1.json` 的 60239 条目指向被 `.gitignore` 忽略的
 *      `out/` 产物，而它当时**并不在磁盘上**，复现命令又指向另一个目录。
 *      读者因此无法分辨「上界已验证」还是「上界是一串没人复算过的数字」。
 *      改造后夹具带 `occupancyStatus`，并由 `validateCeilingFixture` 做可执行校验。
 *
 * ## 本文件钉的四件事
 *
 *   1. **静态扫描**：`src/**\/*.{js,mjs}` 里不得出现「套装名/套装号 + 条件分支」的组合。
 *   2. **数据驱动**：`extractor.js` 的输出完全由 `set-registry.json` 决定（新增一条注册表
 *      条目即可识别新套装，无需改代码），且回包 schema / error code 逐字保持。
 *   3. **MCP 能力判定**：`catForModel` 是否开人仔空腔标定，只由「模型数据」决定
 *      （显式 meta 声明 / 非站姿姿态实例 / 含被标定件号），与生成器名字无关。
 *   4. **夹具可复现**：`--check-fixture` 通过；60239 的 `occupancy` 与 `reproduce[]` 对齐同一条
 *      canonical 路径；`lantern` / `cottage` / `mecha` 三条既不缺字段也不被改动。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  extractManualObservations, loadSetRegistry, matchRegisteredSet,
} from '../src/manual-v2/extractor.js';
import { createMcpServer } from '../src/mcp/server.js';
import {
  validateCeilingFixture, PART_F1_CEILINGS_SCHEMA,
} from '../tools/part-reach-ceiling.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CEILINGS = 'bench/fixtures/part-f1-ceilings.v1.json';

// ---------------------------------------------------------------- 1) 仓库级静态不变量

/** 递归收集 `src/` 下的所有 js/mjs 源文件（跳过 node_modules 与 .map）。 */
function collectSrcFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectSrcFiles(abs));
    else if (/\.(js|mjs)$/.test(entry.name)) out.push(abs);
  }
  return out;
}

/**
 * 判定「这一行是不是把具体套装名/套装号写进了条件分支」。
 *
 * 只认**真正的运行期分流写法**，不把「对象字面量的键」「默认值字符串」「注释」当成违规——
 * 否则 `{ 'lantern': modelLantern }` 这类数据表、`options.x || '…60239…'` 这类默认路径
 * 都会被误杀，这条不变量就没人能维护。
 *
 * 四条判据（任一命中即违规）：
 *   a. `if` / `else if` / `switch` / `case` 与套装名/套装号同行；
 *   b. `if`/`switch` 行内用**字符串字面量**做分流：`.includes('…')` / `.startsWith('…')` /
 *      `.endsWith('…')` / `.indexOf('…')` / `.match('…')` / `.search('…')` 的实参含套装名/号
 *      （历史真身：`resolvedInput.includes('60239')`）；
 *   c. 与字符串字面量做相等比较：`=== '…60239…'` / `!== '…lantern…'`
 *      （历史真身：`m.meta.generator === 'scripts/gen-60239-manual-v3.mjs'`）；
 *   d. 集合查找落键：`.has('…60239…')`；
 *   e. 用「字面量数组」当套装白名单再查成员：`['a','lantern'].includes(x)` / `.has(x)`
 *      ——这是把套装清单写成内联白名单的变体，等价于分支。
 *
 * 刻意**不**把 `x ? a : b` 当判据：三元表达式在对象字面量里与 `key:` 无法可靠区分，
 * 而真正的「按套装名三元分流」必然至少要写套装名字面量或与它比较，会被 (b)/(c) 抓住。
 */
function findSetConditionalViolations(filePath, source) {
  const setNames = ['lantern', 'cottage', 'mecha'];
  const setNumbers = ['60239'];
  const tokenRe = new RegExp(`\\b(?:${[...setNames, ...setNumbers].join('|')})\\b`, 'i');
  const litRe = new RegExp(`(['"\`])[^'"\`]*(?:\\b(?:${[...setNames, ...setNumbers].join('|')})\\b)[^'"\`]*\\1`, 'i');
  const hasSetToken = (s) => tokenRe.test(s);
  const lines = source.split(/\r?\n/);
  const violations = [];
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const code = raw.trim();
    if (!code || code.startsWith('//') || code.startsWith('*') || code.startsWith('/*')) continue;
    // 剥掉行尾注释：解释性注释里提到历史写法不构成运行期分支。
    const noTrailing = code.replace(/\/\/.*$/, '');
    if (!hasSetToken(noTrailing)) continue;
    const reasons = [];
    if (/\b(if|else\s+if|switch|case)\b/.test(noTrailing)) reasons.push('条件语句');
    if (/\.(includes|startsWith|endsWith|indexOf|lastIndexOf|match|search)\(\s*['"`]/.test(noTrailing)
      && litRe.test(noTrailing)) {
      reasons.push('按套装名/号做字符串分流');
    }
    if (/[!=]==?\s*['"`]/.test(noTrailing) && litRe.test(noTrailing)) reasons.push('按套装名/号做相等比较');
    if (/\.has\(\s*['"`]/.test(noTrailing) && litRe.test(noTrailing)) reasons.push('按套装名/号做集合查找');
    if (/\[\s*['"`][^\]]*['"`]\s*\]\s*\.(includes|has|indexOf)\(/.test(noTrailing) && litRe.test(noTrailing)) {
      reasons.push('内联套装白名单查成员');
    }
    if (reasons.length) violations.push({ line: i + 1, code: noTrailing.trim(), reasons });
  }
  return violations;
}

test('仓库级不变量：src/ 下任何 .js/.mjs 都不得把套装名/套装号写进条件分支', () => {
  const files = collectSrcFiles(path.join(ROOT, 'src'));
  assert.ok(files.length > 100, `src/ 源文件数异常偏少（${files.length}），扫描范围可能错了`);
  const all = [];
  for (const file of files) {
    const violations = findSetConditionalViolations(file, fs.readFileSync(file, 'utf8'));
    for (const v of violations) all.push({ file: path.relative(ROOT, file).split(path.sep).join('/'), ...v });
  }
  assert.deepEqual(all, [], `检出 ${all.length} 处套装条件分支（必须改成数据驱动）：\n`
    + all.map((v) => `  ${v.file}:${v.line} [${v.reasons.join('/')}] ${v.code}`).join('\n'));
});

test('仓库级不变量：扫描器自身能识别历史形态（自检，避免规则退化成永远通过）', () => {
  // 历史真身：src/manual-v2/extractor.js:114 与 src/mcp/server.js:160 的写法。
  const historical = [
    "if (resolvedInput.includes('60239')) {",
    "if (m?.meta?.minifigCavityCalibration || m?.meta?.generator === 'scripts/gen-60239-manual-v3.mjs') {",
    "} else if (setKey === 'cottage') {",
    "switch (model) { case '60239': break; }",
    "const which = ['lantern', 'mecha'].includes(setKey);",
    "if (MODELS.has('60239')) {",
  ];
  for (const line of historical) {
    assert.ok(findSetConditionalViolations('inline.js', line).length > 0, `扫描器漏掉了历史形态：${line}`);
  }
  // 反例：数据/注释/字符串常量本身不应被误杀。
  const benign = [
    "    'lantern', 'cottage', 'mecha',",
    '// 历史：曾用 resolvedInput.includes(\'60239\') 判断套装',
    "  * 60239 的六向控制图见 bench/fixtures/",
    "const SET_IDS = ['60239'];",
    "const name = 'LEGO 60239 Police Patrol Car';",
  ];
  for (const line of benign) {
    assert.deepEqual(findSetConditionalViolations('inline.js', line), [], `扫描器误杀了正常数据/注释：${line}`);
  }
});

// ---------------------------------------------------------------- 2) extractor 数据驱动

test('extractor：套装识别规则全部来自 set-registry.json，新增条目无需改代码', () => {
  const registry = loadSetRegistry();
  assert.equal(registry.schema, 'brickkit-manual-set-registry/1');
  assert.ok(Array.isArray(registry.sets) && registry.sets.length >= 1);
  for (const s of registry.sets) {
    assert.ok(typeof s.setId === 'string' && s.setId.trim(), '每条注册表条目都要有 setId');
    assert.ok(Array.isArray(s.matchTokens) && s.matchTokens.length > 0, `${s.setId}: matchTokens 不能为空`);
    assert.ok(Array.isArray(s.observations) && s.observations.length > 0, `${s.setId}: observations 不能为空`);
    for (const o of s.observations) {
      assert.ok(typeof o.observationId === 'string' && o.observationId.trim(), `${s.setId}: 观察缺 observationId`);
      assert.ok(Number.isInteger(o.page) && o.page > 0, `${s.setId}/${o.observationId}: page 必须是正整数`);
      assert.ok(Array.isArray(o.partsAdded) && o.partsAdded.length > 0, `${s.setId}/${o.observationId}: partsAdded 不能为空`);
      assert.equal(Object.prototype.hasOwnProperty.call(o, 'imageHash'), false,
        `${s.setId}/${o.observationId}: 注册表里不得写死 imageHash（那是某次运行的产物，写死等于伪造证据）`);
    }
  }
});

test('extractor：matchRegisteredSet 只按路径段/边界匹配，不做裸子串命中', () => {
  const registry = loadSetRegistry();
  const token = registry.sets[0].matchTokens[0];
  assert.ok(matchRegisteredSet(`/x/y/${token}/page-01.png`, registry), '路径段命中');
  assert.ok(matchRegisteredSet(`/x/y/${token}_book1.pdf`, registry), '文件名边界命中（下划线分隔）');
  assert.equal(matchRegisteredSet(`/x/y/${token}0_book1.pdf`, registry), null,
    '数字前导不得命中（160239 不是 60239）');
  assert.equal(matchRegisteredSet('/x/y/31062_book1.pdf', registry), null, '无关套装不得命中');
  assert.equal(matchRegisteredSet('/x/y/other-set', registry), null, '无关目录不得命中');
});

test('extractor：目录形态与 PDF 形态回包 schema 逐字保持（前向兼容）', async (t) => {
  const registry = loadSetRegistry();
  const entry = registry.sets[0];
  const token = entry.matchTokens[0];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-p7b-'));
  t.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

  // 目录形态：manifest.json + 可识别的套装目录名
  const dir = path.join(tmp, token);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ pages: 7, sourceSha256: 'a'.repeat(64) }));
  const dirRes = await extractManualObservations(token, { root: tmp });
  assert.equal(dirRes.format, 'brickkit-manual-observations');
  assert.equal(dirRes.version, '1.0');
  assert.equal(dirRes.meta.setId, entry.setId);
  assert.equal(dirRes.sourceDocument.totalPages, 7, '总页数取 manifest，而不是注册表里的死值');
  assert.equal(dirRes.sourceDocument.sourceType, entry.sourceDocument.sourceType);
  assert.equal(dirRes.observations.length, entry.observations.length);
  for (const [i, o] of dirRes.observations.entries()) {
    const want = entry.observations[i];
    assert.equal(o.observationId, want.observationId);
    assert.equal(o.page, want.page);
    assert.deepEqual(o.region, want.region);
    assert.deepEqual(o.partsAdded, want.partsAdded);
    assert.match(o.imageHash, /^[0-9a-f]{64}$/, 'imageHash 必须由提取器现场推算');
  }

  // PDF 形态：文件名含 token ⇒ 可识别；否则 unrecognized-manual-set
  const pdf = path.join(tmp, `${token}_book1.pdf`);
  fs.writeFileSync(pdf, '%PDF-1.4 placeholder');
  const pdfRes = await extractManualObservations(path.basename(pdf), { root: tmp });
  assert.equal(pdfRes.meta.setId, entry.setId);
  assert.equal(pdfRes.sourceDocument.sourceType, entry.sourceDocument.sourceType);
  assert.equal(pdfRes.sourceDocument.fileName, path.basename(pdf));

  const other = path.join(tmp, '31062_book1.pdf');
  fs.writeFileSync(other, '%PDF-1.4 placeholder');
  const otherRes = await extractManualObservations(path.basename(other), { root: tmp });
  assert.equal(otherRes.ok, false);
  assert.equal(otherRes.error, 'unrecognized-manual-set');
  assert.equal(otherRes.meta.setId, 'unknown');
  assert.match(otherRes.sourceDocument.fileSha256, /^[0-9a-f]{64}$/, '未识别也要给出真实文件哈希');

  // 目录形态但无 manifest ⇒ unrecognized-manual-directory
  const noManifest = path.join(tmp, `${token}-dir`);
  fs.mkdirSync(noManifest, { recursive: true });
  const nmRes = await extractManualObservations(`${token}-dir`, { root: tmp });
  assert.equal(nmRes.error, 'unrecognized-manual-directory');

  // 路径不存在 ⇒ source-not-found（不是抛错，也不是假数据）
  const missingRes = await extractManualObservations('does-not-exist', { root: tmp });
  assert.equal(missingRes.error, 'source-not-found');
  assert.deepEqual(missingRes.observations, []);
});

// ---------------------------------------------------------------- 3) MCP 能力判定

test('MCP：catForModel 的人仔空腔标定开关只看模型数据，不看生成器名字', () => {
  const srv = createMcpServer({ rootDir: ROOT });
  assert.equal(typeof srv.minifigCalibrationPolicy, 'function', '服务必须导出可诊断的判定策略');

  const plain = { meta: { name: 'plain' }, parts: [{ id: 'a', part: '3001', color: 71, at: [0, 0, 0] }] };
  assert.equal(srv.minifigCalibrationPolicy(plain).needsCalibration, false, '普通模型不得开标定');

  // 1) 显式声明
  assert.equal(srv.minifigCalibrationPolicy({ meta: { minifigCavityCalibration: true }, parts: [] }).needsCalibration, true);

  // 2) 非站姿姿态实例（姿态盒/姿态承榫孔只存在于标定后的目录）
  assert.equal(srv.minifigCalibrationPolicy({ parts: [{ id: 'a', part: '3001', pose: 'seated-v1' }] }).needsCalibration, true);
  assert.equal(srv.minifigCalibrationPolicy({ parts: [{ id: 'a', part: '3001', pose: 'stand-v1' }] }).needsCalibration, false,
    '站姿是恒等变换（src/core/part-pose.js），不构成标定理由');

  // 3) 含「会被标定改写几何」的件号——集合来自 minifig-cavity-boxes.json 的 parts 键，代码里不硬编码件号
  const ids = srv.minifigCalibrationPolicy(plain).calibratedPartIds;
  assert.ok(Array.isArray(ids) && ids.length > 0, '标定件号集合不能为空（否则第 3 条判据形同虚设）');
  for (const id of ids) {
    assert.equal(srv.minifigCalibrationPolicy({ parts: [{ id: 'a', part: id }] }).needsCalibration, true,
      `含标定件号 ${id} 的模型必须开标定`);
  }

  // 生成器名字不再参与判定：给它一个历史生成器名也照样按数据判
  const namedOnly = { meta: { generator: 'scripts/gen-60239-manual-v3.mjs' }, parts: [{ id: 'a', part: '3001' }] };
  assert.equal(srv.minifigCalibrationPolicy(namedOnly).needsCalibration, false,
    '光有生成器名字、模型数据又不需要标定时，不得凭名字打开标定');
});

test('MCP：真实 60239 模型按数据结构被判定为需要标定，普通模型不需要', () => {
  const srv = createMcpServer({ rootDir: ROOT });
  const car = readJSON('examples/60239.brick.json');
  assert.equal(srv.minifigCalibrationPolicy(car).needsCalibration, true);
  for (const rel of ['examples/cottage.brick.json', 'examples/mecha.brick.json',
    'examples/lantern.reconstructed.v10.brick.json']) {
    assert.equal(srv.minifigCalibrationPolicy(readJSON(rel)).needsCalibration, false,
      `${rel} 不含人仔姿态/标定件，不得开标定（那会平白多出 180ms 量测开销并改变目录）`);
  }
});

// ---------------------------------------------------------------- 4) 上界夹具可复现契约

test('夹具契约：从复现命令生成全部产物后，--check-fixture 严格复算通过', (t) => {
  const outDir = path.join(ROOT, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(outDir, 'phase7-ceilings-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const prefix = path.relative(ROOT, scratch).split(path.sep).join('/');
  const isolate = (value) => value.replaceAll('out/_trackb_baseline/', `${prefix}/trackb/`)
    .replaceAll('out/phase6-preds/', `${prefix}/phase6/`);
  const fixture = readJSON(CEILINGS);
  fixture.reproduce = fixture.reproduce.map(isolate);
  for (const entry of Object.values(fixture.models)) entry.occupancy = isolate(entry.occupancy);

  for (const command of fixture.reproduce) {
    const [, ...args] = command.split(/\s+/);
    const run = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
    assert.equal(run.status, 0, `${command}\n${run.error?.message || run.stderr}`);
  }
  const fixturePath = path.join(scratch, 'ceilings.json');
  fs.writeFileSync(fixturePath, JSON.stringify(fixture));
  const res = spawnSync(process.execPath, [path.join(ROOT, 'tools/part-reach-ceiling.mjs'),
    '--check-fixture', fixturePath], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
  const lastLine = (res.stdout || '').trim().split('\n').pop() || '';
  const parsed = JSON.parse(lastLine);
  assert.equal(res.status, 0, `--check-fixture 必须 exit 0，实得 ${res.status}：${parsed.errors?.join('; ')}`);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.models.length, Object.keys(fixture.models).length);
  assert.ok(parsed.models.every((model) => model.recomputed !== null));
  const entry = parsed.models.find((m) => m.id === '60239');
  assert.ok(entry, '检查结果必须覆盖 60239');
  assert.equal(entry.occupancyStatus, 'regenerable-from-reproduce');
});

test('夹具契约：60239 的 occupancy 与 reproduce[] 指向同一条 canonical 路径', () => {
  const c = readJSON(CEILINGS);
  const e = c.models['60239'];
  assert.equal(e.occupancy, 'out/phase6-preds/60239.pa.brick.json',
    '60239 产物必须落在 out/phase6-preds/ 这条 canonical 路径上（Phase 6 复审 P2）');
  const reproduce = c.reproduce || [];
  const mentions = reproduce.filter((cmd) => cmd.includes('60239.pa.brick.json'));
  assert.ok(mentions.length >= 2, `reproduce[] 必须有生成与标定两条命令引用该产物，实得 ${mentions.length}`);
  for (const cmd of mentions) {
    assert.ok(cmd.includes(e.occupancy),
      `复现命令必须使用夹具记录的同一路径 ${e.occupancy}，实际命令：${cmd}`);
  }
  // 旧的（不存在的）目录不得再残留于 60239 相关命令里——那正是被复审指出的静默漂移
  for (const cmd of reproduce.filter((x) => x.includes('60239'))) {
    assert.equal(/out\/phase6-pkg-b/.test(cmd), false, `60239 复现命令仍指向旧目录：${cmd}`);
  }
  // 冻结数值与 provenance 不得被本次改动带偏
  assert.equal(e.reach, 39);
  assert.equal(e.partOnlyMax, 0.6);
  assert.equal(e.partColorMax, 0.143);
  assert.equal(e.connMax, 0.389);
  assert.equal(e.provenance?.source, 'synthetic-control');
});

test('夹具契约：lantern / cottage / mecha 三条逐字不变（字段集合也不得新增）', () => {
  const c = readJSON(CEILINGS);
  const frozen = {
    lantern: {
      tier: 'B1a', truth: 'examples/lantern.reconstructed.v10.brick.json',
      occupancy: 'out/_trackb_baseline/lantern.scaffold.brick.json', available: true,
      gtParts: 88, reach: 84, reachColor: 6, gtEdges: 112, inducedEdges: 100,
      partOnlyMax: 0.977, partColorMax: 0.128, connMax: 0.943, shift: [0, 0, -1],
    },
    cottage: {
      tier: 'B1b', truth: 'examples/cottage.brick.json',
      occupancy: 'out/_trackb_baseline/cottage.scaffold.brick.json', available: true,
      gtParts: 77, reach: 66, reachColor: 31, gtEdges: 203, inducedEdges: 96,
      partOnlyMax: 0.923, partColorMax: 0.574, connMax: 0.642, shift: [0, -1, 0],
    },
    mecha: {
      tier: 'B2', truth: 'examples/mecha.brick.json',
      occupancy: 'out/_trackb_baseline/mecha.scaffold.brick.json', available: true,
      gtParts: 87, reach: 57, reachColor: 16, gtEdges: 481, inducedEdges: 191,
      partOnlyMax: 0.792, partColorMax: 0.311, connMax: 0.568, shift: [5, 1, 2],
    },
  };
  for (const [id, want] of Object.entries(frozen)) {
    const e = c.models[id];
    assert.ok(e, `既有条目 ${id} 不得被删除`);
    assert.deepEqual(e, want, `${id} 条目必须逐字不变（本次只允许改 60239）`);
  }
});

test('夹具契约：validateCeilingFixture 能逐条报出失效形态（负例自检）', () => {
  const shipped = readJSON(CEILINGS);
  const frozen = {
    schema: PART_F1_CEILINGS_SCHEMA,
    reproduce: [...shipped.reproduce, 'node tools/part-reach-ceiling.mjs --truth x --occupancy out/x.brick.json --model x'],
    models: {
      ...shipped.models,
      ok1: {
        tier: 'B2', truth: 'examples/cottage.brick.json',
        occupancy: 'out/_trackb_baseline/cottage.scaffold.brick.json',
        occupiedStatus: undefined, available: true, gtParts: 77, reach: 66, reachColor: 31,
        gtEdges: 203, inducedEdges: 96, partOnlyMax: 0.923, partColorMax: 0.574, connMax: 0.642,
        shift: [0, -1, 0],
      },
    },
  };
  // 只用静态检查（不重算），并把「忽略判定」注入成恒定 true，让负例在无产物时也稳定复现。
  const base = JSON.parse(JSON.stringify(frozen));

  // (a) truth 不存在
  const missingTruth = JSON.parse(JSON.stringify(base));
  missingTruth.models.ok1.truth = 'examples/does-not-exist.brick.json';
  const rA = validateCeilingFixture(missingTruth, { rootDir: ROOT, recompute: false, isIgnored: () => true });
  assert.equal(rA.ok, false);
  assert.ok(rA.errors.some((m) => m.includes('真值模型不存在')), JSON.stringify(rA.errors));

  // (b) occupancyStatus=present 但产物不在
  const presentMissing = JSON.parse(JSON.stringify(base));
  presentMissing.models.ok1.occupancy = 'out/__nonexistent__/cottage.scaffold.brick.json';
  presentMissing.models.ok1.occupancyStatus = 'present';
  const rB = validateCeilingFixture(presentMissing, { rootDir: ROOT, recompute: false, isIgnored: () => true });
  assert.equal(rB.ok, false);
  assert.ok(rB.errors.some((m) => m.includes('present 但产物不在磁盘上')), JSON.stringify(rB.errors));

  // (c) regenerable 但没有任何命令涉及它的目录
  const orphan = JSON.parse(JSON.stringify(base));
  orphan.models.ok1.occupancyStatus = 'regenerable-from-reproduce';
  orphan.reproduce = ['node something-else.mjs'];
  const rC = validateCeilingFixture(orphan, { rootDir: ROOT, recompute: false, isIgnored: () => true });
  assert.equal(rC.ok, false);
  assert.ok(rC.errors.some((m) => m.includes('没有任何命令涉及目录')), JSON.stringify(rC.errors));

  // (d) 命令引用了同一文件名但用了不同路径
  const drifted = JSON.parse(JSON.stringify(base));
  drifted.models.ok1.occupancyStatus = 'regenerable-from-reproduce';
  drifted.reproduce = ['node tools/part-reach-ceiling.mjs --occupancy out/other-dir/cottage.scaffold.brick.json --model ok1'];
  const rD = validateCeilingFixture(drifted, { rootDir: ROOT, recompute: false, isIgnored: () => true });
  assert.equal(rD.ok, false);
  assert.ok(rD.errors.some((m) => m.includes('没有一条使用夹具记录的完整路径')), JSON.stringify(rD.errors));

  // (e) reproduce[] 里有非 node 命令
  const badCmd = JSON.parse(JSON.stringify(base));
  badCmd.models.ok1.occupancyStatus = 'regenerable-from-reproduce';
  badCmd.reproduce = ['echo hello', 'node tools/part-reach-ceiling.mjs --occupancy out/x.brick.json'];
  const rE = validateCeilingFixture(badCmd, { rootDir: ROOT, recompute: false, isIgnored: () => true });
  assert.equal(rE.ok, false);
  assert.ok(rE.errors.some((m) => m.includes('不是可照抄的 node 命令')), JSON.stringify(rE.errors));

  // (f) schema 不对
  const badSchema = JSON.parse(JSON.stringify(base));
  badSchema.schema = 'brickkit-part-f1-ceilings/0';
  const rF = validateCeilingFixture(badSchema, { rootDir: ROOT, recompute: false, isIgnored: () => true });
  assert.equal(rF.ok, false);
  assert.ok(rF.errors.some((m) => m.includes('schema 必须是')), JSON.stringify(rF.errors));

  // (g) Phase 7 审计 P1-A：recompute:true 下产物本地缺失必须 fail-closed（ceiling-unverified），
  //     防止全新克隆里篡改上界数值却静默 ok:true；只有显式 allowUnverified:true 才降级为 warning。
  const absentTamper = JSON.parse(JSON.stringify(base));
  absentTamper.models.ok1.occupancy = 'out/_trackb_baseline/__absent__cottage.scaffold.brick.json';
  absentTamper.models.ok1.occupancyStatus = 'regenerable-from-reproduce';
  absentTamper.reproduce.push('node tools/part-reach-ceiling.mjs --truth examples/cottage.brick.json --occupancy out/_trackb_baseline/__absent__cottage.scaffold.brick.json --model ok1');
  absentTamper.models.ok1.partOnlyMax = 0.05;
  const rG = validateCeilingFixture(absentTamper, { rootDir: ROOT, recompute: true, isIgnored: () => true });
  assert.equal(rG.ok, false, '缺失产物且未开 allowUnverified 时必须 fail-closed');
  assert.ok(rG.errors.some((m) => m.includes('ceiling-unverified')), JSON.stringify(rG.errors));
  const rGAllow = validateCeilingFixture(absentTamper, { rootDir: ROOT, recompute: true, allowUnverified: true, isIgnored: () => true });
  assert.equal(rGAllow.ok, true, '显式 allowUnverified:true 时才允许以 warning 放行');
  assert.ok(rGAllow.warnings.some((m) => m.includes('ceiling-unverified')), JSON.stringify(rGAllow.warnings));

  // (h) Phase 7 审计 P2-B：合成控制图条目的 provenance 诚实性标注不得被删除、改冒实拍或掏空说明
  const synthBase = JSON.parse(JSON.stringify(base));
  synthBase.models.ok1.occupancy = 'out/phase6-preds/60239.pa.brick.json';
  synthBase.models.ok1.occupancyStatus = 'regenerable-from-reproduce';
  synthBase.reproduce = [
    'node cli/brickkit.mjs scaffold --photos bench/fixtures/60239.synthetic.photos.json --model-out out/phase6-preds/60239.pa.brick.json',
    'node tools/part-reach-ceiling.mjs --truth examples/cottage.brick.json --occupancy out/phase6-preds/60239.pa.brick.json --model ok1',
  ];
  for (const mutate of [
    (x) => { delete x.models.ok1.provenance; },
    (x) => { x.models.ok1.provenance = { source: 'real-photo', note: 'fake' }; },
    (x) => { x.models.ok1.provenance = { source: 'synthetic-control', note: '   ' }; },
  ]) {
    const t = JSON.parse(JSON.stringify(synthBase));
    mutate(t);
    const res = validateCeilingFixture(t, { rootDir: ROOT, recompute: false, isIgnored: () => true });
    assert.equal(res.ok, false, '篡改合成控制图 provenance 必须 fail-closed');
    assert.ok(res.errors.some((m) => m.includes('provenance')), JSON.stringify(res.errors));
  }
});

test('夹具契约 NEW-2：复现命令删去 synthetic 字样也不能把控制图改成实拍', () => {
  const fixture = readJSON(CEILINGS);
  fixture.reproduce = fixture.reproduce.map((cmd) => cmd
    .replaceAll('60239.synthetic.photos.json', '60239.photos.json')
    .replaceAll('60239-synthetic-photos', '60239-photos')
    .replace(/\s--synthetic-control\b/g, ''));
  assert.ok(fixture.reproduce.every((cmd) => !/synthetic/i.test(cmd)));
  fixture.models['60239'].provenance = { source: 'real-photo', note: 'captured from real photos' };

  const result = validateCeilingFixture(fixture, { rootDir: ROOT, recompute: false });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((m) => m.startsWith('60239:') && m.includes('provenance.source')),
    JSON.stringify(result.errors));
});

test('夹具契约 NEW-3：删除 mecha 或只留 60239 均缺失必含模型', () => {
  const fixture = readJSON(CEILINGS);
  delete fixture.models.mecha;
  // 与本文件其它用例一致：把「忽略判定」注入成恒定 true。夹具里 lantern/cottage 的占据体
  // 落在被 .gitignore 的 out/ 下，是否被忽略本该由 git 判定——但全新检出没有 .git，
  // 判定会翻转成「present」并凭空多出「产物不在磁盘上」的错误（那不是本用例要断言的东西，
  // 也不是任何 checkout 里都能复现的东西）。注入后夹具的必含模型契约与本用例的断言
  // 在任何检出里都得到同一结果。
  const missingMecha = validateCeilingFixture(fixture, { rootDir: ROOT, recompute: false, isIgnored: () => true });
  assert.equal(missingMecha.ok, false);
  assert.deepEqual(missingMecha.errors, ['[ceiling-model-missing] 夹具 models 缺少必含模型 mecha']);

  fixture.models = { '60239': fixture.models['60239'] };
  const singleModel = validateCeilingFixture(fixture, { rootDir: ROOT, recompute: false, isIgnored: () => true });
  assert.equal(singleModel.ok, false);
  assert.equal(singleModel.errors.filter((m) => m.includes('[ceiling-model-missing]')).length, 3);
});
