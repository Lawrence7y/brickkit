// 工作台共享契约：常量、能力分类、错误文案、事件名。
// 规格来源：docs/workbench-plan/PRD.md 与 docs/workbench-plan/editor-contracts.md。
// 本文件是 UI 与引擎之间唯一允许的「词表」——UI 不得自造另一套错误码或分类 id。

export const CONTRACT_VERSION = '1.0.0';

/** 工作台与引擎之间的事件名。UI 模块只订阅这些，不要另造私有事件。 */
export const WORKBENCH_EVENTS = Object.freeze({
  documentChanged: 'document:changed',
  documentStatus: 'document:status',
  historyChanged: 'history:changed',
  trayChanged: 'tray:changed',
  selectionChanged: 'selection:changed',
  placementChanged: 'placement:changed',
  modeChanged: 'mode:changed',
  toolChanged: 'tool:changed',
  checkChanged: 'check:changed',
  libraryOpen: 'library:open',
  toast: 'toast',
  scrollProgress: 'scroll:progress',
  detailTransition: 'transition:detail',
  trayFlight: 'transition:tray',
  jointChanged: 'joint:changed',
  playChanged: 'play:changed',
  rigChanged: 'rig:changed',
});

/** 工具（左侧竖工具条）。顺序即 PRD §3.3 的固定顺序。 */
export const TOOLS = Object.freeze([
  { id: 'select', key: 'V', label: '选择' },
  { id: 'move', key: 'G', label: '移动' },
  { id: 'rotate', key: 'R', label: '旋转' },
  { id: 'paint', key: 'C', label: '涂色' },
  { id: 'connector', key: 'I', label: '接口' },
]);

/** 模式：搭建 / 试玩 */
export const MODES = Object.freeze({ build: 'build', play: 'play' });

/**
 * 错误码 → 中文文案。UI 必须走 messageOf，不要在别处硬编码第二套说法。
 * ctx 用于填具体对象（零件编号/实例 id）。
 */
export const ERROR_CODES = Object.freeze({
  interfaceMismatch: 'interface-mismatch',
  interfaceOccupied: 'interface-occupied',
  collision: 'collision',
  unsupportedConnector: 'unsupported-connector',
  noCandidate: 'no-candidate',
  missingAsset: 'missing-asset',
  staleCandidate: 'stale-candidate',
  inventoryEmpty: 'inventory-empty',
  lockedConstraint: 'locked-constraint',
  importInvalid: 'import-invalid',
});

const MESSAGES = {
  [ERROR_CODES.interfaceMismatch]: () => '接口不匹配',
  [ERROR_CODES.interfaceOccupied]: () => '接口已占用',
  [ERROR_CODES.collision]: (c = {}) => `与 ${c.part || '其他零件'} 相撞`,
  [ERROR_CODES.unsupportedConnector]: () => '该零件接口尚未支持',
  [ERROR_CODES.noCandidate]: () => '没有合法候选',
  [ERROR_CODES.missingAsset]: (c = {}) => (c.part ? `目录里没有零件 ${c.part}` : '零件几何未就绪'),
  [ERROR_CODES.staleCandidate]: () => '候选已过期，请重新求解',
  [ERROR_CODES.inventoryEmpty]: () => '已用完',
  [ERROR_CODES.lockedConstraint]: (c = {}) => (c.reason ? `该操作已锁定：${c.reason}` : '该操作已锁定'),
  [ERROR_CODES.importInvalid]: (c = {}) => (c.reason ? `无法导入：${c.reason}` : '无法导入该文件'),
};

export function messageOf(code, ctx = {}) {
  const f = MESSAGES[code];
  return f ? f(ctx) : '未知错误';
}

/** 引擎 noSolutionReason → 错误码（对不上时给 no-candidate，不猜成功） */
export function reasonToErrorCode(reason) {
  switch (reason) {
    case 'missing-asset': return ERROR_CODES.missingAsset;
    case 'unsupported-connector': return ERROR_CODES.unsupportedConnector;
    case 'occupied': return ERROR_CODES.interfaceOccupied;
    case 'collision': return ERROR_CODES.collision;
    default: return ERROR_CODES.noCandidate;
  }
}

/**
 * 零件库固定分类（layout-library-addendum 2026-10-29 §四）。
 * id 稳定，label 是唯一中文文案来源；通过「统一映射」从已有目录 kind/category/name 推导，
 * **不修改原目录**。前 13 个是物理分类（主分类唯一、过滤与计数同源）；
 * 收藏 / 最近是**独立快捷入口**，不属于物理分类，也不参与「分类数量之和 == 总数」。
 */
export const UI_CATEGORIES = Object.freeze([
  { id: 'all', label: '全部' },
  { id: 'brick', label: '基础砖' },
  { id: 'plate', label: '板' },
  { id: 'tile', label: '光面板' },
  { id: 'slope', label: '斜面与楔形' },
  { id: 'round', label: '圆形与弧面' },
  { id: 'snot', label: '侧凸点与支架' },
  { id: 'clip', label: '夹子与杆' },
  { id: 'hinge', label: '合页与关节' },
  { id: 'technic', label: '科技结构' },
  { id: 'wheel', label: '车轮与轮胎' },
  { id: 'doorwindow', label: '门窗与面板' },
  { id: 'other', label: '装饰与其他' },
]);

/**
 * 独立快捷入口（不是物理分类）。`physical: false` 让计数与「分类数量之和」把快捷入口排除在外，
 * 避免「收藏」被算成第 14 个主分类而使总数对不上。
 */
export const UI_SHORTCUTS = Object.freeze([
  { id: 'favorite', label: '收藏' },
  { id: 'recent', label: '最近使用' },
]);

/** 物理分类 id（不含 all 与快捷入口）。 */
export const PHYSICAL_CATEGORY_IDS = Object.freeze(
  UI_CATEGORIES.filter((c) => c.id !== 'all').map((c) => c.id),
);

/** 原目录 kind → UI 分类。kind 比 category 更具体，能正确区分「夹子与杆」和「合页与关节」。 */
const KIND_OF = {
  brick: 'brick',
  corner: 'brick',
  plate: 'plate',
  jumper: 'plate',
  tile: 'tile',
  cheese: 'slope',
  slope: 'slope',
  islope: 'slope',
  cslope: 'slope',
  ridge: 'slope',
  arch: 'slope',
  wedge: 'slope',
  round: 'round',
  cone: 'round',
  dome: 'round',
  dish: 'round',
  snot: 'snot',
  bracket: 'snot',
  clip: 'clip',
  bar: 'clip',
  barplate: 'clip',
  hinge: 'hinge',
  technic: 'technic',
  pinplate: 'technic',
  panel: 'doorwindow',
  doorframe: 'doorwindow',
  door: 'doorwindow',
  // minifig（3 件：帽子/躯干/头）不属于任何物理分类词表：目录没有「人仔」入口，
  // 归入「装饰与其他」而不是强判成「科技结构」。
  minifig: 'other',
};

/** 原目录 category 兜底（kind 为 other / 无法归类时使用）。 */
const CATEGORY_OF = {
  brick: 'brick',
  plate: 'plate',
  tile: 'tile',
  slope: 'slope',
  cslope: 'slope',
  wedge: 'slope',
  round: 'round',
  snot: 'snot',
  bracket: 'snot',
  hinge: 'hinge',
  clip: 'clip',
  technic: 'technic',
  // building 在目录里是「非基础砖的壳体/门窗/底盘」的粗类，只作最后的兜底。
  building: 'other',
  minifig: 'other',
  other: 'other',
};

/**
 * 名称判据（可追溯的零件身份，不看包围盒形状）。
 * 目录里 1587 件 kind=other，多靠名称前缀区分；这里只认**开头**是这些词的零件，
 * 避免「Plate 2 x 2 with Wheel Clips」这类把功能件误判成车轮。
 */
const NAME_WHEEL = /^(?:Wheels?|Tyres?|Tires?)\b/i;
const NAME_TECHNIC = /^Technic\b/i;
const NAME_DOORWINDOW = /\b(?:Door|Window|Windscreen|Windshield)\b/i;
const NAME_BASEPLATE = /^Baseplates?\b/i;

/**
 * 是否车轮/轮胎件。三条可追溯判据任一成立：
 *   1. 目录实测元数据 `wheel: {role:'rim'|'tyre', ...}`（LDraw 官方几何实测，162 件）；
 *   2. 目录标记 `needsManualWheel: true`（8 件：实测失败但明确是轮胎/轮辋）；
 *   3. 名称以 Wheel / Tyre / Tire 开头（部分老件既没实测也没标记，例如 35、2470）。
 * 不看包围盒：圆柱包围盒也可能是圆砖、桶、罐。
 */
export function isWheelPart(def = {}) {
  if (def.wheel) return true;
  if (def.needsManualWheel === true) return true;
  return NAME_WHEEL.test(String(def.name || ''));
}

/**
 * 是否科技结构件。四条可追溯判据任一成立：
 *   1. kind=technic / pinplate（目录身份）；
 *   2. category=technic；
 *   3. 名称以 Technic 开头（kind 被抽成 jumper/round/plate 但仍属科技系列的 3 件）；
 *   4. 注意：**不含车轮**，车轮走独立分类（见 uiCategoryOf 的先后顺序）。
 */
export function isTechnicPart(def = {}) {
  if (def.kind === 'technic' || def.kind === 'pinplate') return true;
  if (def.category === 'technic') return true;
  return NAME_TECHNIC.test(String(def.name || ''));
}

/**
 * 分类映射：只做推导，不改目录；主分类唯一（一件只返回一个 id）。
 *
 * 判定顺序（每一步都可由目录字段追溯）：
 *   1. 车轮/轮胎 → wheel（先判，否则 Technic 轮胎会被并进科技结构）；
 *   2. 科技结构 → technic；
 *   3. kind 精确映射（brick/plate/tile/slope/round/snot/clip/hinge/doorwindow）；
 *   4. kind=other 时用名称补判门窗（Train Window / Windscreen 等 16 件）与底板（72 件 Baseplate → 板）；
 *   5. category 兜底；6. 都不中 → other（装饰与其他，不猜）。
 *
 * 不确定的一律落 other，并在 note-library-categories.md 记录抽样理由。
 */
export function uiCategoryOf(def = {}) {
  if (!def) return 'other';
  if (isWheelPart(def)) return 'wheel';
  if (isTechnicPart(def)) return 'technic';
  const byKind = KIND_OF[def.kind];
  if (byKind && byKind !== 'other') return byKind;
  const name = String(def.name || '');
  if (NAME_DOORWINDOW.test(name)) return 'doorwindow';
  if (NAME_BASEPLATE.test(name)) return 'plate';
  if (byKind) return byKind;   // kind='other' / 'minifig' 的显式映射
  const byCat = CATEGORY_OF[def.category];
  return byCat || 'other';
}

/** 分类中文名（详情页与结果标题共用；id 不存在返回空串，由调用方决定兜底文案）。 */
export function categoryLabelOf(id) {
  const row = UI_CATEGORIES.find((c) => c.id === id) || UI_SHORTCUTS.find((c) => c.id === id);
  return row ? row.label : '';
}

/**
 * 子分类词表：id + label + 判据（正则只用于**名称**，全部是零件身份而非形状）。
 * 顺序即判定优先级：先具体（齿轮）后宽泛（连接件），保证每个命名件落进最具体的一档。
 */
const TECH_SUBCATEGORIES = Object.freeze([
  { id: 'gear', label: '齿轮', test: /\bGears?\b|Gearwheel|Sprocket|Worm|Differential|Turntable|Pulley|Ratchet|\bClutch\b|Gearbox|Transmission/i },
  { id: 'axle', label: '轴与销', test: /\bAxles?\b|\bPins?\b|\bBush(?:es)?\b|Axle ?hole/i },
  { id: 'beam', label: '梁与带孔砖', test: /Liftarm|\bBeams?\b|Technic (?:Brick|Block|Plate|Panel)|\bFrame\b/i },
  { id: 'connector', label: '连接件', test: /Connector|Joint|Link|\bArm\b|\bBall\b|Socket|Shock Absorber|\bSpring\b|Steering|\bHose\b|\bTube\b|Pneumatic|Universal|Bearing|\bBelt\b|\bChain\b|\bTreads?\b/i },
]);

/** 车轮配件（轮罩/轮心/轮毂/支架）不属于「轮辋/轮胎/整轮」三档，返回 null。 */
const WHEEL_ACCESSORY = /^Wheels?\s+(?:Cover|Centre|Center|Hub|Holder|Spindle|Fork|Clips?|Pins?|Arches?)\b/i;
const WHEEL_RIM_NAME = /^Wheel\s+Rim\b/i;
const WHEEL_TYRE_NAME = /^(?:Tyres?|Tires?)\b/i;
const WHEEL_COMPLETE = /\(\s*Complete\s*\)|Integral\s+(?:Rubber\s+)?(?:Black\s+)?Tyre|with\s+(?:a\s+)?(?:Black\s+)?(?:Integral\s+)?(?:Rubber\s+)?Tyre\b/i;

const WHEEL_SUBCATEGORIES = Object.freeze([
  { id: 'rim', label: '轮辋' },
  { id: 'tyre', label: '轮胎' },
  { id: 'complete', label: '整轮' },
]);

/**
 * 子分类（纯函数）。只有目录里**确有数据**的分类才返回非空；没有子类的分类返回 `[]`，
 * 不造空档。返回条目按固定顺序，带 count 由调用方（catalog-index）用同一判据统计，
 * 保证「点开子类看到的东西」与「子类数量」同源。
 *
 * @param {object} def 目录条目
 * @returns {Array<{id:string,label:string}>} 空数组 = 该件不在任何子类里
 */
export function subcategoriesOf(def = {}) {
  const cat = uiCategoryOf(def);
  const name = String(def.name || '');
  if (cat === 'technic') {
    for (const s of TECH_SUBCATEGORIES) if (s.test.test(name)) return [{ id: s.id, label: s.label }];
    return [];
  }
  if (cat === 'wheel') {
    // 实测 role 是最强判据；名称只作无实测件的补判，且配件（轮罩等）不落三档。
    const role = def.wheel && def.wheel.role;
    if (WHEEL_TYRE_NAME.test(name)) return [pick('tyre')];
    if (WHEEL_RIM_NAME.test(name)) return [pick('rim')];
    if (role === 'tyre') return [pick('tyre')];
    if (role === 'rim') {
      // role=rim 但名称是配件（Wheel Cover / Wheel Centre），不强行归轮辋
      return WHEEL_ACCESSORY.test(name) ? [] : [pick('rim')];
    }
    if (WHEEL_ACCESSORY.test(name)) return [];
    if (WHEEL_COMPLETE.test(name)) return [pick('complete')];
    if (/^Wheels?\b/i.test(name)) return [pick('complete')];
    return [];
  }
  return [];
}

function pick(id) {
  const row = WHEEL_SUBCATEGORIES.find((s) => s.id === id);
  return { id: row.id, label: row.label };
}

/** 某分类可能出现的全部子分类（固定顺序；只列词表，不保证目录里有数据）。 */
export function subcategoryVocabulary(categoryId) {
  if (categoryId === 'technic') return TECH_SUBCATEGORIES.map((s) => ({ id: s.id, label: s.label }));
  if (categoryId === 'wheel') return WHEEL_SUBCATEGORIES.map((s) => ({ id: s.id, label: s.label }));
  return [];
}

/** 装配能力（PRD §4.1 筛选行与卡片能力小标） */
export const CAPABILITY = Object.freeze({
  assemble: 'assemble',   // 可装配
  display: 'display',     // 仅展示
  unverified: 'unverified', // 待核实
});

export const CAPABILITY_LABEL = Object.freeze({
  assemble: '可装配',
  display: '仅展示',
  unverified: '待核实',
});

/**
 * 由目录条目与连接器统计推导能力。判据必须可复现，不得按零件品类猜测：
 *   · 连接器生成抛错 / needsManual → 待核实（给出具体原因）
 *   · 没有任何连接器 → 仅展示（可进详情与待选区，但装配前要说明限制）
 *   · 其余 → 可装配
 */
export function classifyCapability(def, connectorStats) {
  if (!def) return { capability: CAPABILITY.unverified, reason: '目录里没有这个零件' };
  if (def.needsManual) return { capability: CAPABILITY.unverified, reason: def.needsManualReason || '目录标记为需人工核对' };
  if (!connectorStats || connectorStats.error) {
    return { capability: CAPABILITY.unverified, reason: '连接器无法从几何生成' };
  }
  if (connectorStats.total === 0) return { capability: CAPABILITY.display, reason: '该零件没有可计算的连接接口' };
  return { capability: CAPABILITY.assemble, reason: '' };
}

/** 接口类型显示顺序（详情页「接口数量与类型」） */
export const CONNECTOR_TYPE_ORDER = Object.freeze([
  'stud', 'antistud', 'side', 'bar', 'clip', 'pin', 'hole', 'axle', 'rim', 'tyre', 'minifig',
]);

export const CONNECTOR_TYPE_LABEL = Object.freeze({
  stud: '顶凸点',
  antistud: '底孔',
  side: '侧凸点',
  bar: '把柄',
  clip: '夹口',
  pin: '插销',
  hole: '销孔',
  axle: '轴孔',
  rim: '轮辋',
  tyre: '胎孔',
  minifig: '人仔接口',
});

/** 工具 → 快捷键（PRD §9 键盘） */
export const TOOL_BY_KEY = Object.freeze(Object.fromEntries(TOOLS.map((t) => [t.key.toLowerCase(), t.id])));

/** 放置状态机的合法状态与迁移（唯一实现见 placement-state.js） */
export const PLACEMENT_STATES = Object.freeze({
  idle: 'idle',
  selectedInTray: 'selected-in-tray',
  placingPreview: 'placing-preview',
  attached: 'attached',
  loose: 'loose',
});

export const PLACEMENT_TRANSITIONS = Object.freeze({
  'idle->selected-in-tray': ['take'],
  'selected-in-tray->placing-preview': ['beginPreview'],
  'placing-preview->attached': ['commit'],
  'placing-preview->loose': ['commitLoose'],
  'placing-preview->selected-in-tray': ['cancel'],
  'placing-preview->idle': ['cancel', 'exhaust'],
  'selected-in-tray->idle': ['cancel', 'exhaust'],
  'attached->idle': ['reset'],
  'loose->idle': ['reset'],
  'idle->placing-preview': ['beginPreviewEmpty'],
  'placing-preview->placing-preview': ['nextCandidate', 'cycleOrientation', 'movePointer'],
});

/** 草稿 schema 版本（PRD §8：草稿含模型快照、待选项、库存、连接、关节、证据、视角） */
export const DRAFT_SCHEMA_VERSION = '1.0.0';

/** 历史深度下限（PRD §8：至少 100 笔） */
export const HISTORY_MIN_DEPTH = 100;

/** 灰模颜色：目录已有中性灰（Light Bluish Grey = 71），不新增颜色。 */
export const WIREFRAME_GRAY = 71;

/** 场景滚动过渡的关键区间（PRD §3.4），单位：进度 0..1 */
export const SCROLL_SPEC = Object.freeze({
  toolsFadeOut: [0, 0.25],
  modelScale: [0.15, 1],
  displayScale: 0.68,
  controlsFadeIn: [0.6, 1],
  trackViewports: 0.8,
});
