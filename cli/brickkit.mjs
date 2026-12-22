#!/usr/bin/env node
// brickkit 命令行 —— 给 Harness（智能体）调用的工具入口。所有命令输出 JSON（--pretty 美化）。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { validate, toLDraw, checkPhotos, bom, stepPlan, PHOTO_SLOTS, partBoxes, partConnectors, snapPart, findMounts, recompute, mergeCatalogParts, catalogInterfaceConflicts } from '../src/core/core.js';
import { planAutoSteps } from '../src/core/builder.js';
import { runDiff, calibratePhoto } from '../src/core/diff.js';
import { searchByDimensions } from '../src/core/dimension-search.js';
import { searchCatalogParts } from '../src/core/catalog/search-catalog.mjs';
import { doorInterfaceReport } from '../src/core/door-interface-report.mjs';
import { applyMinifigCavityCalibration } from '../src/core/minifig-native-interfaces.js';
import { checkObservations } from '../src/core/observations.js';
import { verifyLocalPhotoFiles } from '../src/core/local-photo-files.js';
import { checkPhotoTier, filterCatalogByBom, PHOTO_TIERS } from '../src/core/photo-tiers.js';
import { extractPlan, checkPlan } from '../tools/extract-plan.mjs';
import { fetchLDrawLibrary, installFullLDrawLibrary, bboxFromText, verifyPart, refCandidates, safeJoin, OFFICIAL_ALIASES } from '../src/ldraw/ldraw.js';
import { buildModelGeometries, LDRAW_ROOTS } from '../src/ldraw/loader.mjs';
import { bakeForBOM, collectExportParts } from '../src/core/export/ldraw-bundle.js';
import { toLDrawWithPose } from '../src/ldraw/derived-export.mjs';
// PRD v2 责任域 A：资产 / 关系装配 / 候选与动作
import {
  loadDefinition, expandConnectorGroups, connectorCountOf, connectorTypesOf,
} from '../src/core/assets-v1/index.js';
import { engineBoxesToLdu, boxCoverageInUnion, DEFAULT_PROFILE } from '../src/core/assets-v1/units.js';
import { writeAssetStore, verifyStore, readIndex } from '../src/core/assets-v1/store.js';
import {
  validateAssembly, compileToLegacy, expandNodes, topoSortPlacements, checkContainment,
} from '../src/core/assembly-v1/compile.js';
import { inspectFromModel } from '../src/core/actions-v1/state.js';
import { enumerateCandidates } from '../src/core/actions-v1/candidates.js';
import { applyActions } from '../src/core/actions-v1/apply.js';
import { enumerateCandidatesForB } from '../src/core/actions-v1/compat-b.js';
import { renderState, toConnectorMap } from '../src/core/actions-v1/render-state.js';
import {
  initPhotoSet, diagnoseConversion, analyzeModelLayers,
  generateScaffoldCode, planScaffold,
} from '../src/core/photo-convert.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { reconstructFromL4Layers } from '../src/core/convert/l4-layers.js';
import { extractWingEvidence } from '../src/core/convert/wing-evidence.js';
// 量纲验收：`--dims` 的声明值 vs 产物 bbox，以及 `--expected-dims`（已知真实尺寸）。
// 门槛（±15% / 体积比 0.55）只在这一处定义，CLI 不另写一份。
import { parseDimsOverride, evaluateScaleBundle } from '../src/core/convert/scale-gate.js';
import { computeModelSpan } from '../src/core/convert/layer-profile.js';
import { editModel } from '../src/core/model-edit.js';
import { samplePhotoColor } from '../src/core/sample-color.js';
import { identifyPart } from '../src/core/identify-part.js';
import { evaluateAgainstGroundTruth } from '../tools/eval-gt.mjs';
import { preflightPhotoMasks } from '../src/core/photos/mask-preflight.js';
import { generateExternalMasks } from '../src/core/photos/mask-gen.js';
import { renderModelViews } from '../src/core/mcp-visual.js';
import { loadColorAvailabilityIndex, auditColorAvailability } from '../src/core/audit/color-availability.js';
import { generateCalibrationMatSvg, getCalibrationMatMetadata } from '../src/core/photos/calibration-mat.js';
import { detectCalibrationMat } from '../src/core/photos/calibration-mat-detect.js';
import { parseBomBag, checkModelAgainstBomBag } from '../src/core/bom-import.js';
import { extractVideoKeyframes } from '../src/core/photos/video-init.js';
import { parseObjMesh, parseAsciiPlyMesh, parseGlbMesh, voxelizeMeshToLegoGrid } from '../src/core/convert/mesh-voxelizer.js';
import { applyGrillAnswers, enforceUserConfirmedLocks } from '../src/core/grill/ledger.js';
import { scanGrillCandidates } from '../src/core/grill/scanner.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const extFile = path.join(ROOT, 'catalog/parts-ldraw.json');
const ext = fs.existsSync(extFile) ? readJSON(extFile).parts : {};
const curated = readJSON(path.join(ROOT, 'catalog/parts.json')).parts;
const cat = { parts: mergeCatalogParts(ext, curated), colors: readJSON(path.join(ROOT, 'catalog/colors.json')).colors, curated, ext };
let _cavityCat = null;
const catForModel = (m) => {
  if (m?.meta?.minifigCavityCalibration || m?.meta?.generator === 'scripts/gen-60239-manual-v3.mjs') {
    _cavityCat ||= { ...applyMinifigCavityCalibration(cat).catalog, curated, ext };
    return _cavityCat;
  }
  return cat;
};
// 参数表：显式区分布尔开关与带值选项，避免 `validate --pretty MODEL` / `catalog --all 3001` 吞掉位置参数
const BOOL_FLAGS = new Set([
  'pretty', 'guide', 'layered', 'force', 'strict', 'strict-assembly', 'submodel', 'fail-on-warning',
  'seam-audit', 'motion-audit', 'assembly-audit', 'wheel-ground-audit',
  'all', 'has-connectors', 'has-clips', 'has-bars', 'has-side-studs', 'has-pins', 'has-holes', 'has-balls', 'has-sockets',
  'strict-auto', 'no-render', 'under', 'status', 'show-studs', 'no-browser',
  'no-subject', 'render', 'no-cap', 'full', 'expand', 'ortho',
  'no-visual-hull',
  'connector-map', 'include-occupied', 'b-style', 'help',
  'in-place', 'dry-run', 'reject-on-new-error', 'allow-remote', 'include-transparent', 'include-all',
  'edge-guided', 'l4',
  'part-accurate',
  'mask-preflight', 'include-mechanisms', 'include-modules', 'white-rescue',
  'low-contrast-mask',
  'white-balance', 'no-white-balance',
  // Phase 16 包 B：`diff` 的关键视角降级豁免拦截（默认关闭，保持既有调用方与历史测试 100% 向后兼容）
  'strict-degraded',
  // Phase 42 A：review-part-hypotheses 的自动目标与可选附加开关（保持原有参数/输出/退出码默认不变）
  // Phase 43 A：显式 --disambiguate 候选消歧开关（隐含 fineGeometry:true，不隐含 adaptive）
  // Phase 46 E：review-structure 的 --extended 扩展诊断开关（默认关闭，旧输出/旧参数边界不变）
  'auto-targets', 'adaptive', 'fine-geometry', 'disambiguate', 'extended',
]);
const OPTIONAL_VALUE_FLAGS = new Set(['fixtures']);
const VALUE_FLAGS = new Set([
  'parts-dir', 'mask-dir', 'along', 'connector-frame', 'o', 'out', 'max-per-step', 'photos', 'parent', 'anchor', 'dir', 'max',
  'model', 'preset', 'bom', 'from-model', 'from-pages', 'assign', 'poses', 'page-map',
  'mirror', 'sample', 'seed', 'budget-min', 'stud', 'rot', 'receptor', 'part', 'up',
  'step', 'geom', 'az', 'el', 'explode', 'emode', 'mech', 'w', 'h', 'zoom', 'sel',
  'filter-parts', 'photo', 'out-dir', 'mode', 'roll', 'handoff-anchors', 'diff-report', 'reference', 'bands',
  'm', 'name', 'symmetry', 'dims', 'expected-dims', 'base-width', 'base-depth', 'base-height', 'aspect-xy', 'model-out',
  'for', 'view-rect', 'ortho-half', 'state-hash', 'main-root', 'focus-parts',
  'target', 'dist', 'child', 'task', 'request', 'inventory', 'receipts', 'part-numbers',
  'id', 'color', 'at', 'delta', 'on', 'snot', 'module', 'note', 'evidence',
  'rect', 'wb-rect', 'top-k', 'remote-endpoint', 'gt', 'equiv', 'ceilings',
  'write-photos', 'projection', 'fov', 'dims-base', 'archetype', 'color-availability',
  'theme', 'bag', 'format', 'fps', 'unit-scale', 'target-studs-x',
  'observations', 'round', 'max-questions', 'answers',
  'strategy', 'chroma', 'wing-evidence-out',
  'regions', 'scope', 'max-trials', 'max-retakes', 'part-id', 'alternatives', 'group-id', 'field-constraints',
]);
const SHORT_ALIASES = new Map([['o', 'o'], ['m', 'm'], ['h', 'help']]);
const SHORT_FLAG_TOKENS = new Set(['-o', '-m', '-h']);

function parseCliArgs(argv) {
  const pos = [];
  const flags = new Map();
  const duplicateFlags = [];
  let endOfOpts = false;
  const unknown = [];
  const subCmd = argv[0];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (endOfOpts) { pos.push(tok); continue; }
    if (tok === '--') { endOfOpts = true; continue; }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const name = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
      const inlineVal = eq >= 0 ? tok.slice(eq + 1) : null;
      const isStatusValue = name === 'status' && subCmd === 'edit';
      if (name === 'field-constraints' && flags.has(name)) duplicateFlags.push(name);
      if (BOOL_FLAGS.has(name) && !isStatusValue) {
        flags.set(name, inlineVal === null ? true : !['false', '0', 'no'].includes(inlineVal.toLowerCase()));
        continue;
      }
      if (OPTIONAL_VALUE_FLAGS.has(name)) {
        if (inlineVal !== null) {
          flags.set(name, inlineVal || true);
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith('--') && !SHORT_FLAG_TOKENS.has(next)) {
            flags.set(name, next);
            i += 1;
          } else {
            flags.set(name, true);
          }
        }
        continue;
      }
      if (VALUE_FLAGS.has(name) || isStatusValue) {
        if (inlineVal !== null) {
          flags.set(name, inlineVal);
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith('--') && !SHORT_FLAG_TOKENS.has(next)) {
            flags.set(name, next);
            i += 1;
          } else {
            flags.set(name, true);
          }
        }
        continue;
      }
      unknown.push(name);
      continue;
    }
    if (tok.length === 2 && tok[0] === '-' && SHORT_ALIASES.has(tok[1])) {
      const name = SHORT_ALIASES.get(tok[1]);
      if (BOOL_FLAGS.has(name)) {
        flags.set(name, true);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--') && !SHORT_FLAG_TOKENS.has(next)) {
          flags.set(name, next);
          i += 1;
        } else {
          flags.set(name, true);
        }
      }
      continue;
    }
    pos.push(tok);
  }
  return { pos, flags, unknown, duplicateFlags };
}

const parsedCli = parseCliArgs(process.argv.slice(2));
const args = parsedCli.pos, cmd = args.shift();
const flag = (name, def) => (parsedCli.flags.has(name) ? parsedCli.flags.get(name) : def);

function parseFieldConstraintsArgument(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, code: 'field-constraints-missing', msg: '--field-constraints 需要 JSON 对象或 sidecar.json 路径' };
  }
  const source = raw.trim();
  let content = source;
  let value;
  if (source.startsWith('{')) {
    try {
      value = JSON.parse(source);
    } catch {
      return { ok: false, code: 'field-constraints-json-invalid', msg: '--field-constraints 必须是合法 JSON 对象' };
    }
  } else {
    try {
      value = JSON.parse(source);
    } catch {
      if (!fs.existsSync(source) || !fs.statSync(source).isFile()) {
        return { ok: false, code: 'field-constraints-file-missing', msg: '找不到 --field-constraints 声明文件' };
      }
      try {
        content = fs.readFileSync(source, 'utf8');
      } catch {
        return { ok: false, code: 'field-constraints-file-unreadable', msg: '--field-constraints 声明文件不可读' };
      }
      try {
        value = JSON.parse(content);
      } catch {
        return { ok: false, code: 'field-constraints-json-invalid', msg: '--field-constraints 必须是合法 JSON 对象' };
      }
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, code: 'field-constraints-invalid', msg: '--field-constraints 必须是 JSON 对象，不能是 null 或数组' };
  }
  return { ok: true, value };
}

async function bindFieldConstraints(model, modelSha256, fieldConstraints, reportError) {
  let fieldModule;
  try {
    fieldModule = await import('../src/core/repair/field-constraints.js');
  } catch {
    await reportError('field-constraints-unavailable', '字段声明校验组件不可用');
    return false;
  }
  if (typeof fieldModule?.parseFieldConstraints !== 'function') {
    await reportError('field-constraints-unavailable', '字段声明校验组件缺少 parseFieldConstraints');
    return false;
  }
  let parsed;
  try {
    parsed = fieldModule.parseFieldConstraints(model, fieldConstraints, modelSha256);
  } catch {
    await reportError('field-constraints-invalid', '字段声明校验失败，已拒绝本次请求');
    return false;
  }
  if (!parsed?.ok) {
    const first = Array.isArray(parsed?.errors) ? parsed.errors[0] : null;
    const code = typeof first?.code === 'string' && first.code ? first.code : 'field-constraints-invalid';
    const msg = typeof first?.msg === 'string' && first.msg ? first.msg : '字段声明无效或与模型摘要不一致';
    await reportError(`field-constraints-${code}`, msg);
    return false;
  }
  return true;
}

async function readModelWithDigest(modelFile, reportError) {
  let modelBuf;
  try {
    modelBuf = fs.readFileSync(modelFile);
  } catch {
    await reportError('input-json-invalid', '模型文件不可读或不是合法的 UTF-8 JSON');
    return null;
  }
  try {
    const { createHash } = await import('node:crypto');
    return {
      model: JSON.parse(modelBuf.toString('utf8')),
      modelSha256: createHash('sha256').update(modelBuf).digest('hex'),
    };
  } catch {
    await reportError('input-json-invalid', '模型文件不可读或不是合法的 UTF-8 JSON');
    return null;
  }
}
// Optional local DAT library, with the same connector definitions in the CLI and offline viewer.
let localParts = null;
if (flag('parts-dir')) {
  const root = path.resolve(flag('parts-dir'));
  localParts = readJSON(path.join(root, 'parts.json')).parts;
  for (const [id, def] of Object.entries(localParts)) {
    if (!/^[\w-]+$/.test(id) || id in cat.parts || !def || !Array.isArray(def.size) || !(def.h > 0)) {
      throw new Error(`无效或重复的本地零件编号 ${id}`);
    }
    cat.parts[id] = def;
  }
  cat.localParts = localParts;
  LDRAW_ROOTS.unshift(root);
}
const pretty = Boolean(flag('pretty', false));
const out = (o) => process.stdout.write(JSON.stringify(o, null, pretty ? 2 : 0) + '\n');
const fail = (msg) => { out({ ok: false, error: msg }); process.exit(2); };
// 结果 JSON 必须完整写入 stdout（大管道下 write 可能只排入队列），写完再决定退出码。
async function writeJsonAndExit(payload, code) {
  const text = JSON.stringify(payload, null, pretty ? 2 : 0) + '\n';
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      process.stdout.off('error', finish);
      resolve();
    };
    process.stdout.once('error', finish);
    process.stdout.write(text, 'utf8', finish);
  });
  process.exit(code);
}

function instructionOptions(m, forExport = false) {
  if (flag('guide') && flag('layered')) fail('--guide 与 --layered 不能同时使用');
  const unplanned = !m.steps?.length && m.parts?.length > 2;
  const guide = !flag('layered') && (flag('guide') || (!forExport && flag('force')) || unplanned);
  const maxPerStep = Number(flag('max-per-step', guide ? 2 : 8));
  if (!Number.isInteger(maxPerStep) || maxPerStep < 1) fail('--max-per-step 必须是正整数');
  return {guide:Boolean(guide),force:Boolean(flag('force')||guide),maxPerStep};
}
function instructionExport(m) {
  const opts=instructionOptions(m,true);
  if(!opts.guide)return m;
  const r=planAutoSteps(m,catForModel(m),opts);
  if(r.errors.length || r.stepOrderWarnings || r.warnings.some(w=>w.code==='insertion-blocked')) {
    fail(`自动图纸未通过装配检查，请用 auto-step --guide 查看诊断。${r.errors[0]?.msg||r.warnings[0]?.msg||''}`);
  }
  if(r.guideFallback)console.error('无法确定单一主体或回装顺序，已保留原模块并按支撑关系拆成小步。');
  return r.model;
}
const HELP = `brickkit <命令> [参数]
  validate <model.brick.json> [--photos photos.json]    校验模型：零件/颜色/重叠/悬空/步骤顺序/模块/子组件/可开合/证据照片；验收时可用 --fail-on-warning 把警告视为失败
  check-photos <photos.json> [--model model.brick.json] [--dir 照片目录] [--preset ortho-minimal|set-bom|full-orbit] [--bom bom.json]
                                                         检查照片是否齐全、分辨率是否达标（支持分层预设与 BOM 目录过滤）
  photo-plan [--model model.brick.json]                  列出需要用户拍的照片（必拍机位 + 每个可开合设计）
  plan <model.brick.json>                                步骤计划：每一步的零件、子组件、装配步
  extract-plan --from-model <model.brick.json> [--from-pages <manifest.json>] [--bom <bom.json>] [--assign <assign.json>]
               [--poses <poses.json>] [-o out/x.plan.json]
                                                         说明书蓝图提取：从 parts[].step 反推每步新增零件，结合说明书页分类补齐 page 与页视角初值，
                                                         产出 <model>.plan.json（brickbuild-plan 0.1）。无可靠来源的页码/视角一律标 pageConfidence=assumed + note
  check-plan <plan.json> [--bom <bom.json>] [--model <model.brick.json>]
                                                         零件守恒守门员：∑steps.parts == ∑submodels.bom，可选与官方 BOM、模型实际 BOM 逐 (件号,颜色) 对账；
                                                         退出码 0=ok / 1=有 error（错误码见 docs/数据格式.md）
  --parts-dir <目录>                                       载入模型专用的 parts.json 和 parts/*.dat，编号不得与全库重复
  catalog [关键词或尺寸 2x4/1x2x5p/h=3 或精确件号] [--all] [--scope curated|recommended|all] [--has-connectors] [--has-clips] [--has-bars] [--has-side-studs] [--has-pins] [--has-holes] [--has-balls] [--has-sockets]
                                                         查零件目录（支持多维尺寸与连接器过滤；默认无关键词仅精选，带关键词默认精选+已核实高频扩展件；精确件号可直接命中合并目录任意件；--all 含全部扩展目录；--has-connectors 只表示引擎当前能生成接口记录，不代表某次扣合已通过，仍须 snap/validate）
  catalog-fetch [--dir catalog/ldraw] [--mirror 整库解压目录] [--force] [--full]
                                                         从 LDraw 官方零件库下载素材（CC BY 2.0）。默认只装目录引用的 198 种零件及其闭包；
                                                         --full 从 --mirror（complete.zip 解压目录）整库安装约 2.5 万种零件到 catalog/ldraw-full（建议 .gitignore）
  catalog-verify [--dir catalog/ldraw]                   用官方几何实测尺寸核对 catalog/parts.json（目录 vs 官方 .dat），产出 verification.json
  catalog-audit --out catalog/audit-full.json [--sample 100] [--seed N] [--budget-min 30] [--no-render]
                                                         合并目录全件四条机查（①官方 .dat 几何核对 ②连接器完整性+虚假受体扫描
                                                         ③schema（bracket vH/dir、无 NaN/undefined） ④builder 单件放置+validate 0 errors）
                                                         + 渲染冒烟（随机抽样 --sample 件 400×400 非全白）。stdout 首行 = 汇总 JSON（各类
                                                         通过/失败计数与渲染抽样量），明细写 --out；审计完成即退出 0（逐件失败是报告数据，
                                                         见汇总 ok 字段），仅命令自身出错退出 2
  studs <model.brick.json> [partId]                      查看零件的 3D 包围盒、全部凸点/把柄坐标与朝向
  snap <model.brick.json> --parent <id> --stud <n> --part <编号> [--rot 0] [--receptor 0] [--along <格>] [--connector-frame ldraw]
                                                         按凸点扣底孔规律自动计算子零件的无穿模精确坐标
  candidates <model.brick.json> --child <partId> [--parent <id>] [--max 64]
                                                         在现有模型表面枚举子零件的所有有效装配候选位（零穿模、有支撑）
  apply <model.brick.json> --request <actions.json> [-o out.brick.json]
                                                         批量执行装配候选动作并将变更提交到模型
  edit <model.brick.json> <add|move|remove|set> [选项] [-o out.brick.json|--in-place|--dry-run]
                                                         单步增量编辑模型并回传本次动作新增/消除的 errors 与 warnings
  mcp                                                    启动标准 MCP (stdio JSON-RPC 2.0) 服务端
  sample-color <photo> --rect x,y,w,h [--wb-rect x,y,w,h]
                                                         白平衡参考校正与区域取色，匹配 Top-3 LDraw 色号
  identify <cropImage> [--wb-rect x,y,w,h] [--top-k 5] [--allow-remote]
                                                         离线优先单零件几何与颜色识别，返回 Top-K 目录候选与缺件提示
  colors                                                 列出颜色代码
  bom <model.brick.json> [--step n]                      零件清单
  export-ldraw <model.brick.json> [-o out.ldr|out.mpd]   导出 LDraw（有子组件时为 MPD，可用 Studio / LeoCAD / LPub3D 打开）
  export <model.brick.json> [-o out.viewer.html] [--geom ldraw|param]
                                                         导出离线单文件查看器 HTML（混合烘焙 LDraw .dat + catalog/geom .bin.gz 真实网格，含全部 submodels）
  viewer <model.brick.json> [-o out.html] [--geom ldraw|param]
                                                         生成内嵌该模型的单文件查看器；--geom 默认 ldraw（烘焙官方 .dat 真实几何，
                                                         文件显著变大——60239 约 2.3MB；--geom param 不带几何，文件小但用品类近似外形）
  render <model.brick.json> -o out.png [--az 35 --el 26 --step n --explode 0-100 --emode layer|module --mech door:90,roof:1 --w 1200 --h 900 --status] [--geom ldraw|param]
                                                         渲染 3D 图，用来和用户照片对比。--geom 默认 ldraw（用 catalog/ldraw-full
                                                         官方 .dat 真实几何，stderr/stdout 报 noDat 与回退件；缺 .dat 的件显式回退参数化并计数）；
                                                         --geom param 退回参数化近似几何（旧行为，仅供对照实验）
  diff <model.brick.json> --photos photos.json --dir 照片目录 [--photo <id>] [--out-dir out/diff] [--w 640] [--mode joint|sweep|fixed] [--roll 0|90|180|270] [--no-browser]
                                                         数值对账（默认 joint 联合标定：每张照片 320px 粗扫 标注az±30°步15 × 4 向滚转取最优，再取全组分数加权圆周中位数得全局 yaw 偏移 Δ，正式打分统一 az=标注az+Δ、冻结各照片滚转——单张择优虚高被压制；sweep=旧逐照片 ±20° 方位角+滚转择优；fixed=仅清单姿态+4 向滚转，批量变体筛选用）。joint/fixed 总分 = 0.45 归一IoU + 0.10 长宽比 + 0.05 颜色直方图 + 0.22 色块结构（16×16 网格众数粗色类一致率，可见内部结构差异）+ 0.18 未归一IoU（比例惩罚）——与 src/core/diff.js 的 JOINT_W 逐字段一致，零件位置/几何合计 0.95、颜色仅 0.05；sweep 沿用旧 0.5/0.2/0.3 公式。机关 open 状态照片跳过。写 outDir/<id>.png 三联图与 report.json（structureSim/roll/poseAz/bestAz/scale 逐张诊断）。**双门槛**：overall.score ≥ 0.6 且 structuralGate.passed === true 才退出 0；未达总分、或任一非降级视角触发结构否决（score<0.48 / silhouetteIoU<0.54 / peripheralIoU<0.42 / chiralMismatch / structureSim<0.22 且 colorSim<0.25）退出 1（供智能体迭代）；照片文件缺失的条目跳过并列出。**--roll 0|90|180|270**：锁死滚转角、跳过四向择优（定角实验用；报告写入 row.maskHandoff：请求/实际角度、交接掩膜 sha1、首尾锚点，实际角≠请求角直接抛错）；**--handoff-anchors "nose:p079+p081;tail:p080+p082"**：把零件组可见像素质心写进 maskHandoff.anchors；回包恒带 **degradedAudit** { totalDegraded, degradedViews, degradedCriticalViews, hasCriticalDegraded, warning }——structuralGate 只审非降级视角，关键视角（kind=top/bottom、|el|≥70、或 exterior 且 az≈0/90/180/270）一旦因掩膜降级被豁免，其分数不代表真实轮廓，warning 会点名要求复核；**--strict-degraded**：把 hasCriticalDegraded=true 升级为失败（exit 1，failedBy='degraded-critical-view'），默认关闭以保持既有退出码语义
  calibrate <model.brick.json> --photos photos.json --photo <照片id> --dir 照片目录 [--no-browser]
                                                         机位标定：先用纯 CPU 扫描 480 组 (24 az × 5 el × 4 roll) 粗筛，再选 Top-K 进入 320px 精细扫描（--no-browser 或无浏览器环境自动走 cpu-approx），输出 best 与 top5，并附与清单标注方位角的偏差
  check-observations <obs.json> --model <model.brick.json>
                                                         观察清单→BOM 数值对账：inventory 数量区间（obs-count）、整类缺失（obs-missing）、模型多出 (零件×颜色)（model-extra）、evidence 引用（obs-evidence）与 format 校验；退出码 0=ok / 1=有 error
  local-evidence <model.brick.json> --photos <photos.json> [--observations <obs.json>] [--dir <照片根目录> [--regions <regions.json>]] [--pretty]
                                                         逐零件局部照片（detail/module/interior）证据关联审计；传 --dir 时做路径防逃逸（含符号链接）与 SHA-256 字节校验（缺文件/不匹配必失败，区分缺声明哈希/无 --dir/已验证）；--regions（须配 --dir）按原图左上角归一化色块做局部外观比对。关联/哈希通过≠视觉匹配，不做全局打分或三维几何确认；退出码 0=ok / 1=有 error / 2=用法错误
  review-parts <model.brick.json> --photos <photos.json> --dir <照片根目录> [--observations <obs.json>] [--regions <regions.json>] [--parts-dir <自定义零件库目录>] [--max-trials 24] [--pretty]
                                                         逐零件视觉证据 + 物理假设复核：串联本地原图完整性、局部证据审计、可选人工色块外观比对、逐 detail 照片细节扫描、逐零件假设审阅与隐藏同姿态试换报告；使用真实零件目录（含 --parts-dir 合并后的目录）。只输出 JSON，不改模型、不确认假设、不改 diff/validate。退出码 0=复核完成（即使有建议动作）/ 1=审计或输入错误（含哈希不匹配）/ 2=用法错误；详见 docs/review-parts.md
  localize-parts <model.brick.json> --photos <photos.json> --dir <照片根目录> [--mask-dir <掩膜根目录>] [--parts-dir <自定义零件库目录>] [--pretty]
                                                         整机多视角零件定位：只接受 exterior/top/bottom 的正常装配整机照片，做路径/哈希/掩膜双重校验与等比帧准备，串接视角登记、可见零件观察与跨视角融合，输出投影假设（非零件身份确认）。不上传、不写回；退出码 0=完成 / 1=输入或处理错误 / 2=用法错误；详见 docs/localize-parts.md
  review-part-hypotheses <model.brick.json> --photos <photos.json> --dir <目录> (--part-id p1[,p2,p3] | --auto-targets) [--alternatives 3001,3020 单目标才可用] [--max-trials 24] [--max-retakes 3] [--adaptive] [--fine-geometry] [--disambiguate] [--mask-dir <掩膜根目录>] [--parts-dir <自定义零件库目录>] [--observations <obs.json>] [--regions <regions.json>] [--field-constraints <JSON 或 sidecar.json>] [--pretty]
                                                         只读零件候选复核：新鲜现场 → 物理候选求解 → 同现场视觉排名 → 补拍规划。只给人工复核草稿，不确认身份、不改模型/照片/锁、不当验收；--auto-targets 按整模轮廓几何误差自动定位最可疑的一个实例（与 --part-id/--alternatives 互斥，默认预算 24/3），--adaptive 把 adaptive:true 传给物理求解，--fine-geometry 附加只读 fineGeometry 参考（不提升排名、不推翻物理门禁），--disambiguate 用可靠精细几何消歧并返回 report.disambiguation（隐含 fineGeometry，不隐含 adaptive，原 ranking/fineGeometry 口径不变）；退出码 0=完成（含弃权）/ 1=输入或阶段错误 / 2=用法错误；详见 docs/review-part-hypotheses.md
  review-structure <model.brick.json> --photos <photos.json> --dir <照片根目录> [--max-trials N] [--mode auto|add|remove|rebuild] [--part-numbers 3005,3004] [--extended] [--pretty]
                                                         本地只读结构复核：新鲜现场 → 结构证据/提示 → 可回放候选求解 → 同现场排名。默认自动无提示；--mode 可限定 add/remove/rebuild，--part-numbers 可限定新增件号域并在报告中披露；--extended 显式启用扩展结构搜索并附加 camera/colorEvidence 只读诊断（默认关闭，输出与旧版一致）。只给人工复核草稿，不确认身份、不改模型/照片/锁、无 --apply；退出码 0=完成（含弃权）/ 1=输入或阶段错误 / 2=用法错误；详见 docs/review-structure.md
  suggest-corrections <model.brick.json> --photos <photos.json> --dir <照片根目录> [--mask-dir <掩膜根目录>] [--parts-dir <自定义零件库目录>] [--observations <obs.json>] [--regions <regions.json>] [--part-id <实例>] [--alternatives <件号,件号>] [--max-trials 24] [--field-constraints <JSON 或 sidecar.json>] [--pretty]
                                                         只读纠错建议：用新鲜零件复核与整机定位取候选、锁定和已登记视角，再依次做单件试换、同机位轮廓证据比对与排名。--field-constraints 启用逐字段只读搜索边界与 fieldAudit/fieldChecks；未提供时输出与旧版一致。只给人工复核候选，不自动改模型、不确认零件身份、不改变全局评分；退出码 0=完成（含空建议）/ 1=输入或阶段错误 / 2=用法错误；详见 docs/suggest-corrections.md 与 docs/field-constraints.md
  suggest-group-corrections <model.brick.json> --photos <photos.json> --dir <照片根目录> [--mask-dir <掩膜根目录>] [--parts-dir <自定义零件库目录>] [--observations <obs.json>] [--regions <regions.json>] [--group-id <组编号>] [--max-trials 24] [--field-constraints <JSON 或 sidecar.json>] [--pretty]
                                                         整机零件组只读纠错建议：用新鲜零件复核与整机定位取已登记视角，按模块/子组件/分支发现刚性组，再做整组试换、同机位轮廓证据比对与排名。--field-constraints 对整组及静止支撑执行逐字段边界审计，未提供时输出与旧版一致。只给人工复核候选，不自动改模型、不确认零件身份；退出码 0=完成（含空建议）/ 1=输入或阶段错误 / 2=用法错误；详见 docs/suggest-group-corrections.md 与 docs/field-constraints.md
  suggest-joint-corrections <model.brick.json> --photos <photos.json> --dir <照片根目录> [--mask-dir <掩膜根目录>] [--parts-dir <自定义零件库目录>] [--observations <obs.json>] [--regions <regions.json>] [--group-id <自然种子编号>] [--max-trials 24] [--field-constraints <JSON 或 sidecar.json>] [--pretty]
                                                         跨组件依赖闭包联合纠错：按声明的结构单元与扣合关系扩展自然种子，整个联合作为唯一刚体试换并在同一批视角上比对；保留种子追溯、结构化阻断与边界扣合对。--field-constraints 可限定移动成员与静止支撑的字段边界，未提供时输出与旧版一致；只给人工复核候选。退出码 0=完成（含空建议）/ 1=输入或阶段错误 / 2=用法错误；详见 docs/suggest-joint-corrections.md 与 docs/field-constraints.md
  eval-gt <pred.brick.json> --gt <truth.brick.json> [--equiv e.json] [--photos p.json] [--ceilings f.json [--model 键]] [-o out.json]
                                                         逐件真值评测（Part+Color / Part-only F1、全局刚体防作弊位姿、连接图 F1、证据覆盖率）。
                                                         给了 --ceilings 就按 bench/fixtures/part-f1-ceilings.v1.json 的上界复算 Part 级门禁
                                                         （required = max(下限, 比例×可达上界)）；上界条目按 --gt 真值路径匹配、--model 兜底，
                                                         匹配不到或缺上界一律 ceiling-missing 判失败，门禁不通过 exit 1。不传 --ceilings 时回包与旧版逐字段一致
  photo-init <照片目录> [-o photos.json] [--no-subject] [--reference ref.photos.json]
                                                         扫描照片目录，读取 SHA-256 与分辨率，通过智能主体框（proposeSubject）与文件名关键词推断机位，生成 photos.json
  convert-diagnose <model.brick.json> --photos <photos.json> --dir <照片目录> [-o out/diagnose.json] [--bands 5]
                                                         照片转模型闭环诊断：三向 3D 包围盒比例反解（dimensionSolver）、机位标定（poseCalibration）、逐层几何宽度与颜色剖面（layerProfile）、可用空闲凸点与改模处方（prescriptions）
  photo-slice <photos.json> --dir <照片目录> [--bands 7] [--photo <id>] [-o out/slice.json]
                                                         纯照片分层与粗色类/尺寸切片提取：分析实拍图像的逐层相对宽度、主导颜色与俯视旋转对称性，辅助无模型时快速完成步骤 1 识别
  scaffold --photos <photos.json> --dir <照片目录> [-m <参考模型.brick.json>] -o <scripts/gen-x.mjs>
           [--model-out out/x.brick.json] [--bands 5|10] [--render] [--dims 10x10x30]
           [--expected-dims 10x10x36] [--base-width 8] [--base-depth 8] [--base-height 15]
           [--symmetry diagonalQuad|orthoQuad|mirror] [--no-cap] [--name x] [--pretty] [-h|--help]
                                                         自动代码脚手架：把 convert-diagnose 的求解尺寸、分层色带、对称群与顶/底正交图中央孔洞
                                                         编译成一份可直接运行的 ES Module 搭建脚本（含 createBuilder 初始化、逐层铺砖骨架、
                                                         每层 y[a..b) 片区间/目标格数/LDraw 色号/候选零件号注释、
                                                         b.diagonalQuad/b.orthoQuad/b.mirror 顶盖模板、末尾 b.assert()+b.save()）。
                                                         无 -m 时进入纯照片模式（绝对尺度由 --base-* 决定，或用 --dims 直接指定）；
                                                         带 -m 时把 prescriptions 改模处方内联为脚本注释与 TODO 替换块。
                                                         回包另带 scaleGate/scalePassed：产物 bbox 对 --dims（声明）与 --expected-dims（已知真实尺寸）
                                                         逐轴 ±15% 且体积比 ≥0.55；有锚点却不达标 → 退出码 1，无锚点时 available=false（不冒充通过）。
                                                         生成的脚本须位于仓库内执行（按 import.meta.url 反查仓库根并 import src/core/builder.js；
                                                         仓库外可用 BRICKKIT_ROOT 覆盖）。scaffold -h 只打印本条用法
                                                         先 scaffold 再微调零件号，弱模型无需从零推算三维坐标
  booklet <model.brick.json> -o out.pdf                  生成拼装图纸 PDF（A4 横版，含子组件、可开合、零件清单）。回包 pages = 真实 PDF 页数（pdfjs 实测），domPages = DOM .page 计数；两者不等时附 pageCountNote 说明（page.pdf 按 @page 分页，超高 .page 会被切页）
  auto-step <model.brick.json> [-o out.brick.json] [--guide|--force] [--max-per-step 2] [--pretty]
                                                         --guide 或 --force 按主体、独立子组件、整组装回重排。默认每步至多两件。
                                                         已编排步骤默认保留。三件及以上且无步骤表时自动规划。--force --layered 沿用分层策略。
                                                         viewer 和 booklet 也支持 --guide，在内存中重新规划，不改原文件。
                                                         输出 { ok, file, parts, steps, changed, stepOrderWarnings }，
                                                         stepOrderWarnings 必须为 0，否则 ok:false 且退出码 1
  validate <model.brick.json> [--photos <photos.json>] [--seam-audit] [--motion-audit] [--assembly-audit] [--wheel-ground-audit] [--strict-assembly] [--fail-on-warning] [--pretty]
                                                         静态校验。--seam-audit 追加结构接缝审计（seam-disconnected /
                                                         vertical-through-seam / cantilever-single-stud / stud-intrusion）；
                                                         --motion-audit 追加可动机关审计（removable 拔出路径 / groups 互撞）；
                                                         --assembly-audit 追加逐步骤装配动力学校验（insertion-blocked /
                                                         step-cantilever：按 step 顺序模拟装配，报「这一步装不进去」与
                                                         「这一步刚放上就掉」）；
                                                         --wheel-ground-audit 追加轮件真实圆柱接地审计（wheel-noncoplanar /
                                                         wheel-not-grounded，并在 stats.wheelGround 写计数）。
                                                         全部默认关闭：它们会新增 warning code，而既有基准测试对 warnings 有精确断言。`;

async function main() {
  if (parsedCli.unknown.length) fail(`未知参数：${parsedCli.unknown.map((name) => '--' + name).join(', ')}。可用参数见 --help。`);
  if (parsedCli.duplicateFlags.includes('field-constraints')) fail('--field-constraints 只能提供一次');
  switch (cmd) {
    case 'auto-step': {
      // auto-step <model.brick.json> [-o out.brick.json] [--force] [--max-per-step 8] [--pretty]
      const f = args[0] || fail('缺少模型文件');
      const o = flag('o') || f.replace(/(\.brick)?\.json$/, '') + '.autostep.brick.json';
      const m = readJSON(f);
      const {force,guide,maxPerStep} = instructionOptions(m);
      const res = planAutoSteps(m, catForModel(m), { force, guide, maxPerStep });
      fs.mkdirSync(path.dirname(o), { recursive: true });
      fs.writeFileSync(o, JSON.stringify(res.model, null, 2) + '\n', 'utf8');
      const ok = res.stepOrderWarnings === 0 && (!guide || (!res.errors.length && !res.warnings.some(w=>w.code==='insertion-blocked')));
      out({
        ok, file: o, parts: res.parts, steps: res.steps, changed: res.changed, force, maxPerStep,
        stepOrderWarnings: res.stepOrderWarnings,
        ...(guide ? {guideFallback:res.guideFallback,attachments:res.model.steps.filter(s=>s.attach).length,errors:res.errors,warnings:res.warnings} : ok ? {} : { warnings: res.warnings.filter((w) => w.code === 'step-order') }),
      });
      process.exit(ok ? 0 : 1);
    }
    case 'validate': {
      const f = args[0] || fail('缺少模型文件'); const photos = flag('photos');
      const strict = Boolean(flag('strict'));
      const strictAssembly = strict || Boolean(flag('strict-assembly'));
      const submodel = Boolean(flag('submodel'));
      // 结构接缝审计（seam-disconnected / vertical-through-seam / cantilever-single-stud / stud-intrusion）
      // 与可动机关审计（removable 拔出路径 / groups 互撞）默认关闭：
      // 它们会新增 warning code，而 test/core.test.mjs 对基准模型与 cottage 的 warnings 有精确断言。
      // 需要时显式加 --seam-audit / --motion-audit 或 --strict 开启。
      const seamAudit = strict || Boolean(flag('seam-audit'));
      const motionAudit = strict || Boolean(flag('motion-audit'));
      // 逐步骤装配动力学校验（insertion-blocked / step-cantilever）：同一个默认关闭口径。
      const assemblyAudit = strict || Boolean(flag('assembly-audit'));
      // 轮件真实接地（wheel-noncoplanar / wheel-not-grounded）：core.js:3815 只在
      // opts.wheelGroundAudit === true 时计算；CLI 没有透传就等于该审计在 CLI 路径不可达。
      const wheelGroundAudit = Boolean(flag('wheel-ground-audit'));
      // 门销/销座接口区：默认加载 catalog/interfaces.json（存在才注入），
      // 由 validate 把结论映射成 door-interface（error）/ door-interface-undecided（warning），
      // 并把 collision-incomplete 里「门轴销尚未纳入」的措辞换成逐销结论。
      const ifacePath = path.join(ROOT, 'catalog/interfaces.json');
      let doorReport = null;
      if (fs.existsSync(ifacePath)) {
        const iface = readJSON(ifacePath);
        doorReport = (model, catalog) => doorInterfaceReport(model, catalog, iface);
      }
      const m = readJSON(f);
      const r = validate(m, catForModel(m), {
        photos: photos ? readJSON(photos) : null,
        strictAssembly,
        submodel,
        seamAudit,
        motionAudit,
        assemblyAudit,
        wheelGroundAudit,
        doorReport,
        upgradeHint: true,
      });
      const caRaw = flag('color-availability');
      if (caRaw !== undefined && caRaw !== false) {
        if (caRaw === true || !String(caRaw).trim()) fail('--color-availability 需要路径参数');
        const caFile = String(caRaw);
        if (!fs.existsSync(caFile)) fail(`找不到 --color-availability 文件：${caFile}`);
        const caIndex = loadColorAvailabilityIndex(fs.readFileSync(caFile, 'utf8'));
        const caRes = auditColorAvailability(m, caIndex, catForModel(m));
        r.colorAvailability = caRes;
        if (Array.isArray(caRes.warnings) && caRes.warnings.length) {
          r.warnings = [...(r.warnings || []), ...caRes.warnings];
        }
      }
      if (r.ok && flag('fail-on-warning') === true && r.warnings.length) {
        r.ok = false;
        r.failedBy = 'warnings';
      }
      out(r); process.exit(r.ok ? 0 : 1);
    }
    case 'find-mount': {
      const mainFile = args[0] || fail('缺少主模型文件 <main.brick.json>');
      const subFile = args[1] || fail('缺少子模型文件 <sub.brick.json>');
      const parentId = flag('parent');
      const anchorId = flag('anchor');
      const dir = flag('dir');
      const maxResults = Number(flag('max', 50));
      const mainModel = readJSON(mainFile);
      const subModel = readJSON(subFile);
      const candidates = findMounts(mainModel, subModel, cat, {
        ...(parentId ? { parentId } : {}),
        ...(anchorId ? { anchorId } : {}),
        ...(dir ? { dir } : {}),
        maxResults,
      });
      out({ ok: true, count: candidates.length, candidates: candidates.map(({ placed, ...rest }) => rest) });
      break;
    }
    case 'catalog-preflight': {
      const bomFile = args[0] || fail('缺少 BOM 文件 <bom.json>');
      const bomData = readJSON(bomFile);
      const entries = bomData.parts || [];
      const report = [];
      const issues = [];
      for (const item of entries) {
        const id = String(item.substituteFor || item.ldraw || item.part || item.design || '');
        if (!id) continue;
        const def = cat.parts[id];
        if (!def) {
          issues.push({ part: id, issue: 'missing-in-catalog', name: item.name });
          report.push({ part: id, ok: false, issue: 'missing-in-catalog' });
          continue;
        }
        const probe = { id: '_preflight', part: id, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
        const conn = partConnectors(probe, def);
        const warnings = [];
        if (def.needsManualBoxes) warnings.push(`needsManualBoxes: ${def.needsManualBoxesReason || '需手工多盒分解'}`);
        if (def.needsManual) warnings.push('needsManual: 外挑/异形需复核');
        if (conn.studs.length === 0 && conn.receptors.length === 0) warnings.push('no-connectors: 0 凸点且 0 受体');
        if ( warnings.length ) issues.push({ part: id, warnings, name: def.name });
        report.push({
          part: id,
          ok: warnings.length === 0,
          name: def.name,
          size: def.size,
          h: def.h,
          boxes: Array.isArray(def.boxes) ? def.boxes.length : 1,
          studs: conn.studs.length,
          receptors: conn.receptors.length,
          ...(warnings.length ? { warnings } : {}),
        });
      }
      out({ ok: issues.every((x) => !x.issue), total: report.length, issuesCount: issues.length, issues, parts: report });
      break;
    }
    case 'check-photos': {
      const f = args[0] || fail('缺少照片清单'); const set = readJSON(f), model = flag('model'), dir = flag('dir');
      const preset = flag('preset'), bomFlag = flag('bom');
      if (preset && !PHOTO_TIERS[preset]) {
        fail(`未知拍照预设 "${preset}"（允许：${Object.keys(PHOTO_TIERS).join(', ')}）`);
      }
      let bomData = null;
      if (bomFlag) {
        try {
          bomData = fs.existsSync(bomFlag) ? readJSON(bomFlag) : JSON.parse(bomFlag);
        } catch (e) {
          fail(`--bom 解析失败：${e.message}`);
        }
      }
      if (dir) {
        let sharp = null; try { sharp = (await import('sharp')).default; } catch {}
        for (const p of set.photos || []) {
          const file = !p.file ? '' : path.isAbsolute(p.file) ? p.file : path.join(dir, p.file);
          if (!p.file || !fs.existsSync(file)) { p._missingFile = true; continue; }
          if (sharp) { try { const m = await sharp(file).metadata(); p.width = m.width; p.height = m.height; } catch {} }
        }
      }
      const r = checkPhotos(set, model ? readJSON(model) : null);
      const missingFiles = (set.photos || []).filter((p) => p._missingFile).map((p) => p.id);
      if (missingFiles.length) r.warnings.push({ code: 'file', msg: `找不到照片文件：${missingFiles.join(', ')}` });
      if (preset || bomData) {
        const tier = checkPhotoTier(set, dir || null, { preset: preset || 'full-orbit', bom: bomData });
        r.preset = tier.preset;
        r.tier = tier;
        if (bomData) {
          const filteredCatalog = filterCatalogByBom(cat, bomData);
          const filteredPartIds = Object.keys(filteredCatalog.parts || {});
          r.bomCatalog = {
            partCount: filteredPartIds.length,
            partIds: filteredPartIds,
          };
        }
        if (preset && preset !== 'full-orbit') {
          r.complete = tier.ok && !missingFiles.length;
          r.missing = tier.missingSlots;
          r.have = tier.haveSlots;
          r.recommendedNext = tier.recommendedNext;
          for (const w of tier.warnings || []) r.warnings.push(w);
        } else if (preset === 'full-orbit' && tier.warnings?.length) {
          for (const w of tier.warnings) r.warnings.push(w);
        }
      }
      if (Boolean(flag('mask-preflight'))) {
        const pf = await preflightPhotoMasks(set, { dir: dir || null });
        r.maskPreflight = {
          ok: pf.ok,
          ...pf.summary,
          photos: pf.photos,
          warnings: pf.warnings,
        };
        for (const w of pf.warnings || []) r.warnings.push(w);
      }
      out(r); process.exit(r.complete ? 0 : 1);
    }
    case 'photo-plan': {
      const model = flag('model'); const m = model ? readJSON(model) : null;
      const plan = PHOTO_SLOTS.map((s) => ({ slot: s.id, group: s.group, hint: s.hint }));
      for (const mech of m?.mechanisms || []) {
        plan.push({ slot: `mech-${mech.id}-open`, group: `可开合 · ${mech.label || mech.id}`, hint: '完全打开状态，至少 2 个不同角度' });
        plan.push({ slot: `mech-${mech.id}-interior`, group: `可开合 · ${mech.label || mech.id}`, hint: '打开后露出的内部' });
        if (mech.type === 'removable') plan.push({ slot: `mech-${mech.id}-module`, group: `可开合 · ${mech.label || mech.id}`, hint: '取下的部件单独拍顶面和底面' });
      }
      out({ ok: true, count: plan.length, plan, spec: 'docs/拍摄规范.md' }); break;
    }
    case 'plan': {
      const m = readJSON(args[0] || fail('缺少模型文件')), plan = stepPlan(m);
      out({ ok: true, steps: plan.steps.map((st, i) => ({ index: i + 1, n: st.n, title: st.title, parts: st.parts.length, sub: st.sub, attach: st.attach })),
        subassemblies: [...plan.subs.values()].map((x) => ({ id: x.id, label: x.label, attachStep: x.attachStep, parts: x.parts.length, steps: x.steps })) }); break;
    }
    case 'extract-plan': {
      const modelFile = flag('from-model') || args.find((a) => !a.startsWith('-'));
      if (!modelFile) fail('缺少模型文件：extract-plan --from-model <model.brick.json>');
      const pagesFile = flag('from-pages');
      const bomFile = flag('bom');
      const assignFile = flag('assign');
      const posesFile = flag('poses');
      const pageMapFile = flag('page-map');
      const plan = extractPlan({
        model: readJSON(modelFile), modelFile,
        manifest: pagesFile ? readJSON(pagesFile) : null, manifestFile: pagesFile || null,
        bom: bomFile ? readJSON(bomFile) : null, bomFile: bomFile || null,
        assign: assignFile ? readJSON(assignFile) : null,
        poses: posesFile ? readJSON(posesFile) : null,
        pageMap: pageMapFile ? readJSON(pageMapFile) : null,
      });
      const o = flag('o') || String(modelFile).replace(/(\.brick)?\.json$/i, '') + '.plan.json';
      fs.mkdirSync(path.dirname(path.resolve(o)), { recursive: true });
      fs.writeFileSync(o, JSON.stringify(plan, null, 2) + '\n');
      const stepsTotal = plan.steps.reduce((a, s) => a + s.parts.reduce((b, p) => b + p.qty, 0), 0);
      const subsTotal = plan.submodels.reduce((a, s) => a + s.bom.reduce((b, p) => b + p.qty, 0), 0);
      out({ ok: true, file: o, stats: {
        steps: plan.steps.length, stepsTotalParts: stepsTotal,
        submodels: plan.submodels.length, submodelsTotalParts: subsTotal,
        pages: plan.manual?.pages ?? null, pageMethod: plan.pageMapping.method,
        measuredPages: plan.steps.filter((s) => s.pageConfidence === 'measured').length,
        assumedPages: plan.steps.filter((s) => s.pageConfidence !== 'measured').length,
        measuredPoses: plan.steps.filter((s) => s.poseConfidence === 'measured').length,
      }, submodels: plan.submodels.map((s) => ({ id: s.id, steps: s.steps, attachStep: s.attachStep, parts: s.bom.reduce((a, p) => a + p.qty, 0), kinds: s.bom.length })),
        assumptions: plan.assumptions, notes: plan.notes }); break;
    }
    case 'check-plan': {
      const f = args[0] || fail('缺少计划文件：check-plan <plan.json>');
      const bomFile = flag('bom'); const modelFile = flag('model');
      const r = checkPlan(readJSON(f), {
        ...(bomFile ? { bom: readJSON(bomFile), bomFile } : {}),
        ...(modelFile ? { model: readJSON(modelFile) } : {}),
        planFile: f,
      });
      out(r); process.exit(r.ok ? 0 : 1);
    }
    case 'catalog': {
      const all = flag('all');
      const hasConnectors = Boolean(flag('has-connectors'));
      const hasClips = Boolean(flag('has-clips'));
      const hasBars = Boolean(flag('has-bars'));
      const hasSideStuds = Boolean(flag('has-side-studs'));
      const hasPins = Boolean(flag('has-pins'));
      const hasHoles = Boolean(flag('has-holes'));
      const hasBalls = Boolean(flag('has-balls'));
      const hasSockets = Boolean(flag('has-sockets'));
      const q = args.filter((a) => !a.startsWith('--')).join(' ').trim();
      const scope = flag('scope');
      const { rows: initialRows, meta } = searchCatalogParts({
        curated: cat.curated,
        merged: cat.parts,
        query: q,
        all,
        scope: scope && scope !== true ? String(scope) : null,
        filters: {
          hasConnectors,
          hasClips,
          hasBars,
          hasSideStuds,
          hasPins,
          hasHoles,
          hasBalls,
          hasSockets,
        },
      });
      const list = initialRows;
      out({
        ok: true,
        count: list.length,
        parts: list,
        source: meta.source,
        scope: meta.scope,
        exactCount: meta.exactCount,
        aliasCount: meta.aliasCount,
        alternativeCount: meta.alternativeCount,
        relatedCount: meta.relatedCount,
        ...(meta.notes ? { notes: meta.notes } : {}),
        ...(meta.recommendation ? { recommendation: meta.recommendation } : {}),
        ...(meta.provenance ? { provenance: meta.provenance } : {}),
        ...(meta.metadataVersion ? { metadataVersion: meta.metadataVersion } : {}),
        ...(hasConnectors ? { filters: { hasConnectors: true, semantics: 'engine-modeled-connectors' } } : {}),
      }); break;
    }
    case 'catalog-fetch': {
      const full = !!flag('full'); const force = !!flag('force');
      const dir = path.resolve(ROOT, flag('dir', full ? 'catalog/ldraw-full' : 'catalog/ldraw'));
      const mirror = flag('mirror');
      const r = full
        ? await installFullLDrawLibrary({ outDir: dir, mirror, log: (m) => process.stderr.write(m + '\n') })
        : await fetchLDrawLibrary({ outDir: dir, ids: Object.keys(cat.curated || cat.parts), force, mirror, log: (m) => process.stderr.write(m + '\n') });
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(r, null, 2));
      if (full) {
        out({ ok: true, mode: 'full', license: r.license, base: r.source, mirror: r.mirror,
          parts: r.counts.parts, primitives: r.counts.primitives, files: Object.keys(r.files).length,
          manifest: path.join(dir, 'manifest.json') });
      } else {
        out({ ok: r.errors.length === 0, license: r.license, base: r.source, fetchedAt: r.fetchedAt,
          parts: Object.keys(r.parts).length, files: Object.keys(r.files).length,
          missing: Object.keys(r.missing), errors: r.errors, manifest: path.join(dir, 'manifest.json') });
        process.exit(r.errors.length ? 1 : 0);
      }
      break;
    }
    case 'catalog-verify': {
      const dir = path.resolve(ROOT, flag('dir', 'catalog/ldraw'));
      // catalog/ldraw 优先；catalog/ldraw-full（--full 整库镜像）作为二级解析源
      const fullDir = path.resolve(ROOT, 'catalog/ldraw-full');
      const roots = [dir, ...(fs.existsSync(fullDir) ? [fullDir] : [])];
      const cache = new Map();
      const readLib = (raw) => {
        const key = String(raw).toLowerCase().replace(/\\/g, '/');
        if (cache.has(key)) return cache.get(key);
        for (const lp of refCandidates(raw)) {
          for (const root of roots) {
            const f = safeJoin(root, lp);
            if (f && fs.existsSync(f)) {
              const t = fs.readFileSync(f, 'utf8');
              cache.set(key, t);
              return t;
            }
          }
        }
        cache.set(key, null);
        return null;
      };
      const manifest = fs.existsSync(path.join(dir, 'manifest.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) : null;
      // 这些类别的零件官方几何天然超出网格占位（夹口/把柄/垂片/销孔/门叶 / 人仔圆润异形件 /
      // 组合件），高度差不构成目录定义错误。
      //
      // 人仔类为何在此（2026-11 P16 落盘时补）：verifyPart 用 `size×20 / h×8` 的**严格矩形**
      // 期望去比官方包围盒，而人仔件按人仔系统的标准接口（胯孔 ±0.5 格、颈柱、帽孔）取整网格，
      // 几何本体却是圆润异形的 —— 人头直径 26 LDU 本质上装不进 1 格（20 LDU），躯干双臂外伸
      // 使 X 比 3 格宽 2.3 LDU，帽檐外挑使 Z 比 2 格宽 3 LDU。这类差异是**网格占位口径**，
      // 与 hinge/technic/bracket 同性质，不是写错。判定仍会输出 protrudes/smaller 供人工核对，
      // 只是不再计入 hardErrors（`--strict-auto` 也不改变这一条：它是分类级豁免，不是自动件豁免）。
      //
      // 「真实高度非整片、h 取其天花板」的件同理（`complex` 标记，2026-11 P16）：
      // 73081 方向盘台实测总高 46.72 LDU = 5.84 片，目录写 h=6 是为了让它占满 6 片层高
      // （方向盘必须与上层座舱件同层），差 1.3 LDU 是取整方向，不是写错。h 改成 5.84 会
      // 让 at.y 落在半片、破坏整数层对齐。这类件用 `complex: true` 显式标记，语义是
      // 「本件几何含跨层/组合结构，h 为层高占位而非实测总高」。
      const featureKind = (def) => ['hinge', 'technic', 'bracket'].includes(def.category)
        || def.kind === 'door' || def.kind === 'minifig' || def.category === 'minifig'
        || def.complex === true;
      // 自动提取件（parts-ldraw.json）的 h 由官方包围盒反推，本身不是手写定义，所以只对精选目录
      // 强制硬冲突；自动件报出来供参考（--strict-auto 可把它们一并当硬错误）。
      const curated = cat.curated || {};
      const strictAuto = flag('strict-auto', false) === true;
      const rows = [], missing = [];
      for (const [id, def] of Object.entries(cat.parts)) {
        const official = OFFICIAL_ALIASES[id] || id;
        const text = readLib(`${official}.dat`); const box = text && bboxFromText(text, readLib);
        if (!box) { missing.push(id); continue; }
        // 官方侧凸点：parts-ldraw.json 已从 .dat 实测过，优先复用其 sideStuds，避免重复解析
        const officialSideStuds = cat.ext?.[id]?.sideStuds || [];
        const v = verifyPart(def, box, { officialSideStuds });
        const handWritten = Object.hasOwn(curated, id);
        const enforced = handWritten || strictAuto;
        const featureExplained = !v.ok && featureKind(def) && !v.flags.some((f) => f.startsWith('side-'));
        const ok = enforced ? (v.ok || featureExplained) : true;
        rows.push({
          id, ...(official !== id ? { officialId: official, alias: true } : {}), zh: def.zh,
          officialDesc: manifest?.parts?.[id]?.desc || undefined, status: v.status, flags: v.flags,
          handWritten: handWritten || undefined,
          featureExplained: featureExplained || undefined,
          expected: v.expected, measured: v.measured, ok,
          ...(v.sideStuds ? { sideStuds: v.sideStuds } : {}),
        });
      }
      const byStatus = {};
      for (const r of rows) byStatus[r.status] = (byStatus[r.status] || 0) + 1;
      const hardRows = rows.filter((r) => !r.ok);
      const summary = { total: Object.keys(cat.parts).length, verified: rows.length, missing: missing.length, byStatus,
        featureExplained: rows.filter((r) => r.featureExplained).map((r) => r.id),
        hardErrors: hardRows.map((r) => r.id),
        hardErrorsHandWritten: hardRows.filter((r) => r.handWritten).map((r) => r.id) };
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'verification.json'), JSON.stringify({
        generatedAt: new Date().toISOString(),
        governedBy: { curatedParts: Object.keys(curated).length, strictAuto },
        note: 'status 说明见 src/ldraw/ldraw.js verifyPart：height-error / side-face-mismatch / side-count-mismatch / side-faces-missing 是目录手写定义与官方几何的硬冲突（精选目录一律 ok=false）；stud-offset = 官方几何含顶部凸点 +4 LDU；round-profile = 圆盘件（wheel）的 h 是外径取整片数、官方 bbox 是轴向厚度，属口径差异而非写错；protrudes/smaller = 实体超出/小于网格占位（信息性）。自动提取件的 h 由包围盒反推，默认不计硬错误。',
        summary, missing, results: rows,
      }, null, 2));
      out({ ok: !summary.hardErrors.length && !missing.length, ...summary, hardErrorDetails: hardRows, missingParts: missing, report: path.join(dir, 'verification.json') });
      process.exit(summary.hardErrors.length || missing.length ? 1 : 0);
    }
    case 'catalog-audit': {
      const outFile = path.resolve(ROOT, flag('out', 'catalog/audit-full.json'));
      const sample = Number(flag('sample', 100));
      const seed = Number(flag('seed', 20261025));
      const budgetMin = Number(flag('budget-min', 30));
      const noRender = !!flag('no-render');
      const dir = path.resolve(ROOT, flag('dir', 'catalog/ldraw'));
      const fullDir = path.resolve(ROOT, 'catalog/ldraw-full');
      const roots = [dir, ...(fs.existsSync(fullDir) ? [fullDir] : [])];
      const cache = new Map();
      const readLib = (raw) => {
        const key = String(raw).toLowerCase();
        if (cache.has(key)) return cache.get(key);
        let t = null;
        for (const lp of refCandidates(key)) { for (const root of roots) { const f = safeJoin(root, lp); if (f && fs.existsSync(f)) { t = fs.readFileSync(f, 'utf8'); break; } } if (t) break; }
        cache.set(key, t);
        return t;
      };
      // 渲染冒烟：单个浏览器实例复用批量渲染（复用 render 命令的 shot 协议，纯字节数阈值判全白）
      let renderFn = null;
      if (!noRender) {
        renderFn = async (model) => {
          if (!auditRenderContext) await initAuditRender();
          const { page } = auditRenderContext;
          const errs = [];
          const onErr = (e) => errs.push(`pageerror: ${e.message}`);
          const onReqFail = (req) => errs.push(`requestfailed: ${req.url()} (${req.failure()?.errorText || 'failed'})`);
          const onRes = (res) => { if (res.status() >= 400) errs.push(`http ${res.status()}: ${res.url()}`); };
          page.on('pageerror', onErr);
          page.on('requestfailed', onReqFail);
          page.on('response', onRes);
          try {
            fs.writeFileSync(auditTmpHtml, embed(model));
            await page.goto(pathToFileURL(auditTmpHtml).href + '#shot=1&w=400&h=400');
            try {
              await page.waitForFunction(() => window.__shotReady === true, null, { timeout: 30000 });
            } catch (waitErr) {
              const details = errs.length ? `; 页面/资源错误: ${errs.join(' | ')}` : '';
              throw new Error(`catalog-audit 等待画面就绪超时/失败 (${waitErr.message})${details}`);
            }
            const buf = await page.locator('#c').screenshot();
            if (errs.length) throw new Error(errs.join(' | '));
            return { bytes: buf.length };
          } finally {
            page.off('pageerror', onErr);
            page.off('requestfailed', onReqFail);
            page.off('response', onRes);
          }
        };
      }
      let auditRenderContext = null, auditTmpHtml = null, auditTmpDir = null;
      async function initAuditRender() {
        const browser = await launchBrowser();
        const page = await browser.newPage({ viewport: { width: 400, height: 400 }, deviceScaleFactor: 1 });
        auditTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-audit-'));
        auditTmpHtml = path.join(auditTmpDir, 'a.html');
        auditRenderContext = { browser, page, close: () => browser.close() };
        return auditRenderContext;
      }
      const { auditCatalog } = await import('../src/core/catalog-audit.mjs');
      try {
        const report = await auditCatalog({
          cat, readLib, renderFn, sample, seed, budgetMs: budgetMin * 60 * 1000,
          log: (m) => process.stderr.write(m + '\n'),
        });
        const { summary, results } = report;
        // 目录接口冲突：精选目录与扩展目录对同一个件的同名连接器字段给出不同答案时列出。
        // 过去这类覆盖是静默的（`{...ext, ...curated}`），「已知硬冲突」因此长期没被发现。
        const interfaceConflicts = catalogInterfaceConflicts(ext, curated);
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        fs.writeFileSync(outFile, JSON.stringify({
          generatedAt: new Date().toISOString(),
          command: `brickkit catalog-audit --out ${path.relative(ROOT, outFile)}`,
          note: '四条机查 + 渲染冒烟的口径见 src/core/catalog-audit.mjs 文件头。checks.geometry=null 表示官方库缺 .dat（计入 checks.geometry.missing，不算失败）；checks.render 仅抽样件有值。interfaceConflicts 列出自精选/扩展两套目录同名连接器字段的冲突（不阻断审计，是报告数据）。',
          summary: { ...summary, interfaceConflicts: interfaceConflicts.length },
          interfaceConflicts, results,
        }, null, 1));
        process.stdout.write(JSON.stringify({ ...summary, interfaceConflicts: interfaceConflicts.length }) + '\n');   // 顶部一行汇总 JSON，供下游解析
        out({ ok: summary.ok, ...summary, interfaceConflicts: interfaceConflicts.length, file: outFile, reportFile: outFile });
        // 审计成功完成即退出 0：逐件 pass/fail 是报告数据（汇总 ok 字段可见），不是命令失败；
        // 命令自身出错走 fail()（退出 2）。检查口径不变，不因失败件降级退出码语义。
        process.exitCode = 0;
        break;
      } catch (e) {
        if (auditRenderContext) await auditRenderContext.close().catch(() => {});
        if (auditTmpDir) fs.rmSync(auditTmpDir, { recursive: true, force: true });
        fail(e.message);
      } finally {
        if (auditRenderContext) await auditRenderContext.close().catch(() => {});
        if (auditTmpDir) fs.rmSync(auditTmpDir, { recursive: true, force: true });
      }
    }
    case 'studs': {
      const m = readJSON(args[0] || fail('缺少模型文件')), target = args[1];
      const mCat = catForModel(m);
      const parts = (m.parts || []).filter((p) => !target || p.id === target);
      if (!parts.length) fail(target ? `找不到零件 ${target}` : '模型中没有零件');
      const items = parts.map((p) => {
        const def = mCat.parts[p.part] || fail(`未知零件 ${p.part}`);
        const conn = partConnectors(p, def);
        return { id: p.id, part: p.part, zh: def.zh, at: p.at, rot: p.rot || 0, up: p.up || '+y', snot: p.snot || 0, boxes: partBoxes(p, def), studs: conn.studs, receptors: conn.receptors };
      });
      out({ ok: true, count: items.length, parts: items }); break;
    }
    case 'snap': {
      const m = readJSON(args[0] || fail('缺少模型文件'));
      const mCat = catForModel(m);
      const pid = flag('parent') || fail('缺少 --parent <父零件id>');
      const sRaw = flag('stud', 0), rRaw = flag('rot', 0), recRaw = flag('receptor', 0);
      for (const [k, v] of [['stud', sRaw], ['rot', rRaw], ['receptor', recRaw]]) if (v === true) fail(`--${k} 需要一个数值参数（当前只写了旗标名）`);
      const sIdx = Number(sRaw), rot = Number(rRaw), rIdx = Number(recRaw);
      const cPart = String(flag('part') || fail('缺少 --part <子零件编号>'));
      const upFlag = flag('up');
      const under = Boolean(flag('under'));
      const parent = (m.parts || []).find((p) => p.id === pid) || fail(`找不到父零件 ${pid}`);
      const pDef = mCat.parts[parent.part] || fail(`未知父零件 ${parent.part}`);
      const cDef = mCat.parts[cPart] || fail(`未知子零件 ${cPart}`);
      const frame = flag('connector-frame');
      if (frame !== undefined && frame !== 'ldraw') fail('--connector-frame 只支持 ldraw');
      const along = flag('along');
      if (along !== undefined && (along === true || !Number.isFinite(Number(along)))) fail('--along 需要沿杆偏移格数');
      const snapped = snapPart(parent, pDef, sIdx, { part: cPart, rot, ...(frame ? {connectorFrame:frame} : {}), ...(upFlag ? { up: upFlag } : {}) }, cDef, rIdx, { under, ...(along === undefined ? {} : {along:Number(along)}) });
      out({ ok: true, parent: pid, studIndex: sIdx, receptorIndex: rIdx, ...(under ? { under: true } : {}), placement: { ...snapped, mount: pid } }); break;
    }
    case 'colors': out({ ok: true, colors: cat.colors }); break;
    case 'bom': {
      const m = readJSON(args[0] || fail('缺少模型文件')); const step = flag('step');
      const rows = bom(m, cat, (p) => !step || p.step === +step).map((r) => ({ part: r.part, zh: r.def?.zh, color: r.color, colorZh: r.col?.zh, qty: r.qty }));
      out({ ok: true, total: rows.reduce((a, r) => a + r.qty, 0), rows }); break;
    }
    case 'ldraw':
    case 'export-ldraw': {
      // 姿态件必须在导出时内联派生 .dat 段（docs/60239-single-pass-export-coherence.md §4.2）：
      // toLDraw 本身不读盘，缺派生件时它只会写站姿引用——那会「产物齐全但姿态错」。
      // 因此走 toLDrawWithPose：缺派生件 → 显式失败（退出 2），绝不回退成站姿假成功。
      const f = args[0] || fail('缺少模型文件');
      const m = readJSON(f);
      const r = toLDrawWithPose(m, catForModel(m), { toLDraw });
      if (!r.ok) {
        out({ ok: false, error: r.reason, poseGaps: r.missing ?? [], note: '模型含非站姿件但缺少派生 .dat：拒绝导出站姿假成功' });
        process.exit(2);
      }
      // 扩展名必须与**真实产出内容**一致：r.format 已按「有子组件或有派生段」判定 MPD。
      const ext = r.format === 'mpd' ? '.mpd' : '.ldr';
      const o = flag('o') || f.replace(/(\.brick)?\.json$/, '') + ext;
      fs.mkdirSync(path.dirname(path.resolve(o)), { recursive: true });
      fs.writeFileSync(o, r.text);
      out({ ok: true, file: o, format: r.format, poseSubfiles: r.poseSubfiles ?? [], posed: r.posed ?? [] });
      break;
    }
    case 'export':
    case 'viewer': {
      const f = args[0] || fail('缺少模型文件'); const o = flag('o') || f.replace(/(\.brick)?\.json$/, '') + '.viewer.html';
      const model = instructionExport(readJSON(f));
      const geom = String(flag('geom', 'ldraw'));
      if (geom !== 'param' && geom !== 'ldraw') fail(`--geom 只能是 ldraw / param，收到 ${geom}`);
      const baked = geom === 'ldraw' ? bakeFor(model) : null;
      fs.mkdirSync(path.dirname(path.resolve(o)), { recursive: true });
      fs.writeFileSync(o, embed(model, baked, geom));
      out({ ok: true, command: cmd, file: o, geom, ...(baked ? { ldraw: baked.parts, geomAssets: baked.geomAssets || 0, noDat: baked.noDat.length, triangles: baked.triangles } : {}) }); break;
    }
    case 'render': {
      const f = args[0] || fail('缺少模型文件'); const o = flag('o') || fail('缺少 -o 输出图片');
      const geom = String(flag('geom', 'ldraw'));
      if (geom !== 'param' && geom !== 'ldraw') fail(`--geom 只能是 ldraw / param，收到 ${geom}`);
      const model = readJSON(f);
      const preset = flag('preset');
      if (preset !== undefined && preset !== false) {
        const presetStr = String(preset);
        if (!['six-view', 'turntable', 'isometric'].includes(presetStr)) {
          fail(`--preset 只能是 six-view / turntable / isometric，收到 ${presetStr}`);
        }
        const res = await renderModelViews(model, catForModel(model), {
          preset: presetStr,
          ...(flag('w') ? { width: +flag('w') } : {}),
          ...(flag('h') ? { height: +flag('h') } : {}),
          geom,
          noBrowser: Boolean(flag('no-browser')),
          mech: flag('mech') && flag('mech') !== true ? flag('mech') : null,
          outPath: o,
        });
        out({
          ok: true,
          file: o,
          preset: res.preset,
          method: res.method,
          width: res.width,
          height: res.height,
          views: Array.isArray(res.views) ? res.views.length : 0,
        });
        break;
      }
      const q = new URLSearchParams({ shot: '1' });
      for (const k of ['az', 'el', 'step', 'explode', 'emode', 'mech', 'w', 'h', 'zoom', 'sel']) { const v = flag(k); if (v !== undefined && v !== true) q.set(k, v); }
      if (flag('status')) q.set('status', '1');
      const showStuds = Boolean(flag('show-studs'));
      const filterPartsRaw = flag('filter-parts');
      const filterParts = typeof filterPartsRaw === 'string' ? new Set(filterPartsRaw.split(',').map((s) => s.trim()).filter(Boolean)) : null;
      let baked = null;
      if (geom === 'ldraw') {
        baked = bakeFor(model);
        if (!baked) fail('LDraw 镜像中找不到任何零件 .dat（检查 catalog/ldraw-full 或 catalog/ldraw 是否存在）');
        q.set('geom', 'ldraw');
      }
      const openStuds = showStuds ? computeOpenStuds(model, q.has('step') ? +q.get('step') : null, filterParts) : null;
      const stat = await render(model, q, o, baked, openStuds);
      out({ ok: true, file: o, geom, ...(showStuds ? { openStuds: openStuds.length } : {}), ...(stat ? { ldraw: stat.ldraw, fallback: stat.fallback, fallbackKeys: stat.fallbackKeys, notes: stat.notes, noDat: stat.noDat, triangles: stat.triangles } : {}) }); break;
    }
    case 'diff': {
      if (parsedCli.flags.has('low-contrast-mask')) {
        fail('diff 不支持 --low-contrast-mask；此选项用于 scaffold 或 convert-diagnose。对账请用 --white-rescue，或修正照片清单中的 subject 主体框。');
      }
      const f = args[0] || fail('缺少模型文件');
      const photos = flag('photos') || fail('缺少 --photos <photos.json>');
      const dir = flag('dir') || fail('缺少 --dir <照片目录>');
      const photo = flag('photo');
      const outDir = flag('out-dir', 'out/diff');
      const mode = flag('mode', 'joint');
      if (!['joint', 'sweep', 'fixed'].includes(mode)) fail(`--mode 只能是 joint / sweep / fixed，收到 ${mode}`);
      const wRaw = flag('w', 640), w = Number(wRaw);
      if (!Number.isFinite(w) || w < 64 || w > 4096) fail(`--w 必须是 64~4096 的数字，收到 ${wRaw}`);
      const geom = String(flag('geom', 'ldraw'));
      if (geom !== 'ldraw' && geom !== 'param') fail(`--geom 只能是 ldraw / param，收到 ${geom}`);
      const noBrowser = Boolean(flag('no-browser', false));
      const projection = String(flag('projection', 'ortho'));
      if (projection !== 'ortho' && projection !== 'perspective') fail(`--projection 只能是 ortho / perspective，收到 ${projection}`);
      const fovFlag = flag('fov');
      let fov;
      if (fovFlag !== undefined && fovFlag !== false) {
        if (fovFlag === true) fail('--fov 需要数值或 exif');
        if (String(fovFlag).toLowerCase() === 'exif') {
          fov = 'exif';
        } else {
          fov = Number(fovFlag);
          if (!Number.isFinite(fov) || fov <= 0 || fov >= 179) fail(`--fov 必须是 (0, 179) 之间的数字或 exif，收到 ${fovFlag}`);
        }
      }
      const includeMechanismStates = Boolean(flag('include-mechanisms', false));
      const includeModules = Boolean(flag('include-modules', false));
      const whiteRescue = Boolean(flag('white-rescue', false));
      const whiteBalance = flag('no-white-balance') ? false : (flag('white-balance') ? true : undefined);
      // --roll：锁死滚转角（0/90/180/270），跳过四向择优。用于"同一模型只换角度"的定角实验；
      // 不锁时 fixed 模式会在 4 个滚转角里挑最高分，两个不同角度的格子可能各自挑到同一个角。
      const rollRaw = flag('roll');
      let roll;
      if (rollRaw !== undefined && rollRaw !== false) {
        roll = Number(rollRaw);
        if (!Number.isFinite(roll) || Math.abs(roll / 90 - Math.round(roll / 90)) > 1e-9) fail(`--roll 必须是 90 的整数倍（0/90/180/270），收到 ${rollRaw}`);
      }
      // --handoff-anchors "nose:p079+p081;tail:p080+p082"：把指定零件组的可见像素质心写进
      // row.maskHandoff.anchors（与交接掩膜同姿态、同滚转）。只做留证，不参与打分。
      const anchorsRaw = flag('handoff-anchors');
      let handoffAnchors;
      if (anchorsRaw !== undefined && anchorsRaw !== false) {
        handoffAnchors = String(anchorsRaw).split(';').map((s) => s.trim()).filter(Boolean).map((item) => {
          const [name, partsRaw] = item.split(':');
          const parts = String(partsRaw || '').split('+').map((s) => s.trim()).filter(Boolean);
          if (!name || !parts.length) fail(`--handoff-anchors 格式应为 name:part+part;name:part…，收到 ${item}`);
          return { name: name.trim(), parts };
        });
      }
      const report = await runDiff(readJSON(f), cat, readJSON(photos), dir, {
        outDir, width: w, height: w, mode, geom, photo, noBrowser,
        projection,
        ...(fov !== undefined ? { fov } : {}),
        ...(roll !== undefined ? { roll } : {}),
        ...(handoffAnchors ? { handoffAnchors } : {}),
        includeMechanismStates,
        includeModules,
        ...(whiteRescue ? { whiteRescue: true } : {}),
        ...(whiteBalance !== undefined ? { whiteBalance } : {}),
      });
      const skipped = [...(report.skipped || []), ...report.photos.filter((r) => r.error).map((r) => ({ id: r.id, file: r.file, reason: r.error }))];
      const gatePassed = report.structuralGate ? report.structuralGate.passed : true;
      const pass = report.overall.score >= 0.6 && gatePassed;   // 0.6 总分门槛 + 单视角拓扑/结构门禁：任一视角致命失配即退出 1
      // ── 降级视角证据审计（Phase 16 包 B）───────────────────────────────────
      // `structuralGate` 只审 `!degraded` 的视角（这是对的：椭圆保底掩膜的 IoU 不能当真轮廓定罪）。
      // 副作用是「关键视角一旦降级就从门禁里整段消失」，于是 diff 可以在关键视角根本没量到时退出 0。
      // 这里把这份豁免**显式记账**：默认只旁挂 `degradedAudit`（退出码语义逐字不变，
      // 既有调用方与历史测试零影响），`--strict-degraded` 才把它升级成失败。
      const degradedAudit = buildDegradedAudit(report.photos);
      const strictDegraded = Boolean(flag('strict-degraded', false));
      const blockedByDegraded = strictDegraded && degradedAudit.hasCriticalDegraded;
      const finalPass = pass && !blockedByDegraded;
      out({
        ok: finalPass, threshold: 0.6, mode, geom,
        ...(report.render ? { render: report.render } : {}),
        ...(mode === 'joint' ? { yawDelta: report.yawDelta } : {}),
        outDir, reportFile: path.join(outDir, 'report.json'),
        overall: report.overall, structuralGate: report.structuralGate,
        degradedAudit,
        ...(strictDegraded ? { strictDegraded: true } : {}),
        ...(blockedByDegraded ? { failedBy: 'degraded-critical-view' } : {}),
        skipped, photos: report.photos,
      });
      process.exit(finalPass ? 0 : 1);
    }
    case 'calibrate': {
      const f = args[0] || fail('缺少模型文件');
      const photos = flag('photos') || fail('缺少 --photos <photos.json>');
      const pid = flag('photo') || fail('缺少 --photo <照片id>');
      const dir = flag('dir') || fail('缺少 --dir <照片目录>');
      const noBrowser = Boolean(flag('no-browser', false));
      const p = (readJSON(photos).photos || []).find((x) => x.id === pid) || fail(`照片清单里没有 id 为 ${pid} 的照片`);
      const file = p.file && !path.isAbsolute(p.file) ? path.join(dir, p.file) : p.file;
      if (!p.file || !fs.existsSync(file)) fail(`找不到照片文件 ${p.file || '(空)'}`);
      const r = await calibratePhoto(readJSON(f), cat, file, { subject: p.subject ?? null, foregroundMask: p.foregroundMask ?? null, kind: p.kind, dir, noBrowser });
      const d = r.best ? Math.abs((r.best.az - (p.azimuth ?? 0)) % 360) : null;
      out({ ok: true, photo: pid, file: p.file, declared: { azimuth: p.azimuth, elevation: p.elevation },
        azDelta: d === null ? null : Math.min(d, 360 - d), best: r.best, top5: r.top, ...(r.render ? { render: r.render } : {}) });
      break;
    }
    case 'check-observations': {
      const f = args[0] || fail('缺少观察清单'); const m = flag('model') || fail('缺少 --model <model.brick.json>');
      const drFile = flag('diff-report');
      if (drFile === true) fail('--diff-report 缺少路径参数');
      let diffReport = null;
      if (drFile !== undefined && drFile !== false) {
        const drStr = String(drFile);
        if (!drStr || !fs.existsSync(drStr)) fail(`找不到 --diff-report 文件：${drStr}`);
        diffReport = readJSON(drStr);
      }
      const r = checkObservations(readJSON(f), readJSON(m), cat, { diffReport });
      out(r); process.exit(r.ok ? 0 : 1);
    }
    case 'review-parts': {
      const RESULT_FORMAT = 'brickkit-part-review/1';

      if (flag('help')) {
        await writeJsonAndExit({
          ok: true,
          command: 'review-parts',
          usage: 'brickkit review-parts <model.brick.json> --photos <photos.json> --dir <照片根目录> [--observations <obs.json>] [--regions <regions.json>] [--parts-dir <自定义零件库目录>] [--max-trials 24] [--pretty]',
          args: {
            '<model.brick.json>': '必需：待复核的 brickbuild 模型文件',
            '--photos': '必需：照片清单 JSON',
            '--dir': '必需：照片根目录；对 detail/module/interior 原图做防逃逸路径检查与 SHA-256 字节校验',
            '--observations': '可选：观察清单 observations.json，参与局部证据审计',
            '--regions': '可选：人工标注的局部色块 JSON 数组 [{photoId, partId, rectNorm:[x,y,w,h]}]，坐标基于原图左上角归一化',
            '--parts-dir': '可选：模型专用零件库目录（与全库编号不得冲突），参与细节扫描与试换目录',
            '--max-trials': '可选：物理试换次数上限，整数 0..100，默认 24',
            '--pretty': '可选：美化 JSON 输出',
          },
          exitCodes: {
            0: '复核流程已完成（即使产生了待处理动作）',
            1: '输入、审计、文件完整性或核心模块错误（含 SHA-256 不匹配）',
            2: '用法错误（缺参数、路径不存在、参数格式错误）',
          },
          output: {
            format: RESULT_FORMAT,
            fields: ['ok', 'errors', 'warnings', 'stats', 'stages', 'actions', 'photos', 'parts', 'scan', 'physical', 'fileIntegrity', 'scopeAndLimitations'],
          },
          limitations: [
            '只做单零件局部照片细节估计，不外推整机外观、不做全局打分。',
            '物理假设只在隐藏的同姿态下试换，不是真实运动或受力仿真。',
            '被接受的假设仍是假设，不写回模型、不标记为 confirmed。',
            '未实际执行物理试换时以 noTrialsEvaluated 标记，不给出通过证据。',
            '关联/哈希/局部外观通过不等于三维几何确认；不改变 diff 或 validate 结论。',
            '不访问浏览器或网络，不写任何默认文件。',
          ],
          docs: 'docs/review-parts.md',
        }, 0);
      }

      const modelFile = args[0] || fail('缺少模型文件：review-parts <model.brick.json> --photos <photos.json> --dir <照片根目录>');
      const photosRaw = flag('photos');
      if (!photosRaw || photosRaw === true) fail('缺少 --photos <photos.json>');
      const photosFile = String(photosRaw);

      const dirRaw = flag('dir');
      if (!dirRaw || dirRaw === true) fail('缺少 --dir <照片根目录>');
      const dirStr = String(dirRaw);

      const obsRaw = flag('observations');
      if (obsRaw === true) fail('--observations 缺少路径参数');
      const obsFile = obsRaw ? String(obsRaw) : null;

      const regionsRaw = flag('regions');
      if (regionsRaw === true) fail('--regions 缺少路径参数');
      const regionsFile = regionsRaw ? String(regionsRaw) : null;

      const maxTrialsRaw = flag('max-trials', 24);
      const maxTrialsStr = String(maxTrialsRaw ?? '');
      const maxTrials = Number(maxTrialsRaw);
      if (maxTrialsRaw === true || maxTrialsStr.trim() === '' || !Number.isInteger(maxTrials) || maxTrials < 0 || maxTrials > 100) {
        fail('--max-trials 必须是 0..100 的整数（默认 24）');
      }

      if (!fs.existsSync(modelFile)) fail(`找不到模型文件：${modelFile}`);
      if (!fs.existsSync(photosFile)) fail(`找不到照片清单文件：${photosFile}`);
      if (obsFile && !fs.existsSync(obsFile)) fail(`找不到 --observations 文件：${obsFile}`);
      if (regionsFile && !fs.existsSync(regionsFile)) fail(`找不到 --regions 文件：${regionsFile}`);
      if (!fs.existsSync(dirStr) || !fs.statSync(dirStr).isDirectory()) {
        fail(`--dir 指向的照片目录不存在或不是目录：${dirStr}`);
      }

      const model = readJSON(modelFile);
      const photoSet = readJSON(photosFile);
      const observations = obsFile ? readJSON(obsFile) : null;
      let regions = null;
      if (regionsFile) {
        regions = readJSON(regionsFile);
        if (!Array.isArray(regions)) fail(`--regions 文件必须是 JSON 数组（每项为 {photoId, partId, rectNorm:[x,y,w,h]}）：${regionsFile}`);
      }

      let runnerMod;
      try {
        runnerMod = await import('../src/core/photos/review-runner.js');
      } catch (e) {
        await writeJsonAndExit({
          format: RESULT_FORMAT, ok: false,
          errors: [{ code: 'review-runner-unavailable', stage: 'runner', msg: `review-parts 核心模块不可用：src/core/photos/review-runner.js 无法加载（${e.message}）` }],
          warnings: [], stats: {}, stages: { runner: { stage: 'runner', status: 'failed', ok: false, errors: 1, warnings: 0 } },
        }, 1);
      }
      if (typeof runnerMod?.runPartReview !== 'function') {
        await writeJsonAndExit({
          format: RESULT_FORMAT, ok: false,
          errors: [{ code: 'review-runner-missing-export', stage: 'runner', msg: 'src/core/photos/review-runner.js 未导出 runPartReview' }],
          warnings: [], stats: {}, stages: { runner: { stage: 'runner', status: 'failed', ok: false, errors: 1, warnings: 0 } },
        }, 1);
      }

      let result;
      try {
        result = await runnerMod.runPartReview(model, photoSet, {
          dir: path.resolve(dirStr),
          catalog: cat,
          observations,
          regions,
          maxTrials,
        });
      } catch (e) {
        await writeJsonAndExit({
          format: RESULT_FORMAT,
          ok: false,
          errors: [{ code: 'review-runner-error', stage: 'runner', msg: `复核执行失败：${e?.message || e}` }],
          warnings: [], stats: { errors: 1, warnings: 0 },
          stages: { runner: { stage: 'runner', status: 'failed', ok: false, errors: 1, warnings: 0 } },
          actions: [], photos: [], parts: [], scan: { status: 'skipped' }, physical: { status: 'skipped' },
        }, 1);
      }
      await writeJsonAndExit(result, result && result.ok === true ? 0 : 1);
    }
    case 'localize-parts': {
      const RESULT_FORMAT = 'brickkit-part-locations/1';
      if (flag('help')) {
        await writeJsonAndExit({
          ok: true,
          command: 'localize-parts',
          usage: 'brickkit localize-parts <model.brick.json> --photos <photos.json> --dir <照片根目录> [--mask-dir <掩膜根目录>] [--parts-dir <自定义零件库目录>] [--pretty]',
          args: {
            '<model.brick.json>': '必需：待定位的 brickbuild 模型文件',
            '--photos': '必需：照片清单 JSON（整机 exterior/top/bottom 条目）',
            '--dir': '必需：原图根目录；相对 file 只在此根内解析，并做词法与 realpath 防逃逸',
            '--mask-dir': '可选：外部掩膜根目录；掩膜可在该根或 --dir 内，绝对路径也必须在批准根内',
            '--parts-dir': '可选：模型专用零件库目录，沿用 CLI 既有目录合并逻辑',
            '--pretty': '可选：美化 JSON 输出',
          },
          exitCodes: {
            0: '定位流程完成且没有错误',
            1: '输入校验、帧准备、视角登记、可见零件观察或跨视角融合错误',
            2: '用法错误（缺参数、参数无值、未知参数）',
          },
          output: {
            format: RESULT_FORMAT,
            fields: ['format', 'modelSha256', 'ok', 'errors', 'warnings', 'stats', 'views', 'parts', 'actions', 'skipped', 'limitations'],
          },
          limitations: [
            '匹配位置只是投影假设，不是零件身份确认；不上传照片或模型。',
            '局部、说明书、非正常装配状态、降级掩膜与重复字节快照均跳过并给出原因。',
            '结果由视角登记、可见零件观察、跨视角融合三段本地组件顺序生成；任一段未通过即不宣称成功。',
            '不写回模型或照片清单，不改变 diff / validate 结论。',
          ],
          docs: 'docs/localize-parts.md',
        }, 0);
      }

      const modelFile = args[0] || fail('缺少模型文件：localize-parts <model.brick.json> --photos <photos.json> --dir <照片根目录>');
      const photosRaw = flag('photos');
      if (!photosRaw || photosRaw === true) fail('缺少 --photos <photos.json>');
      const dirRaw = flag('dir');
      if (!dirRaw || dirRaw === true) fail('缺少 --dir <照片根目录>');
      const maskRaw = flag('mask-dir');
      if (maskRaw === true) fail('--mask-dir 缺少路径参数');

      const reportError = (code, msg) => writeJsonAndExit({
        format: RESULT_FORMAT,
        ok: false,
        errors: [{ code, msg }],
        warnings: [],
        stats: {},
        views: [],
        parts: [],
        actions: [],
        skipped: [],
        limitations: ['本次未生成零件定位结果。'],
      }, 1);

      if (!fs.existsSync(modelFile) || !fs.statSync(modelFile).isFile()) await reportError('input-model-missing', '找不到模型文件或路径不是普通文件');
      if (!fs.existsSync(String(photosRaw)) || !fs.statSync(String(photosRaw)).isFile()) await reportError('input-photos-missing', '找不到照片清单或路径不是普通文件');
      if (!fs.existsSync(String(dirRaw)) || !fs.statSync(String(dirRaw)).isDirectory()) await reportError('input-dir-invalid', '--dir 指向的目录不存在或不是目录');
      if (maskRaw && (!fs.existsSync(String(maskRaw)) || !fs.statSync(String(maskRaw)).isDirectory())) await reportError('input-mask-dir-invalid', '--mask-dir 指向的目录不存在或不是目录');

      let model, photoSet, modelSha256;
      try {
        const { createHash } = await import('node:crypto');
        const modelBuf = fs.readFileSync(modelFile);
        modelSha256 = createHash('sha256').update(modelBuf).digest('hex');
        model = JSON.parse(modelBuf.toString('utf8'));
        photoSet = JSON.parse(fs.readFileSync(String(photosRaw), 'utf8'));
      } catch {
        await reportError('input-json-invalid', '模型或照片清单不是可读的 UTF-8 JSON');
        return;
      }

      let runner;
      try {
        runner = await import('../src/core/photos/localize-parts.js');
      } catch {
        await reportError('runner-unavailable', 'src/core/photos/localize-parts.js 无法加载');
        return;
      }
      if (typeof runner?.localizeParts !== 'function') {
        await reportError('runner-missing-export', 'localize-parts.js 未导出 localizeParts');
        return;
      }

      let result;
      try {
        result = await runner.localizeParts(model, photoSet, cat, {
          dir: path.resolve(String(dirRaw)),
          ...(maskRaw ? { maskDir: path.resolve(String(maskRaw)) } : {}),
          modelSha256,
        });
      } catch (e) {
        await reportError('localize-parts-failed', '定位流程执行失败（内部错误已阻止继续，未生成本地化结果）');
        return;
      }
      await writeJsonAndExit(result, result && result.ok === true ? 0 : 1);
      break;
    }
    case 'review-part-hypotheses': {
      const RESULT_FORMAT = 'brickkit-review-part-hypotheses/1';
      const skeleton = () => ({
        format: RESULT_FORMAT, ok: false, modelSha256: null,
        errors: [], warnings: [], stats: {},
        context: { summary: {}, views: [] },
        physical: { hypotheses: [], stats: { evaluated: 0, truncated: false }, blocked: [] },
        ranking: { decision: null, bestId: null, ranked: [] },
        retakes: { suggestions: [] },
        limitations: [
          '只生成人工复核草稿：零件候选、视觉排名与补拍建议都不确认零件身份，也不改变模型、照片或锁。',
          '本命令只读不写回；新鲜现场证据不足或任一阶段失败时失败关闭，不把草稿当验收。',
        ],
        applied: 0, identityAccepted: false,
      });
      const reportError = async (code, msg) => {
        const payload = skeleton();
        payload.errors = [{ code, msg }];
        await writeJsonAndExit(payload, 1);
      };
      if (flag('help')) {
        const payload = skeleton();
        payload.ok = true;
        await writeJsonAndExit({
          ...payload,
          command: 'review-part-hypotheses',
          usage: 'brickkit review-part-hypotheses <model.brick.json> --photos <photos.json> --dir <目录> (--part-id p1[,p2,p3] | --auto-targets) [--alternatives 3001,3020 单目标才可用] [--max-trials 24] [--max-retakes 3] [--mask-dir <掩膜根目录>] [--parts-dir <自定义零件库目录>] [--observations <obs.json>] [--regions <regions.json>] [--field-constraints <JSON 或 sidecar.json>] [--adaptive] [--fine-geometry] [--disambiguate] [--pretty]',
          args: {
            '<model.brick.json>': '必需：待复核的 brickbuild 模型文件',
            '--photos': '必需：照片清单 JSON；整机 exterior/top/bottom 条目用于新鲜现场登记',
            '--dir': '必需：本地原图根目录；相对路径只在此根内解析，并做防逃逸与 SHA-256 字节校验',
            '--part-id': '手工目标：1..3 个模型实例编号，逗号分隔；与 --auto-targets 互斥；未用 --auto-targets 时必需',
            '--alternatives': '可选：逗号分隔替代件号；仅在 --part-id 恰好一个实例时可用（与 --auto-targets 互斥）',
            '--auto-targets': '可选布尔开关：不显式指定实例，按整模轮廓几何误差自动定位最可疑的 1 个实例作为本次复核目标；与 --part-id 和 --alternatives 互斥；默认 maxTrials=24、maxRetakes=3，不消耗额外预算',
            '--adaptive': '可选布尔开关：把 adaptive:true 传给物理候选求解（自适应搜索，搜索统计透传在 physical.stats.adaptive）',
            '--fine-geometry': '可选布尔开关：额外动态加载精细几何证据并紧凑返回 report.fineGeometry；不提升原排名、不推翻物理门禁、不可用或超预算时如实标记',
            '--disambiguate': '可选布尔开关：显式启用候选消歧（隐含 fineGeometry:true 但不隐含 adaptive），在方盒并列/不可分/不足时用可靠精细证据收窄参考排序并返回 report.disambiguation；不确认身份、不写回、冲突或缺失时保守回退；适用手工与自动目标',
            '--max-trials': '可选：物理候选求解预算，整数 0..100，默认 24；0 表示不做试换',
            '--max-retakes': '可选：补拍建议预算，整数 0..5，默认 3；0 表示不生成补拍建议',
            '--mask-dir': '可选：外部掩膜根目录，沿用 suggest-corrections 的防逃逸与哈希校验',
            '--parts-dir': '可选：模型专用零件库目录，沿用 CLI 既有目录合并逻辑',
            '--observations': '可选：观察清单 JSON，参与新鲜复核与物理求解',
            '--regions': '可选：人工标注的局部色块 JSON 数组',
            '--field-constraints': '可选：brickkit-field-constraints/1 JSON 对象或 sidecar.json 路径；校验后传给物理求解',
            '--pretty': '可选：美化 JSON 输出',
          },
          exitCodes: {
            0: '流程完成；弃权、空候选或空建议也如实返回成功',
            1: '输入校验、阶段错误、协议错误或组件不可用',
            2: '用法错误（缺参数、参数无值或格式错误）',
          },
          output: { format: RESULT_FORMAT, fields: Object.keys(payload) },
          limitations: [
            '不确认零件身份，不自动改模型、零件状态、锁或照片清单，也不改 diff / validate 结论。',
            '阶段错误、证据不足、预算为零或排名并列时如实弃权；这些草稿不构成实物或模型验收。',
            '不上传照片或模型，不写回任何文件；报告不含原始帧、绝对路径或二进制缓冲。',
          ],
          docs: 'docs/review-part-hypotheses.md',
        }, 0);
      }

      const modelFile = args[0] || fail('缺少模型文件：review-part-hypotheses <model.brick.json> --photos <photos.json> --dir <目录> --part-id <实例>');
      const photosRaw = flag('photos');
      if (!photosRaw || photosRaw === true) fail('缺少 --photos <photos.json>');
      const dirRaw = flag('dir');
      if (!dirRaw || dirRaw === true) fail('缺少 --dir <照片根目录>');
      const autoTargets = flag('auto-targets') === true;
      const adaptive = flag('adaptive') === true;
      const fineGeometry = flag('fine-geometry') === true;
      const disambiguate = flag('disambiguate') === true;
      const partRaw = flag('part-id');
      const alternativesRaw = flag('alternatives');
      if (autoTargets) {
        if (partRaw !== undefined) fail('--auto-targets 与 --part-id 互斥：二者只能选其一');
        if (alternativesRaw !== undefined) fail('--auto-targets 与 --alternatives 互斥：自动目标不接收显式替代件');
      }
      let partIds = [];
      if (!autoTargets) {
        if (!partRaw || partRaw === true) fail('缺少 --part-id <实例>[,<实例>,<实例>]（或改用 --auto-targets）');
        partIds = String(partRaw).split(',').map((s) => s.trim());
        if (!partIds.length || partIds.length > 3 || partIds.some((s) => !s || !/^[\w-]+$/.test(s)) || new Set(partIds).size !== partIds.length) {
          fail('--part-id 必须是 1..3 个合法且不重复的实例编号，逗号分隔');
        }
      }
      const maskRaw = flag('mask-dir');
      if (maskRaw === true) fail('--mask-dir 缺少路径参数');
      const obsRaw = flag('observations');
      if (obsRaw === true) fail('--observations 缺少路径参数');
      const regionsRaw = flag('regions');
      if (regionsRaw === true) fail('--regions 缺少路径参数');
      if (alternativesRaw === true) fail('--alternatives 缺少零件号列表');
      if (alternativesRaw && partIds.length !== 1) fail('--alternatives 仅在 --part-id 恰好一个实例时可用');
      const fieldRaw = flag('field-constraints');
      if (fieldRaw === true) fail('--field-constraints 缺少 JSON 对象或声明文件路径');
      let fieldConstraints = null;
      if (fieldRaw !== undefined) {
        const prepared = parseFieldConstraintsArgument(fieldRaw);
        if (!prepared.ok) { await reportError(prepared.code, prepared.msg); return; }
        fieldConstraints = prepared.value;
      }

      const maxTrialsRaw = flag('max-trials', 24);
      const maxTrialsStr = String(maxTrialsRaw ?? '');
      const maxTrials = Number(maxTrialsRaw);
      if (maxTrialsRaw === true || maxTrialsStr.trim() === '' || !Number.isInteger(maxTrials) || maxTrials < 0 || maxTrials > 100) {
        fail('--max-trials 必须是 0..100 的整数（默认 24；0 表示不做试换）');
      }
      const maxRetakesRaw = flag('max-retakes', 3);
      const maxRetakesStr = String(maxRetakesRaw ?? '');
      const maxRetakes = Number(maxRetakesRaw);
      if (maxRetakesRaw === true || maxRetakesStr.trim() === '' || !Number.isInteger(maxRetakes) || maxRetakes < 0 || maxRetakes > 5) {
        fail('--max-retakes 必须是 0..5 的整数（默认 3；0 表示不生成补拍建议）');
      }
      let alternatives = [];
      if (alternativesRaw) {
        alternatives = String(alternativesRaw).split(',').map((s) => s.trim()).filter(Boolean);
        if (!alternatives.length || alternatives.some((s) => !/^[\w-]+$/.test(s))) {
          fail('--alternatives 必须是逗号分隔的零件号列表');
        }
      }

      if (!fs.existsSync(modelFile) || !fs.statSync(modelFile).isFile()) await reportError('input-model-missing', '找不到模型文件或路径不是普通文件');
      if (!fs.existsSync(String(photosRaw)) || !fs.statSync(String(photosRaw)).isFile()) await reportError('input-photos-missing', '找不到照片清单或路径不是普通文件');
      if (!fs.existsSync(String(dirRaw)) || !fs.statSync(String(dirRaw)).isDirectory()) await reportError('input-dir-invalid', '--dir 指向的目录不存在或不是目录');
      if (maskRaw && (!fs.existsSync(String(maskRaw)) || !fs.statSync(String(maskRaw)).isDirectory())) await reportError('input-mask-dir-invalid', '--mask-dir 指向的目录不存在或不是目录');
      if (obsRaw && (!fs.existsSync(String(obsRaw)) || !fs.statSync(String(obsRaw)).isFile())) await reportError('input-observations-missing', '找不到 --observations 文件');
      if (regionsRaw && (!fs.existsSync(String(regionsRaw)) || !fs.statSync(String(regionsRaw)).isFile())) await reportError('input-regions-missing', '找不到 --regions 文件');

      const loadedModel = await readModelWithDigest(modelFile, reportError);
      if (!loadedModel) return;
      if (fieldConstraints && !(await bindFieldConstraints(loadedModel.model, loadedModel.modelSha256, fieldConstraints, reportError))) return;
      let photoSet, observations, regions;
      try {
        photoSet = JSON.parse(fs.readFileSync(String(photosRaw), 'utf8'));
        observations = obsRaw ? JSON.parse(fs.readFileSync(String(obsRaw), 'utf8')) : undefined;
        regions = regionsRaw ? JSON.parse(fs.readFileSync(String(regionsRaw), 'utf8')) : undefined;
      } catch {
        await reportError('input-json-invalid', '模型、照片清单或附加输入不是可读的 UTF-8 JSON');
        return;
      }

      let runner;
      try {
        runner = await import('../src/core/repair/review-part-hypotheses.js');
      } catch {
        await reportError('review-part-hypotheses-unavailable', '零件候选复核组件无法加载');
        return;
      }
      if (typeof runner?.reviewPartHypotheses !== 'function') {
        await reportError('review-part-hypotheses-missing-export', 'review-part-hypotheses.js 未导出 reviewPartHypotheses');
        return;
      }

      let result;
      try {
        result = await runner.reviewPartHypotheses(loadedModel.model, photoSet, cat, {
          dir: path.resolve(String(dirRaw)),
          ...(maskRaw ? { maskDir: path.resolve(String(maskRaw)) } : {}),
          ...(obsRaw ? { observations } : {}),
          ...(regionsRaw ? { regions } : {}),
          modelSha256: loadedModel.modelSha256,
          ...(fieldConstraints ? { fieldConstraints } : {}),
          ...(autoTargets ? { autoTargets: true } : { partIds }),
          ...(alternatives.length ? { alternatives: { [partIds[0]]: alternatives } } : {}),
          ...(adaptive ? { adaptive: true } : {}),
          ...(fineGeometry ? { fineGeometry: true } : {}),
          ...(disambiguate ? { disambiguate: true } : {}),
          maxTrials,
          maxRetakes,
        });
      } catch {
        await reportError('review-part-hypotheses-failed', '零件候选复核流程执行失败（内部错误已阻止继续）');
        return;
      }
      await writeJsonAndExit(result, result && result.ok === true ? 0 : 1);
      break;
    }
    case 'review-structure': {
      const RESULT_FORMAT = 'brickkit-review-structure/1';
      const skeleton = () => ({
        format: RESULT_FORMAT, ok: false, modelSha256: null,
        errors: [], warnings: [], stats: {},
        hints: { anchors: [], removeIds: [], groups: [] },
        hypotheses: [],
        ranking: { ranked: [], decision: 'insufficient', bestId: null, reasons: [] },
        limitations: [
          '只生成供人工复核的结构候选草稿：提示、候选与排名都不确认零件身份，也不改变模型、照片或锁。',
          '本命令只读不写回、没有 --apply；证据不足、预算为零、截断或多解不可区分时弃权，不给出唯一建议。',
        ],
        applied: 0, identityAccepted: false,
      });
      const reportError = async (code, msg) => {
        const payload = skeleton();
        payload.errors = [{ code, msg }];
        await writeJsonAndExit(payload, 1);
      };
      if (flag('help')) {
        const payload = skeleton();
        payload.ok = true;
        await writeJsonAndExit({
          ...payload,
          command: 'review-structure',
          usage: 'brickkit review-structure <model.brick.json> --photos <photos.json> --dir <照片根目录> [--max-trials N] [--mode auto|add|remove|rebuild] [--part-numbers 3005,3004] [--extended] [--pretty]',
          args: {
            '<model.brick.json>': '必需：待复核的 brickbuild 模型文件',
            '--photos': '必需：照片清单 JSON；整机 exterior/top/bottom 条目用于新鲜现场登记',
            '--dir': '必需：本地原图根目录；相对路径只在此根内解析，并做防逃逸与 SHA-256 字节校验',
            '--max-trials': '可选：结构候选求解预算，整数 0..100，默认 24；0 表示不做试换',
            '--mode': '可选：auto|add|remove|rebuild，默认 auto（无提示自动搜索）',
            '--part-numbers': '可选：逗号分隔的新增件号域（最多 64 个），限定求解器的新增候选范围并在报告 stats.inputs.partNumbers 披露',
            '--extended': '可选布尔开关：启用 Phase 46 扩展结构搜索与 camera/colorEvidence 只读诊断；诊断按模块承载上限确定性取样并披露覆盖/省略，默认关闭保持旧输出与旧参数边界',
            '--pretty': '可选：美化 JSON 输出',
          },
          exitCodes: {
            0: '流程完成；弃权、空候选或空建议也如实返回成功',
            1: '输入校验、阶段错误、协议错误或组件不可用',
            2: '用法错误（缺参数、参数无值或格式错误）',
          },
          output: { format: RESULT_FORMAT, fields: Object.keys(payload) },
          limitations: [
            '不确认零件身份，不自动改模型、零件状态、锁或照片清单，也不改 diff / validate 结论。',
            '阶段错误、证据不足、预算为零、搜索截断或排名并列时如实弃权；这些草稿不构成实物或模型验收。',
            '没有 --apply；不上传照片或模型，不写回任何文件；报告不含原始帧、绝对路径或二进制缓冲。',
            '字段锁、观测、区域与写出参数不在本命令支持范围；接口层若收到这些参数会显式拒绝，不静默丢弃。',
            '--extended 才输出 camera 与 colorEvidence：只做提示，不重配准、不替换原票、不升级结构结论；诊断截断或协议失败会取消唯一建议；补拍/颜色不代表实拍或身份确认。',
          ],
          docs: 'docs/review-structure.md',
        }, 0);
      }

      // 本命令独立限定参数：全局已知但本命令不支持的旗标不得被静默吞掉，且在读模型前退出。
      const allowedFlags = new Set(['photos', 'dir', 'max-trials', 'mode', 'part-numbers', 'extended', 'pretty', 'help']);
      const localValueFlags = new Set(['photos', 'dir', 'max-trials', 'mode', 'part-numbers']);
      const rawTail = process.argv.slice(2);
      const cmdIndex = rawTail.indexOf('review-structure');
      const tail = cmdIndex >= 0 ? rawTail.slice(cmdIndex + 1) : [];
      const seenRawFlags = new Set();
      for (let i = 0; i < tail.length; i += 1) {
        const tok = tail[i];
        if (!tok.startsWith('--')) continue;
        const eq = tok.indexOf('=');
        const name = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
        if (seenRawFlags.has(name)) fail(`--${name} 只能提供一次`);
        seenRawFlags.add(name);
        const unsupported = name === 'field-constraints'
          ? '--field-constraints 不是 review-structure 的受支持参数：当前字段锁接口未贯通，未支持时明确退出 2'
          : `--${name} 不是 review-structure 的受支持参数`;
        if (!allowedFlags.has(name)) fail(unsupported);
        if (name === 'extended' && eq >= 0) fail('--extended 是布尔开关，不接受值（不能写成 --extended=...）');
        if (eq >= 0 && eq === tok.length - 1) fail(`--${name} 的值不能为空`);
        if (eq < 0 && localValueFlags.has(name)) {
          const next = tail[i + 1];
          if (next === undefined || next === '' || next.startsWith('--')) fail(`--${name} 缺少参数或值为空`);
        }
      }
      for (const name of parsedCli.flags.keys()) {
        if (!allowedFlags.has(name)) fail(`--${name} 不是 review-structure 的受支持参数`);
      }
      if (args.length !== 1 || !String(args[0]).trim()) fail('review-structure 只接受一个非空模型位置参数');

      const modelFile = args[0] || fail('缺少模型文件：review-structure <model.brick.json> --photos <photos.json> --dir <目录>');
      const photosRaw = flag('photos');
      if (!photosRaw || photosRaw === true) fail('缺少 --photos <photos.json>');
      const dirRaw = flag('dir');
      if (!dirRaw || dirRaw === true) fail('缺少 --dir <照片根目录>');
      const modeRaw = flag('mode', 'auto');
      const modeStr = String(modeRaw ?? '');
      if (modeRaw === true || !['auto', 'add', 'remove', 'rebuild'].includes(modeStr)) {
        fail('--mode 必须是 auto|add|remove|rebuild');
      }
      const maxTrialsRaw = flag('max-trials', 24);
      const maxTrialsStr = String(maxTrialsRaw ?? '');
      const maxTrials = Number(maxTrialsRaw);
      if (maxTrialsRaw === true || maxTrialsStr.trim() === '' || !Number.isInteger(maxTrials) || maxTrials < 0 || maxTrials > 100) {
        fail('--max-trials 必须是 0..100 的整数（默认 24；0 表示不做试换）');
      }
      const partNumbersRaw = flag('part-numbers');
      let partNumbers;
      if (partNumbersRaw !== undefined) {
        if (partNumbersRaw === true || !String(partNumbersRaw).trim()) fail('--part-numbers 缺少件号列表');
        const values = String(partNumbersRaw).split(',').map((s) => s.trim());
        if (!values.length || values.length > 64 || values.some((s) => !s || !/^[\w-]+$/.test(s))) {
          fail('--part-numbers 必须是逗号分隔的合法件号列表（空段不被忽略，最多 64 个）');
        }
        partNumbers = [...new Set(values)];
      }
      const extended = flag('extended') === true;

      if (!fs.existsSync(modelFile) || !fs.statSync(modelFile).isFile()) await reportError('input-model-missing', '找不到模型文件或路径不是普通文件');
      if (!fs.existsSync(String(photosRaw)) || !fs.statSync(String(photosRaw)).isFile()) await reportError('input-photos-missing', '找不到照片清单或路径不是普通文件');
      if (!fs.existsSync(String(dirRaw)) || !fs.statSync(String(dirRaw)).isDirectory()) await reportError('input-dir-invalid', '--dir 指向的目录不存在或不是目录');

      const loadedModel = await readModelWithDigest(modelFile, reportError);
      if (!loadedModel) return;
      let photoSet;
      try {
        photoSet = JSON.parse(fs.readFileSync(String(photosRaw), 'utf8'));
      } catch {
        await reportError('input-json-invalid', '照片清单不是可读的 UTF-8 JSON');
        return;
      }

      let runner;
      try {
        runner = await import('../src/core/repair/review-structure.js');
      } catch {
        await reportError('review-structure-unavailable', '结构复核组件无法加载');
        return;
      }
      if (typeof runner?.reviewStructure !== 'function') {
        await reportError('review-structure-missing-export', 'review-structure.js 未导出 reviewStructure');
        return;
      }

      let result;
      try {
        result = await runner.reviewStructure(loadedModel.model, photoSet, cat, {
          dir: path.resolve(String(dirRaw)),
          modelSha256: loadedModel.modelSha256,
          maxTrials,
          mode: modeStr,
          ...(partNumbers ? { partNumbers } : {}),
          ...(extended ? { extended: true } : {}),
        });
      } catch {
        await reportError('review-structure-failed', '结构复核流程执行失败（内部错误已阻止继续）');
        return;
      }
      await writeJsonAndExit(result, result && result.ok === true ? 0 : 1);
      break;
    }
    case 'suggest-corrections': {
      const RESULT_FORMAT = 'brickkit-corrections/1';
      const skeleton = () => ({
        format: RESULT_FORMAT, ok: false, modelSha256: null,
        errors: [], warnings: [], stats: {}, views: [], targets: [], trials: [],
        comparisons: [], decisions: [], actions: [],
        limitations: [
          '本命令只生成供人工复核的建议，不会自动修改模型、零件状态或照片清单。',
          '预算为零、没有候选或证据不足时如实返回空建议，不代表模型已经通过验证。',
        ],
        applied: 0, identityAccepted: false,
      });
      const reportError = async (code, msg) => {
        const payload = skeleton();
        payload.errors = [{ code, msg }];
        await writeJsonAndExit(payload, 1);
      };
      if (flag('help')) {
        const payload = skeleton();
        payload.ok = true;
        payload.errors = [];
        await writeJsonAndExit({
          ...payload,
          command: 'suggest-corrections',
          usage: 'brickkit suggest-corrections <model.brick.json> --photos <photos.json> --dir <照片根目录> [--mask-dir <掩膜根目录>] [--parts-dir <自定义零件库目录>] [--observations <obs.json>] [--regions <regions.json>] [--part-id <实例>] [--alternatives <件号,件号>] [--max-trials 24] [--field-constraints <JSON 或 sidecar.json>] [--pretty]',
          args: {
            '<model.brick.json>': '必需：待复核的 brickbuild 模型文件',
            '--photos': '必需：照片清单 JSON；整机 exterior/top/bottom 条目用于已登记视角',
            '--dir': '必需：原图根目录；相对照片路径只在此根内解析，并做路径防逃逸与 SHA-256 字节校验',
            '--mask-dir': '可选：外部掩膜根目录；掩膜可在该根或 --dir 内，越界声明会被拒绝',
            '--parts-dir': '可选：模型专用零件库目录，沿用 CLI 既有目录合并逻辑',
            '--observations': '可选：观察清单 JSON，参与新鲜零件复核',
            '--regions': '可选：人工标注的局部色块 JSON 数组',
            '--part-id': '可选：只诊断指定模型实例；未指定时自动诊断全部实例',
            '--alternatives': '可选：逗号分隔的替代零件号；必须与 --part-id 同时使用',
            '--max-trials': '可选：本命令试换预算，整数 0..100，默认 24；0 表示不做试换',
            '--field-constraints': '可选：brickkit-field-constraints/1 JSON 对象或 sidecar.json 路径；启用后按声明字段限制单件只读搜索，并输出 fieldAudit（含 checks）',
            '--pretty': '可选：美化 JSON 输出',
          },
          exitCodes: {
            0: '流程完成；没有复核候选也如实返回成功',
            1: '输入校验、阶段错误或组件不可用',
            2: '用法错误（缺参数、参数无值或格式错误）',
          },
          output: { format: RESULT_FORMAT, fields: Object.keys(skeleton()) },
          limitations: [
            '只生成人工复核建议，不自动修改模型、不确认零件身份，也不改变 diff / validate 结论。',
            '只有至少两个独立朝向的已登记视角支持且没有任何视角明显退化时，才可能给出复核候选。',
            '零件复核固定用零预算取候选与锁定标记，本命令的试换预算由 --max-trials 决定。',
            '不上传照片或模型，不写回任何文件。',
          ],
          docs: 'docs/suggest-corrections.md',
          fieldDocs: 'docs/field-constraints.md',
        }, 0);
      }

      const modelFile = args[0] || fail('缺少模型文件：suggest-corrections <model.brick.json> --photos <photos.json> --dir <照片根目录>');
      const photosRaw = flag('photos');
      if (!photosRaw || photosRaw === true) fail('缺少 --photos <photos.json>');
      const dirRaw = flag('dir');
      if (!dirRaw || dirRaw === true) fail('缺少 --dir <照片根目录>');
      const maskRaw = flag('mask-dir');
      if (maskRaw === true) fail('--mask-dir 缺少路径参数');
      const obsRaw = flag('observations');
      if (obsRaw === true) fail('--observations 缺少路径参数');
      const regionsRaw = flag('regions');
      if (regionsRaw === true) fail('--regions 缺少路径参数');
      const partRaw = flag('part-id');
      if (partRaw === true) fail('--part-id 缺少实例编号');
      const alternativesRaw = flag('alternatives');
      if (alternativesRaw === true) fail('--alternatives 缺少零件号列表');
      if (alternativesRaw && !partRaw) fail('--alternatives 必须与 --part-id 同时使用');
      const fieldRaw = flag('field-constraints');
      if (fieldRaw === true) fail('--field-constraints 缺少 JSON 对象或声明文件路径');
      let fieldConstraints = null;
      if (fieldRaw !== undefined) {
        const prepared = parseFieldConstraintsArgument(fieldRaw);
        if (!prepared.ok) { await reportError(prepared.code, prepared.msg); return; }
        fieldConstraints = prepared.value;
      }

      const maxTrialsRaw = flag('max-trials', 24);
      const maxTrialsStr = String(maxTrialsRaw ?? '');
      const maxTrials = Number(maxTrialsRaw);
      if (maxTrialsRaw === true || maxTrialsStr.trim() === '' || !Number.isInteger(maxTrials) || maxTrials < 0 || maxTrials > 100) {
        fail('--max-trials 必须是 0..100 的整数（默认 24；0 表示不做试换）');
      }
      let alternatives = [];
      if (alternativesRaw) {
        alternatives = String(alternativesRaw).split(',').map((s) => s.trim()).filter(Boolean);
        if (!alternatives.length || alternatives.some((s) => !/^[\w-]+$/.test(s))) {
          fail('--alternatives 必须是逗号分隔的零件号列表');
        }
      }

      if (!fs.existsSync(modelFile) || !fs.statSync(modelFile).isFile()) await reportError('input-model-missing', '找不到模型文件或路径不是普通文件');
      if (!fs.existsSync(String(photosRaw)) || !fs.statSync(String(photosRaw)).isFile()) await reportError('input-photos-missing', '找不到照片清单或路径不是普通文件');
      if (!fs.existsSync(String(dirRaw)) || !fs.statSync(String(dirRaw)).isDirectory()) await reportError('input-dir-invalid', '--dir 指向的目录不存在或不是目录');
      if (maskRaw && (!fs.existsSync(String(maskRaw)) || !fs.statSync(String(maskRaw)).isDirectory())) await reportError('input-mask-dir-invalid', '--mask-dir 指向的目录不存在或不是目录');
      if (obsRaw && (!fs.existsSync(String(obsRaw)) || !fs.statSync(String(obsRaw)).isFile())) await reportError('input-observations-missing', '找不到 --observations 文件');
      if (regionsRaw && (!fs.existsSync(String(regionsRaw)) || !fs.statSync(String(regionsRaw)).isFile())) await reportError('input-regions-missing', '找不到 --regions 文件');

      let model, photoSet, modelSha256, observations, regions;
      const loadedModel = await readModelWithDigest(modelFile, reportError);
      if (!loadedModel) return;
      model = loadedModel.model;
      modelSha256 = loadedModel.modelSha256;
      if (fieldConstraints && !(await bindFieldConstraints(model, modelSha256, fieldConstraints, reportError))) return;
      try {
        photoSet = JSON.parse(fs.readFileSync(String(photosRaw), 'utf8'));
        observations = obsRaw ? JSON.parse(fs.readFileSync(String(obsRaw), 'utf8')) : null;
        regions = regionsRaw ? JSON.parse(fs.readFileSync(String(regionsRaw), 'utf8')) : null;
      } catch {
        await reportError('input-json-invalid', '模型、照片清单或附加输入不是可读的 UTF-8 JSON');
        return;
      }
      if (regionsRaw && !Array.isArray(regions)) {
        await reportError('input-regions-invalid', '--regions 文件必须是 JSON 数组');
        return;
      }

      let runner;
      try {
        runner = await import('../src/core/repair/suggest-corrections.js');
      } catch {
        await reportError('suggest-corrections-unavailable', 'src/core/repair/suggest-corrections.js 无法加载');
        return;
      }
      if (typeof runner?.suggestCorrections !== 'function') {
        await reportError('suggest-corrections-missing-export', 'suggest-corrections.js 未导出 suggestCorrections');
        return;
      }

      let result;
      try {
        result = await runner.suggestCorrections(model, photoSet, cat, {
          dir: path.resolve(String(dirRaw)),
          ...(maskRaw ? { maskDir: path.resolve(String(maskRaw)) } : {}),
          ...(obsRaw ? { observations } : {}),
          ...(regionsRaw ? { regions } : {}),
          modelSha256,
          ...(fieldConstraints ? { fieldConstraints } : {}),
          ...(partRaw ? { partId: String(partRaw) } : {}),
          ...(alternatives.length ? { alternatives } : {}),
          maxTrials,
        });
      } catch (e) {
        await reportError('suggest-corrections-failed', '纠错建议流程执行失败（内部错误已阻止继续）');
        return;
      }
      if (result?.ok === true && fieldConstraints && !result.fieldAudit?.checks) {
        await reportError('field-checks-missing', '字段约束已启用但结果缺少 fieldChecks，拒绝输出未受约束的建议');
        return;
      }
      await writeJsonAndExit(result, result && result.ok === true ? 0 : 1);
      break;
    }
    case 'suggest-group-corrections': {
      const RESULT_FORMAT = 'brickkit-group-corrections/1';
      const skeleton = () => ({
        format: RESULT_FORMAT, ok: false, modelSha256: null,
        errors: [], warnings: [], stats: {}, views: [], groups: [], trials: [],
        comparisons: [], decisions: [], actions: [],
        limitations: [
          '本命令只生成供人工复核的零件组建议，不会自动修改模型、零件状态或照片清单。',
          '预算为零、没有候选或证据不足时如实返回空建议，不代表模型已经通过验证。',
        ],
        applied: 0, identityAccepted: false,
      });
      const reportError = async (code, msg) => {
        const payload = skeleton();
        payload.errors = [{ code, msg }];
        await writeJsonAndExit(payload, 1);
      };
      if (flag('help')) {
        const payload = skeleton();
        payload.ok = true;
        payload.errors = [];
        await writeJsonAndExit({
          ...payload,
          command: 'suggest-group-corrections',
          usage: 'brickkit suggest-group-corrections <model.brick.json> --photos <photos.json> --dir <照片根目录> [--mask-dir <掩膜根目录>] [--parts-dir <自定义零件库目录>] [--observations <obs.json>] [--regions <regions.json>] [--group-id <组编号>] [--max-trials 24] [--field-constraints <JSON 或 sidecar.json>] [--pretty]',
          args: {
            '<model.brick.json>': '必需：待复核的 brickbuild 模型文件',
            '--photos': '必需：照片清单 JSON；整机 exterior/top/bottom 条目用于已登记视角',
            '--dir': '必需：原图根目录；相对照片路径只在此根内解析，并做路径防逃逸与 SHA-256 字节校验',
            '--mask-dir': '可选：外部掩膜根目录；掩膜可在该根或 --dir 内，越界声明会被拒绝',
            '--parts-dir': '可选：模型专用零件库目录，沿用 CLI 既有目录合并逻辑',
            '--observations': '可选：观察清单 JSON，参与新鲜复核与锁定判断',
            '--regions': '可选：人工标注的局部色块 JSON 数组',
            '--group-id': '可选：只处理指定自然组编号（module:… / subassembly:… / branch:…）；未知编号报错，锁定组只报告锁定',
            '--max-trials': '可选：本命令整组试换总预算，整数 0..100，默认 24；0 表示不做试换',
            '--field-constraints': '可选：brickkit-field-constraints/1 JSON 对象或 sidecar.json 路径；启用后按声明字段限制整组只读搜索，并输出 fieldAudit（含 checks）',
            '--pretty': '可选：美化 JSON 输出',
          },
          exitCodes: {
            0: '流程完成；没有复核候选也如实返回成功',
            1: '输入校验、阶段错误或组件不可用',
            2: '用法错误（缺参数、参数无值或格式错误）',
          },
          output: { format: RESULT_FORMAT, fields: Object.keys(skeleton()) },
          limitations: [
            '只生成人工复核建议，不自动修改模型、不确认零件身份，也不改变已有校验结论。',
            '只有至少两个独立朝向的已登记视角支持且没有任何视角明显退化时，才可能出现复核候选。',
            '零件复核固定不消耗试换预算；这里的上限由 --max-trials 决定，实际执行次数见统计。',
            '不上传照片或模型，不写回任何文件。',
          ],
          docs: 'docs/suggest-group-corrections.md',
          fieldDocs: 'docs/field-constraints.md',
        }, 0);
      }

      const modelFile = args[0] || fail('缺少模型文件：suggest-group-corrections <model.brick.json> --photos <photos.json> --dir <照片根目录>');
      const photosRaw = flag('photos');
      if (!photosRaw || photosRaw === true) fail('缺少 --photos <photos.json>');
      const dirRaw = flag('dir');
      if (!dirRaw || dirRaw === true) fail('缺少 --dir <照片根目录>');
      const maskRaw = flag('mask-dir');
      if (maskRaw === true) fail('--mask-dir 缺少路径参数');
      const obsRaw = flag('observations');
      if (obsRaw === true) fail('--observations 缺少路径参数');
      const regionsRaw = flag('regions');
      if (regionsRaw === true) fail('--regions 缺少路径参数');
      const groupRaw = flag('group-id');
      if (groupRaw === true) fail('--group-id 缺少组编号');
      const fieldRaw = flag('field-constraints');
      if (fieldRaw === true) fail('--field-constraints 缺少 JSON 对象或声明文件路径');
      let fieldConstraints = null;
      if (fieldRaw !== undefined) {
        const prepared = parseFieldConstraintsArgument(fieldRaw);
        if (!prepared.ok) { await reportError(prepared.code, prepared.msg); return; }
        fieldConstraints = prepared.value;
      }
      const maxTrialsRaw = flag('max-trials', 24);
      const maxTrialsStr = String(maxTrialsRaw ?? '');
      const maxTrials = Number(maxTrialsRaw);
      if (maxTrialsRaw === true || maxTrialsStr.trim() === '' || !Number.isInteger(maxTrials) || maxTrials < 0 || maxTrials > 100) {
        fail('--max-trials 必须是 0..100 的整数（默认 24；0 表示不做试换）');
      }

      if (!fs.existsSync(modelFile) || !fs.statSync(modelFile).isFile()) await reportError('input-model-missing', '找不到模型文件或路径不是普通文件');
      if (!fs.existsSync(String(photosRaw)) || !fs.statSync(String(photosRaw)).isFile()) await reportError('input-photos-missing', '找不到照片清单或路径不是普通文件');
      if (!fs.existsSync(String(dirRaw)) || !fs.statSync(String(dirRaw)).isDirectory()) await reportError('input-dir-invalid', '--dir 指向的目录不存在或不是目录');
      if (maskRaw && (!fs.existsSync(String(maskRaw)) || !fs.statSync(String(maskRaw)).isDirectory())) await reportError('input-mask-dir-invalid', '--mask-dir 指向的目录不存在或不是目录');
      if (obsRaw && (!fs.existsSync(String(obsRaw)) || !fs.statSync(String(obsRaw)).isFile())) await reportError('input-observations-missing', '找不到 --observations 文件');
      if (regionsRaw && (!fs.existsSync(String(regionsRaw)) || !fs.statSync(String(regionsRaw)).isFile())) await reportError('input-regions-missing', '找不到 --regions 文件');

      let model, photoSet, modelSha256, observations, regions;
      const loadedModel = await readModelWithDigest(modelFile, reportError);
      if (!loadedModel) return;
      model = loadedModel.model;
      modelSha256 = loadedModel.modelSha256;
      if (fieldConstraints && !(await bindFieldConstraints(model, modelSha256, fieldConstraints, reportError))) return;
      try {
        photoSet = JSON.parse(fs.readFileSync(String(photosRaw), 'utf8'));
        observations = obsRaw ? JSON.parse(fs.readFileSync(String(obsRaw), 'utf8')) : null;
        regions = regionsRaw ? JSON.parse(fs.readFileSync(String(regionsRaw), 'utf8')) : null;
      } catch {
        await reportError('input-json-invalid', '模型、照片清单或附加输入不是可读的 UTF-8 JSON');
        return;
      }
      if (regionsRaw && !Array.isArray(regions)) {
        await reportError('input-regions-invalid', '--regions 文件必须是 JSON 数组');
        return;
      }

      let runner;
      try {
        runner = await import('../src/core/repair/suggest-group-corrections.js');
      } catch {
        await reportError('suggest-group-corrections-unavailable', 'src/core/repair/suggest-group-corrections.js 无法加载');
        return;
      }
      if (typeof runner?.suggestGroupCorrections !== 'function') {
        await reportError('suggest-group-corrections-missing-export', 'suggest-group-corrections.js 未导出 suggestGroupCorrections');
        return;
      }

      let result;
      try {
        result = await runner.suggestGroupCorrections(model, photoSet, cat, {
          dir: path.resolve(String(dirRaw)),
          ...(maskRaw ? { maskDir: path.resolve(String(maskRaw)) } : {}),
          ...(obsRaw ? { observations } : {}),
          ...(regionsRaw ? { regions } : {}),
          ...(groupRaw ? { groupId: String(groupRaw) } : {}),
          modelSha256,
          ...(fieldConstraints ? { fieldConstraints } : {}),
          maxTrials,
        });
      } catch {
        await reportError('suggest-group-corrections-failed', '零件组纠错流程执行失败（内部错误已阻止继续）');
        return;
      }
      if (result?.ok === true && fieldConstraints && !result.fieldAudit?.checks) {
        await reportError('field-checks-missing', '字段约束已启用但结果缺少 fieldChecks，拒绝输出未受约束的建议');
        return;
      }
      await writeJsonAndExit(result, result && result.ok === true ? 0 : 1);
      break;
    }
    case 'suggest-joint-corrections': {
      const RESULT_FORMAT = 'brickkit-joint-corrections/1';
      const skeleton = () => ({
        format: RESULT_FORMAT, ok: false, modelSha256: null,
        errors: [], warnings: [], stats: {}, views: [], seeds: [],
        groups: [], trials: [], comparisons: [], decisions: [], actions: [],
        limitations: [
          '本命令只生成供人工复核的跨组件联合纠错建议，不会自动修改模型、零件状态或照片清单。',
          '预算为零、没有候选、闭合受阻或证据不足时如实返回空建议，不代表模型已经通过验证。',
        ],
        applied: 0, identityAccepted: false,
      });
      const reportError = async (code, msg) => {
        const payload = skeleton();
        payload.errors = [{ code, msg }];
        await writeJsonAndExit(payload, 1);
      };
      if (flag('help')) {
        const payload = skeleton();
        payload.ok = true;
        payload.errors = [];
        await writeJsonAndExit({
          ...payload,
          command: 'suggest-joint-corrections',
          usage: 'brickkit suggest-joint-corrections <model.brick.json> --photos <photos.json> --dir <照片根目录> [--mask-dir <掩膜根目录>] [--parts-dir <自定义零件库目录>] [--observations <obs.json>] [--regions <regions.json>] [--group-id <自然种子编号>] [--max-trials 24] [--field-constraints <JSON 或 sidecar.json>] [--pretty]',
          args: {
            '<model.brick.json>': '必需：待复核的 brickbuild 模型文件',
            '--photos': '必需：照片清单 JSON；整机 exterior/top/bottom 条目用于已登记视角',
            '--dir': '必需：原图根目录；相对照片路径只在此根内解析，并做路径防逃逸与 SHA-256 字节校验',
            '--mask-dir': '可选：外部掩膜根目录；掩膜可在该根或 --dir 内，越界声明会被拒绝',
            '--parts-dir': '可选：模型专用零件库目录，沿用 CLI 既有目录合并逻辑',
            '--observations': '可选：观察清单 JSON，参与新鲜复核与锁定判断',
            '--regions': '可选：人工标注的局部色块 JSON 数组',
            '--group-id': '可选：只处理指定自然种子编号（module:… / subassembly:… / branch:…）；未知编号报错，锁定组只报告锁定',
            '--max-trials': '可选：本命令联合试换总预算，整数 0..100，默认 24；0 表示不做试换',
            '--field-constraints': '可选：brickkit-field-constraints/1 JSON 对象或 sidecar.json 路径；启用后按声明字段限制联合与静止支撑的只读搜索，并输出 fieldAudit（含 checks）',
            '--pretty': '可选：美化 JSON 输出',
          },
          exitCodes: {
            0: '流程完成；没有复核候选也如实返回成功',
            1: '输入校验、阶段错误或组件不可用',
            2: '用法错误（缺参数、参数无值或格式错误）',
          },
          output: { format: RESULT_FORMAT, fields: Object.keys(skeleton()) },
          limitations: [
            '只生成人工复核建议，不自动修改模型、不确认零件身份，也不改变已有校验结论。',
            '自然种子按声明的结构单元与扣合关系做依赖闭包，整个联合作为唯一刚体，不单独编辑成员。',
            '只有至少两个独立朝向的已登记视角支持且没有任何视角明显退化时，才可能出现复核候选。',
            '不上传照片或模型，不写回任何文件。',
          ],
          docs: 'docs/suggest-joint-corrections.md',
          fieldDocs: 'docs/field-constraints.md',
        }, 0);
      }

      const modelFile = args[0] || fail('缺少模型文件：suggest-joint-corrections <model.brick.json> --photos <photos.json> --dir <照片根目录>');
      const photosRaw = flag('photos');
      if (!photosRaw || photosRaw === true) fail('缺少 --photos <photos.json>');
      const dirRaw = flag('dir');
      if (!dirRaw || dirRaw === true) fail('缺少 --dir <照片根目录>');
      const maskRaw = flag('mask-dir');
      if (maskRaw === true) fail('--mask-dir 缺少路径参数');
      const obsRaw = flag('observations');
      if (obsRaw === true) fail('--observations 缺少路径参数');
      const regionsRaw = flag('regions');
      if (regionsRaw === true) fail('--regions 缺少路径参数');
      const groupRaw = flag('group-id');
      if (groupRaw === true) fail('--group-id 缺少组编号');
      const fieldRaw = flag('field-constraints');
      if (fieldRaw === true) fail('--field-constraints 缺少 JSON 对象或声明文件路径');
      let fieldConstraints = null;
      if (fieldRaw !== undefined) {
        const prepared = parseFieldConstraintsArgument(fieldRaw);
        if (!prepared.ok) { await reportError(prepared.code, prepared.msg); return; }
        fieldConstraints = prepared.value;
      }
      const maxTrialsRaw = flag('max-trials', 24);
      const maxTrialsStr = String(maxTrialsRaw ?? '');
      const maxTrials = Number(maxTrialsRaw);
      if (maxTrialsRaw === true || maxTrialsStr.trim() === '' || !Number.isInteger(maxTrials) || maxTrials < 0 || maxTrials > 100) {
        fail('--max-trials 必须是 0..100 的整数（默认 24；0 表示不做试换）');
      }

      if (!fs.existsSync(modelFile) || !fs.statSync(modelFile).isFile()) await reportError('input-model-missing', '找不到模型文件或路径不是普通文件');
      if (!fs.existsSync(String(photosRaw)) || !fs.statSync(String(photosRaw)).isFile()) await reportError('input-photos-missing', '找不到照片清单或路径不是普通文件');
      if (!fs.existsSync(String(dirRaw)) || !fs.statSync(String(dirRaw)).isDirectory()) await reportError('input-dir-invalid', '--dir 指向的目录不存在或不是目录');
      if (maskRaw && (!fs.existsSync(String(maskRaw)) || !fs.statSync(String(maskRaw)).isDirectory())) await reportError('input-mask-dir-invalid', '--mask-dir 指向的目录不存在或不是目录');
      if (obsRaw && (!fs.existsSync(String(obsRaw)) || !fs.statSync(String(obsRaw)).isFile())) await reportError('input-observations-missing', '找不到 --observations 文件');
      if (regionsRaw && (!fs.existsSync(String(regionsRaw)) || !fs.statSync(String(regionsRaw)).isFile())) await reportError('input-regions-missing', '找不到 --regions 文件');

      let model, photoSet, modelSha256, observations, regions;
      const loadedModel = await readModelWithDigest(modelFile, reportError);
      if (!loadedModel) return;
      model = loadedModel.model;
      modelSha256 = loadedModel.modelSha256;
      if (fieldConstraints && !(await bindFieldConstraints(model, modelSha256, fieldConstraints, reportError))) return;
      try {
        photoSet = JSON.parse(fs.readFileSync(String(photosRaw), 'utf8'));
        observations = obsRaw ? JSON.parse(fs.readFileSync(String(obsRaw), 'utf8')) : null;
        regions = regionsRaw ? JSON.parse(fs.readFileSync(String(regionsRaw), 'utf8')) : null;
      } catch {
        await reportError('input-json-invalid', '模型、照片清单或附加输入不是可读的 UTF-8 JSON');
        return;
      }
      if (regionsRaw && !Array.isArray(regions)) {
        await reportError('input-regions-invalid', '--regions 文件必须是 JSON 数组');
        return;
      }

      let runner;
      try {
        runner = await import('../src/core/repair/suggest-joint-corrections.js');
      } catch {
        await reportError('suggest-joint-corrections-unavailable', 'src/core/repair/suggest-joint-corrections.js 无法加载');
        return;
      }
      if (typeof runner?.suggestJointCorrections !== 'function') {
        await reportError('suggest-joint-corrections-missing-export', 'suggest-joint-corrections.js 未导出 suggestJointCorrections');
        return;
      }

      let result;
      try {
        result = await runner.suggestJointCorrections(model, photoSet, cat, {
          dir: path.resolve(String(dirRaw)),
          ...(maskRaw ? { maskDir: path.resolve(String(maskRaw)) } : {}),
          ...(obsRaw ? { observations } : {}),
          ...(regionsRaw ? { regions } : {}),
          ...(groupRaw ? { groupId: String(groupRaw) } : {}),
          modelSha256,
          ...(fieldConstraints ? { fieldConstraints } : {}),
          maxTrials,
        });
      } catch {
        await reportError('suggest-joint-corrections-failed', '联合纠错流程执行失败（内部错误已阻止继续）');
        return;
      }
      if (result?.ok === true && fieldConstraints && !result.fieldAudit?.checks) {
        await reportError('field-checks-missing', '字段约束已启用但结果缺少 fieldChecks，拒绝输出未受约束的建议');
        return;
      }
      await writeJsonAndExit(result, result && result.ok === true ? 0 : 1);
      break;
    }
    case 'local-evidence': {
      const writeJsonAndExit = async (payload, code) => {
        const text = JSON.stringify(payload, null, pretty ? 2 : 0) + '\n';
        await new Promise((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            process.stdout.off('error', finish);
            resolve();
          };
          process.stdout.once('error', finish);
          process.stdout.write(text, 'utf8', finish);
        });
        process.exit(code);
      };

      if (flag('help')) {
        await writeJsonAndExit({
          ok: true,
          command: 'local-evidence',
          usage: 'brickkit local-evidence <model.brick.json> --photos <photos.json> [--observations <obs.json>] [--dir <照片根目录>] [--regions <regions.json>] [--pretty]',
          args: {
            '<model.brick.json>': '模型文件（必需）',
            '--photos': '照片清单 JSON（必需）',
            '--observations': '可选：观察清单 observations.json',
            '--dir': '可选：照片根目录；提供后校验 detail/module/interior 原图相对路径安全（防逃逸含符号链接）与 SHA-256',
            '--regions': '可选：局部色块标注 JSON 数组 [{photoId, partId, rectNorm:[x,y,w,h]}]（原图左上角归一化坐标）；必须同时提供 --dir',
            '--pretty': '美化 JSON 输出',
          },
          exitCodes: { 0: '通过（ok=true）', 1: '审计/文件完整性/局部外观对账失败（ok=false）', 2: '用法、文件读取或核心模块不可用错误' },
          limitations: [
            '不传 --dir 时仅审计元数据关联，不检查磁盘原图（checkedLocalPhotos 为 0）。',
            '元数据关联或 SHA-256 字节完整性通过不代表视觉匹配。',
            '不做全局轮廓打分，也不提供三维几何确认。',
          ],
          docs: 'docs/local-evidence.md',
        }, 0);
      }

      const modelFile = args[0] || fail('缺少模型文件：local-evidence <model.brick.json> --photos <photos.json>');
      const photosRaw = flag('photos');
      if (!photosRaw || photosRaw === true) fail('缺少 --photos <photos.json>');
      const photosFile = String(photosRaw);

      const obsRaw = flag('observations');
      if (obsRaw === true) fail('--observations 缺少路径参数');
      const obsFile = obsRaw ? String(obsRaw) : null;

      const dirRaw = flag('dir');
      if (dirRaw === true) fail('--dir 缺少照片根目录路径');
      const dirStr = dirRaw ? String(dirRaw) : null;

      const regionsRaw = flag('regions');
      if (regionsRaw === true) fail('--regions 缺少路径参数');
      const regionsFile = regionsRaw ? String(regionsRaw) : null;

      if (regionsFile && !dirStr) {
        fail('--regions 需要同时提供 --dir <照片根目录>');
      }

      if (!fs.existsSync(modelFile)) fail(`找不到模型文件：${modelFile}`);
      if (!fs.existsSync(photosFile)) fail(`找不到照片清单文件：${photosFile}`);
      if (obsFile && !fs.existsSync(obsFile)) fail(`找不到观察清单文件：${obsFile}`);
      if (regionsFile && !fs.existsSync(regionsFile)) fail(`找不到 --regions 文件：${regionsFile}`);

      let dirAbs = null;
      if (dirStr) {
        dirAbs = path.resolve(dirStr);
        if (!fs.existsSync(dirAbs) || !fs.statSync(dirAbs).isDirectory()) {
          fail(`--dir 指向的照片目录不存在或不是目录：${dirStr}`);
        }
      }

      const model = readJSON(modelFile);
      const photoSet = readJSON(photosFile);
      const observations = obsFile ? readJSON(obsFile) : null;

      let regions = null;
      if (regionsFile) {
        regions = readJSON(regionsFile);
        if (!Array.isArray(regions)) {
          fail(`--regions 文件必须是 JSON 数组（每项为 {photoId, partId, rectNorm:[x,y,w,h]}）：${regionsFile}`);
        }
      }

      let localEvidenceMod;
      try {
        localEvidenceMod = await import('../src/core/local-evidence.js');
      } catch (e) {
        fail(`local-evidence 核心模块不可用：src/core/local-evidence.js 无法加载（${e.message}）`);
      }
      if (typeof localEvidenceMod?.auditLocalEvidence !== 'function') {
        fail('local-evidence 核心模块 src/core/local-evidence.js 未导出 auditLocalEvidence');
      }

      let localAppearanceMod = null;
      if (regions !== null) {
        try {
          localAppearanceMod = await import('../src/core/local-appearance.js');
        } catch (e) {
          fail(`local-appearance 核心模块不可用：src/core/local-appearance.js 无法加载（${e.message}）`);
        }
        if (typeof localAppearanceMod?.compareLocalAppearance !== 'function') {
          fail('local-appearance 核心模块 src/core/local-appearance.js 未导出 compareLocalAppearance');
        }
      }

      const audit = await localEvidenceMod.auditLocalEvidence(model, photoSet, observations);
      const fileCheck = verifyLocalPhotoFiles(photoSet, { dir: dirAbs });

      let appearance = null;
      if (localAppearanceMod && regions !== null) {
        appearance = await localAppearanceMod.compareLocalAppearance(model, photoSet, regions, { dir: dirAbs });
      }

      const auditErrors = Array.isArray(audit?.errors) ? audit.errors : [];
      const auditWarnings = Array.isArray(audit?.warnings) ? audit.warnings : [];
      const appearanceErrors = Array.isArray(appearance?.errors) ? appearance.errors : [];
      const appearanceWarnings = Array.isArray(appearance?.warnings) ? appearance.warnings : [];

      const mergedErrors = [
        ...auditErrors,
        ...fileCheck.errors,
        ...appearanceErrors,
      ];
      const mergedWarnings = [
        ...auditWarnings,
        ...fileCheck.warnings,
        ...appearanceWarnings,
      ];
      const photosRows = Array.isArray(audit?.photos)
        ? audit.photos.map((row) => {
          const fi = row?.id ? fileCheck.byId.get(row.id) : null;
          return fi ? { ...row, fileIntegrity: fi } : row;
        })
        : [];
      const appearanceOk = appearance ? appearance.ok === true : true;
      const finalOk = Boolean(audit?.ok) && fileCheck.ok && appearanceOk && mergedErrors.length === 0;
      const checkedLocalPhotos = fileCheck.checked ? fileCheck.stats.localPhotos : 0;

      const result = {
        ...(audit && typeof audit === 'object' ? audit : {}),
        ok: finalOk,
        errors: mergedErrors,
        warnings: mergedWarnings,
        stats: {
          ...(audit?.stats && typeof audit.stats === 'object' ? audit.stats : {}),
          errors: mergedErrors.length,
          warnings: mergedWarnings.length,
          auditErrors: auditErrors.length,
          auditWarnings: auditWarnings.length,
          fileIntegrityErrors: fileCheck.errors.length,
          fileIntegrityWarnings: fileCheck.warnings.length,
          ...(appearance ? {
            appearanceErrors: appearanceErrors.length,
            appearanceWarnings: appearanceWarnings.length,
          } : {}),
          totalLocalPhotos: fileCheck.stats.localPhotos,
          fileIntegrityMode: fileCheck.mode,
          dirProvided: fileCheck.dirProvided,
          checkedLocalPhotos,
          verifiedLocalPhotos: fileCheck.stats.verified,
          missingDeclaredHashPhotos: fileCheck.stats.missingDeclaredHash,
          invalidDeclaredHashPhotos: fileCheck.stats.invalidDeclaredHash,
          missingLocalPhotoFiles: fileCheck.stats.missingFiles,
          hashMismatchPhotos: fileCheck.stats.hashMismatches,
          pathEscapePhotos: fileCheck.stats.pathEscapes,
          notCheckedNoDirPhotos: fileCheck.stats.notCheckedNoDir,
        },
        photos: photosRows,
        fileIntegrity: {
          mode: fileCheck.mode,
          dirProvided: fileCheck.dirProvided,
          checked: fileCheck.checked,
          ok: fileCheck.ok,
          allDeclaredHashesVerified: fileCheck.allDeclaredHashesVerified,
          stats: {
            ...fileCheck.stats,
            totalLocalPhotos: fileCheck.stats.localPhotos,
            checkedLocalPhotos,
          },
          errors: fileCheck.errors,
          warnings: fileCheck.warnings,
          photos: fileCheck.photos,
          note: fileCheck.note,
        },
        ...(appearance ? { appearance } : {}),
        scopeAndLimitations: {
          metadataAudit: '仅审计 detail/module/interior 照片与模型零件的元数据关联及可选磁盘原图 SHA-256 字节完整性。',
          linkageNotVisualMatch: true,
          hashNotVisualMatch: true,
          noGlobalScoring: true,
          noGeometryConfirmation: true,
          appearanceProvided: Boolean(appearance),
          ...(appearance
            ? { appearanceNote: '--regions 仅对人工显式标注的原图归一化色块做局部外观比对，不代表全局轮廓打分或三维几何确认。' }
            : {}),
        },
      };
      await writeJsonAndExit(result, finalOk ? 0 : 1);
    }
    case 'booklet': {
      const f = args[0] || fail('缺少模型文件'); const o = flag('o') || f.replace(/(\.brick)?\.json$/, '') + '.booklet.pdf';
      const geom = String(flag('geom', 'ldraw'));
      if (geom !== 'ldraw' && geom !== 'param') fail(`--geom 只能是 ldraw / param，收到 ${geom}`);
      const model = instructionExport(readJSON(f));
      const baked = geom === 'ldraw' ? bakeFor(model) : null;
      // `booklet()` 返回 DOM `#pages .page` 计数（排版单元），而 `page.pdf()` 按 CSS `@page` 分页，
      // 一个 `.page` 内容超高时会被切成两页 —— 两者本就不等价（实测灯笼 DOM 17 / PDF 19）。
      // 因此 `pages` 一律以**真实 PDF 页数**为准，DOM 计数降级为 `domPages` 诊断字段；
      // 读不到真实页数时（pdfjs 缺失/解析失败）才回退 DOM 计数，并用 `pageCountNote` 明确说明这不是实测值。
      const domPages = await booklet(model, o, baked);
      const pdfPages = await countPdfPages(o);
      const pages = pdfPages ?? domPages;
      out({
        ok: true, file: o, pages, domPages, geom,
        pageCountSource: pdfPages === null ? 'dom-fallback' : 'pdf',
        ...(pages !== domPages
          ? { pageCountNote: `${pdfPages === null
            ? `DOM 计 ${domPages} 个 .page，但读不到 PDF 真实页数（pdfjs-dist 缺失或解析失败），pages 回退为 DOM 计数，不得当作实测值`
            : `DOM 有 ${domPages} 个 .page，真实 PDF 为 ${pages} 页：page.pdf() 按 CSS @page 分页，超高 .page 会被切成多页（pages 取实测 PDF 页数）`}` }
          : {}),
      });
      break;
    }
    case 'photo-init': {
      const dir = flag('dir') || args[0] || fail('缺少照片目录：photo-init <照片目录>');
      const o = flag('o');
      const noSubject = Boolean(flag('no-subject'));
      const ref = flag('reference');
      const model = flag('model');
      const r = await initPhotoSet(dir, {
        noSubject,
        ...(ref ? { reference: ref } : {}),
        ...(model ? { model } : {}),
      });
      if (o) {
        fs.mkdirSync(path.dirname(path.resolve(o)), { recursive: true });
        fs.writeFileSync(o, JSON.stringify(r, null, 2) + '\n');
      }
      out({ ok: true, ...(o ? { file: o } : {}), count: r.photos.length, photoset: r });
      break;
    }
    case 'convert-diagnose': {
      const photos = flag('photos') || fail('缺少 --photos <photos.json>');
      const dir = flag('dir') || fail('缺少 --dir <照片目录>');
      const o = flag('o');
      const bands = Number(flag('bands', 5));
      const geom = String(flag('geom', 'ldraw'));
      const noRender = Boolean(flag('no-render'));
      const bomFlag = flag('bom');
      const edgeGuided = Boolean(flag('edge-guided'));
      const useL4 = Boolean(flag('l4'));
      const wbRectFlag = flag('wb-rect');
      const wbRect = wbRectFlag ? String(wbRectFlag).split(',').map(Number) : null;
      const bomObj = bomFlag ? readJSON(String(bomFlag)) : null;
      const dimsBaseFlag = flag('dims-base');
      let dimsBase;
      if (dimsBaseFlag !== undefined && dimsBaseFlag !== false) {
        if (dimsBaseFlag === true) fail('--dims-base 需要取值：auto / yPlates / xStuds / xz / bottom_xz');
        dimsBase = String(dimsBaseFlag);
        if (!['auto', 'yPlates', 'xStuds', 'xz', 'bottom_xz'].includes(dimsBase)) {
          fail(`--dims-base 只能是 auto / yPlates / xStuds / xz / bottom_xz，收到 ${dimsBase}`);
        }
      }
      const archetypeFlag = flag('archetype');
      let archetype;
      if (archetypeFlag !== undefined && archetypeFlag !== false) {
        if (archetypeFlag === true) fail('--archetype 需要取值：auto / tower / fuselage-wing');
        archetype = String(archetypeFlag);
        if (!['auto', 'tower', 'fuselage-wing'].includes(archetype)) {
          fail(`--archetype 只能是 auto / tower / fuselage-wing，收到 ${archetype}`);
        }
      }
      const photoSet = readJSON(photos);

      if (useL4 && !args[0]) {
        const l4 = await reconstructFromL4Layers({
          photoSet,
          photoDir: dir,
          bom: bomObj,
          wbRect: wbRect && wbRect.length === 4 ? wbRect : null,
          catalog: cat,
        });
        if (o && l4.model) {
          fs.mkdirSync(path.dirname(path.resolve(o)), { recursive: true });
          fs.writeFileSync(o, JSON.stringify(l4.model, null, 2) + '\n');
        }
        out({ ok: l4.ok, mode: 'l4', ...(o ? { file: o } : {}), ...l4 });
        break;
      }

      const f = args[0] || fail('缺少模型文件：convert-diagnose <model.brick.json>');
      const model = readJSON(f);
      const wrFlag = flag('white-rescue');
      // --low-contrast-mask：低对比度/白底白件掩膜增强（Phase 15 包 B）。默认关闭，
      // 显式开启才进 `vh-diagnose` 的 opt-in 支路（掩膜默认口径与旧实现逐像素相同）。
      const lcFlag = Boolean(flag('low-contrast-mask'));
      const r = await diagnoseConversion(model, cat, photoSet, dir, {
        bands,
        geom,
        noRender,
        ...(bomObj ? { bom: bomObj } : {}),
        ...(edgeGuided ? { edgeGuided: true } : {}),
        ...(wbRect && wbRect.length === 4 ? { wbRect } : {}),
        ...(wrFlag !== undefined ? { whiteRescue: Boolean(wrFlag) } : {}),
        ...(lcFlag ? { lowContrastRescue: true } : {}),
      });
      if (o) {
        fs.mkdirSync(path.dirname(path.resolve(o)), { recursive: true });
        fs.writeFileSync(o, JSON.stringify(r, null, 2) + '\n');
      }
      out({ ok: r.ok, ...(o ? { file: o } : {}), ...r });
      break;
    }
    case 'scaffold': {
      // scaffold：照片诊断 → 自动生成可运行的搭建脚手架脚本（弱模型不必从零推三维坐标）
      // 子命令内 -h/--help：只打印本条用法，不落任何文件；不破坏既有参数解析（其余情况仍按缺参报错）
      if (flag('help')) {
        out({
          ok: true,
          command: 'scaffold',
          usage: 'brickkit scaffold --photos <photos.json> --dir <照片目录> [-m <参考模型.brick.json>] -o <脚本.mjs> [--dims WxDxH] [--expected-dims WxDxH] [--aspect-xy 宽/高] [--bands 5|10] [--base-width/--base-depth/--base-height N] [--symmetry diagonalQuad|orthoQuad|mirror] [--no-cap] [--no-visual-hull] [--name x] [--pretty]',
          args: {
            '--photos': '照片清单 JSON（必需），例如 examples/lantern.photos.gt.json',
            '--dir': '照片目录（必需），例如 examples/lantern-photos-gt',
            '-m/--model': '可选：初稿模型 .brick.json；省略则进入纯照片模式',
            '-o/--out': '输出脚手架脚本路径，产物模型默认同名 .brick.json',
            '--model-out': '可选：覆盖产物模型 .brick.json 路径（默认与 -o 同名）',
            '--dims': '绝对尺度 WxDxH（宽格 x 深格 x 高片），如 --dims 10x10x30；同时驱动 Visual Hull 雕刻与脚手架，产物尺寸按此保证',
            '--expected-dims': '已知的真实尺寸 WxDxH：产物 bbox 必须逐轴落在 ±15% 且体积比 ≥ 0.55，否则回包 scaleGate.ok=false 且退出码 1（无锚点时 scaleGate.available=false，不冒充通过、退出码仍为 0）',
            '--aspect-xy': '照片宽/高（与诊断 targetXY 同口径），用于自洽基准高度；省略时纯照片模式会先跑一遍诊断再按实测比值自动重建基准',
            '--bands': '分层色带数量，默认 5',
            '--base-width': '纯照片模式基准模型 X 格数，默认 8（显式传入时同时锚定 xz 反解的 X）',
            '--base-depth': '纯照片模式基准模型 Z 格数，默认同 --base-width（显式传入时同时锚定 xz 反解的 Z）',
            '--base-height': '纯照片模式基准模型 Y 片数，默认按 --aspect-xy 推导，无 aspect 时 15；显式传入时优先级最高',
            '--symmetry': '强制指定顶盖对称模板（diagonalQuad/orthoQuad/mirror）',
            '--no-cap': '不生成顶盖十字，仅铺满顶层',
            '--no-visual-hull': '不跑 Visual Hull 雕刻，退回构型模板/色带骨架（纯降级开关）',
            '--part-accurate': '零件级精确拟合（Track B / B1）：剥壳 + 课程相位/板层 + 目录驱动候选 + BOM 硬约束；默认关闭，默认路径逐位不变',
            '--name': '模型名（写入 meta.name 与默认产物名）',
            '--render': '诊断时额外渲染正交图（较慢）',
            '--pretty': 'JSON 输出美化',
          },
          note: '生成的脚本必须放在 brickkit 仓库内执行（脚本按 import.meta.url 反查目录并 import src/core/builder.js）；仓库外请设置 BRICKKIT_ROOT。',
        });
        process.exit(0);
      }

      const photos = flag('photos') || fail('缺少 --photos <photos.json>');
      const dir = flag('dir') || fail('缺少 --dir <照片目录>');
      const modelPath = flag('m') || flag('model');
      const o = flag('o') || flag('out');
      const nameFlag = flag('name');
      const bandsN = Number(flag('bands', 5));
      const doRender = Boolean(flag('render'));
      const noCap = Boolean(flag('no-cap'));
      const symmetryHint = flag('symmetry');
      const dimsFlag = flag('dims');
      // `flag(name)` 无默认值时返回 undefined —— 用它区分「用户显式给了基准格数」与「用了默认 8/8/15」。
      // 这个区分很关键：显式 --base-width/--base-depth 是用户对绝对尺度的直接声明，必须覆盖凸点反解；
      // 而默认值不能冒充声明，否则纯照片默认路径会永远把 X/Z 钉在 8 格上（绝对尺度失去作用）。
      const baseWFlag = flag('base-width');
      const baseDFlag = flag('base-depth');
      const baseHFlag = flag('base-height');
      const baseW = Number(baseWFlag ?? 8);
      const baseD = Number(baseDFlag ?? baseW);
      const baseH = baseHFlag === undefined ? null : Number(baseHFlag);
      const aspectFlag = flag('aspect-xy');
      const modelOutFlag = flag('model-out');
      const bomFlag = flag('bom');
      const edgeGuided = Boolean(flag('edge-guided'));
      // `--part-accurate`：零件级精确拟合（Track B / B1）。默认关闭，默认路径逐位不变。
      const partAccurate = Boolean(flag('part-accurate'));
      const useL4 = Boolean(flag('l4'));
      const wbRectFlag = flag('wb-rect');
      const wbRect = wbRectFlag ? String(wbRectFlag).split(',').map(Number) : null;
      const bomObj = bomFlag ? readJSON(String(bomFlag)) : null;
      const dimsBaseFlag = flag('dims-base');
      let dimsBase;
      if (dimsBaseFlag !== undefined && dimsBaseFlag !== false) {
        if (dimsBaseFlag === true) fail('--dims-base 需要取值：auto / yPlates / xStuds / xz / bottom_xz');
        dimsBase = String(dimsBaseFlag);
        if (!['auto', 'yPlates', 'xStuds', 'xz', 'bottom_xz'].includes(dimsBase)) {
          fail(`--dims-base 只能是 auto / yPlates / xStuds / xz / bottom_xz，收到 ${dimsBase}`);
        }
      }
      const archetypeFlag = flag('archetype');
      let archetype;
      if (archetypeFlag !== undefined && archetypeFlag !== false) {
        if (archetypeFlag === true) fail('--archetype 需要取值：auto / tower / fuselage-wing');
        archetype = String(archetypeFlag);
        if (!['auto', 'tower', 'fuselage-wing'].includes(archetype)) {
          fail(`--archetype 只能是 auto / tower / fuselage-wing，收到 ${archetype}`);
        }
      }

      const photoSet = readJSON(photos);
      if (!Array.isArray(photoSet.photos) || !photoSet.photos.length) fail(`照片清单 ${photos} 里没有 photos 数组`);
      if (!fs.existsSync(String(dir)) || !fs.statSync(String(dir)).isDirectory()) {
        fail(`--dir 指向的照片目录不存在或不是目录：${dir}`);
      }

      const baseName = nameFlag
        ? String(nameFlag)
        : (o
          ? path.basename(String(o)).replace(/[.]mjs$/, '').replace(/^gen-/, '')
          : path.basename(String(modelPath || photos)).replace(/[.](brick[.]json|photos[.]json|json|gt)$/i, '').replace(/[.]/g, '-'));

      let dims = null;
      if (dimsFlag !== undefined && dimsFlag !== false) {
        if (dimsFlag === true || typeof dimsFlag !== 'string') {
          fail('--dims 缺少取值：需要写成 宽x深x高（格×格×片），例如 --dims 10x10x30');
        }
        dims = parseDimsOverride(String(dimsFlag));
        if (!dims) fail(`--dims 格式非法（收到 "${dimsFlag}"）：需要写成 宽x深x高（格×格×片），每轴 ≥ 2，例如 --dims 10x10x30`);
      }
      // `--expected-dims`：调用方已知的**真实尺寸**（比 --dims 的自我声明更强的独立锚点）。
      // 交给同一份 parseDimsOverride 解析，绝不猜默认值——一个悄悄回退的默认尺寸会把
      // 「已知真实尺寸」变成又一个不可解释的隐含假设。
      const expectedDimsFlag = flag('expected-dims');
      let expectedDims = null;
      if (expectedDimsFlag !== undefined && expectedDimsFlag !== false) {
        if (expectedDimsFlag === true || typeof expectedDimsFlag !== 'string') {
          fail('--expected-dims 缺少取值：需要写成 宽x深x高（格×格×片），例如 --expected-dims 10x10x36');
        }
        expectedDims = parseDimsOverride(String(expectedDimsFlag));
        if (!expectedDims) fail(`--expected-dims 格式非法（收到 "${expectedDimsFlag}"）：需要写成 宽x深x高（格×格×片），每轴 ≥ 2，例如 --expected-dims 10x10x36`);
      }

      // 照片宽/高（与诊断 targetXY 同口径）：用于自洽基准高度。
      // 不给时，纯照片模式先跑一遍诊断读实测 targetXY，再按比值重建基准（见下文 repass）。
      let aspectXY = null;
      if (aspectFlag !== undefined && aspectFlag !== false) {
        if (aspectFlag === true) fail('--aspect-xy 需要取值：照片宽/高（如 0.65）');
        aspectXY = Number(aspectFlag);
        if (!(Number.isFinite(aspectXY) && aspectXY > 0)) fail(`--aspect-xy 必须是正数（收到 ${aspectFlag}）`);
      }
      if (baseH != null && !(Number.isFinite(baseH) && baseH >= 2)) fail(`--base-height 必须是 ≥ 2 的片数（收到 ${baseHFlag}）`);
      if (!(Number.isFinite(baseW) && baseW >= 2)) fail(`--base-width 必须是 ≥ 2 的格数（收到 ${baseWFlag}）`);
      if (!(Number.isFinite(baseD) && baseD >= 2)) fail(`--base-depth 必须是 ≥ 2 的格数（收到 ${baseDFlag}）`);

      if (useL4) {
        const modelRelL4 = (modelOutFlag && modelOutFlag !== true)
          ? path.relative(ROOT, path.resolve(String(modelOutFlag))).replace(/\\/g, '/')
          : path.posix.join('out', `${baseName}.l4.brick.json`);
        const l4 = await reconstructFromL4Layers({
          photoSet,
          photoDir: String(dir),
          dims,
          bom: bomObj,
          wbRect: wbRect && wbRect.length === 4 ? wbRect : null,
          name: baseName,
          catalog: cat,
        });
        const absModel = path.resolve(ROOT, modelRelL4);
        fs.mkdirSync(path.dirname(absModel), { recursive: true });
        if (l4.model) fs.writeFileSync(absModel, JSON.stringify(l4.model, null, 2) + '\n');
        out({ ok: l4.ok, mode: 'l4', modelOut: absModel, layers: l4.layers, stats: l4.stats });
        break;
      }

      let diag = null;
      let mode = 'photo-only';
      // 纯照片模式默认 'auto'：先用正交图凸点周期定绝对尺度，拿不到可靠周期再回退 yPlates。
      // 显式 --dims-base 仍然优先（保持既有语义）；带 -m 参考模型时维持旧默认 yPlates 不变。
      const effectiveDimsBase = dimsBase ?? (modelPath ? undefined : 'auto');
      const wrFlag = flag('white-rescue');
      // --low-contrast-mask：低对比度/白底白件掩膜增强（Phase 15 包 B）。默认关闭。
      const lcFlag = Boolean(flag('low-contrast-mask'));
      const diagOpts = {
        bands: bandsN,
        ...(bomObj ? { bom: bomObj } : {}),
        ...(edgeGuided ? { edgeGuided: true } : {}),
        ...(effectiveDimsBase ? { dimsBase: effectiveDimsBase } : {}),
        ...(archetype ? { archetype } : {}),
        ...(wrFlag !== undefined ? { whiteRescue: Boolean(wrFlag) } : {}),
        ...(lcFlag ? { lowContrastRescue: true } : {}),
        // 显式基准格数同时锚定 xz 反解（solveDimensions 的 baseWidth/baseDepth）。
        // 只在用户真的给了旗标时传：默认值不能冒充用户声明。
        ...(baseWFlag !== undefined && baseWFlag !== false ? { baseWidth: baseW } : {}),
        ...(baseDFlag !== undefined && baseDFlag !== false ? { baseDepth: baseD } : {}),
        // `--dims` 是绝对尺寸声明：必须进诊断（Visual Hull 雕刻靠它定网格），
        // 而不是只进 planScaffold（那样只会改 courses/plates 的坐标，产物仍是反解尺寸）。
        ...(dims ? { dims } : {}),
        // `--no-visual-hull` 是显式降级：不雕刻、直接走模板/色带骨架
        ...(Boolean(flag('no-visual-hull')) ? { noVisualHull: true } : {}),
        // `--part-accurate`：零件级精确拟合（Track B / B1）。默认不传，默认路径逐位不变。
        ...(partAccurate ? { partAccurate: true } : {}),
      };

      if (modelPath) {
        mode = 'with-model';
        const model = readJSON(String(modelPath));
        diag = await diagnoseConversion(model, cat, photoSet, String(dir), {
          ...diagOpts,
          noRender: !doRender,
        });
      } else {
        // 纯照片模式：基准建设、aspectXY 自洽、第二次重跑均在 diagnosePhotoOnly 里（与 MCP 共用一份逻辑）。
        // 早先 CLI/MCP 各写一份，结果 MCP 硬编码 8×8×15、CLI 也把 8×8×15 当铁律，
        // 同一组照片两个入口能得到不同绝对尺度。
        const r = await diagnosePhotoOnly({
          catalog: cat,
          photoSet,
          photoDir: String(dir),
          baseWidth: baseW,
          baseDepth: baseD,
          baseHeight: baseH,
          aspectXY,
          dims,
          diagnose: diagOpts,
          lowContrastRescue: lcFlag,
        });
        diag = r.diag;
      }

      // 实拍分层主色（照片专属，不依赖 3D 模型）：作为色带辅助与纯照片模式的对称线索
      try {
        diag.photoLayers = await analyzeModelLayers(String(dir), photoSet, {
          bands: Math.max(5, bandsN),
          ...(wrFlag !== undefined ? { whiteRescue: Boolean(wrFlag) } : {}),
        });
      } catch (e) {
        diag.photoLayers = null;
      }

      const outRel = o
        ? path.relative(ROOT, path.resolve(String(o))).replace(/\\/g, '/')
        : path.posix.join('scripts', 'gen-' + baseName + '.mjs');
      // 产物模型路径：--model-out 显式覆盖 > -o 同名 .brick.json > 默认 scripts→out 同名
      const modelRel = (modelOutFlag && modelOutFlag !== true)
        ? path.relative(ROOT, path.resolve(String(modelOutFlag))).replace(/\\/g, '/')
        : outRel.replace(/[.]mjs$/, '.brick.json');

      const scaffoldOpts = {
        name: baseName,
        outRel: modelRel,
        dims,
        cap: !noCap,
        // Visual Hull 默认优先（实拍雕刻轮廓 > 构型模板）；--no-visual-hull 显式退回模板/色带骨架。
        ...(Boolean(flag('no-visual-hull')) ? { noVisualHull: true } : {}),
        ...(partAccurate ? { partAccurate: true } : {}),
        ...(symmetryHint && symmetryHint !== true ? { symmetry: String(symmetryHint) } : {}),
        ...(archetype ? { archetype } : {}),
      };

      // 先做一次纯数据规划拿到 dims（planScaffold 是纯函数，代价极低）
      const planInfo0 = planScaffold(diag, scaffoldOpts);

      // ---- 主翼局部证据（B1~B3）：只有顶/底视照片时才跑；结果同时交给规划层与生成代码 ----
      let wingEvidence = null;
      try {
        const planPhotos = (photoSet.photos || []).filter((p) => p && Math.abs(p.elevation ?? 0) >= 70);
        if (planPhotos.length) {
          wingEvidence = await extractWingEvidence({
            photoSet,
            photoDir: String(dir),
            dims: planInfo0.dims,
            catalog: cat,
            opts: { whiteRescue: Boolean(flag('white-rescue')) },
          });
          if (flag('wing-evidence-out')) {
            const wf = String(flag('wing-evidence-out'));
            fs.mkdirSync(path.dirname(path.resolve(wf)), { recursive: true });
            fs.writeFileSync(wf, JSON.stringify(wingEvidence, null, 2) + '\n');
          }
        }
      } catch (e) {
        wingEvidence = { ok: false, reason: 'evidence-extraction-failed: ' + e.message, warnings: [] };
      }
      if (wingEvidence) scaffoldOpts.wingEvidence = wingEvidence;

      const code = generateScaffoldCode(diag, {
        ...scaffoldOpts,
        sources: {
          photos: String(photos).replace(/\\/g, '/'),
          ...(modelPath ? { model: String(modelPath).replace(/\\/g, '/') } : {}),
          script: outRel,
        },
      });

      const outPath = o ? path.resolve(String(o)) : path.resolve(ROOT, outRel);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, code, 'utf8');

      const planInfo = planScaffold(diag, scaffoldOpts);

      // ---- 量纲验收（绝对尺度）：产物 bbox vs 声明 / 已知真实尺寸 ----
      // `diff` 的 pairWith 会按掩膜面积比归一，均匀偏小的模型照样能过 0.6 —— 所以这里用**未归一化**
      // 的绝对尺寸独立核对。产物尺寸取 Visual Hull 拟合件的几何 bbox（computeModelSpan），
      // 不采信 `dimensions`（那是计划层的声明值，历史上正是它掩盖了「计划 10x10x30、实搭 4x4x15」）。
      const vhParts = diag.visualHull?.parts;
      const builtDims = Array.isArray(vhParts) && vhParts.length
        ? (() => {
          try {
            const span = computeModelSpan({ parts: vhParts }, cat);
            return { xStuds: span.xStuds, zStuds: span.zStuds, yPlates: span.yPlates };
          } catch { return null; }
        })()
        : null;
      const scaleGate = evaluateScaleBundle({ built: builtDims, declared: dims, expected: expectedDims });
      // `scalePassed` 只在「真有锚点且真通过」时为 true：无锚点（available:false）不是通过。
      const scalePassed = scaleGate.available === true && scaleGate.ok === true;

      out({
        ok: true,
        mode,
        file: outPath,
        modelOut: path.resolve(ROOT, modelRel),
        ...(dims ? { dimsSpecified: dims } : {}),
        dimensions: { xStuds: planInfo.dims.xStuds, zStuds: planInfo.dims.zStuds, yPlates: planInfo.dims.yPlates },
        ...(planInfo.dimsRaw ? { dimensionsRaw: planInfo.dimsRaw } : {}),
        ...(planInfo.archetype ? { archetype: planInfo.archetype, archetypeReason: planInfo.archetypeReason } : {}),
        // Visual Hull 摘要：`dims`/`dimsSource` 是本次雕刻真正用的绝对尺寸，
        // 用来直接核对 `--dims` 是否真的贯通到雕刻，而不是只改了计划层的坐标。
        ...(diag.visualHull ? {
          visualHull: {
            enabled: diag.visualHull.enabled === true,
            strategyUsed: diag.visualHull.strategyUsed ?? null,
            degraded: diag.visualHull.degraded === true,
            reason: diag.visualHull.reason ?? null,
            dims: diag.visualHull.dims ?? null,
            dimsSource: diag.visualHull.dimsSource ?? null,
            voxels: diag.visualHull.count ?? 0,
            parts: Array.isArray(diag.visualHull.parts) ? diag.visualHull.parts.length : 0,
            // 低对比度掩膜增强的逐视角审计（`--low-contrast-mask` 时才存在这个键）：
            // 只在开启时出现，默认路径的回包字段集合逐字不变。摘出「哪几张被采纳/被拒收、
            // 拒收理由是什么」，让 `--low-contrast-mask` 不再是「开了但不知道发生了什么」。
            ...(Array.isArray(diag.visualHull.lowContrastRescue) ? {
              lowContrastRescue: diag.visualHull.lowContrastRescue.map((r) => ({
                photoId: r.photoId, accepted: r.accepted,
                ...(r.reason ? { reason: r.reason } : {}),
                ...(r.stats ? { baseFg: r.stats.baseFg, newFg: r.stats.newFg, fgRatio: r.stats.fgRatio, growth: r.stats.growth } : {}),
              })),
            } : {}),
          },
        } : {}),
        // Track B / B1：零件级精确拟合摘要。**只在 `--part-accurate` 时出现**——
        // 默认路径的回包必须完全不含这个字段（既有测试按「不得 advertise」断言）。
        ...(partAccurate && diag.visualHull?.fitStats?.partAccurate ? {
          partAccurate: {
            enabled: true,
            familyHistogram: diag.visualHull.fitStats.partAccurate.familyHistogram,
            hollowApplied: diag.visualHull.fitStats.partAccurate.hollowApplied,
            shellThickness: diag.visualHull.fitStats.partAccurate.shellThickness,
            phaseOffset: diag.visualHull.fitStats.partAccurate.phaseOffset,
            plateLayers: diag.visualHull.fitStats.partAccurate.plateLayers,
            bom: diag.visualHull.fitStats.partAccurate.bom,
            ...(diag.visualHull.fitStats.partAccurate.bomUsage ? { bomUsage: diag.visualHull.fitStats.partAccurate.bomUsage } : {}),
            audit: diag.visualHull.fitStats.partAccurate.audit,
          },
        } : {}),
        // 量纲诊断：凸点周期（独立绝对尺度锚点）vs 反解尺寸。skipped 表示本次没有可靠锚点，
        // 不等于通过（与 diff 的空集不得判通过同口径）。
        ...(diag.scaleDiagnosis ? { scale: diag.scaleDiagnosis } : {}),
        ...(diag.scaleAnchor ? { scaleAnchor: diag.scaleAnchor } : {}),
        ...(diag.autoScaleGate ? { autoScaleGate: diag.autoScaleGate } : {}),
        // 量纲验收（绝对尺度 gate）：产物 bbox（`builtDims`）对声明值与已知真实尺寸。
        // `available:false` = 本次没有任何锚点，**不是**通过；`scalePassed` 只有在 available && ok 时才为 true。
        ...(builtDims ? { builtDims } : {}),
        scaleGate,
        scalePassed,
        ...(modelPath ? {} : { baseline: diag.baseline, note: '纯照片模式：绝对尺度由 --dims WxDxH 直接保证产物尺寸；仅给 --base-* 时基准只起比例作用（可用 --aspect-xy 自洽基准高度）' }),
        // 主翼证据摘要（C 阶段要求 CLI/MCP/会话三入口语义一致，故摘要字段固定）
        ...(planInfo.fuselage?.wings ? {
          wings: {
            mode: planInfo.fuselage.wings.mode,
            reason: planInfo.fuselage.wings.reason,
            chordZ: planInfo.fuselage.wings.chordZ ?? null,
            tipLeans: planInfo.fuselage.wings.tipLeans ?? null,
            perSide: planInfo.fuselage.wings.perSide
              ? Object.fromEntries(Object.entries(planInfo.fuselage.wings.perSide).map(([k, v]) => [k, v && {
                part: v.underPart, color: v.underColor, underX0: v.underX0, topX0: v.topX0,
                z0: v.z0, rot: v.rot, span: v.span, chord: v.chord,
                tipColor: v.tipColor, tipExposedStuds: v.tipExposedStuds, confidence: v.confidence,
                alternatives: v.alternatives,
              }]))
              : null,
            evidenceWarnings: planInfo.fuselage.wings.source?.warnings ?? [],
            photoIds: planInfo.fuselage.wings.source?.photoIds ?? [],
          },
        } : {}),
        symmetry: { mode: planInfo.symmetry.mode, reason: planInfo.symmetry.reason, evenCenterX: planInfo.symmetry.evenCenterX, evenCenterZ: planInfo.symmetry.evenCenterZ },
        hole: planInfo.hole,
        courses: planInfo.courses.length,
        topPlates: planInfo.plates.length,
        cap: planInfo.cap
          ? {
            mode: planInfo.cap.mode, part: planInfo.cap.part, len: planInfo.cap.len,
            ...(planInfo.cap.downgrade ? { requestedMode: planInfo.cap.requestedMode, downgrade: planInfo.cap.downgrade } : {}),
          }
          : null,
        bands: planInfo.bands.map((b) => ({ band: b.band, y: [b.yStart, b.yEnd], widthStuds: b.widthStuds, color: b.color, colorName: b.colorName })),
        prescriptions: planInfo.prescriptions.length,
        bytes: code.length,
        next: 'node ' + path.relative(process.cwd(), outPath).replace(/\\/g, '/') + ' → 再跑 validate / diff 迭代',
      });
      // 退出码：只有「确有锚点且未通过」才 1。无锚点（available:false）不阻断——
      // 否则所有不带 --dims/--expected-dims 的历史调用都会被新门禁打成失败，
      // 那会把「未执行量纲验收」误报成「尺度不合格」。
      if (scaleGate.available === true && scaleGate.ok === false) process.exitCode = 1;
      break;
    }
    case 'photo-slice': {
      const photos = args[0] || fail('缺少照片清单：photo-slice <photos.json>');
      const dir = flag('dir') || fail('缺少 --dir <照片目录>');
      const bands = Number(flag('bands', 7));
      const photo = flag('photo');
      const o = flag('o');
      const wrFlag = flag('white-rescue');
      const r = await analyzeModelLayers(dir, photos, {
        bands,
        photo,
        ...(wrFlag !== undefined ? { whiteRescue: Boolean(wrFlag) } : {}),
      });
      if (o) {
        fs.mkdirSync(path.dirname(path.resolve(o)), { recursive: true });
        fs.writeFileSync(o, JSON.stringify(r, null, 2) + '\n');
      }
      out(r);
      break;
    }

    // ---------------- PRD v2：Part Asset v1（ST）----------------
    case 'assets': {
      const sub = args.shift();
      if (sub === 'compile') {
        // assets compile [--out catalog/assets-v1] [--force] [--fixtures [<dir>]]
        // --fixtures 不带值时扫描 catalog/assets-v1/fixtures/（与 src/core/assets-v1/fixtures.js 的
        // DEFAULT_FIXTURES_DIR 一致）；夹具 case 经真实候选引擎执行后才记账（fixtures.js）。
        const longOut = flag('out'), shortOut = flag('o');
        if (longOut !== undefined && shortOut !== undefined) fail('assets compile 的 --out 与 -o 不能同时指定');
        const destination = longOut ?? shortOut ?? 'catalog/assets-v1';
        if (destination === true) fail('assets compile 的 --out/-o 需要输出目录');
        const outDir = path.resolve(ROOT, String(destination));
        const force = Boolean(flag('force'));
        const fixturesOpt = flag('fixtures');
        const fixturesDir = fixturesOpt === true
          ? 'catalog/assets-v1/fixtures'
          : (typeof fixturesOpt === 'string' && fixturesOpt ? fixturesOpt : null);
        if (args.length) fail(`assets compile 未知参数：${args.join(' ')}；使用 --out/-o、--force、--fixtures`);
        const t0 = Date.now();
        try {
          const res = writeAssetStore(ROOT, outDir, {
            force,
            buildOpts: { recordedAt: new Date().toISOString(), ...(fixturesDir ? { fixturesDir } : {}) },
          });
          const verify = verifyStore(outDir);
          out({
            ok: verify.ok, commandOk: true, passed: verify.ok,
            out: path.relative(ROOT, outDir),
            ...(fixturesDir ? { fixturesDir } : {}),
            parts: res.partCount,
            indexBytes: res.indexBytes,
            totalDefinitionBytes: res.totalDefinitionBytes,
            largestDefinitions: res.largestDefinitions,
            stats: res.stats,
            buildWarnings: res.buildWarnings,
            verify: { checked: verify.checked, problemCount: verify.problemCount, problems: verify.problems },
            elapsedMs: res.elapsedMs,
          });
          process.exit(verify.ok ? 0 : 1);
        } catch (e) {
          out({ ok: false, commandOk: false, passed: false, error: e.message, code: e.code });
          process.exit(2);
        }
      }
      if (sub === 'inspect') {
        // assets inspect <partId> [--dir catalog/assets-v1] [--expand]
        const partId = args[0] || fail('缺少零件编号，例如：assets inspect 3001');
        const dir = path.resolve(ROOT, String(flag('dir', 'catalog/assets-v1')));
        try {
          const def = loadDefinition(dir, String(partId), { overridesDir: path.join(dir, 'overrides') });
          const expand = Boolean(flag('expand'));
          out({
            ok: true, commandOk: true, passed: true,
            partId: def.partId, revision: def.revision, contentHash: def.contentHash,
            capabilities: def.capabilities,
            canonicalFrame: def.canonicalFrame,
            geometry: def.geometry,
            collision: { state: def.collision.state, shape: def.collision.shape, boxCount: def.collision.boxes?.length ?? 0, boxes: def.collision.boxes,
              ...(def.collision.complete === false ? { complete: false, limitations: def.collision.limitations } : {}),
            },
            connectorCount: connectorCountOf(def),
            connectorTypes: connectorTypesOf(def),
            ...(expand ? { connectors: expandConnectorGroups(def) } : { groups: def.connectorGroups }),
          });
        } catch (e) {
          out({ ok: false, commandOk: false, passed: false, error: e.message, code: e.code, partId });
          process.exit(e.code === 'missing-asset' ? 1 : 2);
        }
        break;
      }
      if (sub === 'preflight') {
        // assets preflight <bom.json> [--dir catalog/assets-v1] [--for render,collide,assemble]
        const bomFile = args[0] || fail('缺少 BOM 文件 <bom.json>');
        const bomData = readJSON(bomFile);
        const useFor = String(flag('for', 'render,collide,assemble')).split(',').map((s) => s.trim()).filter(Boolean);
        const dir = path.resolve(ROOT, String(flag('dir', 'catalog/assets-v1')));
        const entries = bomData.parts || [];
        const rows = [];
        const issues = [];
        for (const item of entries) {
          const id = String(item.substituteFor || item.ldraw || item.part || item.design || '');
          if (!id) continue;
          const qty = item.qty ?? item.quantity ?? 1;
          let def = null, err = null;
          // A3（G5）：preflight 与 inspect 同参读覆盖层——覆盖后的 collision/能力/revision 才是生效口径
          try { def = loadDefinition(dir, id, { overridesDir: path.join(dir, 'overrides') }); } catch (e) { err = e; }
          if (!def) {
            issues.push({ part: id, qty, code: 'missing-asset', msg: `目录里没有零件 ${id}` });
            rows.push({ part: id, qty, ok: false, blocking: true, caps: null });
            continue;
          }
          const caps = def.capabilities;
          const blockers = [];
          const gaps = [];
          if (useFor.includes('render') && caps.render.state === 'unsupported') blockers.push('render-unsupported');
          if (useFor.includes('render') && caps.render.state === 'inferred') gaps.push('render-parametric-only');
          if (useFor.includes('collide') && caps.collide.state === 'unsupported') blockers.push('collision-unsupported');
          if (useFor.includes('collide') && def.collision.complete === false) gaps.push('collision-incomplete');
          // N3（F3）：gap 标签按实际盒数区分——只有真单盒才报 collision-single-box，多盒代理改报准确标签
          else if (useFor.includes('collide') && caps.collide.state === 'inferred') {
            const collideBoxCount = def.collision.boxes?.length ?? 0;
            gaps.push(collideBoxCount === 1 ? 'collision-single-box' : 'collision-proxy-inferred');
          } else if (useFor.includes('collide') && caps.collide.state === 'assumed') {
            gaps.push('collision-declared-assumed');
          }
          if (useFor.includes('assemble') && caps.assemble.state === 'unsupported') blockers.push('no-connectors');
          if (useFor.includes('assemble') && caps.assemble.state === 'measured') gaps.push('connectors-unverified-by-fixture');
          const ok = blockers.length === 0;
          if (!ok) issues.push({ part: id, qty, code: blockers[0], msg: blockers.join(', ') });
          rows.push({
            part: id, qty, ok, blocking: blockers.length > 0,
            revision: def.revision,
            caps: {
              render: caps.render.state, collide: caps.collide.state, assemble: caps.assemble.state,
              connectorCount: connectorCountOf(def),
              collideDeclared: Boolean(caps.collide?.collisionDeclared),
            },
            gaps,
          });
        }
        const blocking = rows.filter((r) => r.blocking).length;
        const passed = blocking === 0 && rows.length > 0;
        out({
          // commandOk 与 passed 分离：命令跑通不代表目录通过（PRD §5.6）
          ok: passed, commandOk: true, passed,
          bom: path.relative(ROOT, bomFile),
          requested: useFor,
          parts: rows.length,
          blocking,
          stats: {
            renderMeasured: rows.filter((r) => r.caps?.render === 'measured').length,
            // collideVerified 只计非声明豁免（occupies:false → assumed + collisionDeclared，不再虚增）
            collideVerified: rows.filter((r) => r.caps?.collide === 'verified' && !r.caps?.collideDeclared).length,
            assembleMeasured: rows.filter((r) => r.caps?.assemble === 'measured').length,
          },
          issues,
          rows,
          note: 'passed=true 表示本次用途下没有阻塞项；gaps 里的项仍需人工确认，不计为已验证',
        });
        process.exit(passed ? 0 : 1);
      }
      if (sub === 'audit') {
        // assets audit <model.brick.json | *.bom.json> [--dir catalog/assets-v1]
        // B2（G7）：对用件集合输出「能力状态 × 引擎实算盒数 × 覆盖层」三对照差异表。
        // S5a（C5 单位归一后）：生效盒为 LDU（units=ldu 或无覆盖）的用件升级为**坐标级对照**——
        // 引擎 partBoxes 输出（B 帧）经唯一换算口转 LDU 角点帧，与定义生效盒双向覆盖率比对，
        // 容差 0.8 LDU（= core boxesCollide 0.04 格/0.10 片，与 DEFAULT_PROFILE.collisionEpsLdu 同源）；
        // 真实差异如实保留（如 4740 覆盖 44 盒 vs 引擎 1 盒），不做任何静默折算。
        // 仍存在 legacy 格/片覆盖条目的用件维持 P6 unit-mixed warning，只比 state/boxCount。
        const srcFile = args[0] || fail('缺少模型或 BOM 文件，例如：assets audit examples/60239.bom.json');
        const dir = path.resolve(ROOT, String(flag('dir', 'catalog/assets-v1')));
        const doc = readJSON(srcFile);
        const entries = Array.isArray(doc.parts) ? doc.parts : [];
        const ids = [];
        for (const item of entries) {
          const id = String(item?.substituteFor || item?.ldraw || item?.part || item?.design || '');
          if (id && !ids.includes(id)) ids.push(id);
        }
        const rows = [];
        const warnings = [];
        for (const id of ids) {
          let def = null;
          try { def = loadDefinition(dir, id, { overridesDir: path.join(dir, 'overrides') }); } catch (e) {
            rows.push({ part: id, ok: false, error: e.message, code: e.code || 'load-failed' });
            continue;
          }
          const coreDef = cat.parts[id] || null;
          let engineBoxes = null;
          let engineBoxError = null;
          if (coreDef) {
            const auditProbe = { id: '_audit', part: id, color: 0, at: [0, 0, 0], rot: 0, up: '+y', snot: 0 };
            try { engineBoxes = partBoxes(auditProbe, coreDef); } catch (e) { engineBoxError = e.message; }
          }
          const engineBoxCount = engineBoxes ? engineBoxes.length : null;
          const overrideCollisions = (def.overrides || []).filter((o) => o.fields?.collision);
          // 生效单位判定：无覆盖碰撞 → 基线 LDU；有覆盖且已归一（units=ldu，含 grid-plate-corner 换算）→ LDU；
          // legacy 格/片条目（无 units 声明）→ 双单位，只做 state/boxCount 对照
          const unitsLdu = overrideCollisions.length === 0 || def.collision?.units === 'ldu';
          const boxesUnit = unitsLdu
            ? (overrideCollisions.length ? 'LDU（覆盖条目已归一 units=ldu）' : 'LDU（definitions 基线）')
            : 'grid/plate（legacy 覆盖条目，P6 未归一）';
          const boxCount = def.collision.boxes?.length ?? 0;
          const row = {
            part: id,
            revision: def.revision,
            overrideCount: (def.overrides || []).length,
            collide: {
              state: def.capabilities.collide.state,
              boxCount,
              boxesUnit,
              collisionDeclared: Boolean(def.capabilities.collide?.collisionDeclared),
            },
            engine: { boxCount: engineBoxCount, ...(engineBoxError ? { error: engineBoxError } : {}) },
            assemble: {
              state: def.capabilities.assemble.state,
              connectorCount: connectorCountOf(def),
              connectorTypes: connectorTypesOf(def),
              placeableConnectorTypes: def.capabilities.assemble.placeableConnectorTypes ?? null,
              verifiedConnectorTypes: def.capabilities.assemble.verifiedConnectorTypes ?? null,
            },
            mismatch: null,
          };
          if (engineBoxCount !== null && !engineBoxError && engineBoxCount !== boxCount) {
            row.mismatch = `能力层 boxCount=${boxCount}（${boxesUnit}）与引擎 partBoxes 实算 ${engineBoxCount} 盒不一致`
              + (overrideCollisions.length ? '（core 引擎不消费资产覆盖层，属已知边界 C2）' : '（能力层与引擎漂移，需排查）');
            warnings.push({ part: id, kind: 'box-count-mismatch', detail: row.mismatch });
          }
          if (!unitsLdu) {
            row.unitWarning = 'collision.boxes 单位双轨：definitions 基线 LDU vs legacy 覆盖条目 格/片；仅做 state/boxCount 对照，不做坐标级换算（P6）';
            warnings.push({ part: id, kind: 'collision-boxes-unit-mixed', detail: row.unitWarning });
          } else if (engineBoxes && !engineBoxError) {
            // S5a 坐标级对照（LDU 角点帧，双向覆盖率）
            const effBoxes = def.collision.boxes || [];
            const engineLdu = engineBoxesToLdu(engineBoxes);
            const engineCov = engineLdu.map((b) => boxCoverageInUnion(b, effBoxes));
            const assetCov = effBoxes.map((b) => boxCoverageInUnion(b, engineLdu));
            const uncoveredEngine = engineCov.filter((x) => !x.covered);
            const uncoveredAsset = assetCov.filter((x) => !x.covered);
            row.coordinateAudit = {
              mode: overrideCollisions.length ? 'ldu-override' : 'ldu-baseline',
              tolLdu: DEFAULT_PROFILE.collisionEpsLdu,
              engineBoxes: engineLdu.length,
              assetBoxes: effBoxes.length,
              engineToAssetCovered: engineLdu.length - uncoveredEngine.length,
              assetToEngineCovered: effBoxes.length - uncoveredAsset.length,
              uncoveredEngineBoxFractions: uncoveredEngine.map((x) => +x.uncoveredFraction.toFixed(4)).slice(0, 8),
              uncoveredAssetBoxFractions: uncoveredAsset.map((x) => +x.uncoveredFraction.toFixed(4)).slice(0, 8),
            };
          }
          rows.push(row);
        }
        out({
          ok: true, commandOk: true, passed: true,
          source: path.relative(ROOT, path.resolve(ROOT, srcFile)),
          dir: path.relative(ROOT, dir),
          parts: rows.length,
          units: {
            definitionsBaseline: 'LDU（collision.boxes；1 格=20 LDU、1 片=8 LDU）',
            overridesExisting: 'LDU（spec@2 条目 units=ldu；legacy 条目仍为格/片只读兼容并显式告警）',
          },
          warnings,
          rows,
          note: '生效盒为 LDU 的用件做坐标级双向覆盖率对照（容差 0.8 LDU）；legacy 格/片条目维持 P6 双单位告警；'
            + '引擎实算盒数来自 core.partBoxes（与 validate 同源）',
        });
        break;
      }
      if (sub === 'verify') {
        // assets verify [--dir catalog/assets-v1]
        const dir = path.resolve(ROOT, String(flag('dir', 'catalog/assets-v1')));
        const r = verifyStore(dir);
        out({ ok: r.ok, commandOk: true, passed: r.ok, ...r });
        process.exit(r.ok ? 0 : 1);
      }
      if (sub === 'index') {
        // assets index [--json]：只读索引，不加载任何定义
        const dir = path.resolve(ROOT, String(flag('dir', 'catalog/assets-v1')));
        const idx = readIndex(dir);
        out({ ok: true, commandOk: true, passed: true, format: idx.format, version: idx.version, profileId: idx.profileId, parts: idx.parts.length, indexBytes: Buffer.byteLength(JSON.stringify(idx)) });
        break;
      }
      fail(`assets 子命令未知：${sub ?? '(空)'}；可用 compile / inspect / preflight / audit / verify / index`);
      break;
    }

    // ---------------- PRD v2：关系装配 0.3（AS）----------------
    case 'assembly': {
      const sub = args.shift();
      if (sub === 'validate') {
        const f = args[0] || fail('缺少 .assembly.brick.json');
        const src = readJSON(f);
        const r = validateAssembly(src, cat, {
          strictAssembly: Boolean(flag('strict-assembly')),
          photos: flag('photos') ? readJSON(flag('photos')) : null,
        });
        out({ ok: r.ok, commandOk: true, passed: r.ok, ...r, file: path.relative(ROOT, f) });
        process.exit(r.ok ? 0 : 1);
      }
      if (sub === 'compile') {
        const f = args[0] || fail('缺少 .assembly.brick.json');
        const o = flag('o') || f.replace(/\.assembly\.brick\.json$/, '.compiled.brick.json');
        const src = readJSON(f);
        const r = compileToLegacy(src, cat);
        if (!r.ok) {
          out({ ok: false, commandOk: true, passed: false, errors: r.problems, file: path.relative(ROOT, f) });
          process.exit(1);
        }
        fs.mkdirSync(path.dirname(o), { recursive: true });
        fs.writeFileSync(o, JSON.stringify(r.snapshot, null, 2) + '\n', 'utf8');
        // 编译产物必须能过 core 校验才算通过
        const v = validate(r.snapshot, cat);
        out({
          ok: r.ok && v.ok, commandOk: true, passed: v.ok,
          file: path.relative(ROOT, o),
          parts: r.snapshot.parts.length,
          order: r.order,
          losses: r.losses,
          instanceMap: r.instanceMap.slice(0, 20),
          validate: { ok: v.ok, errors: v.errors.length, warnings: v.warnings.length, stats: v.stats },
        });
        process.exit(v.ok ? 0 : 1);
      }
      if (sub === 'inspect') {
        const f = args[0] || fail('缺少 .assembly.brick.json');
        const src = readJSON(f);
        const nodes = expandNodes(src);
        const dag = topoSortPlacements(src, nodes.nodes.map((n) => n.nodePath));
        const cont = checkContainment(src);
        out({
          ok: nodes.ok && dag.ok && cont.ok, commandOk: true, passed: nodes.ok && dag.ok && cont.ok,
          containment: { ok: cont.ok, problems: cont.problems },
          nodes: nodes.nodes.map((n) => ({ path: n.nodePath, partId: n.partId, component: n.componentId })),
          topologicalOrder: dag.order,
          depth: Object.fromEntries(dag.depth || []),
          placementProblems: dag.problems,
        });
        process.exit(nodes.ok && dag.ok && cont.ok ? 0 : 1);
      }
      if (sub === 'recompute') {
        // 对 0.2 模型跑装配树重算（snap/rootAt/mounts），失败原子回滚
        const f = args[0] || fail('缺少 <model.brick.json>');
        const o = flag('o');
        const model = readJSON(f);
        const before = JSON.stringify(model.parts.map((p) => p.at));
        try {
          recompute(model, cat);
        } catch (e) {
          out({ ok: false, commandOk: true, passed: false, code: e.code, error: e.message, parts: e.parts, note: '重算失败：模型未被修改（原子回滚）' });
          process.exit(1);
        }
        if (o) {
          fs.mkdirSync(path.dirname(path.resolve(o)), { recursive: true });
          fs.writeFileSync(o, JSON.stringify(model, null, 2) + '\n', 'utf8');
        }
        const v = validate(model, cat);
        out({ ok: v.ok, commandOk: true, passed: v.ok, changed: before !== JSON.stringify(model.parts.map((p) => p.at)), validate: { ok: v.ok, errors: v.errors.length, warnings: v.warnings.length }, ...(o ? { file: o } : {}) });
        process.exit(v.ok ? 0 : 1);
      }
      fail(`assembly 子命令未知：${sub ?? '(空)'}；可用 validate / compile / inspect / recompute`);
      break;
    }

    // ---------------- PRD v2：候选与动作 C1（EN）----------------
    case 'renderstate': {
      // renderstate <model.brick.json> --az <deg> --el <deg> --target x,y,z --dist <n> --w <px> --h <px>
      //   [--max 24] [--connector-map] [-o out.json] [--state-hash <sha>]
      const f = args[0] || fail('缺少 <model.brick.json>');
      const model = readJSON(f);
      const parseVec = (s, name) => {
        const v = String(s).split(',').map((x) => Number(x.trim()));
        if (v.length !== 3 || v.some((x) => !Number.isFinite(x))) fail(`--${name} 需要三个数字，例如 --${name} 0,2,0；收到 ${s}`);
        return v;
      };
      const need = (k) => {
        const v = flag(k);
        if (v === undefined || v === true) fail(`缺少 --${k}`);
        return v;
      };
      // 注意：flag() 会把命中的 token 从 args 里 splice 掉，同一个 flag 只能读一次。
      // 读第二次会拿到 undefined（曾经因此让 --max 变成 NaN、slice(0,NaN) 静默返回空标号）。
      const maxRaw = flag('max');
      const viewRectRaw = flag('view-rect');
      const ortho = Boolean(flag('ortho'));
      const orthoHalfRaw = flag('ortho-half');
      const stateHashRaw = flag('state-hash');
      const mainRootRaw = flag('main-root');
      const focusRaw = flag('focus-parts');
      const connectorMap = Boolean(flag('connector-map'));
      const includeOccupied = Boolean(flag('include-occupied'));
      const q = {
        model, cat,
        camera: {
          azimuthDeg: Number(need('az')),
          elevationDeg: Number(need('el')),
          target: parseVec(need('target'), 'target'),
          distance: Number(need('dist')),
          width: Number(need('w')),
          height: Number(need('h')),
          ...(viewRectRaw !== undefined && viewRectRaw !== true ? (() => {
            const r = String(viewRectRaw).split(',').map(Number);
            if (r.length !== 4 || r.some((x) => !Number.isFinite(x))) fail('--view-rect 需要 x,y,w,h 四个数字');
            return { viewRect: { x: r[0], y: r[1], width: r[2], height: r[3] } };
          })() : {}),
          mode: ortho ? 'orthographic' : 'perspective',
          ...(ortho ? { orthoHalfHeight: Number(orthoHalfRaw) } : {}),
        },
        // 未显式给 --max 时由引擎取默认 24；给了必须是正整数
        ...(maxRaw !== undefined && maxRaw !== true ? { maxLabels: Number(maxRaw) } : {}),
        ...(stateHashRaw && stateHashRaw !== true ? { stateHash: String(stateHashRaw) } : {}),
        ...(mainRootRaw && mainRootRaw !== true ? { mainRootNodeId: String(mainRootRaw) } : {}),
        includeOccupied,
        ...(focusRaw && focusRaw !== true ? { focus: { nodeIds: String(focusRaw).split(',').map((s) => s.trim()).filter(Boolean) } } : {}),
      };
      const r = renderState(q);
      const payload = connectorMap ? toConnectorMap(r) : r;
      const o = flag('o');
      if (o) { fs.mkdirSync(path.dirname(path.resolve(ROOT, o)), { recursive: true }); fs.writeFileSync(path.resolve(ROOT, o), JSON.stringify(payload, null, 2) + '\n', 'utf8'); }
      out({ ...payload, ...(o ? { writtenTo: o } : {}) });
      process.exit(r.passed ? 0 : 1);
      break;
    }
    case 'candidates': {
      // candidates <model.brick.json> --child <partId> [--parent <id>] [--max 64] [--state state.json] [--b-style]
      const f = args[0] || fail('缺少 <state 或 model.brick.json>');
      const model = readJSON(f);
      const child = flag('child') || fail('缺少 --child <partId>');
      const parentNodeId = flag('parent');
      const max = Number(flag('max', 64));
      const bStyle = Boolean(flag('b-style'));
      const si = inspectFromModel(model, cat, { mainRootNodeId: flag('main-root') });
      const req = { childPartId: String(child), maxResults: max, ...(parentNodeId ? { parentNodeId: String(parentNodeId) } : {}) };
      if (bStyle) {
        const r = enumerateCandidatesForB(si.state, { taskId: String(flag('task', 'cli')), stateHash: si.stateHash, childPartId: String(child), targetRegion: parentNodeId ? { parentInstanceIds: [String(parentNodeId)] } : undefined, maxResults: max }, cat);
        out({ ok: r.ok, commandOk: true, passed: r.ok, stateHash: si.stateHash, candidates: r.candidates, enumerationComplete: r.enumerationComplete, truncated: r.truncated, noSolutionReason: r.noSolutionReason });
        process.exit(r.ok ? 0 : 1);
      }
      const r = enumerateCandidates(si.state, req, cat);
      out({
        ok: r.ok, commandOk: true, passed: r.ok,
        stateHash: si.stateHash,
        count: r.count,
        enumerationComplete: r.enumerationComplete,
        truncated: r.truncated,
        maxResults: r.maxResults,
        noSolutionReason: r.noSolutionReason,
        noSolutionDetail: r.noSolutionDetail,
        capabilityGaps: r.capabilityGaps,
        candidates: r.items.map(({ _placed, ...rest }) => rest),
      });
      process.exit(r.ok ? 0 : 1);
      break;
    }
    case 'apply':
    case 'actions': {
      const sub = cmd === 'apply' ? 'apply' : args.shift();
      if (sub !== 'apply') fail(`actions 子命令未知：${sub ?? '(空)'}；可用 actions apply <model> --request <actions.json> 或 apply <model> --request <actions.json>`);
      const f = args[0] || fail('缺少 <model.brick.json>');
      const reqFile = flag('request') || fail('缺少 --request <actions.json>');
      const model = readJSON(f);
      const request = readJSON(reqFile);
      const mainRootInfo = flag('main-root');
      const si = inspectFromModel(model, cat, { mainRootNodeId: mainRootInfo ? String(mainRootInfo) : (model.parts?.[0]?.id) });
      // 库存可从 --inventory 指定，否则按 BOM 自动生成每 (件号,颜色) 的 token
      let inventory = [];
      const invFile = flag('inventory');
      if (invFile) inventory = readJSON(invFile);
      else {
        const b = bom(model, cat);
        let i = 0;
        for (const row of b) for (let k = 0; k < row.qty; k++) inventory.push({ token: `inv-${++i}-${row.part}-${row.color}`, partId: row.part, color: row.color, state: 'consumed' });
      }
      const ctx = {
        model, cat, stateHash: si.stateHash, state: si.state, inventory,
        taskId: request.taskId, mainRootNodeId: si.state.reachability?.mainRootNodeId || model.parts?.[0]?.id,
        enumerate: (r) => enumerateCandidates(si.state, r, cat),
      };
      const res = applyActions(ctx, request);
      const o = flag('o');
      if (o && res.apply?.committed && res._workingModel) {
        fs.mkdirSync(path.dirname(path.resolve(o)), { recursive: true });
        fs.writeFileSync(o, JSON.stringify(res._workingModel, null, 2) + '\n', 'utf8');
      }
      const { _workingModel, _inventory, ...clean } = res;
      out({ ...clean, ...(o && res.apply?.committed ? { writtenTo: o } : {}) });
      process.exit(res.passed ? 0 : 1);
      break;
    }

    // ---------------- PRD v2：说明书观察与四步流程（B 提供，A 集成入口）----------------
    // 本段只是把 B 的 src/manual-v2/ 公开导出接到 root CLI；不改 B 的实现。
    // 若 B 的模块缺失或导出改名，命令必须明确报"B 模块不可用"，不能静默降级成 mock。
    case 'manual': {
      const sub = args.shift();
      if (sub !== 'extract') fail(`manual 子命令未知：${sub ?? '(空)'}；可用 manual extract <pdf> --bom <bom.json> -o <out.json>`);
      const input = args[0] || fail('缺少说明书 PDF 路径');
      let mod;
      try {
        mod = await import('../src/manual-v2/extractor.js');
      } catch (e) {
        out({ ok: false, commandOk: false, passed: false, error: `B 模块不可用：src/manual-v2/extractor.js 无法加载（${e.message}）`, owner: 'B' });
        process.exit(2);
      }
      if (typeof mod.extractManualObservations !== 'function') {
        out({ ok: false, commandOk: false, passed: false, error: 'B 模块 src/manual-v2/extractor.js 未导出 extractManualObservations', owner: 'B' });
        process.exit(2);
      }
      const bomFile = flag('bom');
      const o = flag('o') || 'out/manual.observations.json';
      try {
        const result = await mod.extractManualObservations(input, bomFile ? { bomFile } : {});
        fs.mkdirSync(path.dirname(o), { recursive: true });
        fs.writeFileSync(o, JSON.stringify(result, null, 2) + '\n', 'utf8');
        out({
          ok: true, commandOk: true, passed: true,
          file: o, owner: 'B',
          format: result.format, setId: result.meta?.setId,
          totalPages: result.sourceDocument?.totalPages,
          observations: result.observations?.length,
          assemblyEvents: (result.observations || []).filter((x) => x.isAssemblyEvent).length,
          note: '观察由 B 的 extractManualObservations 产出；A 只做入口注册与落盘',
        });
      } catch (e) {
        out({ ok: false, commandOk: true, passed: false, error: e.message, owner: 'B' });
        process.exit(1);
      }
      break;
    }
    case 'workflow': {
      const sub = args.shift();
      let mod;
      try {
        mod = await import('../src/manual-v2/workflow.js');
      } catch (e) {
        out({ ok: false, commandOk: false, passed: false, error: `B 模块不可用：src/manual-v2/workflow.js 无法加载（${e.message}）`, owner: 'B' });
        process.exit(2);
      }
      if (sub === 'acceptance') {
        // workflow acceptance <setId> [-o out/acceptance.json]
        const setId = args[0] || fail('缺少 set 编号，例如：workflow acceptance 60239-1');
        if (typeof mod.createAcceptanceCriteria !== 'function') {
          out({ ok: false, commandOk: false, passed: false, error: 'B 模块未导出 createAcceptanceCriteria', owner: 'B' });
          process.exit(2);
        }
        const crit = mod.createAcceptanceCriteria(setId);
        const o = flag('o');
        if (o) { fs.mkdirSync(path.dirname(o), { recursive: true }); fs.writeFileSync(o, JSON.stringify(crit, null, 2) + '\n', 'utf8'); }
        out({ ok: true, commandOk: true, passed: true, owner: 'B', ...(o ? { file: o } : {}), acceptance: crit });
        break;
      }
      if (sub === 'plan') {
        // workflow plan <observations.json> --bom <bom.json> [-o out/build.plan.json]
        const obsFile = args[0] || fail('缺少 observations.json');
        const bomFile = flag('bom') || fail('缺少 --bom <bom.json>');
        if (typeof mod.generateBuildPlan !== 'function') {
          out({ ok: false, commandOk: false, passed: false, error: 'B 模块未导出 generateBuildPlan', owner: 'B' });
          process.exit(2);
        }
        const obs = readJSON(obsFile), bomData = readJSON(bomFile);
        const plan = mod.generateBuildPlan(obs, bomData, {});
        const o = flag('o') || obsFile.replace(/observations\.json$/, 'build.plan.json');
        fs.mkdirSync(path.dirname(o), { recursive: true });
        fs.writeFileSync(o, JSON.stringify(plan, null, 2) + '\n', 'utf8');
        out({
          ok: true, commandOk: true, passed: true, owner: 'B', file: o,
          tasks: plan.tasks?.length ?? plan.submodels?.length ?? null,
          totalParts: plan.criteria?.totalPartsAuthoritative ?? plan.totals?.parts ?? null,
          note: '计划由 B 的 generateBuildPlan 产出；A 只做入口注册与落盘',
        });
        break;
      }
      if (sub === 'audit') {
        // workflow audit <build.plan.json> --receipts <dir>
        const planFile = args[0] || fail('缺少 build.plan.json');
        const dir = flag('receipts') || fail('缺少 --receipts <dir>');
        if (typeof mod.auditTotalAssembly !== 'function') {
          out({ ok: false, commandOk: false, passed: false, error: 'B 模块未导出 auditTotalAssembly', owner: 'B' });
          process.exit(2);
        }
        const plan = readJSON(planFile);
        const receipts = fs.existsSync(dir)
          ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
          : [];
        const res = mod.auditTotalAssembly(plan, receipts);
        out({ ok: res.ok ?? res.passed ?? false, commandOk: true, passed: res.ok ?? res.passed ?? false, owner: 'B', receipts: receipts.length, ...res });
        process.exit((res.ok ?? res.passed) ? 0 : 1);
        break;
      }
      fail(`workflow 子命令未知：${sub ?? '(空)'}；可用 acceptance / plan / audit`);
      break;
    }

    case 'eval-gt': {
      const f = args[0] || fail('缺少待测模型文件：eval-gt <pred.brick.json> --gt <truth.brick.json> [--equiv <equiv.json>] [--photos <photos.json>] [--ceilings <fixture.json> [--model <键>]]');
      const gtFile = flag('gt') || fail('缺少 --gt <truth.brick.json>');
      const equivFile = flag('equiv');
      const photosFile = flag('photos');
      const ceilingsFile = flag('ceilings');
      const modelKey = flag('model');
      const o = flag('o');
      if (ceilingsFile === true) fail('--ceilings 缺路径参数：--ceilings bench/fixtures/part-f1-ceilings.v1.json');
      if (ceilingsFile !== undefined && ceilingsFile !== false && !fs.existsSync(String(ceilingsFile))) {
        fail(`找不到 --ceilings 夹具文件：${ceilingsFile}`);
      }
      if (modelKey === true) fail('--model 缺取值：--model <夹具里的模型键>');
      const predModel = readJSON(f);
      const gtModel = readJSON(String(gtFile));
      const equiv = equivFile ? readJSON(String(equivFile)) : null;
      const photoSet = photosFile ? readJSON(String(photosFile)) : null;
      const res = evaluateAgainstGroundTruth(predModel, gtModel, cat, { equiv, photoSet });
      // `--ceilings` 是可选旁挂结论：不给时回包与旧输出逐字段一致（既有 CLI 调用方不受影响）。
      // 给了就与 `tools/eval-gt.mjs` 的 `--ceilings` 契约 **逐字对齐**（同一份 `tools/part-f1-gate.mjs`、
      // 同样的 fail-closed 语义）：
      //   · 上界条目按真值路径优先、`--model <键>` 兜底；匹配不到是 `ceiling-missing`，**不是**「跳过」；
      //   · 缺任何一条上界（partOnlyMax / partColorMax / connMax）同样 fail-closed；
      //   · 门禁不通过即 exit 1，严禁把「没有上界」或「低于门槛」写成通过。
      if (ceilingsFile !== undefined && ceilingsFile !== false) {
        // 动态 import：不给 `--ceilings` 时连模块解析都不做（保持旧路径零新增开销）。
        const { pickCeilingEntry, evaluatePartF1Gate } = await import('../tools/part-f1-gate.mjs');
        const fixture = readJSON(String(ceilingsFile));
        const entry = pickCeilingEntry(fixture, {
          ...(modelKey !== undefined && modelKey !== false ? { model: String(modelKey) } : {}),
          truthPath: String(gtFile),
        });
        // 与 tools/eval-gt.mjs 同口径：真值路径写进回包，下游（eval-dataset --part-f1 /
        // bench-model-tiers）才能按路径反查上界条目，而不是靠猜模型名。
        res.truthPath = String(gtFile).split(path.sep).join('/');
        res.partF1Gate = evaluatePartF1Gate({ gtReport: res, ceilings: entry });
        res.ceilingsSource = {
          path: String(ceilingsFile).split(path.sep).join('/'),
          matched: Boolean(entry),
          tier: entry?.tier ?? null,
        };
      }
      if (o) {
        fs.mkdirSync(path.dirname(path.resolve(String(o))), { recursive: true });
        fs.writeFileSync(String(o), JSON.stringify(res, null, 2) + '\n');
      }
      out(res);
      if (res.partF1Gate && res.partF1Gate.ok !== true) process.exit(1);
      break;
    }

    case 'edit': {
      // edit <model.brick.json> <add|move|remove|set> [--id p1] [--part 3001] [--color 4] [--at x,y,z] ...
      const f = args[0] || fail('缺少模型文件：edit <model.brick.json> <add|move|remove|set>');
      const op = args[1] || fail('缺少编辑操作 <add|move|remove|set>');
      const model = readJSON(f);
      const parseTriple = (raw, label) => {
        if (raw === undefined || raw === true) return undefined;
        const arr = String(raw).split(',').map((x) => Number(x.trim()));
        if (arr.length !== 3 || arr.some((n) => !Number.isFinite(n))) fail(`--${label} 需要 3 个数字，例如 0,0,0；收到 ${raw}`);
        return arr;
      };
      const spec = {
        op,
        ...(flag('id') && flag('id') !== true ? { id: String(flag('id')) } : {}),
        ...(flag('part') && flag('part') !== true ? { part: String(flag('part')) } : {}),
        ...(flag('color') !== undefined && flag('color') !== true ? { color: Number(flag('color')) } : {}),
        ...(flag('at') !== undefined ? { at: parseTriple(flag('at'), 'at') } : {}),
        ...(flag('delta') !== undefined ? { delta: parseTriple(flag('delta'), 'delta') } : {}),
        ...(flag('on') && flag('on') !== true ? { on: String(flag('on')) } : {}),
        ...(flag('stud') !== undefined && flag('stud') !== true ? { stud: Number(flag('stud')) } : {}),
        ...(flag('receptor') !== undefined && flag('receptor') !== true ? { receptor: Number(flag('receptor')) } : {}),
        ...(flag('under') ? { under: true } : {}),
        ...(flag('rot') !== undefined && flag('rot') !== true ? { rot: Number(flag('rot')) } : {}),
        ...(flag('up') && flag('up') !== true ? { up: String(flag('up')) } : {}),
        ...(flag('snot') !== undefined && flag('snot') !== true ? { snot: Number(flag('snot')) } : {}),
        ...(flag('step') !== undefined && flag('step') !== true ? { step: Number(flag('step')) } : {}),
        ...(flag('module') !== undefined && flag('module') !== true ? { module: String(flag('module')) } : {}),
        ...(flag('status') !== undefined && flag('status') !== true ? { status: String(flag('status')) } : {}),
        ...(flag('note') !== undefined && flag('note') !== true ? { note: String(flag('note')) } : {}),
        ...(flag('evidence') !== undefined && flag('evidence') !== true ? { evidence: String(flag('evidence')).split(',').map((s) => s.trim()).filter(Boolean) } : {}),
        ...(flag('reject-on-new-error') ? { rejectOnNewError: true } : {}),
      };
      const res = editModel(model, catForModel(model), spec);
      if (!res.ok) {
        out(res);
        process.exit(1);
      }
      const dryRun = Boolean(flag('dry-run'));
      const inPlace = Boolean(flag('in-place'));
      const oFlag = flag('o') || flag('out');
      const outFile = inPlace ? f : (oFlag && oFlag !== true ? String(oFlag) : f.replace(/(\.brick)?\.json$/i, '') + '.edited.brick.json');
      if (!dryRun) {
        fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
        fs.writeFileSync(outFile, JSON.stringify(res.model, null, 2) + '\n', 'utf8');
      }
      const { validation: _val, model: _m, ...summary } = res;
      out({ ...summary, dryRun, ...(!dryRun ? { file: outFile } : {}) });
      process.exit(0);
    }
    case 'mcp': {
      const { createMcpServer } = await import('../src/mcp/server.js');
      const server = createMcpServer({ rootDir: ROOT });
      server.startStdio(process.stdin, process.stdout);
      process.stdin.resume();
      await new Promise((resolve) => {
        process.stdin.on('end', resolve);
        process.stdin.on('close', resolve);
      });
      return;
    }
    case 'sample-color': {
      const photoFile = args[0] || fail('缺少照片路径：sample-color <photo> --rect x,y,w,h [--wb-rect x,y,w,h]');
      const rect = flag('rect') || fail('缺少 --rect x,y,w,h');
      const wbRect = flag('wb-rect');
      const topK = Number(flag('top-k', 3));
      const includeTransparent = Boolean(flag('include-transparent'));
      const r = await samplePhotoColor({
        photoPath: path.resolve(photoFile),
        rect,
        wbRect: wbRect && wbRect !== true ? wbRect : null,
        colors: cat.colors,
        includeTransparent,
        topK: Number.isFinite(topK) ? topK : 3,
      });
      out(r);
      break;
    }
    case 'identify': {
      const imgFile = args[0] || fail('缺少裁剪图片路径：identify <cropImage>');
      const wbRect = flag('wb-rect');
      const topK = Number(flag('top-k', 5));
      const includeAll = Boolean(flag('include-all'));
      const allowRemote = Boolean(flag('allow-remote'));
      const remoteEndpoint = flag('remote-endpoint');
      const r = await identifyPart({
        imagePath: path.resolve(imgFile),
        catalog: includeAll ? cat : { parts: cat.curated, colors: cat.colors },
        wbRect: wbRect && wbRect !== true ? wbRect : null,
        topK: Number.isFinite(topK) ? topK : 5,
        allowRemote,
        ...(remoteEndpoint && remoteEndpoint !== true ? { remoteEndpoint: String(remoteEndpoint) } : {}),
      });
      out(r);
      process.exit(r.ok ? 0 : 1);
    }

    case 'mask-gen': {
      const f = args[0] || fail('缺少照片清单：mask-gen <photos.json> --dir <照片目录> --out-dir <掩膜目录>');
      const dir = flag('dir') || fail('缺少 --dir <照片目录>');
      const outDir = flag('out-dir') || fail('缺少 --out-dir <掩膜目录>');
      const photoRaw = flag('photo');
      const photoIds = photoRaw && photoRaw !== true ? String(photoRaw).split(',').map((s) => s.trim()).filter(Boolean) : null;
      const writePhotos = flag('write-photos');
      const force = Boolean(flag('force'));
      const strategy = String(flag('strategy', 'default'));
      const chromaColor = String(flag('chroma', 'auto'));
      const res = await generateExternalMasks(readJSON(f), {
        dir: String(dir),
        outDir: String(outDir),
        photoIds,
        force,
        strategy,
        chromaColor,
      });
      if (writePhotos && writePhotos !== true) {
        const wp = path.resolve(String(writePhotos));
        fs.mkdirSync(path.dirname(wp), { recursive: true });
        fs.writeFileSync(wp, JSON.stringify(res.updatedPhotosSet, null, 2) + '\n', 'utf8');
      }
      const ok = res.failed.length === 0;
      out({
        ok,
        outDir: String(outDir),
        ...(writePhotos && writePhotos !== true ? { writtenPhotos: String(writePhotos) } : {}),
        generated: res.generated,
        failed: res.failed,
        warnings: res.warnings,
      });
      process.exit(ok ? 0 : 1);
    }
    case 'calibration-mat': {
      const theme = String(flag('theme', 'neutral-gray'));
      const o = flag('o') || flag('out');
      const metadata = getCalibrationMatMetadata({ theme });
      const svg = generateCalibrationMatSvg({ theme });
      if (o && o !== true) {
        const outAbs = path.resolve(String(o));
        fs.mkdirSync(path.dirname(outAbs), { recursive: true });
        fs.writeFileSync(outAbs, svg, 'utf8');
      }
      out({
        ok: true,
        theme,
        ...(o && o !== true ? { file: String(o) } : {}),
        svgBytes: Buffer.byteLength(svg, 'utf8'),
        metadata,
      });
      break;
    }
    case 'calibration-mat-detect': {
      const f = args[0] || fail('缺少照片路径：calibration-mat-detect <photo> [--theme neutral-gray|chroma-green|chroma-blue]');
      const theme = String(flag('theme', 'neutral-gray'));
      const abs = path.resolve(String(f));
      if (!fs.existsSync(abs)) fail(`找不到照片文件：${f}`);
      const res = await detectCalibrationMat(fs.readFileSync(abs), { theme });
      out(res);
      process.exit(res.detected ? 0 : 1);
    }
    case 'bom-check': {
      const f = args[0] || fail('缺少模型文件：bom-check <model.brick.json> --bag <file>');
      const bagFile = flag('bag') || fail('缺少 --bag <零件袋文件>');
      const fmtRaw = String(flag('format', 'auto')).toLowerCase();
      const formatMap = {
        auto: 'auto',
        bricklink: 'bricklink-xml',
        'bricklink-xml': 'bricklink-xml',
        rebrickable: 'rebrickable-csv',
        'rebrickable-csv': 'rebrickable-csv',
        json: 'brickkit-json',
        'brickkit-json': 'brickkit-json',
      };
      const format = formatMap[fmtRaw] || fail(`未知 --format ${fmtRaw}（可选 auto / bricklink / rebrickable / json）`);
      if (!fs.existsSync(String(bagFile))) fail(`找不到零件袋文件：${bagFile}`);
      const bag = parseBomBag(fs.readFileSync(String(bagFile), 'utf8'), { format });
      const model = readJSON(f);
      const res = checkModelAgainstBomBag(model, bag, catForModel(model));
      out({
        ...res,
        bagFormat: bag.format,
        bagTotalQty: bag.totalQty,
        unmapped: bag.unmapped,
      });
      process.exit(res.ok ? 0 : 1);
    }
    case 'video-init': {
      const videoFile = args[0] || fail('缺少视频文件：video-init <video> --out-dir <dir>');
      const outDir = flag('out-dir') || fail('缺少 --out-dir <关键帧输出目录>');
      const fps = Number(flag('fps', 2));
      const maxFrames = Number(flag('max', 16));
      if (!Number.isFinite(fps) || fps <= 0) fail(`--fps 必须为正数，收到 ${flag('fps')}`);
      if (!Number.isInteger(maxFrames) || maxFrames < 1) fail(`--max 必须为 >=1 整数，收到 ${flag('max')}`);
      const res = await extractVideoKeyframes(String(videoFile), { outDir: String(outDir), fps, maxFrames });
      out({ ok: true, ...res });
      break;
    }
    case 'mesh-voxelize': {
      const meshFile = args[0] || fail('缺少网格文件：mesh-voxelize <meshFile> [--unit-scale 1] [--target-studs-x N]');
      if (!fs.existsSync(String(meshFile))) fail(`找不到网格文件：${meshFile}`);
      const extName = path.extname(String(meshFile)).toLowerCase();
      let mesh;
      if (extName === '.obj') mesh = parseObjMesh(fs.readFileSync(String(meshFile), 'utf8'));
      else if (extName === '.ply') mesh = parseAsciiPlyMesh(fs.readFileSync(String(meshFile), 'utf8'));
      else if (extName === '.glb') mesh = parseGlbMesh(fs.readFileSync(String(meshFile)));
      else fail(`不支持的网格格式 ${extName || '(无后缀)'}（支持 .obj / .ply / .glb）`);
      const unitScaleMm = Number(flag('unit-scale', 1));
      const targetRaw = flag('target-studs-x');
      const targetStudsX = (targetRaw !== undefined && targetRaw !== true) ? Number(targetRaw) : null;
      const vox = voxelizeMeshToLegoGrid(mesh, { unitScaleMm, targetStudsX });
      const o = flag('o') || flag('out');
      if (o && o !== true) {
        const outAbs = path.resolve(String(o));
        fs.mkdirSync(path.dirname(outAbs), { recursive: true });
        fs.writeFileSync(outAbs, JSON.stringify({
          dims: vox.dims,
          voxelCount: vox.voxelCount,
          scaleMmPerUnit: vox.scaleMmPerUnit,
          occupancy: Array.from(vox.occupancy),
        }) + '\n', 'utf8');
      }
      out({
        ok: true,
        file: String(meshFile),
        format: extName.slice(1),
        vertexCount: mesh.vertexCount,
        triangleCount: mesh.triangleCount,
        dims: vox.dims,
        voxelCount: vox.voxelCount,
        scaleMmPerUnit: vox.scaleMmPerUnit,
        ...(o && o !== true ? { outFile: String(o) } : {}),
      });
      break;
    }
    case 'grill': {
      const photosPath = flag('photos');
      const modelPath = flag('model');
      const diffPath = flag('diff-report');
      const obsPath = flag('observations');
      const answersPath = flag('answers');
      const o = flag('o') || flag('out');
      const photosSet = (photosPath && photosPath !== true) ? readJSON(String(photosPath)) : null;
      const model = (modelPath && modelPath !== true) ? readJSON(String(modelPath)) : null;
      const diffReport = (diffPath && diffPath !== true) ? readJSON(String(diffPath)) : null;
      const observations = (obsPath && obsPath !== true) ? readJSON(String(obsPath)) : null;
      if (answersPath && answersPath !== true) {
        const rawAns = readJSON(String(answersPath));
        const answersList = Array.isArray(rawAns) ? rawAns : (Array.isArray(rawAns?.answers) ? rawAns.answers : fail('--answers 文件必须是数组或含 answers 数组'));
        const prevObs = observations || { format: 'brickbuild-observations', lockedFacts: [] };
        const applied = applyGrillAnswers(prevObs, model, answersList);
        const lockCheck = enforceUserConfirmedLocks(applied.observations, prevObs);
        if (o && o !== true) {
          const outAbs = path.resolve(String(o));
          fs.mkdirSync(path.dirname(outAbs), { recursive: true });
          fs.writeFileSync(outAbs, JSON.stringify(applied.observations, null, 2) + '\n', 'utf8');
        }
        const ok = applied.errors.length === 0 && lockCheck.ok;
        out({
          ok,
          mode: 'apply',
          ...(o && o !== true ? { file: String(o) } : {}),
          ...applied,
          lockCheck,
        });
        process.exit(ok ? 0 : 1);
      }
      const round = Number(flag('round', 1));
      const maxQuestions = Number(flag('max-questions', 3));
      const res = scanGrillCandidates({
        photosSet,
        model,
        diffReport,
        observations,
        round,
        maxQuestions,
      });
      out({ ok: true, mode: 'scan', ...res });
      break;
    }

    case 'help':
    case '--help':
    case '-h': {
      console.log(HELP);
      process.exit(0);
    }

    default: console.log(HELP); process.exit(cmd ? 2 : 0);
  }
}
/** 烘焙模型的 LDraw 几何；目录里一个 .dat 都没有时返回 null（调用方决定报错还是回退） */
function bakeFor(model) {
  const allParts = collectExportParts(model);
  const baked = bakeForBOM(model, catForModel({ ...model, parts: allParts }));
  return baked && baked.parts ? baked : null;
}
/** 嵌入模型；geom='param' 时显式关掉查看器的 LDraw 通道（否则嵌入即默认开启） */
function embed(model, baked, geom = 'ldraw') {
  const html = fs.readFileSync(path.join(ROOT, 'dist/viewer.html'), 'utf8');
  const data = JSON.stringify(model).replace(/</g, '\\u003c');
  const mCat = catForModel(model);
  let catTag = '';
  if (mCat !== cat || localParts) {
    const patch = { ...localParts };
    if (mCat !== cat) for (const id of ['73200', '76382', '3626b', '11303', '2432']) {
      if (mCat.parts[id]) patch[id] = mCat.parts[id];
    }
    // 叠加而非覆盖：dist 构建期的补丁（assets-v1/overrides 覆盖层 + 人仔校准）是基础层，
    // 必须保留；此处只把人仔/局部定义叠在其上（后者优先，同键才覆盖）。
    catTag = `<script>window.__BRICK_CAT_PATCH__=Object.assign(window.__BRICK_CAT_PATCH__||{},${JSON.stringify(patch).replace(/</g, '\\u003c')});</script>`;
  }
  const geomTag = baked ? `<script>window.__LDRAW_GEOM__=${JSON.stringify(baked).replace(/</g, '\\u003c')}</script>` : '';
  const injected = `${catTag}<script>window.__BRICK_MODEL__=${data}</script>${geomTag}<script>window.__GEOM_PARAM__=${geom === 'param'}</script>`;
  if (html.includes('<!--MODEL_SLOT-->')) {
    return html.replace('<!--MODEL_SLOT-->', () => injected);
  }
  return html.replace('<!--MODEL-->', () => injected);
}
async function launchBrowser() {
  const { chromium } = await import('playwright');
  const exe = process.env.CHROMIUM_PATH || ['/usr/local/bin/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
  const extraLib = '/home/administrator/.local/rootfs/usr/lib/x86_64-linux-gnu';
  const env = { ...process.env };
  if (fs.existsSync(extraLib)) env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH ? `${extraLib}:${env.LD_LIBRARY_PATH}` : extraLib;
  return chromium.launch({ executablePath: exe, env, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
}
async function launch(model, baked) {
  const browser = await launchBrowser();
  const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'brickkit-'));
  const tmp = path.join(tmpDir, 'v.html');
  fs.writeFileSync(tmp, embed(model, baked, baked ? 'ldraw' : 'param'));
  return { browser, url: pathToFileURL(tmp).href, tmpDir };
}
/**
 * 关键视角判据（`diff` 的降级豁免审计专用，Phase 16 包 B）。
 *
 * 为什么需要它：`structuralGate`（`src/core/diff/attribution.js`）**只审 `!degraded` 的视角**，
 * 这是刻意的——椭圆保底掩膜产出的 IoU 不代表真实轮廓匹配，拿它做结构否决等于用假证据定罪。
 * 但反过来也留了一个口子：一张**顶视/底视/正交侧视**的照片一旦被判降级，它就从门禁里整段消失，
 * 于是 `diff` 可以在「关键视角根本没量到」的情况下输出 `ok: true` + exit 0。
 * 实测真身：黄灰小飞船默认 `diff` 的 `top_88` 得分仅 `0.273` 却因 `degraded: true` 被豁免，
 * CLI 报 `ok: true`——能力一般的模型会据此以为已经过关。
 *
 * 关键视角 = 顶/底端面（`kind: 'top'|'bottom'` 或 `|elevation| >= 70`）
 *        ∪ 正交四向（`kind === 'exterior'` 且方位角在 0/90/180/270 的 ±10° 内）。
 * 这两类恰恰是「零件位置偏置、端面结构错乱、风车状不对称」最先暴露的地方，
 * 也是面积平均分最容易掩盖的地方。侧向斜视（如 az=45°）不在关键集内——它本就可以由别的视角覆盖。
 *
 * @param {{id?:string, kind?:string, elevation?:number, azimuth?:number}|null} row `report.photos[]` 的一条
 * @returns {boolean}
 */
export function isCriticalDegradedView(row) {
  if (!row || typeof row !== 'object') return false;
  const kind = String(row.kind ?? '');
  if (kind === 'top' || kind === 'bottom') return true;
  const el = Number(row.elevation);
  if (Number.isFinite(el) && Math.abs(el) >= 70) return true;
  if (kind !== 'exterior') return false;
  const az = Number(row.azimuth);
  if (!Number.isFinite(az)) return false;
  const off = Math.abs(((az % 360) + 360) % 360);
  const nearestQuarter = Math.round(off / 90) * 90;
  return Math.abs(off - nearestQuarter) <= 10;
}

/**
 * `degradedAudit`：把所有「因掩膜降级而被 `structuralGate` 豁免的视角」显式记账。
 *
 * 这不是第二套门禁（门禁仍只有 `structuralGate` 一套），而是**证据完整性**的旁挂体检：
 * `totalDegraded = 0` 才说明每一个打上分的视角都真的量到了轮廓。
 * `hasCriticalDegraded` 为真时，`--strict-degraded` 会把它升级成失败（exit 1，`failedBy: 'degraded-critical-view'`）；
 * 不传该开关时保持既有退出码语义，但 `warning` 字段必须说清「存在关键视角降级豁免，建议复核」。
 *
 * @param {Array<object>} photos `report.photos[]`
 * @returns {{totalDegraded:number, degradedViews:string[], degradedCriticalViews:string[],
 *            hasCriticalDegraded:boolean, warning:string|null}}
 */
export function buildDegradedAudit(photos) {
  const rows = Array.isArray(photos) ? photos : [];
  const degraded = rows.filter((r) => r && r.degraded === true);
  const degradedViews = degraded.map((r) => String(r.id ?? r.file ?? '(未命名)'));
  const degradedCriticalViews = degraded.filter(isCriticalDegradedView).map((r) => String(r.id ?? r.file ?? '(未命名)'));
  const totalDegraded = degradedViews.length;
  const hasCriticalDegraded = degradedCriticalViews.length > 0;
  const warning = hasCriticalDegraded
    ? `存在关键视角降级豁免：${degradedCriticalViews.join(', ')} 因掩膜降级（椭圆保底）被 structuralGate 豁免，`
      + '其分数不代表真实轮廓匹配。建议用 diff --white-rescue 或修正 photos.json 的 subject 主体框复核，'
      + '并在结论里注明「这些视角未作数」；确需把它当门禁时加 --strict-degraded。'
    : null;
  return { totalDegraded, degradedViews, degradedCriticalViews, hasCriticalDegraded, warning };
}

/**
 * 读取真实 PDF 的页数（`booklet` 的 `pages` 必须是这个数，不是 DOM `.page` 计数）。
 *
 * 为什么不能用 DOM 计数：`#pages .page` 是**排版单元**，而 `page.pdf()` 按 CSS `@page`
 * 分页——一个 `.page` 若内容超过一页高，Chromium 会把它切成两页。实测真身：
 * 灯笼 DOM 17 个 `.page`，实际 PDF 19 页；本轮 `booklet --geom param` 小模型 DOM 4 个 `.page`、PDF 6 页。
 * 回包写 17 而文件是 19，下游（尤其是「页数对不对」这种验收判据）就会拿虚报的数字当证据。
 *
 * 依赖 `pdfjs-dist` 的 **legacy** 构建：v6 主构建用了 `Promise.try`（需 Node 24+），
 * 本仓库 Node 22 实测只能走 `legacy/build/pdf.mjs`（`tools/manual-pages.mjs` 已钉住同一结论）。
 *
 * @param {string} pdfPath 已落盘的 PDF
 * @returns {Promise<number|null>} 解析失败返回 null（调用方据此保底并给出 `pageCountNote`，绝不编造页数）
 */
export async function countPdfPages(pdfPath) {
  const entry = path.join(ROOT, 'node_modules/pdfjs-dist/legacy/build/pdf.mjs');
  if (!fs.existsSync(entry)) return null;
  try {
    const pdfjs = await import(pathToFileURL(entry).href);
    const doc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(pdfPath)), disableFontFace: true }).promise;
    const n = Number(doc.numPages);
    if (doc.destroy) await doc.destroy().catch(() => {});
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

async function booklet(model, outFile, baked) {
  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  const { browser, url, tmpDir } = await launch(model, baked);
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errs = [];
    page.on('pageerror', (e) => errs.push(`pageerror: ${e.message}`));
    page.on('requestfailed', (req) => errs.push(`requestfailed: ${req.url()} (${req.failure()?.errorText || 'failed'})`));
    page.on('response', (res) => { if (res.status() >= 400) errs.push(`http ${res.status()}: ${res.url()}`); });
    await page.goto(url + '#view=book');
    try {
      await page.waitForFunction(() => window.__bookReady === true, null, { timeout: 300000 });
      await page.waitForFunction(() => [...document.querySelectorAll('#pages img')].every((img) => img.complete && img.naturalWidth > 0), null, { timeout: 60000 });
    } catch (waitErr) {
      const details = errs.length ? `; 页面/资源错误: ${errs.join(' | ')}` : '';
      throw new Error(`booklet 等待说明书就绪超时/失败 (${waitErr.message})${details}`);
    }
    await page.evaluate(() => document.fonts.ready);
    const n = await page.locator('#pages .page').count();
    await page.emulateMedia({ media: 'print' });
    await page.pdf({ path: outFile, printBackground: true, preferCSSPageSize: true });
    if (errs.length) throw new Error(errs.join('\n'));
    return n;
  } finally {
    await browser.close().catch(() => {});
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
function computeOpenStuds(model, stepMax = null, filterParts = null) {
  const active = (model.parts || []).filter((p) => p && cat.parts[p.part] && (stepMax === null || p.step <= stepMax));
  const connMap = new Map();
  for (const p of active) connMap.set(p.id, partConnectors(p, cat.parts[p.part]));
  const close = (p1, p2) => Math.abs(p1[0] - p2[0]) <= 0.08 && Math.abs(p1[1] - p2[1]) <= 0.20 && Math.abs(p1[2] - p2[2]) <= 0.08;
  const open = [];
  for (const p of active) {
    if (filterParts && !filterParts.has(p.id)) continue;
    const conn = connMap.get(p.id);
    for (const s of conn.studs) {
      let occupied = false;
      for (const q of active) {
        if (q.id === p.id) continue;
        const qConn = connMap.get(q.id);
        if (qConn.receptors.some((r) => close(s.pos, r.pos))) { occupied = true; break; }
      }
      if (!occupied) {
        open.push({ id: p.id, part: p.part, stud: s.index, kind: s.kind, dir: s.dir, pos: s.pos, label: `${p.id}#${s.index}` });
      }
    }
  }
  return open;
}
async function render(model, q, outFile, baked, openStuds = null) {
  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  const rawTimeout = process.env.BRICKKIT_RENDER_TIMEOUT_MS;
  const timeoutMs = (rawTimeout != null && rawTimeout !== '' && Number.isFinite(Number(rawTimeout)) && Number(rawTimeout) > 0)
    ? Number(rawTimeout)
    : 30000;
  const { browser, url, tmpDir } = await launch(model, baked);
  try {
    const w = +(q.get('w') || 1200), h = +(q.get('h') || 900);
    const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
    const errs = [];
    page.on('pageerror', (e) => errs.push(`pageerror: ${e.message}`));
    page.on('requestfailed', (req) => errs.push(`requestfailed: ${req.url()} (${req.failure()?.errorText || 'failed'})`));
    page.on('response', (res) => { if (res.status() >= 400) errs.push(`http ${res.status()}: ${res.url()}`); });
    await page.goto(url + '#' + q.toString());
    try {
      await page.waitForFunction(() => window.__shotReady === true, null, { timeout: timeoutMs });
    } catch (waitErr) {
      const details = errs.length ? `; 页面/资源错误: ${errs.join(' | ')}` : '';
      throw new Error(`render 等待画面就绪超时/失败 (${waitErr.message})${details}`);
    }
    if (Array.isArray(openStuds) && openStuds.length) {
      await page.evaluate((studs) => {
        const stage = document.querySelector('#stage');
        const glCanvas = document.querySelector('#c');
        const w = glCanvas.clientWidth || glCanvas.width, h = glCanvas.clientHeight || glCanvas.height;
        const ov = document.createElement('canvas');
        ov.width = w; ov.height = h;
        ov.style.cssText = `position:absolute;left:0;top:0;width:${w}px;height:${h}px;pointer-events:none;z-index:99`;
        stage.style.position = 'relative';
        stage.appendChild(ov);
        const ctx = ov.getContext('2d');
        ctx.font = 'bold 11px monospace';
        ctx.textBaseline = 'middle';
        const dirColors = { '+y': '#0055d4', '-y': '#7a00b8', '+x': '#d40000', '-x': '#c45100', '+z': '#008033', '-z': '#007a87' };
        const projected = studs.map((s) => ({ ...s, pt: window.brickkit.projectWorldPoint(s.pos[0], s.pos[1], s.pos[2]) }))
          .filter((s) => s.pt && s.pt.z >= -1 && s.pt.z <= 1 && s.pt.x >= 4 && s.pt.x <= w - 4 && s.pt.y >= 4 && s.pt.y <= h - 4)
          .sort((a, b) => b.pt.z - a.pt.z);
        for (const s of projected) {
          const { x, y } = s.pt;
          const bg = dirColors[s.dir] || '#222';
          ctx.fillStyle = '#fff';
          ctx.beginPath(); ctx.arc(x, y, 3.5, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = bg;
          ctx.beginPath(); ctx.arc(x, y, 2.2, 0, Math.PI * 2); ctx.fill();
          const text = s.label;
          const tw = ctx.measureText(text).width + 6;
          const th = 14;
          const bx = Math.min(w - tw - 2, Math.max(2, x + 5));
          const by = Math.min(h - th - 2, Math.max(2, y - th / 2));
          ctx.fillStyle = 'rgba(255,255,255,0.88)';
          ctx.strokeStyle = bg;
          ctx.lineWidth = 1.2;
          ctx.fillRect(bx, by, tw, th);
          ctx.strokeRect(bx, by, tw, th);
          ctx.fillStyle = bg;
          ctx.fillText(text, bx + 3, by + th / 2);
        }
      }, openStuds);
      await page.locator('#stage').screenshot({ path: outFile });
    } else {
      await page.locator('#c').screenshot({ path: outFile });
    }
    const stat = await page.evaluate(() => (typeof window.__geomStat === 'object' ? window.__geomStat : null)).catch(() => null);
    if (errs.length) throw new Error(errs.join('\n'));
    return stat;
  } finally {
    await browser.close().catch(() => {});
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
// 只在**作为入口执行**时跑主流程：被单测 import 时只暴露纯函数
// （`buildDegradedAudit` / `isCriticalDegradedView` / `countPdfPages`），
// 否则 import 这个文件会立刻按测试进程的 argv 解析子命令并 exit，纯函数就完全无法单测。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => fail(e.message));
}
