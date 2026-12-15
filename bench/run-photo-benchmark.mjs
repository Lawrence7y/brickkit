#!/usr/bin/env node
// bench/run-photo-benchmark.mjs —— 照片基准 V1（灯笼 v10 × GT 4 张 + 4 条负样本）
//
// 目标：把「照片基准」变成一条**可复跑、不可静默漂移**的命令，而不是一堆人工记录的分数。
// 它做四件事：
//   1) 版本绑定：manifest 里每个 `{path, blob}` 都是输入/代码/配置的指纹（bench/lib/blob-hash.mjs，
//      跨平台一致的 `sha1-git-blob-lf-v1`）。任何一个 blob 不符 → 退出 2，且**不跑任何测量**。
//   2) 配置绑定：`config.jointW` 必须逐字段等于 `src/core/diff.js` 的 `JOINT_W`；
//      `config.gateProbes` 用 `evaluateStructuralGate` 做阈值边界探测（below→false / above→true）。
//      结构门禁的阈值是源码字面量、没有导出常量，边界探针是唯一不改源码就能锁住它的办法。
//   3) 测量：直接 `import { runDiff }`（与 CLI 同一路径），几何用**显式 `catalog/ldraw` 已跟踪子集**
//      烘焙后通过 `opts.baked` 传入（绝不读本机未跟踪的 `catalog/ldraw-full`）。
//   4) 防真空通过：`evaluateStructuralGate([])` 与「全部照片 degraded」都会返回 `passed:true`，
//      所以 runner 另外断言「非降级打分照片数 ≥ minValidPhotos」「degraded ≤ maxDegraded」
//      「每条打分行的 positionSim 存在」（缺 positionSim 会让 IoU/peripheral/chiral 三项检查整段跳过）。
//
// ── freeze / verify / record 三者分离（本轮硬要求）────────────────────────────────
//   verify（默认）：只读。重算全部 blob + expectationDigest + JOINT_W + gateProbes，然后跑阶段。
//   freeze        ：显式重算并**只**回写 `{path,blob,bytes}` 绑定与 `frozen{at,reason}`，
//                   绝不改 `expectation` / `config.gateProbes` / `negatives[].expect`（这些结构上
//                   不含 `path`+`blob` 对象，freeze 无从下手）。必须带 `--reason`。
//                   若已存在的 `expectationDigest` 与当前期望不符（有人手改期望），freeze 拒绝，
//                   除非显式 `--accept-expectation-change`——这样"刷新绑定"永远不能顺手降门槛。
//   record        ：只把本次实测量复制到 `<runDir>/recorded.json`，**不改 manifest**、不参与判定；
//                   断言失败时直接拒绝 record（退出 1）。它不能让任何失败变通过。
//
// 用法：
//   node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json            # verify + 全阶段
//   node bench/run-photo-benchmark.mjs --manifest ... --only hash                               # 只验指纹（<1s）
//   node bench/run-photo-benchmark.mjs --manifest ... --only negatives-validate                # 只验负样本 validate
//   node bench/run-photo-benchmark.mjs --manifest ... --only negative-norender                 # 只验 v9 no-render 对照
//   node bench/run-photo-benchmark.mjs --manifest ... --fast                                   # 跳过 v9 的 diff 与渲染诊断
//   node bench/run-photo-benchmark.mjs --manifest ... --freeze --reason "升级目录后重锁输入"     # 显式重冻
//   node bench/run-photo-benchmark.mjs --manifest ... --record                                  # 达标后留存实测量
//
// 退出码（与 docs/photo-benchmark-implementation.md §6 一致）：
//   0 = 全部断言通过
//   1 = 任一断言失败（摘要与逐阶段明细仍会落盘）
//   2 = 输入/配置/期望漂移，或 manifest/参数不合规（此时不跑测量）
//   3 = 需要的阶段要浏览器但本机没有（本次不判通过）
//
// 只在本文件内实现判定逻辑；度量一律复用 src/core/diff.js / src/core/core.js / src/core/photo-convert.js，
// 不重新实现任何评分。所有路径按仓库根解析，不依赖 cwd。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { HASH_ALGORITHM, hashBuffer, hashFile, gitBlobHash } from './lib/blob-hash.mjs';
import { evaluateStructuralGate, getModelGeometries, JOINT_W, runDiff } from '../src/core/diff.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { diagnoseConversion, computeModelSpan } from '../src/core/photo-convert.js';
import { evaluateScaleGate } from '../src/core/convert/scale-gate.js';
import { doorInterfaceReport } from '../src/core/door-interface-report.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..');
export const RUNS_DEFAULT = 'out/bench-runs';      // out/ 已 gitignore，默认落这里（本切片不改 .gitignore）
export const EXIT = { OK: 0, ASSERT: 1, DRIFT: 2, NO_BROWSER: 3 };

const rel = (p) => String(p).replace(/\\/g, '/');
const readJson = (abs) => JSON.parse(fs.readFileSync(abs, 'utf8'));
const nowIso = () => new Date().toISOString();
const secs = (startNs) => +(Number(process.hrtime.bigint() - startNs) / 1e9).toFixed(3);

// ------------------------------------------------------------------ 纯函数：绑定 / 指纹

/** 递归找出所有 `{path: string, blob: string}` 绑定对象（返回持有者引用，freeze 可直接回写）。
 *  manifest 的其余部分（expectation / gateProbes / negatives[].expect）**不含**这种形状，
 *  因此 freeze 在结构上不可能改动判定标准。 */
export function collectBindings(manifest) {
  const out = [];
  const walk = (node, trail) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach((v, i) => walk(v, `${trail}[${i}]`)); return; }
    if (typeof node.path === 'string' && typeof node.blob === 'string') {
      out.push({ trail, holder: node, path: node.path });
      return;                       // 绑定对象内部不再下钻（不会嵌套第二层 path/blob）
    }
    for (const [k, v] of Object.entries(node)) walk(v, trail ? `${trail}.${k}` : k);
  };
  walk(manifest, '');
  return out;
}

/** 逐个重算绑定指纹；不抛错，返回可审计的行（expected / actual / ok / reason）。 */
export function verifyBindings(manifest, root = ROOT) {
  return collectBindings(manifest).map((b) => {
    const abs = path.resolve(root, b.path);
    const unbound = !b.holder.blob;
    if (!fs.existsSync(abs)) {
      return { trail: b.trail, path: rel(b.path), expected: b.holder.blob || null, actual: null, ok: false, reason: 'missing-file' };
    }
    const h = hashFile(root, b.path);
    const ok = !unbound && h.blob === b.holder.blob;
    return {
      trail: b.trail, path: rel(b.path), expected: b.holder.blob || null, actual: h.blob,
      bytes: h.bytes, ok,
      ...(unbound ? { reason: 'unbound' } : ok ? {} : { reason: 'blob-mismatch' }),
    };
  });
}

/**
 * 绑定目录的**应有槽位**（审查 F5）：`collectBindings()` 只收现存对象，因此整条删掉
 * `code.diff` 之后绑定数从 27 掉到 26、drift=0、digest 不变、freeze 也照着「无漂移」通过。
 * 这里把「绑定必须覆盖哪些槽位」写成结构清单并在 verify/freeze 两侧都断言：
 *   · 必填：model / generator / photos.manifest / photos.files[] / catalog.* / code.* / negatives[].model；
 *   · `photos.files` 与 `negatives` 的长度同时受期望约束（删掉一条也算漂移）。
 *   · C-13 解耦口径：`code.viewerHtml` 槽位保留以兼容既有锚点/夹具测试，但真实 manifest 应将其绑定到
 *     headless 渲染注模契约源码（`src/core/diff/render-session.js`）及核心 diff/pose 模块，而不直接钉死
 *     包含大量 UI CSS/模板/样例数据的构建产物 `dist/viewer.html`，避免纯界面改版触发基准假失败。
 *   · 本轮新增的评分子模块走**独立绑定表** `SCORING_BINDING_PATHS`（见下），不并进 `fixed`：
 *     历史夹具不 import 这些模块，合并会逼它们造无关文件；启用条件由 manifest 自身的声明决定。
 */
export const REQUIRED_BINDING_TRAILS = Object.freeze({
  fixed: [
    'model', 'generator', 'photos.manifest',
    'catalog.parts', 'catalog.partsLdraw', 'catalog.colors', 'catalog.interfaces', 'catalog.ldrawManifest',
    'code.diff', 'code.diffProvenance', 'code.rollConsensus', 'code.externalPhotoMask', 'code.core', 'code.photoConvert', 'code.loader', 'code.ldraw', 'code.doorInterface',
    'code.viewerHtml', 'code.blobHash', 'code.runner', 'code.test', 'code.implementationDoc',
  ],
  /**
   * 条件槽位：只在 manifest 声明了对应判定标准时才必填。
   *
   * `code.scaleGate` 为什么是条件的：一份 manifest 一旦写了 `expectation.scale`（绝对尺度真值），
   * 它就是在用 `src/core/convert/scale-gate.js` 的 ±15% / 0.55 口径判定，那这份源码就必须被指纹锁住
   * （否则放宽阈值会让基准在「模型尺寸不对」时照样 bench-passed）。反过来，只测「绑定/锚/freeze 机制」
   * 的最小夹具（`test/photo-benchmark*.test.mjs`、E2E 篡改夹具）没有尺度判定标准，塞一条 scaleGate
   * 绑定只会让它们被迫造一个与本测试无关的文件。所以：**有判定标准就必填，没有就不要求**。
   */
  whenScaleExpected: ['code.scaleGate'],
  /** 这些前缀必须按 manifest 里的实际条目数一一对应（photos.files[i] / negatives[i].model）。 */
  indexed: ['photos.files', 'negatives'],
});

/**
 * 本轮新增评分链路的**独立绑定表**（photo-scope / roll-evidence / mask-evidence / pose-record /
 * calibrate / report / diff-ext / mechanism-pose）：trail → 唯一合法路径。
 *
 * 为什么不并进 `REQUIRED_BINDING_TRAILS.fixed`：`test/photo-benchmark.test.mjs` 与
 * `test/photo-benchmark-anchor.test.mjs` 的历史夹具只测「绑定/锚/freeze 机制」，它们既不 import
 * 也不运行这些评分子模块；把 8 条槽位塞进 `fixed` 会把那些夹具全变成「槽位不完整」，
 * 等于用新需求改写既有测试契约（任务明确禁止）。
 *
 * 启用条件（`scoringBindingTrails`）：只要满足任一「已声明」事实就要求 8 条全部必填——
 *   · manifest **声明了任意一条**评分模块绑定（含只剩 `path`、`blob` 字段被破坏的残件）；
 *   · 或它是**仓库正式基准**（`isOfficialBenchmarkManifest`，见下）。
 * 为什么不能只靠第一条：把 8 条整组删掉（或把每条的 `blob` 字段抽掉）会让
 * `collectBindings` 一条都看不见，旧实现就把它当「历史夹具」放行——这正是本轮要堵的退路。
 * 最小夹具两条都不满足，因此不受影响。
 * 三份真实基准的完整覆盖由 `test/astra-benchmark-bindings.test.mjs` 逐份断言
 * （删任意一条 / 整组删除 / 整组破损 / 换路径 / 内容漂移都会红）。
 *
 * 这里只做结构校验（存在 + 路径固定）：内容漂移由 `verifyBindings` 的 blob 比对检出；
 * 如果这里也比 blob，freeze 就永远无法为重绑而通过槽位检查。
 * 模块要是真的换路径，必须先改这张表（以及 `test/astra-benchmark-bindings.test.mjs` 里的
 * `EXPECTED_SCORING`），不能靠 `--freeze` 静默把绑定挪到另一个文件上。
 */
export const SCORING_BINDING_PATHS = Object.freeze({
  'code.diffPhotoScope': 'src/core/diff/photo-scope.js',
  'code.diffRollEvidence': 'src/core/diff/roll-evidence.js',
  'code.diffMaskEvidence': 'src/core/diff/mask-evidence.js',
  'code.diffPoseRecord': 'src/core/diff/pose-record.js',
  'code.diffCalibrate': 'src/core/diff/calibrate.js',
  'code.diffReport': 'src/core/diff/report.js',
  'code.diffExt': 'src/core/diff/diff-ext.js',
  'code.mechanismPose': 'src/core/mechanism-pose.js',
});

/**
 * 仓库正式基准的**可审计身份证**：不看 manifest id / 模型名，只看两类结构性事实。
 *
 *   ① 仓库代码绑定：`code.runner / code.test / code.implementationDoc` 指向仓库自己的基准实现、
 *      测试与说明文档。历史合成夹具一律指向夹具内的占位文件（`bench/runner.mjs`、
 *      `test/code.test.mjs`、`docs/code.md`、`m.json`），所以这条不会把夹具误判成正式清单。
 *   ② 正式配置特征：`expectation.scale`（带期望尺寸）+ `requiredPhotoIds` ≥ 4（多视角整机对账）。
 *      这两个字段在 `expectation` 里，受 `expectationDigest` + 外部锚双重保护：删改它必须
 *      `--freeze --accept-expectation-change` 并留痕，因此不能靠「删评分绑定」静默摘掉身份证。
 *
 * 两条信号互相冗余：拆掉 8 条评分绑定（甚至抽掉它们的 `blob` 字段）或替换上述固定槽位的
 * 路径，都不能让正式清单降级成「未启用评分模块表」的历史夹具形态。
 */
export const OFFICIAL_BENCHMARK_CODE_PATHS = Object.freeze({
  runner: 'bench/run-photo-benchmark.mjs',
  test: 'test/photo-benchmark.test.mjs',
  implementationDoc: 'docs/photo-benchmark-implementation.md',
});

/** 正式基准判别信号清单（供 verify 报告与测试审计；空数组 = 不是正式基准）。 */
export function officialBenchmarkSignals(manifest) {
  const signals = [];
  if (!manifest || typeof manifest !== 'object' || manifest.kind !== 'brickkit-photo-benchmark') return signals;
  for (const [key, expected] of Object.entries(OFFICIAL_BENCHMARK_CODE_PATHS)) {
    const p = manifest.code?.[key]?.path;
    if (typeof p === 'string' && rel(p) === expected) signals.push(`code.${key}=${expected}`);
  }
  const scale = manifest.expectation?.scale?.expected;
  const ids = manifest.expectation?.diff?.requiredPhotoIds;
  if (scale && typeof scale === 'object' && Array.isArray(ids) && ids.length >= 4) {
    signals.push(`multi-view-scale:requiredPhotoIds=${ids.length}`);
  }
  return signals;
}

export function isOfficialBenchmarkManifest(manifest) {
  return officialBenchmarkSignals(manifest).length > 0;
}

/** `code.*` 下属于评分模块表的键（不含 `code.` 前缀）。 */
const SCORING_BINDING_KEYS = Object.freeze(Object.keys(SCORING_BINDING_PATHS).map((t) => t.replace(/^code\./, '')));

/** manifest 里**看起来在声明**评分模块的痕迹：`code.<key>` 这个键存在就算（值哪怕是 `null`、
 *  字符串或缺 `blob` 的残件也算）——`collectBindings` 只认 `{path,blob}` 双字符串，这些形态它看不见，
 *  整组破损才不会被当成「一条都没绑」。 */
function declaredScoringEntries(manifest) {
  const code = manifest?.code;
  if (!code || typeof code !== 'object' || Array.isArray(code)) return [];
  return SCORING_BINDING_KEYS.filter((key) => code[key] !== undefined);
}

/** manifest 声明的评分模块槽位：没有任何声明痕迹且不是正式基准 → 不启用（历史夹具）；
 *  否则 8 条全部必填，防止「只锁一半」与「整组删除/破坏后退化成夹具」。 */
export function scoringBindingTrails(manifest) {
  const declaredByBinding = collectBindings(manifest)
    .some((b) => Object.prototype.hasOwnProperty.call(SCORING_BINDING_PATHS, b.trail));
  const declared = declaredByBinding || declaredScoringEntries(manifest).length > 0 || isOfficialBenchmarkManifest(manifest);
  return declared ? Object.keys(SCORING_BINDING_PATHS) : [];
}

/** 评分模块绑定的结构校验：缺槽位 / 路径被替换 / 条目破损（内容漂移交给 verifyBindings）。
 *  这里按 `code.<key>` **直接核对对象**，不走 `collectBindings`：后者只认 `{path,blob}` 双字符串，
 *  `blob` 字段被抽掉时整条会「消失」，正是整组破损被误判成未启用的原因。
 *  `enforced:false` 表示这份 manifest 未绑定评分模块（最小夹具），此时不强制。 */
export function checkScoringBindings(manifest) {
  const trails = scoringBindingTrails(manifest);
  if (!trails.length) return { ok: true, enforced: false, checked: 0, problems: [] };
  const code = manifest?.code && typeof manifest.code === 'object' && !Array.isArray(manifest.code) ? manifest.code : {};
  const problems = [];
  for (const trail of trails) {
    const expected = SCORING_BINDING_PATHS[trail];
    const holder = code[trail.replace(/^code\./, '')];
    if (holder === undefined) { problems.push({ trail, reason: 'missing-slot', expected }); continue; }
    if (holder === null || typeof holder !== 'object' || Array.isArray(holder)) {
      problems.push({ trail, reason: 'corrupt-entry', expected, actual: holder === null ? null : typeof holder });
      continue;
    }
    if (typeof holder.path !== 'string') {
      problems.push({ trail, reason: 'corrupt-entry', expected, actual: holder.path === undefined ? '(path 缺失)' : holder.path });
      continue;
    }
    const actual = rel(holder.path);
    if (actual !== expected) { problems.push({ trail, reason: 'path-mismatch', expected, actual }); continue; }
    if (typeof holder.blob !== 'string') {
      problems.push({ trail, reason: 'corrupt-entry', expected, actual: holder.blob === undefined ? '(blob 缺失)' : typeof holder.blob });
    }
  }
  return { ok: problems.length === 0, enforced: true, checked: trails.length, problems };
}

/** 某个 manifest 真正必填的固定槽位（含条件槽位与评分模块表）。verify 与 freeze 共用这一份推导。 */
export function requiredFixedTrails(manifest) {
  const conditional = [
    ...(manifest?.expectation?.scale ? REQUIRED_BINDING_TRAILS.whenScaleExpected : []),
    ...scoringBindingTrails(manifest),
  ];
  return [...REQUIRED_BINDING_TRAILS.fixed, ...conditional];
}

/** 校验绑定槽位完整性；返回缺失/多余的槽位（不抛错，供 verify 与 freeze 共用）。 */
export function checkBindingSlots(manifest) {
  const trails = new Set(collectBindings(manifest).map((b) => b.trail));
  const required = requiredFixedTrails(manifest);
  const missing = required.filter((t) => !trails.has(t));
  const photoFiles = [...trails].filter((t) => /^photos\.files\[\d+\]$/.test(t));
  const negativeModels = [...trails].filter((t) => /^negatives\[\d+\]\.model$/.test(t));
  const expectPhotos = Array.isArray(manifest?.photos?.files) ? manifest.photos.files.length : 0;
  const expectNegatives = Array.isArray(manifest?.negatives) ? manifest.negatives.length : 0;
  // `photos.files` / `negatives` 被整个清空时 expect 也会变 0，单比长度会“0 == 0”漏检。
  // 用判定标准里登记的照片 id 数作下限（requiredPhotoIds 是被打分照片的显式清单）。
  const requiredPhotoIds = Array.isArray(manifest?.expectation?.diff?.requiredPhotoIds)
    ? manifest.expectation.diff.requiredPhotoIds.length : 0;
  const minPhotos = Math.max(1, requiredPhotoIds);
  const problems = [];
  for (const t of missing) problems.push({ trail: t, reason: 'missing-slot' });
  if (photoFiles.length !== expectPhotos || photoFiles.length < minPhotos) {
    problems.push({
      trail: 'photos.files[]', reason: 'slot-count-mismatch',
      expected: Math.max(expectPhotos, minPhotos), actual: photoFiles.length,
    });
  }
  if (negativeModels.length !== expectNegatives || negativeModels.length < 1) {
    problems.push({
      trail: 'negatives[].model', reason: 'slot-count-mismatch',
      expected: Math.max(expectNegatives, 1), actual: negativeModels.length,
    });
  }
  // 评分模块表：缺槽位已由上面的 required 清单报出，这里只补「路径被替换 / 条目破损」。
  for (const p of checkScoringBindings(manifest).problems) {
    if (p.reason !== 'missing-slot') problems.push(p);
  }
  return {
    ok: problems.length === 0,
    expected: required.length + Math.max(expectPhotos, minPhotos) + Math.max(expectNegatives, 1),
    actual: trails.size,
    problems,
  };
}

/** 判定标准指纹：只覆盖「判定用的配置 + 期望 + 负样本期望」。
 *  freeze 前后必须相等；verify 时与 manifest 里登记的 digest 比对，不等即 exit 2。
 *  这样即使有人手改 `expectation.minScore`，也会在 verify 阶段被点名，而不是悄悄生效。 */
export function expectationDigest(manifest) {
  const view = {
    config: {
      nodeMin: manifest?.config?.nodeMin,
      diffMode: manifest?.config?.diffMode,
      width: manifest?.config?.width,
      height: manifest?.config?.height,
      threshold: manifest?.config?.threshold,
      jointW: manifest?.config?.jointW,
      gate: manifest?.config?.gate,
      thicknessThreshold: manifest?.config?.thicknessThreshold,
      gateProbes: manifest?.config?.gateProbes,
    },
    expectation: manifest?.expectation ?? null,
    negatives: (manifest?.negatives || []).map((n) => ({ id: n.id, flags: n.flags || [], expect: n.expect || {} })),
  };
  return gitBlobHash(Buffer.from(JSON.stringify(view), 'utf8'));
}

/** manifest 结构硬约束（任何一条不满足都是 exit 2，不进入测量）。 */
export function validateManifestShape(m) {
  const bad = (msg) => { throw new Error(`manifest 不合规：${msg}`); };
  if (!m || typeof m !== 'object') bad('不是 JSON 对象');
  if (m.kind !== 'brickkit-photo-benchmark') bad(`kind 必须是 "brickkit-photo-benchmark"，收到 ${JSON.stringify(m.kind)}`);
  if (m.schemaVersion !== '1.1') bad(`schemaVersion 必须是 "1.1"，收到 ${JSON.stringify(m.schemaVersion)}`);
  if (m.hashAlgorithm !== HASH_ALGORITHM) bad(`hashAlgorithm 必须是 "${HASH_ALGORITHM}"，收到 ${JSON.stringify(m.hashAlgorithm)}`);
  if (!m.id || typeof m.id !== 'string') bad('缺少字符串 id');
  for (const k of ['model', 'generator', 'catalog', 'photos', 'code', 'config', 'expectation']) {
    if (!m[k] || typeof m[k] !== 'object') bad(`缺少 ${k} 段`);
  }
  if (!m.model?.path) bad('model.path 缺失');
  if (!m.photos?.manifest?.path) bad('photos.manifest.path 缺失');
  if (!Array.isArray(m.photos?.files) || !m.photos.files.length) bad('photos.files 不能为空');
  if (!Array.isArray(m.catalog?.ldrawRoots) || !m.catalog.ldrawRoots.length) bad('catalog.ldrawRoots 必须显式给出（基准不得依赖默认全量镜像顺序）');
  if (m.catalog.allowLdrawFull !== false) bad('catalog.allowLdrawFull 必须显式为 false');
  if (!Number.isFinite(m.config?.width) || m.config.width < 64) bad('config.width 必须是 ≥64 的数字');
  if (!m.config?.jointW || typeof m.config.jointW !== 'object') bad('config.jointW 缺失');
  if (!Array.isArray(m.config?.gateProbes) || !m.config.gateProbes.length) bad('config.gateProbes 不能为空');
  if (!m.expectation?.diff || !Number.isFinite(m.expectation.diff.minScore)) bad('expectation.diff.minScore 缺失');
  if (!Number.isInteger(m.expectation?.diff?.minValidPhotos) || m.expectation.diff.minValidPhotos < 1) bad('expectation.diff.minValidPhotos 必须是 ≥1 的整数（防全 degraded 真空通过）');
  if (!Number.isInteger(m.expectation?.diff?.maxDegraded) || m.expectation.diff.maxDegraded < 0) bad('expectation.diff.maxDegraded 必须是非负整数');
  // `requireGate` 必须是 true（独立复核）：它此前既不被 runner 读取、也没有校验，于是「改成 false
  // 看起来像关掉门禁」——实际不会（门禁是硬编码 gate.passed 检查），但会误导读者。这里改为**显式
  // 校验必须为 true**：要么按要求保持 true，要么改 schema 删除该字段；不允许存在「写了但不生效」。
  if (m.expectation?.diff?.requireGate !== true) {
    bad('expectation.diff.requireGate 必须显式为 true（门禁由 runner 的 gate.passed 断言强制执行）');
  }
  // 绝对尺度真值（scale gate）：`expectation.scale` 登记「这份模型实测应该是多大」，让 runner 能在
  // `validate.positive` 里独立核一次尺寸——否则「模型被换成均匀偏小的版本」仍能拿高分（diff 的面积归一掩盖尺寸）。
  //
  // 这里**只校验形状、不强制存在**：`validateManifestShape` 同时服务于 freeze 的临时夹具
  // （`test/photo-benchmark*.test.mjs` / E2E 的篡改夹具，它们只关心「绑定/锚」的机制，不该被迫
  // 造一份尺度真值）。「三份真实基准都必须有 expectation.scale」由
  // `test/photo-benchmark.test.mjs` 逐份断言——判定标准（含 scale 真值）本身还受
  // `expectationDigest` + 外部锚保护，改它必须显式重冻。
  const scaleExp = m.expectation?.scale;
  if (scaleExp !== undefined) {
    if (!scaleExp || typeof scaleExp !== 'object') bad('expectation.scale 必须是对象（{expected:{xStuds,zStuds,yPlates}, tolerance, minVolumeRatio}）');
    const scaleExpected = scaleExp.expected;
    if (!scaleExpected || typeof scaleExpected !== 'object') bad('expectation.scale.expected 缺失（{xStuds,zStuds,yPlates}）');
    for (const k of ['xStuds', 'zStuds', 'yPlates']) {
      if (!Number.isFinite(scaleExpected[k]) || scaleExpected[k] < 2) bad(`expectation.scale.expected.${k} 必须是 ≥2 的数字`);
    }
    for (const k of ['tolerance', 'minVolumeRatio']) {
      if (scaleExp[k] !== undefined && (!Number.isFinite(scaleExp[k]) || scaleExp[k] < 0)) bad(`expectation.scale.${k} 必须是非负数字`);
    }
  }
  if (!Array.isArray(m.negatives) || !m.negatives.length) bad('negatives 不能为空');
  for (const n of m.negatives) {
    if (!n.id || typeof n.id !== 'string') bad('negatives[].id 缺失');
    if (!n.model?.path) bad(`负样本 ${n.id} 缺 model.path`);
    if (!Array.isArray(n.flags)) bad(`负样本 ${n.id} 必须显式登记 flags（否则会产生假失败）`);
    if (!n.expect || typeof n.expect !== 'object') bad(`负样本 ${n.id} 缺 expect`);
    if (n.expect.diff && n.expect.diff.requireGate !== true) {
      bad(`负样本 ${n.id} 的 expect.diff.requireGate 必须显式为 true`);
    }
  }
  return true;
}

/** 版本号比较（只比数字段；用于 nodeMin）。 */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map((x) => Number(x) || 0);
  const pb = String(b).split('.').map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

// ------------------------------------------------------------------ 纯函数：门禁与覆盖

const HEALTHY_ROW = Object.freeze({
  id: 'probe', kind: 'exterior', score: 0.9,
  silhouetteIoU: 0.9, peripheralIoU: 0.9, structureSim: 0.9, colorSim: 0.9,
  positionSim: 0.9, chiralMismatch: false, degraded: false,
});

/** 逐条最小输入探测 `evaluateStructuralGate` 的阈值边界：below 必须 false，above 必须 true。
 *  探针行默认带 positionSim —— 不带的话 `evaluateStructuralGate` 会整段跳过
 *  silhouetteIoU / peripheralIoU / chiralMismatch 三项（`hasPos` 分支），探针就测不到那三道阈值。
 *  专门验证「缺 positionSim 时门禁少三道检查」这条缺口的探针用 `rows` 显式给整组输入。 */
export function evaluateProbes(probes) {
  const rows = [];
  const run = (probe, kind, c) => {
    const input = Array.isArray(c.rows) ? c.rows : [{ ...HEALTHY_ROW, ...(c.row || {}), id: `probe-${probe.name}-${kind}` }];
    const gate = evaluateStructuralGate(input);
    return {
      probe: probe.name, kind, ok: gate.passed === c.expectPassed,
      expectPassed: c.expectPassed, passed: gate.passed,
      failedViews: gate.failedViews.length, row: input[0] ?? null,
    };
  };
  for (const probe of probes) {
    rows.push(run(probe, 'below', probe.below));
    (probe.above || []).forEach((c, i) => rows.push(run(probe, `above${i || ''}`, c)));
  }
  return { ok: rows.length > 0 && rows.every((r) => r.ok), rows };
}

/** 防真空通过：非降级打分照片数、degraded 张数、指定照片是否非降级。
 *  注意 `overall.degradedPhotos` 只在非空时存在（src/core/diff.js 的 report 构造），
 *  缺失一律按 `[]` 处理——否则「全部 degraded」会被读成「没有 degraded」。 */
export function assertPhotoCoverage(overall, photos, expectation = {}) {
  const rows = (photos || []).filter((r) => r && r.score != null && !r.error);
  const valid = rows.filter((r) => !r.degraded);
  const validIds = valid.map((r) => r.id);
  const degradedPhotoIds = Array.isArray(overall?.degradedPhotos) ? overall.degradedPhotos.slice() : [];
  const minValid = Number.isInteger(expectation.minValidPhotos) ? expectation.minValidPhotos : 1;
  const maxDegraded = Number.isInteger(expectation.maxDegraded) ? expectation.maxDegraded : 0;
  const failures = [];
  if (valid.length < minValid) {
    failures.push({ code: 'photo-coverage', msg: `非降级打分照片 ${valid.length} < minValidPhotos ${minValid}（空照片/全 degraded 不得算通过）`, expect: `>= ${minValid}`, actual: valid.length });
  }
  if (degradedPhotoIds.length > maxDegraded) {
    failures.push({ code: 'degraded-photos', msg: `degraded 照片 ${degradedPhotoIds.length} > maxDegraded ${maxDegraded}（${degradedPhotoIds.join(', ')}）`, expect: `<= ${maxDegraded}`, actual: degradedPhotoIds.length });
  }
  for (const id of expectation.requiredPhotoIds || []) {
    if (!validIds.includes(id)) {
      failures.push({ code: 'photo-not-valid', msg: `期望非降级打分的照片 ${id} 未出现在有效集合（score!=null 且 !degraded）`, expect: id, actual: validIds });
    }
  }
  return { ok: failures.length === 0, validIds, degradedPhotoIds, failures, scoredCount: rows.length };
}

/** 断言节点：统一 expected/actual 形状，便于 summary.json 直接阅读。 */
function push(stage, name, ok, expected, actual, extra = {}) {
  stage.assertions.push({ name, ok: !!ok, expected, actual, ...extra });
  return !!ok;
}

export function countsOf(list) {
  const m = {};
  for (const item of list || []) {
    const code = item && item.code ? item.code : '(无 code)';
    m[code] = (m[code] || 0) + 1;
  }
  return m;
}

export function compareCounts(actual, expected) {
  const codes = [...new Set([...Object.keys(actual || {}), ...Object.keys(expected || {})])].sort();
  const diffs = [];
  for (const code of codes) {
    const a = actual?.[code] || 0;
    const e = expected?.[code] || 0;
    if (a !== e) diffs.push({ code, expected: e, actual: a });
  }
  return { ok: diffs.length === 0, diffs };
}

// ------------------------------------------------------------------ 参数解析与阶段选择

const MEASURE_STAGES = [
  'validate.positive',
  'diagnose.norender',
  'diagnose.render',
  'diff.positive',
  'negatives.validate',
  'negatives.flagisolation',
  'negatives.norender',
  'negatives.diff',
  'negatives.render',
];

const ONLY_MAP = {
  all: MEASURE_STAGES,
  // 前置阶段（hash / probes / preflight / preflight.bake）总是先跑；显式选它们表示“不跑测量”。
  hash: [],
  probes: [],
  preflight: [],
  validate: ['validate.positive'],
  diff: ['diff.positive'],
  diagnose: ['diagnose.norender', 'diagnose.render'],
  'diagnose-norender': ['diagnose.norender'],
  'diagnose-render': ['diagnose.render'],
  negatives: ['negatives.validate', 'negatives.flagisolation', 'negatives.norender', 'negatives.diff', 'negatives.render'],
  'negatives-validate': ['negatives.validate', 'negatives.flagisolation'],
  'negative-norender': ['negatives.norender'],
  'negative-diff': ['negatives.diff'],
  'negative-render': ['negatives.render'],
};

export function parseArgs(argv) {
  const out = {
    manifest: null, mode: 'verify', only: [], fast: false, record: false,
    reason: null, acceptExpectationChange: false, acceptInputChange: false,
    runsDir: RUNS_DEFAULT, quiet: false, help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = (name) => {
      const v = argv[i + 1];
      if (v === undefined || String(v).startsWith('--')) throw new Error(`${name} 缺少取值`);
      i++;
      return v;
    };
    switch (a) {
      case '--manifest': out.manifest = need(a); break;
      case '--verify': out.mode = 'verify'; break;
      case '--freeze': out.mode = 'freeze'; break;
      case '--reason': out.reason = need(a); break;
      case '--accept-expectation-change': out.acceptExpectationChange = true; break;
      case '--accept-input-change': out.acceptInputChange = true; break;
      case '--record': out.record = true; break;
      case '--fast': out.fast = true; break;
      case '--only': out.only.push(...need(a).split(',').map((s) => s.trim()).filter(Boolean)); break;
      case '--runs-dir': out.runsDir = need(a); break;
      case '--quiet': out.quiet = true; break;
      case '--help': case '-h': out.help = true; break;
      default: throw new Error(`未知参数 ${a}`);
    }
  }
  if (out.mode === 'freeze' && out.record) throw new Error('--record 只能用于 verify：freeze 不产生测量，record 也不得改动 manifest');
  if (out.acceptInputChange && out.mode !== 'freeze') throw new Error('--accept-input-change 只能配合 --freeze：输入漂移只能在重冻时显式确认，verify 里确认没有任何意义');
  return out;
}

/** 选出本轮要跑的测量阶段（按 MEASURE_STAGES 的固定顺序去重）。
 *  `--only hash|probes` 只跑前置校验（返回空数组）；未知取值直接报错，避免静默少跑。 */
export function selectStages(only = [], fast = false) {
  if (!only.length) only = ['all'];
  const picked = new Set();
  for (const key of only) {
    const mapped = ONLY_MAP[key];
    if (!mapped) throw new Error(`--only 不认识 "${key}"（可选：${Object.keys(ONLY_MAP).join(' / ')}）`);
    for (const s of mapped) picked.add(s);
  }
  let sel = MEASURE_STAGES.filter((s) => picked.has(s));
  if (fast) sel = sel.filter((s) => s !== 'negatives.diff' && s !== 'negatives.render');
  return sel;
}

export function stageNeedsBrowser(stage) {
  return stage === 'diff.positive' || stage === 'diagnose.render' || stage === 'negatives.diff' || stage === 'negatives.render';
}

/** 判定本轮是否必须因缺浏览器而 exit 3（纯函数，便于单测）。
 *  `stages` 为空（`--only hash` 这类只跑前置的调用）永远不要求浏览器。 */
export function shouldSkipForBrowser(stages, aChromium) {
  const needs = (stages || []).filter(stageNeedsBrowser);
  return { needs, skip: needs.length > 0 && !(aChromium && aChromium.available) };
}

// ------------------------------------------------------------------ 浏览器探测

export function detectChromiumSync() {
  const env = process.env.CHROMIUM_PATH;
  if (env && fs.existsSync(env)) return { available: true, source: 'CHROMIUM_PATH', path: env };
  const cands = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ];
  for (const c of cands) if (fs.existsSync(c)) return { available: true, source: 'system', path: c };
  return { available: false, source: null, path: null };
}

async function detectChromium() {
  const sync = detectChromiumSync();
  if (sync.available) return sync;
  try {
    const { chromium } = await import('playwright');
    const p = chromium.executablePath();
    if (p && fs.existsSync(p)) return { available: true, source: 'playwright', path: p };
  } catch { /* playwright 未安装或不可用 */ }
  return { available: false, source: null, path: null };
}

// ------------------------------------------------------------------ 目录 / 模型 / 几何

export function loadCatalog(manifest, { root = ROOT } = {}) {
  const input = (key) => {
    const file = manifest?.catalog?.[key]?.path;
    if (typeof file !== 'string' || !file) throw new Error(`manifest.catalog.${key}.path 缺失`);
    return readJson(path.resolve(root, file));
  };
  const ext = input('partsLdraw').parts;
  const curated = input('parts').parts;
  const colors = input('colors').colors;
  return { parts: mergeCatalogParts(ext, curated), colors, curated, ext };
}

function loadDoorReport() {
  const file = path.join(ROOT, 'catalog/interfaces.json');
  if (!fs.existsSync(file)) return null;
  const iface = readJson(file);
  return (model, catalog) => doorInterfaceReport(model, catalog, iface);
}

const validateOpts = (flags, { photos = null, doorReport = null } = {}) => ({
  photos,
  seamAudit: flags.includes('seam-audit'),
  motionAudit: flags.includes('motion-audit'),
  assemblyAudit: flags.includes('assembly-audit'),
  doorReport,
});

async function bakeWithRoots(model, cat, roots) {
  return getModelGeometries(model, cat, { ldrawRoots: roots });
}

// ------------------------------------------------------------------ 报告与阶段框架

function makeStage(name, kind) {
  return { name, kind, status: 'running', elapsedSec: 0, assertions: [], metrics: {}, errors: [] };
}

function finishStage(stage, startNs) {
  stage.elapsedSec = secs(startNs);
  stage.status = stage.errors.length ? 'error' : stage.assertions.every((a) => a.ok) ? 'passed' : 'failed';
  return stage;
}

function runStage(report, name, kind, fn) {
  const stage = makeStage(name, kind);
  report.stages.push(stage);
  const t0 = process.hrtime.bigint();
  try {
    fn(stage);
  } catch (e) {
    stage.errors.push({ message: e?.message || String(e), stack: String(e?.stack || '').split('\n').slice(0, 4) });
  }
  return finishStage(stage, t0);
}

async function runStageAsync(report, name, kind, fn) {
  const stage = makeStage(name, kind);
  report.stages.push(stage);
  const t0 = process.hrtime.bigint();
  try {
    await fn(stage);
  } catch (e) {
    stage.errors.push({ message: e?.message || String(e), stack: String(e?.stack || '').split('\n').slice(0, 4) });
  }
  return finishStage(stage, t0);
}

function assertDiffReport(stage, report, exp, label) {
  const overall = report?.overall || {};
  const gate = report?.structuralGate || {};
  const cfg = report?.mode;
  push(stage, `${label}mode`, cfg === exp.mode, exp.mode, cfg ?? null);
  push(stage, `${label}score`, Number.isFinite(overall.score) && overall.score >= exp.minScore, `>= ${exp.minScore}`, overall.score ?? null);
  push(stage, `${label}gate.passed`, gate.passed === true, true, gate.passed ?? null);
  push(stage, `${label}gate.failedViews`, Array.isArray(gate.failedViews) && gate.failedViews.length === 0, 0,
    Array.isArray(gate.failedViews) ? gate.failedViews.map((f) => f.id) : null);
  if (Number.isFinite(exp.minPhotoScoreMin)) {
    push(stage, `${label}minPhotoScore`, Number.isFinite(overall.minPhotoScore) && overall.minPhotoScore >= exp.minPhotoScoreMin,
      `>= ${exp.minPhotoScoreMin}`, overall.minPhotoScore ?? null);
  }
  const cov = assertPhotoCoverage(overall, report?.photos, exp);
  push(stage, `${label}photoCoverage`, cov.ok,
    `非降级 >= ${exp.minValidPhotos}，degraded <= ${exp.maxDegraded}`,
    { valid: cov.validIds.length, degraded: cov.degradedPhotoIds.length, scored: cov.scoredCount, failures: cov.failures.map((f) => f.msg) });
  for (const id of exp.requiredPhotoIds || []) {
    push(stage, `${label}nonDegraded:${id}`, cov.validIds.includes(id), true, cov.validIds.includes(id));
  }
  const scoredRows = (report?.photos || []).filter((r) => r && r.score != null);
  const withErrors = (report?.photos || []).filter((r) => r && r.error).map((r) => `${r.id}: ${r.error}`);
  push(stage, `${label}noPhotoErrors`, withErrors.length === 0, [], withErrors);
  if (exp.requirePositionSim) {
    // positionSim 缺失时 evaluateStructuralGate 会整段跳过 silhouetteIoU / peripheralIoU / chiralMismatch，
    // 等于让门禁少三道检查 —— 必须显式断言它存在。
    const missingPos = scoredRows.filter((r) => !Number.isFinite(r.positionSim)).map((r) => r.id);
    push(stage, `${label}positionSimActive`, missingPos.length === 0, [], missingPos);
  }
  return {
    score: overall.score ?? null,
    gatePassed: gate.passed ?? null,
    failedViews: (gate.failedViews || []).map((f) => f.id),
    minPhotoScore: overall.minPhotoScore ?? null,
    yawDelta: report?.yawDelta ?? null,
    rollDelta: report?.rollDelta ?? null,
    mode: report?.mode ?? null,
    photos: (report?.photos || []).map((r) => ({
      id: r.id, score: r.score ?? null, degraded: !!r.degraded, maskPath: r.maskPath ?? null,
      poseAz: r.poseAz ?? null, poseEl: r.poseEl ?? null, roll: r.roll ?? null,
      positionSim: r.positionSim ?? null, silhouetteIoU: r.silhouetteIoU ?? null,
      peripheralIoU: r.peripheralIoU ?? null, chiralMismatch: r.chiralMismatch ?? null,
    })),
    skipped: (report?.skipped || []).map((s) => ({ id: s.id, reason: s.reason })),
    coverage: { validIds: cov.validIds, degradedPhotoIds: cov.degradedPhotoIds },
  };
}

function assertValidate(stage, model, cat, expect, { photos = null, doorReport = null, label = '' }) {
  const flags = expect.flags || [];
  const r = validate(model, cat, validateOpts(flags, { photos, doorReport }));
  const e = countsOf(r.errors);
  const w = countsOf(r.warnings);
  const ec = compareCounts(e, expect.errors || {});
  const wc = compareCounts(w, expect.warnings || {});
  push(stage, `${label}errors`, ec.ok, expect.errors || {}, e);
  push(stage, `${label}warnings`, wc.ok, expect.warnings || {}, w);
  push(stage, `${label}ok`, r.ok === (Object.keys(expect.errors || {}).length === 0), Object.keys(expect.errors || {}).length === 0, r.ok);
  if (Number.isFinite(expect.parts)) push(stage, `${label}parts`, r.stats?.parts === expect.parts, expect.parts, r.stats?.parts ?? null);
  return { errors: e, warnings: w, ok: r.ok, parts: r.stats?.parts ?? null, diffs: [...ec.diffs, ...wc.diffs], report: r };
}

function thicknessStats(diag) {
  const presc = Array.isArray(diag?.prescriptions) ? diag.prescriptions : [];
  const profile = Array.isArray(diag?.layerProfile?.profile) ? diag.layerProfile.profile : [];
  const values = presc.map((p) => p?.thicknessMismatch).filter((v) => Number.isFinite(v));
  return {
    prescriptions: presc.length,
    negativeThickness: values.filter((v) => v <= -1e-9).length,
    positiveThickness: values.filter((v) => v >= 1e-9).length,
    minThickness: values.length ? Math.min(...values) : null,
    modelMeanRelWidth: profile.map((b) => (Number.isFinite(b?.modelMeanRelWidth) ? b.modelMeanRelWidth : null)),
    photoMeanRelWidth: profile.map((b) => (Number.isFinite(b?.photoMeanRelWidth) ? b.photoMeanRelWidth : null)),
    poseCalibration: Array.isArray(diag?.poseCalibration) ? diag.poseCalibration.length : null,
    hasHorizontalAsymmetry: diag?.symmetryDiagnosis?.hasHorizontalAsymmetry ?? null,
    isPinwheelOffset: diag?.symmetryDiagnosis?.isPinwheelOffset ?? null,
    hasDetachedCantilevers: diag?.seamDiagnosis?.hasDetachedCantilevers ?? null,
    hasVerticalThroughSeams: diag?.seamDiagnosis?.hasVerticalThroughSeams ?? null,
    orthoHoleCenterPresent: diag?.orthoHole?.center?.present ?? null,
  };
}

// ------------------------------------------------------------------ freeze

/** 显式重冻：只回写 `{path,blob,bytes}` 绑定与 `frozen{at,reason}`。
 *  `root` 默认仓库根（生产路径）；测试传临时目录以验证"不改判定标准"的行为。
 *
 *  审查 F4：旧实现把「`expectationDigest` 缺失」当成通过——删掉 digest 再手改 minScore，
 *  freeze 会直接接受并用新期望重钉 digest，等于用「缺字段」绕过门槛冻结。现在默认拒绝：
 *  缺 digest 必须显式 `--accept-expectation-change`（首次建立 manifest 也走同一条显式入口）。 */
/**
 * 判定标准的**外部锚**文件：与 manifest 同目录的 `<manifest 名>.expectation.sha256`。
 *
 * 为什么需要外部锚（审查 B8-1/B8-2）：`expectationDigest` 只是 manifest 里的一个字段，
 * 攻击者可以把 minScore 从 0.9 改成 0.5 并**同时**把 digest 改成对篡改后内容自算的值——
 * 冻结与 verify 都会「自洽」通过。把 digest 记在 manifest 之外（git 跟踪的独立文件）才构成
 * 「上一次人确认过的判定标准」这一事实。
 *
 * 规则：
 *   · 首次（锚文件不存在）→ freeze 建立锚，并在返回里明确记录 `anchorCreated:true`；
 *   · 锚存在且与 manifest.expectationDigest / 复算值不一致 → verify 与 freeze 都 exit 2；
 *   · `--accept-expectation-change` 是唯一改写锚的入口（须同时带 --reason）。
 */
export function expectationAnchorPath(manifestPath) {
  const abs = path.resolve(manifestPath);
  const dir = path.dirname(abs);
  const base = path.basename(abs).replace(/\.json$/i, '');
  return path.join(dir, `${base}.expectation.sha256`);
}

/** 读外部锚：`{present, digest, file}`；文件内容只接受 40/64 位十六进制。 */
export function readExpectationAnchor(manifestPath) {
  const file = expectationAnchorPath(manifestPath);
  let text = null;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { present: false, digest: null, file: rel(path.relative(ROOT, file) || file) }; }
  const digest = String(text).trim().split(/\s+/)[0] || null;
  const ok = typeof digest === 'string' && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(digest);
  return { present: true, digest: ok ? digest : null, raw: ok ? null : String(text).slice(0, 200), file: rel(path.relative(ROOT, file) || file) };
}

/** 写外部锚（只在 freeze 且判定标准经裁决后调用）。 */
export function writeExpectationAnchor(manifestPath, digest) {
  const file = expectationAnchorPath(manifestPath);
  fs.writeFileSync(file, `${digest}\n`, 'utf8');
  return file;
}

/**
 * 显式重冻：只回写 `{path,blob,bytes}` 绑定与 `frozen{at,reason}`。
 *  `root` 默认仓库根（生产路径）；测试传临时目录以验证"不改判定标准"的行为。
 *
 *  审查 F4：删掉 `expectationDigest` 不能再当「未冻结」放行。
 *  审查 B8-1/B8-2：digest 是 manifest 内字段，可被「改门槛 + 自算 digest」或「删 frozen 一起重置」
 *   绕过。因此判定标准必须由**外部锚文件**（`<manifest>.expectation.sha256`）交叉核验。
 *  审查 B8-3：旧实现先无条件回写全部绑定（含 model / photos）再让上层判「输入类变化」，等于
 *   失败前已经把污染写盘、重跑一次就静默放行。现在**先在内存算完全部 changes、先拒绝、后写盘**，
 *   且输入类绑定（模型/照片/负样本/目录/generator）**永不回写**——它们只能由真实输入变化决定。
 */
export function runFreeze(manifestPath, manifest, args, root = ROOT) {
  if (!args.reason) throw new Error('--freeze 必须带 --reason "<为什么重新冻结>"：绑定漂移要有人负责，不能静默刷新');
  validateManifestShape(manifest);
  const digestBefore = expectationDigest(manifest);
  const hasDigest = typeof manifest.expectationDigest === 'string' && manifest.expectationDigest.length > 0;
  const anchor = readExpectationAnchor(manifestPath);

  // ① 外部锚优先：锚存在时，manifest 里的 digest 必须与锚一致，且必须与复算值一致。
  if (anchor.present) {
    if (!anchor.digest) {
      throw new Error(`判定标准锚文件无法解析（${anchor.file}）：内容必须是 sha1/sha256 十六进制。请人工核对后重写或删除该文件。`);
    }
    if (!hasDigest && !args.acceptExpectationChange) {
      throw new Error(
        `manifest expectationDigest 缺失（外部锚仍为 ${anchor.digest.slice(0, 12)}）：判定标准的基线被删除，`
        + '即使外部锚还在也不能接受新门槛。确认是有意重建基线后加 --accept-expectation-change。',
      );
    }
    if (hasDigest && manifest.expectationDigest !== anchor.digest && !args.acceptExpectationChange) {
      throw new Error(
        `判定标准已被改动（manifest ${String(manifest.expectationDigest).slice(0, 12)} ≠ 外部锚 ${anchor.digest.slice(0, 12)}）：`
        + 'manifest 内 digest 被替换过。确认是有意修改后加 --accept-expectation-change 重新冻结。',
      );
    }
    if (digestBefore !== anchor.digest && !args.acceptExpectationChange) {
      throw new Error(
        `判定标准已被改动（复算 ${digestBefore.slice(0, 12)} ≠ 外部锚 ${anchor.digest.slice(0, 12)}）：`
        + '即使 manifest 内 digest 自洽也不接受——digest 是 manifest 内字段，不能自证。'
        + '确认是有意修改后加 --accept-expectation-change 重新冻结。',
      );
    }
  } else if (!hasDigest) {
    // 无锚且无 digest：只有当 manifest 从未冻结过才算「首次建立基线」。
    const everFrozen = Boolean(manifest.frozen && manifest.frozen.at);
    if (everFrozen && !args.acceptExpectationChange) {
      throw new Error(
        'manifest 曾经冻结过（frozen 记录在）但既缺 expectationDigest 也没有外部锚文件：判定标准的基线被删除，'
        + '无法证明本次冻结没有顺手改门槛。确认是有意重建基线后加 --accept-expectation-change。',
      );
    }
  } else if (manifest.expectationDigest !== digestBefore && !args.acceptExpectationChange) {
    throw new Error(
      `判定标准已被改动（expectationDigest ${manifest.expectationDigest.slice(0, 12)} → ${digestBefore.slice(0, 12)}）。`
      + 'freeze 不会顺手接受门槛变化：确认是有意修改后加 --accept-expectation-change 重新冻结。',
    );
  }
  // ② 绑定槽位必须完整：整条删掉 `code.diff` 之类不能被当成「无漂移」（审查 F5）。
  const slots = checkBindingSlots(manifest);
  if (!slots.ok) {
    throw new Error(
      `绑定槽位不完整（应有 ${slots.expected} 个，实际 ${slots.actual} 个）：`
      + `${slots.problems.map((p) => `${p.trail}(${p.reason}${p.expected !== undefined ? ` expected=${p.expected} actual=${p.actual}` : ''})`).join('、')}。`
      + '缺绑定不能靠 freeze 刷新掉：请先恢复被删除的绑定条目。',
    );
  }
  // ③ 先算 changes（**不写盘**）：输入类漂移直接拒绝，且不允许 freeze 代为接管。
  const changes = [];
  const inputChanges = [];
  const pending = [];
  for (const b of collectBindings(manifest)) {
    const abs = path.resolve(root, b.path);
    if (!fs.existsSync(abs)) throw new Error(`绑定指向的文件不存在：${b.path}（${b.trail}）`);
    const h = hashFile(root, b.path);
    if (b.holder.blob !== h.blob) {
      const change = { trail: b.trail, path: rel(b.path), from: b.holder.blob || null, to: h.blob };
      changes.push(change);
      // 空 blob = 尚未绑定（首次冻结 / 新建 manifest 的引导态），不是「输入漂移」；
      // 只有「已有非空指纹 → 现值不同」才禁止 freeze 代为登记。
      if (b.holder.blob && isInputBinding(b.trail, b.path)) inputChanges.push(change);
    }
    pending.push({ holder: b.holder, blob: h.blob, bytes: h.bytes });
  }
  if (inputChanges.length && !args.acceptInputChange) {
    throw new Error(
      `输入类绑定发生变化（模型/照片/负样本/目录/generator 只能由真实输入变化决定，freeze 不得代为登记）：`
      + `${inputChanges.map((c) => `${c.trail}(${c.path}) ${String(c.from).slice(0, 10)}→${String(c.to).slice(0, 10)}`).join('、')}。`
      + '请确认输入确实有意更新后加 --accept-input-change 重跑 freeze（该确认会连同 reason 记进 frozen.acceptedInputChanges，'
      + '不会静默）；本次未写盘。',
    );
  }
  // ④ 全部校验通过后才写盘：代码/产物绑定 + frozen + digest + 外部锚。
  for (const p of pending) { p.holder.blob = p.blob; p.holder.bytes = p.bytes; }
  manifest.frozen = { at: nowIso(), reason: String(args.reason), hashAlgorithm: HASH_ALGORITHM };
  // 输入漂移被显式接受时留痕：谁、为什么、把哪几条输入从旧指纹换成新指纹。
  // 不记录这一条，事后就无法区分「输入真的变了」与「冻结时顺手换了个输入」。
  if (inputChanges.length) {
    manifest.frozen.acceptedInputChanges = inputChanges.map((c) => ({
      trail: c.trail, path: c.path, from: String(c.from).slice(0, 40), to: String(c.to).slice(0, 40),
    }));
  }
  manifest.expectationDigest = digestBefore;
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const anchorFile = writeExpectationAnchor(manifestPath, digestBefore);
  return {
    ok: true,
    mode: 'freeze',
    manifest: rel(path.relative(root, manifestPath) || manifestPath),
    frozen: manifest.frozen,
    expectationDigest: digestBefore,
    anchor: { file: rel(path.relative(root, anchorFile) || anchorFile), existedBefore: anchor.present, acceptedChange: Boolean(args.acceptExpectationChange) },
    bindings: collectBindings(manifest).length,
    changes,
    note: changes.length ? '已显式刷新绑定；expectation / gateProbes / negatives[].expect 未改动' : '绑定与上次冻结一致（无漂移）',
  };
}

/**
 * 输入类绑定判定：模型/照片/负样本模型/目录/generator 一律不许 freeze 回写（B8-3）。
 *
 * 两个维度：
 *   · trail 命中输入前缀 → 输入；
 *   · path 落在数据/资产目录（examples/ catalog/ work/ assets/ out/）→ 也按输入处理，
 *     防止把数据文件挂在 `code.*` 名字下蒙混登记。
 * 其余（源码/构建产物/文档/测试）算代码绑定，允许 freeze 登记。
 */
const INPUT_TRAIL_RE = /^(model|generator|photos\.|negatives\[\d+\]\.model|catalog\.)/;
const DATA_PATH_RE = /^(examples|catalog|work|assets|out)\//;
export function isInputBinding(trail, filePath = '') {
  if (INPUT_TRAIL_RE.test(String(trail))) return true;
  return DATA_PATH_RE.test(String(filePath));
}

// ------------------------------------------------------------------ main

function printHelp() {
  process.stdout.write(`照片基准 V1（bench/run-photo-benchmark.mjs）

用法：
  node bench/run-photo-benchmark.mjs --manifest <manifest.json> [选项]

模式（互斥，默认 verify）：
  --verify                       只读校验指纹/期望/阈值探针，然后跑选定阶段
  --freeze --reason "<原因>"      显式重算并回写绑定（不改任何判定标准）
  --accept-input-change          配合 --freeze：确认输入类绑定（模型/照片/目录/generator）
                                 确实有意更新。确认内容连同 --reason 记进 frozen.acceptedInputChanges
  --accept-expectation-change   配合 --freeze：确认判定标准确实被有意修改

选项：
  --only <列表>   all | validate | diff | diagnose | diagnose-norender | diagnose-render |
                  negatives | negatives-validate | negative-norender | negative-diff | negative-render
                  （逗号分隔；hash / probes / preflight 三个前置阶段总是先跑）
  --fast         跳过负样本 v9 的 diff 与渲染诊断（其余照跑）
  --record       达标后把实测量写入 <runDir>/recorded.json；失败时拒绝执行；永不改 manifest
  --runs-dir D   运行报告根目录（默认 ${RUNS_DEFAULT}；out/ 已 gitignore）
  --quiet        不打印逐阶段进度
  --help, -h     本帮助

退出码：0 通过 / 1 断言失败 / 2 输入·配置·期望漂移或参数不合规 / 3 缺浏览器（本次不判通过）
`);
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`[bench] ${e.message}\n`);
    return EXIT.DRIFT;
  }
  if (args.help) { printHelp(); return EXIT.OK; }
  if (!args.manifest) { printHelp(); return EXIT.DRIFT; }

  const manifestPath = path.resolve(ROOT, args.manifest);
  if (!fs.existsSync(manifestPath)) {
    process.stderr.write(`[bench] 找不到 manifest：${args.manifest}\n`);
    return EXIT.DRIFT;
  }
  const manifestBytes = fs.readFileSync(manifestPath);
  const manifestBlob = hashBuffer(manifestBytes, 'manifest.json').blob;
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'));
    validateManifestShape(manifest);
  } catch (e) {
    process.stderr.write(`[bench] ${e.message}\n`);
    return EXIT.DRIFT;
  }

  if (args.mode === 'freeze') {
    try {
      const res = runFreeze(manifestPath, manifest, args);
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return EXIT.OK;
    } catch (e) {
      process.stderr.write(`[bench] freeze 拒绝：${e.message}\n`);
      return EXIT.DRIFT;
    }
  }

  let stages;
  try {
    stages = selectStages(args.only, args.fast);
  } catch (e) {
    process.stderr.write(`[bench] ${e.message}\n`);
    return EXIT.DRIFT;
  }

  // runId 精确到秒；同一秒内连跑两次会撞名 → 加 -2 / -3 后缀，绝不覆盖上一轮的报告
  const stamp = nowIso().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const baseId = `${manifest.id}-${stamp}`;
  let runId = baseId;
  let runDir = path.resolve(ROOT, args.runsDir, runId);
  for (let n = 2; fs.existsSync(runDir); n++) {
    runId = `${baseId}-${n}`;
    runDir = path.resolve(ROOT, args.runsDir, runId);
  }
  fs.mkdirSync(runDir, { recursive: true });

  const report = {
    kind: 'brickkit-photo-benchmark-run',
    schemaVersion: '1.0',
    runId,
    manifest: { path: rel(args.manifest), blob: manifestBlob, id: manifest.id, expectationDigest: manifest.expectationDigest ?? null },
    runtime: { node: process.versions.node, platform: `${process.platform} ${process.arch}`, cwd: process.cwd(), startedAt: nowIso() },
    requested: { only: args.only.length ? args.only : ['all'], fast: !!args.fast, record: !!args.record, stages },
    stages: [],
    observed: {},
    verdict: null,
  };

  const log = (msg) => { if (!args.quiet) process.stdout.write(`[bench] ${msg}\n`); };
  const driftFailures = [];
  const noBrowserNeeded = stages.filter(stageNeedsBrowser);
  let chromium = { available: false, source: null, path: null };
  if (noBrowserNeeded.length) chromium = await detectChromium();

  // ---- 前置 1：输入/配置/期望绑定 ----
  const hashStage = runStage(report, 'hash', 'gate', (s) => {
    s.metrics.manifest = { path: rel(args.manifest), blob: manifestBlob };
    s.metrics.hashAlgorithm = HASH_ALGORITHM;
    s.metrics.bindings = collectBindings(manifest).length;
    const rows = verifyBindings(manifest);
    const bad = rows.filter((r) => !r.ok);
    s.metrics.drift = bad.map((r) => ({ trail: r.trail, path: r.path, expected: r.expected, actual: r.actual, reason: r.reason }));
    s.metrics.checked = rows.length;
    push(s, 'hashAlgorithm', manifest.hashAlgorithm === HASH_ALGORITHM, HASH_ALGORITHM, manifest.hashAlgorithm);
    push(s, 'bindings.allMatch', bad.length === 0, `0 drift / ${rows.length}`, bad.length);
    for (const r of bad.slice(0, 20)) push(s, `binding:${r.trail}`, false, r.expected, r.actual, { path: r.path, reason: r.reason });

    // 绑定槽位完整性：整条删掉绑定不能让 drift 变 0（审查 F5）。
    const slots = checkBindingSlots(manifest);
    s.metrics.bindingSlots = slots;
    push(s, 'bindings.slotsComplete', slots.ok, `应有 ${slots.expected} 个槽位`, slots.actual, { problems: slots.problems });

    // 本轮新增评分子模块的独立绑定表（photo-scope / roll-evidence / mask-evidence / pose-record /
    // calibrate / report / diff-ext / mechanism-pose）：声明了就必须 8 条齐全、路径逐条固定。
    // 内容漂移仍由上面 verifyBindings 的 blob 比对逐条点名。
    const scoring = checkScoringBindings(manifest);
    s.metrics.scoringBindings = {
      enforced: scoring.enforced, checked: scoring.checked, problems: scoring.problems,
      official: isOfficialBenchmarkManifest(manifest), officialSignals: officialBenchmarkSignals(manifest),
    };
    if (scoring.enforced) {
      push(s, 'bindings.scoringComplete', scoring.ok,
        `${scoring.checked} 条评分模块绑定（路径逐条固定）`, scoring.checked - scoring.problems.length,
        { problems: scoring.problems });
    }

    // 缺 expectationDigest 必须判漂移：否则删掉 digest + 改门槛可以静默生效（审查 F4）。
    const digestNow = expectationDigest(manifest);
    push(s, 'expectationDigest', typeof manifest.expectationDigest === 'string' && manifest.expectationDigest.length > 0
      && manifest.expectationDigest === digestNow,
    manifest.expectationDigest || '(缺失：判定标准没有基线，需 --freeze --accept-expectation-change 显式建立)', digestNow);

    // 外部锚（审查 B8-1/B8-2）：manifest 内 digest 可以「改门槛 + 自算 digest」或「删 frozen 重置」，
    // 只有独立文件记录的上一次人工确认值能证明判定标准没被改。锚缺失同样算漂移（除非首次建立）。
    const anchor = readExpectationAnchor(manifestPath);
    s.metrics.expectationAnchor = { file: anchor.file, present: anchor.present, digest: anchor.digest };
    const anchorOk = anchor.present && anchor.digest === digestNow && manifest.expectationDigest === anchor.digest;
    push(s, 'expectationAnchor', anchorOk,
      anchor.present ? `锚 ${String(anchor.digest).slice(0, 12)} 与 manifest/复算一致` : `存在 ${anchor.file}（run --freeze 建立基线）`,
      { file: anchor.file, anchor: anchor.digest ? String(anchor.digest).slice(0, 12) : null, manifest: String(manifest.expectationDigest || '').slice(0, 12) || null, computed: digestNow.slice(0, 12) });

    const jw = manifest.config.jointW || {};
    const keys = [...new Set([...Object.keys(JOINT_W), ...Object.keys(jw)])];
    const jwDiffs = keys.filter((k) => JOINT_W[k] !== jw[k]).map((k) => ({ field: k, manifest: jw[k], code: JOINT_W[k] }));
    push(s, 'config.jointW', jwDiffs.length === 0, JOINT_W, jw, { diffs: jwDiffs });

    push(s, 'node', compareVersions(process.versions.node, manifest.config.nodeMin) >= 0, `>= ${manifest.config.nodeMin}`, process.versions.node);
    s.metrics.chromium = chromium;
  });
  if (hashStage.status !== 'passed') {
    driftFailures.push(...hashStage.assertions.filter((a) => !a.ok).map((a) => `${a.name}: ${JSON.stringify(a.actual)}`));
    report.verdict = { ok: false, exitCode: EXIT.DRIFT, code: 'bench-input-drift', failures: driftFailures };
    report.runtime.finishedAt = nowIso();
    writeSummary(runDir, report, log);
    log(`输入/配置/期望漂移：${driftFailures.slice(0, 6).join('；')}${driftFailures.length > 6 ? ` …(+${driftFailures.length - 6})` : ''}`);
    return EXIT.DRIFT;
  }
  log(`hash ok：${hashStage.metrics.checked} 个绑定全部匹配（槽位 ${hashStage.metrics.bindingSlots?.actual ?? '?'}/${hashStage.metrics.bindingSlots?.expected ?? '?'}），jointW/expectationDigest 未漂移`);

  // ---- 前置 2：结构门禁阈值边界探测 ----
  const probeStage = runStage(report, 'probes', 'gate', (s) => {
    const { ok, rows } = evaluateProbes(manifest.config.gateProbes);
    s.metrics.probes = rows.map((r) => ({ probe: r.probe, kind: r.kind, expectPassed: r.expectPassed, passed: r.passed, ok: r.ok }));
    push(s, 'gateProbes', ok, `全部 below→false / above→true（${rows.length} 条）`, ok ? 'all matched' : 'drift');
    for (const r of rows.filter((x) => !x.ok)) push(s, `probe:${r.probe}:${r.kind}`, false, r.expectPassed, r.passed);
  });
  if (probeStage.status !== 'passed') {
    driftFailures.push(...probeStage.assertions.filter((a) => !a.ok).map((a) => `${a.name}: ${JSON.stringify(a.actual)}`));
    report.verdict = { ok: false, exitCode: EXIT.DRIFT, code: 'bench-gate-drift', failures: driftFailures };
    report.runtime.finishedAt = nowIso();
    writeSummary(runDir, report, log);
    log(`结构门禁阈值漂移：${driftFailures.join('；')}`);
    return EXIT.DRIFT;
  }
  log(`probes ok：${probeStage.metrics.probes.length} 条阈值边界与 diff.js 一致`);

  // ---- 前置 3：目录合并 + LDraw roots + 几何烘焙 ----
  const env = { cat: null, doorReport: loadDoorReport(), photos: null, photosDir: null, model: null, baked: null, modelDigest: null };
  const preflightStage = runStage(report, 'preflight', 'gate', (s) => {
    env.cat = loadCatalog(manifest);
    const cexp = manifest.expectation.catalog || {};
    s.metrics.mergedParts = Object.keys(env.cat.parts).length;
    push(s, 'catalog.mergedPartCount', !Number.isFinite(cexp.mergedPartCountMin) || s.metrics.mergedParts >= cexp.mergedPartCountMin,
      `>= ${cexp.mergedPartCountMin}`, s.metrics.mergedParts);
    if (cexp.curatedProbePart) {
      // 合并顺序反了（只传 parts-ldraw 或先后颠倒）会让精选目录的规范名丢失，
      // 而 photo-revise 的严格同足印表正是按名字匹配的 —— 这条断言是那个静默陷阱的前哨。
      const actualName = env.cat.parts?.[cexp.curatedProbePart]?.name ?? null;
      push(s, `catalog.curatedName:${cexp.curatedProbePart}`, actualName === cexp.curatedProbeName, cexp.curatedProbeName, actualName);
    }

    const declRoots = manifest.catalog.ldrawRoots;
    const roots = declRoots.map((r) => path.resolve(ROOT, r));
    s.metrics.ldrawRoots = roots.map((r) => rel(path.relative(ROOT, r) || r));
    push(s, 'ldrawRoots.exist', roots.every((r) => fs.existsSync(r) && fs.statSync(r).isDirectory()), true, roots.map((r) => fs.existsSync(r)));
    push(s, 'ldrawRoots.noFullMirror', manifest.catalog.allowLdrawFull === false && !roots.some((r) => /(^|[\\/])ldraw-full([\\/]|$)/.test(r)),
      '不引用 catalog/ldraw-full', roots.map((r) => rel(path.relative(ROOT, r) || r)));

    env.model = readJson(path.resolve(ROOT, manifest.model.path));
    env.modelDigest = hashBuffer(Buffer.from(JSON.stringify(env.model)), 'model.json').blob;
    env.photos = readJson(path.resolve(ROOT, manifest.photos.manifest.path));
    env.photosDir = path.resolve(ROOT, manifest.photos.dir);
    push(s, 'photos.dir', fs.existsSync(env.photosDir), true, fs.existsSync(env.photosDir));
    s.metrics.photos = (env.photos.photos || []).length;
  });
  if (preflightStage.status !== 'passed') {
    report.verdict = { ok: false, exitCode: EXIT.ASSERT, code: 'bench-preflight-failed', failures: preflightStage.assertions.filter((a) => !a.ok).map((a) => a.name) };
    report.runtime.finishedAt = nowIso();
    writeSummary(runDir, report, log);
    log('preflight 失败：见 summary.json');
    return EXIT.ASSERT;
  }

  // 几何烘焙必须放在 preflight 之后（模型读到了）且单独计时：83ms 量级，但与断言放一起会掩盖失败来源
  const bakeStage = await runStageAsync(report, 'preflight.bake', 'gate', async (s) => {
    const roots = manifest.catalog.ldrawRoots.map((r) => path.resolve(ROOT, r));
    const t0 = process.hrtime.bigint();
    env.baked = await bakeWithRoots(env.model, env.cat, manifest.catalog.ldrawRoots);
    s.metrics.bakeMs = +(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(1);
    const bexp = manifest.expectation.baked || {};
    push(s, 'baked.parts', !Number.isFinite(bexp.parts) || env.baked.parts === bexp.parts, bexp.parts ?? '(未约束)', env.baked.parts);
    push(s, 'baked.noDat', env.baked.noDat.length <= (Number.isFinite(bexp.noDatMax) ? bexp.noDatMax : 0), `<= ${bexp.noDatMax ?? 0}`, env.baked.noDat);
    push(s, 'baked.triangles', !Number.isFinite(bexp.triangles) || env.baked.triangles === bexp.triangles, bexp.triangles ?? '(未约束)', env.baked.triangles);

    // 独立再烘焙一次（绕过记忆化缓存），证明传入 runDiff 的 baked 确实来自 manifest 指定的 roots，
    // 而不是缓存里别的口径（例如默认全量镜像）留下的条目。
    const { buildModelGeometries } = await import('../src/ldraw/loader.mjs');
    const direct = buildModelGeometries(env.model, env.cat, { roots });
    const digest = (b) => crypto.createHash('sha1').update(JSON.stringify(b.data)).digest('hex');
    const dCache = digest(env.baked);
    const dDirect = digest(direct);
    s.metrics.geometryDigest = dDirect;
    push(s, 'baked.fromDeclaredRoots', dCache === dDirect && JSON.stringify(env.baked.noDat) === JSON.stringify(direct.noDat),
      dDirect, dCache, { parts: direct.parts, triangles: direct.triangles });
  });
  if (bakeStage.status !== 'passed') {
    report.verdict = { ok: false, exitCode: EXIT.ASSERT, code: 'bench-bake-failed', failures: bakeStage.assertions.filter((a) => !a.ok).map((a) => a.name) };
    report.runtime.finishedAt = nowIso();
    writeSummary(runDir, report, log);
    log('几何烘焙断言失败：见 summary.json');
    return EXIT.ASSERT;
  }
  log(`preflight ok：catalog ${preflightStage.metrics.mergedParts} 件，baked ${env.baked.parts} 件 / ${env.baked.triangles} 三角形（noDat ${env.baked.noDat.length}）`);

  // ---- 浏览器缺失：需要的阶段直接跳过并 exit 3 ----
  let exitCode = EXIT.OK;
  let exitLabel = 'bench-passed';
  const browserCheck = shouldSkipForBrowser(stages, chromium);
  if (browserCheck.skip) {
    const s = makeStage('browser', 'precondition');
    report.stages.push(s);
    push(s, 'chromium.available', false, true, null, { neededBy: browserCheck.needs });
    finishStage(s, process.hrtime.bigint());
    report.verdict = { ok: false, exitCode: EXIT.NO_BROWSER, code: 'bench-no-chromium', failures: [`缺少 Chrome/Edge/playwright chromium，无法运行：${browserCheck.needs.join(', ')}`] };
    report.runtime.finishedAt = nowIso();
    writeSummary(runDir, report, log);
    log('缺浏览器：本次不判通过（exit 3）');
    return EXIT.NO_BROWSER;
  }

  // ---- 正样本 validate ----
  if (stages.includes('validate.positive')) {
    const stage = runStage(report, 'validate.positive', 'measure', (s) => {
      const exp = manifest.expectation.validate;
      const res = assertValidate(s, env.model, env.cat, exp, { photos: env.photos, doorReport: env.doorReport, label: 'v10.' });
      s.metrics = { errors: res.errors, warnings: res.warnings, parts: res.parts, flags: exp.flags };
      fs.writeFileSync(path.join(runDir, 'validate.v10.json'), `${JSON.stringify({ ok: res.ok, errors: res.report.errors, warnings: res.report.warnings, stats: res.report.stats }, null, 2)}\n`);

      // ---- 绝对尺度验收（scale gate）----
      // `bench-passed` 不等于 `scale-passed`：diff 会按掩膜面积比归一，均匀偏小的模型照样能拿高分。
      // 这里用**模型几何 bbox**（computeModelSpan）对 manifest 登记的真值尺寸独立核一次，
      // 不经过任何面积归一，也不复用 diff 的任何中间量。
      const scaleExp = manifest.expectation.scale;
      if (scaleExp?.expected) {
        const span = computeModelSpan(env.model, env.cat);
        const scale = evaluateScaleGate({
          label: 'bench-model-scale',
          reconstructed: { xStuds: span.xStuds, zStuds: span.zStuds, yPlates: span.yPlates },
          expected: scaleExp.expected,
          ...(Number.isFinite(scaleExp.tolerance) ? { tolerance: scaleExp.tolerance } : {}),
          ...(Number.isFinite(scaleExp.minVolumeRatio) ? { minVolumeRatio: scaleExp.minVolumeRatio } : {}),
        });
        s.metrics.scale = {
          built: { xStuds: span.xStuds, zStuds: span.zStuds, yPlates: span.yPlates },
          expected: scaleExp.expected,
          ok: scale.ok, volumeRatio: scale.volumeRatio, reasons: scale.reasons,
        };
        push(s, 'scale.ok', scale.ok === true, true, scale);
        fs.writeFileSync(path.join(runDir, 'scale.v10.json'), `${JSON.stringify(scale, null, 2)}\n`);
      }
    });
    log(`validate.positive ${stage.status}（${stage.elapsedSec}s）`);
    if (stage.status !== 'passed') { exitCode = EXIT.ASSERT; exitLabel = 'bench-assert-failed'; }
  }

  // ---- 正样本 no-render 诊断 ----
  if (stages.includes('diagnose.norender')) {
    const stage = await runStageAsync(report, 'diagnose.norender', 'measure', async (s) => {
      const exp = manifest.expectation.diagnose?.noRender || {};
      const t0 = process.hrtime.bigint();
      const diag = await diagnoseConversion(env.model, env.cat, env.photos, env.photosDir, { bands: 5, noRender: true, baked: env.baked });
      s.metrics = { ...thicknessStats(diag), diagMs: +(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(0) };
      fs.writeFileSync(path.join(runDir, 'diagnose.v10.norender.json'), `${JSON.stringify(diag, null, 2)}\n`);
      push(s, 'diagnose.ok', diag.ok === true, true, diag.ok);
      if (Number.isFinite(exp.prescriptionsMin)) push(s, 'prescriptions', s.metrics.prescriptions >= exp.prescriptionsMin, `>= ${exp.prescriptionsMin}`, s.metrics.prescriptions);
      if (Number.isFinite(exp.poseCalibrationCount)) push(s, 'poseCalibration', s.metrics.poseCalibration === exp.poseCalibrationCount, exp.poseCalibrationCount, s.metrics.poseCalibration);
      if (exp.modelMeanRelWidthAllZero) {
        const nonzero = s.metrics.modelMeanRelWidth.filter((v) => v === null || v !== 0);
        push(s, 'modelMeanRelWidth.allZero', nonzero.length === 0, '0', s.metrics.modelMeanRelWidth);
      }
    });
    log(`diagnose.norender ${stage.status}（${stage.elapsedSec}s）`);
    if (stage.status !== 'passed') { exitCode = EXIT.ASSERT; exitLabel = 'bench-assert-failed'; }
  }

  // ---- 正样本渲染口径诊断 ----
  if (stages.includes('diagnose.render')) {
    const stage = await runStageAsync(report, 'diagnose.render', 'measure', async (s) => {
      const exp = manifest.expectation.diagnose?.rendered || {};
      const t0 = process.hrtime.bigint();
      const diag = await diagnoseConversion(env.model, env.cat, env.photos, env.photosDir, { bands: 5, baked: env.baked });
      s.metrics = { ...thicknessStats(diag), diagMs: +(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(0) };
      fs.writeFileSync(path.join(runDir, 'diagnose.v10.json'), `${JSON.stringify(diag, null, 2)}\n`);
      push(s, 'diagnose.ok', diag.ok === true, true, diag.ok);
      if (Number.isFinite(exp.prescriptionsMin)) push(s, 'prescriptions', s.metrics.prescriptions >= exp.prescriptionsMin, `>= ${exp.prescriptionsMin}`, s.metrics.prescriptions);
      if (Number.isFinite(exp.poseCalibrationMin)) push(s, 'poseCalibration', (s.metrics.poseCalibration ?? 0) >= exp.poseCalibrationMin, `>= ${exp.poseCalibrationMin}`, s.metrics.poseCalibration);
      if (exp.modelMeanRelWidthAnyPositive) {
        const anyPos = s.metrics.modelMeanRelWidth.some((v) => Number.isFinite(v) && v > 0);
        push(s, 'modelMeanRelWidth.anyPositive', anyPos, true, s.metrics.modelMeanRelWidth);
      }
      for (const key of ['hasHorizontalAsymmetry', 'isPinwheelOffset', 'hasDetachedCantilevers', 'hasVerticalThroughSeams', 'orthoHoleCenterPresent']) {
        if (Object.prototype.hasOwnProperty.call(exp, key)) push(s, key, s.metrics[key] === exp[key], exp[key], s.metrics[key]);
      }
    });
    log(`diagnose.render ${stage.status}（${stage.elapsedSec}s）`);
    if (stage.status !== 'passed') { exitCode = EXIT.ASSERT; exitLabel = 'bench-assert-failed'; }
  }

  // ---- 正样本 diff ----
  if (stages.includes('diff.positive')) {
    const stage = await runStageAsync(report, 'diff.positive', 'measure', async (s) => {
      const exp = { ...manifest.expectation.diff, mode: manifest.config.diffMode };
      const outDir = path.join(runDir, 'diff');
      const t0 = process.hrtime.bigint();
      const diffReport = await runDiff(env.model, env.cat, env.photos, env.photosDir, {
        outDir, width: manifest.config.width, height: manifest.config.height ?? manifest.config.width,
        mode: manifest.config.diffMode, baked: env.baked, ldrawRoots: manifest.catalog.ldrawRoots,
      });
      const elapsed = secs(t0);
      const observed = assertDiffReport(s, diffReport, exp, 'v10.');
      s.metrics = { ...observed, elapsedSec: elapsed, outDir: rel(path.relative(ROOT, outDir) || outDir) };
      if (Number.isFinite(manifest.expectation.diff.maxMinutes) && elapsed > manifest.expectation.diff.maxMinutes * 60) {
        s.metrics.timedOutOutlier = true;   // 机器慢不是基准回退：只记录，不判失败
      }
      report.observed.diff = { score: observed.score, gatePassed: observed.gatePassed, minPhotoScore: observed.minPhotoScore, yawDelta: observed.yawDelta, rollDelta: observed.rollDelta };
    });
    log(`diff.positive ${stage.status}（${stage.elapsedSec}s）${stage.metrics.score != null ? ` score=${stage.metrics.score}` : ''}`);
    if (stage.status !== 'passed') { exitCode = EXIT.ASSERT; exitLabel = 'bench-assert-failed'; }
    if (stage.metrics.timedOutOutlier) log(`diff 耗时 ${stage.metrics.elapsedSec}s 超过 maxMinutes（仅记录）`);
  }

  // ---- 负样本 ----
  const negativeModels = new Map();
  const negativeBaked = new Map();
  const loadNegative = async (neg) => {
    if (!negativeModels.has(neg.id)) {
      const m = readJson(path.resolve(ROOT, neg.model.path));
      negativeModels.set(neg.id, m);
      negativeBaked.set(neg.id, await bakeWithRoots(m, env.cat, manifest.catalog.ldrawRoots));
    }
    return { model: negativeModels.get(neg.id), baked: negativeBaked.get(neg.id) };
  };

  if (stages.includes('negatives.validate') || stages.includes('negatives.flagisolation')) {
    for (const neg of manifest.negatives) {
      if (stages.includes('negatives.validate')) {
        const stage = await runStageAsync(report, `negative.validate.${neg.id}`, 'measure', async (s) => {
          const { model } = await loadNegative(neg);
          const res = assertValidate(s, model, env.cat, { ...neg.expect.validate, flags: neg.flags }, { doorReport: env.doorReport, label: `${neg.id}.` });
          s.metrics = { errors: res.errors, warnings: res.warnings, parts: res.parts, flags: neg.flags, diffs: res.diffs };
          fs.writeFileSync(path.join(runDir, `validate.${neg.id}.json`), `${JSON.stringify({ ok: res.ok, errors: res.report.errors, warnings: res.report.warnings, stats: res.report.stats }, null, 2)}\n`);
        });
        log(`negative.validate.${neg.id} ${stage.status}（${stage.elapsedSec}s）`);
        if (stage.status !== 'passed') { exitCode = EXIT.ASSERT; exitLabel = 'bench-assert-failed'; }
      }
      if (stages.includes('negatives.flagisolation') && neg.expect.flagIsolation) {
        const iso = neg.expect.flagIsolation;
        const stage = await runStageAsync(report, `negative.flagisolation.${neg.id}`, 'measure', async (s) => {
          const { model } = await loadNegative(neg);
          // 旗标隔离：只开部分审计开关时，由另一个开关负责的诊断码必须消失。
          // 这条正是「不登记 flags 就产生假失败」的反向证明——把整份期望搬过来逐码比对，
          // 而不是只看“有 warning 就算过”。
          const res = assertValidate(s, model, env.cat, { ...iso, flags: iso.flags || [] }, { doorReport: env.doorReport, label: `${neg.id}.reduced.` });
          s.metrics = { errors: res.errors, warnings: res.warnings, flags: iso.flags || [], diffs: res.diffs };
          for (const code of iso.mustBeAbsent || []) {
            push(s, `${neg.id}.absent:${code}`, !res.errors[code] && !res.warnings[code], 0, { errors: res.errors[code] || 0, warnings: res.warnings[code] || 0 });
          }
        });
        log(`negative.flagisolation.${neg.id} ${stage.status}（${stage.elapsedSec}s）`);
        if (stage.status !== 'passed') { exitCode = EXIT.ASSERT; exitLabel = 'bench-assert-failed'; }
      }
    }
  }

  if (stages.includes('negatives.norender') || stages.includes('negatives.diff') || stages.includes('negatives.render')) {
    for (const neg of manifest.negatives) {
      const diagExp = neg.expect.diagnose || {};
      if (stages.includes('negatives.norender') && diagExp.noRender) {
        const stage = await runStageAsync(report, `negative.norender.${neg.id}`, 'measure', async (s) => {
          const { model, baked } = await loadNegative(neg);
          const t0 = process.hrtime.bigint();
          const diag = await diagnoseConversion(model, env.cat, env.photos, env.photosDir, { bands: 5, noRender: true, baked });
          const stats = thicknessStats(diag);
          s.metrics = { ...stats, diagMs: +(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(0) };
          fs.writeFileSync(path.join(runDir, `diagnose.${neg.id}.norender.json`), `${JSON.stringify(diag, null, 2)}\n`);
          const exp = diagExp.noRender;
          push(s, 'diagnose.ok', diag.ok === true, true, diag.ok);
          if (exp.modelMeanRelWidthAllZero) {
            push(s, 'modelMeanRelWidth.allZero', stats.modelMeanRelWidth.every((v) => v === 0), '0', stats.modelMeanRelWidth);
          }
          if (exp.positiveThicknessOnly) {
            push(s, 'thickness.positiveOnly', stats.negativeThickness === 0, 0, stats.negativeThickness);
          }
          if (Number.isFinite(exp.prescriptionsMin)) push(s, 'prescriptions', stats.prescriptions >= exp.prescriptionsMin, `>= ${exp.prescriptionsMin}`, stats.prescriptions);
        });
        log(`negative.norender.${neg.id} ${stage.status}（${stage.elapsedSec}s）`);
        if (stage.status !== 'passed') { exitCode = EXIT.ASSERT; exitLabel = 'bench-assert-failed'; }
      }

      if (stages.includes('negatives.diff') && neg.expect.diff) {
        const stage = await runStageAsync(report, `negative.diff.${neg.id}`, 'measure', async (s) => {
          const { model, baked } = await loadNegative(neg);
          const outDir = path.join(runDir, `${neg.id}.diff`);
          const t0 = process.hrtime.bigint();
          const diffReport = await runDiff(model, env.cat, env.photos, env.photosDir, {
            outDir, width: manifest.config.width, height: manifest.config.height ?? manifest.config.width,
            mode: manifest.config.diffMode, baked, ldrawRoots: manifest.catalog.ldrawRoots,
          });
          const exp = { ...neg.expect.diff, mode: manifest.config.diffMode, requiredPhotoIds: [], minValidPhotos: neg.expect.diff.minValidPhotos ?? manifest.expectation.diff.minValidPhotos, maxDegraded: neg.expect.diff.maxDegraded ?? 0 };
          const observed = assertDiffReport(s, diffReport, exp, `${neg.id}.`);
          s.metrics = { ...observed, elapsedSec: secs(t0), outDir: rel(path.relative(ROOT, outDir) || outDir) };
          if (Number.isFinite(exp.maxScore)) {
            push(s, `${neg.id}.score<=maxScore`, Number.isFinite(observed.score) && observed.score <= exp.maxScore, `<= ${exp.maxScore}`, observed.score);
          }
          if (Number.isFinite(exp.yawDelta)) {
            const tol = Number.isFinite(exp.yawTolerance) ? exp.yawTolerance : 0.01;
            push(s, `${neg.id}.yawDelta`, observed.yawDelta != null && Math.abs(observed.yawDelta - exp.yawDelta) <= tol, `${exp.yawDelta}±${tol}`, observed.yawDelta);
          }
          report.observed[`diff.${neg.id}`] = { score: observed.score, gatePassed: observed.gatePassed, yawDelta: observed.yawDelta, minPhotoScore: observed.minPhotoScore };
        });
        log(`negative.diff.${neg.id} ${stage.status}（${stage.elapsedSec}s）`);
        if (stage.status !== 'passed') { exitCode = EXIT.ASSERT; exitLabel = 'bench-assert-failed'; }
      }

      if (stages.includes('negatives.render') && diagExp.rendered) {
        const stage = await runStageAsync(report, `negative.render.${neg.id}`, 'measure', async (s) => {
          const { model, baked } = await loadNegative(neg);
          const t0 = process.hrtime.bigint();
          const diag = await diagnoseConversion(model, env.cat, env.photos, env.photosDir, { bands: 5, baked });
          const stats = thicknessStats(diag);
          s.metrics = { ...stats, diagMs: +(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(0) };
          fs.writeFileSync(path.join(runDir, `diagnose.${neg.id}.json`), `${JSON.stringify(diag, null, 2)}\n`);
          const exp = diagExp.rendered;
          const threshold = Number.isFinite(manifest.config.thicknessThreshold) ? manifest.config.thicknessThreshold : 0.18;
          push(s, 'diagnose.ok', diag.ok === true, true, diag.ok);
          if (Number.isFinite(exp.minNegativeThickness)) {
            // 层厚污染只有渲染口径抓得到：要求至少 N 条厚度失配 ≤ -threshold
            const strongNegative = (diag.prescriptions || []).filter((p) => Number.isFinite(p?.thicknessMismatch) && p.thicknessMismatch <= -threshold).length;
            push(s, 'thickness.strongNegative', strongNegative >= exp.minNegativeThickness, `>= ${exp.minNegativeThickness} 条 <= -${threshold}`, strongNegative);
          }
          if (exp.modelMeanRelWidthAnyPositive) {
            push(s, 'modelMeanRelWidth.anyPositive', stats.modelMeanRelWidth.some((v) => Number.isFinite(v) && v > 0), true, stats.modelMeanRelWidth);
          }
        });
        log(`negative.render.${neg.id} ${stage.status}（${stage.elapsedSec}s）`);
        if (stage.status !== 'passed') { exitCode = EXIT.ASSERT; exitLabel = 'bench-assert-failed'; }
      }
    }
  }

  // ---- 模型不可变（几何缓存按对象身份，原地改模型会拿到旧几何）----
  const modelDigestAfter = hashBuffer(Buffer.from(JSON.stringify(env.model)), 'model.json').blob;
  const immutableStage = runStage(report, 'model.immutable', 'gate', (s) => {
    push(s, 'model.unchangedDuringRun', modelDigestAfter === env.modelDigest, env.modelDigest, modelDigestAfter);
  });
  if (immutableStage.status !== 'passed') { exitCode = EXIT.ASSERT; exitLabel = 'bench-model-mutated'; }

  // ---- record：只写实测，不改 manifest，失败时拒绝 ----
  if (args.record) {
    const manifestAfter = hashBuffer(fs.readFileSync(manifestPath), 'manifest.json').blob;
    const stage = runStage(report, 'record', 'record', (s) => {
      push(s, 'manifest.unchanged', manifestAfter === manifestBlob, manifestBlob, manifestAfter);
      push(s, 'noFailedAssertions', exitCode === EXIT.OK, 0, report.stages.flatMap((x) => x.assertions.filter((a) => !a.ok)).length);
      if (exitCode !== EXIT.OK || manifestAfter !== manifestBlob) return;
      const recorded = {
        kind: 'brickkit-photo-benchmark-record',
        manifest: { id: manifest.id, blob: manifestBlob, expectationDigest: manifest.expectationDigest },
        recordedAt: nowIso(), runId,
        node: process.versions.node,
        diff: report.observed.diff ?? null,
        negatives: Object.fromEntries(Object.entries(report.observed).filter(([k]) => k.startsWith('diff.'))),
        // 排除 record 阶段自身：它此刻仍是 running，写进产物会误导读者
        stages: report.stages.filter((x) => x.name !== 'record').map((x) => ({ name: x.name, status: x.status, elapsedSec: x.elapsedSec })),
        note: '本文件只是实测量留存；判定标准在 manifest 中，record 不会修改它',
      };
      fs.writeFileSync(path.join(runDir, 'recorded.json'), `${JSON.stringify(recorded, null, 2)}\n`);
      s.metrics.recordedFile = rel(path.join(path.relative(ROOT, runDir), 'recorded.json'));
    });
    if (stage.status !== 'passed') {
      if (exitCode === EXIT.OK) { exitCode = EXIT.ASSERT; exitLabel = 'bench-record-refused'; }
      log('record 被拒绝（存有失败断言或 manifest 被改动）');
    }
  }

  report.verdict = {
    ok: exitCode === EXIT.OK,
    exitCode,
    code: exitLabel,
    failures: report.stages.flatMap((s) => s.assertions.filter((a) => !a.ok).map((a) => `${s.name}: ${a.name}（expected=${JSON.stringify(a.expected)} actual=${JSON.stringify(a.actual)}）`))
      .concat(report.stages.flatMap((s) => s.errors.map((e) => `${s.name}: 异常 ${e.message}`))),
  };
  report.runtime.finishedAt = nowIso();
  writeSummary(runDir, report, log);
  log(`${report.verdict.ok ? 'PASS' : 'FAIL'} exit=${exitCode} code=${exitLabel} 用时 ${report.stages.reduce((a, s) => a + (s.elapsedSec || 0), 0).toFixed(1)}s`);
  process.stdout.write(`${JSON.stringify({ ok: report.verdict.ok, exitCode, code: exitLabel, runId, runDir: rel(path.relative(ROOT, runDir)), summary: rel(path.join(path.relative(ROOT, runDir), 'summary.json')), failures: report.verdict.failures }, null, 2)}\n`);
  return exitCode;
}

function writeSummary(runDir, report, log) {
  const file = path.join(runDir, 'summary.json');
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  log(`报告：${rel(path.relative(ROOT, file))}`);
}

// 只有直接执行时才跑 main（被 test/photo-benchmark.test.mjs import 时不执行）
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((e) => {
    process.stderr.write(`[bench] 未捕获异常：${e?.stack || e}\n`);
    process.exitCode = EXIT.ASSERT;
  });
}
