// 60239 警察巡逻车 —— P17-B：前后保险杠与车尾扰流板三大子组件（Step 16~27 & 30~38）
//
// 覆盖范围：官方说明书 page-16..page-21（车尾保险杠 + 扰流板）+ page-23..page-27（车头保险杠）。
//
// ---------------------------------------------------------------------------
// 【三个 SNOT 基座件是全部子组件的根】
// `87609`（2×6×⅔ 带 4 颗横向凸点的板）在本车里有三处竖装/平装姿态，本模块负责前两处：
//
//   ① 后保险杠：`up: "+x", rot: 270`，扣件 = 52107 的 +x 侧凸点
//      → 落位 **[12, 0.5, 0]**；朝 +y 的 4 颗凸点落在 **[12.5, 5.5, 1.5..4.5]**
//        与后轮拱顶面（y=5.5）、32059 车尾甲板底面完全齐平。
//   ② 前保险杠：`up: "-x", rot: 90`，扣件 = 30414 的 -x 侧凸点
//      → 落位 **[0, 0.5, 0]**；朝 +y 的 4 颗凸点落在 **[-0.5, 5.5, 1.5..4.5]**
//        与前机盖 93606 的 ly=0 低端底孔（y=5.5）同高。
//
// 【87609 的 receptor 必须由求解得出，不能写死】
// 该件 12 个底孔里，只有特定几个能让「朝 +y 的凸点」停在 y=5.5；换错受体号会把保险杠
// 翻到 y=8 或 y=3（EN 第一版取 receptor 0 就得到 y=8）。本模块的落位一律经
// `place()` → `findCandidates` 精确匹配 `at + rot + up`，受体号是求解出来的。
//
// 【竖直面装配的坐标规律（实测，写错必然踩坑）】
//   保险杠基座本体在 **x 12..12.4**（后）与 **x -0.4..0**（前），朝车外的凸点面在
//   **x 12.8**（后）/ **x -0.8**（前）。扣在「背面底孔」的板落在 **x 12.4 / -0.4**（同一层），
//   扣在「正面凸点」的装饰件落在 **x 12.8 / -0.8**（外一层）。少走这一层就会和基座本体穿模。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function findRepoRoot(start) {
  let dir = start;
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(path.join(dir, 'catalog', 'parts.json')) && fs.existsSync(path.join(dir, 'src', 'core', 'builder.js'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  const env = process.env.BRICKKIT_ROOT;
  if (env && fs.existsSync(path.join(env, 'catalog', 'parts.json'))) return env;
  throw new Error(
    `找不到 brickkit 仓库根：从 ${start} 向上 12 级都没有 catalog/parts.json + src/core/builder.js。` +
    `请把脚本放回仓库内执行，或设置环境变量 BRICKKIT_ROOT 指向仓库根。`
  );
}

const ROOT = findRepoRoot(HERE);

/** 合并目录：LDraw 扩充件 + 精选目录人工修正件。 */
export async function loadCatalog() {
  const { mergeCatalogParts } = await import(pathToFileURL(path.join(ROOT, 'src', 'core', 'core.js')).href);
  const curated = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'parts.json'), 'utf8'));
  const ldraw = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'parts-ldraw.json'), 'utf8'));
  return {
    parts: mergeCatalogParts(ldraw.parts, curated.parts),
    colors: curated.colors,
  };
}

const EPS = 1e-6;
const atEq = (a, t) => Array.isArray(a) && a.length === 3
  && Math.abs(a[0] - t[0]) < EPS && Math.abs(a[1] - t[1]) < EPS && Math.abs(a[2] - t[2]) < EPS;

/**
 * 在目标 `at` 处精确落位：枚举合法扣合候选，按 `at` + 可选 `rot`/`up`/`under` 匹配。
 * 未命中即抛错并列出近邻候选——坐标写错却不报错是这类脚本最危险的失败模式。
 *
 * 导出给 P17-C 复用，保证三个模块用同一套落位语义。
 */
export function place(b, tag, part, color, target, opts = {}) {
  const filter = {};
  if (opts.rot !== undefined) filter.rot = opts.rot;
  if (opts.up !== undefined) filter.up = opts.up;
  if (opts.under !== undefined) filter.under = opts.under;

  const cands = b.findCandidates(part, filter);
  const hit = cands.find(
    (c) => atEq(c.at, target)
      && (opts.rot === undefined || c.rot === opts.rot)
      && (opts.up === undefined || c.up === opts.up)
  );
  if (!hit) {
    const near = cands
      .filter((c) => Math.abs(c.at[0] - target[0]) <= 2 && Math.abs(c.at[1] - target[1]) <= 2 && Math.abs(c.at[2] - target[2]) <= 2)
      .slice(0, 8)
      .map((c) => `${JSON.stringify(c.at)} rot${c.rot} up${c.up}`);
    throw new Error(
      `[${tag}] ${part}：在 ${JSON.stringify(target)} 处没有合法扣合候选（共 ${cands.length} 个候选）。` +
      (near.length ? `\n  近邻候选：${near.join(' | ')}` : '') +
      '\n  请核对目标坐标/朝向，或用 b.findCandidates 重新枚举。'
    );
  }

  const res = b.tryAdd(part, color, {
    on: hit.on,
    stud: hit.stud,
    receptor: hit.receptor,
    rot: hit.rot,
    up: hit.up,
    ...(hit.under ? { under: true } : {}),
    step: opts.step,
    id: opts.id,
    ...(opts.note !== undefined ? { note: opts.note } : {}),
    ...(opts.accessory ? { accessory: true } : {}),
  });
  if (!res.ok) throw new Error(`[${tag}] ${part}：${res.message}`);

  if (!atEq(res.part.at, target)) {
    throw new Error(`[${tag}] ${part}：落位 ${JSON.stringify(res.part.at)} 与目标 ${JSON.stringify(target)} 不符`);
  }
  return res.part;
}

// ────────────────────────────────────────────────────────────── 车尾保险杠（Step 16~21）

/**
 * `buildRearBumper(b, refs)` —— Step 16~21（page-16..page-18）。
 *
 * 竖直贴装在后 SNOT 砖 `52107` 的 +x 面上形成车尾平面；尾灯 / 牌照 / 排气管
 * 都扣在它朝 +x 的凸点面上。
 */
export function buildRearBumper(b, refs = {}) {
  const { snotRear } = refs;
  if (!snotRear) throw new Error('buildRearBumper：refs 缺少 snotRear（请先跑 buildChassisAndCabin）');

  // Step 16：保险杠基座（本体 x 12..12.4，朝 +y 凸点在 [12.5, 5.5, 1.5..4.5]）
  refs.bumperRear = place(b, 'Step16 后保险杠基座', '87609', 15, [12, 0.5, 0], {
    rot: 270, up: '+x', step: 16, id: 'p027',
    note:
      '87609 白色 2×6×⅔ 带 4 横向凸点板：车尾保险杠基座，竖贴在后 SNOT 砖 52107 的 +x 面。' +
      '朝 +y 的 4 颗凸点落在 [12.5, 5.5, 1.5..4.5]，与后轮拱顶面、32059 车尾甲板底面齐平（y=5.5）。',
  });

  // Step 17：保险杠背面左右两端补强板（扣在背面底孔，落在同一层 x=12.4）
  refs.rearBumperBackL = place(b, 'Step17 后保背板左', '3023b', 15, [12.4, 0.5, 0], {
    rot: 0, up: '+x', step: 17, id: 'p028',
    note: '3023b 白色 1×2 板：扣在后保险杠背面左端底孔（与基座同层 x=12.4）。',
  });
  refs.rearBumperBackR = place(b, 'Step17 后保背板右', '3023b', 15, [12.4, 0.5, 5], {
    rot: 0, up: '+x', step: 17, id: 'p029',
    note: '3023b 白色 1×2 板：扣在后保险杠背面右端底孔。',
  });

  // Step 18：左右尾灯（Trans-Red 奶酪斜板，扣在正面凸点面 x=12.8）
  refs.tailLightL = place(b, 'Step18 左尾灯', '54200', 36, [12.8, 3, 1], {
    rot: 0, up: '+x', step: 18, id: 'p030',
    note: '54200 透明红 1×1×⅔ 奶酪斜板：左尾灯，扣在后保险杠朝 +x 的凸点面（x=12.8）。',
  });
  refs.tailLightR = place(b, 'Step18 右尾灯', '54200', 36, [12.8, 3, 4], {
    rot: 0, up: '+x', step: 18, id: 'p031',
    note: '54200 透明红 1×1×⅔ 奶酪斜板：右尾灯。',
  });

  // Step 19：车尾白色斜面 + 排气管
  refs.rearBumperSlope = place(b, 'Step19 车尾斜面', '85984', 15, [12.8, 3, 5], {
    rot: 90, up: '+x', step: 19, id: 'p132',
    note: '85984 白色 1×2×⅔ 斜面砖：车尾肩部斜面，扣在后保险杠正面右端（x=12.8, z=5）。',
  });
  refs.exhaust = place(b, 'Step19 排气管', '35480', 71, [12.8, 0.5, 0], {
    rot: 0, up: '+x', step: 19, id: 'p133',
    note: '35480 浅灰 1×2 圆角双凸点板：排气管，扣在后保险杠正面下排左端。',
  });
  refs.licensePlate = place(b, 'Step20 车牌', '2431', 15, [13.2, 3, 0], {
    rot: 0, up: '+x', step: 20, id: 'p134',
    note: '2431 白色 1×4 平面砖：车牌，覆盖在排气管上方一格（x=13.2 外一层）。',
  });
  refs.rearBumperSlope2 = place(b, 'Step19 车尾斜面2', '85984', 15, [12.8, 3, 2], {
    rot: 90, up: '+x', step: 19, id: 'p135',
    note: '85984 白色 1×2×⅔ 斜面砖：车尾肩部第二块斜面（保险杠正面中列）。',
  });

  return refs;
}

// ────────────────────────────────────────────────────────────── 车尾扰流板与甲板（Step 22~27）

/**
 * `buildRearSpoilerDeck(b, refs)` —— Step 22~27（page-19..page-21）。
 *
 * Step 22 的 `32059`（4×6 楔形板，1 片厚）是**全车共面的关键**：
 * 它盖在 y=5.5 的后轮拱顶面、52107 顶面与后保险杠朝上凸点上，
 * 一次把车尾甲板抬到 y=6.5 —— 与车门 3010、前后过桥 3666、前轮拱顶面齐平。
 * 之后 Step 28 的 1×8 长条板（4162）才可能横跨前 3666 → 3010 → 后 3666 → 32059 一次锁死。
 */
export function buildRearSpoilerDeck(b, refs = {}) {
  const { bridgeRear, snotRear, bumperRear, mudRL, mudRR } = refs;
  for (const [k, v] of Object.entries({ bridgeRear, snotRear, bumperRear, mudRL, mudRR })) {
    if (!v) throw new Error(`buildRearSpoilerDeck：refs 缺少 ${k}（请先跑 buildChassisAndCabin / buildRearBumper）`);
  }

  // Step 22：车尾楔形大板（1 片厚，y 5.5..6.5），车尾甲板
  refs.rearWedge = place(b, 'Step22 车尾楔形板', '32059', 1, [9, 5.5, 0], {
    rot: 90, step: 22, id: 'p037',
    note:
      '32059 蓝色 4×6 26° 楔形板（1 片厚）：盖在后轮拱顶面（y=5.5）、后 SNOT 砖 52107 与后保险杠朝上凸点上，' +
      '把车尾甲板抬到 y=6.5，与车门/前后过桥/前轮拱顶面共面。',
  });

  // ── Step 23~26：把 y=7.5 的过渡平台铺出来，好让 60477 站上去 ──
  //
  // 【这是车顶能否锁死的关键】60477 是 4×1 斜坡砖，高 3 片。
  //   直接坐在 32059 的 y=6.5 面上 → 顶凸点只到 6.5+3 = 9.5（比挡风玻璃顶 10.5 低 1 片，
  //   车顶 98281 无法同时扣住两端）。
  //   先铺一层 1 片厚的平台（34103 / 43722a / 43723a / 3023b）到 y=7.5，
  //   60477 再坐上去 → 顶凸点正好 7.5+3 = 10.5，与挡风玻璃顶 [3.5,10.5,1.5/4.5] 共面。
  //   P17 首版漏了这整层，才出现「60477 顶凸点 9.5」这个卡点。

  // Step 23：两块黑色双凸点跳板（沿 x 铺在 32059 中央两列）
  refs.deckJumperL = place(b, 'Step23 跳板左', '34103', 0, [10, 6.5, 2], {
    rot: 0, step: 23, id: 'p043',
    note: '34103 黑色 1×3 双凸点跳板：沿 x 铺在 32059 中央 z=2 列，把甲板抬到 y=7.5。',
  });
  refs.deckJumperR = place(b, 'Step23 跳板右', '34103', 0, [10, 6.5, 3], {
    rot: 0, step: 23, id: 'p044',
    note: '34103 黑色 1×3 双凸点跳板：沿 x 铺在 32059 中央 z=3 列。',
  });

  // Step 24：左右白色楔形板 + 两块跨接后过桥的白色 1×2 板（拼出 x 8..13 的 y=7.5 平台）
  refs.deckWedgeL = place(b, 'Step24 尾左楔形板', '43723a', 15, [10, 6.5, 0], {
    rot: 270, step: 24, id: 'p045',
    note: '43723a 白色 2×3 左楔形板：铺在 32059 左侧（z 0..2），顶凸点在 y=7.5、z=1。',
  });
  refs.deckWedgeR = place(b, 'Step24 尾右楔形板', '43722a', 15, [10, 6.5, 4], {
    rot: 90, step: 24, id: 'p046',
    note: '43722a 白色 2×3 右楔形板：铺在 32059 右侧（z 4..6），顶凸点在 y=7.5、z=4。',
  });
  refs.deckBridgeL = place(b, 'Step24 跨接板左', '3023b', 15, [8, 6.5, 1], {
    rot: 0, step: 24, id: 'p047',
    note:
      '3023b 白色 1×2 板：前端扣后过桥 3666（x=8）、后端扣 32059（x=9），' +
      '把 y=7.5 平台向车头方向延伸一格，供 60477 落到 x=8.5。',
  });
  refs.deckBridgeR = place(b, 'Step24 跨接板右', '3023b', 15, [8, 6.5, 4], {
    rot: 0, step: 24, id: 'p048',
    note: '3023b 白色 1×2 板：右侧同款跨接板（z=4）。',
  });

  // Step 26：两块白色斜坡砖 —— 顶凸点必须精确落在 y=10.5
  refs.rearSlopeL = place(b, 'Step26 车尾左斜坡', '60477', 15, [8, 7.5, 1], {
    rot: 0, step: 26, id: 'p049',
    note:
      '60477 白色 4×1 斜坡砖：坐在 y=7.5 平台上（不是 6.5），顶凸点因此落在 [8.5, 10.5, 1.5] —— ' +
      '与挡风玻璃顶 [3.5, 10.5, 1.5] 共面，车顶 98281 才能同时锁住前后两端。',
  });
  // 【独立评审 L-01 修复 2026-11-09】旧 p050 落位 [9,7.5,4] rot0 的 60477 精确盒 z[4,8]，
  // 横向外挑 2 格（车宽 z[0,6]），contact-sheet top/left/right 可见那片白色大三角外飘。
  // 官方 page-20/21/22/31 的两坡砖应夹尾翼、全在车宽内且左右镜像。
  // 改用 place()→findCandidates→snapPart 重解：扣 p047(3023b) stud#1、receptor#3，
  //   rot 180（坡面朝 -z 下降，正是 p049 rot0 的 z 镜像），落位 [9,7.5,1]，精确盒 z[1,5]
  //   全在车宽内；x=9 与 p049 的 x=8 错开一格避免两坡砖实体重叠（实测同放 x=8 会 overlap）。
  // 顶凸点 [9.5,10.5,4.5] 与挡风玻璃顶 [3.5,10.5,4.5] 同为 z=4.5，仍锁住车顶 p095(98281)
  //   四角、y=10.5 不变（P17-C ⑶ 的 z 一一对应不破坏）。
  // 实跑 validate --seam-audit --motion-audit：ok:true / 0E / 0W / 4 连通块 / 91 件。
  refs.rearSlopeR = place(b, 'Step26 车尾右斜坡', '60477', 15, [9, 7.5, 1], {
    rot: 180, step: 26, id: 'p050',
    note: '60477 白色 4×1 斜坡砖：右侧 rot180（p049 rot0 的 z 镜像），扣 p047 stud#1（receptor#3）落在 [9,7.5,1]，精确盒 z[1,5] 收回车宽内（旧 [9,7.5,4] 的 z[4,8] 外挑 2 格），顶凸点 [9.5,10.5,4.5] 与挡风共 z 锁车顶；坐标由 snapPart 求得。',
  });

  // Step 25 尾翼本体（47456）+ 玻璃（3069b）。
  //
  // 【说明书还原修复 2026-11-09】官方 page-20 Step25 / page-21 Step27 / page-22 Step29 /
  // page-31 Step43：黑色尾翼与透明玻璃组件位于后舱两条 60477 坡砖之间、车身 z0..6 内。
  // 旧落位 [10,7.5,4] 让组件沿 z 伸到 4..8，明显悬出车宽（见 review-opposite.png）。
  // 现用 b.findCandidates 求得 [11.5,7.5,1] rot0：真实扣在 Step23 的 34103 跳板凸点上，
  // 玻璃 [11.5,9.5,1] rot90 再扣尾翼顶凸点；两者精确包围盒分别 z[1,5] 与 z[1,3]。
  // 全部坐标由 place()→snapPart 求得，validate --seam-audit --motion-audit 零错误零警告。
  refs.rearWing = place(b, 'Step25 尾翼', '47456', 0, [11.5, 7.5, 1], {
    rot: 0, step: 25, id: 'p130',
    note:
      '47456 黑色 2×3½ 弧形尾翼板（带 2 颗顶凸点）：扣在 Step23 的 34103 跳板顶面（y=7.5），' +
      '位于后舱两条 60477 坡砖之间、车身 z0..6 内（官方 page-20/21/22/31）。' +
      '玻璃 3069b 扣在翼面顶凸点上。',
  });
  refs.rearWingGlass = place(b, 'Step25 尾翼玻璃', '3069b', 43, [11.5, 9.5, 1], {
    rot: 90, step: 25, id: 'p131',
    note: '3069b 透明浅蓝 1×2 平面砖：尾翼玻璃，扣在 47456 顶面凸点（y=9.5）上，位于车宽内。',
  });

  return refs;
}

// ────────────────────────────────────────────────────────────── 车头保险杠（Step 30~38）

/**
 * `buildFrontBumper(b, refs)` —— Step 30~38（page-23..page-27）。
 *
 * 竖直贴装在车头 SNOT 砖 `30414` 的 -x 面上，形成车头平面。
 * 它朝 +y 的 4 颗凸点落在 **[-0.5, 5.5, 1.5..4.5]** —— 与前机盖 93606 的 ly=0
 * 低端底孔同高，是 Step 39 机盖的三档支撑之一（另两档是车头红板 y=6.5、深蓝垫板 y=7.5）。
 */
export function buildFrontBumper(b, refs = {}) {
  const { snotFront } = refs;
  if (!snotFront) throw new Error('buildFrontBumper：refs 缺少 snotFront（请先跑 buildChassisAndCabin）');

  // Step 30：保险杠基座（本体 x -0.4..0，朝 +y 凸点 [-0.5, 5.5, 1.5..4.5]）
  refs.bumperFront = place(b, 'Step30 前保险杠基座', '87609', 15, [0, 0.5, 0], {
    rot: 90, up: '-x', step: 30, id: 'p110',
    note:
      '87609 白色 2×6×⅔ 带 4 横向凸点板：车头保险杠基座，竖贴在车头 SNOT 砖 30414 的 -x 面。' +
      '朝 +y 的 4 颗凸点落在 [-0.5, 5.5, 1.5..4.5]，提供前机盖 93606 的 ly=0 低端支撑（y=5.5）。',
  });

  // ── 车头竖装面的空间预算（实测，改之前先读完）──
  //
  // 87609 竖装后正面凸点分两排：下排 ly=1（x=-0.4，y 中心 1.75 / 4.25，z 0.5..5.5）、
  // 上排 ly=2（x=-0.8，只有 z 1.5..4.5 四颗）。
  //
  // **3020 必须扣在 y=0.5 那一层（落位 [-0.8, 0.5, 1]），不能扣 y=3 层。**
  //   扣 y=3 时占 y[3,8]，与前机盖 93606 的 y[5.5,8.5] 在 x[-1,-0.8] z[1,4] 硬碰 → 机盖放不下；
  //   扣 y=0.5 时占 y[0.5,5.5]，上沿正好顶到机盖底面 5.5，**两者齐平不重叠**。
  //   这是「3020 与机盖可共存」的唯一姿态，试过 rot 0 / rot 90 的 y=3 层都会挡机盖。
  //
  // **3710 扣下排 ly=1（x=-0.4），与 3020 的上排 ly=2 分属两排，互不争用。**
  //
  // 于是前保险杠 9 件全部就位（BOM 需求 8 + 转向灯 1）：
  //   87609 + 3020 + 3710 + 3023b + 98138×2 + 2412a + 93273 + 54200
  refs.frontBumperPlate = place(b, 'Step34 前保大板', '3020', 71, [-0.8, 0.5, 1], {
    rot: 90, up: '-x', step: 34, id: 'p114',
    note:
      '3020 浅灰 2×4 板：横置（rot 90）扣在保险杠上排 ly=2 凸点的**低层**（y=0.5），' +
      '占 y 0.5..5.5、z 1..5，上沿正好顶住前机盖底面（y=5.5）而不重叠。',
  });
  refs.frontBumperStrip = place(b, 'Step32 前保压条', '3710', 272, [-0.4, 0.5, 2], {
    rot: 90, up: '-x', step: 32, id: 'p113',
    note: '3710 深蓝 1×4 板：横压在下排 ly=1 凸点上（x=-0.4），与 3020 的上排分属两排。',
  });
  // 官方 page-25 Step35 / page-27 Step38：两颗 98138 圆灯沿车宽 z 左右水平对称、同一 y 层。
  // 原 p112/p115 同 z=3、y=0.5/3 上下叠放；为腾出 z=4 的右灯凸点，深蓝 1×2 中板
  // 由 findCandidates 求得的合法候选让到上排 y=3, z=4（仍扣在 3020 大板表面）。
  refs.frontGrille = place(b, 'Step35 车头中板', '3023b', 272, [-1.2, 3, 4], {
    rot: 0, up: '-x', step: 35, id: 'p111',
    note: '3023b 深蓝 1×2 板：车头中板，扣 3020 大板上排凸点（y=3, z=4）；让出下排 z=1/4 给左右对称大灯。',
  });
  refs.frontLightL = place(b, 'Step35 左大灯', '98138', 33, [-1.2, 0.5, 1], {
    rot: 0, up: '-x', step: 35, id: 'p112',
    note: '98138 透明蓝 1×1 圆瓷砖：左大灯，扣 3020 大板下排 z=1 列凸点（官方 page-25 Step35 / page-27 Step38），与右灯同 y=0.5 层。',
  });
  refs.frontLightR = place(b, 'Step35 右大灯', '98138', 33, [-1.2, 0.5, 4], {
    rot: 0, up: '-x', step: 35, id: 'p115',
    note: '98138 透明蓝 1×1 圆瓷砖：右大灯，扣 3020 大板下排 z=4 列凸点（官方 page-25 Step35 / page-27 Step38），与左灯水平镜像对称、同 y=0.5 层。',
  });
  refs.frontGrilleBar = place(b, 'Step36 车头格栅', '2412a', 0, [-0.4, 3, 5], {
    rot: 0, up: '-x', step: 36, id: 'p116',
    note: '2412a 黑色 1×2 格栅瓷砖：车头格栅，扣在保险杠上排凸点（x=-0.4）。',
  });
  refs.frontIndicator = place(b, 'Step33 左转向灯', '54200', 47, [-1.2, 3, 1], {
    // step 必须 ≥ 35：它扣在 3020 大板（step 34）表面上，早于支撑件会报 step-order
    rot: 0, up: '-x', step: 35, id: 'p117',
    note: '54200 透明 1×1×⅔ 奶酪斜板：转向灯，扣在 3020 大板表面（x=-1.2）。',
  });
  // 93273（车头弧形板）不在这里放：它必须晚于前机盖落位，见 60239-superstructure.mjs 的 Step 38。

  // Step 31：保险杠背面两块 1×2 白板（扣在基座背面底孔，x=-0.4 与 -0.8 两层各一）
  // 注意：落位参数是「离说明书目标最近的零警告候选」，不是手算坐标 ——
  // 下排凸点已被 3020/3710 占满，这两块只能贴到背面（y=-2 层）。
  refs.frontBumperBackL = place(b, 'Step31 前保背板左', '3023b', 15, [-0.4, -2, 0], {
    rot: 0, up: '-x', step: 31, id: 'p118',
    note: '3023b 白色 1×2 板：贴在前保险杠背面左端（y=-2 层，下排凸点已被 3020/3710 占满）。',
  });
  refs.frontBumperBackR = place(b, 'Step31 前保背板右', '3023b', 15, [-0.8, -2, 5], {
    rot: 0, up: '-x', step: 31, id: 'p119',
    note: '3023b 白色 1×2 板：贴在前保险杠背面右端。',
  });
  // Step 33：两只白色小斜面（叠在刚放的两块背板上）
  refs.frontSlopeL = place(b, 'Step33 前保白斜左', '54200', 15, [-0.8, 0.5, 0], {
    rot: 0, up: '-x', step: 33, id: 'p120',
    note: '54200 白色 1×1×⅔ 奶酪斜板：车头左小斜面，叠在 Step31 背板上。',
  });
  refs.frontSlopeR = place(b, 'Step33 前保白斜右', '54200', 15, [-1.2, 0.5, 5], {
    rot: 0, up: '-x', step: 33, id: 'p121',
    note: '54200 白色 1×1×⅔ 奶酪斜板：车头右小斜面。',
  });

  return refs;
}

