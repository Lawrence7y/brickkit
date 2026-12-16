/**
 * 运行时共享的「已核实连接器定义覆盖层」（Phase 33 / HY4-3132）。
 *
 * 为什么存在：目录源（`catalog/parts.json` 与 `catalog/parts-ldraw.json`）里有 51 个
 * common/high_use 件没有任何连接器字段，但官方 LDraw .dat 明确给出了它们的销/孔几何。
 * 其中三类是白名单漏收，不是「无接口」：
 *   · 裸十字轴（4519/3707/…）：轴杆本体是 `axlehol8.dat`（生成器明确把它排除在「孔」白名单之外），
 *     轴端 `axleend2.dat` 也不在销白名单，于是纯轴件天然提取不到外凸销；
 *   · 圆销（61332/42924/39888/80477）：销杆是 confricrib 系列 / connectcollar 系列（销面筋条/套环），
 *     不是完整的 `confric*.dat` / `connect*.dat`，白名单只认后者；
 *   · 部分十字孔（32123a/32270/32474/41530 等）：孔壁用 `axl2hole.dat` / `axl3hol*`，
 *     旧白名单只收了 `axl3hole.dat` 等少数字形。
 *
 * 本模块只放**逐件可复算**的几何证据：每个条目都注明 .dat 引用与坐标换算依据。
 * 它不读 `catalog/`、`out/` 或 `ldraw-full`，不需要网络/安装；坐标使用扩展目录的本地框架
 * （格，中心原点、底面 y=0），与 `pins`/`axleHoles` 的既有格式逐位一致。
 * 由 `mergeCatalogParts()` 在唯一合并入口施加，所以 CLI / Builder / viewer 自动同源。
 *
 * 未核实或没有标准连接器图元的件（30153/2496/3873/植物茎/舵轮等）**不在本表**，
 * 保持零连接器并把原因留在诊断报告里，不用「猜一个接口」冒充修好。
 */

const O = (evidence, fields) => Object.freeze({ evidence: Object.freeze(evidence), fields: Object.freeze(fields) });

/** 裸十字轴：轴杆沿本地 x，记录在零件中心（与已登记的 3705/3706 同格式）。 */
const axle = (id, lengthStuds, ldu) => O(
  `${id}.dat: axleend2.dat ×2 + axlehol8.dat（矩阵 x 缩放 ${ldu} LDU，十字轴杆本体、非孔）+ box2-9p.dat；无 connect/confric 圆销图元；轴长 ${lengthStuds}L → 中心 x=0，轴线 x，高度 1 片=0.4 格`,
  { pins: [[0, 0.4, 0, 'x']] },
);

/** 标准圆销：销杆由 confric/connect 族构成，无轴杆图元。 */
const roundPin = (evidence) => O(evidence, { pins: [[0, 0.4, 0, 'x']] });

/** 已核实的圆柱形 bar（官方 .dat 直接给出半径/轴向/跨度；不是 handle primitive 白名单）。 */
const bar = (evidence, bars) => O(evidence, { bars: Object.freeze(bars.map((b) => Object.freeze(b))) });

/** 十字孔：坐标由官方 .dat 图元实例位置换算到本地框架（1 格=20 LDU，1 片=8 LDU）。 */
const axleHoles = (evidence, holes) => O(evidence, { axleHoles: Object.freeze(holes.map((h) => Object.freeze(h))) });

export const CONNECTOR_OVERLAY = Object.freeze({
  // ── 裸十字轴（男头，截面 cross，能与 axle 孔传扭、能穿过 hole 圆孔） ──
  '4519': axle('4519', 3, 55),
  '32073': axle('32073', 5, 95),
  '44294': axle('44294', 7, 135),
  '3707': axle('3707', 8, 155),
  '60485': axle('60485', 9, 175),
  '3737': axle('3737', 10, 195),
  '23948': axle('23948', 11, 215),
  '3708': axle('3708', 12, 235),
  '50451': axle('50451', 16, 315),

  // ── 标准圆销（男头，截面 round；能进 hole，不能进 axle） ──
  '61332': roundPin('61332.dat: confricrib1/2.dat + connectcollar5.dat（摩擦圆销族），无 axlehol8 轴杆；2L 销中心，轴线 x，高度 0.4 格'),
  '42924': roundPin('42924.dat: connectcollar3.dat + confricrib1/2/3/4.dat（3L 摩擦圆销），无 axlehol8 轴杆；销中心，轴线 x'),
  '39888': roundPin('39888.dat: s\\32556s01.dat + connectslit3/4.dat + connectcollar5.dat（光滑长圆销），无 axlehol8 轴杆；销中心，轴线 x'),
  '80477': O('80477.dat: confricrib1/2 + connectcollar5 在 x=2..20 LDU（正端摩擦销，销杆半径≈6 LDU）；8-8sphe 球头在 x=-22..-38 LDU，不是销；bbox 中心 x=-9 → 销中心本地 x=(11-(-9))/20=1，轴长 18 LDU=0.9 格（len=0.9，不用整件 3 格长度）', { pins: [[1, 0.4, 0, 'x', 0.9]] }),

  // ── 十字孔（女孔，只接受 cross 截面；圆销不得入） ──
  '32123a': axleHoles('32123a.dat: axl2hole.dat/axl2hol2/8/9/10.dat 半轴衬，孔口在 z=+5 LDU → 本地 (0,0.45,0.25)，孔轴 z', [[0, 0.45, 0.25, 'z']]),
  '32123b': axleHoles('32123b.dat: axl3hole.dat，孔口在 z=+5 LDU → 本地 (0,0.45,0.25)，孔轴 z', [[0, 0.45, 0.25, 'z']]),
  '59443': axleHoles('59443.dat: axl3hole.dat ×2，轴向两端 z=±20 LDU → 本地 (0,0.44,±1)，孔轴 z', [[0, 0.44, 1, 'z'], [0, 0.44, -1, 'z']]),
  // 3648b：s\3648s02.dat 官房子件头明确写 “Eighth of Centre Axlehole”，8 份绕齿轮中心复制；
  // 中心孔贯穿 z=±9.625 LDU（齿轮薄轴方向），本地 ly=(32.4-0)/20=1.62，孔口 z=±0.481。
  '3648b': axleHoles('3648b.dat: s\\3648s02.dat×8（头注释 Eighth of Centre Axlehole），中心轴孔贯穿 z=±9.625 LDU；本地 (0,1.62,±0.48)，孔轴 z', [[0, 1.62, 0.48, 'z'], [0, 1.62, -0.48, 'z']]),
  '100943': axleHoles('100943.dat: 递归子件中 axl3hole.dat×2，实例中心 LDraw (±40,10,0)，矩阵把孔轴转到引擎 y；孔腔 y=10..30 LDU → 本地 (±2,0.9/1.9,-1.27)，两孔口各成一组，孔轴 y', [[2, 1.9, -1.27, 'y'], [2, 0.9, -1.27, 'y'], [-2, 1.9, -1.27, 'y'], [-2, 0.9, -1.27, 'y']]),

  // ── Phase33 新导入件：只补官方几何能定位且有真实扣合对象的接口 ──
  '30031': bar('30031.dat: 中心握杆 4-4cyli.dat 实例位置 x=+4 LDU，矩阵局部 y=(-8,0,0)，圆柱沿 -x 从 x=+4 到 x=-4，几何中心 LDraw (0,0,0)；半径 4 LDU（直径 8 LDU，矩阵 x/z=±4），非标准 handle 图元。loader 变换 (x/20,-y/20,-z/20)+[originX,originY*0.4,originZ]，def.ldrawOrigin=[0,0.75,0] → 本地 (0,0.3,0)，axis x，半跨 0.2 格', [[0, 0.3, 0, 'x', 0.2]]),
  '98397': bar('98397.dat: 中心握杆 4-4cylo.dat 实例位置 x=-4 LDU，矩阵局部 y=(8,0,0)，圆柱沿 +x 从 x=-4 到 x=+4，几何中心 LDraw (0,0,0)；半径 4 LDU（直径 8 LDU，矩阵 x/z=4），非标准 handle 图元。def.ldrawOrigin=[0,0.71,0] → 本地 (0,0.284,0)，axis x，半跨 0.2 格', [[0, 0.284, 0, 'x', 0.2]]),
  '32270': axleHoles('32270.dat: axl2hole.dat 实例在 z=-10 LDU，矩阵 y 轴→世界 +z、长度 20 LDU（实例盒 z=-10..+10），所以贯通孔有两个孔口；本地 (0,0.85,±0.5)，孔轴 z', [[0, 0.85, 0.5, 'z'], [0, 0.85, -0.5, 'z']]),
  '42195': axleHoles('42195.dat: axl3hol8/9/2/axl3ho10.dat 四段十字内壁，沿 z 在 ±10/±30 LDU → 本地 (0,0.44,±0.5/±1.5)，孔轴 z', [[0, 0.44, 1.5, 'z'], [0, 0.44, -1.5, 'z'], [0, 0.44, 0.5, 'z'], [0, 0.44, -0.5, 'z']]),
  '18948': axleHoles('18948.dat: axl3hol8/9/3/axl3ho10.dat 四段十字内壁，沿 z 在 ±2/±30 LDU → 本地 (0,0.44,±0.1/±1.48)，孔轴 z', [[0, 0.44, 0.1, 'z'], [0, 0.44, 1.48, 'z'], [0, 0.44, -0.1, 'z'], [0, 0.44, -1.47, 'z']]),
  '27938': axleHoles('27938.dat: axl3hole.dat 位于蜗杆中心 → 本地 (0,0.89,-0.5)，孔轴 z', [[0, 0.89, -0.5, 'z']]),
  '69778': axleHoles('69778.dat: axl3hol8/2/9/axl3ho10.dat 在齿轮两侧，孔轴 z；孔口本地 z=±0.45~0.5 格', [[0, 0.88, 0.5, 'z'], [0, 0.88, -0.45, 'z']]),
  '48267': axleHoles('48267.dat: axl3hol9/8/3/axl3ho10.dat 沿竖向 y=±8 LDU，实例矩阵把孔轴转到引擎 y → 本地 (0,0.1/0.9,-0.97)，孔轴 y', [[0, 0.9, -0.97, 'y'], [0, 0.1, -0.97, 'y']]),
  '5405': axleHoles('5405.dat: axl3hole.dat 位于旋钮盘中心 → 本地 (0,1.18,0.5)，孔轴 z', [[0, 1.18, 0.5, 'z']]),
  '4158': axleHoles('4158.dat: axl3hole.dat ×2 位于转换筒两端 z=±20 LDU → 本地 (0,1.5,±1)，孔轴 z', [[0, 1.5, 1, 'z'], [0, 1.5, -1, 'z']]),
  '71682': axleHoles('71682.dat: s\\71682s01.dat 中 axl3hole.dat ×2（面板两端孔轴 z）+ 中部轴向孔（轴 y）', [[0, 0.5, 1.5, 'z'], [0, 0.5, -1.5, 'z'], [0, 0, 0, 'y']]),
  '2387': axleHoles('2387.dat: s\\2387s01.dat 两个 axl3hole 实例，transform-probe 实测实例盒 z=-10..+8 LDU / y=-10..+10 LDU；本地端孔 (0,0.5,1.4 与 0.5)，侧孔 (0,0 与 1,-0.1)', [[0, 0.5, 1.4, 'z'], [0, 0.5, 0.5, 'z'], [0, 0, -0.1, 'y'], [0, 1, -0.1, 'y']]),
  '2389': axleHoles('2389.dat: 引用 2387.dat，transform 为 x 镜像 [ -1 0 0; 0 1 0; 0 0 1 ]；两孔实例 x=0，镜像后 x 仍为 0，孔位与 2387 完全相同（端孔 z=1.4/0.5，侧孔 y=0/1）', [[0, 0.5, 1.4, 'z'], [0, 0.5, 0.5, 'z'], [0, 0, -0.1, 'y'], [0, 1, -0.1, 'y']]),
  '89679': axleHoles('89679.dat: s\\89679s01.dat 中 axl3hole.dat，面板横向孔口 z=-10 LDU → 本地 (0,0.45,-0.5)，孔轴 z', [[0, 0.45, -0.5, 'z']]),
  '52731': axleHoles('52731.dat: s\\52731s01.dat 中 axl3hole.dat，CV 球头轴孔 z=-30 LDU → 本地 (0,0.48,-1.48)，孔轴 z', [[0, 0.48, -1.48, 'z']]),
  '32474': axleHoles('32474.dat: s\\32474s01.dat 中 axl2hol2/8/9/10.dat，球头关节两端竖向轴孔（y 轴）', [[0, 0.2, 0, 'y'], [0, 0.96, 0, 'y']]),
  '41530': axleHoles('41530.dat: axl2hole.dat/axl2hol2.dat 在桨叶中心两侧 z=±10 LDU → 本地 (0,2.3,±0.5)，孔轴 z', [[0, 2.3, 0.5, 'z'], [0, 2.3, -0.5, 'z']]),
});

/** 该件是否有运行时覆盖层定义 */
export function hasConnectorOverlay(partNo) {
  return Object.prototype.hasOwnProperty.call(CONNECTOR_OVERLAY, String(partNo ?? ''));
}

/** 取覆盖层定义（返回浅拷贝，字段数组深拷贝；调用方可安全写入而不污染共享常量） */
export function connectorOverlayFor(partNo) {
  const entry = CONNECTOR_OVERLAY[String(partNo ?? '')];
  if (!entry) return null;
  const fields = {};
  for (const [key, value] of Object.entries(entry.fields)) {
    fields[key] = Array.isArray(value) ? value.map((row) => (Array.isArray(row) ? [...row] : row)) : value;
  }
  return { evidence: entry.evidence, fields };
}

/**
 * 把覆盖层字段补进合并结果：只在字段缺失时补齐，不覆盖精选目录 / 运行时 overrides 的显式声明。
 * 幂等：重复 merge 不会产生第二份连接器。
 */
export function applyConnectorOverlay(def, partNo) {
  if (!def || typeof def !== 'object' || !hasConnectorOverlay(partNo)) return def;
  const overlay = connectorOverlayFor(partNo);
  let out = def;
  for (const [key, value] of Object.entries(overlay.fields)) {
    if (out[key] === undefined) {
      if (out === def) out = { ...def };
      out[key] = value;
    }
  }
  return out;
}
