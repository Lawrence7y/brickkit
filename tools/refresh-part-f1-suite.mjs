#!/usr/bin/env node
/**
 * 一键全模型 Part-F1 基线复测与报表（Phase 14 包 B）。
 *
 * ## 为什么需要它
 *
 * `tools/bench-model-tiers.mjs --suite --pred-dir <dir>` 能把一个目录里的**独立重建产物**逐条
 * 评成统一报表，但它**不生产产物**：`<dir>/<id>.pa.brick.json` 得先有人手工跑出来。
 * 于是「Part-only / Part+Color / Connection / PosAcc 现在到底是多少」这件事，
 * 每次都要手工重跑四模型 × 五条命令（`scaffold --part-accurate` → 生成脚本 →
 * `validate --seam-audit --motion-audit` → `eval-gt --ceilings` → `bench-model-tiers --suite --pred-dir`），
 * 而且各步的口径（`dims`、BOM、`--part-accurate`）只要一处不一致，报表就不可比。
 * 历史教训就写在 `TEST_READY.md` 里：四模型对比表曾经停在旧 Phase 的数值上，
 * 没人能一条命令复出最新口径。
 *
 * 本工具把那条流水线固化成**一条命令**：
 *
 * ```bash
 * node tools/refresh-part-f1-suite.mjs \
 *   --out-dir out/part-f1-suite --md out/part-f1-suite/summary.md --json out/part-f1-suite/summary.json
 * ```
 *
 * ## 它做什么（全部是**真实**运行，绝不复制真值）
 *
 * 对每个模型 × {无 BOM, 有 BOM}：
 *   1. `diagnosePhotoOnly({ dims, partAccurate: true, bom? })` —— 真实照片诊断 + Visual Hull 雕刻；
 *   2. `fitHullToParts(grid, { partAccurate: true, bom? })` —— 真实的零件级拟合（不是复制真值）；
 *   3. 产物落盘 `<id>.pa.brick.json` / `<id>.pa.bom.brick.json`；
 *   4. `validate({seamAudit, motionAudit})` —— 0 errors / 6 结构审计码全 0 / 单连通；
 *   5. `evaluateAgainstGroundTruth` + `evaluatePartF1Gate`（吃 `bench/fixtures/part-f1-ceilings.v1.json`
 *      的可达上界）；
 *   6. 最后把所有产物目录喂给 `runPlaybookSuiteBenchmark({ predDir })`，拿到它与
 *      `bench-model-tiers` CLI 完全同源的汇总结论。
 *
 * ## 两条诚实性铁律（写进实现里，不是写在注释里）
 *
 * · **绝不复制真值**：产物只能来自照片诊断与拟合。BOM 变体喂进去的库存清单来自真值件数统计
 *   （那是「这次装配手里有这些件」的输入，与 `part-fit-accurate.test.mjs` 同一口径），但**位置/朝向
 *   仍然全部由拟合器解**。工具会把产物的 `parts` 签名与真值比对，命中「与真值逐件相同」时
 *   **显式标 `selfCompare: true` 并拒绝把它当分数报**——自比 1.0 是假绿，比没有数危险得多。
 * · **缺上界不得声称达标**：`partF1Gate` 走 `evaluatePartF1Gate` 的 `ceiling-missing` fail-closed
 *   路径。条目不匹配时 `ok: false` 而不是静默跳过。
 *
 * ## 纯函数核心（供单元测试直接调用，零 I/O）
 *
 *   · `runPartF1Suite(opts)` —— 跑整套，返回结构化报告对象；
 *   · `formatSuiteMarkdown(report)` —— 把报告渲染成可直接粘贴的 Markdown 对比表；
 *   · `SUITE_MODELS` / `parseSuiteArgs` / `SUITE_STRUCTURAL_CODES`。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, validate } from '../src/core/core.js';
import { fitHullToParts } from '../src/core/visual-hull.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { applyMinifigCavityCalibration } from '../src/core/minifig-native-interfaces.js';
import { evaluateAgainstGroundTruth } from './eval-gt.mjs';
import { evaluatePartF1Gate, pickCeilingEntry } from './part-f1-gate.mjs';
import { runPlaybookSuiteBenchmark } from './bench-model-tiers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CEILINGS_FIXTURE = path.join(ROOT, 'bench/fixtures/part-f1-ceilings.v1.json');

/**
 * 套件定义。**套件名只出现在本工具里**（与 `tools/bench-model-tiers.mjs` 的
 * `PLAYBOOK_SUITE_SAMPLES` 同一约定），`src/` 下不得有任何针对具体套装的判断
 * （`test/phase7-hygiene-and-ceilings.test.mjs` 会扫描）。
 *
 * 每个条目的四项口径必须与历史实测**逐项一致**，否则报表与既有防线下限不可比：
 * `dims` 是 `--part-accurate` 端到端使用的绝对尺寸声明（`part-fit-accurate.test.mjs`
 * 与 `test/phase11-chroma-and-color-channel.test.mjs` 用的是同一组）。
 */
export const SUITE_MODELS = Object.freeze([
  {
    id: 'lantern',
    photos: 'examples/lantern.photos.gt.json',
    dir: 'examples/lantern-photos-gt',
    dims: { xStuds: 10, zStuds: 10, yPlates: 36 },
    truth: 'examples/lantern.reconstructed.v10.brick.json',
  },
  {
    id: 'cottage',
    photos: 'bench/fixtures/cottage.bench.photos.json',
    dir: 'bench/fixtures/cottage-photos',
    dims: { xStuds: 8, zStuds: 8, yPlates: 29 },
    truth: 'examples/cottage.brick.json',
  },
  {
    id: 'mecha',
    photos: 'bench/fixtures/mecha.bench.photos.json',
    dir: 'bench/fixtures/mecha-photos',
    dims: { xStuds: 12, zStuds: 6, yPlates: 29 },
    truth: 'examples/mecha.brick.json',
  },
  {
    id: '60239',
    photos: 'bench/fixtures/60239.synthetic.photos.json',
    dir: 'bench/fixtures/60239-synthetic-photos',
    dims: { xStuds: 16, zStuds: 11, yPlates: 14 },
    truth: 'examples/60239.brick.json',
  },
]);

/** 六个结构审计码（与 `AGENTS.md` 四大红线同一集合）。 */
export const SUITE_STRUCTURAL_CODES = Object.freeze([
  'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
  'stud-intrusion', 'hinge-overconstrained', 'mech-collision',
]);

/** 变体定义：无 BOM（照片 + 目录）与有 BOM（照片 + 真值件数清单）。 */
export const SUITE_VARIANTS = Object.freeze(['plain', 'bom']);

/**
 * 真值模型的件数清单（`{ parts: [{ part, qty }] }`，`.photos.json` / CLI `--bom` 同口径）。
 *
 * 这是**装配输入**而不是真值泄漏：BOM 的语义是「手里有这些件」，拟合器仍然要从照片雕刻的体素里
 * 自己解出位置、朝向与件号选择。`part-fit-accurate.test.mjs` 的 BOM 用例用的是同一份构造。
 */
export function bomOfTruth(truthModel) {
  const counts = {};
  for (const p of truthModel?.parts || []) counts[p.part] = (counts[p.part] || 0) + 1;
  return { parts: Object.entries(counts).map(([part, qty]) => ({ part, qty })) };
}

/** 把模型折成「件号 + 颜色 + 坐标 + 朝向 + snot」签名，用来判自比（与 bench 同口径）。 */
function partSignature(model) {
  return JSON.stringify((Array.isArray(model?.parts) ? model.parts : [])
    .map((p) => [p.part, p.color, (p.at || [0, 0, 0]).join(','), p.rot || 0, p.up || '+y', p.snot || 0])
    .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)));
}

/** 读 JSON（缺失即抛，绝不静默当成空对象——那会让报表凭空「全零」）。 */
function readJSON(file) {
  return JSON.parse(fs.readFileSync(path.resolve(ROOT, file), 'utf8'));
}

/** 仓库默认合并目录（与 `tools/eval-gt.mjs` 的 `loadDefaultCatalog` 同口径，含 minifig 内腔校正）。 */
export function loadSuiteCatalog() {
  const curated = readJSON('catalog/parts.json');
  const cat = {
    parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, curated.parts),
    colors: readJSON('catalog/colors.json').colors,
  };
  applyMinifigCavityCalibration(cat);
  return cat;
}

/** 可达上界夹具；缺失返回 null（门禁随后 fail-closed 成 `ceiling-missing`）。 */
function loadCeilings(file = CEILINGS_FIXTURE) {
  const target = path.resolve(ROOT, file);
  if (!fs.existsSync(target)) return null;
  try {
    return JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 解析命令行参数（纯函数，零 I/O）。
 *
 * @param {string[]} argv 不含 node / 脚本路径的参数表
 * @returns {{outDir:string, models:string[]|null, noBom:boolean, json:string|null, md:string|null, ceilings:string|null, pretty:boolean}}
 */
export function parseSuiteArgs(argv = []) {
  const out = {
    outDir: 'out/part-f1-suite',
    models: null,
    noBom: false,
    json: null,
    md: null,
    ceilings: null,
    pretty: false,
  };
  const flags = new Set(['--out-dir', '--models', '--no-bom', '--json', '--md', '--ceilings', '--pretty']);
  // 需要实参的旗标：`--json` 写在外面却没跟路径时，静默读到 `undefined` 会让报表**不落盘**
  // 而命令依然 exit 0——这比报错更危险，所以缺实参一律抛。
  const needsValue = new Set(['--out-dir', '--models', '--json', '--md', '--ceilings']);
  const unknown = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!flags.has(a)) { unknown.push(a); continue; }
    if (needsValue.has(a)) {
      const v = argv[i + 1];
      if (v === undefined || v === '' || (v.startsWith('--') && flags.has(v))) {
        throw new Error(`参数 ${a} 缺少实参（下一个是 ${JSON.stringify(v ?? null)}）`);
      }
      i++;
      if (a === '--out-dir') out.outDir = String(v);
      else if (a === '--models') {
        const ids = String(v).split(',').map((s) => s.trim()).filter(Boolean);
        out.models = ids.length ? ids : null;
      } else if (a === '--json') out.json = String(v);
      else if (a === '--md') out.md = String(v);
      else if (a === '--ceilings') out.ceilings = String(v);
      continue;
    }
    if (a === '--no-bom') out.noBom = true;
    else if (a === '--pretty') out.pretty = true;
  }
  // 未知旗标一律报错：拼错的 `--no-BOM` 静默被忽略，会让「只跑无 BOM」悄悄跑成两倍工作量，
  // 或者 `--json` 拼错而报表没落盘——两者都不会自己叫出来。
  if (unknown.length) throw new Error(`未知参数 ${unknown.join(' ')}；可用：${[...flags].join(' ')}`);
  out.outDir = out.outDir.replace(/[\\/]+$/, '') || 'out/part-f1-suite';
  return out;
}

/** `--models` 过滤：未知 id 直接抛（拼错名字不能静默退化成「跑了别的模型」）。 */
export function selectModels(ids = null) {
  if (!ids || ids.length === 0) return [...SUITE_MODELS];
  const byId = new Map(SUITE_MODELS.map((m) => [m.id, m]));
  const unknown = ids.filter((id) => !byId.has(id));
  if (unknown.length) {
    throw new Error(`未知模型 ${unknown.join(', ')}；可用：${SUITE_MODELS.map((m) => m.id).join(', ')}`);
  }
  return ids.map((id) => byId.get(id));
}

/** 一个变体的产物文件名：`<id>.pa.brick.json` / `<id>.pa.bom.brick.json`。
 *  无 BOM 用 `.pa.brick.json` 是**刻意的**：`bench-model-tiers --pred-dir` 就按这个名找 pred。 */
export function artifactName(id, variant) {
  return variant === 'bom' ? `${id}.pa.bom.brick.json` : `${id}.pa.brick.json`;
}

/** 跑单个「模型 × 变体」：诊断 → 拟合 → 产物 → validate → eval → 门禁。 */
async function runVariant({ spec, variant, catalog, ceilingsFixture, outDirAbs, writeArtifacts }) {
  const bomObj = variant === 'bom' ? bomOfTruth(readJSON(spec.truth)) : null;
  const base = {
    id: spec.id,
    variant,
    /**
     * 产物的来源标注。它回答「这份产物是怎么来的」，是读分数时必须先看的一行：
     * `photo-part-accurate` = 真实照片诊断 + Visual Hull 雕刻 + 零件级拟合。
     */
    source: 'photo-part-accurate',
    partsCount: null,
    partOnlyF1: null,
    partColorF1: null,
    connF1: null,
    posAcc: null,
    meanPositionErrorStuds: null,
    snotCount: null,
    snotStats: null,
    bomConservation: null,
    deficits: null,
    errors: null,
    warnings: null,
    structuralCodesTotal: null,
    structuralCodes: null,
    connectedComponents: null,
    valid: null,
    partF1Gate: null,
    ceilings: null,
    selfCompare: false,
    artifactPath: null,
    ...(bomObj ? { bomProvided: bomObj.parts.length } : {}),
  };

  let fitted;
  let grid = null;
  try {
    const diag = await diagnosePhotoOnly({
      catalog,
      photoSet: readJSON(spec.photos),
      photoDir: path.join(ROOT, spec.dir),
      baseWidth: 8,
      baseDepth: 8,
      baseHeight: 15,
      dims: spec.dims,
      diagnose: { bands: 5, noRender: true, partAccurate: true, dims: spec.dims, ...(bomObj ? { bom: bomObj } : {}) },
    });
    grid = diag?.diag?.visualHull?.grid || null;
    if (!grid) throw new Error('diagnosePhotoOnly 没有雕出网格（visualHull.grid 缺失）');
    fitted = fitHullToParts(grid, {
      catalog,
      name: spec.id,
      partAccurate: true,
      ...(bomObj ? { bom: bomObj } : {}),
    });
  } catch (err) {
    return { ...base, error: `fit-failed:${String(err?.message || err).slice(0, 200)}` };
  }

  const model = { meta: { name: spec.id, front: '+z' }, parts: fitted.parts };
  const artifact = artifactName(spec.id, variant);
  const artifactPath = path.join(outDirAbs, artifact);
  if (writeArtifacts) {
    fs.mkdirSync(outDirAbs, { recursive: true });
    fs.writeFileSync(artifactPath, `${JSON.stringify(model, null, 2)}\n`);
  }
  base.artifactPath = path.relative(ROOT, artifactPath).split(path.sep).join('/');

  const snot = fitted.stats?.partAccurate?.snot || null;
  // `snotCount` 的**口径**：产物里 `up !== '+y'` 的零件数。它才是「侧装件实际落了多少件」
  // 的证据；`snot.placed` 数的是**意图条数**（一条意图通常产出 1 核心砖 + N 层侧甲），
  // 两者混用在报表里会让「侧装件数」看起来比实物少一大截。
  const sideMounted = fitted.parts.filter((p) => p.up && p.up !== '+y');
  /**
   * BOM 守恒口径：`partAccurate.bom` 是**总是存在**的汇总
   * （`{ provided, matched, conservationRate, outsideBom }`），
   * `partAccurate.bomUsage` 是**逐件明细**（`{ provided, used, remaining, deficits, surplus }`），
   * 只在部分路径上出现。两者都得读：守恒率在 `bom`、`deficits` 在 `bomUsage`。
   * 只读 `bomUsage` 会让整张表的「BOM 守恒」列恒为 `—`——那是静默丢数，比报错更危险。
   */
  const bomStats = fitted.stats?.partAccurate?.bom || null;
  const bomUsage = fitted.stats?.partAccurate?.bomUsage || null;
  /**
   * `deficits` 的**兜底口径**：`bomUsage.deficits` 在缺 `bomUsage` 时算不出来，
   * 此时用「产物件数 − 库存」逐件重算。`deficits: {}` 才代表「逐件零超用」，
   * 所以这个字段绝不能因为上游没给明细就留 null——null 会被读成「没查」，
   * 而它其实是个**可以确定性算出来的事实**。
   */
  const deficitsOfBom = (() => {
    if (!bomObj) return null;
    if (bomUsage?.deficits) return { ...bomUsage.deficits };
    const provided = new Map(bomObj.parts.map((p) => [String(p.part), Number(p.qty) || 0]));
    const used = new Map();
    for (const p of fitted.parts) used.set(p.part, (used.get(p.part) || 0) + 1);
    const out = {};
    for (const [id, n] of used) {
      const have = provided.get(id) || 0;
      if (n > have) out[id] = n - have;
    }
    return out;
  })();

  const truthModel = readJSON(spec.truth);
  base.selfCompare = partSignature(model) === partSignature(truthModel);

  const report = validate(model, catalog, { seamAudit: true, motionAudit: true });
  const structural = report.warnings.filter((w) => SUITE_STRUCTURAL_CODES.includes(w.code));

  const gtReport = evaluateAgainstGroundTruth(model, truthModel, catalog, {});
  const ceilingEntry = pickCeilingEntry(ceilingsFixture, { truthPath: spec.truth });
  const gate = evaluatePartF1Gate({ gtReport, ceilings: ceilingEntry });

  return {
    ...base,
    partsCount: fitted.parts.length,
    partOnlyF1: round4(gtReport.partIdentity.colorAgnostic.f1),
    partColorF1: round4(gtReport.partIdentity.strict.f1),
    connF1: round4(gtReport.connectionGraph.overall.f1),
    posAcc: round4(gtReport.poseAlignment.positionAccuracy),
    meanPositionErrorStuds: round4(gtReport.poseAlignment.meanPositionErrorStuds),
    snotCount: sideMounted.length,
    snotStats: snot ? { ...snot } : null,
    bomConservation: bomStats?.conservationRate ?? null,
    deficits: deficitsOfBom,
    errors: report.errors.length,
    warnings: report.warnings.length,
    structuralCodesTotal: structural.length,
    structuralCodes: structural.map((w) => w.code),
    connectedComponents: report.stats.connectedComponents,
    valid: report.errors.length === 0
      && structural.length === 0
      && report.stats.connectedComponents === 1,
    partF1Gate: gate,
    ceilings: ceilingEntry
      ? {
        partOnlyMax: ceilingEntry.partOnlyMax ?? null,
        partColorMax: ceilingEntry.partColorMax ?? null,
        connMax: ceilingEntry.connMax ?? null,
        tier: ceilingEntry.tier ?? null,
        ...(ceilingEntry.provenance?.source ? { provenanceSource: ceilingEntry.provenance.source } : {}),
      }
      : null,
  };
}

const round4 = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 10000) / 10000 : null);

/**
 * 跑整套基线（**纯函数式核心**：所有 I/O 都受参数控制，默认不做网络/外部命令）。
 *
 * @param {object} [opts]
 * @param {string} [opts.outDir='out/part-f1-suite'] 产物目录（仓库相对或绝对）
 * @param {string[]|null} [opts.models=null] 只要这些模型 id（null = 全四模型）
 * @param {boolean} [opts.noBom=false] 只跑无 BOM 产物
 * @param {string|null} [opts.ceilings=null] 上界夹具路径（缺省 `bench/fixtures/part-f1-ceilings.v1.json`）
 * @param {boolean} [opts.writeArtifacts=true] 是否把 `*.pa*.brick.json` 落到 `outDir`
 * @param {boolean} [opts.runBench=true] 是否跑 `runPlaybookSuiteBenchmark({ predDir })` 汇总
 * @param {object|null} [opts.catalog=null] 复用已加载的目录（单元测试可注入）
 * @returns {Promise<object>} 结构化报告
 */
export async function runPartF1Suite(opts = {}) {
  const outDir = opts.outDir ?? 'out/part-f1-suite';
  const models = selectModels(opts.models ?? null);
  const variants = opts.noBom === true ? ['plain'] : [...SUITE_VARIANTS];
  const writeArtifacts = opts.writeArtifacts !== false;
  const runBench = opts.runBench !== false;
  const catalog = opts.catalog || loadSuiteCatalog();
  const ceilingsFixture = loadCeilings(opts.ceilings || CEILINGS_FIXTURE);
  const outDirAbs = path.resolve(ROOT, outDir);

  const startedAt = Date.now();
  const results = [];
  for (const spec of models) {
    for (const variant of variants) {
      results.push(await runVariant({ spec, variant, catalog, ceilingsFixture, outDirAbs, writeArtifacts }));
    }
  }

  // ── `bench-model-tiers --suite --pred-dir` 汇总 ──────────────────────────────
  // 这一步是**唯一**允许「套组结论」的地方：它复用与 CLI 完全同源的实现，
  // 而不是在这里另写一套均值。`--no-bom` 时依然跑（无 BOM 产物就在同一目录里，
  // bench 的 `<id>.pa.brick.json` 优先规则正好命中它）。
  let bench = null;
  let benchError = null;
  if (runBench) {
    try {
      bench = await runPlaybookSuiteBenchmark({ predDir: outDirAbs });
    } catch (err) {
      benchError = String(err?.message || err).slice(0, 300);
    }
  }

  // 汇总口径：每条变体都自己算 `partF1Gate`，这里只做**计数与均值**，不改判定。
  const gated = results.filter((r) => r.partF1Gate);
  const evaluable = results.filter((r) => r.partOnlyF1 !== null && r.selfCompare !== true);
  const mean = (key) => (evaluable.length
    ? round4(evaluable.reduce((s, r) => s + Number(r[key] ?? 0), 0) / evaluable.length)
    : null);

  return {
    schema: 'brickkit-part-f1-suite/1',
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt,
    outDir: path.relative(ROOT, outDirAbs).split(path.sep).join('/'),
    models: models.map((m) => m.id),
    variants,
    ceilingsPath: path.relative(ROOT, path.resolve(ROOT, opts.ceilings || CEILINGS_FIXTURE)).split(path.sep).join('/'),
    ceilingsLoaded: Boolean(ceilingsFixture),
    results,
    summary: {
      variants: results.length,
      evaluated: evaluable.length,
      selfCompare: results.filter((r) => r.selfCompare).map((r) => `${r.id}.${r.variant}`),
      failedToFit: results.filter((r) => r.error).map((r) => `${r.id}.${r.variant}`),
      validAll: results.every((r) => r.valid === true),
      structuralCodesTotal: results.reduce((s, r) => s + (r.structuralCodesTotal ?? 0), 0),
      gateEvaluated: gated.length,
      gatePassed: gated.filter((r) => r.partF1Gate.ok === true).map((r) => `${r.id}.${r.variant}`),
      gateFailed: gated
        .filter((r) => r.partF1Gate.ok !== true)
        .map((r) => ({ id: `${r.id}.${r.variant}`, code: r.partF1Gate.code, reasons: r.partF1Gate.reasons })),
      meanPartOnlyF1: mean('partOnlyF1'),
      meanPartColorF1: mean('partColorF1'),
      meanConnF1: mean('connF1'),
      meanPosAcc: mean('posAcc'),
    },
    bench,
    ...(benchError ? { benchError } : {}),
  };
}

const fmt = (v, digits = 4) => (v === null || v === undefined ? '—' : (typeof v === 'number' ? v.toFixed(digits) : String(v)));
const gateMark = (gate) => {
  if (!gate) return '—';
  if (gate.ok === true) return 'PASS';
  return `FAIL(${gate.code})`;
};

/**
 * 把套件报告渲染成可粘贴的 Markdown（纯函数，零 I/O）。
 *
 * 表的结构刻意与 `TEST_READY.md` §3.2 的历史对比表同列，便于直接上下对齐。
 * 每一行都带 `selfCompare` 与 `partF1Gate`：**没有数的行不许看起来像有数**。
 */
export function formatSuiteMarkdown(report) {
  if (!report || !Array.isArray(report.results)) {
    throw new Error('formatSuiteMarkdown：report 必须是 runPartF1Suite 的返回');
  }
  const lines = [];
  lines.push('# Part-F1 四模型基线复测');
  lines.push('');
  lines.push(`- 生成时间：\`${report.generatedAt}\``);
  lines.push(`- 产物目录：\`${report.outDir}\``);
  lines.push(`- 模型：${report.models.map((m) => `\`${m}\``).join(' / ')}`);
  lines.push(`- 变体：${report.variants.map((v) => `\`${v}\``).join(' / ')}`);
  lines.push(`- 可达上界夹具：\`${report.ceilingsPath}\`（${report.ceilingsLoaded ? '已加载' : '**缺失 —— 门禁将 fail-closed 成 ceiling-missing**'}）`);
  lines.push(`- 耗时：${(report.elapsedMs / 1000).toFixed(1)}s`);
  lines.push('');

  lines.push('## 逐变体实测');
  lines.push('');
  lines.push('| 模型 | 变体 | 件数 | Part-only | Part+Color | Connection | PosAcc | 侧装件 | BOM 守恒 | errors | 结构码 | 连通块 | 门禁 | 自比 |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|');
  for (const r of report.results) {
    lines.push([
      `\`${r.id}\``,
      r.variant,
      fmt(r.partsCount, 0),
      fmt(r.partOnlyF1),
      fmt(r.partColorF1),
      fmt(r.connF1),
      fmt(r.posAcc),
      fmt(r.snotCount, 0),
      r.bomConservation === null || r.bomConservation === undefined ? '—' : `${(r.bomConservation * 100).toFixed(2)}%`,
      fmt(r.errors, 0),
      fmt(r.structuralCodesTotal, 0),
      fmt(r.connectedComponents, 0),
      gateMark(r.partF1Gate),
      r.selfCompare ? '**是（不计分）**' : '否',
    ].join(' | ').replace(/^/, '| ').replace(/$/, ' |'));
  }
  lines.push('');

  const deficitRows = report.results.filter((r) => r.deficits && Object.keys(r.deficits).length > 0);
  lines.push('## BOM 超用');
  lines.push('');
  if (deficitRows.length === 0) {
    lines.push('全部变体 `deficits: {}`（逐件严格零超用）。');
  } else {
    lines.push('| 模型 | 变体 | deficits |');
    lines.push('|---|---|---|');
    for (const r of deficitRows) lines.push(`| \`${r.id}\` | ${r.variant} | \`${JSON.stringify(r.deficits)}\` |`);
  }
  lines.push('');

  lines.push('## 门禁汇总');
  lines.push('');
  const s = report.summary || {};
  lines.push(`- 变体总数：${fmt(s.variants, 0)}；可计分：${fmt(s.evaluated, 0)}`);
  lines.push(`- 结构不变式全绿：${s.validAll === true ? '是' : '**否**'}（结构审计码总计 ${fmt(s.structuralCodesTotal, 0)}）`);
  lines.push(`- 门禁 PASS：${(s.gatePassed || []).map((x) => `\`${x}\``).join(' / ') || '（无）'}`);
  if (Array.isArray(s.gateFailed) && s.gateFailed.length) {
    lines.push('- 门禁 FAIL：');
    for (const f of s.gateFailed) {
      lines.push(`  - \`${f.id}\` → \`${f.code}\`：${(f.reasons || []).join('；')}`);
    }
  }
  if (Array.isArray(s.selfCompare) && s.selfCompare.length) {
    lines.push(`- **自比（不计入均值）**：${s.selfCompare.map((x) => `\`${x}\``).join(' / ')}`);
  }
  if (Array.isArray(s.failedToFit) && s.failedToFit.length) {
    lines.push(`- **拟合失败**：${s.failedToFit.map((x) => `\`${x}\``).join(' / ')}`);
  }
  lines.push(`- 均值 Part-only：${fmt(s.meanPartOnlyF1)} / Part+Color：${fmt(s.meanPartColorF1)} / Connection：${fmt(s.meanConnF1)} / PosAcc：${fmt(s.meanPosAcc)}`);
  lines.push('');

  if (report.bench) {
    const b = report.bench;
    lines.push('## `bench-model-tiers --suite --pred-dir` 汇总');
    lines.push('');
    lines.push(`- \`ok\`: ${b.ok}；\`evaluatedCount\`: ${fmt(b.evaluatedCount, 0)} / \`sampleCount\`: ${fmt(b.sampleCount, 0)}`);
    lines.push(`- \`evaluatedSamples\`: ${(b.evaluatedSamples || []).map((x) => `\`${x}\``).join(' / ') || '（无）'}`);
    lines.push(`- \`pendingSamples\`: ${(b.pendingSamples || []).map((x) => `\`${x}\``).join(' / ') || '（无）'}`);
    lines.push(`- \`selfCompareSamples\`: ${(b.selfCompareSamples || []).map((x) => `\`${x}\``).join(' / ') || '（无）'}`);
    if (b.partF1Gate) {
      lines.push(`- \`partF1Gate.ok\`: ${b.partF1Gate.ok}（evaluated ${fmt(b.partF1Gate.evaluated, 0)}，notEvaluated ${(b.partF1Gate.notEvaluated || []).map((x) => `\`${x}\``).join(' / ') || '（无）'}）`);
      if (Array.isArray(b.partF1Gate.failing) && b.partF1Gate.failing.length) {
        lines.push(`- 未达标：${b.partF1Gate.failing.map((f) => `\`${f.id}\`(${f.code})`).join(' / ')}`);
      }
    }
    if (b.partF1Summary) {
      lines.push(`- \`allEvaluatedPassed\`: ${b.partF1Summary.allEvaluatedPassed}`);
      lines.push(`- 通过：${(b.partF1Summary.passedModels || []).map((x) => `\`${x}\``).join(' / ') || '（无）'}`);
      lines.push(`- 未通过：${(b.partF1Summary.failedModels || []).map((f) => `\`${f.id}\`(${f.code})`).join(' / ') || '（无）'}`);
      lines.push(`- 未评测（无独立产物 / pending）：${(b.partF1Summary.pendingModels || []).map((x) => `\`${x}\``).join(' / ') || '（无）'}`);
    }
    lines.push('');
  } else if (report.benchError) {
    lines.push('## `bench-model-tiers --suite --pred-dir` 汇总');
    lines.push('');
    lines.push(`**运行失败**：\`${report.benchError}\``);
    lines.push('');
  }

  lines.push('## 口径说明');
  lines.push('');
  lines.push('- 每一行都来自 `diagnosePhotoOnly`（真实照片 + Visual Hull 雕刻）+ `fitHullToParts({partAccurate:true})` 的真实产物，');
  lines.push('  **没有任何一行是复制真值得来的**；产物落盘为 `<id>.pa.brick.json`（无 BOM）与 `<id>.pa.bom.brick.json`（有 BOM）。');
  lines.push('- `Part-only` = 忽略颜色的零件多重集 F1；`Part+Color` = 含颜色的严格 F1；`Connection` = 扣合/转动连接图的 F1；');
  lines.push('  `PosAcc` = 允许 1 格误差的位姿命中率（`poseAlignment.positionAccuracy`）。');
  lines.push('- `侧装件` 是产物里 `up !== \'+y\'` 的零件数（落地的侧装件），**不是** SNOT 通道的意图条数；');
  lines.push('  意图条数（`snot.placed`）、核心砖数（`snot.cores`）、外露凸点挂甲数（`snot.sideCladdings`）见 JSON 的 `snotStats`。');
  lines.push('- `BOM 守恒` 是 `partAccurate.bom.conservationRate`（`matched / provided`）；`deficits` 是逐件超用数，');
  lines.push('  来自 `partAccurate.bomUsage.deficits`，该明细缺失时按「产物件数 − 库存」确定性重算。');
  lines.push('  **`deficits: {}` 才是「逐件零超用」**，守恒率 100% 只说明库存全用上了，两者不可互相替代。');
  lines.push('- `门禁` 吃 `bench/fixtures/part-f1-ceilings.v1.json` 的可达上界（`tools/eval-gt.mjs` 的同源口径 +');
  lines.push('  `tools/part-f1-gate.mjs` 的 `max(绝对下限, 比例 × 上界)`）；上界缺失时是 `ceiling-missing`（fail-closed），');
  lines.push('  **不是**「跳过」也**不是**「通过」。');
  lines.push('- `自比`：产物与真值的件签名逐件相同时标 `是`，该行**不计入均值、也不算 PASS**——自比 1.0 是假绿。');
  lines.push('- 最后的 `bench-model-tiers --suite --pred-dir` 块只读**无 BOM**产物（`<id>.pa.brick.json` 是 bench 的优先名），');
  lines.push('  它的 `meanPartOnlyF1` / `meanGraphF1` 分母只含「真有独立产物」的样本，与上面的逐变体表口径不同，不要混读。');

  return `${lines.join('\n')}\n`;
}

// ── CLI 入口 ────────────────────────────────────────────────────────────────

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { /* eslint-disable no-undef */
  const args = parseSuiteArgs(process.argv.slice(2)); /* eslint-enable no-undef */
  try {
    const report = await runPartF1Suite({ outDir: args.outDir, models: args.models, noBom: args.noBom, ceilings: args.ceilings });
    const md = formatSuiteMarkdown(report);
    if (args.json) {
      const p = path.resolve(ROOT, args.json);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, `${JSON.stringify(report, null, args.pretty ? 2 : 0)}\n`);
    }
    if (args.md) {
      const p = path.resolve(ROOT, args.md);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, md);
    }
    if (!args.md) process.stdout.write(md);
    else process.stdout.write(`${md}\n(written to ${args.md})\n`);
    // 退出码口径：任何变体拟合失败、结构不变式破、或门禁未达标 → 1。
    // 「门禁未达标」不是运行失败，但它是**必须被 CI 看见**的结论。
    const bad = report.summary.failedToFit.length > 0
      || report.summary.validAll !== true
      || (report.summary.gateFailed || []).length > 0;
    if (bad) process.exitCode = 1;
  } catch (err) {
    console.error(`refresh-part-f1-suite: ${String(err?.message || err)}`);
    process.exitCode = 2;
  }
}
