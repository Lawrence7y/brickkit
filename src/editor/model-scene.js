// 共享模型场景：零件对象、材质、步骤/爆炸/模块/关节的视觉计算。
//
// 从旧查看器 main.js 抽出，改动只有三处（其余逐行保持，保证 diff 与 CLI 渲染一致）：
//   1. 材质工厂导出给工作台复用（涂色/灰模/预览共用同一缓存，避免两套颜色）；
//   2. 帧更新从模块级闭包改为实例方法，好让工作台与展示区共用同一个场景；
//   3. 隐藏件与「loose 暂放」标记进入可见性计算（工作台新增语义）。
//
// 铁律：这里只算**渲染**，不写模型。任何坐标变化都必须先经 document 的事务。

import * as THREE from 'three';
import {
  validate, bom, stepPlan, partModule, moduleChain, PLATE,
} from '../core/core.js';
import { buildPartToRestMap } from '../core/geom/angled-subassembly.js';
import { initialJointValue } from '../core/mechanism-pose.js';
import { cat, colorOf, luminance, partGeometry, baseMatrix, mechMatrix, mechRange } from '../viewer/geom.js';
import { advanceJoint } from './joint-timing.js';
import { orderJointsTopDown } from './motion-check.js';
import { ldrawLocalGeometry } from '../viewer/ldraw-geom.js';
import { partDisplayGeometry } from './display-geometry.js';
import { resolvePoseGeometry, isPosedInstance } from '../viewer/pose-geometry.js';
import { partSeparationDirection, multidirExplodeOffsets } from '../viewer/assembly-offsets.js';

const V3 = THREE.Vector3;

// ------------------------------------------------------------------ X-Ray 力学透视级别色
export const XRAY_LEVEL_COLOR = { 3: 0xff0055, 2: 0xff2d20, 1: 0xff9500, 0: 0x7a8aa0 };
export const xrayEdgeMats = {
  0: new THREE.LineBasicMaterial({ color: XRAY_LEVEL_COLOR[0] }),
  1: new THREE.LineBasicMaterial({ color: XRAY_LEVEL_COLOR[1] }),
  2: new THREE.LineBasicMaterial({ color: XRAY_LEVEL_COLOR[2] }),
  3: new THREE.LineBasicMaterial({ color: XRAY_LEVEL_COLOR[3] }),
};

// ------------------------------------------------------------------ 材质
const matCache = new Map();
export function mats(code) {
  if (matCache.has(code)) return matCache.get(code);
  const c = colorOf(code), alpha = c.alpha ?? 1, col = new THREE.Color(c.hex), l = luminance(col);
  const solid = new THREE.MeshPhysicalMaterial({
    color: col, roughness: alpha < 1 ? 0.04 : 0.22, metalness: 0,
    ior: 1.48, reflectivity: 0.6,
    clearcoat: alpha < 1 ? 0 : 0.56, clearcoatRoughness: 0.16,
    sheen: alpha < 1 ? 0 : 0.08, sheenRoughness: 0.45, sheenColor: new THREE.Color(0xffffff),
    envMapIntensity: 0.9,
    transparent: alpha < 1, opacity: alpha, depthWrite: alpha >= 1,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    side: THREE.DoubleSide,
  });
  const faded = new THREE.MeshStandardMaterial({ color: col, roughness: 0.5, transparent: true, opacity: 0.14, depthWrite: false });
  const ghost = new THREE.MeshStandardMaterial({ color: col, roughness: 0.35, metalness: 0, transparent: true, opacity: 0.16, depthWrite: false, side: THREE.FrontSide });
  const baseEdgeOpacity = l < 0.03 ? 0.5 : 0.42;
  const displayEdgeOpacity = l < 0.03 ? 0.22 : 0.12;
  const edge = new THREE.LineBasicMaterial({
    color: l < 0.03 ? 0x9a9aa0 : col.clone().multiplyScalar(0.45),
    transparent: true, opacity: baseEdgeOpacity,
  });
  const ghostEdge = new THREE.LineBasicMaterial({
    color: l < 0.03 ? 0x8a8a90 : col.clone().multiplyScalar(0.5),
    transparent: true, opacity: 0.28,
  });
  const m = { solid, faded, ghost, edge, ghostEdge, alpha, baseEdgeOpacity, displayEdgeOpacity };
  matCache.set(code, m);
  return m;
}
export const glassMat = new THREE.MeshPhysicalMaterial({ color: 0xbfd4e0, roughness: 0.04, ior: 1.52, clearcoat: 0.6, clearcoatRoughness: 0.1, transparent: true, opacity: 0.7 });
/**
 * 选中/悬停/状态轮廓材质。
 *
 * v3 主题下选中轮廓改用**低饱和暖棕**（与界面强调色同源），而不是旧的亮蓝：
 * 亮蓝在暖白底 + 暖色零件上显得突兀，且与网格 Z 轴（蓝）撞色，
 * 用户难以区分「这是选中」还是「这是坐标轴」。
 * 悬停单独一档更浅的暖棕，保证**悬停弱于选中**（补充规范 §三：二者不可混淆）。
 */
export const edgeMats = {
  accent: new THREE.LineBasicMaterial({ color: 0x9C573B }),
  /** 悬停轮廓：同色系更浅，视觉强度低于选中。 */
  hover: new THREE.LineBasicMaterial({ color: 0xC08B6E }),
  inferred: new THREE.LineBasicMaterial({ color: 0xb77915 }),
  uncertain: new THREE.LineBasicMaterial({ color: 0xd34444 }),
  faded: new THREE.LineBasicMaterial({ color: 0x8e8e93, transparent: true, opacity: 0.1 }),
};

const ease = (t) => 1 - Math.pow(1 - t, 3);

/**
 * @param {object} opts {
 *   scene, root,   // root 是承载零件组的 THREE.Group
 *   ldrawGeom,     // window.__LDRAW_GEOM__ 或 null
 *   geomOn,        // 是否使用 LDraw 烘焙几何
 *   reduceMotion,  // () => boolean
 *   onDirty,       // 需要重绘时回调
 * }
 */
export function createModelScene({ scene, root, ldrawGeom = null, geomOn = false, enableShadows = false, reduceMotion = () => false, onDirty = () => {}, onStepChange = null }) {
  const S = {
    model: null, plan: null, objs: [], byId: new Map(), steps: [], stepIdx: 0,
    attachIdx: new Map(), mechs: [], explode: { cur: 0, target: 0 }, emode: 'layer',
    opts: { highlight: true, fade: false, status: false }, sel: null, selSet: new Set(), hiModule: null, isolateId: null,
    playing: null, report: null, center: new V3(), size: new V3(), layerGap: 1, hasModules: false,
    fitKey: 'main', dirty: true, mode: '3d', book: null, bookDirty: true,
    xray: false,
    cutaway: false,
    xrayStat: { total: 0, counts: { 0: 0, 1: 0, 2: 0, 3: 0 }, maxLevel: -1, ms: 0 },
    xrayByPart: new Map(),
    xrayEntries: [],
    auditReport: null,
    auditModel: null,
    /**
     * 几何来源计数。`via` 细分到「哪条分支」，这样「--geom param 到底有没有改变渲染」
     * 可以用运行时 API 直接证伪，而不是靠像素差猜（第七次审查指出我此前正是靠猜）。
     *   embedded     : ① 直接吃 window.__LDRAW_GEOM__ 的内嵌烘焙
     *   displayReal  : ② partDisplayGeometry 返回 real（精选包/内嵌）
     *   displayParam : ③ partDisplayGeometry 返回 param（含 forceParam 强制）
     *   directParam  : ④ 绕过 partDisplayGeometry，直接 partGeometry（geomEnabled=false 时）
     */
    geomStat: { ldraw: 0, fallback: 0, fallbackKeys: new Set(), via: { embedded: 0, displayReal: 0, displayParam: 0, directParam: 0 } },
    hidden: new Set(),
  };
  let geomEnabled = geomOn;
  let displayStyle = false;

  function geomFor(p, stat = S.geomStat) {
    if (geomEnabled && ldrawGeom && ldrawGeom.data) {
      if (isPosedInstance(p)) {
        const r = resolvePoseGeometry(p, {
          data: ldrawGeom.data,
          build: (key, baked) => ldrawLocalGeometry(key, baked, p.color),
        });
        const geo = r && (r.geometry || r.geo);
        if (r && r.ok && geo) {
          stat.ldraw += 1;
          stat.via.embedded += 1;
          return geo;
        }
        if (!stat.poseMissing) stat.poseMissing = 0;
        stat.poseMissing += 1;
        return null;
      }
      const key = `${p.part}|${p.color}`;
      const baked = ldrawGeom.data[key] || ldrawGeom.data[`${p.part}|16`] || ldrawGeom.data[p.part];
      const g = baked && ldrawLocalGeometry(key, baked, p.color);
      if (g) { stat.ldraw += 1; stat.via.embedded += 1; return g; }
    }
    /**
     * 没有内嵌烘焙时，走统一显示几何入口：精选真实几何包（官方 .dat）→ 参数化兜底。
     *
     * 旧实现直接 `partGeometry`，于是默认示例（cottage 75 件里 3001/3020/3023 等）
     * 全是实心方块 + 凸点：用户点「旋转查看底面」看到的是平面，以为几何没做。
     * 现在这些件有真实管腔/筋；包里没有的件仍回退参数化，并由 UI 标「真实几何缺失」。
     */
    if (geomEnabled) {
      const d = partDisplayGeometry(p.part, { color: p.color });
      if (d && d.main) {
        if (d.real) { stat.ldraw += 1; stat.via.displayReal += 1; }
        else { stat.fallback += 1; stat.via.displayParam += 1; stat.fallbackKeys.add(`${p.part}|${p.color}`); }
        return d;
      }
    }
    stat.fallback += 1;
    stat.via.directParam += 1;
    stat.fallbackKeys.add(`${p.part}|${p.color}`);
    console.warn(`[geom] LDraw 几何不可用，回退参数化：${p.part}|${p.color}`);
    return partGeometry(p.part, { color: p.color });
  }

  function setGeomEnabled(on) {
    geomEnabled = Boolean(on);
    if (S.model) load(S.model, { keepCamera: true });
  }
  const geomOn_ = () => geomEnabled;

  /**
   * @param {object} model
   * @param {object} [opts]
   * @param {boolean} [opts.keepView]
   * @param {Map<string,number>|null} [opts.keepCur]
   *   重建后让 `cur`（渲染起始姿态）保持在这些值上，`target` 用模型里的新值。
   *   这是「开合连续动画」的关键：提交一次关节命令会重建整个场景，若 cur 与 target
   *   都直接设成终值，动画在启动的同一帧就结束了——审阅方复现的正是这一现象
   *   （点击后 cur/target 立刻 0→95，之后 10 个 rAF 全停在 95）。
   */
  /**
   * 建场景。
   *
   * `budget`（可选）：**分批构建**。传 `{ maxParts, resumeFrom }` 时只建前 N 件零件，
   * 返回 `{ done:false, nextIndex, built }`，调用方在让出主线程后带 `resumeFrom` 再调一次。
   * 全部零件建完后走同一段收尾（bbox / 模块 / 关节 / 爆炸），所以分批与一次性结果**一致**。
   *
   * 为什么需要它：首屏 ~2.6s 的 `DOMContentLoaded` 主要花在这里（逐件 `partGeometry`
   * 建几何 + 合并 + 法线）。一次建完意味着浏览器在这 2.6s 里无法绘制任何东西，
   * 用户看到白屏。分批后每批之间可以让出，界面外壳先出现。
   *
   * @returns {object} `S`（一次性）或 `{ done, nextIndex, built }`（分批未完成）
   */
  function load(model, { keepView = true, keepCur = null, budget = null } = {}) {
    const resumeFrom = budget?.resumeFrom || 0;
    const first = resumeFrom === 0;
    if (first) {
      for (const o of S.objs) root.remove(o.group);
      S.model = model; S.objs = []; S.byId.clear(); S.sel = null; S.selSet = new Set(); S.hiModule = null; S.hidden.clear();
      S.geomStat = { ldraw: 0, fallback: 0, fallbackKeys: new Set(), via: { embedded: 0, displayReal: 0, displayParam: 0, directParam: 0 } };
      S.report = validate(model, cat);
      S.plan = stepPlan(model);
      S.steps = S.plan.steps.length ? S.plan.steps : [{ n: 1, title: '', parts: [], attach: null, sub: null }];
      S._loadIdx = new Map(S.steps.map((s, i) => [s.n, i]));
      S.attachIdx = new Map([...S.plan.subs.values()].map((s) => [s.id, S._loadIdx.get(s.attachStep)]));
      S._partMap = new Map((model.parts || []).map((p) => [p.id, p]));
      S._subRestMap = buildPartToRestMap({ subassemblies: model?.subassemblies });
      S._subRestTmp = new THREE.Matrix4();
      // 分批时的累计包围盒：每批都要把已有零件的 bbox 并进来
      S._loadBB = new THREE.Box3();
      S._loadTmp = new THREE.Box3();
    }
    const idx = S._loadIdx;
    const bb = S._loadBB, tmp = S._loadTmp;
    const partMap = S._partMap || new Map((model.parts || []).map((p) => [p.id, p]));

    const parts = model.parts || [];
    const limit = budget ? Math.min(parts.length, resumeFrom + Math.max(1, budget.maxParts | 0)) : parts.length;
    for (let i = resumeFrom; i < limit; i++) {
      const p = parts[i];
      const def = cat.parts[p.part];
      if (!def || !Array.isArray(p.at) || p.at.length !== 3) continue;
      const g = geomFor(p), m = mats(p.color);
      const group = new THREE.Group();
      group.matrixAutoUpdate = false;
      const mesh = new THREE.Mesh(g.main, m.solid);
      mesh.userData.id = p.id;
      if (enableShadows) {
        mesh.castShadow = m.alpha >= 1;
        mesh.receiveShadow = true;
      }
      /**
       * `g.edges` 可能为 null：面数超过阈值的件（大底板、大轮子）按规模省略了边线几何，
       * 见 `geom.partGeometry` 里 `EDGE_TRI_LIMIT` 的注释。
       * 这里必须跳过而不是无条件 `new LineSegments(null, ...)`——那会在 Three.js 内部
       * 访问 geometry.attributes 时抛错，整块舞台会空白。
       */
      const edges = g.edges ? new THREE.LineSegments(g.edges, m.edge) : null;
      group.add(mesh);
      if (edges) group.add(edges);
      const meshes = [mesh];
      if (g.glass) {
        const gm = new THREE.Mesh(g.glass, glassMat);
        gm.userData.id = p.id;
        if (enableShadows) gm.receiveShadow = true;
        group.add(gm);
        meshes.push(gm);
      }
      const base = baseMatrix(p, def);
      if (g.fromLdraw && p.part === '63868' && p.connectorFrame === 'ldraw') {
        // The official part is long in X, while the catalog places its clip on +Z.
        base.multiply(new THREE.Matrix4().makeRotationY(-Math.PI / 2));
      }
      const subSpec = S._subRestMap?.get(p.id);
      if (subSpec) base.premultiply(mechMatrix(subSpec, subSpec.restAngle, S._subRestTmp));
      const extras = (g.extras || []).map((ex) => {
        const em = mats(ex.code);
        const emesh = new THREE.Mesh(ex.geo, em.solid);
        if (enableShadows) {
          emesh.castShadow = em.alpha >= 1;
          emesh.receiveShadow = true;
        }
        return { mesh: emesh, code: ex.code };
      });
      for (const e of extras) { e.mesh.userData.id = p.id; group.add(e.mesh); meshes.push(e.mesh); }
      const dropDirVec = new V3(...partSeparationDirection(p, cat, partMap));
      const o = {
        p, def, group, mesh, edges, meshes, extras, base, localBox: g.main.boundingBox,
        rank: idx.get(p.step) ?? 0, sub: S.plan.partSub.get(p.id) || null, module: partModule(p),
        layer: p.at[1], layerRank: 0, mechs: [], drop: 1, dropH: 2.6, dropDir: dropDirVec, initialDropDir: dropDirVec, staged: false,
        off: new V3(), offTarget: new V3(), modOff: new V3(), stageOff: new V3(), moveOff: new V3(),
        motionActive: false, motionMat: new THREE.Matrix4(),
      };
      bb.union(tmp.copy(o.localBox).applyMatrix4(base));
      S.objs.push(o); S.byId.set(p.id, o); root.add(group);
    }
    // 分批且还没建完：返回续点，收尾留给最后一次调用
    if (budget && limit < parts.length) {
      return { done: false, nextIndex: limit, built: S.objs.length, total: parts.length };
    }
    if (bb.isEmpty()) bb.set(new V3(0, 0, 0), new V3(1, 1, 1));
    bb.getCenter(S.center); bb.getSize(S.size);
    root.position.set(-S.center.x, 0, -S.center.z);
    const subMin = new Map();
    for (const o of S.objs) if (o.sub) subMin.set(o.sub, Math.min(subMin.get(o.sub) ?? Infinity, o.layer));
    for (const o of S.objs) if (o.sub) o.stageOff.set(0, -subMin.get(o.sub) * PLATE, 0);
    const bucketLayer = (y) => Math.round(y * 2) / 2;
    const layers = [...new Set(S.objs.map((o) => bucketLayer(o.layer)))].sort((a, b) => a - b);
    for (const o of S.objs) o.layerRank = layers.indexOf(bucketLayer(o.layer));
    S.layerGap = Math.max(0.42, Math.min(0.72, (S.size.y * 1.05) / Math.max(1, layers.length - 1)));
    computeModuleOffsets();
    // 关节顺序必须与 motion-check 的判定顺序**同源**：按 parent 拓扑父→子，
    // 不按 mechanisms 数组下标。否则两段 mechanisms 一对调，判定和显示就各按一套顺序合成
    //（子代理 A 实测末端位姿差 2.03 格，并能绕过障碍碰撞）。
    // 重复关节 id：只保留**第一条**参与渲染。
    //
    // 两条同 id 记录若都挂到同一批零件上，compose 会把两段变换叠加（25° 渲染成 50°），
    // 而 motion-check 的 Map 只看到一条（API 报 25°）——屏幕与数据永久分叉。
    // 这里丢弃后来的记录，让「屏幕上的姿态 = API/模型里的姿态」始终成立；
    // 该关节本身由 inspectJoint 判 dup-joint-id 锁定（面板显示原因、任何请求被拒），
    // 所以丢弃渲染不会让人误以为它能用。
    const mechSeenIds = new Set();
    S.mechs = orderJointsTopDown((model.mechanisms || []).filter((m) => m.parts && m.parts.length)).map((m) => {
      const dup = mechSeenIds.has(m.id);
      if (!dup) mechSeenIds.add(m.id);
      const [lo, hi] = mechRange(m);
      // 载入时把 pose 夹到 range：模型是不可信输入，越界 pose（例如 range ±90 却写了 1000）
      // 若原样显示，会和「拒绝后显示的夹值」永久分叉——屏幕停在 90，导出文件仍写 1000，
      // 而这个关节之后任何请求都会从 1000 出发去查路径，必然立刻撞（子代理 A 实测）。
      // 取值口径统一走 core/mechanism-pose：pose > default > restAngle > range 下界，
      // 只有 restAngle 的铰链必须显示在静态校验角上（细节见该模块文件头）。
      const raw = initialJointValue(m);
      const v = Math.min(hi, Math.max(lo, Number.isFinite(raw) ? raw : lo));
      // keepCur：保留「提交前的显示姿态」作为动画起点。只有渲染该用旧 cur，
      // target 仍是新值，于是 frameUpdate 会把旧姿态平滑推到新姿态。
      const from = keepCur && keepCur.has(m.id) && Number.isFinite(keepCur.get(m.id))
        ? Math.min(hi, Math.max(lo, keepCur.get(m.id))) : v;
      const mm = { m, lo, hi, cur: from, target: v, clampedFrom: v === raw ? null : raw, duplicate: dup };
      // 重复记录不参与渲染（见上），但仍要出现在 mechs 里，接口/面板才能报告这条 id 的状态
      if (!dup) for (const id of m.parts) S.byId.get(id)?.mechs.push(mm);
      return mm;
    });
    if (!S.hasModules && S.emode === 'module') S.emode = 'layer';
    S.stepIdx = S.steps.length - 1; S.fitKey = 'main';
    for (const o of S.objs) {
      o.drop = 1;
      compose(o, o.group.matrix, false);
      o.group.matrixWorldNeedsUpdate = true;
    }
    computeExplodeTargets(true);
    refreshLook();
    S.bookDirty = true;
    if (typeof window !== 'undefined') {
      window.__geomStat = {
        geom: geomEnabled && (ldrawGeom || S.geomStat.ldraw > 0) ? 'ldraw' : 'param',
        ldraw: S.geomStat.ldraw,
        fallback: S.geomStat.fallback,
        fallbackKeys: [...S.geomStat.fallbackKeys],
        notes: ldrawGeom?.notes || [],
        noDat: ldrawGeom?.noDat || [],
      };
    }
    onDirty();
    return S;
  }

  function computeModuleOffsets() {
    const mods = S.plan.mods, own = new Map(), stat = new Map();
    const byId = new Map((S.model?.parts || []).map((p) => [p.id, p]));
    const upVecs = { '+x': [1, 0, 0], '-x': [-1, 0, 0], '+y': [0, 1, 0], '-y': [0, -1, 0], '+z': [0, 0, 1], '-z': [0, 0, -1] };
    const _modBox = new THREE.Box3();
    const partCenter = (o) => {
      const box = _modBox.copy(o.localBox).applyMatrix4(o.base);
      return box.isEmpty() ? new V3(o.base.elements[12], o.base.elements[13], o.base.elements[14]) : box.getCenter(new V3());
    };
    const rootObj = S.objs.find((o) => !o.p.snap?.on && !o.p.mount) || S.objs[0];
    const bodyCenter = rootObj ? partCenter(rootObj) : S.center;
    const bodyCx = bodyCenter.x, bodyCz = bodyCenter.z;
    for (const o of S.objs) if (o.module) {
      const s = stat.get(o.module) || { min: Infinity, x: 0, z: 0, n: 0, ups: {} };
      const c = partCenter(o);
      const u = o.p.up || '+y';
      s.min = Math.min(s.min, o.layer); s.x += c.x; s.z += c.z; s.n += 1;
      s.ups[u] = (s.ups[u] || 0) + 1;
      stat.set(o.module, s);
    }
    const ids = [...new Set([...mods.keys(), ...stat.keys()])];
    const auto = ids.filter((id) => !mods.get(id)?.explode && !mods.get(id)?.parent)
      .sort((a, b) => (stat.get(a)?.min ?? 0) - (stat.get(b)?.min ?? 0));
    const gap = Math.max(0.9, S.layerGap);
    let vertIdx = 0;
    auto.forEach((id) => {
      const s = stat.get(id);
      const ups = s ? Object.entries(s.ups).sort((a, b) => b[1] - a[1]) : [];
      const domUp = ups[0]?.[0] || '+y';
      if (domUp === '+x' || domUp === '-x' || domUp === '+z' || domUp === '-z') {
        const uv = upVecs[domUp];
        const dist = Math.max(2.6, (Math.abs(uv[0]) > 0.5 ? S.size.x : S.size.z) * 0.28);
        own.set(id, new V3(uv[0] * dist, gap * 0.25, uv[2] * dist));
      } else {
        vertIdx++;
        const mx = s ? s.x / s.n : bodyCx, mz = s ? s.z / s.n : bodyCz;
        own.set(id, new V3((mx - bodyCx) * 0.55, vertIdx * gap * 2.1, (mz - bodyCz) * 0.35));
      }
    });
    for (const [id, m] of mods) if (Array.isArray(m.explode)) own.set(id, new V3(m.explode[0], m.explode[1] * PLATE, m.explode[2]));
    S.hasModules = stat.size > 0;
    const isWheel = (o) => o.p.part === '11208' || o.p.part === '11209' || /(rim|tyre|tire|wheel|轮毂|轮辋|轮胎)/i.test(`${o.def?.name || ''} ${o.def?.zh || ''}`);
    const memo = new Map(), visiting = new Set();
    const baseStructOff = (o) => {
      if (memo.has(o.p.id)) return memo.get(o.p.id);
      if (visiting.has(o.p.id)) return new V3();
      visiting.add(o.p.id);
      let res;
      if (o.module) {
        const off = new V3();
        for (const k of moduleChain(mods, o.module)) if (own.has(k)) off.add(own.get(k));
        res = off;
      } else if (!S.hasModules) {
        res = new V3();
      } else {
        const pid = o.p.snap?.on || o.p.mount;
        const pObj = pid ? S.byId.get(pid) : null;
        if (isWheel(o)) {
          const dir = partSeparationDirection(o.p, cat, byId);
          const pOff = pObj ? baseStructOff(pObj) : new V3();
          const isTyre = o.p.part === '11209' || /(tyre|tire|轮胎)/i.test(`${o.def?.name || ''} ${o.def?.zh || ''}`);
          const step = isTyre ? gap * 2.85 : gap * 2.35;
          res = pOff.clone().add(new V3(dir[0] * step, dir[1] * step, dir[2] * step));
        } else if (!pid) {
          if (o !== rootObj) {
            const c = partCenter(o);
            const rdx = c.x - bodyCx, rdz = c.z - bodyCz;
            const push = gap * 4.8;
            if (Math.abs(rdz) >= Math.abs(rdx) && Math.abs(rdz) > 2.0) res = new V3(0, 0, Math.sign(rdz) * push);
            else if (Math.abs(rdx) > 2.0) res = new V3(Math.sign(rdx) * push, 0, 0);
            else res = new V3();
          } else {
            res = new V3();
          }
        } else if (pObj && !pObj.p.snap?.on && !pObj.p.mount && pObj !== rootObj) {
          res = baseStructOff(pObj).clone().add(new V3(0, gap * 1.65, 0));
        } else if (o.def?.kind === 'minifig' || String(o.p.id).startsWith('minifig')) {
          res = new V3(0, gap * 2.5, 0);
        } else if (o.p.snap?.under) {
          res = new V3(0, -gap * 1.4, 0);
        } else {
          const c = partCenter(o);
          const dz = c.z - bodyCz;
          if (o.layer >= 6.5 && (o.p.up || '+y') === '+y') {
            const latZ = Math.abs(dz) > 1.2 ? Math.sign(dz) * 0.75 : 0;
            res = new V3(0, gap * 4.2, latZ);
          } else if (Math.abs(dz) > 0.65 && o.layer >= 0.5) {
            res = new V3(0, gap * 0.55, Math.sign(dz) * 1.75);
          } else {
            res = new V3(0, o.layer >= 2.5 ? gap * 0.9 : 0, 0);
          }
        }
      }
      visiting.delete(o.p.id);
      memo.set(o.p.id, res);
      return res;
    };
    for (const o of S.objs) o.modOff.copy(baseStructOff(o));
  }

  function moduleTree() {
    const mods = S.plan.mods;
    const ids = [...new Set([...mods.keys(), ...S.objs.map((o) => o.module).filter(Boolean)])];
    const out = [];
    const walk = (id, d) => {
      out.push({
        id, d, m: mods.get(id) || { id },
        n: S.objs.filter((o) => o.module && moduleChain(mods, o.module).includes(id)).length,
      });
      for (const c of ids.filter((k) => mods.get(k)?.parent === id)) walk(c, d + 1);
    };
    for (const id of ids.filter((k) => !mods.get(k)?.parent || !mods.has(mods.get(k).parent))) walk(id, 0);
    return out;
  }

  // ------------------------------------------------------------------ 姿态
  const _T = new THREE.Matrix4(), _MM = new THREE.Matrix4(), _v = new V3();
  /**
   * 关节姿态合成：world = M_parent · M_child · … · base。
   *
   * 为什么要**逆序**作用：o.mechs 按模型声明顺序（父在前、子在后）。
   * 要在世界坐标里叠加，矩阵必须从最内层（子关节）开始往外套，最后才是父关节；
   * 否则子关节绕的是「静止坐标系里的轴」，父关节一转，子关节的轴就跟着错位。
   *
   * 这不是理论挑刺：用 workbench-two-stage 实测，父关节 60° + 子关节 40° 时，
   * 正序合成把末端夹口从它的把柄上甩开 4.42 格；逆序合成后偏差 0.0000 格。
   */
  /**
   * 该零件在给定目标姿态下的整件矩阵（不含 root 位移）。
   *
   * 别名陷阱（已修）：`mechMatrix(m, v, out)` 的默认输出是共享的 `_MM`，
   * 而调用方可能把 `_MM` 同时当作 `compose` 的 `out`（contextFit 就是这么做的）。
   * 那时 `out.premultiply(mechMatrix(..., _MM))` 变成 `_MM.premultiply(_MM)`——矩阵自乘，
   * 平移分量翻倍。表现为「适合模型/重置视角取景只框住前两个零件」：
   * 有关节的零件全被搬到两倍远处，三级链条末端落到屏幕外（实测 p005 投影 x=-513）。
   * 这里给 mechMatrix 一个**独立**的临时矩阵，杜绝别名。
   */
  const _mechTmp = new THREE.Matrix4();
  function compose(o, out, target, staged = o.staged) {
    out.copy(o.base);
    for (let i = o.mechs.length - 1; i >= 0; i--) {
      const mm = o.mechs[i];
      out.premultiply(mechMatrix(mm.m, target ? mm.target : mm.cur, _mechTmp, o.p.id));
    }
    _v.copy(target ? o.offTarget : o.off);
    if (staged) _v.add(o.stageOff);
    // 移动预览偏移只作用于屏幕表现：目标是取景/打印用的真实位姿，不能把预览位移算进去。
    if (!target) _v.add(o.moveOff);
    if (!target) {
      const dist = (1 - ease(o.drop)) * o.dropH;
      if (o.dropDir) _v.addScaledVector(o.dropDir, dist);
      else _v.y += dist;
    }
    out.premultiply(_T.makeTranslation(_v.x, _v.y, _v.z));
    if (!target && o.motionActive && o.motionMat) out.premultiply(o.motionMat);
    return out;
  }

  function contextFit() {
    const st = S.steps[S.stepIdx];
    const set = st?.sub ? S.objs.filter((o) => o.sub === st.sub) : S.objs;
    const box = new THREE.Box3(), tmp = new THREE.Box3();
    for (const o of set) if (!S.hidden.has(o.p.id)) box.union(tmp.copy(o.localBox).applyMatrix4(compose(o, _MM, true, !!st?.sub)));
    if (box.isEmpty()) box.set(new V3(-1, 0, -1), new V3(1, 1, 1));
    else box.translate(root.position);
    return { box, target: box.getCenter(new V3()) };
  }

  function computeExplodeTargets(snap) {
    const f = S.explode.target;
    const layerOffsets = S.emode === 'layer'
      ? multidirExplodeOffsets(S.model, cat, S.objs, S.layerGap, S.center)
      : null;
    for (const o of S.objs) {
      if (S.emode === 'layer') {
        const off = layerOffsets ? layerOffsets.get(o.p.id) : [0, S.layerGap * o.layerRank, 0];
        o.offTarget.set(...off).multiplyScalar(f);
      } else {
        o.offTarget.copy(o.modOff).multiplyScalar(f);
      }
      if (snap) o.off.copy(o.offTarget);
    }
    onDirty();
  }

  function moduleSet(id) {
    const mods = S.plan.mods;
    return new Set(S.objs.map((o) => o.module).filter((m) => m && moduleChain(mods, m).includes(id)));
  }

  function refreshLook() {
    const st = S.steps[S.stepIdx], i = S.stepIdx, isLast = i === S.steps.length - 1;
    const hi = S.hiModule ? moduleSet(S.hiModule) : null;
    for (const o of S.objs) {
      const vis = st.sub ? o.sub === st.sub && o.rank <= i : o.rank <= i && (!o.sub || (S.attachIdx.get(o.sub) ?? 0) <= i);
      o.group.visible = vis && !S.hidden.has(o.p.id);
      o.staged = !!(o.sub && i < (S.attachIdx.get(o.sub) ?? -1));
      const m = mats(o.p.color);
      if (m.edge && typeof m.displayEdgeOpacity === 'number') {
        m.edge.opacity = displayStyle ? m.displayEdgeOpacity : m.baseEdgeOpacity;
      }
      const current = o.rank === i || (st.attach && o.sub === st.attach);
      const isSelected = o.p.id === S.sel || S.selSet?.has(o.p.id);
      const isFocused = isSelected || Boolean(hi && hi.has(o.module)) || Boolean(S.isolateId && o.p.id === S.isolateId);
      const dim = (S.opts.fade && !current && !isLast) || (hi && !hi.has(o.module)) || (S.isolateId && o.p.id !== S.isolateId);
      const issue = vis && S.xray ? S.xrayByPart.get(o.p.id) : null;
      const inCutaway = Boolean(S.cutaway && !S.xray);

      if (inCutaway) {
        o.mesh.material = isFocused ? m.solid : m.ghost;
        if (enableShadows) o.mesh.castShadow = isFocused && m.alpha >= 1;
      } else {
        o.mesh.material = S.xray ? (issue ? m.solid : m.faded) : dim ? m.faded : m.solid;
        if (enableShadows) o.mesh.castShadow = m.alpha >= 1;
      }
      for (const ex of o.extras) {
        const em = mats(ex.code);
        if (inCutaway) {
          ex.mesh.material = isFocused ? em.solid : em.ghost;
          if (enableShadows) ex.mesh.castShadow = isFocused && em.alpha >= 1;
        } else {
          const ghost = S.xray ? !issue : dim;
          ex.mesh.material = ghost ? em.faded : em.solid;
          if (enableShadows) ex.mesh.castShadow = em.alpha >= 1;
        }
      }
      let e = inCutaway ? (isFocused ? edgeMats.accent : m.ghostEdge) : (dim ? edgeMats.faded : m.edge);
      if (!inCutaway && S.opts.highlight && current && !isLast) e = edgeMats.accent;
      if (!inCutaway && S.opts.status && (o.p.status === 'inferred' || o.p.status === 'uncertain')) e = edgeMats[o.p.status];
      if (S.xray) e = issue ? xrayEdgeMats[issue.level] : edgeMats.faded;
      if (isSelected) e = edgeMats.accent;
      if (o.edges) o.edges.material = e;

      if (!o.group.visible) continue;
    }
    onDirty();
  }

  function goStep(i) {
    i = Math.max(0, Math.min(S.steps.length - 1, i));
    const before = S.stepIdx;
    const forward = i === before + 1;
    S.stepIdx = i;
    const st = S.steps[i];
    for (const o of S.objs) {
      const attaching = st.attach && o.sub === st.attach;
      const current = o.rank === i || attaching;
      o.drop = current && forward ? 0 : 1;
      o.dropH = attaching ? Math.max(4, S.size.y * 0.45) : 2.6;
      // Move the completed submodel as one unit along its own insertion axis.
      const axis = attaching && S.plan.mods.get(st.attach)?.insertFrom;
      o.dropDir = Array.isArray(axis) && axis.length === 3 && axis.every(Number.isFinite)
        ? new V3(axis[0], axis[1] * PLATE, axis[2]).normalize() : o.initialDropDir;
    }
    refreshLook();
    onDirty();
    onStepChange?.({ stepIdx: S.stepIdx, stepsCount: S.steps.length, before, playing: Boolean(S.playing) });
    return S.stepIdx;
  }

  function togglePlay(force, onTick) {
    const on = force ?? !S.playing;
    if (S.playing) { clearInterval(S.playing); S.playing = null; }
    if (on) {
      if (S.stepIdx === S.steps.length - 1) goStep(0);
      S.playing = setInterval(() => {
        if (S.stepIdx >= S.steps.length - 1) togglePlay(false, onTick);
        else { goStep(S.stepIdx + 1); onTick?.({ stepIdx: S.stepIdx, playing: Boolean(S.playing) }); }
      }, 1200);
    }
    onTick?.({ stepIdx: S.stepIdx, playing: Boolean(S.playing) });
    return on;
  }

  /** 每帧推进：爆炸、关节、位移、下落。 */
  function frameUpdate(dt) {
    const kf = reduceMotion() ? 1 : 1 - Math.exp(-dt * 9);
    let moving = false;
    const de = S.explode.target - S.explode.cur;
    if (Math.abs(de) > 1e-4) moving = true;
    S.explode.cur += de * kf;
    for (const mm of S.mechs) {
      if (mm.showcaseOwned) continue;
      if (mm.target !== mm.cur) moving = true;
      advanceJoint(mm,dt,reduceMotion());
    }
    for (const o of S.objs) {
      if (!o.group.visible) continue;
      if (o.off.distanceToSquared(o.offTarget) > 1e-7) { moving = true; o.off.lerp(o.offTarget, kf); } else o.off.copy(o.offTarget);
      if (o.drop < 1) { moving = true; o.drop = reduceMotion() ? 1 : Math.min(1, o.drop + dt / 0.55); }
      compose(o, o.group.matrix, false);
      o.group.matrixWorldNeedsUpdate = true;
    }
    if (moving) onDirty();
    return moving;
  }

  /** 关节值变化时把 target 推过去，并保守更新（model.mechanisms[].pose 已由事务写入） */
  function setJoint(id, value) {
    const mm = S.mechs.find((x) => x.m.id === id);
    if (!mm) return false;
    mm.target = Math.min(mm.hi, Math.max(mm.lo, value));
    onDirty();
    return true;
  }

  /**
   * 运动检查的渲染侧入口：**只**负责把已批准的姿态显示出来，不自作主张改值。
   * 真正的碰撞判定在 motion-check.js / main.js 的 requestJointValue 里做（唯一一处），
   * 这样预览、拖动、滑块、键盘、提交走的是同一个结论，不会出现「预览穿模、提交才拦」。
   */
  function previewJoint(id, value) {
    const mm = S.mechs.find((x) => x.m.id === id);
    if (!mm) return false;
    mm.target = Math.min(mm.hi, Math.max(mm.lo, value));
    onDirty();
    return true;
  }

  /** 把关节值立刻落到显示上（不含动画），用于被拒绝时「停在上一个允许姿态」。 */
  function snapJoint(id, value) {
    const mm = S.mechs.find((x) => x.m.id === id);
    if (!mm) return false;
    const v = Math.min(mm.hi, Math.max(mm.lo, value));
    mm.target = v; mm.cur = v; mm.tween = null;
    onDirty();
    return true;
  }
  /** 当前显示值（含动画中间态）：用于拒绝时把滑块回弹到真实位置。 */
  function jointDisplayValue(id) {
    const mm = S.mechs.find((x) => x.m.id === id);
    return mm ? mm.cur : null;
  }
  function jointValues() {
    const out = {};
    for (const mm of S.mechs) out[mm.m.id] = mm.target;
    return out;
  }

  function setSelection(idOrIds) {
    if (Array.isArray(idOrIds)) {
      const clean = idOrIds.filter(Boolean);
      S.sel = clean[0] || null;
      S.selSet = new Set(clean);
    } else {
      S.sel = idOrIds || null;
      S.selSet = S.sel ? new Set([S.sel]) : new Set();
    }
    refreshLook();
  }
  /** 移动预览：把 ids 按世界偏移整体平移显示（不写模型）。传 null 或 [0,0,0] 清除。 */
  function setMovePreview(ids, offset) {
    const set = ids && ids.length ? new Set(ids) : null;
    const dx = set ? offset[0] : 0, dy = set ? offset[1] : 0, dz = set ? offset[2] : 0;
    for (const o of S.objs) {
      if (set && set.has(o.p.id)) o.moveOff.set(dx, dy * PLATE, dz);
      else if (o.moveOff.lengthSq()) o.moveOff.set(0, 0, 0);
    }
    onDirty();
  }
  function movePreviewOf(id) {
    const o = S.byId.get(id);
    return o ? o.moveOff.clone() : null;
  }
  function setHidden(ids, hidden) {
    for (const id of ids) { if (hidden) S.hidden.add(id); else S.hidden.delete(id); }
    refreshLook();
  }
  function showAll() { S.hidden.clear(); refreshLook(); }

  /** 供工作台使用的只读查询 */
  function objOf(id) { return S.byId.get(id) || null; }
  function stepIndexOf(partId) {
    const o = S.byId.get(partId);
    return o ? o.rank : -1;
  }
  /**
   * 单件几何（详情预览、缩略图、候选预览、舞台共用同一入口，避免多份几何口径）。
   *
   * 2026-10-31：改为统一走 `partDisplayGeometry`。旧实现在这里先试内嵌烘焙、
   * 再落参数化，而缩略图模块直接调 `partGeometry` —— 这就是「库里是方块、
   * 模型里能看到管腔」的来源。现在四处同源：内嵌烘焙 → 精选真实几何包 → 参数化兜底。
   */
  function geometryOf(partId, color = 16, pose = undefined) {
    const def = cat.parts[partId];
    if (!def) return null;
    if (pose !== undefined && pose !== null) {
      return geomFor({ part: partId, color, pose });
    }
    const g = partDisplayGeometry(partId, {
      color,
      embedded: ldrawGeom || (typeof window !== 'undefined' ? (window.__LDRAW_GEOM__ || window.__LDRAW_BAKED__) : null),
    });
    /**
     * 【测试钩子】默认不存在 —— 未设置 `window.__BK_GEOM_FAULT__` 时行为一字不改。
     *
     * 为什么需要它：消费端（详情适配器 setPart）必须对 `shapeOf()` 的**可空成员**稳健，
     * 而自然状态下很难稳定复现「main 有、edges 没有」这类组合。不注入就只能靠读代码相信，
     * 而 r62 的事故恰恰证明读代码不可靠（用户实测 morphAttributes 崩溃）。
     *
     * 注意：故障注入刻意放在 `g && g.main` 守卫**之后**，
     * 因为要模拟的正是「越过这道守卫、进到消费端才暴露」的退化输入。
     */
    const fault = (typeof window !== 'undefined') ? window.__BK_GEOM_FAULT__ : null;
    if (g && fault) {
      if (fault === 'edges-null') return { ...g, edges: null };
      if (fault === 'main-null') return { ...g, main: null };
      if (fault === 'main-empty') return { ...g, main: new THREE.BufferGeometry() };
      if (fault === 'glass-null') return { ...g, glass: null, extras: null };
      if (fault === 'throw') throw new Error('BK_GEOM_FAULT=throw');
    }
    return g && g.main ? g : null;
  }

  return {
    S,
    load, frameUpdate, refreshLook, goStep, togglePlay, computeExplodeTargets, contextFit,
    setJoint, previewJoint, snapJoint, jointDisplayValue, jointValues, setSelection, setHidden, showAll, objOf, stepIndexOf, geometryOf, geomFor,
    setIsolate: (id) => { S.isolateId = id || null; refreshLook(); },
    setCutaway: (on) => {
      S.cutaway = Boolean(on);
      refreshLook();
      return S.cutaway;
    },
    compose,
    setDisplayStyle: (isDisplay) => {
      displayStyle = Boolean(isDisplay);
      for (const m of matCache.values()) {
        if (m.edge && typeof m.displayEdgeOpacity === 'number') {
          m.edge.opacity = displayStyle ? m.displayEdgeOpacity : m.baseEdgeOpacity;
        }
      }
      onDirty();
    },
    setMovePreview, movePreviewOf,
    moduleTree, moduleSet, setGeomEnabled, geomOn: geomOn_,
    /**
     * 几何来源追踪（只读）：按分支计数的真实命中数 + geomEnabled 当前值。
     * 这是「--geom param 到底有没有改变渲染」的**可证伪**证据：
     * param 模式下应当 via.directParam == 件数、其余为 0；
     * 若 ldraw/embedded/displayReal 仍 > 0，说明闸门没生效。
     */
    geomTrace: () => ({
      geomEnabled,
      via: { ...S.geomStat.via },
      ldraw: S.geomStat.ldraw,
      fallback: S.geomStat.fallback,
      objects: S.objs.length,
    }),
    validateModel: (m) => validate(m, cat),
    bomOf: (m, filter) => bom(m, cat, filter),
    partLabel: (p) => cat.parts[p.part]?.zh || p.part,
  };
}

export { cat, colorOf, PLATE, stepPlan, bom, validate };
