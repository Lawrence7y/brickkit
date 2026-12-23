/**
 * @fileoverview BrickKit 标准 MCP (Model Context Protocol) JSON-RPC 2.0 服务端（T-H4 / W2.2）。
 * 支持 stdio 通信（换行分隔 JSON-RPC 2.0 与 Content-Length 帧兼容），暴露全链路确定性工具与只读资源。
 * 严格禁止向 stdout 打印非协议日志。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  validate, checkPhotos, bom, PHOTO_SLOTS, partBoxes, partConnectors, snapPart, mergeCatalogParts, toLDraw,
} from '../core/core.js';
import { planAutoSteps } from '../core/builder.js';
import { editModel } from '../core/model-edit.js';
import { runDiff, calibratePhoto } from '../core/diff.js';
import { searchByDimensions } from '../core/dimension-search.js';
import { searchCatalogParts } from '../core/catalog/search-catalog.mjs';
import { doorInterfaceReport } from '../core/door-interface-report.mjs';
import { applyMinifigCavityCalibration } from '../core/minifig-native-interfaces.js';
import { checkObservations } from '../core/observations.js';
import { validateObservationSet } from '../core/convert/vlm/observation-schema.js';
import { proposeParts } from '../core/convert/vlm/propose-parts.js';
import { checkPhotoTier, filterCatalogByBom, PHOTO_TIERS } from '../core/photo-tiers.js';
import { checkPlan } from '../../tools/extract-plan.mjs';
import { inspectFromModel } from '../core/actions-v1/state.js';
import { enumerateCandidates } from '../core/actions-v1/candidates.js';
import { applyActions } from '../core/actions-v1/apply.js';
import {
  initPhotoSet, diagnoseConversion, analyzeModelLayers, generateScaffoldCode, planScaffold,
} from '../core/photo-convert.js';
import { diagnosePhotoOnly } from '../core/convert/photo-baseline.js';
import { parseDimsOverride } from '../core/convert/scale-gate.js';
import { reconstructFromL4Layers } from '../core/convert/l4-layers.js';
import { extractWingEvidence } from '../core/convert/wing-evidence.js';
import { samplePhotoColor } from '../core/sample-color.js';
import { identifyPart } from '../core/identify-part.js';
import { toLDrawWithPose } from '../ldraw/derived-export.mjs';
import { createLoopContext } from '../../tools/photo-loop/protocol.mjs';
import { runOptimize } from '../../tools/photo-optimize.mjs';
import { preflightPhotoMasks } from '../core/photos/mask-preflight.js';
import { generateExternalMasks } from '../core/photos/mask-gen.js';
import { generateCalibrationMatSvg, getCalibrationMatMetadata } from '../core/photos/calibration-mat.js';
import { detectCalibrationMat } from '../core/photos/calibration-mat-detect.js';
import { parseBomBag, checkModelAgainstBomBag } from '../core/bom-import.js';
import { applyGrillAnswers, enforceUserConfirmedLocks } from '../core/grill/ledger.js';
import { scanGrillCandidates } from '../core/grill/scanner.js';
import { renderModelViews, cropPhotoWithGrid, encodePngForMcp, renderRegionComparisonPng, renderCatalogContactSheet, renderMechanismPreview } from '../core/mcp-visual.js';
import {
  loadColorAvailabilityIndex, auditColorAvailability, normalizePartId, loadLdrawColorTable,
} from '../core/audit/color-availability.js';
import { manageModule, discoverMechanisms, manageMechanism } from '../core/module-mech-edit.js';
import { analyzeRegionalInternalFit } from '../core/diff/regional-internal.js';
import { extractPhotoMask, MASK_HEIGHT } from '../core/diff/mask-extract.js';
import { createRenderSession, createCpuRenderSession, getModelGeometries } from '../core/diff/render-session.js';
import { prepareRender, rotatePrepared, pairWith } from '../core/diff/attribution.js';
import { padMask } from '../core/diff/metrics.js';
import { listMcpPrompts, getMcpPrompt } from './prompts.js';
import { createPhotoChoicesTool } from './photo-choices.js';
import {
  gateScaffoldHypotheses, gateScaffoldObservations, gateScaffoldStructureSearch,
  verifyScaffoldHypothesesApplied, verifyScaffoldPriorsApplied, verifyScaffoldStructureApplied,
} from './scaffold-observations.js';
import { evaluatePartF1Gate } from '../../tools/part-f1-gate.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '../..');

function matchesJsonType(value, type) {
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return typeof value === 'object' && value !== null && !Array.isArray(value);
  if (type === 'string') return typeof value === 'string';
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'null') return value === null;
  return true;
}

/**
 * JSON-RPC 层只做参数类型 / enum 校验（仓库约定：数值范围、长度等业务约束由工具 handler 返回具名业务错误码）。
 */
function validateSchemaArgs(args, schema) {
  if (!schema) return null;
  if (args === undefined || args === null) args = {};
  if (typeof args !== 'object' || Array.isArray(args)) {
    return 'arguments 必须是 JSON 对象';
  }
  const req = Array.isArray(schema.required) ? schema.required : [];
  for (const key of req) {
    if (args[key] === undefined || args[key] === null) {
      return `缺少必填参数：${key}`;
    }
  }
  const props = schema.properties || {};
  if (schema.additionalProperties === false) {
    for (const k of Object.keys(args)) {
      if (!Object.hasOwn(props, k)) return `不支持未知参数：${k}`;
    }
  }
  for (const [k, def] of Object.entries(props)) {
    const v = args[k];
    if (v === undefined) continue;
    if (def.type !== undefined) {
      const types = Array.isArray(def.type) ? def.type : [def.type];
      if (!types.some((t) => matchesJsonType(v, t))) {
        return `参数 ${k} 类型应为 ${types.join(' / ')}，收到 ${Array.isArray(v) ? 'array' : typeof v}`;
      }
    }
    if (Array.isArray(def.enum) && !def.enum.includes(v)) return `参数 ${k} 必须是 [${def.enum.join(', ')}] 之一，收到 ${v}`;
  }
  return null;
}

/** 解析符号链接/junction 后的真实路径；不存在的尾段通过最近已存在祖先的真实路径拼接。 */
function canonicalizeForBoundary(targetPath) {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(abs);
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
    const parent = path.dirname(abs);
    if (parent === abs) throw err;
    return path.resolve(canonicalizeForBoundary(parent), path.basename(abs));
  }
}

export function createMcpServer({ rootDir = DEFAULT_ROOT, allowedRoots = [] } = {}) {
  const ROOT = path.resolve(rootDir);
  const SAFE_ROOTS = [ROOT, path.resolve(os.tmpdir()), ...(Array.isArray(allowedRoots) ? allowedRoots.map((r) => path.resolve(r)) : [])];
  const isWithin = (base, target) => {
    const rel = path.relative(base, target);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  const CANONICAL_SAFE_ROOTS = SAFE_ROOTS.map((base) => canonicalizeForBoundary(base));
  const resolveFile = (p) => {
    if (typeof p !== 'string' || !p.trim()) throw new Error('文件路径不能为空');
    const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(ROOT, p);
    if (!SAFE_ROOTS.some((base) => isWithin(base, abs))) {
      throw new Error(`路径越界：拒绝访问工作区与临时目录之外的路径 (${p})`);
    }
    // 防 symlink / junction 绕过：不仅看词法路径，还看解析后的真实落点（含写入路径的最近已存在祖先）。
    let canonical;
    try {
      canonical = canonicalizeForBoundary(abs);
    } catch {
      throw new Error(`路径越界：无法解析目标路径的真实位置 (${p})`);
    }
    if (!CANONICAL_SAFE_ROOTS.some((base) => isWithin(base, canonical))) {
      throw new Error(`路径越界：目标真实路径超出工作区与允许目录 (${p})`);
    }
    return abs;
  };
  const resolvePhotoFile = (file, dir) => {
    if (typeof file !== 'string' || !file.trim()) return '';
    const candidate = path.isAbsolute(file) ? file : (dir ? path.join(dir, file) : file);
    return resolveFile(candidate);
  };
  const assertSafePathSegment = (val, label = 'id') => {
    if (typeof val !== 'string' || !val.trim()) return;
    if (/[/\\:\0]/.test(val) || val === '.' || val.includes('..')) {
      throw new Error(`路径越界：${label} 包含非法路径字符 (${val})`);
    }
  };
  const assertSafePhotoSet = (photoSet, dir, outDir = null) => {
    if (!photoSet || !Array.isArray(photoSet.photos)) return photoSet;
    const baseDir = dir ? resolveFile(dir) : null;
    const safeOutDir = outDir ? resolveFile(outDir) : null;
    for (const p of photoSet.photos) {
      if (!p || typeof p !== 'object') continue;
      if (p.id !== undefined) assertSafePathSegment(String(p.id), '照片 id');
      if (safeOutDir && p.id) {
        const outFile = path.resolve(safeOutDir, `${p.id}.png`);
        if (!isWithin(safeOutDir, outFile)) {
          throw new Error(`路径越界：照片输出路径超出目标目录 (${p.id})`);
        }
      }
      if (p.file) resolvePhotoFile(p.file, baseDir);
      if (typeof p.foregroundMask === 'string' && p.foregroundMask.trim()) resolvePhotoFile(p.foregroundMask, baseDir);
      else if (p.foregroundMask && typeof p.foregroundMask === 'object' && p.foregroundMask.file) {
        resolvePhotoFile(p.foregroundMask.file, baseDir);
      }
      for (const k of ['mask', 'maskFile', 'externalMask', 'maskPath']) {
        if (typeof p[k] === 'string' && p[k].trim()) resolvePhotoFile(p[k], baseDir);
      }
    }
    return photoSet;
  };
  const readJSON = (p) => JSON.parse(fs.readFileSync(resolveFile(p), 'utf8'));

  const extFile = path.join(ROOT, 'catalog/parts-ldraw.json');
  const ext = fs.existsSync(extFile) ? readJSON(extFile).parts : {};
  const curated = readJSON(path.join(ROOT, 'catalog/parts.json')).parts;
  const cat = {
    parts: mergeCatalogParts(ext, curated),
    colors: readJSON(path.join(ROOT, 'catalog/colors.json')).colors,
    curated,
    ext,
  };
  let _cavityCat = null;
  /**
   * 是否需要对目录套用人仔空腔标定（`applyMinifigCavityCalibration`）。
   *
   * 历史实现判的是 `m.meta.generator === 'scripts/gen-60239-manual-v3.mjs'`——把某一套模型的
   * 生成脚本名当成能力开关，等于「只有这份模型能得到正确几何」。这里改成**能力/数据判定**：
   *   1. 模型自带 `meta.minifigCavityCalibration` 显式声明（作者已知需要标定）；
   *   2. 模型里真有人仔姿态实例（`pose` 非站姿）——姿态盒/姿态承榫孔只存在于标定后的目录；
   *   3. 模型里真有「会被标定改写几何」的件号——件号集合从数据文件
   *      `src/core/minifig-cavity-boxes.json` 的 `parts` 键现取，**不在代码里硬编码任何件号**。
   * 三条任一成立即标定；否则用原目录（标定器本身有 180ms 量级的量测开销，不能无条件打开）。
   */
  const CAVITY_CALIBRATED_PART_IDS = (() => {
    try {
      // 用仓库自身的数据文件（随源码分发的受控材料），不用 rootDir：rootDir 是工作区，
      // 标定件号集合是代码侧的几何事实，跟着代码走才不会在临时工作区里静默变空集。
      const f = path.join(DEFAULT_ROOT, 'src/core/minifig-cavity-boxes.json');
      if (!fs.existsSync(f)) return new Set();
      return new Set(Object.keys(JSON.parse(fs.readFileSync(f, 'utf8')).parts || {}));
    } catch {
      return new Set();
    }
  })();
  const hasNonStandingPose = (p) => {
    const raw = p?.pose;
    if (raw === undefined || raw === null) return false;
    const name = typeof raw === 'object' ? raw.name : raw;
    if (typeof name !== 'string' || !name.trim()) return typeof raw === 'object' ? true : false;
    return !['stand-v1', 'default'].includes(name.trim());
  };
  const modelNeedsMinifigCavityCalibration = (m) => {
    if (m?.meta?.minifigCavityCalibration) return true;
    const parts = Array.isArray(m?.parts) ? m.parts : [];
    return parts.some((p) => hasNonStandingPose(p) || CAVITY_CALIBRATED_PART_IDS.has(String(p?.part)));
  };
  const catForModel = (m) => {
    if (modelNeedsMinifigCavityCalibration(m)) {
      _cavityCat ||= { ...applyMinifigCavityCalibration(cat).catalog, curated, ext };
      return _cavityCat;
    }
    return cat;
  };
  /** 供测试/诊断读取：本服务实例认定的「需标定件号集合」与判定结果（纯只读，不参与工具逻辑）。 */
  const minifigCalibrationPolicy = (m) => ({
    calibratedPartIds: [...CAVITY_CALIBRATED_PART_IDS],
    needsCalibration: modelNeedsMinifigCavityCalibration(m),
  });

  const ifacePath = path.join(ROOT, 'catalog/interfaces.json');
  const ifaceData = fs.existsSync(ifacePath) ? readJSON(ifacePath) : null;
  const doorReport = ifaceData ? (model, catalog) => doorInterfaceReport(model, catalog, ifaceData) : null;

  const loadModelInput = (args) => {
    if (args.model && typeof args.model === 'object') return args.model;
    if (args.modelPath) return readJSON(args.modelPath);
    throw new Error('缺少 model 或 modelPath');
  };
  const loadPhotoSetInput = (args) => {
    if (args.photoSet && typeof args.photoSet === 'object') return args.photoSet;
    if (args.photosPath) return readJSON(args.photosPath);
    return null;
  };
  const loadAvailabilityInput = (args = {}) => {
    const availPath = args.colorAvailabilityPath || args.availabilityPath;
    if (availPath) {
      const abs = resolveFile(availPath);
      if (!fs.existsSync(abs)) throw new Error(`找不到可买性数据文件：${availPath}`);
      return loadColorAvailabilityIndex(fs.readFileSync(abs, 'utf8'));
    }
    if (args.availability && typeof args.availability === 'object') {
      return loadColorAvailabilityIndex(args.availability);
    }
    if (typeof args.availabilityCsv === 'string' && args.availabilityCsv.trim()) {
      return loadColorAvailabilityIndex(args.availabilityCsv);
    }
    return null;
  };

  const TOOLS = [
    {
      name: 'catalog_search',
      description: '检索 BrickKit 零件目录（尺寸 2x4/h=3 与连接器能力过滤），可选离线颜色可买性过滤与视觉选件图版（3/4 + 顶视 Contact Sheet）。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          all: { type: 'boolean' },
          scope: { type: 'string', enum: ['curated', 'recommended', 'all'] },
          hasConnectors: { type: 'boolean' },
          hasClips: { type: 'boolean' },
          hasBars: { type: 'boolean' },
          hasSideStuds: { type: 'boolean' },
          hasPins: { type: 'boolean' },
          hasHoles: { type: 'boolean' },
          hasBalls: { type: 'boolean' },
          hasSockets: { type: 'boolean' },
          limit: { type: 'integer' },
          includeImage: { type: 'boolean' },
          previewLimit: { type: 'integer' },
          previewColor: { type: 'integer' },
          dualView: { type: 'boolean' },
          noBrowser: { type: 'boolean' },
          colorAvailabilityPath: { type: 'string' },
          colorFilter: { type: 'integer' },
          strictAvailability: { type: 'boolean' },
        },
      },
      handler: async (args) => {
        const { rows: list, meta } = searchCatalogParts({
          curated: cat.curated,
          merged: cat.parts,
          query: args.query || '',
          all: Boolean(args.all),
          scope: typeof args.scope === 'string' ? args.scope : null,
          filters: {
            hasConnectors: Boolean(args.hasConnectors),
            hasClips: Boolean(args.hasClips),
            hasBars: Boolean(args.hasBars),
            hasSideStuds: Boolean(args.hasSideStuds),
            hasPins: Boolean(args.hasPins),
            hasHoles: Boolean(args.hasHoles),
            hasBalls: Boolean(args.hasBalls),
            hasSockets: Boolean(args.hasSockets),
          },
        });
        let filtered = list;
        if (args.colorAvailabilityPath) {
          let availIdx;
          try {
            availIdx = loadAvailabilityInput(args);
          } catch (err) {
            return { ok: false, error: err.message };
          }
          if (availIdx) {
            const next = [];
            for (const item of list) {
              const set = availIdx.get(normalizePartId(item.part || item.partId));
              const enriched = {
                ...item,
                availableColorsCount: set ? set.size : null,
                ...(Number.isInteger(args.colorFilter) ? { colorAvailable: set ? set.has(args.colorFilter) : null } : {}),
              };
              if (Number.isInteger(args.colorFilter)) {
                if (enriched.colorAvailable === false) continue;
                if (args.strictAvailability === true && enriched.colorAvailable === null) continue;
              }
              next.push(enriched);
            }
            filtered = next;
          }
        }
        const max = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : 100;
        const sliced = filtered.slice(0, max);
        const payload = {
          ok: true,
          count: filtered.length,
          parts: sliced,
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
          ...(args.hasConnectors ? { filters: { hasConnectors: true, semantics: 'engine-modeled-connectors' } } : {}),
        };
        if (args.includeImage !== true || !sliced.length) return payload;

        const previewLimit = Math.max(1, Math.min(12, Number.isInteger(args.previewLimit) ? args.previewLimit : 8));
        const previewColor = Number.isInteger(args.previewColor)
          ? args.previewColor
          : (Number.isInteger(args.colorFilter) ? args.colorFilter : 71);
        const sheetItems = sliced.slice(0, previewLimit).map((item) => ({
          part: item.part || item.partId,
          ...(item.colorAvailable === true ? { badge: 'OK', badgeColor: '#059669' } : {}),
          ...(item.colorAvailable === false ? { badge: 'N/A', badgeColor: '#dc2626' } : {}),
        }));
        const sheet = await renderCatalogContactSheet(sheetItems, cat, {
          color: previewColor,
          limit: previewLimit,
          dualView: args.dualView !== false,
          noBrowser: Boolean(args.noBrowser),
        });
        const encoded = await encodePngForMcp(sheet.pngBuffer);
        return {
          ...payload,
          contactSheet: {
            method: sheet.method,
            fallbackReason: sheet.fallbackReason,
            count: sheet.count,
            color: sheet.color,
            dualView: sheet.dualView,
            width: sheet.width,
            height: sheet.height,
            imageBytes: encoded.bytes,
            mimeType: encoded.mimeType,
            parts: sheet.parts,
          },
          _mcpImages: [encoded],
        };
      },
    },
    {
      name: 'colors_list',
      description: '列出 BrickKit LDraw 颜色代码表（支持关键字过滤）。',
      inputSchema: {
        type: 'object',
        properties: { filter: { type: 'string' } },
      },
      handler: async (args) => {
        const q = String(args.filter || '').trim().toLowerCase();
        const colors = {};
        for (const [id, c] of Object.entries(cat.colors || {})) {
          if (!q || id === q || String(c.zh || '').toLowerCase().includes(q) || String(c.name || '').toLowerCase().includes(q)) {
            colors[id] = c;
          }
        }
        return { ok: true, count: Object.keys(colors).length, colors };
      },
    },
    {
      name: 'studs_inspect',
      description: '查看模型零件的 3D 包围盒及全部凸点/受体坐标与朝向。',
      inputSchema: {
        type: 'object',
        properties: {
          modelPath: { type: 'string' },
          model: { type: 'object' },
          partId: { type: 'string' },
        },
      },
      handler: async (args) => {
        const m = loadModelInput(args);
        const mCat = catForModel(m);
        const parts = (m.parts || []).filter((p) => !args.partId || p.id === args.partId);
        if (!parts.length) return { ok: false, error: args.partId ? `找不到零件 ${args.partId}` : '模型中没有零件' };
        const items = parts.map((p) => {
          const def = mCat.parts[p.part];
          if (!def) throw new Error(`未知零件 ${p.part}`);
          const conn = partConnectors(p, def);
          return {
            id: p.id, part: p.part, zh: def.zh, at: p.at, rot: p.rot || 0, up: p.up || '+y', snot: p.snot || 0,
            boxes: partBoxes(p, def), studs: conn.studs, receptors: conn.receptors,
          };
        });
        return { ok: true, count: items.length, parts: items };
      },
    },
    {
      name: 'snap_compute',
      description: '按凸点扣底孔规律计算子零件的无穿模精确扣合坐标。',
      inputSchema: {
        type: 'object',
        required: ['parentId', 'part'],
        properties: {
          modelPath: { type: 'string' },
          model: { type: 'object' },
          parentId: { type: 'string' },
          studIndex: { type: 'integer' },
          part: { type: 'string' },
          rot: { type: 'integer' },
          up: { type: 'string' },
          receptorIndex: { type: 'integer' },
          under: { type: 'boolean' },
        },
      },
      handler: async (args) => {
        const m = loadModelInput(args);
        const mCat = catForModel(m);
        const parent = (m.parts || []).find((p) => p.id === args.parentId);
        if (!parent) return { ok: false, error: `找不到父零件 ${args.parentId}` };
        const pDef = mCat.parts[parent.part];
        const cDef = mCat.parts[String(args.part)];
        if (!pDef) return { ok: false, error: `未知父零件 ${parent.part}` };
        if (!cDef) return { ok: false, error: `未知子零件 ${args.part}` };
        const snapped = snapPart(
          parent, pDef, Number(args.studIndex ?? 0),
          { part: String(args.part), rot: Number(args.rot ?? 0), ...(args.up ? { up: args.up } : {}) },
          cDef, Number(args.receptorIndex ?? 0), { under: Boolean(args.under) }
        );
        return { ok: true, parent: args.parentId, studIndex: Number(args.studIndex ?? 0), receptorIndex: Number(args.receptorIndex ?? 0), placement: { ...snapped, mount: args.parentId } };
      },
    },
    {
      name: 'candidates_enumerate',
      description: '在现有模型表面枚举子零件的合法装配候选位（零穿模、有支撑）。',
      inputSchema: {
        type: 'object',
        required: ['childPartId'],
        properties: {
          modelPath: { type: 'string' },
          model: { type: 'object' },
          childPartId: { type: 'string' },
          parentNodeId: { type: 'string' },
          maxResults: { type: 'integer' },
          mainRootNodeId: { type: 'string' },
        },
      },
      handler: async (args) => {
        const m = loadModelInput(args);
        const si = inspectFromModel(m, cat, { mainRootNodeId: args.mainRootNodeId });
        const req = {
          childPartId: String(args.childPartId),
          maxResults: Number.isInteger(args.maxResults) ? args.maxResults : 64,
          ...(args.parentNodeId ? { parentNodeId: String(args.parentNodeId) } : {}),
        };
        const r = enumerateCandidates(si.state, req, cat);
        return {
          ok: r.ok, stateHash: si.stateHash, count: r.count,
          enumerationComplete: r.enumerationComplete, truncated: r.truncated,
          noSolutionReason: r.noSolutionReason, noSolutionDetail: r.noSolutionDetail,
          candidates: r.items.map(({ _placed, ...rest }) => rest),
        };
      },
    },
    {
      name: 'photo_plan',
      description: '生成建议拍摄清单（标准机位槽 + 模型可开合机关）。',
      inputSchema: {
        type: 'object',
        properties: { modelPath: { type: 'string' }, model: { type: 'object' } },
      },
      handler: async (args) => {
        const m = (args.model || args.modelPath) ? loadModelInput(args) : null;
        const plan = PHOTO_SLOTS.map((s) => ({ slot: s.id, group: s.group, hint: s.hint }));
        for (const mech of m?.mechanisms || []) {
          plan.push({ slot: `mech-${mech.id}-open`, group: `可开合 · ${mech.label || mech.id}`, hint: '完全打开状态，至少 2 个不同角度' });
          plan.push({ slot: `mech-${mech.id}-interior`, group: `可开合 · ${mech.label || mech.id}`, hint: '打开后露出的内部' });
          if (mech.type === 'removable') plan.push({ slot: `mech-${mech.id}-module`, group: `可开合 · ${mech.label || mech.id}`, hint: '取下的部件单独拍顶面和底面' });
        }
        return { ok: true, count: plan.length, plan, spec: 'docs/拍摄规范.md' };
      },
    },
    {
      name: 'photo_init',
      description: '扫描照片目录并生成带 SHA-256、分辨率、proposeSubject 与初始机位推断的 photoset。',
      inputSchema: {
        type: 'object',
        required: ['dir'],
        properties: {
          dir: { type: 'string' },
          outPath: { type: 'string' },
          noSubject: { type: 'boolean' },
          reference: { type: 'string' },
          modelPath: { type: 'string' },
        },
      },
      handler: async (args) => {
        const d = resolveFile(args.dir);
        const r = await initPhotoSet(d, {
          noSubject: Boolean(args.noSubject),
          ...(args.reference ? { reference: resolveFile(args.reference) } : {}),
          ...(args.modelPath ? { model: resolveFile(args.modelPath) } : {}),
        });
        if (args.outPath) {
          const op = resolveFile(args.outPath);
          fs.mkdirSync(path.dirname(op), { recursive: true });
          fs.writeFileSync(op, JSON.stringify(r, null, 2) + '\n', 'utf8');
        }
        return { ok: true, count: r.photos.length, photoset: r, ...(args.outPath ? { file: resolveFile(args.outPath) } : {}) };
      },
    },
    {
      name: 'check_photos',
      description: '检查照片清单机位覆盖完整性、分辨率与分层预设 / BOM 目录过滤。',
      inputSchema: {
        type: 'object',
        properties: {
          photosPath: { type: 'string' },
          photoSet: { type: 'object' },
          dir: { type: 'string' },
          modelPath: { type: 'string' },
          model: { type: 'object' },
          preset: { type: 'string', enum: Object.keys(PHOTO_TIERS) },
          bomPath: { type: 'string' },
          bom: { type: 'object' },
        },
      },
      handler: async (args) => {
        const set = loadPhotoSetInput(args);
        if (!set) return { ok: false, error: '缺少 photoSet 或 photosPath' };
        const dir = args.dir ? resolveFile(args.dir) : null;
        assertSafePhotoSet(set, dir);
        const model = (args.model || args.modelPath) ? loadModelInput(args) : null;
        const r = checkPhotos(set, model);
        if (dir) {
          const missingFiles = [];
          for (const p of set.photos || []) {
            const fp = resolvePhotoFile(p.file, dir);
            if (!fp || !fs.existsSync(fp)) missingFiles.push(p.id);
          }
          if (missingFiles.length) r.warnings.push({ code: 'file', msg: `找不到照片文件：${missingFiles.join(', ')}` });
        }
        const bomData = args.bom || (args.bomPath ? readJSON(args.bomPath) : null);
        if (args.preset || bomData) {
          const tier = checkPhotoTier(set, dir, { preset: args.preset || 'full-orbit', bom: bomData });
          r.preset = tier.preset;
          r.tier = tier;
          if (bomData) {
            const fc = filterCatalogByBom(cat, bomData);
            r.bomCatalog = { partCount: Object.keys(fc.parts || {}).length, partIds: Object.keys(fc.parts || {}) };
          }
        }
        return r;
      },
    },
    {
      name: 'photo_slice',
      description: '纯照片分层宽高与粗色类/俯视旋转对称性切片分析。',
      inputSchema: {
        type: 'object',
        required: ['dir'],
        properties: {
          photosPath: { type: 'string' },
          photoSet: { type: 'object' },
          dir: { type: 'string' },
          bands: { type: 'integer' },
          photoId: { type: 'string' },
        },
      },
      handler: async (args) => {
        const set = loadPhotoSetInput(args);
        if (!set) return { ok: false, error: '缺少 photoSet 或 photosPath' };
        const dir = resolveFile(args.dir);
        assertSafePhotoSet(set, dir);
        return analyzeModelLayers(dir, set, {
          bands: Number.isInteger(args.bands) ? args.bands : 7,
          ...(args.photoId ? { photo: args.photoId } : {}),
        });
      },
    },
    {
      name: 'sample_color',
      description: '白平衡参考校正 + 区域像素取色，输出 CIELAB 主导色与 Top-3 LDraw 色号匹配。',
      inputSchema: {
        type: 'object',
        required: ['photoPath', 'rect'],
        properties: {
          photoPath: { type: 'string' },
          rect: { type: ['array', 'string', 'object'] },
          wbRect: { type: ['array', 'string', 'object'] },
          includeTransparent: { type: 'boolean' },
          topK: { type: 'integer' },
        },
      },
      handler: async (args) => {
        return samplePhotoColor({
          photoPath: resolveFile(args.photoPath),
          rect: args.rect,
          wbRect: args.wbRect || null,
          colors: cat.colors,
          includeTransparent: Boolean(args.includeTransparent),
          topK: Number.isInteger(args.topK) ? args.topK : 3,
        });
      },
    },
    {
      name: 'identify_part',
      description: '离线优先单零件识别：提取裁剪图轮廓几何与颜色，匹配本地目录返回 Top-K 候选与缺件提示，可选返回候选图版。',
      inputSchema: {
        type: 'object',
        required: ['imagePath'],
        properties: {
          imagePath: { type: 'string' },
          wbRect: { type: ['array', 'string', 'object'] },
          topK: { type: 'integer' },
          allowRemote: { type: 'boolean' },
          includeImage: { type: 'boolean' },
          dualView: { type: 'boolean' },
          noBrowser: { type: 'boolean' },
          previewColor: { type: 'integer' },
          colorAvailabilityPath: { type: 'string' },
        },
      },
      handler: async (args) => {
        const res = await identifyPart({
          imagePath: resolveFile(args.imagePath),
          catalog: cat,
          wbRect: args.wbRect || null,
          topK: Number.isInteger(args.topK) ? args.topK : 5,
          allowRemote: args.allowRemote === true,
        });
        const detectedColor = Number.isInteger(args.previewColor)
          ? args.previewColor
          : (res.color?.topColors?.[0]?.color ?? 71);
        if (args.colorAvailabilityPath && Array.isArray(res.topMatches)) {
          let availIdx;
          try {
            availIdx = loadAvailabilityInput(args);
          } catch (err) {
            return { ok: false, error: err.message };
          }
          if (availIdx) {
            const checkColor = Number.isInteger(args.previewColor)
              ? args.previewColor
              : (res.color?.topColors?.[0]?.color ?? null);
            for (const row of res.topMatches) {
              const set = availIdx.get(normalizePartId(row.part));
              row.availableColorsCount = set ? set.size : null;
              if (Number.isInteger(checkColor)) {
                row.colorAvailable = set ? set.has(checkColor) : null;
              }
            }
          }
        }
        if (args.includeImage !== true || !Array.isArray(res.topMatches) || !res.topMatches.length) {
          return res;
        }
        const sheetItems = res.topMatches.slice(0, 12).map((c) => ({
          part: c.part,
          sublabel: `sim:${Number(c.score ?? 0).toFixed(2)}`,
          ...(c.colorAvailable === true ? { badge: 'OK', badgeColor: '#059669' } : {}),
          ...(c.colorAvailable === false ? { badge: 'N/A', badgeColor: '#dc2626' } : {}),
        }));
        const sheet = await renderCatalogContactSheet(sheetItems, cat, {
          color: detectedColor,
          limit: Math.min(12, res.topMatches.length),
          dualView: args.dualView !== false,
          noBrowser: Boolean(args.noBrowser),
        });
        const encoded = await encodePngForMcp(sheet.pngBuffer);
        return {
          ...res,
          contactSheet: {
            method: sheet.method,
            fallbackReason: sheet.fallbackReason,
            count: sheet.count,
            color: sheet.color,
            dualView: sheet.dualView,
            width: sheet.width,
            height: sheet.height,
            imageBytes: encoded.bytes,
            mimeType: encoded.mimeType,
            parts: sheet.parts,
          },
          _mcpImages: [encoded],
        };
      },
    },
    {
      name: 'convert_diagnose',
      description: '照片转模型闭环诊断（尺寸反解、对称性、接缝连续性、Visual Hull、改模处方）。',
      inputSchema: {
        type: 'object',
        required: ['dir'],
        properties: {
          modelPath: { type: 'string' },
          model: { type: 'object' },
          photosPath: { type: 'string' },
          photoSet: { type: 'object' },
          dir: { type: 'string' },
          bands: { type: 'integer' },
          noRender: { type: 'boolean' },
          visualHull: { type: 'boolean' },
          bomPath: { type: 'string' },
          bom: { type: 'object' },
          edgeGuided: { type: 'boolean' },
          l4: { type: 'boolean' },
        },
      },
      handler: async (args) => {
        const set = loadPhotoSetInput(args);
        if (!set) return { ok: false, error: '缺少 photoSet 或 photosPath' };
        const dir = args.dir ? resolveFile(args.dir) : null;
        assertSafePhotoSet(set, dir);
        const bomObj = args.bom || (args.bomPath ? readJSON(args.bomPath) : null);
        if (args.l4 && !args.model && !args.modelPath) {
          return reconstructFromL4Layers({
            photoSet: set,
            photoDir: dir,
            bom: bomObj,
            catalog: cat,
          });
        }
        const m = loadModelInput(args);
        const res = await diagnoseConversion(m, catForModel(m), set, resolveFile(args.dir), {
          bands: Number.isInteger(args.bands) ? args.bands : 5,
          noRender: args.noRender !== false,
          visualHull: Boolean(args.visualHull),
          ...(bomObj ? { bom: bomObj } : {}),
          ...(args.edgeGuided ? { edgeGuided: true } : {}),
        });
        if (res.visualHull?.grid) {
          const { grid: _g, ...vhRest } = res.visualHull;
          return { ...res, visualHull: vhRest };
        }
        return res;
      },
    },
    createPhotoChoicesTool({ readJSON, resolveFile, assertSafePhotoSet, cat }),
    {
      name: 'scaffold_generate',
      description: '将照片诊断编译为可运行 ES Module 脚手架脚本。',
      inputSchema: {
        type: 'object',
        required: ['photosPath', 'dir', 'outPath'],
        properties: {
          photosPath: { type: 'string' },
          dir: { type: 'string' },
          modelPath: { type: 'string' },
          outPath: { type: 'string' },
          modelOutPath: { type: 'string' },
          dims: { type: 'string', description: '绝对尺寸 WxDxH（宽格 x 深格 x 高片），如 10x10x30。同时驱动 Visual Hull 雕刻与脚手架计划' },
          bands: { type: 'integer' },
          baseWidth: { type: 'integer', description: '纯照片模式基准 X 格数（显式传入时同时锚定 xz 反解的 X），默认 8' },
          baseDepth: { type: 'integer', description: '纯照片模式基准 Z 格数，默认同 baseWidth' },
          baseHeight: { type: 'integer', description: '纯照片模式基准 Y 片数；不传时按 aspectXY 推导（无 aspectXY 则 15）' },
          aspectXY: { type: 'number', description: '照片宽/高（与诊断 targetXY 同口径）；不传时纯照片模式会先诊断一次并按实测比值重建基准' },
          noVisualHull: { type: 'boolean', description: '不跑 Visual Hull 雕刻，明确退回构型模板/色带骨架' },
          symmetry: { type: 'string', enum: ['diagonalQuad', 'orthoQuad', 'mirror'] },
          noCap: { type: 'boolean' },
          name: { type: 'string' },
          bomPath: { type: 'string' },
          bom: { type: 'object' },
          edgeGuided: { type: 'boolean' },
          l4: { type: 'boolean' },
          partAccurate: { type: 'boolean', description: '零件级精确拟合与摘要，默认关闭' },
          localSearch: { type: 'boolean', description: '逐区域试拼 photo_choices 返回的 local-surfaces v2。须同时传 partAccurate:true 和出题时的 dims，不支持 BOM、l4 或 noVisualHull。默认关闭' },
          expandToParts: { type: 'boolean', description: 'localSearch 的可选扩展：提示框只盖住普通件一部分时，允许把该提示直接命中的整件纳入试拼（不沿邻接件连锁扩张）。只在 localSearch:true 时生效，默认关闭' },
          structureSearch: { type: 'boolean', description: '在无提示拟合基线上自动搜索同层普通件的局部拆分/合并/重新铺排与一格轮廓修正，最多采纳一个经物理校验且照片证据支持的改动。须显式 partAccurate:true 与纯照片 dims，不支持 modelPath、BOM、l4、noVisualHull、observations、localSearch。默认关闭' },
          multiHypothesis: { type: 'boolean', description: '在无提示拟合赢家之上再拟合几套完整骨架，按全部可用视角独立比较，证据不够就保留旧基线。须显式 partAccurate:true 与纯照片 dims，不支持 modelPath、BOM、l4、noVisualHull、observations、localSearch、structureSearch。默认关闭' },
          hypothesisId: { type: 'string', description: 'multiHypothesis 的绑定 id：64 位小写十六进制内容摘要，只接受本轮保留的候选（不回传像素，也不得与先验/搜索组合）' },
          hypothesisImages: { type: 'boolean', description: 'multiHypothesis 的可选子开关：有可见差异时回一张候选对照图（只在 MCP 图片内容里，不写进 JSON、不落盘）。只在 multiHypothesis:true 时生效，默认关闭' },
          archetype: { type: 'string', enum: ['auto', 'tower', 'fuselage-wing'] },
          dimsBase: { type: 'string', enum: ['auto', 'yPlates', 'xStuds', 'xz', 'bottom_xz'], description: 'auto（默认）= 先用正交图凸点周期定绝对尺度，失败则回退 yPlates 并记录原因' },
          whiteRescue: { type: 'boolean', description: '白底修复掩膜（白翼贴白底时用于掩膜与翼形证据）' },
          observations: { type: 'object', description: 'observations v2 原始清单（与 observationsPath 二选一）。传入时必须显式 partAccurate:true，且 photos 里声明或 evidence 引用的照片 id 必须是本 photosPath 照片集里真实存在的照片' },
          observationsPath: { type: 'string', description: 'observations v2 文件路径（与 observations 二选一）。路径解析沿用本服务的安全解析（越界即拒）' },
        },
      },
      handler: async (args) => {
        const photoSet = readJSON(args.photosPath);
        const dir = resolveFile(args.dir);
        assertSafePhotoSet(photoSet, dir);
        const bands = Number.isInteger(args.bands) ? args.bands : 5;
        // ── 17-G 结构搜索入口门禁 ────────────────────────────────────────────────
        // 冲突项、模式项、缺 dims / 非法 dims / 缺 partAccurate 全部在**读取任何冲突路径、写盘之前**
        // 以 `structure-search-invalid` 返回；未开启时只回 `{ ok:true, dims:null }`，下面逐字保持旧行为。
        const structureGate = gateScaffoldStructureSearch(args);
        if (!structureGate.ok) return structureGate;
        // ── 17-H 多假设入口门禁 ──────────────────────────────────────────────────
        // 冲突项、模式项、开关类型、绑定 id 语法、缺/坏 dims 全部在**读取任何冲突路径、写盘之前**
        // 以 `hypothesis-invalid` 返回；未启用时只回 `{ ok:true, dims:null }`，下面逐字保持旧行为。
        const hypothesisGate = gateScaffoldHypotheses(args);
        if (!hypothesisGate.ok) return hypothesisGate;
        const structureSearch = args.structureSearch === true;
        const localSearch = args.localSearch === true;
        const multiHypothesis = args.multiHypothesis === true;
        const hypothesisId = hypothesisGate.hypothesisId;
        // localSearch / structureSearch / multiHypothesis 的 BOM 组合由门禁具名拒绝，不能先尝试读取 bomPath。
        const bomObj = localSearch || structureSearch || multiHypothesis ? null : args.bom || (args.bomPath ? readJSON(args.bomPath) : null);
        let dims = structureGate.dims || hypothesisGate.dims || null;
        if (args.dims) {
          // 与 CLI 共用同一个解析器：格式容错、缺轴/小于 2 一律报错，不猜默认值。
          dims = parseDimsOverride(args.dims);
          if (!dims && !localSearch) return { ok: false, error: `dims 格式非法：${args.dims}（应为 WxDxH，且每轴 ≥ 2）` };
        }
        // ── observations v2 接入门禁（Phase 17 首包）────────────────────────────────
        // 无 observations / observationsPath 时这条通路完全不进入：diagOpts、scaffoldOpts、
        // 生成脚本与回包逐字不变。给了其中任何一个，所有拒绝都在**写盘之前**返回
        // `{ ok:false, code, error }`（含 l4 / noVisualHull 两种走不到拟合器的模式）。
        const obsGate = gateScaffoldObservations(args, photoSet, {
          catalog: cat, dims, resolvePath: resolveFile, readJson: readJSON,
        });
        if (!obsGate.ok) return obsGate;
        const observations = obsGate.observations;
        if (args.l4) {
          const l4 = await reconstructFromL4Layers({
            photoSet,
            photoDir: dir,
            dims,
            bom: bomObj,
            name: args.name || 'l4-model',
            catalog: cat,
          });
          const outAbs = resolveFile(args.modelOutPath || args.outPath);
          fs.mkdirSync(path.dirname(outAbs), { recursive: true });
          if (l4.model) fs.writeFileSync(outAbs, JSON.stringify(l4.model, null, 2) + '\n');
          return { ok: l4.ok, mode: 'l4', modelOut: outAbs, layers: l4.layers, stats: l4.stats };
        }
        // 纯照片模式下与 CLI 共用同一默认：dimsBase 未显式给定时用 'auto'
        // （先用正交图凸点周期定绝对尺度，拿不到可靠周期再由 solveDimensions 回退 yPlates 并记录原因）。
        // 带 -m 参考模型时维持旧默认 yPlates，与 CLI 的 effectiveDimsBase 规则逐字一致。
        const effectiveDimsBase = args.dimsBase ? String(args.dimsBase) : (args.modelPath ? null : 'auto');
        // 可选数值参数：null/'' 视为未提供（注意 Number(null) === 0，不能直接 isFinite 判断）。
        const numArg = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
        const diagOpts = {
          bands,
          noRender: true,
          ...(bomObj ? { bom: bomObj } : {}),
          ...(args.edgeGuided ? { edgeGuided: true } : {}),
          ...(args.partAccurate === true ? { partAccurate: true } : {}),
          ...(effectiveDimsBase ? { dimsBase: effectiveDimsBase } : {}),
          ...(args.archetype ? { archetype: String(args.archetype) } : {}),
          // 显式基准格数同时锚定 xz 反解；只在真的给了参数时传，默认值不能冒充用户声明。
          ...(numArg(args.baseWidth) != null ? { baseWidth: numArg(args.baseWidth) } : {}),
          ...(numArg(args.baseDepth) != null ? { baseDepth: numArg(args.baseDepth) } : {}),
          // `dims` 是绝对尺寸声明：必须进诊断（Visual Hull 雕刻靠它定网格）。
          ...(dims ? { dims } : {}),
          ...(args.noVisualHull === true ? { noVisualHull: true } : {}),
          // observations v2 **原始清单**整份透传：先验由现有引擎（`vh-diagnose` → `partAccurate`
          // 拟合器）按实际网格编译，本入口只做一次可用性预校验，不改任何阈值。
          // 两条诊断入口（`diagnoseConversion` / `diagnosePhotoOnly`）共用这一份 diagOpts。
          ...(observations ? { observations } : {}),
          ...(localSearch ? { localSearch: true } : {}),
          // 17-G：结构搜索与局部试拼互斥（入口已具名拒绝组合），只在显式开启时下传。
          ...(structureSearch ? { structureSearch: true } : {}),
          // 17-H：多假设同理，只在显式开启时下传（绑定 id 只接受本层已校验过的字符串）。
          ...(multiHypothesis ? { multiHypothesis: true } : {}),
          ...(hypothesisId ? { hypothesisId } : {}),
          // 扩展只是 localSearch 的子开关（单独打开由 obsGate 在写盘前具名拒绝）；
          // 关闭时整条通路逐字保持 17-C 行为与回包。
          ...(localSearch && args.expandToParts === true ? { expandToParts: true } : {}),
        };
        let diag;
        if (args.modelPath) {
          diag = await diagnoseConversion(readJSON(args.modelPath), cat, photoSet, dir, diagOpts);
        } else {
          // 与 CLI 同一个纯照片入口：基准自洽（aspectXY + 必要时第二次重跑）都在 diagnosePhotoOnly 里，
          // MCP 不再硬编码 { w:8, d:8, plates:15 }。
          const r = await diagnosePhotoOnly({
            catalog: cat,
            photoSet,
            photoDir: dir,
            baseWidth: numArg(args.baseWidth) ?? 8,
            baseDepth: numArg(args.baseDepth),
            baseHeight: numArg(args.baseHeight),
            aspectXY: (numArg(args.aspectXY) != null && numArg(args.aspectXY) > 0) ? numArg(args.aspectXY) : null,
            dims,
            diagnose: diagOpts,
          });
          diag = r.diag;
        }
        try { diag.photoLayers = await analyzeModelLayers(dir, photoSet, { bands: Math.max(5, bands) }); } catch {}
        const outAbs = resolveFile(args.outPath);
        const outRel = path.relative(ROOT, outAbs).replace(/\\/g, '/');
        const modelRel = args.modelOutPath
          ? path.relative(ROOT, resolveFile(args.modelOutPath)).replace(/\\/g, '/')
          : outRel.replace(/[.]mjs$/, '.brick.json');
        const baseName = args.name || path.basename(outAbs).replace(/[.]mjs$/, '').replace(/^gen-/, '');
        const scaffoldOpts = {
          name: baseName, outRel: modelRel, dims, cap: !args.noCap,
          ...(localSearch ? { localSearch: true } : {}),
          ...(structureSearch ? { structureSearch: true } : {}),
          ...(multiHypothesis ? { multiHypothesis: true } : {}),
          ...(args.symmetry ? { symmetry: args.symmetry } : {}),
          ...(args.archetype ? { archetype: String(args.archetype) } : {}),
          ...(args.noVisualHull === true ? { noVisualHull: true } : {}),
          ...(args.partAccurate === true ? { partAccurate: true } : {}),
        };
        // 与 CLI 同一套主翼证据：MCP 入口也必须让照片决定主翼（否则「CLI 能跑、工具不能跑」）
        const planInfo0 = planScaffold(diag, scaffoldOpts);
        try {
          const planPhotos = (photoSet.photos || []).filter((p) => p && Math.abs(p.elevation ?? 0) >= 70);
          if (planPhotos.length) {
            scaffoldOpts.wingEvidence = await extractWingEvidence({
              photoSet, photoDir: dir, dims: planInfo0.dims, catalog: cat,
              opts: { whiteRescue: args.whiteRescue === true },
            });
          }
        } catch (e) {
          scaffoldOpts.wingEvidence = { ok: false, reason: 'evidence-extraction-failed: ' + e.message, warnings: [] };
        }
        const code = generateScaffoldCode(diag, {
          ...scaffoldOpts,
          sources: { photos: args.photosPath, ...(args.modelPath ? { model: args.modelPath } : {}), script: outRel },
        });
        // 脚手架计划在**写盘之前**算出来：用先验的请求必须先核对「这份计划真的用了拟合结果」，
        // 否则不写任何文件就返回失败（模板/色带骨架冒充「已用先验」是本包最需要拦住的假成功）。
        const planInfo = planScaffold(diag, scaffoldOpts);
        let priorsStats = null;
        if (observations) {
          const applied = verifyScaffoldPriorsApplied({ diag, planInfo, localSearch });
          if (!applied.ok) return applied;
          priorsStats = applied.stats;
        }
        // 17-G：结构搜索启用时同一条写盘前的核对——没真的跑、没基线、降级或计划用了别的模型，
        // 一律 `structure-search-unavailable` 并**不写盘**（不把模板骨架冒充成搜索结果）。
        let structureStats = null;
        if (structureSearch) {
          const applied = verifyScaffoldStructureApplied({ diag, planInfo });
          if (!applied.ok) return applied;
          structureStats = applied.stats;
        }
        // 17-H：同一条写盘前核对——没真的比较、候选与成品不符、或计划用了别的模型，
        // 一律 `hypothesis-unavailable` / `hypothesis-mismatch` 且**不写盘**（不把模板骨架冒充成被选中的那套）。
        let hypothesisStats = null;
        let hypothesisImages = null;
        if (multiHypothesis) {
          const applied = verifyScaffoldHypothesesApplied({ diag, planInfo, requestedId: hypothesisId });
          if (!applied.ok) return applied;
          hypothesisStats = applied.stats;
          // 对照图只在显式开关打开且 A 真的给出有差异的预览时渲染，且渲染在**写盘之前**发生：
          // 渲染失败就具名失败，绝不返回一张假图或悄悄省掉用户显式要求的图。无差异（preview=null）不回图。
          const preview = diag.visualHull?.hypothesisPreview ?? null;
          if (args.hypothesisImages === true && preview) {
            try {
              const { renderHypothesisSheet } = await import('./hypothesis-sheet.js');
              const encoded = await renderHypothesisSheet(preview);
              if (encoded) hypothesisImages = [encoded];
            } catch (err) {
              return {
                ok: false, code: 'hypothesis-unavailable',
                error: `候选对照图渲染失败：${String(err?.message || err)}`,
              };
            }
          }
        }
        fs.mkdirSync(path.dirname(outAbs), { recursive: true });
        fs.writeFileSync(outAbs, code, 'utf8');
        const fw = planInfo.fuselage?.wings;
        return {
          ok: true, file: outAbs, modelOut: path.resolve(ROOT, modelRel), dimensions: planInfo.dims,
          // 与 CLI 同名的两个诊断摘要字段，MCP 也能直接核对「绝对尺寸真的进了雕刻」与量纲锚点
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
            },
          } : {}),
          ...(diag.scaleDiagnosis ? { scale: diag.scaleDiagnosis } : {}),
          ...(diag.scaleAnchor ? { scaleAnchor: diag.scaleAnchor } : {}),
          ...(diag.autoScaleGate ? { autoScaleGate: diag.autoScaleGate } : {}),
          ...(args.modelPath ? {} : { baseline: diag.baseline }),
          ...(planInfo.archetype ? { archetype: planInfo.archetype, archetypeReason: planInfo.archetypeReason } : {}),
          courses: (localSearch && priorsStats.applied) || structureStats?.accepted > 0
            ? diag.visualHull.courses.length : planInfo.courses.length,
          bytes: code.length,
          ...(args.partAccurate === true ? {
            partAccurate: {
              enabled: true,
              familyHistogram: diag.visualHull?.fitStats?.partAccurate?.familyHistogram ?? {},
              hollowApplied: diag.visualHull?.fitStats?.partAccurate?.hollowApplied ?? false,
              shellThickness: diag.visualHull?.fitStats?.partAccurate?.shellThickness ?? null,
              phaseOffset: diag.visualHull?.fitStats?.partAccurate?.phaseOffset ?? null,
              plateLayers: diag.visualHull?.fitStats?.partAccurate?.plateLayers ?? 0,
              bom: diag.visualHull?.fitStats?.partAccurate?.bom ?? null,
              audit: diag.visualHull?.fitStats?.partAccurate?.audit ?? null,
              // 仅在真的传了 observations 时新增：拟合器记录的**实测**先验生效统计
              // （enabled / surfaceHintHits / cavityVoxels / warnings …，没有就先验没进拟合器）。
              ...(observations ? { observationPriors: priorsStats } : {}),
              // 17-G：结构搜索的记录直接放在这里（未启用时不出现，也不伪装成 observationPriors）。
              ...(structureStats ? { structureSearch: structureStats } : {}),
              // 17-H：多假设的比较记录（未启用时不出现）。只含 id/来源/件数/分数与逐视角分项，
              // 不含任何原始像素；对照图走 MCP 图片内容，不进这里。
              ...(hypothesisStats ? { hypotheses: hypothesisStats } : {}),
            },
          } : {}),
          // 仅在真的传了 observations 时新增：本入口实际接受的那份清单的来源、版本与门禁统计。
          ...(observations ? { observations: obsGate.report } : {}),
          // 主翼摘要字段与 CLI 的 `wings` 逐字段一致（C 阶段要求三入口语义可对比）
          ...(fw ? {
            wings: {
              mode: fw.mode, reason: fw.reason,
              chordZ: fw.chordZ ?? null, tipLeans: fw.tipLeans ?? null,
              perSide: fw.perSide
                ? Object.fromEntries(Object.entries(fw.perSide).map(([k, v]) => [k, v && {
                  part: v.underPart, color: v.underColor, underX0: v.underX0, topX0: v.topX0,
                  z0: v.z0, rot: v.rot, span: v.span, chord: v.chord,
                  tipColor: v.tipColor, tipExposedStuds: v.tipExposedStuds, confidence: v.confidence,
                  alternatives: v.alternatives,
                }]))
                : null,
              evidenceWarnings: fw.source?.warnings ?? [],
              photoIds: fw.source?.photoIds ?? [],
            },
          } : {}),
          // 对照图只在用户显式要求且有可见差异时以 MCP 图片内容回传（JSON 里不出现）。
          ...(hypothesisImages ? { _mcpImages: hypothesisImages } : {}),
        };
      },
    },
    {
      name: 'model_edit',
      description: '对模型执行单步增量编辑（add / move / remove / set），返回前后对比与本次新增/消除的校验差异。',
      inputSchema: {
        type: 'object',
        required: ['op'],
        properties: {
          modelPath: { type: 'string' },
          model: { type: 'object' },
          outPath: { type: 'string' },
          op: { type: 'string', enum: ['add', 'move', 'remove', 'set'] },
          id: { type: 'string' },
          part: { type: 'string' },
          color: { type: 'integer' },
          at: { type: 'array' },
          delta: { type: 'array' },
          on: { type: 'string' },
          stud: { type: 'integer' },
          receptor: { type: 'integer' },
          under: { type: 'boolean' },
          rot: { type: 'integer' },
          up: { type: 'string' },
          snot: { type: 'integer' },
          step: { type: 'integer' },
          module: { type: 'string' },
          status: { type: 'string', enum: ['confirmed', 'inferred', 'uncertain'] },
          note: { type: 'string' },
          evidence: { type: 'array' },
          alternatives: { type: 'array' },
          reviewed: { type: 'object' },
          rejectOnNewError: { type: 'boolean' },
        },
      },
      handler: async (args) => {
        const m = loadModelInput(args);
        const res = editModel(m, catForModel(m), args);
        if (!res.ok) return res;
        if (args.outPath) {
          const op = resolveFile(args.outPath);
          fs.mkdirSync(path.dirname(op), { recursive: true });
          fs.writeFileSync(op, JSON.stringify(res.model, null, 2) + '\n', 'utf8');
        }
        const { validation: _val, model: outModel, ...summary } = res;
        return { ...summary, ...(args.outPath ? { file: resolveFile(args.outPath) } : { model: outModel }) };
      },
    },
    {
      name: 'actions_apply',
      description: '事务性执行装配动作请求（actions-v1），自动维护库存与 stateHash。',
      inputSchema: {
        type: 'object',
        required: ['request'],
        properties: {
          modelPath: { type: 'string' },
          model: { type: 'object' },
          request: { type: 'object' },
          inventory: { type: 'array' },
          outPath: { type: 'string' },
          mainRootNodeId: { type: 'string' },
        },
      },
      handler: async (args) => {
        const m = loadModelInput(args);
        const si = inspectFromModel(m, cat, { mainRootNodeId: args.mainRootNodeId || m.parts?.[0]?.id });
        let inventory = args.inventory;
        if (!Array.isArray(inventory)) {
          inventory = [];
          let i = 0;
          for (const row of bom(m, cat)) {
            for (let k = 0; k < row.qty; k++) inventory.push({ token: `inv-${++i}-${row.part}-${row.color}`, partId: row.part, color: row.color, state: 'consumed' });
          }
        }
        const res = applyActions({
          model: m, cat, stateHash: si.stateHash, state: si.state, inventory,
          taskId: args.request.taskId, mainRootNodeId: si.state.reachability?.mainRootNodeId || m.parts?.[0]?.id,
          enumerate: (r) => enumerateCandidates(si.state, r, cat),
        }, args.request);
        if (args.outPath && res.apply?.committed && res._workingModel) {
          const op = resolveFile(args.outPath);
          fs.mkdirSync(path.dirname(op), { recursive: true });
          fs.writeFileSync(op, JSON.stringify(res._workingModel, null, 2) + '\n', 'utf8');
        }
        const { _workingModel, _inventory, ...clean } = res;
        return { ...clean, ...(args.outPath && res.apply?.committed ? { file: resolveFile(args.outPath) } : {}) };
      },
    },
    {
      name: 'auto_step',
      description: '自动分步。guide 或 force 按主体、子组件、回装重排，默认每步最多两件。保留已有人工步骤时不传这两个参数。',
      inputSchema: {
        type: 'object',
        properties: {
          modelPath: { type: 'string' },
          model: { type: 'object' },
          outPath: { type: 'string' },
          force: { type: 'boolean' },
          guide: { type: 'boolean' },
          maxPerStep: { type: 'integer', minimum: 1 },
        },
      },
      handler: async (args) => {
        const m = loadModelInput(args);
        const guide=args.guide ?? (Boolean(args.force) || (!m.steps?.length && m.parts?.length>2));
        const res = planAutoSteps(m, catForModel(m), {
          guide, force: Boolean(args.force),
          maxPerStep: Number.isInteger(args.maxPerStep) ? args.maxPerStep : guide ? 2 : 8,
        });
        if (args.outPath) {
          const op = resolveFile(args.outPath);
          fs.mkdirSync(path.dirname(op), { recursive: true });
          fs.writeFileSync(op, JSON.stringify(res.model, null, 2) + '\n', 'utf8');
        }
        return {
          ok: res.stepOrderWarnings === 0 && (!guide || (!res.errors.length && !res.warnings.some(w=>w.code==='insertion-blocked'))),
          ...(guide ? {guideFallback:res.guideFallback,errors:res.errors,warnings:res.warnings} : {}),
          parts: res.parts, steps: res.steps, changed: res.changed,
          stepOrderWarnings: res.stepOrderWarnings,
          ...(args.outPath ? { file: resolveFile(args.outPath) } : { model: res.model }),
        };
      },
    },
    {
      name: 'model_validate',
      description: '执行 BrickKit 物理与结构静态校验（碰撞、连通、步骤顺序、接缝与可动机关审计）。',
      inputSchema: {
        type: 'object',
        properties: {
          modelPath: { type: 'string' },
          model: { type: 'object' },
          photosPath: { type: 'string' },
          photoSet: { type: 'object' },
          seamAudit: { type: 'boolean' },
          motionAudit: { type: 'boolean' },
          assemblyAudit: { type: 'boolean' },
          wheelGroundAudit: { type: 'boolean' },
          strictAssembly: { type: 'boolean' },
          submodel: { type: 'boolean' },
        },
      },
      handler: async (args) => {
        const m = loadModelInput(args);
        const photos = loadPhotoSetInput(args);
        return validate(m, catForModel(m), {
          photos,
          seamAudit: Boolean(args.seamAudit),
          motionAudit: Boolean(args.motionAudit),
          assemblyAudit: Boolean(args.assemblyAudit),
          wheelGroundAudit: Boolean(args.wheelGroundAudit),
          strictAssembly: Boolean(args.strictAssembly),
          submodel: Boolean(args.submodel),
          doorReport,
        });
      },
    },
    {
      name: 'part_f1_gate',
      description: '执行 Part-only、Part+Color 与 Connection F1 门禁，缺少任一可达上界时 fail-closed。',
      inputSchema: {
        type: 'object',
        properties: {
          gtReport: { type: 'object' },
          report: { type: 'object' },
          gtReportPath: { type: 'string' },
          ceilings: { type: 'object' },
          ceilingsPath: { type: 'string' },
          floors: { type: 'object' },
          ratios: { type: 'object' },
          previous: { type: 'object' },
          regressionTolerance: { type: 'number' },
        },
      },
      handler: async (args) => {
        const gtReport = args.gtReport || args.report || (args.gtReportPath ? readJSON(args.gtReportPath) : null);
        const ceilings = args.ceilings || (args.ceilingsPath ? readJSON(args.ceilingsPath) : null);
        return evaluatePartF1Gate({ ...args, gtReport, ceilings });
      },
    },
    {
      name: 'observations_propose_parts',
      description: '校验 observations v1/v2 并离线生成确定性的候选零件提案。',
      inputSchema: {
        type: 'object',
        properties: {
          observationsPath: { type: 'string' },
          observations: { type: 'object' },
        },
      },
      handler: async (args) => {
        const observations = args.observations || (args.observationsPath ? readJSON(args.observationsPath) : null);
        if (!observations) return { ok: false, errors: [{ code: 'obs-missing', msg: '缺少 observations 或 observationsPath' }], warnings: [], proposals: [], shapeHints: [] };
        const schema = validateObservationSet(observations);
        const proposals = proposeParts(observations, cat);
        return {
          ok: schema.ok,
          schema,
          proposals: proposals.proposals,
          shapeHints: proposals.shapeHints,
          errors: schema.errors,
          warnings: [...schema.warnings, ...proposals.warnings],
        };
      },
    },
    {
      name: 'observations_check',
      description: '核对 observations.json 与模型 BOM 及 diff 报告的证据一致性（防锚定）。',
      inputSchema: {
        type: 'object',
        properties: {
          observationsPath: { type: 'string' },
          observations: { type: 'object' },
          modelPath: { type: 'string' },
          model: { type: 'object' },
          diffReportPath: { type: 'string' },
          diffReport: { type: 'object' },
        },
      },
      handler: async (args) => {
        const obs = args.observations || (args.observationsPath ? readJSON(args.observationsPath) : null);
        if (!obs) return { ok: false, error: '缺少 observations 或 observationsPath' };
        const m = loadModelInput(args);
        const diffReport = args.diffReport || (args.diffReportPath ? readJSON(args.diffReportPath) : null);
        return checkObservations(obs, m, catForModel(m), { diffReport });
      },
    },
    {
      name: 'plan_check',
      description: '守门员校验说明书步骤计划（∑steps.parts == ∑submodels.bom 及可选 BOM/模型对账）。',
      inputSchema: {
        type: 'object',
        properties: {
          planPath: { type: 'string' },
          plan: { type: 'object' },
          bomPath: { type: 'string' },
          bom: { type: 'object' },
          modelPath: { type: 'string' },
          model: { type: 'object' },
        },
      },
      handler: async (args) => {
        const plan = args.plan || (args.planPath ? readJSON(args.planPath) : null);
        if (!plan) return { ok: false, error: '缺少 plan 或 planPath' };
        const bomObj = args.bom || (args.bomPath ? readJSON(args.bomPath) : null);
        const m = (args.model || args.modelPath) ? loadModelInput(args) : null;
        return checkPlan(plan, {
          ...(bomObj ? { bom: bomObj, bomFile: args.bomPath } : {}),
          ...(m ? { model: m } : {}),
          ...(args.planPath ? { planFile: args.planPath } : {}),
        });
      },
    },
    {
      name: 'diff_run',
      description: '运行多视角视觉数值对账（0.6 总分 + structuralGate 双门槛），支持 --no-browser CPU 近似或真实渲染。',
      inputSchema: {
        type: 'object',
        required: ['photosPath', 'dir'],
        properties: {
          modelPath: { type: 'string' },
          model: { type: 'object' },
          photosPath: { type: 'string' },
          dir: { type: 'string' },
          photoId: { type: 'string' },
          outDir: { type: 'string' },
          width: { type: 'integer' },
          mode: { type: 'string', enum: ['joint', 'sweep', 'fixed'] },
          geom: { type: 'string', enum: ['ldraw', 'param'] },
          noBrowser: { type: 'boolean' },
          whiteRescue: { type: 'boolean' },
          roll: { type: 'integer' },
          includeImages: { type: 'boolean' },
          maxImages: { type: 'integer' },
        },
      },
      handler: async (args) => {
        const m = loadModelInput(args);
        const pset = readJSON(args.photosPath);
        const dir = resolveFile(args.dir);
        const outDir = resolveFile(args.outDir || 'out/mcp-diff');
        assertSafePhotoSet(pset, dir, outDir);
        if (args.photoId) assertSafePathSegment(args.photoId, 'photoId');
        const width = Number.isInteger(args.width) ? args.width : 320;
        const report = await runDiff(m, catForModel(m), pset, dir, {
          outDir,
          width,
          height: width,
          mode: args.mode || 'joint',
          geom: args.geom || 'ldraw',
          photo: args.photoId,
          noBrowser: Boolean(args.noBrowser),
          whiteRescue: Boolean(args.whiteRescue),
          ...(Number.isInteger(args.roll) ? { roll: args.roll } : {}),
        });
        const gatePassed = report.structuralGate ? report.structuralGate.passed : true;
        const pass = report.overall.score >= 0.6 && gatePassed;
        if (args.includeImages !== true) {
          return { ok: pass, overall: report.overall, structuralGate: report.structuralGate, outDir, photos: report.photos };
        }
        const vetoed = new Set((report.structuralGate?.failedViews || []).map((v) => v?.id).filter(Boolean));
        const maxImages = Math.max(1, Math.min(8, Number.isInteger(args.maxImages) ? args.maxImages : 4));
        const sorted = [...(report.photos || [])].sort((a, b) => {
          const av = vetoed.has(a?.id) ? 0 : 1;
          const bv = vetoed.has(b?.id) ? 0 : 1;
          if (av !== bv) return av - bv;
          return (a?.score ?? 1) - (b?.score ?? 1);
        });
        const _mcpImages = [];
        const attachedImages = [];
        for (const row of sorted) {
          if (_mcpImages.length >= maxImages) break;
          if (!row?.id) continue;
          const imgFile = resolveFile(path.join(outDir, `${row.id}.png`));
          if (!fs.existsSync(imgFile)) continue;
          const encoded = await encodePngForMcp(fs.readFileSync(imgFile), { maxBytes: 1000 * 1024 });
          _mcpImages.push(encoded);
          attachedImages.push({
            photoId: row.id,
            file: imgFile,
            score: row.score ?? null,
            bytes: encoded.bytes,
            mimeType: encoded.mimeType,
          });
        }
        return {
          ok: pass,
          overall: report.overall,
          structuralGate: report.structuralGate,
          outDir,
          photos: report.photos,
          attachedImages,
          _mcpImages,
        };
      },
    },
    {
      name: 'calibrate_pose',
      description: '单张照片机位标定（480 组 CPU 粗扫 + Top-K 精扫）。',
      inputSchema: {
        type: 'object',
        required: ['photosPath', 'photoId', 'dir'],
        properties: {
          modelPath: { type: 'string' },
          model: { type: 'object' },
          photosPath: { type: 'string' },
          photoId: { type: 'string' },
          dir: { type: 'string' },
          noBrowser: { type: 'boolean' },
        },
      },
      handler: async (args) => {
        const m = loadModelInput(args);
        const pset = readJSON(args.photosPath);
        const dir = resolveFile(args.dir);
        assertSafePhotoSet(pset, dir);
        const p = (pset.photos || []).find((x) => x.id === args.photoId);
        if (!p) return { ok: false, error: `照片清单里没有 ${args.photoId}` };
        const file = resolvePhotoFile(p.file, dir);
        const r = await calibratePhoto(m, catForModel(m), file, {
          subject: p.subject ?? null, foregroundMask: p.foregroundMask ?? null, kind: p.kind, dir, noBrowser: Boolean(args.noBrowser),
        });
        return { ok: true, photo: args.photoId, declared: { azimuth: p.azimuth, elevation: p.elevation }, best: r.best, top5: r.top };
      },
    },
    {
      name: 'optimize_run',
      description: '对会话执行有预算的多轮自动闭环优化（含隔离试算、质量比较、CAS 原子采纳）。',
      inputSchema: {
        type: 'object',
        required: ['sessionId'],
        properties: {
          sessionId: { type: 'string' },
          workRoot: { type: 'string' },
          maxRounds: { type: 'integer' },
          patience: { type: 'integer' },
          noBrowser: { type: 'boolean' },
          assumeSymmetry: { type: 'boolean' },
          symmetryAxis: { type: 'string', enum: ['x', 'z'] },
        },
      },
      handler: async (args) => {
        assertSafePathSegment(args.sessionId, 'sessionId');
        const ctx = createLoopContext({
          repoRoot: ROOT,
          workRoot: args.workRoot ? resolveFile(args.workRoot) : ROOT,
          sessionId: args.sessionId,
          opts: {
            ...(Number.isInteger(args.maxRounds) ? { maxRounds: args.maxRounds } : {}),
            ...(Number.isInteger(args.patience) ? { patience: args.patience } : {}),
            ...(args.noBrowser !== undefined ? { noBrowser: Boolean(args.noBrowser) } : {}),
            ...(args.assumeSymmetry ? { assumeSymmetry: true, symmetryAxis: args.symmetryAxis || 'x' } : {}),
          },
          log: () => {},
        });
        return runOptimize({ ctx, log: () => {} });
      },
    },
    {
      name: 'export_bundle',
      description: '导出交互式 3D 网页 (.viewer.html)、A4 拼装图纸 (.booklet.pdf) 或 LDraw (.ldr/.mpd)。',
      inputSchema: {
        type: 'object',
        required: ['modelPath', 'format'],
        properties: {
          modelPath: { type: 'string' },
          format: { type: 'string', enum: ['viewer', 'booklet', 'ldraw'] },
          outPath: { type: 'string' },
          geom: { type: 'string', enum: ['ldraw', 'param'] },
        },
      },
      handler: async (args) => {
        const modelAbs = resolveFile(args.modelPath);
        if (args.format === 'ldraw') {
          const m = readJSON(modelAbs);
          const r = toLDrawWithPose(m, catForModel(m), { toLDraw });
          if (!r.ok) return { ok: false, error: r.reason, poseGaps: r.missing ?? [] };
          const extName = r.format === 'mpd' ? '.mpd' : '.ldr';
          const outAbs = resolveFile(args.outPath || modelAbs.replace(/(\.brick)?\.json$/i, '') + extName);
          fs.mkdirSync(path.dirname(outAbs), { recursive: true });
          fs.writeFileSync(outAbs, r.text, 'utf8');
          return { ok: true, format: r.format, file: outAbs };
        }
        const subCmd = args.format === 'booklet' ? 'booklet' : 'viewer';
        const cliArgs = [path.join(ROOT, 'cli/brickkit.mjs'), subCmd, modelAbs];
        if (args.outPath) cliArgs.push('-o', resolveFile(args.outPath));
        if (args.geom) cliArgs.push('--geom', args.geom);
        const r = spawnSync(process.execPath, cliArgs, { cwd: ROOT, encoding: 'utf8', timeout: 300000, shell: false });
        if (r.status !== 0) return { ok: false, error: r.stderr || r.stdout || `exit ${r.status}` };
        return JSON.parse(r.stdout.trim().split('\n').pop());
      },
    },
    {
      name: 'mask_preflight',
      description: '对照片清单执行掩膜碎片化预检（不改打分口径，返回 ok/weak/fragmented 统计与可执行建议）。',
      inputSchema: {
        type: 'object',
        properties: {
          photosPath: { type: 'string' },
          photoSet: { type: 'object' },
          dir: { type: 'string' },
          photoIds: { type: 'array' },
          minMain: { type: 'number' },
        },
      },
      handler: async (args) => {
        const set = loadPhotoSetInput(args);
        if (!set) return { ok: false, error: '缺少 photoSet 或 photosPath' };
        const dir = args.dir ? resolveFile(args.dir) : null;
        assertSafePhotoSet(set, dir);
        return preflightPhotoMasks(set, {
          dir,
          photoIds: Array.isArray(args.photoIds) ? args.photoIds : null,
          ...(Number.isFinite(args.minMain) ? { minMain: args.minMain } : {}),
        });
      },
    },
    {
      name: 'mask_gen',
      description: '生成可审阅的外部二值掩膜 .mask.png 并绑定 SHA-256（reviewed 默认 false）。',
      inputSchema: {
        type: 'object',
        required: ['dir', 'outDir'],
        properties: {
          photosPath: { type: 'string' },
          photoSet: { type: 'object' },
          dir: { type: 'string' },
          outDir: { type: 'string' },
          photoIds: { type: 'array' },
          writeOverlay: { type: 'boolean' },
          force: { type: 'boolean' },
          writePhotosPath: { type: 'string' },
          strategy: { type: 'string', enum: ['default', 'auto', 'mat', 'chroma-baseplate'] },
          chromaColor: { type: 'string', enum: ['auto', 'green', 'blue', 'gray'] },
        },
      },
      handler: async (args) => {
        const set = loadPhotoSetInput(args);
        if (!set) return { ok: false, error: '缺少 photoSet 或 photosPath' };
        const dir = resolveFile(args.dir);
        const outDir = resolveFile(args.outDir);
        assertSafePhotoSet(set, dir, outDir);
        const res = await generateExternalMasks(set, {
          dir,
          outDir,
          photoIds: Array.isArray(args.photoIds) ? args.photoIds : null,
          writeOverlay: args.writeOverlay !== false,
          force: Boolean(args.force),
          strategy: args.strategy || 'default',
          chromaColor: args.chromaColor || 'auto',
        });
        if (args.writePhotosPath) {
          const wp = resolveFile(args.writePhotosPath);
          fs.mkdirSync(path.dirname(wp), { recursive: true });
          fs.writeFileSync(wp, JSON.stringify(res.updatedPhotosSet, null, 2) + '\n', 'utf8');
        }
        return { ok: res.failed.length === 0, ...res };
      },
    },
    {
      name: 'calibration_mat',
      description: '生成 A4 横版实寸 BrickKit 标定垫 SVG 与物理坐标元数据（297×210mm、8mm 凸点网格、4 编码标靶与参考色块）。',
      inputSchema: {
        type: 'object',
        properties: {
          theme: { type: 'string', enum: ['neutral-gray', 'chroma-green', 'chroma-blue'] },
          outPath: { type: 'string' },
          studCols: { type: 'integer' },
          studRows: { type: 'integer' },
        },
      },
      handler: async (args) => {
        const opts = {
          theme: args.theme || 'neutral-gray',
          ...(Number.isInteger(args.studCols) ? { studCols: args.studCols } : {}),
          ...(Number.isInteger(args.studRows) ? { studRows: args.studRows } : {}),
        };
        const metadata = getCalibrationMatMetadata(opts);
        const svg = generateCalibrationMatSvg(opts);
        if (args.outPath) {
          const op = resolveFile(args.outPath);
          fs.mkdirSync(path.dirname(op), { recursive: true });
          fs.writeFileSync(op, svg, 'utf8');
          return { ok: true, file: op, svgBytes: Buffer.byteLength(svg, 'utf8'), metadata };
        }
        return { ok: true, svgBytes: Buffer.byteLength(svg, 'utf8'), metadata, svg };
      },
    },
    {
      name: 'bom_bag_check',
      description: '导入 BrickLink XML / Rebrickable CSV / BrickKit JSON 零件袋并与当前模型核对超用/剩余件。',
      inputSchema: {
        type: 'object',
        properties: {
          modelPath: { type: 'string' },
          model: { type: 'object' },
          bagPath: { type: 'string' },
          bag: { type: ['string', 'object', 'array'] },
          format: { type: 'string', enum: ['auto', 'bricklink-xml', 'rebrickable-csv', 'brickkit-json', 'bricklink', 'rebrickable', 'json'] },
        },
      },
      handler: async (args) => {
        const m = loadModelInput(args);
        let bagInput = args.bag;
        if (bagInput === undefined && args.bagPath) {
          bagInput = fs.readFileSync(resolveFile(args.bagPath), 'utf8');
        }
        if (bagInput === undefined) return { ok: false, error: '缺少 bag 或 bagPath' };
        const formatMap = {
          auto: 'auto',
          bricklink: 'bricklink-xml',
          'bricklink-xml': 'bricklink-xml',
          rebrickable: 'rebrickable-csv',
          'rebrickable-csv': 'rebrickable-csv',
          json: 'brickkit-json',
          'brickkit-json': 'brickkit-json',
        };
        const format = formatMap[String(args.format || 'auto').toLowerCase()] || 'auto';
        const bag = parseBomBag(bagInput, { format });
        const res = checkModelAgainstBomBag(m, bag, catForModel(m));
        return { ...res, bagFormat: bag.format, bagTotalQty: bag.totalQty, unmapped: bag.unmapped };
      },
    },
    {
      name: 'grill_scan',
      description: '扫描多源诊断不确定性并按信息增益/用户成本排序输出本轮 Grill-Me 追问清单（受轮次与题数预算控制）。',
      inputSchema: {
        type: 'object',
        properties: {
          photosPath: { type: 'string' },
          photoSet: { type: 'object' },
          modelPath: { type: 'string' },
          model: { type: 'object' },
          diffReportPath: { type: 'string' },
          diffReport: { type: 'object' },
          observationsPath: { type: 'string' },
          observations: { type: 'object' },
          round: { type: 'integer' },
          maxQuestions: { type: 'integer' },
          maxRounds: { type: 'integer' },
        },
      },
      handler: async (args) => {
        const photosSet = loadPhotoSetInput(args);
        if (photosSet) assertSafePhotoSet(photosSet, null);
        const model = (args.model || args.modelPath) ? loadModelInput(args) : null;
        const diffReport = args.diffReport || (args.diffReportPath ? readJSON(args.diffReportPath) : null);
        const observations = args.observations || (args.observationsPath ? readJSON(args.observationsPath) : null);
        const res = scanGrillCandidates({
          photosSet,
          model,
          diffReport,
          observations,
          round: Number.isInteger(args.round) ? args.round : 1,
          maxQuestions: Number.isInteger(args.maxQuestions) ? args.maxQuestions : 3,
          maxRounds: Number.isInteger(args.maxRounds) ? args.maxRounds : 3,
        });
        return { ok: true, ...res };
      },
    },
    {
      name: 'grill_apply',
      description: '将用户对 Grill-Me 追问的回答落地为 user-confirmed 真值锁，并校验是否推翻已有真值锁。',
      inputSchema: {
        type: 'object',
        required: ['answers'],
        properties: {
          observationsPath: { type: 'string' },
          observations: { type: 'object' },
          modelPath: { type: 'string' },
          model: { type: 'object' },
          answers: { type: 'array' },
          outObservationsPath: { type: 'string' },
          outModelPath: { type: 'string' },
        },
      },
      handler: async (args) => {
        const prevObs = args.observations || (args.observationsPath ? readJSON(args.observationsPath) : { format: 'brickbuild-observations', lockedFacts: [] });
        const model = (args.model || args.modelPath) ? loadModelInput(args) : null;
        const applied = applyGrillAnswers(prevObs, model, args.answers);
        const lockCheck = enforceUserConfirmedLocks(applied.observations, prevObs);
        if (args.outObservationsPath) {
          const op = resolveFile(args.outObservationsPath);
          fs.mkdirSync(path.dirname(op), { recursive: true });
          fs.writeFileSync(op, JSON.stringify(applied.observations, null, 2) + '\n', 'utf8');
        }
        if (args.outModelPath && applied.model) {
          const mp = resolveFile(args.outModelPath);
          fs.mkdirSync(path.dirname(mp), { recursive: true });
          fs.writeFileSync(mp, JSON.stringify(applied.model, null, 2) + '\n', 'utf8');
        }
        return { ok: applied.errors.length === 0 && lockCheck.ok, ...applied, lockCheck };
      },
    },
    {
      name: 'model_render',
      description: '渲染 3D 模型单视图、四视图（正/右/背/左）、六视图（含顶/底）或自定义视角拼图，支持按模块/零件隔离、可开合机关状态与网格标尺，并可直接返回 MCP image 供视觉大模型查验。',
      inputSchema: {
        type: 'object',
        properties: {
          modelPath: { type: 'string' },
          model: { type: 'object' },
          preset: { type: 'string', enum: ['single', 'four-view', 'six-view', 'custom'] },
          az: { type: 'number' },
          el: { type: 'number' },
          views: { type: 'array' },
          module: { type: 'string' },
          partIds: { type: 'array' },
          mech: { type: 'string' },
          ortho: { type: 'boolean' },
          fov: { type: 'number' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          geom: { type: 'string', enum: ['ldraw', 'param'] },
          noBrowser: { type: 'boolean' },
          showGrid: { type: 'boolean' },
          outPath: { type: 'string' },
          includeImage: { type: 'boolean' },
        },
      },
      handler: async (args) => {
        const m = loadModelInput(args);
        const outPath = args.outPath ? resolveFile(args.outPath) : null;
        const res = await renderModelViews(m, catForModel(m), {
          preset: args.preset,
          az: args.az,
          el: args.el,
          views: args.views,
          module: args.module,
          partIds: args.partIds,
          mech: args.mech,
          ortho: args.ortho,
          fov: args.fov,
          width: args.width,
          height: args.height,
          geom: args.geom,
          noBrowser: args.noBrowser,
          showGrid: args.showGrid,
          outPath,
        });
        const { pngBuffer, ...meta } = res;
        if (args.includeImage === false) return meta;
        const encoded = await encodePngForMcp(pngBuffer);
        return {
          ...meta,
          imageBytes: encoded.bytes,
          mimeType: encoded.mimeType,
          _mcpImages: [encoded],
        };
      },
    },
    {
      name: 'photo_crop',
      description: '按归一化或像素区域裁切放大实拍照片，并可选叠加原图像素坐标网格尺，直接返回 MCP image 供视觉大模型数凸点、看砖缝与核对局部零件。',
      inputSchema: {
        type: 'object',
        required: ['photoPath'],
        properties: {
          photoPath: { type: 'string' },
          rect: { type: 'object' },
          rectNorm: { type: 'array' },
          maxWidth: { type: 'integer' },
          showGrid: { type: 'boolean' },
          gridStep: { type: 'integer' },
          outPath: { type: 'string' },
          includeImage: { type: 'boolean' },
        },
      },
      handler: async (args) => {
        const outPath = args.outPath ? resolveFile(args.outPath) : null;
        const res = await cropPhotoWithGrid(resolveFile(args.photoPath), {
          rect: args.rect,
          rectNorm: args.rectNorm,
          maxWidth: args.maxWidth,
          showGrid: args.showGrid,
          gridStep: args.gridStep,
          outPath,
        });
        const { pngBuffer, ...meta } = res;
        if (args.includeImage === false) return meta;
        const encoded = await encodePngForMcp(pngBuffer);
        return {
          ...meta,
          imageBytes: encoded.bytes,
          mimeType: encoded.mimeType,
          _mcpImages: [encoded],
        };
      },
    },
    {
      name: 'calibration_mat_detect',
      description: '检测照片中的 BrickKit A4 标定垫，解算平面单应性矩阵、真实 px/stud 比例尺与 8 格参考色块白平衡增益。',
      inputSchema: {
        type: 'object',
        required: ['photoPath'],
        properties: {
          photoPath: { type: 'string' },
          theme: { type: 'string', enum: ['neutral-gray', 'chroma-green', 'chroma-blue'] },
          workHeight: { type: 'integer' },
        },
      },
      handler: async (args) => {
        const abs = resolveFile(args.photoPath);
        if (!fs.existsSync(abs)) return { ok: false, error: `找不到照片文件：${args.photoPath}` };
        return detectCalibrationMat(fs.readFileSync(abs), {
          theme: args.theme || 'neutral-gray',
          ...(Number.isInteger(args.workHeight) ? { workHeight: args.workHeight } : {}),
        });
      },
    },
    {
      name: 'region_diagnose',
      description: '对指定视角执行面内色边/砖缝与局部垂直偏移诊断（突破外轮廓 IoU 盲区，纯诊断不改 diff 门禁），可选返回标注对比图。',
      inputSchema: {
        type: 'object',
        required: ['photoPath'],
        properties: {
          modelPath: { type: 'string' },
          model: { type: 'object' },
          photoPath: { type: 'string' },
          az: { type: 'number' },
          el: { type: 'number' },
          roll: { type: 'integer' },
          subject: { type: 'array' },
          whiteRescue: { type: 'boolean' },
          regionNorm: { type: 'array' },
          width: { type: 'integer' },
          noBrowser: { type: 'boolean' },
          includeImage: { type: 'boolean' },
        },
      },
      handler: async (args) => {
        const m = loadModelInput(args);
        const catM = catForModel(m);
        const absPhoto = resolveFile(args.photoPath);
        if (!fs.existsSync(absPhoto)) return { ok: false, error: `找不到照片文件：${args.photoPath}` };
        const photoBuf = fs.readFileSync(absPhoto);

        const az = Number.isFinite(Number(args.az)) ? Number(args.az) : 0;
        const el = Number.isFinite(Number(args.el)) ? Number(args.el) : 5;
        const roll = Number.isInteger(args.roll) ? args.roll : 0;
        const width = Number.isInteger(args.width) ? Math.max(128, Math.min(1024, args.width)) : 512;
        const noBrowser = Boolean(args.noBrowser);

        const A = await extractPhotoMask(photoBuf, {
          height: MASK_HEIGHT,
          subject: Array.isArray(args.subject) ? args.subject : null,
          elevation: el,
          whiteRescue: Boolean(args.whiteRescue),
        });

        let renderBuf;
        let renderMethod = 'cpu-approx';
        let fallbackReason = null;
        if (!noBrowser) {
          let session = null;
          try {
            const baked = await getModelGeometries(m, catM);
            session = await createRenderSession(m, baked);
            renderBuf = await session.shot({ az, el, w: width, h: width, ortho: true });
            renderMethod = baked?.parts ? 'ldraw-chromium' : 'param-chromium';
          } catch (err) {
            fallbackReason = String(err?.message || err);
            if (session) await session.close().catch(() => {});
            const cpu = createCpuRenderSession(m, catM);
            try {
              renderBuf = await cpu.shot({ az, el, w: width, h: width, ortho: true });
            } finally {
              await cpu.close().catch(() => {});
            }
          } finally {
            if (session) await session.close().catch(() => {});
          }
        } else {
          const cpu = createCpuRenderSession(m, catM);
          try {
            renderBuf = await cpu.shot({ az, el, w: width, h: width, ortho: true });
          } finally {
            await cpu.close().catch(() => {});
          }
        }

        const basePrep = await prepareRender(renderBuf, { height: A.h });
        const prepared = roll ? rotatePrepared(basePrep, roll) : basePrep;
        const pair = await pairWith(A, null, { height: A.h, prepared });

        const { A: mA, B: mB, W: mW, H: mH, ca: mCa, cb: mCb, scale: mScale, cameraTransform: mCt } = pair;
        const pMask = padMask(mA.mask, mA.w, mA.h, mW, mH);
        const pRgba = (mA.w === mW && mA.h === mH) ? mA.rgba : (() => {
          const out = new Uint8Array(mW * mH * 4);
          for (let py = 0; py < mA.h; py++) {
            out.set(mA.rgba.subarray(py * mA.w * 4, (py + 1) * mA.w * 4), py * mW * 4);
          }
          return out;
        })();

        let rMask;
        let rRgba;
        if (mCt) {
          rMask = mB.mask;
          rRgba = mB.rgba;
        } else {
          rMask = new Uint8Array(mW * mH);
          rRgba = new Uint8Array(mW * mH * 4);
          if (mCa && mCb && mScale) {
            for (let py = 0; py < mH; py++) {
              for (let px = 0; px < mW; px++) {
                const qx = Math.round(mCb.x + (px - mCa.x) / mScale);
                const qy = Math.round(mCb.y + (py - mCa.y) / mScale);
                if (qx >= 0 && qx < mB.w && qy >= 0 && qy < mB.h && mB.mask[qy * mB.w + qx]) {
                  const di = py * mW + px;
                  const si = qy * mB.w + qx;
                  rMask[di] = 1;
                  rRgba[di * 4] = mB.rgba[si * 4];
                  rRgba[di * 4 + 1] = mB.rgba[si * 4 + 1];
                  rRgba[di * 4 + 2] = mB.rgba[si * 4 + 2];
                  rRgba[di * 4 + 3] = mB.rgba[si * 4 + 3];
                }
              }
            }
          }
        }

        const diagnosis = analyzeRegionalInternalFit(pRgba, pMask, rRgba, rMask, mW, mH, {
          regionNorm: Array.isArray(args.regionNorm) ? args.regionNorm : null,
        });

        const payload = {
          ok: true,
          renderMethod,
          fallbackReason,
          pose: { az, el, roll },
          silhouetteIoU: +(pair.silhouetteIoU ?? 0).toFixed(4),
          diagnosis,
        };
        if (args.includeImage === false) return payload;
        const cmpPng = renderRegionComparisonPng({ pRgba, rRgba, W: mW, H: mH, diagnosis });
        const encoded = await encodePngForMcp(cmpPng);
        return {
          ...payload,
          imageBytes: encoded.bytes,
          mimeType: encoded.mimeType,
          _mcpImages: [encoded],
        };
      },
    },
    {
      name: 'color_availability_check',
      description: '基于本地 Rebrickable CSV 或 JSON 映射表，离线校验整模型或单个 (零件×色号) 在现实世界中的可买性与最接近 Lab 替代色。',
      inputSchema: {
        type: 'object',
        properties: {
          modelPath: { type: 'string' },
          model: { type: 'object' },
          part: { type: 'string' },
          color: { type: 'integer' },
          availabilityPath: { type: 'string' },
          availability: { type: 'object' },
          availabilityCsv: { type: 'string' },
        },
      },
      handler: async (args) => {
        let index;
        try {
          index = loadAvailabilityInput(args);
        } catch (err) {
          return { ok: false, error: err.message };
        }
        if (!index) {
          return { ok: false, error: '缺少离线可买性数据（availabilityPath / availability / availabilityCsv）' };
        }
        if (args.model || args.modelPath) {
          const m = loadModelInput(args);
          const audit = auditColorAvailability(m, index, catForModel(m));
          return { mode: 'model', ...audit };
        }
        if (args.part) {
          const normPart = normalizePartId(args.part);
          const set = index.get(normPart);
          const table = loadLdrawColorTable();
          const availableColors = set
            ? [...set].sort((a, b) => a - b).map((id) => {
              const c = cat.colors?.[String(id)] || table.byId.get(id);
              return { color: id, name: c?.name || null, zh: c?.zh || null, hex: c?.hex || null };
            })
            : [];
          let available = null;
          let suggestedColors = [];
          if (set && Number.isInteger(args.color)) {
            available = set.has(args.color);
            if (!available) {
              const synth = {
                format: 'brickbuild',
                version: '0.2',
                parts: [{ id: 'p1', part: normPart, color: args.color, at: [0, 0, 0], step: 1 }],
              };
              const audit = auditColorAvailability(synth, index, cat);
              suggestedColors = audit.unavailable[0]?.suggestedColors || [];
            }
          }
          return {
            ok: true,
            mode: 'part',
            part: String(args.part),
            normalizedPart: normPart,
            inIndex: Boolean(set),
            ...(Number.isInteger(args.color) ? { color: args.color, available } : {}),
            availableColorsCount: availableColors.length,
            availableColors,
            suggestedColors,
          };
        }
        return { ok: false, error: '需要提供 model / modelPath 或 part' };
      },
    },
    {
      name: 'module_manage',
      description: '创建/修改/删除 modules[]、批量归组零件并维护 subassembly 装配步 steps[].attach，同时返回局部校验差异。',
      inputSchema: {
        type: 'object',
        required: ['op'],
        properties: {
          modelPath: { type: 'string' },
          model: { type: 'object' },
          outPath: { type: 'string' },
          op: { type: 'string', enum: ['upsert', 'remove', 'assign'] },
          id: { type: 'string' },
          label: { type: 'string' },
          name: { type: 'string' },
          parent: { type: 'string' },
          explode: { type: 'array' },
          insertFrom: { type: 'array', items: {type:'number'}, minItems:3, maxItems:3 },
          subassembly: { type: 'boolean' },
          note: { type: 'string' },
          partIds: { type: 'array' },
          attachStep: { type: 'integer' },
          autoAttachStep: { type: 'boolean' },
          attachTitle: { type: 'string' },
          clear: { type: 'boolean' },
          rejectOnNewError: { type: 'boolean' },
        },
      },
      handler: async (args) => {
        const m = loadModelInput(args);
        const res = manageModule(m, catForModel(m), args);
        if (!res.ok) return res;
        if (res.committed && args.outPath) {
          const op = resolveFile(args.outPath);
          fs.mkdirSync(path.dirname(op), { recursive: true });
          fs.writeFileSync(op, JSON.stringify(res.model, null, 2) + '\n', 'utf8');
        }
        const { validation: _val, model: outModel, ...summary } = res;
        return { ...summary, ...(args.outPath ? { file: resolveFile(args.outPath) } : { model: outModel }) };
      },
    },
    {
      name: 'mechanism_discover',
      description: '自动从模型物理连接器（bar↔clip/pin↔hole/ball↔socket）与目录 hinge 基准中发现可开合转轴，检测刚性凸点锁死并扫掠测出无碰最大开合角与拆卸净空。',
      inputSchema: {
        type: 'object',
        properties: {
          modelPath: { type: 'string' },
          model: { type: 'object' },
          partIds: { type: 'array' },
          module: { type: 'string' },
          range: { type: 'array' },
          id: { type: 'string' },
        },
      },
      handler: async (args) => {
        const m = loadModelInput(args);
        return discoverMechanisms(m, catForModel(m), args);
      },
    },
    {
      name: 'mechanism_manage',
      description: '声明、修改、删除或非破坏性测试可开合机构（支持 autoAxis 自动推导真实转轴），立即运行行程扫掠与过约束审计，并可选返回合/开双格视觉对比图。',
      inputSchema: {
        type: 'object',
        required: ['op'],
        properties: {
          modelPath: { type: 'string' },
          model: { type: 'object' },
          outPath: { type: 'string' },
          op: { type: 'string', enum: ['upsert', 'remove', 'test'] },
          id: { type: 'string' },
          label: { type: 'string' },
          type: { type: 'string', enum: ['hinge', 'slide', 'removable'] },
          parts: { type: 'array' },
          module: { type: 'string' },
          groups: { type: 'array' },
          groupAxes: { type: 'array', items: {type:'object'} },
          durationSeconds: { type:'number', exclusiveMinimum:0 },
          closedAtMax: { type:'boolean' },
          pivot: { type: 'array' },
          axis: { type: 'array' },
          range: { type: 'array' },
          offset: { type: 'array' },
          default: { type: 'number' },
          restAngle: { type: 'number' },
          evidence: { type: 'array' },
          autoAxis: { type: 'boolean' },
          rejectOnNewError: { type: 'boolean' },
          includeImage: { type: 'boolean' },
          az: { type: 'number' },
          el: { type: 'number' },
          width: { type: 'integer' },
          noBrowser: { type: 'boolean' },
        },
      },
      handler: async (args) => {
        const m = loadModelInput(args);
        const mCat = catForModel(m);
        const res = manageMechanism(m, mCat, args);
        if (res.committed && args.outPath && res.model) {
          const op = resolveFile(args.outPath);
          fs.mkdirSync(path.dirname(op), { recursive: true });
          fs.writeFileSync(op, JSON.stringify(res.model, null, 2) + '\n', 'utf8');
        }
        const previewTarget = res.model || res._previewModel;
        const { validation: _val, _previewModel, model: outModel, ...summary } = res;
        const outPayload = {
          ...summary,
          ...(res.committed ? (args.outPath ? { file: resolveFile(args.outPath) } : { model: outModel }) : {}),
        };
        if (args.includeImage === true && res.mechanism && previewTarget) {
          const preview = await renderMechanismPreview(previewTarget, mCat, res.mechanism, {
            az: args.az,
            el: args.el,
            width: args.width,
            noBrowser: Boolean(args.noBrowser),
          });
          const encoded = await encodePngForMcp(preview.pngBuffer);
          outPayload.preview = {
            method: preview.method,
            fallbackReason: preview.fallbackReason,
            mechanismId: preview.mechanismId,
            closedVal: preview.closedVal,
            openVal: preview.openVal,
            width: preview.width,
            height: preview.height,
            imageBytes: encoded.bytes,
            mimeType: encoded.mimeType,
          };
          outPayload._mcpImages = [encoded];
        }
        return outPayload;
      },
    },
  ];

  const toolMap = new Map(TOOLS.map((t) => [t.name, t]));

  const RESOURCES = [
    {
      uri: 'brickkit://docs/vlm-playbook',
      name: 'BrickKit VLM 视觉大模型重建编排指南',
      description: `docs/VLM-RECONSTRUCTION-PLAYBOOK.md：${TOOLS.length} 个 MCP 工具分工、六阶段重建循环、提示词模板与排障速查。`,
      mimeType: 'text/markdown',
      read: () => fs.readFileSync(path.join(ROOT, 'docs/VLM-RECONSTRUCTION-PLAYBOOK.md'), 'utf8'),
    },
    {
      uri: 'brickkit://docs/workflow',
      name: 'BrickKit 建模与验证工作流规范',
      description: 'AGENTS.md 核心红线与简单/完整路径 SOP。',
      mimeType: 'text/markdown',
      read: () => fs.readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8'),
    },
    {
      uri: 'brickkit://schemas/brickbuild',
      name: 'BrickBuild JSON Schema',
      description: 'schema/brickbuild.schema.json 格式规范。',
      mimeType: 'application/json',
      read: () => fs.readFileSync(path.join(ROOT, 'schema/brickbuild.schema.json'), 'utf8'),
    },
    {
      uri: 'brickkit://catalog/summary',
      name: 'BrickKit 零件与颜色目录概览',
      description: '精选目录、扩展目录与颜色表统计摘要。',
      mimeType: 'application/json',
      read: () => {
        const categories = {};
        for (const def of Object.values(cat.curated || {})) {
          const k = def?.category || def?.kind || 'other';
          categories[k] = (categories[k] || 0) + 1;
        }
        return JSON.stringify({
          curatedCount: Object.keys(cat.curated || {}).length,
          mergedCount: Object.keys(cat.parts || {}).length,
          colorCount: Object.keys(cat.colors || {}).length,
          curatedCategories: categories,
          sampleCuratedIds: Object.keys(cat.curated || {}).slice(0, 30),
        }, null, 2);
      },
    },
  ];
  const resourceMap = new Map(RESOURCES.map((r) => [r.uri, r]));

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return reply({
        jsonrpc: '2.0',
        id: msg && msg.id !== undefined ? msg.id : null,
        error: { code: -32600, message: 'Invalid Request' },
      });
    }

    const { id, method, params = {} } = msg;
    const isNotification = id === undefined;
    // JSON-RPC 2.0：notification（无 id）绝不产生响应帧（writeResponse 对 null 直接跳过）。
    const reply = (payload) => (isNotification ? null : payload);

    try {
      if (method === 'initialize') {
        return reply({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
            },
            serverInfo: { name: 'brickkit-mcp', version: '0.3.0' },
          },
        });
      }
      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return null;
      }
      if (method === 'ping') {
        return isNotification ? null : { jsonrpc: '2.0', id, result: {} };
      }
      if (method === 'tools/list') {
        return reply({
          jsonrpc: '2.0',
          id,
          result: {
            tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
          },
        });
      }
      if (method === 'tools/call') {
        const name = params?.name;
        const toolArgs = params?.arguments ?? {};
        if (typeof name !== 'string' || !toolMap.has(name)) {
          return reply({ jsonrpc: '2.0', id, error: { code: -32602, message: `未知工具：${name}` } });
        }
        const tool = toolMap.get(name);
        const schemaErr = validateSchemaArgs(toolArgs, tool.inputSchema);
        if (schemaErr) {
          return reply({ jsonrpc: '2.0', id, error: { code: -32602, message: `参数校验失败（${name}）：${schemaErr}` } });
        }
        try {
          const out = await tool.handler(toolArgs);
          let mcpImages = [];
          let cleanOut = out;
          if (out && typeof out === 'object' && Array.isArray(out._mcpImages)) {
            mcpImages = out._mcpImages;
            const { _mcpImages, ...rest } = out;
            cleanOut = rest;
          }
          const content = [{ type: 'text', text: JSON.stringify(cleanOut) }];
          for (const img of mcpImages) {
            if (img && typeof img.data === 'string' && img.data.length > 0) {
              content.push({
                type: 'image',
                data: img.data,
                mimeType: img.mimeType || 'image/png',
              });
            }
          }
          return reply({
            jsonrpc: '2.0',
            id,
            result: {
              content,
              structuredContent: cleanOut,
              isError: cleanOut?.ok === false,
            },
          });
        } catch (err) {
          const payload = { ok: false, error: String(err?.message || err) };
          return reply({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload) }],
              structuredContent: payload,
              isError: true,
            },
          });
        }
      }
      if (method === 'resources/list') {
        return reply({
          jsonrpc: '2.0',
          id,
          result: {
            resources: RESOURCES.map(({ uri, name, description, mimeType }) => ({ uri, name, description, mimeType })),
          },
        });
      }
      if (method === 'resources/read') {
        const uri = params?.uri;
        if (typeof uri !== 'string' || !resourceMap.has(uri)) {
          return reply({ jsonrpc: '2.0', id, error: { code: -32002, message: `找不到资源：${uri}` } });
        }
        const res = resourceMap.get(uri);
        return reply({
          jsonrpc: '2.0',
          id,
          result: {
            contents: [{ uri: res.uri, mimeType: res.mimeType, text: res.read() }],
          },
        });
      }
      if (method === 'prompts/list') {
        return reply({ jsonrpc: '2.0', id, result: { prompts: listMcpPrompts() } });
      }
      if (method === 'prompts/get') {
        const promptName = params?.name;
        const promptArgs = params?.arguments ?? {};
        if (typeof promptName !== 'string' || !promptName.trim()) {
          return reply({ jsonrpc: '2.0', id, error: { code: -32602, message: 'prompts/get 缺少必填参数 name' } });
        }
        try {
          const promptRes = getMcpPrompt(promptName, promptArgs);
          return reply({ jsonrpc: '2.0', id, result: promptRes });
        } catch (err) {
          return reply({
            jsonrpc: '2.0',
            id,
            error: { code: Number.isInteger(err?.code) ? err.code : -32602, message: String(err?.message || err) },
          });
        }
      }

      if (isNotification) return null;
      return reply({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (err) {
      if (isNotification) return null;
      return reply({ jsonrpc: '2.0', id, error: { code: -32603, message: String(err?.message || err) } });
    }
  }

  /**
   * 启动 stdio 监听循环（支持标准换行分隔 JSON-RPC 2.0 及 Content-Length 帧）。
   */
  function startStdio(input = process.stdin, output = process.stdout) {
    let buf = Buffer.alloc(0);
    let queue = Promise.resolve();

    const writeResponse = (resp, useHeader = false) => {
      if (!resp) return;
      const json = JSON.stringify(resp);
      if (useHeader) {
        const bytes = Buffer.byteLength(json, 'utf8');
        output.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
      } else {
        output.write(json + '\n');
      }
    };

    const enqueue = (rawStr, useHeader) => {
      queue = queue.then(async () => {
        let parsed;
        try {
          parsed = JSON.parse(rawStr);
        } catch {
          writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, useHeader);
          return;
        }
        const resp = await handleMessage(parsed);
        writeResponse(resp, useHeader);
      }).catch((err) => {
        process.stderr.write(`[brickkit-mcp] internal error: ${err?.stack || err}\n`);
      });
    };

    const drainBuffer = () => {
      while (buf.length > 0) {
        const str = buf.toString('utf8');
        if (/^Content-Length:/i.test(str)) {
          const sepIdx = buf.indexOf('\r\n\r\n');
          const altIdx = sepIdx >= 0 ? sepIdx : buf.indexOf('\n\n');
          const sepLen = sepIdx >= 0 ? 4 : 2;
          if (altIdx < 0) break;
          const header = buf.slice(0, altIdx).toString('utf8');
          const m = header.match(/Content-Length:\s*(\d+)/i);
          if (!m) {
            buf = buf.slice(altIdx + sepLen);
            continue;
          }
          const len = Number(m[1]);
          const totalNeed = altIdx + sepLen + len;
          if (buf.length < totalNeed) break;
          const payload = buf.slice(altIdx + sepLen, totalNeed).toString('utf8');
          buf = buf.slice(totalNeed);
          enqueue(payload, true);
        } else {
          const nlIdx = buf.indexOf('\n');
          if (nlIdx < 0) break;
          const line = buf.slice(0, nlIdx).toString('utf8').trim();
          buf = buf.slice(nlIdx + 1);
          if (line) enqueue(line, false);
        }
      }
    };

    input.on('data', (chunk) => {
      buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')]);
      drainBuffer();
    });
    input.on('end', () => {
      const rem = buf.toString('utf8').trim();
      if (rem && !/^Content-Length:/i.test(rem)) {
        buf = Buffer.alloc(0);
        enqueue(rem, false);
      }
    });
  }

  return { tools: TOOLS, resources: RESOURCES, handleMessage, startStdio, minifigCalibrationPolicy };
}
