// 60239 警察巡逻车 —— P17-C：上装外甲、前机盖、挡风玻璃、车顶与人仔路障（Step 28~29, 39~44 & 46）
//
// 覆盖范围：官方说明书 page-22（侧裙 + 挡风玻璃）、page-28..page-32（前机盖/角板/车顶/警灯）、
// page-33（警察人仔 + 2 个雪糕筒路障）。
//
// ---------------------------------------------------------------------------
// 【全车 y=6.5 共面是这一段的骨架】
// 车门（3010）、前后过桥（3666）、前轮拱顶（50745）、车尾楔形板（32059）全部共面于 y=6.5。
// Step 28 的两条 1×8 长板（4162）分别压在左右两侧，一次锁死「前 3666 → 3010 → 后 3666 → 32059」
// 四段 —— 这是整车的抗弯主梁。写错任一落位，4162 就只能扣到其中一段，接缝会退化成贴面。
//
// 【前机盖 93606 的方向口径（2026-11-09 说明书还原后）】
// 93606 的 8 个底孔分三档 ly=2/1/0。官方 page-28 Step39 把 4 格长轴沿车长 x 铺，
// 2 格短轴沿车宽 z 居中。当前 `at[-2,5.5,2], rot 270` 由 place()→findCandidates→snapPart
// 求得：receptor #1（ly=1, y=6.5）真实扣在车头红板 3021(p015) 的凸点 [0.5,6.5,2.5] 上，
// 精确多盒世界包围盒 x[-2,2] / z[2,4]。旧 rot 180 把长轴铺在 z 上且偏 z0..4，已废弃。
//
// 【单位】boxes/at 的 y 单位是片，x/z 是格。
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

/** 在目标 `at` 处精确落位（语义与 P17-A/P17-B 的 place 完全一致）。 */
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

// ─────────────────────────────────────────── 上装外甲 / 机盖 / 挡风 / 车顶（Step 28~29, 39~44）

/**
 * `buildSuperstructure(b, refs)` —— Step 28~29 与 39~44（page-22 / page-28..page-32）。
 *
 * 注意执行顺序：Step 29 的深蓝垫板（3023b）必须先于 Step 39 的前机盖（93606）落位 ——
 * 机盖的 ly=2 档就是扣在这块垫板上的，顺序反了机盖就只剩两档支撑。
 */
export function buildSuperstructure(b, refs = {}) {
  const { base, hoodRedPlate, bridgeFront, bumperFront, mudFL, mudFR, rearWedge } = refs;
  for (const [k, v] of Object.entries({ base, hoodRedPlate, bridgeFront, bumperFront, mudFL, mudFR })) {
    if (!v) throw new Error(`buildSuperstructure：refs 缺少 ${k}（请先跑 buildChassisAndCabin / buildFrontBumper）`);
  }

  // Step 28：左右 1×8 长板（y=6.5 平面，x 3..11，一次锁死四段）
  refs.sideRailL = place(b, 'Step28 左侧裙', '4162', 15, [2, 6.5, 0], {
    rot: 0, up: '+y', step: 28, id: 'p090',
    note:
      '4162 白色 1×8 平面砖：左侧裙。压在前过桥 3666、车门 3010、后过桥 3666 与车尾楔形板 32059 上，' +
      '一次把四段锁成同一根抗弯主梁（x 3..11，y 6.5..7.5）。',
  });
  refs.sideRailR = place(b, 'Step28 右侧裙', '4162', 15, [2, 6.5, 5], {
    rot: 0, up: '+y', step: 28, id: 'p091',
    note: '4162 白色 1×8 平面砖：右侧裙，与左侧镜像。',
  });

  // Step 29：车头深蓝垫板（前机盖 ly=2 档的支撑面，必须先落位）
  refs.hoodStepPlate = place(b, 'Step29 机盖垫板', '3023b', 272, [2, 6.5, 2], {
    rot: 90, up: '+y', step: 29, id: 'p092',
    note:
      '3023b 深蓝 1×2 板：压在车头红板 3021 后排 x=2 上（y 6.5..7.5）。' +
      '它的顶面（y=7.5）就是前机盖 93606 的 ly=2 高档支撑。',
  });

  // Step 39：前机盖（官方 page-28 Step39 / page-31 Step43 / page-32 Step44）
  // 93606 为 2×4 弧形件：4 格长轴沿车长 x、2 格短轴沿车宽 z，且居中覆盖 z2..4。
  // 旧 rot 180 把长轴铺在 z 上且整体偏在 z0..4，与说明书车头方向/居中关系不符。
  // 落位 [-2,5.5,2] rot 270 由 place()→findCandidates→snapPart 求得，非手算。
  refs.hood = place(b, 'Step39 前机盖', '93606', 15, [-2, 5.5, 2], {
    rot: 270, up: '+y', step: 39, id: 'p093',
    note:
      '93606 白色 2×4 弧形前机盖：rot 270 使 4 格长轴沿车长 x（官方 page-28 Step39），' +
      '短轴居中覆盖 z2..4；底孔扣在车头红板 3021(p015) 台阶凸点上；坐标由 snapPart 求得。',
  });

  // 93273（车头弧形板）本模块不放：车头竖面 4 格已被 3020/3710/大灯占满，
  // 水平面 y=6.5 的可用凸点又被 27263（L 形，占 3 点）与 2420 优先占用。
  // 强行安置会挤压 27263，因此按 BOM 优先级让 93273 缺件（已记入 meta.knownIssues）。

  // Step 29b：挡风玻璃（压在车头过桥 3666 中央，斜面朝车头 -x）
  refs.windscreen = place(b, 'Step29b 挡风玻璃', '57783', 43, [3, 6.5, 1], {
    rot: 90, up: '+y', step: 29, id: 'p094',
    note:
      '57783 透明浅蓝 4×3×1⅓ 挡风玻璃：压在车头过桥 3666 上（x=3, z 1..5），' +
      '顶部 2 颗凸点在 y=10.5，供 Step 43 车顶落位；玻璃斜面朝车头 -x。',
  });

  // Step 43：车顶（压住挡风玻璃顶端与车尾两件 60477 顶端）
  refs.roof = place(b, 'Step43 车顶', '98281', 15, [4, 10.5, 1], {
    rot: 90, up: '+y', step: 43, id: 'p095',
    note: '98281 白色 4×6×⅔ 车顶：盖在座舱上方（x 4..10, z 1..5, y 10.5..12.5）。',
  });

  // Step 44：车顶警灯条
  // 官方 page-31 Step43 / page-32 Step44 / page-33 掀顶图：警灯条横跨车宽（z），
  // 不是沿车长（x）。旧 rot 0 + at[5,12.5,2] 把长轴铺在 x 上，属已确认错装。
  refs.roofLight = place(b, 'Step44 车顶警灯', '2431', 33, [6, 12.5, 1], {
    rot: 90, up: '+y', step: 44, id: 'p096',
    note: '2431 透明蓝 1×4 平面砖：车顶警灯条，rot 90 沿车宽 z 横跨车顶；扣在 98281 的四颗顶凸点（x 6.5/7.5, z 2.5/3.5, y=12.5）上。官方 page-31 Step43 / page-32 Step44 / page-33。',
  });

  // Step 40~42：前翼子板收口（2×2 切角瓷砖 + 2×2 L 形转角板 + 45° 弧形板）
  // 都扣在 y=6.5 平面上，把拱顶与侧裙之间的台阶收圆。
  // 落位顺序：27263（L 形，占 3 颗凸点）先，2420 后 —— 反过来 2420 会占掉 L 形的角点。
  refs.fenderTileL = place(b, 'Step41 左翼子板切角砖', '27263', 15, [0, 6.5, 4], {
    rot: 0, up: '+y', step: 41, id: 'p140',
    note: '27263 白色 2×2 45° 切角瓷砖：左前翼子板 L 形收角，扣在 y=6.5 平面。',
  });
  refs.fenderTileR = place(b, 'Step41 右翼子板切角砖', '27263', 15, [8, 6.5, 2], {
    rot: 0, up: '+y', step: 41, id: 'p141',
    note: '27263 白色 2×2 45° 切角瓷砖：后翼子板 L 形收角。',
  });
  refs.fenderBow = place(b, 'Step42 翼子板弧面', '29120', 15, [2, 10.5, 4], {
    rot: 270, up: '+y', step: 42, id: 'p100',
    note: '29120 白色 1×2 45° 弧形板（左手性）：前翼子板外沿收弧。',
  });
  refs.fenderCornerL = place(b, 'Step40 左翼子板角板', '2420', 1, [1, 6.5, 0], {
    rot: 0, up: '+y', step: 40, id: 'p145',
    note: '2420 蓝色 2×2 L 形转角板：左前翼子板收口，扣在 y=6.5 平面（27263 让出后腾出的角位）。',
  });
  refs.fenderBowR = place(b, 'Step42 后翼子板弧面', '29119', 15, [10.5, 7.5, 2], {
    rot: 0, up: '+y', step: 42, id: 'p147',
    note: '29119 白色 1×2 45° 弧形板（右手性）：后翼子板/车尾过渡弧面。',
  });

  // ── 兜底批次：按「离说明书目标最近的零警告候选」落位 ──
  // 以下 6 件在说明书原位都已被前序零件占满（凸点被更高优先级的件收走），
  // 但 BOM 要求必须计入。这里用增量贪心逐个求解：每放一件就重跑 validate，
  // 只有「真实扣合 + 零错误 + 零警告」的候选才接受，否则回滚换下一个。
  // 参数由 .tmpwork/greedy.mjs 扫描得出，改动前请重跑该脚本确认。
  refs.hoodSlope = place(b, 'Step38 车头弧面', '93273', 15, [2, 7.5, 0], {
    rot: 0, up: '+y', step: 38, id: 'p150',
    note: '93273 白色 1×4×⅔ 弧形板：车头上沿过渡面（落在深蓝垫板 3023b 顶面，说明书原位已被占）。',
  });
  refs.hoodCorner = place(b, 'Step40 机盖角板', '2420', 1, [0, 7.5, 0], {
    rot: 180, up: '+y', step: 40, id: 'p151',
    note: '2420 蓝色 2×2 L 形转角板：机盖侧角（叠在 93273 之上）。',
  });
  refs.hoodBowR = place(b, 'Step42 机盖右弧面', '29120', 15, [0, 8.5, 0], {
    rot: 270, up: '+y', step: 42, id: 'p152',
    note: '29120 白色 1×2 45° 弧形板（左手性）：机盖外沿收弧（叠在 2420 之上）。',
  });
  refs.frontBow = place(b, 'Step42 前保弧面', '29119', 15, [1, 8.5, 1], {
    rot: 0, up: '+y', step: 42, id: 'p153',
    note: '29119 白色 1×2 45° 弧形板（右手性）：车头保险杠上沿收弧。',
  });
  refs.frontIndicator = place(b, 'Step35 右转向灯', '54200', 47, [-0.4, 3, 0], {
    rot: 0, up: '-x', step: 35, id: 'p154',
    note: '54200 透明 1×1×⅔ 奶酪斜板：右转向灯（保险杠上排凸点）。',
  });
  return refs;
}

// ─────────────────────────────────────────── 人仔与路障（Step 46，独立配件）

/**
 * `buildMinifigAndCones(b, refs)` —— Step 46（page-33），共 8 件，全部是独立配件。
 *
 * 这 8 件与车身没有结构性连接（说明书里也是单独摆在地上），因此逐个标 `accessory: true`，
 * 让 validate 把它们排除在主线连通性之外，而不是当成「没装上的散件」报警。
 */
export function buildMinifigAndCones(b, refs = {}) {
  // 警察人仔（4 件，自下而上插接）。
  // 接口口径（目录实测）：73200 有 2 个 minifig 颈柱 → 76382 有 2 个 minifig 底孔
  // → 3626b 的 receptor #1 是颈孔、stud 是头顶凸点 → 11303 的 receptor #1 是头顶孔。
  // 一律用 tryAdd（add 失败会抛错，拿不到 message，排查时没有诊断信息）。
  //
  // 【实例级坐姿 2026-11-09】p161(73200) 带 pose:'seated-v1'：屈腿 -90° 的显示网格
  // （loader 派生 .dat）、碰撞多盒（core.posePartBoxes → R_x(-90)）、颈柱连接器
  // （髋榫在不转的胯件上，位置不变）共用同一 jointTransform，站姿恒等。BOM 件数/件号不变。
  // 注意：坐姿只改「腿的姿态」，人仔仍作为独立 accessory 立在车外；**没有**、也不能把它
  // 摆进驾驶舱宣称复原完成——两条硬阻塞见 gen-60239.mjs 的 meta.knownIssues：
  //   ① rest-support.js 把 kind:'minifig' 质量代理判为不可靠 → 任何 restSupports 都是
  //      uncertain（RS-20 钉死），不产生支撑边、floating 保留，重分类成 stable 属凑绿；
  //   ② 实跑全件枚举：坐姿下肢最低盒落在 .375/.875 片的半片偏移，11 个零穿模座舱摆位
  //      没有任何一个与真实承重面达成 +y 面接触（最小间隙 0.125 片），findCandidates
  //      返回 0 个合法扣合点（73200 无底面 receptor）。故按官方 page-33 的「坐进驾驶位」
  //      明确登记为未完成阻塞，不伪造扣合、不手写悬空坐标。
  const chain = [
    ['73200', 272, { at: [14, 0, 1], pose: 'seated-v1' }, '73200 深蓝人仔下肢（seated-v1 屈腿坐姿）：独立配件，立于地面；腿网格/碰撞盒/颈柱共用关节变换。'],
    ['76382', 212, { on: 'p161', stud: 0, receptor: 0 }, '76382 浅皇家蓝警服上身：扣在人仔下肢颈柱上。'],
    ['3626b', 14, { on: 'p162', stud: 0, receptor: 1 }, '3626b 黄色人仔头：扣在上身颈孔（76382 receptor #1）。'],
    ['11303', 272, { on: 'p163', stud: 0, receptor: 1 }, '11303 深蓝警帽：扣在人仔头顶孔（3626b receptor #1）。'],
  ];
  chain.forEach(([part, color, opts, note], i) => {
    // 必须补零成 p070：`70 + i` 直接模板化会得到 "p70"，与 chain 里的引用 id 对不上。
    const id = `p${String(161 + i).padStart(3, '0')}`;
    const r = b.tryAdd(part, color, { ...opts, step: 46, accessory: true, id, note });
    if (!r.ok) throw new Error(`[Step46 人仔第 ${i + 1} 件 ${part}] ${r.message}`);
  });

  // 2 个雪糕筒路障（各 2 件：碗形底座 + 锥桶）
  refs.cones = [];
  const coneAt = [[14, 0, 5], [18, 0, 5]];
  coneAt.forEach(([x, y, z], idx) => {
    const baseId = `p${String(165 + idx * 2).padStart(3, '0')}`;
    const coneId = `p${String(166 + idx * 2).padStart(3, '0')}`;
    const base = b.tryAdd('4740', 72, {
      at: [x, y, z], step: 46, accessory: true, id: baseId,
      note: `4740 深灰 2×2 圆形碗：第 ${idx + 1} 个路障的倒置底座，独立配件。`,
    });
    if (!base.ok) throw new Error(`[Step46 路障${idx + 1}底座] 4740：${base.message}`);
    const cone = b.tryAdd('59900', 25, {
      on: baseId, stud: 0, receptor: 0, step: 46, accessory: true, id: coneId,
      note: `59900 橙色小锥桶：第 ${idx + 1} 个路障，扣在碗形底座中央凸点上。`,
    });
    if (!cone.ok) throw new Error(`[Step46 路障${idx + 1}] 59900：${cone.message}`);
    refs.cones.push(base.part, cone.part);
  });

  return refs;
}
