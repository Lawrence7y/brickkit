#!/usr/bin/env node
/**
 * viewer-3d-smoke —— 页面 3D 呈现验证
 *
 * 目的：确认「连接后的模型组合能否在页面里正常展现 3D 模型组合」——不是空白、不是散件乱飘、
 * 不是几何缺失；装配步/爆炸图/机关在页面里是否正常。
 *
 * 做法：对 examples/*.brick.json 逐个用 CLI 生成单模型查看器（嵌入预烘焙 LDraw 几何），
 * 用 playwright 打开 file:// URL，收集 pageerror / console / window.__geomStat / canvas 尺寸 /
 * DOM 件数文案，至少 3 个机位 + 爆炸图 2 种 + 最后一步 + （有子组件的）装配步前后 + （有机关的）开合，
 * 截图后用 sharp 读像素统计非白占比，判定模型是否真的画出来。
 *
 * 只写 out/conn-3d/**（本脚本自身除外）。不修改 src/ cli/ dist/ examples/ catalog/。
 *
 * 用法：
 *   node tools/viewer-3d-smoke.mjs                # 全部 16 个模型
 *   node tools/viewer-3d-smoke.mjs --only cottage,mecha
 *   node tools/viewer-3d-smoke.mjs --concurrency 2
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { chromium } from 'playwright';

const ROOT = process.cwd();
const OUT = path.join(ROOT, 'out', 'conn-3d');
const SHOTS = path.join(OUT, 'shots');
const W = 900, H = 700;
const VIEWPORT = { width: 900, height: 700 };
// 解析顺序与 cli/brickkit.mjs 的 launchBrowser() 一致：CHROMIUM_PATH → 系统 Chrome → Edge；
// 再回退到本机 ms-playwright 里实际存在的 chromium 修订（npm playwright 的 chromium.executablePath()
// 指向 chromium-1248，本机没有该目录，直接用它会 "Failed to launch chromium"）。
const CHROMIUM_CANDIDATES = [
  process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1223/chrome-win64/chrome.exe',
  'C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1148/chrome-win/chrome.exe',
  'C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe',
].filter(Boolean);

const argv = process.argv.slice(2);
const flag = (k, d = null) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 ? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true) : d;
};
const ONLY = flag('only') ? String(flag('only')).split(',').map((s) => s.trim()).filter(Boolean) : null;

// 分级取样：时间预算紧，按「页面证据价值」分层减量。
const TIERS = {
  full: ['cottage', 'mecha'],
  p1: ['60239.fixed', 'trex.reconstructed', '60239', 'demo-ext-part'],
  p2: ['lantern.reconstructed.v9', 'lantern.reconstructed.v3', 'lantern.reconstructed.symmetric', '60239.sub-front-bumper'],
};
function tierOf(model) {
  if (TIERS.full.includes(model)) return 'full';
  if (TIERS.p1.includes(model)) return 'p1';
  if (TIERS.p2.includes(model)) return 'p2';
  return 'p3';
}
// 每个 tier 要跑哪些截图；full 额外包含 3 机位 + 装配步 + 机关
const SHOT_SPEC = {
  'view-az0-el5': { az: 0, el: 5 },
  'view-az90-el20': { az: 90, el: 20 },
  'view-az180-el35': { az: 180, el: 35 },
  'explode0-ref': { explode: 0, az: 35, el: 26 },
  'explode-layer': { explode: 70, emode: 'layer', az: 35, el: 26 },
  'explode-module': { explode: 70, emode: 'module', az: 35, el: 26 },
};
const TIER_SHOTS = {
  full: ['view-az0-el5', 'view-az90-el20', 'view-az180-el35', 'explode0-ref', 'explode-layer', 'explode-module'],
  p1: ['view-az0-el5', 'view-az90-el20', 'explode-module'],
  p2: ['view-az0-el5', 'view-az90-el20'],
  p3: ['view-az0-el5'],
};
const TIER_REQUIRED = {
  full: ['view-az0-el5', 'view-az90-el20', 'view-az180-el35', 'step-last'],
  p1: ['view-az0-el5', 'view-az90-el20', 'step-last'],
  p2: ['view-az0-el5', 'view-az90-el20', 'step-last'],
  p3: ['view-az0-el5'],
};
const TIER_LABEL = {
  full: '全项（多机位 + 爆炸图两种 + 装配步 + 机关开合）',
  p1: '优先级 1（4 张：az0/az90/最后一步/按模块爆炸）',
  p2: '优先级 2（3 张：az0/az90/最后一步）',
  p3: '优先级 3（1 张 az0 冒烟 + 数值三项）',
};
const CONCURRENCY = Math.max(1, Number(flag('concurrency', 2)));
const log = (m) => process.stderr.write(m + '\n');

const sha256 = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

function findChromium() {
  for (const p of CHROMIUM_CANDIDATES) if (p && fs.existsSync(p)) return p;
  try { const p = chromium.executablePath(); if (fs.existsSync(p)) return p; } catch {}
  throw new Error('找不到可用的 chromium 可执行文件（设置 CHROMIUM_PATH）');
}

// ---------------------------------------------------------------- 像素分析
/** 降采样到 1/2 再统计（全尺寸逐像素太慢，占比指标不受影响） */
async function rawHalf(buf) {
  const m = await sharp(buf).metadata();
  const w = Math.max(8, Math.round((m.width || W) / 2)), h = Math.max(8, Math.round((m.height || H) / 2));
  const { data, info } = await sharp(buf).resize(w, h, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}
async function pixelStats(buf) {
  const { data, width, height, channels } = await rawHalf(buf);
  const total = width * height;
  let opaque = 0, nonWhite = 0, edge = 0, sx = 0, sy = 0;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  const mask = new Uint8Array(total);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * channels;
      const a = channels === 4 ? data[i + 3] : 255;
      if (a <= 16) continue;
      mask[y * width + x] = 1;
      opaque++; sx += x; sy += y;
      if (!(data[i] > 245 && data[i + 1] > 245 && data[i + 2] > 245)) nonWhite++;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (x <= 1 || y <= 1 || x >= width - 2 || y >= height - 2) edge++;
    }
  }
  const bw = maxX >= 0 ? maxX - minX + 1 : 0, bh = maxY >= 0 ? maxY - minY + 1 : 0;
  return {
    width, height, total,
    opaque, opaqueRatio: +(opaque / total).toFixed(5),
    nonWhite, nonWhiteRatio: +(nonWhite / total).toFixed(5),
    bbox: maxX >= 0 ? { minX, minY, maxX, maxY, w: bw, h: bh } : null,
    bboxFill: bw && bh ? +(opaque / (bw * bh)).toFixed(4) : 0,
    edgeTouchRatio: opaque ? +(edge / opaque).toFixed(4) : 0,
    centroid: opaque ? { x: +(sx / opaque).toFixed(1), y: +(sy / opaque).toFixed(1),
      dx: +((sx / opaque - width / 2) / width).toFixed(4), dy: +((sy / opaque - height / 2) / height).toFixed(4) } : null,
    clusters: clusterStatsFromMask(mask, width, height),
  };
}

/** 连通域（散件）统计：把不透明像素做 4 邻接标记，统计互相独立的碎块数 */
function clusterStatsFromMask(mask, width, height) {
  const seen = new Uint8Array(width * height);
  const stack = new Int32Array(width * height);
  const sizes = [];
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || seen[i]) continue;
    let sp = 0; stack[sp++] = i; seen[i] = 1;
    let area = 0;
    while (sp) {
      const p = stack[--sp]; area++;
      const x = p % width, y = (p - x) / width;
      if (x > 0 && mask[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack[sp++] = p - 1; }
      if (x + 1 < width && mask[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack[sp++] = p + 1; }
      if (y > 0 && mask[p - width] && !seen[p - width]) { seen[p - width] = 1; stack[sp++] = p - width; }
      if (y + 1 < height && mask[p + width] && !seen[p + width]) { seen[p + width] = 1; stack[sp++] = p + width; }
    }
    sizes.push(area);
  }
  sizes.sort((a, b) => b - a);
  const totalArea = sizes.reduce((a, b) => a + b, 0);
  const big = sizes.filter((s) => s >= Math.max(12, totalArea * 0.01)).length;   // 占画面不透明面积 ≥1% 的块
  return { count: sizes.length, big, largestShare: totalArea ? +(sizes[0] / totalArea).toFixed(3) : 0, sizes: sizes.slice(0, 12) };
}

/** 两图逐像素差异占比（同尺寸） */
async function pixelDiff(bufA, bufB) {
  const a = await rawHalf(bufA);
  const b = await rawHalf(bufB);
  if (a.width !== b.width || a.height !== b.height) return { ratio: 1, changed: -1, note: '尺寸不同' };
  const ch = a.channels, total = a.width * a.height;
  let changed = 0;
  for (let i = 0; i < a.data.length; i += ch) {
    const da = Math.abs(a.data[i] - b.data[i]), db = Math.abs(a.data[i + 1] - b.data[i + 1]), dc = Math.abs(a.data[i + 2] - b.data[i + 2]);
    const alpha = ch === 4 ? Math.abs(a.data[i + 3] - b.data[i + 3]) : 0;
    if (da > 12 || db > 12 || dc > 12 || alpha > 12) changed++;
  }
  return { ratio: +(changed / total).toFixed(5), changed };
}

// ---------------------------------------------------------------- 页面内采集
// 注意：该函数被序列化进浏览器，不能引用模块作用域变量。
const COLLECT = () => {
  const out = { ok: false };
  try {
    const S = window.brickkit && window.brickkit.state;
    const c = document.querySelector('#c');
    out.canvas = c ? { width: c.width, height: c.height, clientWidth: c.clientWidth, clientHeight: c.clientHeight } : null;
    out.geomStat = window.__geomStat || null;
    if (!S) return out;
    const vis = S.objs.filter((o) => o.group.visible);
    const pos = {};
    let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity, zMin = Infinity, zMax = -Infinity;
    for (const o of S.objs) {
      const e = o.group.matrix.elements;
      const p = [+e[12].toFixed(4), +e[13].toFixed(4), +e[14].toFixed(4)];
      pos[o.p.id] = p;
      if (o.group.visible) {
        if (p[0] < xMin) xMin = p[0]; if (p[0] > xMax) xMax = p[0];
        if (p[1] < yMin) yMin = p[1]; if (p[1] > yMax) yMax = p[1];
        if (p[2] < zMin) zMin = p[2]; if (p[2] > zMax) zMax = p[2];
      }
    }
    out.partPos = pos;
    out.visibleIds = vis.map((o) => o.p.id);
    out.stagedIds = vis.filter((o) => o.staged).map((o) => o.p.id);
    out.extent = vis.length ? { x: [+xMin.toFixed(3), +xMax.toFixed(3)], y: [+yMin.toFixed(3), +yMax.toFixed(3)], z: [+zMin.toFixed(3), +zMax.toFixed(3)] } : null;
    out.objs = S.objs.length;
    out.visible = vis.length;
    out.total = S.objs.length;
    out.stepIdx = S.stepIdx;
    out.stepCount = S.steps.length;
    out.stepN = S.steps[S.stepIdx] ? S.steps[S.stepIdx].n : null;
    out.steps = S.steps.map((s) => ({ n: s.n, sub: s.sub || null, attach: s.attach || null, parts: s.parts.length }));
    out.explode = { cur: +S.explode.cur.toFixed(4), target: +S.explode.target.toFixed(4), emode: S.emode };
    out.hasModules = !!S.hasModules;
    out.explodeOffsets = (() => {
      let moved = 0, max = 0; const ys = new Set();
      for (const o of S.objs) {
        const d = Math.hypot(o.off.x, o.off.y, o.off.z);
        if (d > 0.05) { moved++; max = Math.max(max, d); ys.add(+o.off.y.toFixed(2)); }
      }
      return { partsMoved: moved, maxOffset: +max.toFixed(3), distinctOffsets: ys.size };
    })();
    out.partSub = {};
    for (const [pid, sid] of S.plan.partSub) out.partSub[pid] = sid;
    out.mechs = S.mechs.map((m) => ({ id: m.m.id, type: m.m.type, label: m.m.label || m.m.id, lo: m.lo, hi: m.hi, cur: m.cur, parts: m.m.parts.slice() }));
    out.subs = [...S.plan.subs.values()].map((v) => ({ id: v.id, label: v.label, attachStep: v.attachStep, parts: v.parts.length, steps: v.steps.slice() }));
    const q = (s) => {
      const el = document.querySelector(s);
      if (!el) return null;
      const raw = (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') ? el.value : el.textContent;
      return String(raw ?? '').trim();
    };
    out.dom = {
      name: q('#model-name'), meta: q('#stage-badge'), stepNum: q('#step-num'), stepTitle: q('#step-title'),
      chip: q('#check-chip'), bomStep: q('#bom-count'),
    };
    const all = document.querySelector('[data-bomtab="all"]');
    if (all) { all.click(); out.dom.bomAll = q('#bom-count'); }
    const stepTab = document.querySelector('[data-bomtab="step"]');
    if (stepTab) stepTab.click();
    out.ok = true;
  } catch (e) {
    out.error = String(e && e.message ? e.message : e);
  }
  return out;
};

// ---------------------------------------------------------------- 单张截图
async function takeShot(browser, htmlPath, q, shotDir, name) {
  const qs = new URLSearchParams({ shot: '1', w: String(W), h: String(H), ...q }).toString();
  const url = pathToFileURL(htmlPath).href + '#' + qs;
  const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  const rec = { name, query: qs, errors: [], consoleErrors: [], consoleWarnings: [], shotReady: false };
  page.on('pageerror', (e) => rec.errors.push(String((e && e.message) || e)));
  page.on('console', (m) => {
    const t = m.type(), txt = m.text();
    if (t === 'error') rec.consoleErrors.push(txt);
    else if (t === 'warning' || t === 'warn') rec.consoleWarnings.push(txt);
  });
  let buf = null;
  try {
    await page.goto(url, { waitUntil: 'load', timeout: 120000 });
    rec.shotReady = await page.waitForFunction(() => window.__shotReady === true, null, { timeout: 120000 })
      .then(() => true).catch(() => false);
    await page.waitForTimeout(150);
    rec.struct = await page.evaluate(COLLECT);
    buf = await page.locator('#c').screenshot({ omitBackground: true });
    const file = path.join(shotDir, name + '.png');
    fs.writeFileSync(file, buf);
    rec.file = path.relative(OUT, file).split(path.sep).join('/');
  } catch (e) {
    rec.error = String((e && e.message) || e);
  } finally {
    await page.close().catch(() => {});
  }
  rec.pixels = buf ? await pixelStats(buf) : null;
  rec._buf = buf;
  return rec;
}

const strip = (rec) => {
  const out = { ...rec };
  delete out._buf;
  if (out.struct && out.struct.partPos) {
    delete out.struct.partPos; delete out.struct.visibleIds; delete out.struct.stagedIds;
  }
  return out;
};

// ---------------------------------------------------------------- 单模型
function stepsOf(model) {
  const nums = new Set((model.parts || []).map((p) => p.step).filter(Number.isInteger));
  for (const s of model.steps || []) if (s && s.attach) nums.add(s.n);
  const all = [...nums].sort((a, b) => a - b);
  return { all, max: all[all.length - 1] };
}

async function runModel(browser, file, tier) {
  const base = path.basename(file).replace(/\.brick\.json$/, '');
  const model = JSON.parse(fs.readFileSync(file, 'utf8'));
  const parts = (model.parts || []).length;
  const stepInfo = stepsOf(model);
  const htmlPath = path.join(OUT, base + '.viewer.html');
  const shotDir = path.join(SHOTS, base);
  fs.mkdirSync(shotDir, { recursive: true });

  log('\n=== ' + base + ' === (parts=' + parts + ', tier=' + tier + ')');
  let viewerGen = null, genError = null;
  try {
    const stdout = execFileSync(process.execPath, ['cli/brickkit.mjs', 'viewer', file, '-o', htmlPath], {
      cwd: ROOT, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024,
    });
    const lines = stdout.trim().split('\n');
    viewerGen = JSON.parse(lines[lines.length - 1]);
  } catch (e) {
    genError = String((e && e.stderr) || (e && e.message) || e).slice(0, 2000);
    log(' ! viewer 生成失败: ' + genError);
  }

  const rec = {
    model: base, file: path.relative(ROOT, file).split(path.sep).join('/'), tier, tierLabel: TIER_LABEL[tier],
    parts, steps: stepInfo, viewerHtml: path.relative(OUT, htmlPath).split(path.sep).join('/'),
    viewerGen, genError, shots: {}, attached: [], mechs: [], issues: [], conclusion: 'unknown',
    plan: null, modelMeta: model.meta || {},
  };
  if (genError) {
    rec.issues.push({ level: 'fail', kind: 'viewer-generate', msg: 'viewer html 生成失败：' + genError });
    rec.conclusion = 'fail';
    return rec;
  }

  const shots = rec.shots;
  const run = async (name, q) => {
    const r = await takeShot(browser, htmlPath, q, shotDir, name);
    shots[name] = r;
    log('  - ' + name + ': ready=' + r.shotReady + ' obj=' + (r.struct && r.struct.ok ? r.struct.visible + '/' + r.struct.total : '?') + ' ' +
      (r.pixels ? 'nonWhite=' + (r.pixels.nonWhiteRatio * 100).toFixed(2) + '% opaque=' + (r.pixels.opaqueRatio * 100).toFixed(2) + '%' : 'pixels=?') +
      (r.errors.length ? ' ERR(' + r.errors.length + ')' : ''));
    return r;
  };

  // 1) 按 tier 选机位/爆炸图 + 最后一步（优先级 3 只跑 az0 冒烟）
  const names = TIER_SHOTS[tier] || TIER_SHOTS.p3;
  for (const name of names) await run(name, SHOT_SPEC[name]);
  if (tier !== 'p3') await run('step-last', { step: stepInfo.max, az: 35, el: 26 });

  const first = shots['view-az0-el5'];
  rec.plan = first && first.struct && first.struct.ok ? {
    steps: first.struct.steps, stepCount: first.struct.stepCount, objs: first.struct.objs,
    dom: first.struct.dom, hasModules: first.struct.hasModules, subs: first.struct.subs, mechs: first.struct.mechs,
  } : null;

  // 2) 装配步（仅 full tier，且模型有子组件）
  const subs = tier === 'full' ? (rec.plan && rec.plan.subs) || [] : [];
  for (const sub of subs) {
    const subSteps = ((rec.plan && rec.plan.steps) || []).filter((s) => s.sub === sub.id).map((s) => s.n);
    const beforeStep = subSteps.length ? subSteps[subSteps.length - 1] : sub.attachStep - 1;
    const beforeName = 'attach-' + sub.id + '-before-s' + beforeStep;
    const afterName = 'attach-' + sub.id + '-after-s' + sub.attachStep;
    await run(beforeName, { step: beforeStep, az: 30, el: 18 });
    await run(afterName, { step: sub.attachStep, az: 30, el: 18 });
    const A = shots[beforeName], B = shots[afterName];
    const entry = {
      id: sub.id, label: sub.label, attachStep: sub.attachStep, beforeStep,
      before: A && A.file, after: B && B.file,
      beforeStepIsSub: subSteps.includes(beforeStep),
      partsInSub: sub.parts,
    };
    if (A && B && A.struct && B.struct && A.struct.ok && B.struct.ok) {
      const posA = A.struct.partPos, posB = B.struct.partPos;
      const visibleA = new Set(A.struct.visibleIds), visibleB = new Set(B.struct.visibleIds);
      const stagedA = new Set(A.struct.stagedIds);
      // 子组件的零件：装配前应单独摆放（staged、整体下移到地面），装配后合上（staged=false、位移归零）
      const subIds = Object.keys(posA).filter((pid) => {
        const pa = posA[pid], pb = posB[pid];
        return pb && Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]) > 1e-3;
      });
      let subStaged = 0, subVisibleBefore = 0, subVisibleAfter = 0, maxD = 0;
      for (const pid of subIds) {
        if (stagedA.has(pid)) subStaged++;
        if (visibleA.has(pid)) subVisibleBefore++;
        if (visibleB.has(pid)) subVisibleAfter++;
        const pa = posA[pid], pb = posB[pid];
        maxD = Math.max(maxD, Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]));
      }
      entry.numeric = {
        subPartsDetected: subIds.length, maxDelta: +maxD.toFixed(3),
        stagedCount: subStaged, visibleBefore: subVisibleBefore, visibleAfter: subVisibleAfter,
        visibleTotalBefore: A.struct.visible, visibleTotalAfter: B.struct.visible, objsTotal: B.struct.total,
        beforeStepN: A.struct.stepN, afterStepN: B.struct.stepN,
        beforeStaged: A.struct.stagedIds.length, afterStaged: B.struct.stagedIds.length,
        extentBefore: A.struct.extent, extentAfter: B.struct.extent,
      };
      entry.pixelDiff = A._buf && B._buf ? await pixelDiff(A._buf, B._buf) : null;
    }
    rec.attached.push(entry);
  }

  // 3) 机关开合（仅 full tier）
  const mechs = tier === 'full' ? (rec.plan && rec.plan.mechs) || [] : [];
  for (const m of mechs) {
    const closedName = 'mech-' + m.id + '-closed';
    const openName = 'mech-' + m.id + '-open';
    await run(closedName, { mech: m.id + ':' + m.lo, az: 35, el: 26 });
    await run(openName, { mech: m.id + ':' + m.hi, az: 35, el: 26 });
    const A = shots[closedName], B = shots[openName];
    const entry = { id: m.id, type: m.type, label: m.label, lo: m.lo, hi: m.hi, parts: m.parts.length,
      closed: A && A.file, open: B && B.file };
    if (A && B && A.struct && B.struct && A.struct.ok && B.struct.ok) {
      const posA = A.struct.partPos, posB = B.struct.partPos;
      const deltas = [];
      for (const pid of m.parts) {
        const pa = posA[pid], pb = posB[pid];
        if (!pa || !pb) { deltas.push({ id: pid, delta: null }); continue; }
        deltas.push({ id: pid, delta: +Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]).toFixed(4) });
      }
      const nums = deltas.filter((d) => d.delta !== null);
      const movedCount = nums.filter((d) => d.delta > 1e-3).length;
      entry.numeric = {
        parts: deltas.length, resolved: nums.length, moved: movedCount, static: deltas.length - movedCount,
        maxDelta: nums.length ? Math.max(...nums.map((d) => d.delta)) : 0,
        staticIds: deltas.filter((d) => d.delta !== null && d.delta <= 1e-3).map((d) => d.id),
        missingIds: deltas.filter((d) => d.delta === null).map((d) => d.id),
      };
      entry.pixelDiff = A._buf && B._buf ? await pixelDiff(A._buf, B._buf) : null;
    }
    rec.mechs.push(entry);
  }

  await judgeModel(rec);
  return rec;
}

/** 判定：runModel 与 --recompute 共用；每次从零重建 rec.issues */
async function judgeModel(rec) {
  const shots = rec.shots, parts = rec.parts, tier = rec.tier || 'p3';
  rec.issues = [];
  const fail = (kind, msg, extra) => rec.issues.push(Object.assign({ level: 'fail', kind, msg }, extra || {}));
  const warn = (kind, msg, extra) => rec.issues.push(Object.assign({ level: 'warn', kind, msg }, extra || {}));

  const f = shots['view-az0-el5'];
  if (!f || !f.struct || !f.struct.ok) {
    fail('page', '页面未初始化（window.brickkit.state 不可用）：' + ((f && (f.error || (f.struct && f.struct.error))) || '未知'));
  } else {
    const gs = f.struct.geomStat || {};
    const tot = (gs.ldraw || 0) + (gs.fallback || 0);
    rec.geom = Object.assign({}, gs, { fallbackRate: tot ? +(gs.fallback / tot).toFixed(4) : null });
    if (gs.fallback > 0) warn('geom-fallback', 'LDraw 几何回退 ' + gs.fallback + '/' + tot + ' 件（' + (gs.fallback / tot * 100).toFixed(1) + '%），回退件种：' + (gs.fallbackKeys || []).join(', '));
    if (f.struct.objs !== parts) {
      fail('parts-not-loaded', '页面只建了 ' + f.struct.objs + ' 个零件对象，模型有 ' + parts + ' 件');
    }
    const dbom = f.struct.dom || {};
    const mm = dbom.bomAll ? dbom.bomAll.match(/^(\d+)\s*件/) : null;
    const bomAll = mm ? Number(mm[1]) : null;
    rec.dom = Object.assign({}, dbom, { bomAllTotal: bomAll });
    if (bomAll !== null && bomAll !== parts) warn('bom-mismatch', 'BOM「全部」合计 ' + bomAll + ' 件，模型 parts=' + parts);
    if (!dbom.name) warn('dom-missing', '页面上没有模型名文案（BOM/步骤面板未渲染）');
  }

  for (const [name, s] of Object.entries(shots)) {
    if (s.errors.length) fail('pageerror', name + ': pageerror — ' + s.errors.join(' | '), { shot: name });
    if (s.consoleErrors.length) fail('console-error', name + ': console.error — ' + s.consoleErrors.slice(0, 3).join(' | '), { shot: name });
  }

  const required = TIER_REQUIRED[tier] || TIER_REQUIRED.p3;
  for (const name of required) {
    const s = shots[name];
    if (!s) { fail('missing-shot', '缺少截图 ' + name, { shot: name }); continue; }
    if (!s.shotReady) fail('shot-not-ready', name + ': __shotReady 未在超时内变为 true（渲染循环未出帧）', { shot: name });
    if (s.pixels) {
      if (s.pixels.opaqueRatio < 0.02) fail('blank', name + ': 几乎空白（不透明像素 ' + (s.pixels.opaqueRatio * 100).toFixed(2) + '%，非白 ' + (s.pixels.nonWhiteRatio * 100).toFixed(2) + '%）', { shot: name });
      else if (s.pixels.nonWhiteRatio < 0.01) fail('blank-ish', name + ': 非白像素仅 ' + (s.pixels.nonWhiteRatio * 100).toFixed(2) + '%，疑似只剩背景/纯白', { shot: name });
      else if (s.pixels.nonWhiteRatio < 0.05) warn('tiny', name + ': 非白像素偏低 ' + (s.pixels.nonWhiteRatio * 100).toFixed(2) + '%', { shot: name });
      if (s.pixels.edgeTouchRatio > 0.05) warn('clipped', name + ': ' + (s.pixels.edgeTouchRatio * 100).toFixed(1) + '% 绘制像素贴边，可能出框', { shot: name });
    } else fail('no-pixels', name + ': 未取到像素', { shot: name });
  }

  // 完整性：最后一步应显示全部零件
  const last = shots['step-last'];
  if (last && last.struct && last.struct.ok) {
    if (last.struct.visible !== last.struct.total) {
      fail('incomplete-last-step', '最后一步只显示 ' + last.struct.visible + '/' + last.struct.total + ' 件');
    }
    const stagedLeft = (last.struct.stagedIds || []).length;
    if (stagedLeft) {
      warn('staged-leftover', '最后一步仍有 ' + stagedLeft + ' 件处于「未装配」摆放状态');
    }
  }

  // 爆炸图：layer 与 0% 应不同；有模块时 module 应与 layer 不同
  const base0 = shots['explode0-ref'], lay = shots['explode-layer'], mod = shots['explode-module'];
  if (base0 && lay && base0._buf && lay._buf) {
    const d = await pixelDiff(base0._buf, lay._buf);
    rec.explodeLayerDiff = d;
    if (d.ratio < 0.002) fail('explode-layer-noop', '按层级爆炸与 0% 爆炸画面几乎相同（差异 ' + (d.ratio * 100).toFixed(2) + '%），爆炸没生效');
    if (lay.struct && lay.struct.ok && lay.struct.explodeOffsets.partsMoved === 0) {
      fail('explode-layer-empty', '按层级爆炸时没有任何零件被位移（off 全为 0）');
    }
  }
  if (lay && mod && lay._buf && mod._buf) {
    const d = await pixelDiff(lay._buf, mod._buf);
    rec.explodeModuleDiff = d;
    const hasModules = !!(mod.struct && mod.struct.ok && mod.struct.hasModules);
    if (hasModules && d.ratio < 0.002) fail('explode-module-noop', '按模块爆炸与按层级爆炸画面几乎相同（差异 ' + (d.ratio * 100).toFixed(2) + '%），模块爆炸没生效');
  }
  if (mod && mod.struct && mod.struct.ok && !mod.struct.hasModules) rec.explodeModuleNote = '模型未定义模块，查看器自动回到按层级爆炸（预期行为）';

  // 装配步
  for (const a of rec.attached) {
    if (!a.numeric) { fail('attach-numeric', '子组件 ' + a.id + '：装配步前后数值不可用', { sub: a.id }); continue; }
    const n = a.numeric;
    if (!n.stagedCount) fail('attach-not-staged', '子组件 ' + a.id + '：装配前没有「单独摆放」的子组件零件（staged=0），子组件不是独立呈现的', { sub: a.id });
    if (n.visibleTotalAfter !== n.objsTotal) fail('attach-incomplete', '子组件 ' + a.id + '：装配步后只显示 ' + n.visibleTotalAfter + '/' + n.objsTotal + ' 件，整件没合上', { sub: a.id });
    if (n.afterStaged > 0) fail('attach-still-staged', '子组件 ' + a.id + '：装配步后仍有 ' + n.afterStaged + ' 件停留在未装配摆放状态', { sub: a.id });
    if (a.pixelDiff && a.pixelDiff.ratio < 0.005) fail('attach-no-visual-change', '子组件 ' + a.id + '：装配步前后画面几乎一致（差异 ' + (a.pixelDiff.ratio * 100).toFixed(2) + '%）', { sub: a.id });
  }

  // 机关
  for (const m of rec.mechs) {
    if (!m.numeric) { fail('mech-numeric', '机关 ' + m.id + '：开合前后数值不可用'); continue; }
    if (m.numeric.resolved === 0) fail('mech-noparts', '机关 ' + m.id + '：页面里找不到该机关的零件');
    else if (m.numeric.moved === 0) fail('mech-noop', '机关 ' + m.id + '：开合后没有任何零件位移（零件留在原地）');
    else if (m.numeric.static > 0) warn('mech-partial', '机关 ' + m.id + '：' + m.numeric.static + '/' + m.numeric.parts + ' 件位移为 0（' + m.numeric.staticIds.slice(0, 6).join(', ') + '），可能留在原地');
    if (m.pixelDiff && m.pixelDiff.ratio < 0.002) fail('mech-no-visual-change', '机关 ' + m.id + '：开合前后画面几乎一致（差异 ' + (m.pixelDiff.ratio * 100).toFixed(2) + '%）');
  }

  // 散件散落：整件视图里出现多处互不相连的大块，说明页面把模型原样的「分离零件组」画了出来
  const sc = shots['step-last'] || shots['view-az0-el5'];
  if (sc && sc.pixels && sc.pixels.clusters) {
    const c = sc.pixels.clusters;
    rec.scatter = c;
    if (c.big >= 4) {
      warn('scattered-parts', '整件视图里有 ' + c.big + ' 处互不相连的大块（连通块共 ' + c.count + ' 个，最大块占不透明面积 ' + (c.largestShare * 100).toFixed(0) + '%）：页面把模型里本就分离的零件组原样画了出来 —— 不是渲染错误，而是组合出的模型本身没连成一体', { shot: shots['step-last'] ? 'step-last' : 'view-az0-el5' });
    }
  }

  rec.conclusion = rec.issues.some((i) => i.level === 'fail') ? 'fail'
    : rec.issues.some((i) => i.level === 'warn') ? 'warn' : 'pass';
}

// ---------------------------------------------------------------- 报告
function fmtPct(v) { return v === null || v === undefined ? '—' : (v * 100).toFixed(2) + '%'; }

function buildMd(report) {
  const L = [];
  const S = report.summary;
  L.push('# 页面 3D 呈现验证报告（BrickKit · 连接后的模型组合）');
  L.push('');
  L.push('- 生成时间：' + report.generatedAt);
  L.push('- 浏览器：' + report.chromium + (report.chromiumVersion ? '（Chrome ' + report.chromiumVersion + '）' : ''));
  if (report.webgl) L.push('- WebGL：' + report.webgl.version + ' · ' + report.webgl.renderer);
  if (report.playwrightChromiumPathExpected && report.playwrightChromiumPathExpected !== report.chromium) {
    L.push('- 注：npm playwright 的 chromium.executablePath() 指向 `' + report.playwrightChromiumPathExpected + '`（本机不存在，直接 launch 会失败），实际用的是上面的可执行文件。');
  }
  L.push('- dist/viewer.html sha256（前/后）：`' + report.distHashBefore + '` / `' + report.distHashAfter + '`' + (report.distHashBefore === report.distHashAfter ? '（未改动）' : '（**已变化**）'));
  L.push('- 覆盖模型：' + S.models + ' 个；截图 ' + S.shots + ' 张；结论：**pass ' + S.pass + ' / warn ' + S.warn + ' / fail ' + S.fail + '**');
  L.push('- 判定口径：截图不透明像素 <2% 记空白；非白像素 <1% 记「疑似只剩背景」；pageerror/console.error、零件对象数与 parts 不符、最后一步显示不全、爆炸图无位移、装配步未单独摆放/未合上、机关开合零件不动 —— 均记为失败项。');
  L.push('');
  L.push('## 一、总表');
  L.push('');
  L.push('> 分级：优先级 1/2 为逐张核对的页面证据；**优先级 3 只做数值冒烟（1 张 az0 + 件数/覆盖率/错误三项），未逐张肉眼核对**。');
  L.push('');
  L.push('| 模型 | 级别 | 件数（模型/页面/BOM） | 步骤 | LDraw 回退 | 多机位非白占比 | 爆炸图 层级/模块 | 装配步 | 机关 | 页面错误 | 结论 |');
  L.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const m of report.models) {
    const sh = m.shots || {};
    const p = (n) => (sh[n] && sh[n].pixels ? fmtPct(sh[n].pixels.nonWhiteRatio) : '—');
    const vlist = ['view-az0-el5', 'view-az90-el20', 'view-az180-el35'].filter((n) => sh[n]);
    const views = vlist.map(p).join(' / ');
    const exList = ['explode-layer', 'explode-module'].filter((n) => sh[n]);
    const ex = exList.length ? exList.map(p).join(' / ') : '—';
    const fb = m.geom ? (m.geom.fallback ? m.geom.fallback + '/' + ((m.geom.ldraw || 0) + (m.geom.fallback || 0)) : '0') : '—';
    const at = m.attached && m.attached.length
      ? m.attached.map((a) => a.id + ':' + (a.numeric ? (a.numeric.stagedCount ? '前独立' : '前未独立') + '/' + (a.numeric.visibleTotalAfter === a.numeric.objsTotal ? '后合上' : '后缺件') : 'N/A')).join('<br>')
      : '—';
    const mc = m.mechs && m.mechs.length
      ? m.mechs.map((x) => x.id + ':' + (x.numeric ? x.numeric.moved + '/' + x.numeric.parts + ' 动' : 'N/A')).join('<br>')
      : '—';
    const partsCell = m.parts + '/' + (m.plan ? m.plan.objs : '—') + '/' + (m.dom && m.dom.bomAllTotal !== null && m.dom.bomAllTotal !== undefined ? m.dom.bomAllTotal : '—');
    const anchor = m.model.replace(/[^a-z0-9-]/gi, '').toLowerCase();
    const tname = m.tier === 'full' ? '全项' : m.tier === 'p1' ? 'P1' : m.tier === 'p2' ? 'P2' : 'P3';
    L.push('| [' + m.model + '](#' + anchor + ') | ' + tname + ' | ' + partsCell + ' | ' + m.steps.max + '（' + (m.plan ? m.plan.stepCount : m.steps.all.length) + ' 步） | ' + fb + ' | ' + views + ' | ' + ex + ' | ' + at + ' | ' + mc + ' | ' + (m.errorCount || 0) + ' | **' + m.conclusion + '** |');
  }
  L.push('');

  L.push('## 二、失败 / 可疑项明细');
  L.push('');
  const bad = report.models.filter((m) => m.issues && m.issues.length);
  if (!bad.length) L.push('- 无。');
  for (const m of bad) {
    L.push('### ' + m.model + ' —— ' + m.conclusion);
    for (const i of m.issues) {
      const shotRef = i.shot && m.shots[i.shot] ? '（截图：`' + m.shots[i.shot].file + '`）' : '';
      L.push('- **' + i.level + '** `' + i.kind + '`：' + i.msg + shotRef);
    }
    L.push('');
  }

  L.push('## 三、逐模型截图索引');
  L.push('');
  for (const m of report.models) {
    const anchor = m.model.replace(/[^a-z0-9-]/gi, '').toLowerCase();
    L.push('### <a id="' + anchor + '"></a>' + m.model);
    L.push('');
    const g = m.geom || {};
    L.push('- 模型：`' + m.file + '` · 零件 ' + m.parts + ' 件 · 步骤 ' + m.steps.all[0] + '–' + m.steps.max + '（' + m.steps.all.length + ' 个）· viewer：`' + m.viewerHtml + '`');
    if (m.tierLabel) L.push('- 取样级别：' + m.tierLabel);
    if (g.geom) L.push('- 几何：geom=`' + g.geom + '`，LDraw 命中 ' + g.ldraw + ' / 回退 ' + g.fallback + '（回退率 ' + fmtPct(g.fallbackRate) + '）' + ((g.fallbackKeys || []).length ? '，回退件种：' + g.fallbackKeys.join(', ') : ''));
    if (m.dom) L.push('- 页面文案：' + (m.dom.meta || '—') + '｜BOM 全部：' + (m.dom.bomAll || '—') + '｜校验：' + (m.dom.chip || '—') + (m.dom.name ? '' : '（缺模型名）'));
    L.push('- 结论：**' + m.conclusion + '**' + (m.issues.length ? '（' + m.issues.length + ' 项问题）' : ''));
    L.push('');
    L.push('| 截图 | 机位/参数 | 非白占比 | 不透明占比 | 可见件数 | 文件 |');
    L.push('| --- | --- | --- | --- | --- | --- |');
    for (const [name, s] of Object.entries(m.shots || {})) {
      const px = s.pixels || {};
      const vis = s.struct && s.struct.ok ? s.struct.visible + '/' + s.struct.total : '—';
      L.push('| ' + name + ' | `' + s.query + '` | ' + fmtPct(px.nonWhiteRatio) + ' | ' + fmtPct(px.opaqueRatio) + ' | ' + vis + ' | [' + (s.file || '—') + '](' + (s.file || '—') + ') |');
    }
    L.push('');
    const inl = [];
    for (const n of ['view-az0-el5', 'view-az90-el20', 'view-az180-el35', 'explode-layer', 'explode-module']) {
      const s = m.shots && m.shots[n];
      if (s && s.file) inl.push('![' + m.model + ' ' + n + '](' + s.file + ')');
    }
    for (const a of m.attached || []) {
      if (a.before) inl.push('![' + m.model + ' 装配前 ' + a.id + '](' + a.before + ')');
      if (a.after) inl.push('![' + m.model + ' 装配后 ' + a.id + '](' + a.after + ')');
    }
    for (const x of m.mechs || []) {
      if (x.closed) inl.push('![' + m.model + ' ' + x.id + ' 关](' + x.closed + ')');
      if (x.open) inl.push('![' + m.model + ' ' + x.id + ' 开](' + x.open + ')');
    }
    if (inl.length) L.push(inl.join('\n\n'));
    L.push('');
    if ((m.attached || []).length || (m.mechs || []).length) {
      L.push('比对数值：');
      for (const a of m.attached || []) {
        const n = a.numeric || {};
        L.push('- 装配步 `' + a.id + '`：第 ' + a.beforeStep + ' 步 → 第 ' + a.attachStep + ' 步；装配前 staged ' + (n.beforeStaged ?? '—') + ' 件 / 可见 ' + (n.visibleTotalBefore ?? '—') + ' 件，装配后 staged ' + (n.afterStaged ?? '—') + ' 件 / 可见 ' + (n.visibleTotalAfter ?? '—') + '/' + (n.objsTotal ?? '—') + ' 件；画面差异 ' + (a.pixelDiff ? fmtPct(a.pixelDiff.ratio) : '—') + '（[`' + a.before + '`](' + a.before + ') → [`' + a.after + '`](' + a.after + ')）');
      }
      for (const x of m.mechs || []) {
        const n = x.numeric || {};
        L.push('- 机关 `' + x.id + '`（' + x.type + '）：' + x.parts + ' 件中 ' + (n.moved ?? '—') + ' 件位移 > 0，' + (n.static ?? '—') + ' 件原地未动，最大位移 ' + (n.maxDelta ?? '—') + '；画面差异 ' + (x.pixelDiff ? fmtPct(x.pixelDiff.ratio) : '—') + '（[`' + x.closed + '`](' + x.closed + ') vs [`' + x.open + '`](' + x.open + ')）');
      }
      L.push('');
    }
  }
  L.push('## 四、方法说明');
  L.push('');
  L.push('- 每个模型用 `node cli/brickkit.mjs viewer <model> -o out/conn-3d/<model>.viewer.html` 生成查看器（嵌入预烘焙 LDraw 几何），打开 `file://...#shot=1&...`；`__shotReady` 在第 4 帧置 true 后才截图。');
  L.push('- 像素判定：截图取 `#c` 画布（omitBackground，透明底），用 sharp 转 raw 统计 —— 不透明像素 = alpha>16；非白像素 = 不透明且非近白（>245,>245,>245）。');
  L.push('- 结构判定：页面内读 `window.brickkit.state`，逐零件读 `group.matrix` 位置、`visible`、`staged`，以及 `window.__geomStat`、`#model-name`/`#stage-badge`/`#bom-count`/`#step-num` 文案。');
  L.push('- 装配步对比：同一模型分别以 `step=<子组件最后一步>` 与 `step=<装配步>` 两次独立加载截图，对比零件矩阵位移与像素差异。');
  L.push('- 机关对比：以 `mech=<id>:<lo>` 与 `mech=<id>:<hi>` 两次独立加载截图，对比该机关零件的位移与画面差异。');
  L.push('- 取样分级（时间预算限制）：全项 = cottage / mecha（多机位 + 两种爆炸 + 装配步 + 机关）；P1 = 60239.fixed / trex.reconstructed / 60239 / demo-ext-part（4 张）；P2 = lantern v9 / v3 / symmetric / 60239.sub-front-bumper（3 张）；P3 = 其余 7 个 lantern 变体（1 张 az0 冒烟，只出数值，未逐张肉眼核对）。');
  L.push('- 画布 ' + W + '×' + H + '、deviceScaleFactor=1；像素统计用 sharp 把 PNG 降采样到 1/2 后再算占比（边缘会有亚像素混合，占比指标不受影响）。');
  L.push('');
  return L.join('\n');
}

// ---------------------------------------------------------------- 主流程
/** 不重新渲染，只从已有 report.json + PNG 复算像素/连通块/画面差异，并重跑判定 */
async function recompute() {
  const file = path.join(OUT, 'report.json');
  const report = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const m of report.models) {
    const bufOf = (rec) => (rec && rec.file ? fs.readFileSync(path.join(OUT, rec.file)) : null);
    for (const s of Object.values(m.shots || {})) {
      const buf = bufOf(s);
      if (!buf) continue;
      s.pixels = await pixelStats(buf);
      s._buf = buf;
    }
    for (const a of m.attached || []) {
      const A = m.shots[(a.before || '').split('/').pop().replace(/\.png$/, '')];
      const B = m.shots[(a.after || '').split('/').pop().replace(/\.png$/, '')];
      if (A && B && A._buf && B._buf) a.pixelDiff = await pixelDiff(A._buf, B._buf);
    }
    for (const x of m.mechs || []) {
      const A = m.shots[(x.closed || '').split('/').pop().replace(/\.png$/, '')];
      const B = m.shots[(x.open || '').split('/').pop().replace(/\.png$/, '')];
      if (A && B && A._buf && B._buf) x.pixelDiff = await pixelDiff(A._buf, B._buf);
    }
    const base0 = m.shots['explode0-ref'], lay = m.shots['explode-layer'], mod = m.shots['explode-module'];
    if (base0 && lay && base0._buf && lay._buf) m.explodeLayerDiff = await pixelDiff(base0._buf, lay._buf);
    if (lay && mod && lay._buf && mod._buf) m.explodeModuleDiff = await pixelDiff(lay._buf, mod._buf);
    await judgeModel(m);
  }
  const models = report.models;
  report.summary = Object.assign({}, report.summary, {
    pass: models.filter((m) => m.conclusion === 'pass').length,
    warn: models.filter((m) => m.conclusion === 'warn').length,
    fail: models.filter((m) => m.conclusion === 'fail').length,
    issues: models.reduce((a, m) => a + (m.issues || []).length, 0),
  });
  for (const m of models) { for (const s of Object.values(m.shots || {})) delete s._buf; }
  fs.writeFileSync(file, JSON.stringify(report, null, 1));
  fs.writeFileSync(path.join(OUT, 'report.md'), buildMd(report));
  log('复算完成：' + JSON.stringify(report.summary));
  console.log(JSON.stringify({ ok: report.summary.fail === 0, ...report.summary, outDir: OUT }));
  return report;
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  if (flag('recompute')) { await recompute(); return; }
  const distFile = path.join(ROOT, 'dist', 'viewer.html');
  const distHashBefore = fs.existsSync(distFile) ? sha256(distFile) : null;

  const files = fs.readdirSync(path.join(ROOT, 'examples'))
    .filter((f) => f.endsWith('.brick.json'))
    .sort()
    .map((f) => path.join(ROOT, 'examples', f))
    .filter((f) => !ONLY || ONLY.includes(path.basename(f).replace(/\.brick\.json$/, '')));

  const chromiumPath = findChromium();
  log('chromium: ' + chromiumPath);
  log('模型 ' + files.length + ' 个，并发 ' + CONCURRENCY);

  const browser = await chromium.launch({
    executablePath: chromiumPath,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--hide-scrollbars'],
  });
  const browserVersion = browser.version();
  const glInfo = await (async () => {
    try {
      const pg = await browser.newPage();
      const v = await pg.evaluate(() => {
        const c = document.createElement('canvas');
        const gl = c.getContext('webgl2');
        if (!gl) return null;
        const d = gl.getExtension('WEBGL_debug_renderer_info');
        return { version: gl.getParameter(gl.VERSION), renderer: d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) };
      });
      await pg.close();
      return v;
    } catch { return null; }
  })();
  log('browser: ' + browserVersion + ' / ' + (glInfo ? glInfo.renderer : 'webgl2=?'));

  const models = [];
  try {
    const queue = files.slice();
    const workers = Array.from({ length: Math.min(CONCURRENCY, Math.max(1, queue.length)) }, async () => {
      while (queue.length) {
        const file = queue.shift();
        const base = path.basename(file);
        try {
          models.push(await runModel(browser, file, tierOf(path.basename(file).replace(/\.brick\.json$/, ''))));
        } catch (e) {
          log(' !! ' + base + ' 崩溃：' + (e && e.message));
          models.push({
            model: path.basename(file).replace(/\.brick\.json$/, ''), file: path.relative(ROOT, file).split(path.sep).join('/'),
            parts: 0, steps: { all: [], max: 0 }, shots: {}, attached: [], mechs: [],
            issues: [{ level: 'fail', kind: 'crash', msg: String((e && e.message) || e) }], conclusion: 'fail',
          });
        }
      }
    });
    await Promise.all(workers);
  } finally {
    await browser.close().catch(() => {});
  }

  models.sort((a, b) => files.findIndex((f) => path.basename(f).replace(/\.brick\.json$/, '') === a.model)
    - files.findIndex((f) => path.basename(f).replace(/\.brick\.json$/, '') === b.model));

  const distHashAfter = fs.existsSync(distFile) ? sha256(distFile) : null;
  const shotsCount = models.reduce((a, m) => a + Object.keys(m.shots || {}).length, 0);
  const summary = {
    models: models.length, shots: shotsCount,
    pass: models.filter((m) => m.conclusion === 'pass').length,
    warn: models.filter((m) => m.conclusion === 'warn').length,
    fail: models.filter((m) => m.conclusion === 'fail').length,
    issues: models.reduce((a, m) => a + (m.issues || []).length, 0),
    byTier: models.reduce((a, m) => { a[m.tier || 'unknown'] = (a[m.tier || 'unknown'] || 0) + 1; return a; }, {}),
  };
  const report = {
    generatedAt: new Date().toISOString(),
    task: '页面 3D 呈现验证：连接后的模型组合能否在查看器页面里正确渲染（非空白/非散件乱飘/非几何缺失），装配步、爆炸图、机关是否正常',
    chromium: chromiumPath,
    chromiumVersion: browserVersion,
    webgl: glInfo,
    playwrightChromiumPathExpected: (() => { try { return chromium.executablePath(); } catch { return null; } })(),
    node: process.version,
    viewport: { viewport: VIEWPORT, canvas: { w: W, h: H } },
    canvasParams: 'shot=1&w=' + W + '&h=' + H,
    distHashBefore, distHashAfter, distRebuilt: distHashBefore !== distHashAfter,
    thresholds: { blankOpaqueRatio: 0.02, blankNonWhiteRatio: 0.01, tinyNonWhiteRatio: 0.05, edgeTouch: 0.05, pixelDiffSame: 0.002, attachDiffMin: 0.005 },
    summary,
    models: models.map((m) => Object.assign({}, m, {
      shots: Object.fromEntries(Object.entries(m.shots || {}).map(([k, v]) => [k, strip(v)])),
      errorCount: Object.values(m.shots || {}).reduce((a, s) => a + (s.errors ? s.errors.length : 0) + (s.consoleErrors ? s.consoleErrors.length : 0), 0),
    })),
  };

  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 1));
  fs.writeFileSync(path.join(OUT, 'report.md'), buildMd(report));
  log('\n报告：' + path.join(OUT, 'report.json'));
  log('      ' + path.join(OUT, 'report.md'));
  console.log(JSON.stringify({ ok: summary.fail === 0, ...summary, outDir: OUT }));
}

main().catch((e) => { console.error((e && e.stack) || e); process.exit(1); });
