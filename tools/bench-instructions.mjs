#!/usr/bin/env node
/**
 * tools/bench-instructions.mjs — Phase 56C：官方说明书图纸真值核对工具
 *
 * 用「真实 LEGO 官方说明书」逐步骤转录出的参考真值（ground truth）去核对
 * BrickKit 模型（*.brick.json）在对应步骤里的新增件：件数、颜色、外形脚印、
 * 厚度、零件号、朝向。输出可解释的 命中(hit) / 缺失(miss) / 冲突(conflict) /
 * 多余(unexpected) / 未评(unevaluated)，并严格区分「全模型」与「部分步骤」
 * 两种证据范围——部分步骤真值绝不输出整机准确率。
 *
 * 设计原则：
 *   · 精简、可复用：真值是一个纯 JSON fixture（不含任何 PDF/图片字节），
 *     绑定 {PDF sha256, 总页数, 套装号, 页码, 步骤号, 转录者/方法}。
 *     第二套说明书只要照 docs/phase56-instructions.md 的格式再写一份 fixture 即可接入。
 *   · 离线友好：不给 --pdf 时完全离线（只用 fixture + 模型 + 目录核对），
 *     日常测试无需下载；给 --pdf 时用 pdfjs-dist 实测页数/封面文字并核验摘要。
 *   · 不分发原始资料：PDF 与渲染图只进 .tmp 缓存，不入库不进 out 报告。
 *
 * 用法：
 *   node tools/bench-instructions.mjs <model.brick.json> --fixture <fixture.json> \
 *        [--pdf <说明书.pdf>] [--steps 1-9 | 1,2,3] [--out <report.json>] [--pretty] [--quiet]
 *
 * 退出码：0 = 参评步骤全部通过；1 = 参评步骤存在 miss/conflict/unexpected；
 *         2 = 用法错误或来源核验致命失败（摘要不符/页码越界/fixture 非法）。
 *
 * 报告 schema：brickkit-instructions-bench/1（字段见 docs/phase56-instructions.md）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts } from '../src/core/core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BENCH_FORMAT = 'brickkit-instructions-bench/1';
export const FIXTURE_FORMAT = 'brickkit-instructions-gt/1';
const DEFAULT_OUT = path.join(ROOT, 'out', 'phase56', 'instructions', 'instructions-bench-report.json');

/* ------------------------------------------------------------ 基础工具 */
export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** 仓库标准加载器：mergeCatalogParts（精选目录为骨架，LDraw 扩展按白名单继承），
 *  禁止手写展开合并（test/catalog-merge.test.mjs 门槛）。 */
export function loadCatalog(rootDir = ROOT) {
  const load = (f) => readJson(path.join(rootDir, 'catalog', f)).parts || {};
  return mergeCatalogParts(load('parts-ldraw.json'), load('parts.json'));
}

export function loadColors(rootDir = ROOT) {
  return readJson(path.join(rootDir, 'catalog', 'colors.json')).colors || {};
}

/** 模型零件的朝向类别： BrickKit 约定 up:'+y'（或缺省）为水平凸点朝上。 */
export function orientationClass(part) {
  return !part.up || part.up === '+y' ? 'horizontal' : 'vertical';
}

/**
 * 某条 expect 实际会被硬校验的字段清单。connection（连接说明）是转录备注，
 * 永不参与自动比对——pass 只建立在 verifiedFields 之上，未核验项不计通过。
 */
export function verifiedFieldsOf(e) {
  const f = ['count'];
  if (e.color !== undefined) f.push('color');
  if (e.footprint !== undefined) f.push('footprint');
  if (e.heightPlates !== undefined) f.push('heightPlates');
  if (e.part || e.partAlternatives) f.push('part');
  if (e.orientation && e.orientConfidence === 'high') f.push('orientation');
  if (Array.isArray(e.placements)) f.push('placements');
  return f;
}

/** 零件目录尺寸在模型 rot 下的有效脚印（rot 90/270 时 x/z 互换），按升序规约。 */
export function effectiveFootprint(part, catalog) {
  const def = catalog[part.part];
  if (!def || !Array.isArray(def.size) || def.size.length < 2) return null;
  const rot = ((Number(part.rot) || 0) % 180 + 180) % 180;
  const fp = rot === 90 ? [def.size[1], def.size[0]] : [def.size[0], def.size[1]];
  return [...fp].sort((a, b) => a - b);
}

const fpKey = (fp) => (fp ? `${fp[0]}x${fp[1]}` : '?');
const heightOf = (part, catalog) => (catalog[part.part] ? catalog[part.part].h : null);

/* --------------------------------------------------------- fixture 校验 */
/**
 * 校验 fixture 结构合法性。返回 { ok, errors, warnings }。
 * 静态页码越界（step.page > source.pageCount）也在这里拦截——离线也能查出「缺页/错页」。
 */
export function validateFixture(fixture, { colors = {} } = {}) {
  const errors = [];
  const warnings = [];
  const add = (code, msg) => errors.push({ code, msg });

  if (!fixture || typeof fixture !== 'object') { add('fixture-invalid', 'fixture 不是对象'); return { ok: false, errors, warnings }; }
  if (fixture.format !== FIXTURE_FORMAT) add('format-mismatch', `format 应为 ${FIXTURE_FORMAT}，实际 ${JSON.stringify(fixture.format)}`);
  const set = fixture.set || {};
  if (!set.number || !/^[0-9A-Za-z-]{3,10}$/.test(String(set.number))) add('set-number-missing', `set.number 非法：${JSON.stringify(set.number)}`);
  const src = fixture.source || {};
  if (!/^[0-9a-f]{64}$/.test(String(src.sha256 || ''))) add('sha256-missing', 'source.sha256 必须是 64 位十六进制（PDF 摘要）');
  if (!Number.isInteger(src.pageCount) || src.pageCount < 1) add('page-count-missing', 'source.pageCount 必须是正整数');

  const ev = fixture.evidence || {};
  if (!['partial-steps', 'full-model'].includes(ev.scope)) add('scope-invalid', `evidence.scope 必须是 partial-steps|full-model，实际 ${JSON.stringify(ev.scope)}`);
  if (!Array.isArray(ev.steps) || !ev.steps.length) add('evidence-steps-missing', 'evidence.steps 不能为空');
  if (!Array.isArray(ev.pages) || !ev.pages.length) add('evidence-pages-missing', 'evidence.pages 不能为空');
  if (!ev.transcriber) warnings.push({ code: 'transcriber-missing', msg: 'evidence.transcriber 缺失（建议注明转录者与方法）' });

  const colorIds = new Set(Object.keys(colors));
  const stepList = Array.isArray(fixture.steps) ? fixture.steps : [];
  if (!stepList.length) add('steps-missing', 'steps 不能为空');
  if (!fixture.set || !fixture.set.variant) {
    warnings.push({ code: 'variant-missing', msg: 'set.variant 缺失：真值未声明造型变体，无法参与跨造型防误用对照' });
  }

  const seenRefs = new Set();
  let fixtureHasPlacements = false;
  const expectsNeedingBasis = [];
  for (const [i, st] of stepList.entries()) {
    const tag = `steps[${i}](step=${st && st.step})`;
    if (!Number.isInteger(st.step) || st.step < 1) { add('step-number-invalid', `${tag} 步骤号必须是正整数`); continue; }
    if (!Number.isInteger(st.page) || st.page < 1) { add('page-invalid', `${tag} 页码必须是正整数`); continue; }
    if (Number.isInteger(src.pageCount) && st.page > src.pageCount) add('page-out-of-range', `${tag} 引用第 ${st.page} 页，超出 source.pageCount=${src.pageCount}`);
    if (Array.isArray(ev.pages) && !ev.pages.includes(st.page)) add('page-not-in-evidence', `${tag} 页 ${st.page} 未列入 evidence.pages`);
    if (Array.isArray(ev.steps) && !ev.steps.includes(st.step)) add('step-not-in-evidence', `${tag} 步骤 ${st.step} 未列入 evidence.steps`);
    const expects = Array.isArray(st.expects) ? st.expects : [];
    if (!expects.length) { add('expects-missing', `${tag} expects 不能为空`); continue; }
    for (const [j, e] of expects.entries()) {
      const etag = `${tag} expects[${j}](ref=${e && e.ref})`;
      if (!e.ref) add('ref-missing', `${etag} 缺 ref`);
      else if (seenRefs.has(e.ref)) add('ref-duplicate', `${etag} ref 重复：${e.ref}`);
      else seenRefs.add(e.ref);
      if (!Number.isInteger(e.count) || e.count < 1) add('count-invalid', `${etag} count 必须是 ≥1 整数`);
      if (e.color !== undefined && !(String(e.color) in colors)) add('unknown-color', `${etag} color ${e.color} 不在 catalog/colors.json 中`);
      if (e.footprint !== undefined) {
        const fps = Array.isArray(e.footprint) && Array.isArray(e.footprint[0]) ? e.footprint : [e.footprint];
        if (!fps.every((f) => Array.isArray(f) && f.length === 2 && f.every((n) => Number.isInteger(n) && n >= 1))) {
          add('footprint-invalid', `${etag} footprint 必须是 [w,d] 或其数组（正整数）`);
        }
      }
      if (e.heightPlates !== undefined) {
        const hs = Array.isArray(e.heightPlates) ? e.heightPlates : [e.heightPlates];
        if (!hs.every((h) => Number.isInteger(h) && h >= 1)) add('height-invalid', `${etag} heightPlates 必须是正整数或其数组`);
      }
      if (e.part && e.partAlternatives) add('part-conflict', `${etag} part 与 partAlternatives 只能给一个`);
      if (e.part && !/^[0-9A-Za-z]{4,8}$/.test(String(e.part))) add('part-invalid', `${etag} part 格式可疑：${e.part}`);
      if (e.orientation !== undefined && !['horizontal', 'vertical'].includes(e.orientation)) {
        add('orientation-invalid', `${etag} orientation 只能是 horizontal|vertical`);
      }
      if (e.orientation !== undefined && !e.orientConfidence) {
        add('orient-confidence-missing', `${etag} 声明了 orientation 就必须给 orientConfidence(high=硬校验)`);
      }
      if (e.placements !== undefined) {
        if (!Array.isArray(e.placements)) {
          add('placements-invalid', `${etag} placements 必须是数组`);
        } else {
          fixtureHasPlacements = true;
          if (Number.isInteger(e.count) && e.placements.length !== e.count) {
            add('placements-count-mismatch', `${etag} placements 长度 ${e.placements.length} ≠ count ${e.count}（严格守恒）`);
          }
          e.placements.forEach((pl, k) => {
            const ptag = `${etag} placements[${k}]`;
            if (!pl || typeof pl !== 'object' || Array.isArray(pl)
              || !Array.isArray(pl.at) || pl.at.length !== 3 || !pl.at.every(Number.isFinite)) {
              add('placements-invalid', `${ptag} at 必须是 [x,y,z] 数值（x,z 格，y 片）`);
            }
            if (pl && pl.rot !== undefined && ![0, 90, 180, 270].includes(pl.rot)) {
              add('placements-invalid', `${ptag} rot 只能是 0|90|180|270，实际 ${JSON.stringify(pl.rot)}`);
            }
          });
          // 坐标基准：expect 级 placementBasis 或夹具级 evidence.placementBasis 至少其一
          if (typeof e.placementBasis !== 'string' || !e.placementBasis.trim()) {
            expectsNeedingBasis.push(e.ref);
          }
        }
      }
    }
  }
  // 证据范围与 steps 一致性
  // placements 坐标基准：任一 expect 带 placements 时，expect 级或夹具级至少声明其一
  if (fixtureHasPlacements) {
    const hasFixtureBasis = typeof (fixture.evidence && fixture.evidence.placementBasis) === 'string'
      && !!fixture.evidence.placementBasis.trim();
    if (!hasFixtureBasis && expectsNeedingBasis.length) {
      add('placement-basis-missing', `以下期望带 placements 但未声明坐标基准（expect.placementBasis 或 evidence.placementBasis）：${expectsNeedingBasis.join(',')}`);
    }
  }
  const declaredSteps = [...(ev.steps || [])].sort((a, b) => a - b);
  const actualSteps = stepList.map((s) => s.step).sort((a, b) => a - b);
  if (declaredSteps.length && JSON.stringify(declaredSteps) !== JSON.stringify(actualSteps)) {
    const msg = `evidence.steps=${JSON.stringify(declaredSteps)} 与 steps=${JSON.stringify(actualSteps)} 不一致`;
    if (ev.scope === 'full-model') add('declared-coverage-mismatch', `scope=full-model 声明覆盖与实际错位：${msg}（不得虚报整机结论）`);
    else warnings.push({ code: 'evidence-steps-mismatch', msg });
  }
  if (ev.scope === 'full-model' && actualSteps.length) {
    // 全模型口径必须无漏步、无重复、逐步 calloutComplete：否则不能支撑整机统计
    const dup = actualSteps.filter((s, i) => actualSteps.indexOf(s) !== i);
    if (dup.length) add('full-model-duplicate-step', `scope=full-model 步骤重复：${[...new Set(dup)].join(',')}`);
    else if (actualSteps[0] !== 1 || actualSteps.some((s, i) => i > 0 && s !== actualSteps[i - 1] + 1)) {
      add('full-model-gap', `scope=full-model 步骤必须从 1 连续无漏：实际 ${JSON.stringify(actualSteps)}`);
    }
    if (stepList.some((st) => st.calloutComplete === false)) {
      add('full-model-callout-incomplete', 'scope=full-model 不允许 calloutComplete=false 的步骤（证据不全不能支撑整机统计）');
    }
  } else if (ev.scope === 'full-model' && declaredSteps.length && declaredSteps[0] !== 1) {
    warnings.push({ code: 'full-model-should-start-at-1', msg: 'scope=full-model 的真值应从第 1 步开始覆盖到最后一歩' });
  }
  return { ok: errors.length === 0, errors, warnings };
}

/* ------------------------------------------------------------ 步骤匹配 */
/**
 * 颜色证据分级：只认夹具里**已写明的颜色依据**，绝不据颜色值本身或颜色名猜「原色」。
 * 返回：
 *   'exact'       —— 落位色就是已记录的官方色（夹具显式标 colorMatch=exact，或有官方数字映射依据
 *                    （LEGO Colour ID + LDraw 色名）且落位色与之相符）；
 *   'proxy'       —— 建模代色：夹具记录了官方色号，但落位色与之不同（colorMatch=proxy 或 officialColor.ldrawCode≠color）；
 *   'unconfirmed' —— 有颜色值但**没有可引用的官方依据**（含第三方交叉认定 colorMatch=third-party-cross）——不得算原色；
 *   'no-colour'   —— 该期望本就没有颜色断言。
 * 不硬编码任何型号/套装：分级只看期望自身携带的颜色依据字段。
 */
export function classifyColourEvidence(e) {
  if (!e || e.color === undefined || e.color === null) return 'no-colour';
  const official = (e.officialColor && typeof e.officialColor === 'object') ? e.officialColor : null;
  const officialCode = official && official.ldrawCode !== undefined
    ? official.ldrawCode
    : (e.legoColorId !== undefined && e.ldrawColorName !== undefined ? e.color : undefined);
  if (e.colorMatch === 'proxy') return 'proxy';
  if (officialCode !== undefined && officialCode !== e.color) return 'proxy';
  if (e.colorMatch === 'exact') return 'exact';
  if (e.colorMatch === 'third-party-cross') return 'unconfirmed';
  if (officialCode !== undefined) return 'exact';
  return 'unconfirmed';
}

/** 单条期望上「已存在的颜色依据字段」——只透出夹具里真有的，不编造。 */
function colourEvidenceFields(e) {
  const out = {};
  for (const k of ['colorMatch', 'legoColorId', 'legoColorName', 'ldrawColorName', 'officialColor', 'colorBasis']) {
    if (e && e[k] !== undefined) out[k] = e[k];
  }
  return out;
}

const fmtExpect = (e) => ({
  ref: e.ref, count: e.count,
  color: e.color ?? null,
  ...colourEvidenceFields(e),
  footprint: e.footprint ?? null,
  heightPlates: e.heightPlates ?? null,
  part: e.part ?? (e.partAlternatives ? { anyOf: e.partAlternatives } : null),
  orientation: e.orientation ?? null,
  // 零件号确定性标记：LEGO 步骤页不印件号，一切 part 断言都是按目录外形的推断；
  // 'shape-match' = 外形唯一吻合，'assumed' = 近似/别名假设。不确定必须有标记。
  partCertainty: e.partCertainty ?? (e.part || e.partAlternatives ? 'shape-match' : null),
  verifiedFields: verifiedFieldsOf(e),
  placements: Array.isArray(e.placements) ? e.placements : null,
});

/**
 * 核对一个步骤：expects（图纸真值）vs modelParts（模型该步新增件）。
 * 返回 { verdict, hits, misses, conflicts, unexpected, extrasNotEvaluated, advisories, stats }。
 *
 * 匹配语义（确定性最大一对一）：
 *   第一阶段把每条 expect 按 count 展开成槽位，与模型本步零件做「全字段精确匹配」
 *   的二分图最大一对一匹配（Kuhn 增广路，固定遍历序 ⇒ 结果确定）。精确匹配最大化后，
 *   剩余件才进入第二阶段按序归因颜色/零件号冲突——避免「红在前把蓝件抢作颜色冲突，
 *   蓝反而 miss」的贪心错位。同基数平局按 fixture 顺序归属。
 */
export function matchStep(stepExpect, modelParts, catalog) {
  const hits = [];
  const misses = [];
  const conflicts = [];
  const advisories = [];
  const unused = modelParts.map((p) => ({ part: p, used: false }));

  const partOk = (e, m) => {
    if (e.part) return m.part.part === e.part;
    if (e.partAlternatives) return e.partAlternatives.includes(m.part.part);
    return true;
  };
  const colorOk = (e, m) => e.color === undefined || m.part.color === e.color;
  const fpOk = (e, m) => {
    if (e.footprint === undefined) return true;
    const fps = Array.isArray(e.footprint) && Array.isArray(e.footprint[0]) ? e.footprint : [e.footprint];
    const mf = effectiveFootprint(m.part, catalog);
    if (!mf) return false;
    return fps.some((f) => [...f].sort((a, b) => a - b).every((v, i) => v === mf[i]));
  };
  const hOk = (e, m) => {
    if (e.heightPlates === undefined) return true;
    const hs = Array.isArray(e.heightPlates) ? e.heightPlates : [e.heightPlates];
    const mh = heightOf(m.part, catalog);
    return mh != null && hs.includes(mh);
  };
  // 方向只有 high 置信才入硬过滤；中/低置信命中后只记 advisory，不影响 pass/fail
  const orientOk = (e, m) => !(e.orientation && e.orientConfidence === 'high') || orientationClass(m.part) === e.orientation;
  // 「精确匹配」谓词：含件号/候选别名、颜色、脚印、厚度与高置信朝向
  const exactOk = (e, m) => partOk(e, m) && colorOk(e, m) && fpOk(e, m) && hOk(e, m) && orientOk(e, m);

  const describe = (m) => ({
    id: m.part.id, part: m.part.part, color: m.part.color,
    footprint: effectiveFootprint(m.part, catalog), heightPlates: heightOf(m.part, catalog),
    orientation: orientationClass(m.part),
    at: Array.isArray(m.part.at) ? m.part.at.slice() : null,
    rot: ((Number(m.part.rot) || 0) % 360 + 360) % 360,
  });

  /* 槽位位置条件：expect.placements[idx]（长度严格=count，槽 idx 与之对齐）。
   * at 为世界坐标 [x,z 格；y 片]，rot 为 0|90|180|270；全部精确相等（浮点容差 1e-6）。 */
  const normRot = (v) => ((Number(v) || 0) % 360 + 360) % 360;
  const placementOk = (e, m, idx) => {
    const pls = e.placements;
    if (!Array.isArray(pls)) return true;
    const pl = pls[idx];
    if (!pl) return true;
    const at = Array.isArray(m.part.at) ? m.part.at : null;
    if (!at || at.length < 3) return false;
    for (let i = 0; i < 3; i++) {
      if (Math.abs(Number(at[i]) - Number(pl.at[i])) > 1e-6) return false;
    }
    if (pl.rot !== undefined && normRot(m.part.rot) !== pl.rot) return false;
    return true;
  };

  /* 第一阶段（全局、先于一切归因）：确定性最大一对一精确匹配。
   * 槽位 = expect×count 展开（fixture 顺序，idx 记录槽内序号以对齐 placements）；
   * Kuhn 增广路固定序遍历 ⇒ 结果确定。带 placements 的槽位附加 at/rot 条件。
   * 同基数平局按 fixture 顺序归属。精确匹配最大化后，剩余件才进入逐 expect 的
   * 冲突归因——避免「红在前把蓝件抢作颜色冲突、蓝反而 miss」的贪心错位。 */
  const slots = [];
  stepExpect.expects.forEach((ex) => { for (let k = 0; k < ex.count; k++) slots.push({ ex, idx: k }); });
  const slotPart = new Array(slots.length).fill(-1);
  const partSlot = new Array(unused.length).fill(-1);
  const slotOk = (slot, m) => exactOk(slot.ex, m) && placementOk(slot.ex, m, slot.idx);
  const augment = (si, visited) => {
    for (let pi = 0; pi < unused.length; pi++) {
      if (visited[pi] || !slotOk(slots[si], unused[pi])) continue;
      visited[pi] = true;
      if (partSlot[pi] === -1 || augment(partSlot[pi], visited)) {
        slotPart[si] = pi;
        partSlot[pi] = si;
        return true;
      }
    }
    return false;
  };
  // 增广顺序：按「候选件号广度」升序（part=1、partAlternatives=n，再按当前可行件数、槽位序）
  // ——确定性最大一对一之下的平局规则：优先满足受约束的需求，避免宽断言抢占唯一天件。
  const breadth = (ex) => (ex.part ? 1 : ex.partAlternatives ? ex.partAlternatives.length : Number.MAX_SAFE_INTEGER);
  const feasibleCount = slots.map((slot) => unused.reduce((a, m) => a + (slotOk(slot, m) ? 1 : 0), 0));
  const slotOrder = slots.map((_, i) => i).sort((a, b) =>
    breadth(slots[a].ex) - breadth(slots[b].ex) || feasibleCount[a] - feasibleCount[b] || a - b);
  for (const si of slotOrder) augment(si, new Array(unused.length).fill(false));
  const exactByExpect = new Map(); // expect 对象 -> [{pi, idx}]（一对一，件不重复占用）
  for (let si = 0; si < slots.length; si++) {
    const pi = slotPart[si];
    if (pi < 0) continue;
    unused[pi].used = true;
    const key = slots[si].ex;
    if (!exactByExpect.has(key)) exactByExpect.set(key, []);
    exactByExpect.get(key).push({ pi, idx: slots[si].idx });
  }

  for (const e of stepExpect.expects) {
    /* 第二阶段：剩余件按序归因冲突（一对一，绝不占用已精确匹配的件）。
     * 带 placements 的期望：未获精确匹配的槽位逐槽归因 placement-mismatch
     * （基础字段全符但 at/rot 不符的件）——位置错误不得被颜色错误掩盖；
     * 之后剩余 deficit 仍走颜色/件号冲突回退：完全同位同号的纯错色/纯错件仍正确归因；
     * 基础字段也不符且无回退候选的槽位才计入 deficit。无 placements 的期望走原路径。 */
    const hasPlacements = Array.isArray(e.placements);
    const picked = [];
    const exactEntries = (exactByExpect.get(e) || []).slice().sort((a, b) => a.idx - b.idx);
    for (const { pi, idx } of exactEntries) picked.push({ m: unused[pi], via: 'match', idx });
    if (picked.length < e.count && hasPlacements) {
      for (let si = 0; si < slots.length; si++) {
        if (slots[si].ex !== e || slotPart[si] >= 0) continue;
        const idx = slots[si].idx;
        const pl = e.placements[idx];
        const cand = unused.find((m) => !m.used && exactOk(e, m)); // 基础字段全符（不含位置）
        if (!cand) continue; // 基础字段也不符 → 留给 miss
        cand.used = true;
        conflicts.push({
          ref: e.ref, code: 'placement-mismatch', desc: e.desc || '', slotIndex: idx,
          expected: { at: pl.at.slice(), rot: pl.rot ?? null },
          model: describe(cand),
        });
        picked.push({ m: cand, via: 'placement-conflict', idx });
      }
    }
    if (picked.length < e.count && e.color !== undefined) {
      for (const m of unused) {
        if (m.used || !partOk(e, m) || !fpOk(e, m) || !hOk(e, m) || !orientOk(e, m)) continue;
        m.used = true;
        conflicts.push({
          ref: e.ref, code: 'color-mismatch', desc: e.desc || '',
          expected: { color: e.color, part: e.part || (e.partAlternatives ? { anyOf: e.partAlternatives } : null) },
          model: describe(m),
        });
        picked.push({ m, via: 'color-conflict' });
        if (picked.length >= e.count) break;
      }
    }
    if (picked.length < e.count && (e.part || e.partAlternatives)) {
      for (const m of unused) {
        if (m.used || !colorOk(e, m) || !fpOk(e, m) || !hOk(e, m) || !orientOk(e, m)) continue;
        m.used = true;
        conflicts.push({
          ref: e.ref, code: 'part-mismatch', desc: e.desc || '',
          expected: { part: e.part || { anyOf: e.partAlternatives }, color: e.color ?? null },
          model: describe(m),
        });
        picked.push({ m, via: 'part-conflict' });
        if (picked.length >= e.count) break;
      }
    }
    // 方向断言只有 high 置信才入硬过滤（上方 orientOk）；中/低置信命中后补记差异为 advisory
    if (e.orientation && e.orientConfidence !== 'high') {
      for (const p of picked) {
        if (orientationClass(p.m.part) !== e.orientation) {
          advisories.push({ ref: e.ref, code: 'orientation-advisory', expected: e.orientation, model: describe(p.m).orientation });
        }
      }
    }
    const matched = picked.length;
    const cleanPicks = picked.filter((p) => p.via === 'match');
    if (cleanPicks.length > 0) {
      hits.push({
        ref: e.ref, desc: e.desc || '', expected: fmtExpect(e),
        modelIds: cleanPicks.map((p) => p.m.part.id),
        matchedCount: cleanPicks.length,
        // 命中槽位序号（有 placements 时与 placements 下标对齐，便于逐槽审计）
        slotIndexes: cleanPicks.map((p) => p.idx).sort((a, b) => a - b),
      });
    }
    if (matched < e.count) {
      // 找最接近的未用件做可解释提示（颜色或外形其一相符）
      const nearest = unused.filter((m) => !m.used && (colorOk(e, m) || fpOk(e, m))).slice(0, 3).map(describe);
      misses.push({
        ref: e.ref, desc: e.desc || '', expected: fmtExpect(e),
        deficit: e.count - matched, nearestCandidates: nearest,
        note: modelParts.length === 0 ? '模型本步无新增件' : undefined,
      });
    }
  }
  // 多余件：仅当本步零件清单完整转录（calloutComplete）时才判 unexpected；
  // 否则归入 extrasNotEvaluated（证据不完整，不参与通过/失败判定）。
  const extras = unused.filter((m) => !m.used).map((m) => describe(m));
  const unexpected = stepExpect.calloutComplete === false ? [] : extras;
  const extrasNotEvaluated = stepExpect.calloutComplete === false ? extras : [];
  const fail = misses.length + conflicts.length + unexpected.length;
  // 每 ref 恰好一个结论（partial 的明细保留在 hits/misses/conflicts 里）：
  // hit=件数凑满且全部精确；conflict=件数凑满但含冲突归因；partial=有命中仍缺；miss=零命中
  // refs：每条期望一个结论；附带颜色证据分级（仅描述期望自身的颜色依据，不参与匹配判定）
  const refs = stepExpect.expects.map((e) => {
    const exactPieces = (exactByExpect.get(e) || []).length;
    const conflictPieces = conflicts.filter((c) => c.ref === e.ref).length;
    const deficit = e.count - exactPieces - conflictPieces;
    const verdict = exactPieces + conflictPieces === 0 ? 'miss'
      : deficit === 0 ? (conflictPieces > 0 ? 'conflict' : 'hit')
      : 'partial';
    return { ref: e.ref, verdict, count: e.count, exactPieces, conflictPieces, deficit, colourEvidence: classifyColourEvidence(e) };
  });
  // 颜色证据统计（**只统计已精确匹配的件**：缺失/冲突一律不计匹配，也不计入任何颜色桶）
  const colourEvidence = { exact: 0, proxy: 0, unconfirmed: 0, 'no-colour': 0, matchedPieces: 0 };
  for (const e of stepExpect.expects) {
    const exactPieces = (exactByExpect.get(e) || []).length;
    if (!exactPieces) continue;
    colourEvidence[classifyColourEvidence(e)] += exactPieces;
    colourEvidence.matchedPieces += exactPieces;
  }
  return { verdict: fail === 0 ? 'pass' : 'fail', hits, misses, conflicts, unexpected, extrasNotEvaluated, advisories, refs, colourEvidence };
}

/* ------------------------------------------------------------- PDF 核验 */
/** 用 pdfjs-dist 读取 PDF：页数 + 每页文本 + 文件摘要。失败抛错（调用方转 fatal）。 */
export async function inspectPdf(pdfFile) {
  const { pathToFileURL } = await import('node:url');
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const pdfjs = await import(pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);
  const data = new Uint8Array(fs.readFileSync(pdfFile));
  const doc = await pdfjs.getDocument({ data, useSystemFonts: true }).promise;
  const pageTexts = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const tc = await (await doc.getPage(p)).getTextContent();
    pageTexts.push(tc.items.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim());
  }
  return { sha256: sha256File(pdfFile), pageCount: doc.numPages, pageTexts, coverText: pageTexts[0] || '' };
}

/** fixture.source 声明 vs 实测 PDF 的交叉核验清单。 */
export function sourceChecks(fixture, pdfInfo) {
  const checks = [];
  const setNo = String(fixture.set.number);
  const digestOk = pdfInfo.sha256 === fixture.source.sha256;
  checks.push({ code: 'digest', severity: 'fatal', ok: digestOk, detail: digestOk ? 'sha256 与 fixture 一致' : `实测 ${pdfInfo.sha256} ≠ fixture ${fixture.source.sha256}` });
  const pageCountOk = pdfInfo.pageCount >= Math.max(...fixture.steps.map((s) => s.page));
  checks.push({ code: 'page-coverage', severity: 'fatal', ok: pageCountOk, detail: `实测 ${pdfInfo.pageCount} 页，真值最大引用第 ${Math.max(...fixture.steps.map((s) => s.page))} 页` });
  const declaredOk = pdfInfo.pageCount === fixture.source.pageCount;
  checks.push({ code: 'page-count', severity: 'fatal', ok: declaredOk, detail: `实测 ${pdfInfo.pageCount} 页 vs fixture 声明 ${fixture.source.pageCount} 页` });
  const setOk = pdfInfo.coverText.includes(setNo);
  checks.push({ code: 'set-on-cover', severity: 'fatal', ok: setOk, detail: setOk ? `封面含套装号 ${setNo}` : `封面文字未检出套装号 ${setNo}` });
  if (fixture.set.docNumber) {
    const docOk = pdfInfo.pageTexts.some((t) => t.includes(String(fixture.set.docNumber)));
    checks.push({ code: 'doc-number', severity: 'warning', ok: docOk, detail: docOk ? `文号 ${fixture.set.docNumber} 在页文本中出现` : `未检出文号 ${fixture.set.docNumber}（文本层缺失可容忍）` });
  }
  for (const st of fixture.steps) {
    const txt = pdfInfo.pageTexts[st.page - 1] || '';
    const tokens = txt.split(' ');
    const stepOk = tokens.includes(String(st.step));
    checks.push({ code: `step-number-p${st.page}`, severity: 'warning', ok: stepOk, detail: `第 ${st.page} 页文本层${stepOk ? '' : '未'}检出步骤号 ${st.step}` });
  }
  return checks;
}

/**
 * 变体标识对照：同套装不同拼法（如 31099 带桨主模型 vs 无桨替代飞机）不得互为还原质量得分。
 * fixture 侧由 set.variant 声明；模型侧由 meta.instructionsVariant 或 CLI --variant 提供。
 * comparable：true=同变体可评分；false=跨变体不可比（overall 强制 null、非成功退出）；
 * null=无法判定（任一侧未声明）——全模型口径下同样拒绝给 overall。
 * 对照纯字符串等值，不解析标题、不硬编码套装号。
 */
export function resolveVariant(fixture, modelVariant) {
  const fixtureVariant = (fixture.set && fixture.set.variant) || null;
  const model = modelVariant || null;
  if (!fixtureVariant) {
    return { fixture: null, model, comparable: null, crossVariant: false,
      reason: '真值未声明 set.variant：无变体标识可对照，按旧口径处理（建议补齐）' };
  }
  if (!model) {
    return { fixture: fixtureVariant, model: null, comparable: null, crossVariant: false,
      reason: '未提供模型变体（模型 meta.instructionsVariant 或 CLI --variant）：无法确认与真值同拼法，全模型口径拒绝给 overall' };
  }
  if (model === fixtureVariant) {
    return { fixture: fixtureVariant, model, comparable: true, crossVariant: false,
      reason: '模型变体与真值一致：可按本口径评分' };
  }
  return { fixture: fixtureVariant, model, comparable: false, crossVariant: true,
    reason: `跨造型对照不可比：真值变体「${fixtureVariant}」≠ 模型变体「${model}」，同套装不同拼法不得互为还原质量得分；诊断明细保留，overall 强制 null，退出码非成功` };
}

/* ------------------------------------------------------- 跨步缺件诊断 */
/**
 * 跨步缺件诊断：局部图纸真值 × 整个模型，按「件号（或候选别名）+ 颜色」做
 * 确定性最大一对一匹配（Kuhn，固定序）。仅为诊断：不参与、不改变逐步 verdict；
 * 不输出整机还原率；本诊断内部件不重复占用（可与逐步命中同一物理件——
 * 其意义正是找回被放错步骤的件）。脚印/厚度/朝向/连接不参与，只比件号+颜色。
 */
export function diagnoseCrossSteps(fixture, model) {
  const partInfo = (model.parts || []).map((p) => ({ part: p, used: false }));
  const demands = [];
  const unevaluatedRefs = []; // 无件号断言的需求（part=null 且无候选）：跨步只比件号+颜色，无件号不可跨步匹配
  for (const st of fixture.steps) {
    for (const e of st.expects) {
      if (!e.part && !e.partAlternatives) {
        if (!unevaluatedRefs.some((r) => r.ref === e.ref)) {
          unevaluatedRefs.push({ ref: e.ref, sourceStep: st.step, reason: 'expect 未断言件号/候选（part=null），跨步诊断只比件号+颜色，无法参与' });
        }
        continue;
      }
      for (let k = 0; k < e.count; k++) demands.push({ step: st.step, page: st.page, e });
    }
  }
  const ok = (e, m) =>
    (e.part ? m.part.part === e.part : e.partAlternatives.includes(m.part.part)) &&
    (e.color === undefined || m.part.color === e.color);
  const demPart = new Array(demands.length).fill(-1);
  const partDem = new Array(partInfo.length).fill(-1);
  const augment = (di, visited) => {
    for (let pi = 0; pi < partInfo.length; pi++) {
      if (visited[pi] || !ok(demands[di].e, partInfo[pi])) continue;
      visited[pi] = true;
      if (partDem[pi] === -1 || augment(partDem[pi], visited)) {
        demPart[di] = pi;
        partDem[pi] = di;
        return true;
      }
    }
    return false;
  };
  for (let di = 0; di < demands.length; di++) augment(di, new Array(partInfo.length).fill(false));

  const byRef = new Map();
  demands.forEach((d, di) => {
    if (!byRef.has(d.e.ref)) {
      byRef.set(d.e.ref, {
        ref: d.e.ref,
        sourceStep: d.step,
        page: d.page,
        count: d.e.count,
        demand: {
          part: d.e.part || (d.e.partAlternatives ? { anyOf: d.e.partAlternatives } : null),
          color: d.e.color ?? null,
          partCertainty: d.e.partCertainty ?? (d.e.part || d.e.partAlternatives ? 'shape-match' : null),
        },
        matchedPieces: [],
        deficit: 0,
        found: 'unfound',
      });
    }
    const pi = demPart[di];
    if (pi >= 0) {
      const mp = partInfo[pi].part;
      byRef.get(d.e.ref).matchedPieces.push({ modelId: mp.id, part: mp.part, color: mp.color, modelStep: Number.isInteger(mp.step) ? mp.step : null });
    }
  });
  const refs = [...byRef.values()];
  for (const r of refs) {
    r.deficit = r.count - r.matchedPieces.length;
    r.found = r.deficit === 0 ? 'full' : r.matchedPieces.length > 0 ? 'partial' : 'unfound';
  }
  const expectedPieces = refs.reduce((a, r) => a + r.count, 0);
  const matchedPieces = refs.reduce((a, r) => a + r.matchedPieces.length, 0);
  return {
    purpose: 'diagnostic-only',
    note: '跨步缺件诊断：局部图纸需求×整个模型按件号/候选+颜色做确定性最大一对一匹配；与逐步核验独立，不影响任何逐步 verdict，不输出整机还原率。未断言件号的需求与脚印/厚度/朝向/连接均不参与。',
    verifiedFields: ['part', 'color'],
    unevaluatedRefs,
    refs,
    totals: {
      expectedPieces,
      matchedPieces,
      unfoundPieces: expectedPieces - matchedPieces,
      refsFull: refs.filter((r) => r.found === 'full').length,
      refsPartial: refs.filter((r) => r.found === 'partial').length,
      refsUnfound: refs.filter((r) => r.found === 'unfound').length,
    },
  };
}

/* ------------------------------------------------------------- 主流程 */
/**
 * 核对入口（纯函数，便于测试注入）。
 * @returns {object} brickkit-instructions-bench/1 报告
 */
export function evaluateFixture({ fixture, model, catalog, pdfInfo = null, modelPath = '', fixturePath = '', modelVariant = null }) {
  const stepsOut = [];
  const variant = resolveVariant(fixture, modelVariant);
  const evidenceSteps = new Set(fixture.evidence.steps);
  const modelSteps = [...new Set((model.parts || []).map((p) => p.step).filter(Number.isInteger))].sort((a, b) => a - b);
  const outsideEvidence = modelSteps.filter((s) => !evidenceSteps.has(s));

  for (const st of fixture.steps) {
    const modelParts = (model.parts || []).filter((p) => p.step === st.step);
    const m = matchStep(st, modelParts, catalog);
    stepsOut.push({
      step: st.step,
      page: st.page,
      calloutComplete: st.calloutComplete !== false,
      status: m.verdict,
      expects: [
        ...m.hits.map((h) => ({ ...h, verdict: 'hit' })),
        ...m.misses.map((x) => ({ ...x, verdict: 'miss' })),
        ...m.conflicts.map((x) => ({ ...x, verdict: 'conflict' })),
      ],
      hits: m.hits,
      misses: m.misses,
      conflicts: m.conflicts,
      unexpected: m.unexpected,
      extrasNotEvaluated: m.extrasNotEvaluated,
      advisories: m.advisories,
      refs: m.refs,
      colourEvidence: m.colourEvidence,
      note: st.note || undefined,
    });
  }

  const evaluated = stepsOut; // fixture.steps 即证据范围内步骤；--steps 过滤在 CLI 层做
  // ref 级与件级两套计数，不得混用：expectedItems/hitItems/partialItems/conflictItems/missItems
  // 按「每条期望恰好一个结论」计；expectedPieces/matchedPieces/conflictPieces/unfoundPieces 按件计。
  const allRefs = stepsOut.flatMap((s) => s.refs);
  const totals = {
    stepsEvaluated: evaluated.length,
    stepsPass: evaluated.filter((s) => s.status === 'pass').length,
    stepsFail: evaluated.filter((s) => s.status === 'fail').length,
    expectedItems: allRefs.length,
    hitItems: allRefs.filter((r) => r.verdict === 'hit').length,
    partialItems: allRefs.filter((r) => r.verdict === 'partial').length,
    conflictItems: allRefs.filter((r) => r.verdict === 'conflict').length,
    missItems: allRefs.filter((r) => r.verdict === 'miss').length,
    unexpectedParts: 0,
    extrasNotEvaluatedParts: 0,
    advisoryItems: 0,
    expectedPieces: allRefs.reduce((a, r) => a + r.count, 0),
    matchedPieces: allRefs.reduce((a, r) => a + r.exactPieces, 0),
    conflictPieces: allRefs.reduce((a, r) => a + r.conflictPieces, 0),
    unfoundPieces: allRefs.reduce((a, r) => a + r.deficit, 0),
    modelStepsOutsideEvidence: outsideEvidence,
    unevaluatedModelSteps: outsideEvidence.length,
    unevaluatedModelParts: 0,
  };
  for (const s of evaluated) {
    totals.unexpectedParts += s.unexpected.length;
    totals.extrasNotEvaluatedParts += (s.extrasNotEvaluated || []).length;
    totals.advisoryItems += s.advisories.length;
  }
  // 颜色证据统计（独立于逐件匹配与 overall）：只统计**已精确匹配**的件；
  // 缺失/冲突件不计入匹配，也不计入任何颜色桶；无颜色依据的件一律不算「原色」。
  const colourEvidence = { exact: 0, proxy: 0, unconfirmed: 0, 'no-colour': 0, matchedPieces: 0 };
  for (const s of evaluated) {
    const ce = s.colourEvidence || {};
    for (const k of Object.keys(colourEvidence)) colourEvidence[k] += ce[k] || 0;
  }
  totals.colourEvidence = colourEvidence;
  // 非整数 step 或真值范围外 step 的模型件，在全模型口径下属于未评件，不得被无视
  const fixtureStepSet = new Set(fixture.steps.map((st) => st.step));
  totals.unevaluatedModelParts = (model.parts || []).filter((p) => !Number.isInteger(p.step) || !fixtureStepSet.has(p.step)).length;

  const isFull = fixture.evidence.scope === 'full-model';
  // 全模型口径防虚报：额外步/未评件，或真值已声明变体而模型侧未确认/不同时拒绝给 overall
  // （真值本身未声明 variant 时无从对照，保持旧口径并出 warning）
  const fullModelBlocked = isFull && (outsideEvidence.length > 0 || totals.unevaluatedModelParts > 0
    || (variant.fixture !== null && variant.comparable !== true));
  const overall = isFull && !fullModelBlocked && !variant.crossVariant
    ? +((totals.matchedPieces / Math.max(1, totals.expectedPieces + totals.unexpectedParts))).toFixed(4)
    : null;

  return {
    format: BENCH_FORMAT,
    generatedAt: new Date().toISOString(),
    model: { path: modelPath, name: model.meta && model.meta.name, partCount: (model.parts || []).length },
    fixture: {
      path: fixturePath,
      set: fixture.set,
      scope: fixture.evidence.scope,
      demotedByStepFilter: fixture.evidence.demotedByStepFilter === true,
      demotedFrom: fixture.evidence.demotedFrom ?? null,
      evidenceSteps: fixture.evidence.steps,
      evidencePages: fixture.evidence.pages,
      transcriber: fixture.evidence.transcriber || null,
      method: fixture.evidence.method || null,
    },
    source: pdfInfo
      ? { provided: true, sha256: pdfInfo.sha256, pageCount: pdfInfo.pageCount, checks: sourceChecks(fixture, pdfInfo) }
      : { provided: false, sha256: fixture.source.sha256, pageCount: null, checks: [{ code: 'pdf-not-provided', severity: 'info', ok: null, detail: '离线模式：仅按 fixture 声明核对，未实测 PDF' }] },
    scope: fixture.evidence.scope,
    overall,
    overallNote: variant.crossVariant
      ? `${variant.reason}（跨造型对照不可比：overall=null，不得作为同造型还原质量）`
      : !isFull
      ? '部分步骤真值：不提供整机准确率；totals 只覆盖转录范围内的步骤，模型其余步骤计入 unevaluated。'
      : fullModelBlocked
        ? `scope=full-model 但存在未评项（额外步骤 ${JSON.stringify(outsideEvidence)} / 未评件 ${totals.unevaluatedModelParts} / 变体未确认：${variant.reason}）：拒绝虚报整机还原率，overall=null。`
        : '全模型真值：overall = matchedPieces / (expectedPieces + unexpectedParts)（按件计）。',
    steps: stepsOut,
    crossStepDiagnosis: diagnoseCrossSteps(fixture, model),
    variant,
    fullModelBlocked,
    totals,
  };
}

/* ------------------------------------------------------------- CLI */
function parseArgs(argv) {
  const out = { model: null, fixture: null, pdf: null, steps: null, variant: null, out: null, pretty: false, quiet: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--fixture') out.fixture = argv[++i];
    else if (a === '--pdf') out.pdf = argv[++i];
    else if (a === '--steps') out.steps = argv[++i];
    else if (a === '--variant') out.variant = argv[++i];
    else if (a === '--out' || a === '-o') out.out = argv[++i];
    else if (a === '--pretty') out.pretty = true;
    else if (a === '--quiet' || a === '-q') out.quiet = true;
    else if (a === '-h' || a === '--help') out.help = true;
    else if (!a.startsWith('-') && !out.model) out.model = a;
    else throw new Error(`未知参数：${a}`);
  }
  return out;
}

function fatal(code, msg) {
  console.error(`[bench-instructions] ${code}: ${msg}`);
  return 2; // 主流程统一 return 退出码，避免 then 里被覆盖回 0
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help || !args.model || !args.fixture) {
    console.log('用法：node tools/bench-instructions.mjs <model.brick.json> --fixture <fixture.json> [--pdf <说明书.pdf>] [--steps 1-9] [--variant <模型变体id>] [--out report.json] [--pretty]');
    return args.help ? 0 : 2;
  }

  let fixture;
  try { fixture = readJson(args.fixture); } catch (e) { return fatal('fixture-read-failed', `${args.fixture}: ${e.message}`); }
  let model;
  try { model = readJson(args.model); } catch (e) { return fatal('model-read-failed', `${args.model}: ${e.message}`); }

  const colors = loadColors();
  const v = validateFixture(fixture, { colors });
  if (!v.ok) return fatal('fixture-invalid', JSON.stringify(v.errors, null, 1));
  if (!v.warnings.length && !args.quiet) { /* 无警告不打印 */ }
  for (const w of v.warnings) console.warn(`[warn] ${w.code}: ${w.msg}`);

  // --steps 过滤（只影响参评步骤，不改 fixture）
  let steps = fixture.steps;
  if (args.steps) {
    const wanted = new Set();
    for (const piece of String(args.steps).split(',')) {
      const m = piece.match(/^(\d+)-(\d+)$/);
      if (m) for (let s = +m[1]; s <= +m[2]; s++) wanted.add(s);
      else if (/^\d+$/.test(piece)) wanted.add(+piece);
      else return fatal('steps-invalid', `--steps 片段无法解析：${piece}`);
    }
    steps = fixture.steps.filter((s) => wanted.has(s.step));
    if (!steps.length) return fatal('steps-invalid', '--steps 过滤后没有可评步骤');
  }

  let pdfInfo = null;
  if (args.pdf) {
    try {
      pdfInfo = await inspectPdf(args.pdf);
    } catch (e) {
      return fatal('pdf-open-failed', `${args.pdf}: ${e.message}`);
    }
    for (const c of sourceChecks(fixture, pdfInfo)) {
      if (c.ok === false && c.severity === 'fatal') return fatal(`source-${c.code}`, c.detail);
      if (c.ok === false && !args.quiet) console.warn(`[source-warn] ${c.code}: ${c.detail}`);
    }
  }

  const catalog = loadCatalog();
  // --steps 过滤后证据范围收窄：任何图纸步骤被滤掉即降级 partial-steps、overall=null，
  // 页码与映射随子集收窄——与模型是否含范围外零件无关，防止全模型口径被子集冒名。
  let evalFixture = fixture;
  if (steps !== fixture.steps) {
    const keepSteps = new Set(steps.map((s) => s.step));
    evalFixture = {
      ...fixture,
      steps,
      evidence: {
        ...fixture.evidence,
        scope: 'partial-steps',
        demotedByStepFilter: true,
        demotedFrom: fixture.evidence.scope,
        steps: steps.map((s) => s.step),
        pages: [...new Set(steps.map((s) => s.page))].sort((a, b) => a - b),
        pageMap: Array.isArray(fixture.evidence.pageMap)
          ? fixture.evidence.pageMap.filter((pm) => keepSteps.has(pm.step))
          : undefined,
      },
    };
  }
  // 模型变体：显式 CLI --variant 优先，其次模型独立元数据 meta.instructionsVariant；
  // 不解析标题、不硬编码套装号，对照为纯字符串等值。
  const modelVariant = args.variant || (model.meta && model.meta.instructionsVariant) || null;
  const report = evaluateFixture({ fixture: evalFixture, model, catalog, pdfInfo, modelPath: args.model, fixturePath: args.fixture, modelVariant });

  const outPath = args.out || DEFAULT_OUT;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, args.pretty ? 2 : 1) + '\n');

  if (!args.quiet) {
    console.log(`  变体对照：${report.variant.comparable === true ? '一致' : report.variant.comparable === false ? '跨造型不可比' : '未确认'}（真值=${report.variant.fixture ?? '未声明'}，模型=${report.variant.model ?? '未提供'}）`);
    console.log(`[bench-instructions] ${fixture.set.number} 册${fixture.set.booklet ?? ''} · 证据范围=${report.scope}`);
    console.log(`  来源：${pdfInfo ? `已核验 sha256=${pdfInfo.sha256.slice(0, 12)}… 页数=${pdfInfo.pageCount}` : '离线（未提供 PDF）'}`);
    for (const s of report.steps) {
      const marks = [`hits=${s.hits.length}`, s.misses.length ? `miss=${s.misses.length}` : null, s.conflicts.length ? `conflict=${s.conflicts.length}` : null, s.unexpected.length ? `unexpected=${s.unexpected.length}` : null, s.advisories.length ? `advisory=${s.advisories.length}` : null].filter(Boolean).join(' ');
      console.log(`  step ${String(s.step).padStart(2)} (p${s.page}): ${s.status.toUpperCase().padEnd(4)} ${marks}`);
      for (const x of s.misses) console.log(`      miss ${x.ref} ×${x.deficit} 期望=${JSON.stringify(x.expected)}${x.nearestCandidates.length ? ` 最接近=${x.nearestCandidates.map((c) => c.part + '#' + c.id).join(',')}` : ''}`);
      for (const x of s.conflicts) console.log(`      conflict ${x.ref} ${x.code} 期望=${JSON.stringify(x.expected)} 模型=${JSON.stringify(x.model)}`);
      for (const u of s.unexpected) console.log(`      unexpected ${u.part}#${u.id} color=${u.color}`);
    }
    console.log(`  小计：pass=${report.totals.stepsPass}/${report.totals.stepsEvaluated} steps；ref级 需${report.totals.expectedItems} hit=${report.totals.hitItems} partial=${report.totals.partialItems} conflict=${report.totals.conflictItems} miss=${report.totals.missItems} unexpected=${report.totals.unexpectedParts}；件级 需${report.totals.expectedPieces} 精确中${report.totals.matchedPieces} 冲突中${report.totals.conflictPieces} 缺${report.totals.unfoundPieces}`);
    const cx = report.crossStepDiagnosis;
    console.log(`  跨步诊断(仅参考，不影响逐步 verdict)：需${cx.totals.expectedPieces} 件，全模型找回${cx.totals.matchedPieces} 件（同号同色一对一），未找到${cx.totals.unfoundPieces} 件`);
    for (const r of cx.refs.filter((x) => x.matchedPieces.length > 0)) {
      console.log(`      cross ${r.ref} ← ${r.matchedPieces.map((m) => `${m.part}#${m.modelId}@步${m.modelStep}`).join(', ')}${r.deficit ? `（仍缺 ${r.deficit}）` : ''}`);
    }
    console.log(`  overall=${report.overall === null ? 'null（部分步骤真值，不出整机准确率）' : report.overall}`);
    console.log(`  报告：${outPath}`);
  }
  if (report.variant.crossVariant && !args.quiet) {
    console.log(`  [跨造型不可比] ${report.variant.reason}`);
  }
  return report.totals.stepsFail > 0 || report.fullModelBlocked || report.variant.crossVariant ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().then((code) => { process.exitCode = code || 0; }).catch((e) => { console.error(`[bench-instructions] crash: ${e.stack || e}`); process.exitCode = 2; });
}
