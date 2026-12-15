/** Conservative connector-family compatibility for mechanically detailed interfaces. */

const RATCHET = new Map([
  ['44301', { family: 'locking-hinge', fingers: 1, role: 'single-finger' }],
  ['44302', { family: 'locking-hinge', fingers: 2, role: 'dual-finger' }],
]);

/**
 * 科技轴杆的**截面族**（'cross' 十字轴 / 'round' 标准圆销端 / 'unknown' 未核实）。
 *
 * 为什么需要分类：目录只把「外凸的销/轴」统一记进 `pins`（字段不带截面信息），
 * 而两种截面对「孔」的通行性**方向相反**（官方 .dat 实测，几何依据见
 * `docs/phase27-technic-pairs.md` §2）：
 *   · 圆销孔（peghole）：内孔半径 6 LDU；十字轴外接半径 6 LDU → **十字轴能穿过去**
 *     （只有转动 + 轴向滑动 2 个自由度，不传扭——「能穿过」≠「锁死传扭」）；
 *   · 十字轴孔（axlehole/axl5hol8 ± 形轮廓）：臂侧壁 2 LDU、内接圆半径≈3.54 LDU →
 *     **圆销（半径 6 LDU）插不进去**，只有十字截面能通过（这才是真正的扭矩链接）。
 *
 * 因此本模块只给「孔」侧加两道**有证据的**闸门，绝不把未知件统一当圆销：
 *   · 十字轴孔（`axle`）拒收**已核实的标准圆销端**（'round'）；
 *   · 十字轴孔（`axle`）不拒收 'unknown' —— 与修复前行为一致，不新增拒绝面；未核实的件
 *     如实留在 unknown，等目录层补出接口角色后再收紧（见文档 §6）；
 *   · 圆销孔（`hole`）不做截面闸门：半径 6 的圆孔对两种截面都通行。
 *
 * 收录判据（可复现）：官方 .dat 里
 *   · 'cross'  = 销杆只由 `axlehol8.dat`（Technic Axle Perimeter，十字轴杆本体）+ `axleend*.dat`（轴端）
 *                构成，且**没有** `connect*.dat` / `confric*.dat`（圆销族图元）；
 *   · 'round'  = 销杆来自 `connect*.dat` / `confric*.dat`（标准圆销族），且**没有**轴杆图元；
 *   · 两者都有（3749 / 11214 / 18651 / 7222 这类“轴销混合件”）→ **一律 unknown**，不当圆销。
 * `catalog/ldraw/` 是仓库内置的官方 .dat 镜像（已跟踪），测试用它复算
 * `test/phase27-technic-pairs.test.mjs`；不在镜像内的件以本表的证据说明为准。
 */
const CROSS_PROFILE_SHAFTS = new Map([
  ['3705', { name: 'Technic Axle 4', evidence: '3705.dat: axleend2.dat ×2 + axlehol8.dat(75LDU 十字轴杆)；无 connect/confric' }],
  ['3706', { name: 'Technic Axle 6', evidence: '3706.dat: axleend2.dat ×2 + axlehol8.dat(115LDU 十字轴杆)；无 connect/confric' }],
]);

/**
 * 已核实为标准**圆销端**的件（LDraw「Technic Pin …」族：销杆 = connect/confric 圆销图元）。
 * 用途只有一处：十字轴孔（`axle`）拒收它们（圆销插不进 ± 形十字孔）。
 * 轴销混合件（3749/11214/18651/6628/7222…）刻意**不进**本表，保持 'unknown'。
 */
const ROUND_PROFILE_PINS = new Map([
  ['3673', { name: 'Technic Pin', evidence: '3673.dat = connect.dat ×2（半径 6 LDU 圆销杆），无轴杆图元' }],
  ['4459', { name: 'Technic Pin with Friction', evidence: '4459.dat = confric.dat ×2（摩擦圆销杆），无轴杆图元' }],
  ['2780', { name: 'Technic Pin with Friction and Slots', evidence: '2780.dat = confric5.dat ×2（带槽摩擦圆销杆），无轴杆图元' }],
  ['6558', { name: 'Technic Pin 3L Friction', evidence: '6558.dat = confric5/6/8.dat（3L 摩擦圆销，两端销杆），无轴杆图元' }],
  ['4274', { name: 'Technic Pin 1/2 with Stud', evidence: '4274.dat = connect.dat（半长圆销杆）+ stud2a 顶凸点，无轴杆图元' }],
  ['32054', { name: 'Technic Pin 3L with Stop Bush', evidence: '32054.dat = confric6/9.dat（3L 圆销杆）+ bush0 停止环，无轴杆图元' }],
  ['65304', { name: 'Technic Pin Long with Stop Bush Type 2', evidence: '65304.dat = confric3.dat（长圆销杆），无轴杆图元' }],
  ['87082', { name: 'Technic Pin Long with Pin Hole Type 1', evidence: '87082.dat = confric10.dat（长圆销杆，带横向销孔），无轴杆图元' }],
  ['44874', { name: 'Technic Pin Long with Pin Hole Type 2', evidence: '44874.dat = confric11.dat（长圆销杆，带横向销孔），无轴杆图元' }],
  ['15100', { name: 'Technic Pin with Friction with Perpendicular Pin Hole Type 1', evidence: '15100.dat = confric10.dat（摩擦圆销杆）+ 垂直销孔，无轴杆图元' }],
  ['65487', { name: 'Technic Pin with Friction with Perpendicular Pin Hole Type 2', evidence: '65487.dat = confric11.dat（摩擦圆销杆）+ 垂直销孔，无轴杆图元' }],
  ['41680', { name: 'Technic Pin with Friction with Click Rotation Ring', evidence: '41680.dat = confric2.dat（摩擦圆销杆）+ 棘轮环，无轴杆图元' }],
]);

/** 男头轴杆截面族：'cross' | 'round' | 'unknown'（未核实的件不猜） */
export function shaftProfileOf(partNo) {
  const pn = String(partNo ?? '');
  if (CROSS_PROFILE_SHAFTS.has(pn)) return 'cross';
  if (ROUND_PROFILE_PINS.has(pn)) return 'round';
  return 'unknown';
}

/** 已按官方几何核实为十字轴的件号（供测试与文档复算，不用把表内容再抄一遍） */
export function crossProfileShaftParts() { return [...CROSS_PROFILE_SHAFTS.keys()].sort(); }

/** 已按官方几何核实为标准圆销端的件号 */
export function roundProfilePinParts() { return [...ROUND_PROFILE_PINS.keys()].sort(); }

export function crossProfileShaftEvidence(partNo) { return CROSS_PROFILE_SHAFTS.get(String(partNo ?? '')) || null; }

export function roundProfilePinEvidence(partNo) { return ROUND_PROFILE_PINS.get(String(partNo ?? '')) || null; }

export function isCrossProfileShaft(partNo) { return shaftProfileOf(partNo) === 'cross'; }

export function isRoundProfilePin(partNo) { return shaftProfileOf(partNo) === 'round'; }

export const CONNECTOR_OWNER_PART = Symbol.for('brickkit.connectorOwnerPart');
export function setConnectorOwner(connector, partNo) {
  Object.defineProperty(connector, CONNECTOR_OWNER_PART, { value: String(partNo), configurable: true, enumerable: false });
}
export function getConnectorOwner(connector) { return connector?.[CONNECTOR_OWNER_PART]; }
export function copyConnectorOwner(source, target) {
  const owner = getConnectorOwner(source);
  if (owner !== undefined) setConnectorOwner(target, owner);
  return target;
}

/** Return a family-level verdict. Unknown geometry is deliberately not promoted to proof. */
export function connectorFamilyCompatibility(a, b) {
  const pa = String(a?.partNo ?? a?.ownerPart ?? getConnectorOwner(a) ?? '');
  const pb = String(b?.partNo ?? b?.ownerPart ?? getConnectorOwner(b) ?? '');
  const fa = RATCHET.get(pa), fb = RATCHET.get(pb);
  if (!fa || !fb) return { state: 'unknown', reason: 'connector-family-evidence-missing' };
  if (fa.family !== fb.family) return { state: 'incompatible', reason: 'connector-family-mismatch' };
  if (fa.fingers === fb.fingers) return { state: 'incompatible', reason: 'locking-finger-profile-mismatch' };
  return { state: 'compatible', reason: 'complementary-locking-hinge-profiles' };
}

export function isKnownHingePart(partNo) { return RATCHET.has(String(partNo)); }

