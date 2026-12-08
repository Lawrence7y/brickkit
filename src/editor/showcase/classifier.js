// 展示态双层分类器（纯 JS，零 WebGL / DOM / Three.js 依赖，可在 Node 直接单测）。
//
// 第一层：`.brick.json` 顶层可选的 `showcase` 声明式覆盖（archetype / bulletTime / events / anchors）优先。
// 第二层：缺省时完全依据静息几何比例、零件能力与 `mechanisms` 做启发式归类：
//   vehicle（轮/胎 ≥ 2）→ aircraft（扁平且翼展显著）→ rocket（瘦高圆筒 + 底部结构）
//   → creature（存在非门/窗/屋顶的肢体机构，或立姿 + 肢体零件密集）→ architecture（其余）。
//
// 硬约束：本文件不得出现任何具体模型名或套装号，判定只读几何与目录定义。

const PLATE = 0.4;
const UP = Object.freeze({ x: 0, y: 1, z: 0 });
const ARCHETYPES = new Set(['vehicle', 'aircraft', 'rocket', 'creature', 'architecture', 'none']);

/** 轮/胎核心件号（轮辋 + 轮胎），命中即视为车轮候选。 */
const WHEEL_PART_IDS = new Set([
  '11208', '11209', '6014', '6015', '56902', '42610', '30391', '30285',
  '50945', '50951', '55981', '55982', '44309', '58090', '92402', '87697',
]);
/** 排除项：名字里带这些词的「看着像轮」的附件（方向盘 / 轮拱 / 轮轴 / 支架）。 */
const WHEEL_EXCLUDE_RE = /(steering|mudguard|fender|arch|wheel\s*pin|axle|holder|bracket|方向盘|轮拱|轮眉|轮轴|挡泥板)/i;
const WHEEL_RE = /(\btyre\b|\btire\b|\bwheel\s*rim\b|\bwheel\s*hub\b|\bwheel\s+\d|轮胎|轮毂|轮辋)/i;

/** 楔形翼板族：机翼判定与翼尖锚点的第一优先线索。 */
const WEDGE_PART_IDS = new Set([
  '41769', '41770', '24299', '24307', '43722', '43723', '43722a', '43723a',
  '54383', '54384', '48183', '30355', '30356',
]);

/** 人仔标准件号（补充目录 `kind === 'minifig'` 的判定）。 */
const MINIFIG_PART_IDS = new Set([
  '73200', '76382', '3626', '3626a', '3626b', '3626c', '28621', '11303',
  '970', '970c00', '971', '972', '973', '3815', '3815c01', '3816', '3817',
  '3818', '3819', '3820', '6131', '11816', '62810',
]);
const MINIFIG_LEGS_IDS = new Set(['73200', '970', '970c00', '971', '972', '3815', '3815c01', '3816', '3817']);
const MINIFIG_TORSO_IDS = new Set(['76382', '973', '3818', '3819']);
const MINIFIG_HEAD_IDS = new Set(['3626', '3626a', '3626b', '3626c', '28621']);

/** LDraw 半透明/透明色码：车灯、警灯、玻璃、发光芯。 */
const TRANSLUCENT_COLORS = new Set([33, 36, 38, 40, 41, 42, 43, 44, 46, 47, 57]);

/** 圆柱/圆锥族：火箭筒身比例与尾喷口/助推器锚点。 */
const ROUND_KINDS = new Set(['round', 'cone', 'dome', 'cylinder', 'dish']);
/** 门/窗/屋顶结构族：用于把「建筑开口机构」从「肢体机构」里剔除。 */
const OPENING_KINDS = new Set(['door', 'doorframe']);
const ROOF_KINDS = new Set(['ridge']);
const LIMB_HINT_KINDS = new Set(['wedge', 'clip', 'barplate', 'snot', 'bracket', 'technic', 'hinge']);

// ---------------------------------------------------------------- 向量工具

const v = (x, y, z) => ({ x, y, z });
const sub = (a, b) => v(a.x - b.x, a.y - b.y, a.z - b.z);
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const cross = (a, b) => v(
  a.y * b.z - a.z * b.y,
  a.z * b.x - a.x * b.z,
  a.x * b.y - a.y * b.x,
);
function normalize(a) {
  const len = Math.hypot(a.x, a.y, a.z);
  if (!Number.isFinite(len) || len < 1e-9) return v(0, 0, 1);
  return v(a.x / len, a.y / len, a.z / len);
}
const clamp = (x, lo, hi) => (x < lo ? lo : (x > hi ? hi : x));

/** `meta.front` → 前向单位向量（`+x / -x / +z / -z`，缺省 `+z`）。 */
export function frontVector3(frontTag) {
  const t = String(frontTag ?? '').trim().toLowerCase();
  switch (t) {
    case '+x': return v(1, 0, 0);
    case '-x': return v(-1, 0, 0);
    case '-z': return v(0, 0, -1);
    case '+z': return v(0, 0, 1);
    default: return v(0, 0, 1);
  }
}

// ---------------------------------------------------------------- 包围盒工具

function isFiniteNum(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

/** 接受 `THREE.Box3` / `{ min, max }` / 无盒，统一成纯 `{ min:{x,y,z}, max:{x,y,z} }`。 */
function normalizeBox(raw) {
  if (!raw) return null;
  const min = raw.min;
  const max = raw.max;
  if (!min || !max) return null;
  const out = {
    min: { x: min.x, y: min.y, z: min.z },
    max: { x: max.x, y: max.y, z: max.z },
  };
  if (![out.min.x, out.min.y, out.min.z, out.max.x, out.max.y, out.max.z].every(isFiniteNum)) return null;
  if (out.max.x < out.min.x) return null;
  return out;
}

/** 由 `p.at` + 目录定义推一个保守包围盒：仅当调用方没提供真实盒时兜底。 */
function boxFromPart(p, def) {
  if (!Array.isArray(p?.at) || p.at.length !== 3 || !p.at.every(isFiniteNum)) return null;
  const size = Array.isArray(def?.size) && def.size.length >= 2 ? def.size : [1, 1];
  const rot = ((Number(p.rot) || 0) % 360 + 360) % 360;
  const swapped = rot === 90 || rot === 270;
  const dx = swapped ? size[1] : size[0];
  const dz = swapped ? size[0] : size[1];
  const h = (Number(def?.h) || 3) * PLATE;
  const [ax, ay, az] = p.at;
  const y0 = ay * PLATE;
  return {
    min: { x: ax, y: y0, z: az },
    max: { x: ax + dx, y: y0 + h, z: az + dz },
  };
}

function unionBoxes(boxes) {
  if (!boxes.length) return null;
  const out = {
    min: { x: Infinity, y: Infinity, z: Infinity },
    max: { x: -Infinity, y: -Infinity, z: -Infinity },
  };
  for (const b of boxes) {
    for (const k of ['x', 'y', 'z']) {
      if (b.min[k] < out.min[k]) out.min[k] = b.min[k];
      if (b.max[k] > out.max[k]) out.max[k] = b.max[k];
    }
  }
  return out;
}

const boxCenter = (b) => ({
  x: (b.min.x + b.max.x) * 0.5,
  y: (b.min.y + b.max.y) * 0.5,
  z: (b.min.z + b.max.z) * 0.5,
});
const boxSize = (b) => ({
  x: b.max.x - b.min.x,
  y: b.max.y - b.min.y,
  z: b.max.z - b.min.z,
});
const boxVolume = (b) => {
  const s = boxSize(b);
  return Math.max(1e-9, s.x * s.y * s.z);
};
function boxOverlaps(a, b, tol) {
  if (a.min.y - tol > b.max.y || b.min.y - tol > a.max.y) return false;
  if (a.min.z - tol > b.max.z || b.min.z - tol > a.max.z) return false;
  return !(a.min.x - tol > b.max.x || b.min.x - tol > a.max.x);
}

// ---------------------------------------------------------------- 连通分量

/**
 * 静息包围盒邻接图（膨胀 `tol` 后相交即连通）。用按 x 排序的扫描线把两两比较压到局部，
 * 保证上千件模型也不会退化成 O(n²)。
 */
function buildAdjacency(entries, tol) {
  const n = entries.length;
  const adj = Array.from({ length: n }, () => []);
  const order = Array.from({ length: n }, (_, i) => i)
    .sort((a, b) => entries[a].box.min.x - entries[b].box.min.x);
  for (let i = 0; i < n; i += 1) {
    const ia = order[i];
    const a = entries[ia].box;
    const limit = a.max.x + tol;
    for (let j = i + 1; j < n; j += 1) {
      const ib = order[j];
      const b = entries[ib].box;
      if (b.min.x > limit) break;
      if (!boxOverlaps(a, b, tol)) continue;
      adj[ia].push(ib);
      adj[ib].push(ia);
    }
  }
  return adj;
}

function componentsOf(entries, adj) {
  const seen = new Uint8Array(entries.length);
  const comps = [];
  for (let i = 0; i < entries.length; i += 1) {
    if (seen[i]) continue;
    const stack = [i];
    const comp = [];
    seen[i] = 1;
    while (stack.length) {
      const cur = stack.pop();
      comp.push(cur);
      for (const nb of adj[cur]) {
        if (!seen[nb]) { seen[nb] = 1; stack.push(nb); }
      }
    }
    comps.push(comp);
  }
  return comps;
}

// ---------------------------------------------------------------- 零件条目

function makeEntry(o, index, boxes, catalog) {
  const p = o?.p || {};
  const def = o?.def || (catalog?.parts ? catalog.parts[p.part] : null) || {};
  const fromMap = boxes && typeof boxes.get === 'function' ? boxes.get(o) : null;
  const box = normalizeBox(fromMap) || normalizeBox(o?.box) || boxFromPart(p, def);
  if (!box) return null;
  const label = `${p.id || ''} ${p.part || ''} ${def.name || ''} ${def.zh || ''}`;
  const partId = String(p.part ?? '');
  const isWheel = WHEEL_PART_IDS.has(partId)
    || Boolean(def.wheel)
    || def.kind === 'wheel'
    || (!WHEEL_EXCLUDE_RE.test(label) && WHEEL_RE.test(label));
  return {
    o,
    index,
    p,
    def,
    partId,
    label,
    box,
    center: boxCenter(box),
    volume: boxVolume(box),
    kind: String(def.kind || ''),
    color: Number(p.color),
    isWheel,
    isWedge: def.kind === 'wedge' || WEDGE_PART_IDS.has(partId),
    isMinifig: def.kind === 'minifig' || MINIFIG_PART_IDS.has(partId),
    isRound: ROUND_KINDS.has(String(def.kind || '')),
    isOpening: OPENING_KINDS.has(String(def.kind || '')),
    isRoof: ROOF_KINDS.has(String(def.kind || '')),
  };
}

// ---------------------------------------------------------------- 轮组

/** 共轴合并轮辋 + 轮胎：XZ 距离 < 1.35 且纵向偏差 < 1.2 视为同一个轮角。 */
function clusterWheels(wheelEntries) {
  const visited = new Uint8Array(wheelEntries.length);
  const groups = [];
  for (let i = 0; i < wheelEntries.length; i += 1) {
    if (visited[i]) continue;
    visited[i] = 1;
    const members = [wheelEntries[i]];
    for (let j = i + 1; j < wheelEntries.length; j += 1) {
      if (visited[j]) continue;
      const a = wheelEntries[i].center;
      const b = wheelEntries[j].center;
      if (Math.hypot(a.x - b.x, a.z - b.z) < 1.35 && Math.abs(a.y - b.y) < 1.2) {
        visited[j] = 1;
        members.push(wheelEntries[j]);
      }
    }
    const box = unionBoxes(members.map((e) => e.box));
    const size = boxSize(box);
    groups.push({
      objs: members.map((e) => e.o),
      center: boxCenter(box),
      radius: Math.max(0.4, size.y * 0.5),
      isFront: false,
    });
  }
  return groups;
}

// ---------------------------------------------------------------- 灯件

/**
 * 灯件识别（规格 §3.2.3）：只认「贴在车身顶部」或「落在前后保险杠外缘」的透明色零件，
 * 否则车顶玻璃、尾窗、内部发光芯都会被当成车灯一起闪。规格的门槛是
 * `y >= bodyMinY + 0.72 * bodyH`（顶部）与 `y >= bodyMinY + 0.82 * bodyH`（警灯条，
 * 但那一版要求同时存在红/蓝；这里按验收契约取 0.78 的统一高位门槛，
 * 因为真实车顶灯条在车身高度占比正好落在这两条线之间）。
 */
function detectLights(entries, bodyBox) {
  const translucent = entries.filter((e) => TRANSLUCENT_COLORS.has(e.color));
  if (!bodyBox) return { lightObjs: [], hasEmergencyLightbar: false };
  const height = Math.max(1e-6, bodyBox.max.y - bodyBox.min.y);
  const topThreshold = bodyBox.min.y + 0.72 * height;
  const lightbarThreshold = bodyBox.min.y + 0.78 * height;
  // 保险杠外缘：前后各 8% 车身长度内、且不高于车身中线。
  const lenX = bodyBox.max.x - bodyBox.min.x;
  const lenZ = bodyBox.max.z - bodyBox.min.z;
  const midY = bodyBox.min.y + 0.5 * height;
  const edgeX = 0.08 * lenX;
  const edgeZ = 0.08 * lenZ;
  const isBumperEdge = (e) => e.center.y <= midY && (
    e.center.x <= bodyBox.min.x + edgeX || e.center.x >= bodyBox.max.x - edgeX
    || e.center.z <= bodyBox.min.z + edgeZ || e.center.z >= bodyBox.max.z - edgeZ
  );
  const lightObjs = translucent
    .filter((e) => e.center.y >= topThreshold || isBumperEdge(e))
    .map((e) => e.o);
  const hasEmergencyLightbar = translucent.some((e) => e.center.y >= lightbarThreshold);
  return { lightObjs, hasEmergencyLightbar };
}

// ---------------------------------------------------------------- 人仔

function minifigRole(entry) {
  const id = entry.partId;
  if (MINIFIG_LEGS_IDS.has(id)) return 'legs';
  if (MINIFIG_TORSO_IDS.has(id)) return 'torso';
  if (MINIFIG_HEAD_IDS.has(id)) return 'head';
  return null;
}

/**
 * 人仔分组：把 `kind === 'minifig'`（或标准件号）的零件按空间邻接聚组，
 * 再按件号优先、纵向层次兜底分配 legs / torso / head / hat 四个子角色。
 */
function groupMinifigs(entries, tol) {
  const figs = entries.filter((e) => e.isMinifig);
  if (!figs.length) return [];
  const adj = buildAdjacency(figs, tol);
  const comps = componentsOf(figs, adj);
  const groups = [];
  for (const comp of comps) {
    const members = comp.map((i) => figs[i]);
    const box = unionBoxes(members.map((e) => e.box));
    const roles = { legs: [], torso: [], head: [], hat: [] };
    for (const m of members) {
      const role = minifigRole(m);
      if (role) roles[role].push(m);
    }
    // 兜底：无件号线索时按纵向堆叠次序推断（最低 = 腿、其次 = 躯干、再上 = 头、最高 = 帽）。
    const unassigned = members.filter((m) => !minifigRole(m));
    if (unassigned.length) {
      const sorted = [...unassigned].sort((a, b) => a.box.min.y - b.box.min.y);
      for (const m of sorted) {
        if (!roles.legs.length) roles.legs.push(m);
        else if (!roles.torso.length && m.box.min.y >= roles.legs[0].box.min.y) roles.torso.push(m);
        else if (!roles.head.length && m.box.min.y >= (roles.torso[0] || roles.legs[0]).box.min.y) roles.head.push(m);
        else roles.hat.push(m);
      }
    }
    groups.push({
      legs: roles.legs.map((e) => e.o),
      torso: roles.torso.map((e) => e.o),
      head: roles.head.map((e) => e.o),
      hat: roles.hat.map((e) => e.o),
      allObjs: members.map((e) => e.o),
      box,
      center: boxCenter(box),
      canopyObjs: [],
      _entries: members,
    });
  }
  return groups;
}

/**
 * 头顶上方的可掀盖（车顶板 + 其上方附属灯件）：只认「比头顶更高、且水平距离落在人仔柱体附近」的件，
 * 这样不会把远处塔楼或旗帜误当成车顶。
 */
function attachCanopy(group, entries, minifigSet) {
  const headEntries = group._entries.filter((e) => group.head.includes(e.o));
  const headTop = headEntries.length
    ? Math.max(...headEntries.map((e) => e.box.max.y))
    : group.box.max.y;
  const span = Math.max(
    boxSize(group.box).x,
    boxSize(group.box).z,
    1.0,
  );
  const radius = 0.9 * span + 1.0;
  const column = group.center;
  const canopy = [];
  for (const e of entries) {
    if (minifigSet.has(e.o)) continue;
    if (e.box.min.y < headTop - 0.05) continue;
    const dy = e.center.y - column.y;
    if (dy <= 0) continue;
    const horizontal = Math.hypot(e.center.x - column.x, e.center.z - column.z);
    if (horizontal > radius) continue;
    // 盖板必须比「柱子」扁：竖直跨度不该超过自身水平跨度，否则那是烟囱/天线而非车顶。
    const s = boxSize(e.box);
    if (s.y > Math.max(s.x, s.z) * 1.6 + 0.6) continue;
    canopy.push(e);
  }
  canopy.sort((a, b) => a.box.min.y - b.box.min.y);
  return canopy.map((e) => e.o);
}

// ---------------------------------------------------------------- 品类统计

function statsOf(entries, fwd, right) {
  const box = unionBoxes(entries.map((e) => e.box));
  const size = boxSize(box);
  const proj = (axis) => {
    let lo = Infinity;
    let hi = -Infinity;
    for (const e of entries) {
      for (const sx of [e.box.min.x, e.box.max.x]) {
        for (const sy of [e.box.min.y, e.box.max.y]) {
          for (const sz of [e.box.min.z, e.box.max.z]) {
            const d = sx * axis.x + sy * axis.y + sz * axis.z;
            if (d < lo) lo = d;
            if (d > hi) hi = d;
          }
        }
      }
    }
    return hi - lo;
  };
  return {
    box,
    center: boxCenter(box),
    width: size.x,
    height: size.y,
    depth: size.z,
    span: proj(right),      // 横向翼展（沿 right）
    bodyLen: proj(fwd),     // 纵向机身长（沿 fwd）
  };
}

function hasRearRound(entries, fwd) {
  if (!entries.length) return false;
  let maxProj = -Infinity;
  let minProj = Infinity;
  for (const e of entries) {
    const d = dot(e.center, fwd);
    if (d > maxProj) maxProj = d;
    if (d < minProj) minProj = d;
  }
  const tail = maxProj - 0.2 * Math.max(1e-6, maxProj - minProj);
  return entries.some((e) => e.isRound && dot(e.center, fwd) >= tail);
}

function hasBottomStructure(entries, stats) {
  if (!entries.length) return false;
  const cut = stats.box.min.y + 0.25 * Math.max(1e-6, stats.height);
  return entries.some((e) => e.center.y <= cut && (e.isRound || e.isWedge));
}

/** 顶 25% 的水平截面是否明显收窄（锥形/尖顶特征）。 */
function topTaperRatio(entries, stats) {
  const h = Math.max(1e-6, stats.height);
  const topLo = stats.box.min.y + 0.75 * h;
  const midLo = stats.box.min.y + 0.35 * h;
  const midHi = stats.box.min.y + 0.65 * h;
  const bandSpan = (lo, hi) => {
    const inBand = entries.filter((e) => e.center.y >= lo && e.center.y <= hi);
    if (!inBand.length) return 0;
    const b = unionBoxes(inBand.map((e) => e.box));
    const s = boxSize(b);
    return s.x * s.z;
  };
  const top = bandSpan(topLo, Infinity);
  const mid = bandSpan(midLo, midHi);
  if (mid <= 0) return 1;
  return top / mid;
}

function isRocketLike(entries, stats) {
  const slender = stats.height / Math.max(stats.width, stats.depth, 1e-6) >= 1.9;
  if (!slender) return false;
  const roundRatio = entries.filter((e) => e.isRound).length / Math.max(1, entries.length);
  const taper = topTaperRatio(entries, stats) <= 0.45;
  if (roundRatio < 0.3 && !taper) return false;
  return hasBottomStructure(entries, stats);
}

/**
 * 肢体机构：机构零件里必须出现「只有肢体/机翼才会用」的连接族（夹、翼、托板、科技件）。
 * 只按「非门非屋顶」排除是不够的——屋顶快拆件本身也是普通砖与斜面砖，那样会把
 * 「可掀屋顶」误当成肢体，于是小屋被判成生物。
 */
const LIMB_MECHANISM_KINDS = new Set(['wedge', 'clip', 'barplate', 'bracket', 'technic']);

function hasLimbMechanism(entries, model) {
  const byId = new Map(entries.map((e) => [String(e.p.id ?? ''), e]));
  const mechs = Array.isArray(model?.mechanisms) ? model.mechanisms : [];
  for (const mech of mechs) {
    const ids = Array.isArray(mech?.parts)
      ? mech.parts.map((x) => String(typeof x === 'string' ? x : x?.id ?? ''))
      : [];
    const hits = ids.map((id) => byId.get(id)).filter(Boolean);
    if (!hits.length) {
      // 无零件清单的机构（纯元数据）不足以证明是肢体，跳过。
      continue;
    }
    if (hits.some((e) => !e.isOpening && !e.isRoof && LIMB_MECHANISM_KINDS.has(e.kind))) return true;
  }
  return false;
}

function classifyArchetype(entries, stats, model, fwd) {
  if (entries.filter((e) => e.isWheel).length >= 2) return 'vehicle';
  const wedgeCount = entries.filter((e) => e.isWedge).length;
  const spanRatio = stats.span / Math.max(stats.bodyLen, 1e-6);
  const flat = stats.height / Math.max(stats.span, 1e-6) <= 0.55;
  if (flat && ((wedgeCount >= 2 && spanRatio >= 0.72) || (spanRatio >= 1.05 && hasRearRound(entries, fwd)))) {
    return 'aircraft';
  }
  if (isRocketLike(entries, stats)) return 'rocket';
  if (hasLimbMechanism(entries, model)) return 'creature';
  // 无 mechanisms 声明时的兜底：立姿 + 肢体类零件密集且没有封闭屋脊 → 生物/机甲。
  const limbHints = entries.filter((e) => LIMB_HINT_KINDS.has(e.kind)).length;
  const hasRoof = entries.some((e) => e.isRoof);
  const upright = stats.height / Math.max(stats.width, stats.depth, 1e-6) >= 0.7;
  if (!hasRoof && upright && limbHints >= 6) return 'creature';
  return 'architecture';
}

// ---------------------------------------------------------------- 锚点

function anchorFrom(x, y, z) {
  return v(Number(x), Number(y), Number(z));
}

function tupleAnchors(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const item of list) {
    if (Array.isArray(item) && item.length >= 3) out.push(anchorFrom(item[0], item[1], item[2]));
    else if (item && isFiniteNum(item.x) && isFiniteNum(item.y) && isFiniteNum(item.z)) out.push(anchorFrom(item.x, item.y, item.z));
  }
  return out;
}

/** 机尾 20%（沿 -fwd）的圆锥/圆柱/圆板喷口；未命中回退到机尾中轴线 1 个默认喷口。 */
function nozzleAnchorsOf(entries, stats, fwd) {
  let maxProj = -Infinity;
  let minProj = Infinity;
  for (const e of entries) {
    const d = dot(e.center, fwd);
    if (d > maxProj) maxProj = d;
    if (d < minProj) minProj = d;
  }
  const tail = maxProj - 0.2 * Math.max(1e-6, maxProj - minProj);
  const hits = entries
    .filter((e) => e.isRound && dot(e.center, fwd) >= tail)
    .sort((a, b) => dot(b.center, fwd) - dot(a.center, fwd));
  if (hits.length) {
    return hits.slice(0, 2).map((e) => v(e.center.x, e.center.y, e.center.z));
  }
  // 回退：机尾中轴线上的一个默认喷口（机尾端点，高度取机体中心）。
  const c = stats.center;
  const shift = minProj - dot(c, fwd);
  return [v(c.x + fwd.x * shift, c.y, c.z + fwd.z * shift)];
}

/** 左右翼尖：沿 ±right 最远的两个实体外缘端点，y 与 fwd 高度对称校准。 */
function wingtipAnchorsOf(entries, right, fwd, up) {
  if (!entries.length) return [];
  let hiProj = -Infinity;
  let loProj = Infinity;
  let hiEntry = null;
  let loEntry = null;
  for (const e of entries) {
    const d = dot(e.center, right);
    if (d > hiProj) { hiProj = d; hiEntry = e; }
    if (d < loProj) { loProj = d; loEntry = e; }
  }
  if (!hiEntry || !loEntry || hiEntry === loEntry) return [];
  // 沿轴方向取最外侧的角点（而不是中心），才真正落在翼面上。
  const outer = (e, sign) => {
    let best = null;
    let bestD = -Infinity;
    for (const x of [e.box.min.x, e.box.max.x]) {
      for (const y of [e.box.min.y, e.box.max.y]) {
        for (const z of [e.box.min.z, e.box.max.z]) {
          const d = (x * right.x + y * right.y + z * right.z) * sign;
          if (d > bestD) { bestD = d; best = v(x, y, z); }
        }
      }
    }
    return best;
  };
  const pos = outer(hiEntry, 1);
  const neg = outer(loEntry, -1);
  if (!pos || !neg) return [];
  // 对称校准：两侧统一到同一 fwd 位置与同一高度，让两条划痕起点严格镜像。
  const fwdMid = (dot(pos, fwd) + dot(neg, fwd)) * 0.5;
  const upMid = (dot(pos, UP) + dot(neg, UP)) * 0.5;
  const align = (p) => {
    const df = fwdMid - dot(p, fwd);
    const du = upMid - dot(p, UP);
    return v(p.x + fwd.x * df + UP.x * du, p.y + fwd.y * df + UP.y * du, p.z + fwd.z * df + UP.z * du);
  };
  return [align(pos), align(neg)];
}

/** 火箭底部 18% 高度内最底端圆锥/圆柱底面中心；无命中取底面中心。 */
function thrusterAnchorsOf(entries, stats) {
  if (!entries.length) return [];
  const h = Math.max(1e-6, stats.height);
  const cut = stats.box.min.y + 0.18 * h;
  const hits = entries
    .filter((e) => e.isRound && e.center.y <= cut)
    .sort((a, b) => a.box.min.y - b.box.min.y);
  if (hits.length) return [v(hits[0].center.x, hits[0].box.min.y, hits[0].center.z)];
  const c = stats.center;
  return [v(c.x, stats.box.min.y, c.z)];
}

// ---------------------------------------------------------------- 主入口

/**
 * 双层分类主入口。
 *
 * @param {object} input
 * @param {Array} input.objs 浏览器 `modelScene.S.objs` 或 Node 侧 mock `{ p, def, box }`
 * @param {Map} [input.boxes] 可选 `Map<obj, Box3Like>`（浏览器侧静息世界包围盒）
 * @param {object} input.model `.brick.json` 模型（读 `meta.front` / `mechanisms` / `showcase`）
 * @param {object} [input.catalog] 零件目录（读 `parts[件号]`）
 */
export function classifyShowcaseModel({ objs, boxes, model, catalog } = {}) {
  const list = Array.isArray(objs) ? objs : [];
  const cat = catalog || (model && model.catalog) || null;
  const sc = model && typeof model.showcase === 'object' && model.showcase ? model.showcase : null;
  const fwd = frontVector3(model?.meta?.front);
  const right = normalize(cross(fwd, UP));
  const axleAxis = normalize(cross(UP, fwd));
  const frontAz = (Math.atan2(fwd.x, fwd.z) * 180) / Math.PI;
  const override = sc && typeof sc.archetype === 'string' && ARCHETYPES.has(sc.archetype)
    ? sc.archetype
    : null;

  const entries = [];
  for (let i = 0; i < list.length; i += 1) {
    const e = makeEntry(list[i], i, boxes, cat);
    if (e) entries.push(e);
  }

  const base = resultShell({ fwd, right, axleAxis, frontAz, sc });

  if (override === 'none' || !entries.length) {
    return { ...base, archetype: 'none' };
  }

  const stats = statsOf(entries, fwd, right);
  const modelBox = stats.box;
  const archetype = override || classifyArchetype(entries, stats, model, fwd);

  // ---- 轮组与车体/道具分离（仅车辆做连通性拆分，见规格 §3.2.3）
  const wheelEntries = entries.filter((e) => e.isWheel);
  const wheelGroups = clusterWheels(wheelEntries);
  let bodyEntries = entries;
  const propClusters = [];

  if (archetype === 'vehicle' && entries.length > 1) {
    const tol = 0.32;
    const adj = buildAdjacency(entries, tol);
    const comps = componentsOf(entries, adj);
    // 车身 = 含轮组的全部连通块（轮拱/底盘/车厢都在这里）；找不到轮组时退化为体积最大的块。
    const mainIdx = new Set();
    for (const comp of comps) {
      if (comp.some((i) => entries[i].isWheel)) for (const i of comp) mainIdx.add(i);
    }
    if (!mainIdx.size) {
      let best = comps[0] || [];
      let bestVol = -1;
      for (const comp of comps) {
        const box = unionBoxes(comp.map((i) => entries[i].box));
        const val = box ? boxVolume(box) : -1;
        if (val > bestVol) { bestVol = val; best = comp; }
      }
      for (const i of best) mainIdx.add(i);
    }
    bodyEntries = entries.filter((e) => mainIdx.has(e.index));
    const modelH = Math.max(1e-6, stats.height);
    for (const comp of comps) {
      if (comp.some((i) => mainIdx.has(i))) continue;
      const members = comp.map((i) => entries[i]);
      const box = unionBoxes(members.map((e) => e.box));
      if (!box) continue;
      // 只把「贴着地面的小散件」当路障道具；整块悬空结构不参与撞倒玩法。
      if (box.min.y > stats.box.min.y + 0.3 * modelH) continue;
      propClusters.push({
        id: `prop_${propClusters.length}`,
        objs: members.map((e) => e.o),
        box,
        center: boxCenter(box),
        groundY: box.min.y,
        radius: Math.max(boxSize(box).x, boxSize(box).z) * 0.5,
      });
    }
  }

  const bodyBox = unionBoxes(bodyEntries.map((e) => e.box)) || modelBox;
  const bodyCenter = boxCenter(bodyBox);

  // ---- 前后轮沿 fwd 投影切分
  for (const g of wheelGroups) g.isFront = dot(sub(g.center, bodyCenter), fwd) >= 0;
  const frontWheels = wheelGroups.filter((g) => g.isFront);
  const rearWheels = wheelGroups.filter((g) => !g.isFront);
  const wheelRadius = wheelGroups.length
    ? wheelGroups.reduce((s, g) => s + g.radius, 0) / wheelGroups.length
    : 0.4;

  // ---- 灯件与人仔
  const { lightObjs, hasEmergencyLightbar } = detectLights(entries, bodyBox);
  const minifigGroups = groupMinifigs(entries, 0.32);
  const minifigObjSet = new Set(minifigGroups.flatMap((g) => g.allObjs));
  for (const g of minifigGroups) {
    g.canopyObjs = attachCanopy(g, entries, minifigObjSet);
    delete g._entries;
  }

  // ---- 锚点（声明式覆盖优先）
  const custom = sc && typeof sc.anchors === 'object' && sc.anchors ? sc.anchors : null;
  let nozzleAnchors = tupleAnchors(custom?.nozzles);
  let wingtipAnchors = tupleAnchors(custom?.wingtips);
  let thrusterAnchors = tupleAnchors(custom?.thrusters);
  if (!nozzleAnchors) {
    nozzleAnchors = archetype === 'aircraft' ? nozzleAnchorsOf(entries, stats, fwd) : [];
  }
  if (!wingtipAnchors || wingtipAnchors.length !== 2) {
    wingtipAnchors = archetype === 'aircraft' ? wingtipAnchorsOf(entries, right, fwd, UP) : [];
  }
  if (!thrusterAnchors) {
    thrusterAnchors = archetype === 'rocket' ? thrusterAnchorsOf(entries, stats) : [];
  }

  // 车身零件 = 主体连通块去掉轮组（轮胎/轮辋各自由 wheelGroups 驱动自转）。
  const bodyObjs = bodyEntries.filter((e) => !e.isWheel).map((e) => e.o);

  // 特征尺度取车身（而非整模型）：车辆的路障道具不应把舞台尺度撑大。
  const bodySize = boxSize(bodyBox);
  const scale = Math.max(bodySize.x, bodySize.y, bodySize.z, 6);

  return {
    ...base,
    archetype,
    bodyBox,
    bodyCenter,
    scale,
    wheelRadius,
    wheelGroups,
    frontWheels,
    rearWheels,
    bodyObjs: bodyObjs.length ? bodyObjs : bodyEntries.map((e) => e.o),
    propClusters,
    lightObjs,
    hasEmergencyLightbar,
    minifigGroups,
    nozzleAnchors,
    wingtipAnchors,
    thrusterAnchors,
  };
}

/** 结果骨架：`archetype: 'none'` 与正常返回共用同一形状，调用方无需分支。 */
function resultShell({ fwd, right, axleAxis, frontAz, sc }) {
  const events = sc && typeof sc.events === 'object' && sc.events ? sc.events : {};
  const knockProp = Number(events.knockProp);
  const minifigWave = typeof events.minifigWave === 'boolean' ? events.minifigWave : true;
  return {
    archetype: 'none',
    fwd,
    right,
    axleAxis,
    frontAz,
    bodyBox: { min: v(0, 0, 0), max: v(0, 0, 0) },
    bodyCenter: v(0, 0, 0),
    scale: 6,
    wheelRadius: 0.4,
    wheelGroups: [],
    frontWheels: [],
    rearWheels: [],
    bodyObjs: [],
    propClusters: [],
    lightObjs: [],
    hasEmergencyLightbar: false,
    minifigGroups: [],
    nozzleAnchors: [],
    wingtipAnchors: [],
    thrusterAnchors: [],
    bulletTimeEnabled: !(sc && sc.bulletTime === false),
    events: {
      knockProp: Number.isFinite(knockProp) ? clamp(knockProp, 0, 1) : 0.45,
      minifigWave,
    },
  };
}

export default classifyShowcaseModel;
