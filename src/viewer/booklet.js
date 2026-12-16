// 拼装图纸：用离屏 WebGL 渲染每一步、零件图、子组件图，排成 A4 横版说明书页面（可打印 / 存为 PDF）。
import * as THREE from 'three';
import { guidePage } from './guide-page.js';
import { guideFrame } from '../core/assembly/mounts.js';
import { createStudioEnvironment } from '../editor/env-light.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { cat, colorOf, luminance, partGeometry, baseMatrix, mechMatrix, mechRange, esc } from './geom.js';
import { buildPartToRestMap } from '../core/geom/angled-subassembly.js';
import { homeJointValue } from '../core/mechanism-pose.js';
import { PLATE, partConnectors, validate } from '../core/core.js';
import { poseGeometryKey } from '../core/part-pose.js';
import { providerDistinguishesPose } from './pose-geometry.js';

const VIEW = { az: 32, el: 30 };     // 说明书默认视角：正面偏右、俯视 30°
const PPU = 44;                      // 零件图：每格渲染像素
const MAIN = [1800, 900];            // 步骤主图渲染尺寸
const MECH_ZH = { hinge: '合页', slide: '滑动', removable: '可取下' };
const tick = () => new Promise((r) => setTimeout(r, 0));
const V3 = THREE.Vector3;

// ---------------------------------------------------------------- 逐步零遮挡视角优选
//
// 说明书里每步只该看得到「这一步刚装上去的零件」。固定视角做不到：墙一层层往上垒、机翼往外伸，
// 同一个 az/el 在不同层会被前一层完全挡住。这里给每一步在 4 个候选方位角里挑一个可见率最高的：
//
//   可见率 = |本步新增件的前景像素| / |本步新增件无遮挡时的完整投影像素|
//
// 计算口径（**两次掩膜渲染，同一条取景路径**）：
//   ① 渲染 step ≤ k 的全部零件，新增件涂纯白、已有件涂纯黑 → 白像素数 = 新增件真正露出来的面积；
//   ② 只渲染新增件（同样涂白）→ 全部实体像素数 = 新增件无遮挡时的完整投影面积。
//   比值越大，说明这一步新增的零件被前面已装的零件挡住得越少。
//
// 关于任务书里「1 次渲染即可」的等价说法：只有当新增件能**无视深度**绘制时才成立（那样白像素
// 同时代表「有新增件」和「新增件没被挡」），但 WebGL 默认深度测试下前景像素会被已有件覆盖，
// 单次渲染拿不到「无遮挡投影面积」这个分母。这里刻意用两次渲染换取与真实渲染逐像素一致的判据，
// 并用 360×240 的小画布把代价压到可忽略（实测见报告中 booklet 耗时）。
export const STEP_AZ = [35, 125, 215, 305];   // 候选方位角（用户规格，不得改动）
export const STEP_EL = 28;                     // 候选俯角（用户规格，不得改动）
export const UNDER_EL = -30;                   // 反扣件（snap.under / up=-y）的仰视俯角
export const HYSTERESIS = 0.02;                // 与上一页视角得分差小于此值时保持不切（防逐页抖动）
export const FEW_CANDIDATES_AZ = [35, 215];    // 步数很多时的降档候选（用户规格允许的降级路径）
const DENSE_STEPS = 40;                        // 步数超过这个值就降档（每页 8 次小渲染的预算控制）
const MASK = [360, 240];                       // 掩膜画布尺寸

/** 可见投影面积占比（纯函数）。分母为 0（本步没有新增件/完全在画外）时返回 0。 */
export function visibilityRatio(visibleNew, totalNew) {
  if (!(totalNew > 0) || !(visibleNew > 0)) return 0;
  return Math.min(1, visibleNew / totalNew);
}

/** 视角切换提示文案：“↻ 90°”/“↻ 180°”/“↻ 270°”；差 0° 返回 null（不提示）。 */
export function rotationHint(fromAz, toAz) {
  if (!Number.isFinite(fromAz) || !Number.isFinite(toAz)) return null;
  const q = ((Math.round((toAz - fromAz) / 90) % 4) + 4) % 4;
  return q === 0 ? null : `↻ ${q * 90}°`;
}

/** 本步是否该切仰视：新增件里有底面反扣件，或所有新增件的 up 都是 -y。 */
export function isUnderStep(parts) {
  const list = (parts || []).filter((p) => p && typeof p === 'object');
  if (!list.length) return false;
  // Reverse snap selects the child's male connector. Only an upward stud
  // enters an underside socket from below. Side plates and pins have other paths.
  if (list.some(p => {
    if (p.snap?.under !== true) return false;
    const def = cat.parts[p.part];
    if (!def || !p.at || !Number.isInteger(p.snap.receptor)) return (p.up || '+y') === '+y';
    const s = partConnectors(p, def).studs[p.snap.receptor];
    return s?.dir === '+y' && (s.kind === 'top' || s.kind === 'side');
  })) return true;
  return list.every((p) => p.up === '-y');
}

/** 候选视角表：反扣步一律仰视（el = -30），其余按用户规格的 4 个方位角 + el = 28。
 *  dense = true 时降到 2 个方位角（步数很多的模型，每页的掩膜渲染次数减半）。 */
export function stepViewCandidates(under, dense = false) {
  const az = dense ? FEW_CANDIDATES_AZ : STEP_AZ;
  return az.map((a) => ({ az: a, el: under ? UNDER_EL : STEP_EL }));
}

/** 页面上要不要画旋转提示：只有真实发生方位角切换时才加（首步无参照）。 */
export function stepViewHint(prevView, view) {
  if (!prevView || !view) return null;
  if (prevView.az === view.az && prevView.el === view.el) return null;
  return rotationHint(prevView.az, view.az);
}

// ---------------------------------------------------------------- 视觉引导图标（任务 C）
//
// 两个图标把「上一页 → 这一页」的镜头动作画出来，读者不用自己比对两张图：
//   · `flipIconSvg()`：相邻两步 `el` 符号翻转（如 +28 → -30）→ 翻转模型（绕水平轴翻过来看底面）；
//   · `rotateIconSvg(deg)`：方位角变化 ≥ 60° → 绕竖直轴转 deg 度。
// **纯 DOM，不额外渲染**：图标只是内联 `<svg>` 字符串，不触发任何 WebGL 调用，
// 因此 booklet 的渲染次数与耗时不变（cottage 41s / v10 53s 的预算不受影响）。
// 全部尺寸与颜色写在 svg 自带属性里（不依赖 style.css —— 那份 CSS 属于另一个子代理的边界）。

/** 翻转模型图标：白底圆角框 + 双弧箭头 + 水平翻转轴。 */
export function flipIconSvg(text = '翻转模型') {
  return `<svg width="46" height="46" viewBox="0 0 46 46" role="img" aria-label="${esc(text)}" xmlns="http://www.w3.org/2000/svg">`
    + `<rect x="1" y="1" width="44" height="44" rx="9" fill="#FFFFFF" stroke="#C9D6E4" stroke-width="1.6"/>`
    // 上下两条反向弧线（绕水平轴翻转的示意）
    + `<path d="M12 17 A12 8 0 0 1 34 17" fill="none" stroke="#0071E3" stroke-width="2.6" stroke-linecap="round"/>`
    + `<path d="M34 29 A12 8 0 0 1 12 29" fill="none" stroke="#0071E3" stroke-width="2.6" stroke-linecap="round" opacity="0.55"/>`
    + `<path d="M34 13 L34 18 L29 18" fill="none" stroke="#0071E3" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>`
    + `<path d="M12 33 L12 28 L17 28" fill="none" stroke="#0071E3" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" opacity="0.55"/>`
    // 中间的水平翻转轴
    + `<path d="M9 23 H37" stroke="#0071E3" stroke-width="1.4" stroke-dasharray="3 3" opacity="0.6"/>`
    + `</svg>`;
}

/** 旋转模型图标：白底圆角框 + 双弧箭头；deg 决定第二段弧的方向与文案。 */
export function rotateIconSvg(deg, text = '旋转模型') {
  const d = Number.isFinite(deg) ? Math.round(deg) : 90;
  const arrow = d >= 180
    // ≥180°：第二段弧画在上半圈，箭头落在左上
    ? `<path d="M23 9 A14 14 0 0 0 9 23" fill="none" stroke="#0071E3" stroke-width="2.6" stroke-linecap="round" opacity="0.55"/>`
      + `<path d="M9 23 L9 17 M9 23 L15 23" fill="none" stroke="#0071E3" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" opacity="0.55"/>`
    // <180°：第二段弧画在下半圈，箭头落在右下
    : `<path d="M23 37 A14 14 0 0 0 37 23" fill="none" stroke="#0071E3" stroke-width="2.6" stroke-linecap="round" opacity="0.55"/>`
      + `<path d="M37 23 L37 29 M37 23 L31 23" fill="none" stroke="#0071E3" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" opacity="0.55"/>`;
  return `<svg width="46" height="46" viewBox="0 0 46 46" role="img" aria-label="${esc(`${text} ${d}°`)}" xmlns="http://www.w3.org/2000/svg">`
    + `<rect x="1" y="1" width="44" height="44" rx="9" fill="#FFFFFF" stroke="#C9D6E4" stroke-width="1.6"/>`
    + `<path d="M23 9 A14 14 0 0 1 37 23" fill="none" stroke="#0071E3" stroke-width="2.6" stroke-linecap="round"/>`
    + `<path d="M37 23 L37 17 M37 23 L31 23" fill="none" stroke="#0071E3" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>`
    + arrow
    + `</svg>`;
}

/**
 * 本步该画哪个镜头动作图标（纯函数，供单测直接断言）。
 *   · 首步（无上一页视角）→ null：没有参照就不该提示；
 *   · `el` 符号翻转（+28 → -30）→ { kind:'flip' }（含首次进仰视 / 仰视回到俯视）；
 *   · 否则 |Δaz| ≥ 60° → { kind:'rotate', deg }，deg 取 rotationHint 的四舍五入值（90/180/270）；
 *   · 都不满足 → null（镜头几乎没动，画个图标反而误导）。
 * 复用已有的 rotationHint（而不是重写角度归一化）：两处对「差多少度」的判断必须永远一致。
 */
export function stepViewManeuver(prevView, view) {
  if (!prevView || !view) return null;
  const pe = Number(prevView.el), ve = Number(view.el);
  if (Number.isFinite(pe) && Number.isFinite(ve) && Math.sign(pe) !== Math.sign(ve)) {
    return { kind: 'flip', text: ve < 0 ? '翻转模型：看底面' : '翻转模型：看顶面' };
  }
  const d = Math.abs((((Number(view.az) - Number(prevView.az)) % 360) + 540) % 360 - 180);
  if (!(d >= 60)) return null;
  const hint = rotationHint(prevView.az, view.az);
  const q = hint ? Number((/(\d+)/.exec(hint) || [])[1]) || 90 : 90;
  return { kind: 'rotate', deg: q, text: `旋转模型 ${q}°` };
}

/**
 * 长条零件角标：`[N]` 里的 N 是该件最长边的格数。
 * 判据与任务规格一致：`max(size) >= 4 && min(size) <= 2`。
 * 例如 3010（1×4）→ `[4]`；3001（2×4）→ `[4]`；3958（6×6）→ null（两向都 >2，是平板不是长条）。
 */
export function longPartLength(def) {
  if (!def || !Array.isArray(def.size) || def.size.length < 2) return null;
  const a = Number(def.size[0]), b = Number(def.size[1]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  const mx = Math.max(a, b), mn = Math.min(a, b);
  return mx >= 4 && mn <= 2 ? mx : null;
}

/** 角标 DOM：内联绝对定位（不改 style.css），白底圆角小方框。 */
export function lengthBadgeHtml(n) {
  if (!Number.isInteger(n) || n < 4) return '';
  return `<span class="len-badge" aria-label="长 ${n} 格" style="position:absolute;top:-.4cqw;right:-.4cqw;min-width:2.6cqw;height:2.6cqw;padding:0 .5cqw;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;border-radius:.6cqw;background:#FFFFFF;border:.18cqw solid #9BB4CC;color:#1D1D1F;font-size:max(12px,1.15cqw);font-weight:700;line-height:1;font-variant-numeric:tabular-nums;box-shadow:0 1px 2px rgba(0,0,0,.08)">[${n}]</span>`;
}

/** Bound notice text per page without dropping long warnings or splitting Unicode characters. */
export function bookletNoticePages(report) {
  const pages = []; let page = [], chars = 0;
  for (const [kind, rows] of [['error', report.errors || []], ['warning', report.warnings || []]]) {
    for (const row of rows) {
      const text = Array.from(String(row.msg || row.code || '未说明的校验事项'));
      for (let i = 0; i < text.length; i += 360) {
        const msg = text.slice(i, i + 360).join('');
        if (page.length && (chars + msg.length > 900 || page.length >= 6)) { pages.push(page); page = []; chars = 0; }
        page.push({ kind, msg, continued: i > 0 }); chars += msg.length;
      }
    }
  }
  if (page.length) pages.push(page);
  return pages;
}

// ---------------------------------------------------------------- 打印分页对账（A4 横版）
//
// 图纸是「一个 `.page` = 一张 A4」的排版模型，但 `page.pdf()` 并不按 `.page` 分页：
// 它按 CSS `@page` 连续分页，文档流里任何多余的空白或位移都会把 20 个 `.page` 印成 22 页。
// 实测真身（out/astra-ab/kit/model.booklet.pdf）：v3 的 `#scroll-track{height:200vh}` 在打印态
// 按纸高解析 = 2 整页空白，于是前两页全白、内容整体后移两页；而 `.page{overflow:hidden}`
// 又会把「纸面装不下的内容」静默裁掉——页数对得上也不代表没有被截断。
//
// 这里把三条判据抽成纯函数，浏览器用例直接断言，不靠肉眼看 PDF：
//   ① PDF 页数 == DOM `.page` 数（多了是空白页/半页，少了是页面被合并）；
//   ② 第 i 个 `.page` 的打印排版 top == i × 纸高（否则它被印在页缝上 → 跨页）；
//   ③ `.page` 的 scrollHeight ≤ clientHeight（否则内容被 `overflow:hidden` 裁掉）。

/** A4 横版纸面尺寸（mm），与 `@page{size:A4 landscape}` 逐字对应。 */
export const A4_LANDSCAPE_MM = { w: 297, h: 210 };
/** CSS 像素与毫米的换算（96 dpi，CSS 规范定义）。 */
export const pxPerMm = (mm) => (Number(mm) * 96) / 25.4;

/** 打印排版里的 top 偏移属于第几张纸（1 起）。纸高非正数时返回 null。 */
export function pdfPageOfTop(topPx, pageHeightPx) {
  if (!Number.isFinite(Number(topPx)) || !Number.isFinite(Number(pageHeightPx)) || !(Number(pageHeightPx) > 0)) return null;
  return Math.round(Number(topPx) / Number(pageHeightPx)) + 1;
}

/**
 * 打印分页对账（纯函数）：把「DOM 排版单元」与「真实 PDF 页」逐页对齐。
 *
 * @param {object} arg
 * @param {number} arg.domPages            DOM 里 `.page` 的个数（排版单元）
 * @param {number} arg.pdfPages            真实 PDF 页数（pdfjs 实测，不是 DOM 计数）
 * @param {Array<{topPx:number,heightPx:number,overflowPx?:number}>} [arg.pages]
 *        打印媒体下逐页实测：top（相对文档）、高、内部溢出量
 * @param {number} [arg.pageHeightPx]      实测纸高（一张 A4 横版的 CSS px 高）
 * @param {number[]} [arg.blankPdfPages]   PDF 里没有任何文字/图形的页号（1 起）
 * @param {number} [arg.tolerancePx]       亚像素容差，默认 1px
 * @returns {{ok:boolean,problems:Array<{code:string,page:number|null,detail:string}>}}
 */
export function auditPrintPagination(arg = {}) {
  const { domPages, pdfPages, pages = [], pageHeightPx = null, blankPdfPages = [], tolerancePx = 1 } = arg || {};
  const problems = [];
  const add = (code, detail, page = null) => problems.push({ code, page, detail });
  const dom = Number(domPages), pdf = Number(pdfPages), tol = Math.max(0, Number(tolerancePx) || 0);
  if (!Number.isInteger(dom) || dom < 1) add('dom-pages-invalid', `DOM .page 数无效：${domPages}`);
  if (!Number.isInteger(pdf) || pdf < 1) add('pdf-pages-invalid', `PDF 页数无效：${pdfPages}`);
  if (Number.isInteger(dom) && Number.isInteger(pdf) && pdf !== dom) {
    add('page-count-mismatch', pdf > dom
      ? `PDF ${pdf} 页 > DOM ${dom} 个 .page：文档流里有多余空白（或某个 .page 被切开）`
      : `PDF ${pdf} 页 < DOM ${dom} 个 .page：有页面被合并或丢失`);
  }
  const h = Number(pageHeightPx);
  if (!Number.isFinite(h) || !(h > 0)) add('page-height-missing', '缺少实测纸高（pageHeightPx），无法判断分页对齐');
  else {
    const expect = pxPerMm(A4_LANDSCAPE_MM.h);
    if (Math.abs(h - expect) > tol) {
      add('paper-height-mismatch', `实测纸高 ${h.toFixed(2)}px ≠ A4 横版 ${A4_LANDSCAPE_MM.h}mm（${expect.toFixed(2)}px）`);
    }
    for (const [i, p] of (Array.isArray(pages) ? pages : []).entries()) {
      const top = Number(p?.topPx), ph = Number(p?.heightPx), over = Number(p?.overflowPx ?? 0);
      if (Number.isFinite(ph) && Math.abs(ph - h) > tol) {
        add('page-height-mismatch', `第 ${i + 1} 个 .page 高 ${ph.toFixed(2)}px ≠ 纸高 ${h.toFixed(2)}px：单个容器没有占满/超出纸面`, i + 1);
      }
      if (Number.isFinite(top)) {
        const at = pdfPageOfTop(top, h);
        if (at !== i + 1) {
          add('page-not-aligned', `第 ${i + 1} 个 .page 从 ${top.toFixed(2)}px 开始（第 ${at} 张纸），应为 ${(i * h).toFixed(2)}px：会被印在页缝上`, i + 1);
        }
      } else {
        add('page-not-aligned', `第 ${i + 1} 个 .page 缺少打印排版 top`, i + 1);
      }
      if (Number.isFinite(over) && over > tol) {
        add('content-truncated', `第 ${i + 1} 个 .page 内容超出纸面 ${over.toFixed(2)}px（overflow:hidden 会把它裁掉）`, i + 1);
      }
    }
  }
  for (const n of (Array.isArray(blankPdfPages) ? blankPdfPages : [])) {
    add('blank-pdf-page', `PDF 第 ${n} 页没有任何可提取内容（空白页）`, Number(n));
  }
  return { ok: problems.length === 0, problems };
}

export class Booklet {
  init() {
    if (this.r) return;
    const r = (this.r = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true }));
    r.setPixelRatio(1); r.setClearColor(0xffffff, 0); r.toneMapping = THREE.NeutralToneMapping;
    const sc = (this.scene = new THREE.Scene());
    try {
      const env = createStudioEnvironment(r, { preset: 'studio' });
      sc.environment = env.texture;
      sc.environmentIntensity = 0.75;
    } catch { /* fallback to directional lights */ }
    sc.add(new THREE.HemisphereLight(0xffffff, 0xc9ccd2, 1.15));
    const key = new THREE.DirectionalLight(0xffffff, 1.0); key.position.set(-4, 10, 7); sc.add(key);
    this.cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 2000);
    this.mats = new Map(); this.lineMats = []; this.lineGeo = new WeakMap();
    this.glass = new THREE.MeshStandardMaterial({ color: 0xbcd3e0, roughness: 0.1, transparent: true, opacity: 0.75, side: THREE.DoubleSide });
  }
  mat(code, faded) {
    const k = `${code}${faded ? '~' : ''}`;
    if (this.mats.has(k)) return this.mats.get(k);
    const c = colorOf(code), alpha = c.alpha ?? 1, col = new THREE.Color(c.hex), white = new THREE.Color(0xffffff);
    const body = faded ? col.clone().lerp(white, 0.62) : col;
    const solid = new THREE.MeshStandardMaterial({ color: body, roughness: 0.55, metalness: 0, transparent: alpha < 1, opacity: alpha, depthWrite: alpha >= 1,
      polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1, side: THREE.DoubleSide });
    const lc = luminance(col) < 0.04 ? new THREE.Color(0x707075) : col.clone().multiplyScalar(0.3);
    if (faded) lc.lerp(white, 0.55);
    const line = new LineMaterial({ color: lc, linewidth: 2.2 });
    this.lineMats.push(line);
    const m = { solid, line }; this.mats.set(k, m); return m;
  }
  /**
   * 零件图 / 步骤图共用的几何组。
   *
   * 缓存键 = poseGeometryKey(part, code, pose)：站姿仍是旧键 `part|color`（默认行为逐字节不变），
   * 非站姿是 `part|color|pose=<id>`。**丢 pose 就会让坐姿件拿到站姿网格**——这是
   * docs/60239-single-pass-policy.md §6 记录的图纸姿态缺口，本函数是它的唯一修法点。
   * geometryFor(part, code, pose) 必须被调用方透传（main.js 的 buildBooklet 已改）。
   */
  makeGroup(part, code, pose = null) {
    const key = poseGeometryKey(part, code, pose);
    if (!this.geometryCache.has(key)) this.geometryCache.set(key, this.geometryFor(part, code, pose));
    const g = this.geometryCache.get(key), m = this.mat(code, false);
    // 姿态件拿不到自己的几何 → 中止，绝不把站姿网格画进图纸
    if (!g) throw new Error(`图纸几何缺失：${key}（几何提供器未返回姿态网格）`);
    const group = new THREE.Group(); group.matrixAutoUpdate = false;
    const mesh = new THREE.Mesh(g.main, m.solid);
    group.add(mesh);
    let lines = null;
    const posArr = g.edges?.getAttribute?.('position')?.array;
    if (g.edges && posArr && posArr.length) {
      let lg = this.lineGeo.get(g.edges);
      if (!lg) {
        lg = new LineSegmentsGeometry().setPositions(posArr);
        this.lineGeo.set(g.edges, lg);
      }
      lines = new LineSegments2(lg, m.line);
      group.add(lines);
    }
    if (g.glass) group.add(new THREE.Mesh(g.glass, this.glass));
    const extras = (g.extras || []).map((e) => ({ mesh: new THREE.Mesh(e.geo, this.mat(e.code, false).solid), code: e.code }));
    for (const e of extras) group.add(e.mesh);
    return { group, mesh, lines, extras, localBox: g.bbox || g.main.boundingBox, geometrySource: g.fromLdraw ? 'ldraw' : 'param' };
  }
  load(model, plan, { geometryFor = (part) => partGeometry(part), report } = {}) {
    this.init();
    if (this.root) this.scene.remove(this.root);
    this.root = new THREE.Group(); this.scene.add(this.root);
    this.model = model; this.plan = plan; this.thumbs = new Map();
    this.geometryFor = geometryFor; this.geometryCache = new Map();
    this.report = report || validate(model, cat);
    // 姿态预检：任何非站姿实例拿不到**自己的**几何，就在这里明确失败（不生成半套站姿图纸）。
    // 判据是真实返回值 + 「是否与站姿同一对象」：参数化回退按件号缓存，会静默返回站姿网格，
    // 只判「非空」会把这种假支持放过（runner 的源码探测也栽在同一处，见导出一致性文档）。
    this.poseGaps = [];
    for (const p of model.parts || []) {
      if (!p || p.pose === undefined || p.pose === null) continue;
      const key = poseGeometryKey(p.part, p.color, p.pose);
      if (key === `${p.part}|${p.color}`) continue;   // 站姿（含 stand-v1 别名）
      const g = this.geometryFor(p.part, p.color, p.pose);
      const d = providerDistinguishesPose(this.geometryFor, { part: p.part, color: p.color, pose: p.pose });
      if (!g || !d.ok) this.poseGaps.push({ id: p.id ?? null, part: p.part, pose: p.pose, key, reason: g ? d.reason : 'geometryFor 返回空' });
    }
    if (this.poseGaps.length) {
      throw new Error(`图纸中止：${this.poseGaps.length} 个姿态件缺少自己的几何（${this.poseGaps.slice(0, 3).map((g) => `${g.key}：${g.reason}`).join('；')}${this.poseGaps.length > 3 ? ' …' : ''}）——不得用站姿网格冒充`);
    }
    const idx = new Map(plan.steps.map((s, i) => [s.n, i]));
    this.attachIdx = new Map([...plan.subs.values()].map((s) => [s.id, idx.get(s.attachStep)]));
    this.objs = [];
    const subRestMap = buildPartToRestMap({ subassemblies: model?.subassemblies });
    const subRestTmp = new THREE.Matrix4();
    for (const p of model.parts || []) {
      const def = cat.parts[p.part]; if (!def || !Array.isArray(p.at) || p.at.length !== 3) continue;
      const base = baseMatrix(p, def);
      const subSpec = subRestMap.get(p.id);
      if (subSpec) base.premultiply(mechMatrix(subSpec, subSpec.restAngle, subRestTmp));
      const shape = this.makeGroup(p.part, p.color, p.pose ?? null);
      if (shape.geometrySource === 'ldraw' && p.part === '63868' && p.connectorFrame === 'ldraw') {
        base.multiply(new THREE.Matrix4().makeRotationY(-Math.PI / 2));
      }
      const o = { p, def, ...shape, base, rank: idx.get(p.step) ?? 0, sub: plan.partSub.get(p.id) || null, mechs: [] };
      this.root.add(o.group); this.objs.push(o);
    }
    const byId = new Map(this.objs.map((o) => [o.p.id, o]));
    this.mechs = (model.mechanisms || []).filter((m) => m.parts?.length).map((m) => { const [lo, hi] = mechRange(m); const mm = { m, lo, hi }; for (const id of m.parts) byId.get(id)?.mechs.push(mm); return mm; });
    this.subMin = new Map();
    for (const o of this.objs) if (o.sub) this.subMin.set(o.sub, Math.min(this.subMin.get(o.sub) ?? Infinity, o.p.at[1]));
  }
  /** 摆好零件，返回可见零件的包围盒 */
  pose({ show, staged = () => false, lift = () => 0, mech = {}, fade = () => false }) {
    const M = new THREE.Matrix4(), T = new THREE.Matrix4(), box = new THREE.Box3(), tmp = new THREE.Box3();
    for (const o of this.objs) {
      const vis = !!show(o); o.group.visible = vis; if (!vis) continue;
      M.copy(o.base);
      // 显式指定的姿态（如可开合页的 mm.hi）优先；未指定时用模型声明的初始姿态
      // （default > restAngle > range 下界，唯一口径见 core/mechanism-pose），与查看器/静态校验一致。
      // 旧实现退回 mm.lo（range 下界），只有 restAngle 的铰链会在步骤页/封面/整机图上显示在行程端点。
      for (const mm of o.mechs) M.premultiply(mechMatrix(mm.m, mech[mm.m.id] ?? homeJointValue(mm.m), T, o.p.id));
      M.premultiply(T.makeTranslation(0, (staged(o) ? -this.subMin.get(o.sub) * PLATE : 0) + lift(o), 0));
      o.group.matrix.copy(M); o.group.matrixWorldNeedsUpdate = true;
      const m = this.mat(o.p.color, !!fade(o)); o.mesh.material = m.solid; if (o.lines) o.lines.material = m.line;
      for (const e of o.extras) e.mesh.material = this.mat(e.code, !!fade(o)).solid;
      box.union(tmp.copy(o.localBox).applyMatrix4(M));
    }
    return box;
  }

  // ---------------------------------------------------------------- 掩膜渲染（视角优选专用）
  /** 掩膜材质：纯色 + 无光照 + 不透明。白色 = 本步新增件，黑色 = 已有件，其余零件隐藏。 */
  maskMat(color) {
    this.maskMats = this.maskMats || new Map();
    if (!this.maskMats.has(color)) {
      this.maskMats.set(color, new THREE.MeshBasicMaterial({ color, fog: false, toneMapped: false, side: THREE.DoubleSide }));
    }
    return this.maskMats.get(color);
  }
  /** 把当前场景压成纯色掩膜并渲染，返回「白色像素」数（掩膜口径：纯白 = 本步新增件的实体）。 */
  renderMask() {
    const W = MASK[0], H = MASK[1], r = this.r;
    const savedEnv = this.scene.environment;
    this.scene.environment = null;              // MeshBasicMaterial 不受环境光影响，关掉只为杜绝任何色偏
    r.setClearColor(0x000000, 1);
    r.setSize(W, H, false);
    r.render(this.scene, this.cam);
    const white = this.readMaskPixels(W, H);
    this.scene.environment = savedEnv;
    r.setClearColor(0xffffff, 0);
    return white;
  }
  /** 读出当前帧里「白色像素」数量（掩膜口径：纯白 = 本步新增件的实体）。 */
  readMaskPixels(W, H) {
    const gl = this.r.getContext();
    const buf = new Uint8Array(W * H * 4);
    gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    let white = 0;
    for (let i = 0; i < buf.length; i += 4) {
      if (buf[i] > 127 && buf[i + 1] > 127 && buf[i + 2] > 127) white++;
    }
    return white;
  }
  /**
   * 单步单视角的可见率：两次掩膜渲染（见文件头注释）。
   * show(o) 决定这一帧显示哪些件；isNew(o) 决定哪些件算「本步新增」（涂白）。
   */
  measureStep(show, isNew, view) {
    const box = this.pose({ show });
    if (box.isEmpty()) return 0;
    // pose() 已按 show() 设好每个 group 的可见性，先快照下来，两次掩膜都从这份快照出发
    const vis = new Map(this.objs.map((o) => [o, o.group.visible]));
    const e = this.orient(box, view);
    const fit = Math.min((MASK[0] * 0.9) / Math.max(1e-6, e.x1 - e.x0), (MASK[1] * 0.9) / Math.max(1e-6, e.y1 - e.y0));
    this.setFrustum(e, MASK[0], MASK[1], fit);
    const white = this.maskMat(0xffffff), black = this.maskMat(0x000000);
    const paint = (onlyNew) => {
      for (const o of this.objs) {
        const on = (vis.get(o) ?? o.group.visible) && (!onlyNew || !!isNew(o));
        o.group.visible = on;
        if (!on) continue;
        const m = isNew(o) ? white : black;
        o.mesh.material = m;
        for (const ex of o.extras) ex.mesh.material = m;
        if (o.lines) o.lines.visible = false;   // 轮廓线会把「已有件挡住新增件」的边界涂黑，污染掩膜计数
      }
    };
    // ① step ≤ k 全部零件：新增件涂白、已有件涂黑
    paint(false);
    const visibleNew = this.renderMask();
    // ② 只显示新增件（同样涂白）：无遮挡的完整投影面积
    paint(true);
    const totalNew = this.renderMask();
    for (const o of this.objs) if (o.lines) o.lines.visible = true;
    return visibilityRatio(visibleNew, totalNew);
  }
  /**
   * 逐步视角优选：对每一步在候选视角里挑可见率最高的，带滞回（差值 < HYSTERESIS 就沿用上一页视角）。
   * 返回与 steps 一一对应的 view 数组；结果完全确定性（无随机、无时序依赖）。
   */
  pickStepViews(steps, { showAt, newAt }) {
    const views = [];
    let prev = null;
    // 候选集规模随步数自适应：步数很多（> DENSE_STEPS）时降到 2 个方位角，
    // 这样 80+ 步的模型也能守住 60 s 预算。降档只发生在「步数多」时，结果仍然完全确定。
    const dense = steps.length > DENSE_STEPS;
    for (const [i, st] of steps.entries()) {
      const newParts = (st.parts || []).map((id) => this.objs.find((o) => o.p.id === id)).filter(Boolean);
      const under = newParts.length ? isUnderStep(newParts.map((o) => o.p)) : false;
      const candidates = stepViewCandidates(under, dense);
      const isNew = (o) => newAt(o, i);
      const show = (o) => showAt(o, i);
      let best = null, bestScore = -1;
      for (const view of candidates) {
        const s = this.measureStep(show, isNew, view);
        if (s > bestScore + 1e-9) { bestScore = s; best = view; }
      }
      // 本步没有新增件（装配步只有子组件整体平移，没有 rank === i 的零件）或所有视角都完全不可见
      // （零件全被包在已装件里）：沿用上一页视角，不要凭空跳一次镜头。
      let chosen = (bestScore > 0 && best) ? best : (prev || candidates[0]);
      if (!under && prev && prev.el !== STEP_EL) chosen = { az: chosen.az, el: STEP_EL };
      if (under && prev && prev.el === STEP_EL) chosen = { az: chosen.az, el: UNDER_EL };
      // 滞回：与上一页视角得分差 < HYSTERESIS 时保持上一页（同 az 才算「同一个视角」）
      if (prev && rotationHint(prev.az, chosen.az) !== null) {
        const prevCand = candidates.find((v) => v.az === prev.az && v.el === prev.el);
        if (prevCand) {
          const prevScore = this.measureStep(show, isNew, prevCand);
          if (bestScore - prevScore < HYSTERESIS) chosen = prevCand;
        }
      }
      views.push({ ...chosen, under });
      prev = chosen;
    }
    return views;
  }
  orient(box, view = VIEW) {   // 把相机对准包围盒中心，返回包围盒在相机平面上的范围
    const a = (view.az * Math.PI) / 180, e = (view.el * Math.PI) / 180, cam = this.cam;
    const c = box.getCenter(new V3());
    cam.position.set(Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)).multiplyScalar(500).add(c);
    cam.up.set(0, 1, 0); cam.lookAt(c); cam.updateMatrixWorld();
    return this.extents(box);
  }
  extents(box) {
    const v = new V3(), e = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity };
    for (let i = 0; i < 8; i++) {
      v.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).applyMatrix4(this.cam.matrixWorldInverse);
      e.x0 = Math.min(e.x0, v.x); e.x1 = Math.max(e.x1, v.x); e.y0 = Math.min(e.y0, v.y); e.y1 = Math.max(e.y1, v.y);
    }
    return e;
  }
  setFrustum(e, W, H, s) {
    const cx = (e.x0 + e.x1) / 2, cy = (e.y0 + e.y1) / 2, cam = this.cam;
    Object.assign(cam, { left: cx - W / 2 / s, right: cx + W / 2 / s, top: cy + H / 2 / s, bottom: cy - H / 2 / s, near: 1, far: 1000 });
    cam.updateProjectionMatrix();
  }
  /** 渲染一张图：box=要放进画面的范围；series=同一组步骤的整体范围（保持比例一致，最多放大 maxZoom 倍） */
  shot(box, { W = MAIN[0], H = MAIN[1], pad = 0.05, series = null, maxZoom = 1.35, view = VIEW, lw = 2.4 } = {}) {
    const fit = (e) => Math.min((W * (1 - 2 * pad)) / Math.max(1e-6, e.x1 - e.x0), (H * (1 - 2 * pad)) / Math.max(1e-6, e.y1 - e.y0));
    const e = this.orient(box, view);
    let s = fit(e);
    if (series) s = Math.min(s, fit(this.extents(series)) * maxZoom);
    this.setFrustum(e, W, H, s);
    return this.draw(W, H, lw);
  }
  draw(W, H, lw) {
    this.r.setSize(W, H, false);
    for (const m of this.lineMats) { m.resolution.set(W, H); m.linewidth = lw; }
    this.r.render(this.scene, this.cam);
    return this.r.domElement;
  }
  px(v, W, H) { const p = v.clone().project(this.cam); return [((p.x + 1) / 2) * W, ((1 - p.y) / 2) * H]; }
  url(canvas) { return canvas.toDataURL('image/webp', 0.94); }
  /** 零件图（所有零件同一比例，太大的缩小），返回 { url, cqw } */
  thumbOf(box, max = 400) {
    const e = this.orient(box), padU = 0.3, wU = e.x1 - e.x0 + 2 * padU, hU = e.y1 - e.y0 + 2 * padU;
    const ppu = Math.min(PPU, max / Math.max(wU, hU)), W = Math.ceil(wU * ppu), H = Math.ceil(hU * ppu);
    this.setFrustum(e, W, H, ppu);
    return { url: this.url(this.draw(W, H, 2.6)), studs: W / PPU };
  }
  /**
   * 零件缩略图。pose 参与缓存键与几何查询：
   *   站姿 → 旧键 `part|color`（既有图纸逐字节不变）；
   *   非站姿 → `part|color|pose=<id>`，且缩略图必须**画的就是那个姿态**（不能给站姿图配坐姿件）。
   */
  partThumb(part, color, pose = null) {
    const k = poseGeometryKey(part, color, pose);
    if (this.thumbs.has(k)) return this.thumbs.get(k);
    const t = this.makeGroup(part, color, pose); t.group.matrix.identity();
    this.root.visible = false; this.scene.add(t.group);
    const res = this.thumbOf(t.localBox.clone());
    this.scene.remove(t.group); this.root.visible = true;
    this.thumbs.set(k, res); return res;
  }
  subThumb(id) {
    const k = `sub:${id}`; if (this.thumbs.has(k)) return this.thumbs.get(k);
    const res = this.thumbOf(this.pose({ show: (o) => o.sub === id, staged: () => true }), 420);
    this.thumbs.set(k, res); return res;
  }

  /**
   * 清单 / 步骤 callout 的零件行：按 (part, color, pose) 分组。
   *
   * 为什么不能直接用 core.bom()：它按 `part|color` 合并，会把「站姿 73200」和「坐姿 73200」
   * 并成一行、共用一张站姿缩略图 —— 读者按图装配会拿到错的姿态（BOM 件号不变，但图示错）。
   * 件号/颜色数量口径不变，只是把同一件号的两种姿态拆成两行；站姿行的键与排序沿用 bom()，
   * 因此「模型里没有非站姿件」时输出与旧实现逐项相同。
   */
  invRowsOf(filter = () => true) {
    const groups = new Map();
    for (const p of (this.model && this.model.parts) || []) {
      if (!filter(p) || !cat.parts[p.part]) continue;
      const key = poseGeometryKey(p.part, p.color, p.pose);
      const e = groups.get(key) || { part: p.part, color: p.color, pose: p.pose ?? null, key, qty: 0, def: cat.parts[p.part], col: cat.colors?.[String(p.color)] };
      e.qty++; groups.set(key, e);
    }
    return [...groups.values()].sort((a, b) => b.qty - a.qty || String(a.part).localeCompare(String(b.part)) || String(a.pose || '').localeCompare(String(b.pose || '')));
  }

  /** 逐页生成；onPage(html, i, total) 返回 false 时中止 */
  async build({ fade = false } = {}, onPage) {
    const { model, plan } = this, steps = plan.steps, name = model.meta?.name || '未命名模型';
    const subs = [...plan.subs.values()];
    const invRows = this.invRowsOf();
    const INV_PER = 24, invPages = Math.max(1, Math.ceil(invRows.length / INV_PER));
    const mechs = this.mechs;
    const noticePages = bookletNoticePages(this.report);
    const noticeCount = this.report.errors.length + this.report.warnings.length;
    const total = 1 + noticePages.length + steps.length + (mechs.length ? 1 : 0) + invPages;
    let n = 0;
    const emit = async (html) => { await tick(); return onPage(html, n++, total) !== false; };
    const foot = () => `<footer class="pg-foot"><span>${esc(name)}</span><span class="pg-n">${n + 1}</span></footer>`;
    const isMain = (o) => !o.sub;
    const final = { show: () => true };
    const all = this.pose(final);
    const seriesMain = all.clone();
    const seriesSub = new Map(subs.map((s) => [s.id, this.pose({ show: (o) => o.sub === s.id, staged: () => true })]));

    // 封面
    let img = this.url(this.shot(this.pose(final), { W: 1800, H: 1040, pad: 0.04, view: { az: 30, el: 24 }, lw: 2.2 }));
    const nParts = this.objs.length, nMech = mechs.length;
    if (!(await emit(`<article class="page cover"><header class="cv-head"><p class="cv-kicker">拼装图纸</p><h2 class="cv-title">${esc(name)}</h2>${model.meta?.description ? `<p class="cv-desc">${esc(model.meta.description)}</p>` : ''}${noticeCount ? `<p class="cv-notice">本图纸含 ${noticeCount} 条待核查事项，请先阅读下一页。</p>` : ''}</header>
      <div class="p-img"><img src="${img}" alt="${esc(name)} 完整模型"></div>
      <footer class="cv-foot"><div class="cv-stats"><span><b>${nParts}</b>个零件</span><span><b>${steps.length}</b>步</span>${nMech ? `<span><b>${nMech}</b>处可开合</span>` : ''}${subs.length ? `<span><b>${subs.length}</b>个子组件</span>` : ''}</div><span class="cv-brand">brickkit</span></footer></article>`))) return;

    for (const [i, rows] of noticePages.entries()) {
      const notices = rows.map((r) => `<li><b>${r.kind === 'error' ? '错误' : '警告'}${r.continued ? '（续）' : ''}</b><p>${esc(r.msg)}</p></li>`).join('');
      if (!(await emit(`<article class="page validation-page"><header class="pg-title"><h3>校验与待确认事项${noticePages.length > 1 ? ` ${i + 1}/${noticePages.length}` : ''}</h3><p>请对照模型与实物核查</p></header><ul class="book-notices">${notices}</ul>${foot()}</article>`))) return;
    }

    // 每一步
    //
    // 视角策略（任务 B）：先一次性为每一步算出候选视角里可见率最高的那个，再逐页渲染。
    // 只在「本步可见率最高的视角」与「上一页沿用的视角」之间切，且差值 < HYSTERESIS 时沿用
    // 上一页 —— 说明书翻页时镜头不会每页抖一下。没有任何随机量，同样输入必然选出同样的视角。
    const guide = model.meta?.buildMode === 'handheld';
    const stepViews = guide ? steps.map(st=>st.view || VIEW) : this.pickStepViews(steps, {
      showAt: (o, i) => {
        const st = steps[i];
        if (st.sub) return o.sub === st.sub && o.rank <= i;
        return o.rank <= i && (!o.sub || this.attachIdx.get(o.sub) <= i);
      },
      // 「本步新增」= rank === i 的零件。子组件步骤里新增件同样带 o.sub，
      // 所以这里**不能**再用 !o.sub 过滤（否则屋顶/机头这类子组件步的分母恒为 0）。
      newAt: (o, i) => o.rank === i,
    });
    let prevView = null;
    for (const [i, st] of steps.entries()) {
      const cur = (o) => o.rank === i;
      const view = stepViews[i] || VIEW;
      if (guide) {
        const hint = prevView && !steps[i-1].attach && st.sub === steps[i-1].sub ? stepViewHint(prevView,view) : '';
        if (!(await emit(guidePage(this,st,i,guideFrame(plan,i),foot,hint)))) return;
        prevView=view;
        continue;
      }
      let box, arrow = null;
      const liftH = st.attach ? Math.max(6, (seriesSub.get(st.attach).max.y - seriesSub.get(st.attach).min.y) * 1.8) : 0;
      if (st.sub) box = this.pose({ show: (o) => o.sub === st.sub && o.rank <= i, staged: () => true, fade: (o) => fade && !cur(o) });
      else {
        const show = (o) => o.rank <= i && (!o.sub || this.attachIdx.get(o.sub) <= i);
        if (st.attach) {   // 装配步：子组件在最终位置正上方，画箭头
          const fin = this.pose({ show: (o) => o.sub === st.attach });
          const bc = new V3((fin.min.x + fin.max.x) / 2, fin.min.y, (fin.min.z + fin.max.z) / 2);
          arrow = { from: bc.clone().setY(fin.min.y + liftH), to: bc };
        }
        box = this.pose({ show, lift: (o) => (st.attach && o.sub === st.attach ? liftH : 0), fade: (o) => fade && !cur(o) && !(st.attach && o.sub === st.attach) });
      }
      const series = st.sub ? seriesSub.get(st.sub) : seriesMain;
      const canvas = this.shot(box, { series, maxZoom: st.sub ? 1.15 : 1.3, view });
      img = arrow ? this.url(drawArrow(canvas, this.px(arrow.from, ...MAIN), this.px(arrow.to, ...MAIN))) : this.url(canvas);
      // 零件 callout
      let callout;
      if (st.attach) {
        const t = this.subThumb(st.attach);
        callout = `<figure class="ci mod"><div class="mini-frame"><img src="${t.url}" style="--w:${t.studs.toFixed(2)}" alt="子组件 ${esc(plan.subs.get(st.attach).label)}"></div><figcaption>1×</figcaption></figure>`;
      } else {
        const ids = new Set(st.parts);
        callout = this.invRowsOf((p) => ids.has(p.id)).map((r) => {
          // 缩略图带姿态：坐姿件必须画坐姿（否则读者按图示会装成站的）
          const t = this.partThumb(r.part, r.color, r.pose);
          // 长条零件角标：缩略图右上角的 `[N]`（N = 最长边格数，如 3010 → [4]）。
          // 边框用相对定位容器承载，纯内联样式，不改 style.css。
          const len = longPartLength(r.def);
          const badge = len ? lengthBadgeHtml(len) : '';
          const img = `<img src="${t.url}" style="--w:${t.studs.toFixed(2)}" alt="${esc(r.def.zh)} ${esc(colorOf(r.color).zh)}">`;
          return `<figure class="ci"><div class="ci-thumb" style="position:relative;display:block">${img}${badge}</div><figcaption>${r.qty}×</figcaption></figure>`;
        }).join('');
      }
      const unsure = st.parts.map((id) => model.parts.find((p) => p.id === id)).filter((p) => p && (p.status === 'uncertain' || p.status === 'inferred'));
      const flag = unsure.length ? `<p class="p-flag">本步 ${unsure.length} 个零件为推断或存疑，请对照实物确认</p>` : '';
      // 视角切换提示：方位角变化才提示（仰视切换另给「翻转」标识）
      const hint = stepViewHint(prevView, view);
      const underTag = view.under ? '<p class="p-view-flip">↕ 仰视：本步零件装在底面</p>' : '';
      const turnTag = hint ? `<p class="p-view-turn">${esc(hint)}</p>` : '';
      // 视觉引导图标（任务 C）：翻转 / 旋转的**图示**，放在零件框下方。
      // 与文字提示（turnTag / underTag）并存而不是替换——文字说的是「多少度」，图标说的是「怎么转」。
      const maneuver = stepViewManeuver(prevView, view);
      const iconTag = maneuver
        ? `<div class="p-maneuver" data-maneuver="${maneuver.kind}" style="display:flex;align-items:center;gap:.6cqw;align-self:center">`
          + (maneuver.kind === 'flip' ? flipIconSvg(maneuver.text) : rotateIconSvg(maneuver.deg, '旋转模型'))
          + `<span style="font-size:max(12px,1.1cqw);color:#6E6E73;white-space:nowrap">${esc(maneuver.text)}</span></div>`
        : '';
      const viewTag = (turnTag || underTag || iconTag) ? `<div class="p-view">${turnTag}${underTag}${iconTag}</div>` : '';
      const rawTitle = String(st.title ?? '').trim();
      const titleMatch = rawTitle.match(/^第\s*(\d+)\s*步$/);
      const stepSubtitle = (titleMatch && Number(titleMatch[1]) !== i + 1) ? `第 ${i + 1} 步` : rawTitle;
      const head = `<div class="p-head"><div class="p-num"><div class="stepnum">${i + 1}</div>${stepSubtitle ? `<div class="steptitle">${esc(stepSubtitle)}</div>` : ''}</div>${callout ? `<div class="callout">${callout}</div>` : ''}${flag}${viewTag}</div>
        <div class="p-img"><img src="${img}" alt="第 ${i + 1} 步${stepSubtitle ? `：${esc(stepSubtitle)}` : ''}"></div>`;
      let body = head;
      if (st.sub) {
        const sub = plan.subs.get(st.sub), k = sub.steps.indexOf(st.n) + 1;
        body = `<div class="subframe"><div class="sublabel"><span>子组件</span><b>${esc(sub.label)}</b><span class="sub-n">${k} / ${sub.steps.length}</span></div>${head}</div>`;
      }
      if (!(await emit(`<article class="page step${st.sub ? ' is-sub' : ''}${st.attach ? ' is-attach' : ''}${view.under ? ' is-under' : ''}" data-step="${i + 1}" data-az="${view.az}" data-el="${view.el}">${body}${foot()}</article>`))) return;
      prevView = view;
    }

    // 可开合设计
    if (mechs.length) {
      const cards = mechs.map((mm) => {
        const m = mm.m, view = m.type === 'removable' ? { az: 30, el: 40 } : m.type === 'hinge' ? { az: 18, el: 22 } : VIEW;
        const box = this.pose({ show: () => true, mech: { [m.id]: mm.hi } });
        const url = this.url(this.shot(box, { W: 1200, H: 900, pad: 0.06, view, lw: 2.2 }));
        const range = m.type === 'removable' ? '整体取下' : m.type === 'hinge' ? `可转 ${mm.lo}°–${mm.hi}°` : `可滑动 ${mm.lo}–${mm.hi} 格`;
        return `<figure class="mcard"><div class="mimg"><img src="${url}" alt="${esc(m.label || m.id)} 打开状态"></div><figcaption><b>${esc(m.label || m.id)}</b><span>${MECH_ZH[m.type] || m.type} · ${range} · ${m.parts.length} 个零件</span></figcaption></figure>`;
      }).join('');
      if (!(await emit(`<article class="page mech"><header class="pg-title"><h3>可开合设计</h3><p>${guide ? '各机关的数字演示位置' : '按照片里的打开状态还原'}</p></header><div class="mech-grid n${Math.min(mechs.length, 3)}">${cards}</div>${foot()}</article>`))) return;
    }

    // 零件清单
    const totalQty = invRows.reduce((a, r) => a + r.qty, 0);
    for (let k = 0; k < invPages; k++) {
      const cells = invRows.slice(k * INV_PER, (k + 1) * INV_PER).map((r) => {
        const t = this.partThumb(r.part, r.color, r.pose);
        // 坐姿行在件号后标注姿态，避免与同件号的站姿行混淆（件号与数量口径不变）
        const poseTag = r.pose && poseGeometryKey(r.part, r.color, r.pose) !== `${r.part}|${r.color}`
          ? ` · <span class="inv-pose">${esc(String(r.pose))}</span>` : '';
        return `<figure class="inv"><div class="inv-img"><img src="${t.url}" style="--w:${t.studs.toFixed(2)}" alt="${esc(r.def.zh)}"></div><figcaption><b>${r.qty}×</b><span>${esc(r.part)}${poseTag}</span><span class="inv-c">${esc(r.def.zh)} · ${esc(colorOf(r.color).zh)}</span></figcaption></figure>`;
      }).join('');
      if (!(await emit(`<article class="page inv-page"><header class="pg-title"><h3>零件清单${invPages > 1 ? ` ${k + 1}/${invPages}` : ''}</h3><p>共 ${totalQty} 个零件 · ${invRows.length} 种</p></header><div class="inv-grid">${cells}</div>${foot()}</article>`))) return;
    }
    this.pose(final);
  }
}

function drawArrow(src, from, to) {   // 竖直箭头：在子组件和主体之间的空隙里，从上往下指向安装位置
  const c = document.createElement('canvas'); c.width = src.width; c.height = src.height;
  const g = c.getContext('2d'); g.drawImage(src, 0, 0);
  const x = Math.round(to[0]), y0 = Math.max(0, Math.round(from[1])), y1 = Math.min(c.height - 1, Math.round(to[1]));
  const col = g.getImageData(x, 0, 1, c.height).data, opaque = (y) => col[y * 4 + 3] > 24;
  let top = -1;
  for (let y = y0; y <= y1; y++) if (!opaque(y)) { top = y; break; }            // 子组件下沿
  if (top < 0 || y1 - top < 70) return c;
  const a = top + 16, b = y1 - 4, sw = 9, hw = 26, hl = Math.min(42, (b - a) * 0.5);   // 箭头尖 = 子组件中心落下的位置
  g.beginPath();
  [[x - sw, a], [x + sw, a], [x + sw, b - hl], [x + hw, b - hl], [x, b], [x - hw, b - hl], [x - sw, b - hl]].forEach(([px, py], i) => (i ? g.lineTo(px, py) : g.moveTo(px, py)));
  g.closePath(); g.lineJoin = 'round'; g.lineWidth = 8; g.strokeStyle = '#FFFFFF'; g.stroke(); g.fillStyle = '#0071E3'; g.fill();
  return c;
}
