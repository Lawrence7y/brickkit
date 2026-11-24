// 60239 警察巡逻车 —— P17-A：底盘、行走系与座舱围框（Step 1~15 + Step 45，共 34 件）
//
// 覆盖范围：官方说明书 page-05..page-15（Step 1~15）+ page-32（Step 45 四组车轮）。
//   底盘 26 件（p001..p026）+ 车轮 8 件（4×11208 轮辋 + 4×11209 轮胎）= 34 件。
//
// ---------------------------------------------------------------------------
// 【坐标基准】`catalog/parts.json` 已完成 P16 一手几何修正（`28324.ldrawOrigin = [0, 2.5, 0]`）。
// 当 28324 置于 `at: [0, 0, 0], rot: 0` 时，全车水平层高以 .5 片对齐：
//   y = 0.5  中央凹槽底顶面（8 颗凸点，x 4.5..7.5 × z 2.5/3.5）
//   y = 1.5  左右下沉侧翼顶面（8 颗凸点，x 4.5..7.5 × z 0.5/5.5）
//   y = 2.5  前后甲板顶面（24 颗凸点，x 0.5..11.5 × z 1.5..4.5）
//   四角 x0..4 / x8..12 的 z0..2 与 z4..6 区域完全没有实体 —— 那是车轮井。
//
// 【为什么不能用 `at` 直接摆件】
// `builder.tryAdd` 的 `at` 对非整数层高是**硬拒绝**（`at 必须是 3 个整数`）。
// 本模块几乎每件都落在 .5 层，所以一律走 `place()`：
// 先 `b.findCandidates(...)` 枚举合法扣合，按目标 `at` + `rot` + `up` 匹配唯一候选，
// 再把候选的 `{on, stud, receptor, rot, up, under}` 交给 `b.tryAdd`。
// 这样坐标由 `snapPart` 自动算出，既有精确落位，又天然保证零穿模与真实扣合。
//
// 【关键落位事实（P17 实测，勿凭感觉改）】
//   · `18892` 顶凸点分两档：外翼 4 颗在 ly=3（砖顶），中央 4 颗在 ly=1（凹槽底）。
//     前后轮架之所以差 1 片，正是靠「凹槽底 receptor + 1 片厚 3021 垫板」实现的。
//     前轮架 `[1, 0.5, 1] rot 90`（直接扣底盘底面）→ 外翼顶凸点 y = 3.5
//     后轮架 `[9, -0.5, 1] rot 90`（扣 3021 底面）→ 外翼顶凸点 y = 2.5
//   · `50745` 轮拱底孔在 ly=2（at[1]+2），4 颗顶凸点在 ly=5（at[1]+5）。
//     前轮拱 at[1]=1.5 → 顶面凸点 y = 6.5；后轮拱 at[1]=0.5 → 顶面凸点 y = 5.5。
//     这 1 片落差是官方刻意的：Step 27 的 4×6 楔形板 `32059`（1 片厚）盖在后段，
//     把车尾甲板抬到与车门/前后过桥板一致的 y = 6.5。
//   · `3710` 是 4×1（深 1 格），`22889` 是 2×6 倒斜面 —— 二者在 z 向不重叠，不会打架。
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

/** 合并目录：LDraw 扩充件 + 精选目录人工修正件（50745/11208/11209 的实测字段来自后者）。 */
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
 * 60239 的已声明合法贴合重叠（传给 `createBuilder({ allowCollision })`）。
 *
 * 【几何依据 —— 实测，勿凭感觉改】
 * `22889` 侧围实测长度 6 格（`size[2,6]`），8 个底孔全部落在底盘凸点
 * `x ∈ [4.5, 7.5]` 上，因此 `at.x = 3` 是**唯一解**（本体 x[3,9]）。
 * 而四个轮子的内缘间距只有 5.375 格：
 *   前轮圆心 x = 2  → 轮胎 x[0.69, 3.31]（后缘越过侧围起点 0.31 格）
 *   后轮圆心 x = 10 → 轮胎 x[8.69, 11.31]（前缘越过侧围终点 0.31 格）
 * 6 > 5.375，侧围**装不进两轮之间**——官方设计就是让轮胎挤进侧围悬挑端下方的轮井里
 * （28324 在四角 x[0,3]/x[9,12] 的 z[0,2] 与 z[4,6] 区域无实体，那正是车轮井）。
 *
 * 【为什么必须显式声明而不能放宽阈值】
 * 目录里的碰撞盒是保守的（22889 用高度图三盒、11209 用圆截面网格），
 * 这两处的保守盒必然相交 0.1~0.3 格，但真实零件并不干涉。
 * 放宽全局阈值会连带吞掉真实的错位穿模（`test/assets-assembly.test.mjs` 的 EN-02 专门守这条），
 * 所以只在 builder 的即时碰撞里按「显式 id 对」豁免，并由测试把重叠量钉死——
 * 缺陷一旦变大就立刻失败。
 */
export const KNOWN_CONTACT_PAIRS = [
  // 仅「同一侧」的侧围与轮胎真正相邻，跨侧的不相交（实测逐对校验，勿写成全笛卡尔积——
  // 多余的声明会让「声明失效」测试失败，那正是它的作用）。
  //   p011 = 左侧围（z 0..2）↔ 左轮胎 wF12 / wR12（z 面 -0.2）
  //   p012 = 右侧围（z 4..6）↔ 右轮胎 wF02 / wR02（z 面 5.2）
  ['p011', ['wF12', 'wR12']],
  ['p012', ['wF02', 'wR02']],
];

/**
 * 在目标 `at` 处精确落位：枚举合法扣合候选，按 `at` + 可选 `rot`/`up`/`under` 匹配唯一候选。
 * 未命中即抛错（附最近邻候选），绝不静默放过——坐标写错却没有报错是这类脚本最危险的失败模式。
 *
 * @param {object} b      createBuilder 实例
 * @param {string} tag    人类可读标签，进错误信息
 * @param {string} part   零件号
 * @param {number} color  LDraw 颜色码
 * @param {number[]} target 目标 [x, y, z]（y 可含 .5，仅作匹配用，不写进模型）
 * @param {object} opts   { rot, up, under, step, id, note, accessory }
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

  // 落位自检：snapPart 算出的坐标必须与目标一致，否则说明目标本身写错了
  if (!atEq(res.part.at, target)) {
    throw new Error(`[${tag}] ${part}：落位 ${JSON.stringify(res.part.at)} 与目标 ${JSON.stringify(target)} 不符`);
  }
  return res.part;
}

/**
 * 构建底盘、行走系与座舱围框（Step 1~15，26 件）+ 四组车轮（Step 45，8 件）。
 *
 * @param {object} b     createBuilder 实例（catalog 需含合并后的件几何）
 * @param {object} refs  跨模块引用表；本函数会写入底盘侧的全部锚点
 * @returns {object} refs（同一对象，已填充）
 */
export function buildChassisAndCabin(b, refs = {}) {
  // ── Step 1：底盘（根零件，唯一允许直接给 at 的件）────────────────────────
  const base = b.add('28324', 15, {
    at: [0, 0, 0],
    step: 1,
    id: 'p001',
    note:
      '28324 白色 6×12 汽车底盘（根零件）。z2..4 为 2 格宽主台面（顶面 y=2.5、凸点 y=2.5）；' +
      'x4..8 段左右侧翼下沉 1 片（凸点 y=1.5），中央凹槽底凸点 y=0.5；四角 4×2 区域无实体，即车轮井。',
  });
  refs.base = base;

  // ── Step 2：左右下沉侧翼铺板（顶面升到 y=2.5，与主台面齐平）──────────────
  refs.wingL = place(b, 'Step2 左翼', '3710', 272, [4, 1.5, 0], {
    step: 2, id: 'p002',
    note: '3710 深蓝 1×4 板：扣在底盘左侧翼（2710 下沉 1 片），把左翼顶面抬到 y=2.5 与主台面齐平。',
  });
  refs.wingR = place(b, 'Step2 右翼', '3710', 272, [4, 1.5, 5], {
    step: 2, id: 'p003',
    note: '3710 深蓝 1×4 板：扣在底盘右侧翼，与左侧镜像。',
  });

  // ── Step 3：前端底板 + 后端红色垫板（都在底盘底面，under 扣合）───────────
  refs.frontUnderPlate = place(b, 'Step3 前端底板', '3023b', 272, [0, 0.5, 2], {
    rot: 90, under: true, step: 3, id: 'p004',
    note: '3023b 深蓝 1×2 板：倒扣在底盘前端底面（y 0.5..1.5），车头下沿过渡板。',
  });
  refs.rearUnderPlate = place(b, 'Step3 后端垫板', '3021', 4, [9, 0.5, 2], {
    rot: 0, under: true, step: 3, id: 'p005',
    note:
      '3021 红色 2×3 板：倒扣在底盘后端底面（y 0.5..1.5）。它的底面（y=0.5）就是后轮架的安装面——' +
      '官方刻意用这 1 片厚垫板把后轮拱整体压低 1 片，好让 Step 27 的 32059 车尾甲板与车门共面于 y=6.5。',
  });

  // ── Step 4：车尾 SNOT 四凸点砖（朝 +x 的侧凸点供后保险杠）────────────────
  refs.snotRear = place(b, 'Step4 车尾SNOT', '52107', 4, [11, 2.5, 2], {
    rot: 90, step: 4, id: 'p006',
    note: '52107 红色 1×2 四凸点砖：车尾 SNOT 转接件，顶面凸点 y=5.5、朝 +x 的侧凸点供后保险杠 87609 竖装。',
  });

  // ── Step 5：座舱内饰（方向盘台 + 副驾夹板）────────────────────────────────
  refs.steering = place(b, 'Step5 方向盘', '73081', 14, [4, 0.5, 2], {
    rot: 90, step: 5, id: 'p007',
    note: '73081 黄色方向盘台（2×1×6）：司机位，底面两孔吃座舱槽底 y=0.5 凸点，方向盘朝 +x（车头）。',
  });
  refs.dashClamp = place(b, 'Step5 副驾夹板', '2432', 14, [7, 0.5, 2], {
    rot: 90, step: 5, id: 'p008',
    note: '2432 黄色 1×2×4 带把手夹板：副驾侧立柱，站在座舱槽底 y=0.5 凸点上。',
  });

  // ── Step 6：前部发动机 + 车头 SNOT 侧凸点砖 ───────────────────────────────
  refs.tanBrick = place(b, 'Step6 发动机', '3002', 19, [1, 2.5, 2], {
    rot: 0, step: 6, id: 'p009',
    note: '3002 米色 2×3 砖：发动机舱本体，坐在前甲板 y=2.5 凸点上（顶面 y=5.5）。',
  });
  refs.snotFront = place(b, 'Step6 车头SNOT', '30414', 71, [0, 2.5, 1], {
    rot: 270, step: 6, id: 'p010',
    note:
      '30414 浅灰 1×4 带 4 侧凸点砖：车头最前排，4 颗侧凸点朝 -x（车头正前方），' +
      '供前保险杠 87609 竖装。顶面凸点 y=5.5，是前机盖 93606 的低端支撑面。',
  });

  // ── Step 7：左右倒斜面车身侧围（2×6，纵向跨接翼板与主台面）────────────────
  refs.islopeL = place(b, 'Step7 左侧围', '22889', 1, [3, 2.5, 0], {
    rot: 90, step: 7, id: 'p011',
    note:
      '22889 蓝色 2×6 倒斜面：左侧围。倒槽朝内（+z）容纳 POLICE 门砖；' +
      '中段槽底凸点 y=3.5（供 15207 护板），首尾抬升凸点 y=5.5（供 3666 过桥板）。',
  });
  refs.islopeR = place(b, 'Step7 右侧围', '22889', 1, [3, 2.5, 4], {
    rot: 90, step: 7, id: 'p012',
    note: '22889 蓝色 2×6 倒斜面：右侧围，与左侧镜像。',
  });

  // ── Step 8：前后轮轴砖（中央凹槽 receptor 扣底盘/垫板底面）─────────────────
  refs.axleFront = place(b, 'Step8 前轮架', '18892', 0, [1, 0.5, 1], {
    rot: 90, under: true, step: 8, id: 'p013',
    note:
      '18892 黑色轮轴砖：前轮架。用中央凹槽凸点倒扣底盘底面（receptor），' +
      '外翼顶凸点落在 y=3.5，供前轮拱 50745 竖装；两端轮销伸出车侧（z=0.3 / z=5.7）。',
  });
  refs.axleRear = place(b, 'Step8 后轮架', '18892', 0, [9, -0.5, 1], {
    rot: 90, under: true, step: 8, id: 'p014',
    note:
      '18892 黑色轮轴砖：后轮架。倒扣在 Step 3 红色 3021 垫板底面（y=0.5），' +
      '因此整体比前轮架低 1 片，外翼顶凸点在 y=2.5，后轮拱顶面因此落在 y=5.5。',
  });

  // ── Step 9：车头红色顶板（压在发动机与车头 SNOT 砖上）────────────────────
  refs.hoodRedPlate = place(b, 'Step9 车头红板', '3021', 4, [0, 5.5, 2], {
    rot: 0, step: 9, id: 'p015',
    note:
      '3021 红色 2×3 板：压在前甲板（x0..3, z2..4, y 5.5..6.5）。' +
      '它同时是前机盖 93606 的 mid 档（底孔 ly=1 → y=6.5）支撑面，也是 Step 29 深蓝垫板的基底。',
  });

  // ── Step 10：左右薄壁护板（坐进倒斜面中段凹槽 y=3.5）──────────────────────
  refs.panelL = place(b, 'Step10 左护板', '15207', 72, [4, 3.5, 1], {
    rot: 0, step: 10, id: 'p016',
    note: '15207 深灰 1×4×1 薄壁护板：坐进左侧围 22889 的中段凹槽（y=3.5），薄壁贴靠外侧。',
  });
  refs.panelR = place(b, 'Step10 右护板', '15207', 72, [4, 3.5, 4], {
    rot: 180, step: 10, id: 'p017',
    note: '15207 深灰薄壁护板：右侧围，与左侧镜像（rot 180 使薄壁朝外）。',
  });

  // ── Step 11~12：左右 POLICE 门砖（顶面 y=6.5，与全车上沿共面）──────────────
  refs.policeL = place(b, 'Step11 左车门', '3010', 1, [4, 3.5, 0], {
    rot: 0, step: 11, id: 'p018',
    note: '3010 蓝色 1×4 砖（POLICE 印刷位）：左车门，坐在左侧围外排凹槽，顶面凸点 y=6.5。',
  });
  refs.policeR = place(b, 'Step12 右车门', '3010', 1, [4, 3.5, 5], {
    rot: 0, step: 11, id: 'p019',
    note: '3010 蓝色 1×4 砖（POLICE 印刷位）：右车门，顶面凸点 y=6.5。',
  });

  // ── Step 13：前后横向过桥板（跨接左右倒斜面首尾抬升端 y=5.5）──────────────
  refs.bridgeFront = place(b, 'Step13 前过桥', '3666', 1, [3, 5.5, 0], {
    rot: 90, step: 13, id: 'p020',
    note:
      '3666 蓝色 1×6 板：前横向过桥，横跨左右倒斜面的首端抬升凸点（y=5.5）。' +
      '顶面 y=6.5 同时压住发动机 3002 的 x=3 排，并承接挡风玻璃 57783。',
  });
  refs.bridgeRear = place(b, 'Step13 后过桥', '3666', 1, [8, 5.5, 0], {
    rot: 90, step: 13, id: 'p021',
    note: '3666 蓝色 1×6 板：后横向过桥，横跨左右倒斜面尾端抬升凸点（y=5.5），顶面 y=6.5。',
  });

  // ── Step 14：四个轮拱（前拱顶面 y=6.5，后拱顶面 y=5.5）────────────────────
  refs.mudFL = place(b, 'Step14 前左轮拱', '50745', 15, [0, 1.5, 0], {
    rot: 180, step: 14, id: 'p022',
    note:
      '50745 白色轮拱：前左。两颗底孔咬在前轮架外翼顶凸点（y=3.5），拱顶凸点 y=6.5。' +
      '拱脚从 y=1.5 起（低于胎顶），拱洞真正套住轮胎上缘；拱唇悬挑于 z=-0.4..0。',
  });
  refs.mudFR = place(b, 'Step14 前右轮拱', '50745', 15, [0, 1.5, 4], {
    rot: 0, step: 14, id: 'p023',
    note: '50745 白色轮拱：前右，拱顶凸点 y=6.5，拱唇悬挑于 z=6..6.4。',
  });
  refs.mudRL = place(b, 'Step14 后左轮拱', '50745', 15, [8, 0.5, 0], {
    rot: 180, step: 14, id: 'p024',
    note:
      '50745 白色轮拱：后左。底孔咬在后轮架外翼顶凸点（y=2.5），拱顶凸点 y=5.5——' +
      '比前拱低 1 片，正是给 Step 27 的 32059 车尾楔形板（1 片厚）留的层高。',
  });
  refs.mudRR = place(b, 'Step14 后右轮拱', '50745', 15, [8, 0.5, 4], {
    rot: 0, step: 14, id: 'p025',
    note: '50745 白色轮拱：后右，拱顶凸点 y=5.5。',
  });

  // ── Step 15：仪表盘斜砖（压在前过桥中央，斜面朝向座舱 +x）────────────────
  refs.dashboard = place(b, 'Step15 仪表盘', '85984', 72, [3, 6.5, 2], {
    rot: 90, step: 15, id: 'p026',
    note: '85984 深灰 1×2×⅔ 斜面砖：仪表盘，压在前过桥 3666 中央（y=6.5），斜面朝向座舱 +x。',
  });

  return refs;
}

/**
 * Step 45：四组车轮（8 件）——4×11208 轮辋扣轮销，4×11209 轮胎套轮辋。
 *
 * 【轮销是轴向连接器，不是朝上凸点】
 * `18892` 的轮销 `kind: "pin"`、朝向 `-z`（沿车宽向外）。`11208` 的轴孔在默认姿态
 * （up=`+y`）朝 `+z`，**必须 `up: "-y"` 才能把轴孔翻到 `-z`**，与轮销同向。
 * 实测四种 up 下的轴孔朝向：
 *   up `+y` → 轴孔 `+z`（与销 `-z` 反向，snapPart 直接抛「方向不匹配」）
 *   up `-y` → 轴孔 `-z` ✓（本模块采用）
 *   up `+z` → 轴孔 `-y`；up `-z` → 轴孔 `+y`
 * 换成 `rot: 90` 之类也不行：`rot` 管的是水平面内转向，转不动「盘面朝天/朝地」这件事。
 *
 * 【为什么这个朝向是对的】
 * 轮盘立在 z 向、只厚 1 格（z 5.2..6.2），才嵌得进轮拱与车轮井之间；
 * 若按 rot 0 以外的姿态把 3 格长的轮胎转向 x（车长），前轮胎会跨到 x[0.5, 3.5]，
 * 直接穿进 22889 侧围（x[3,9], z[4,6]）。
 *
 * `11208`/`11209` 是 `offGrid: true` 的圆盘件，轮心允许落在半格（z=5.2），
 * 该坐标由 snapPart 从轮销解出，不是手写。
 *
 * @param {object} b     createBuilder 实例
 * @param {object} refs  需含 axleFront / axleRear
 * @returns {object} refs（补充 wheels 数组）
 */
export function buildWheels(b, refs = {}) {
  const { axleFront, axleRear } = refs;
  if (!axleFront || !axleRear) {
    throw new Error('buildWheels：refs 里缺少 axleFront / axleRear，请先调用 buildChassisAndCabin');
  }

  // 18892 的两颗轮销固定是 stud #8（-z 侧 / 车左）与 #9（+z 侧 / 车右）
  const AXLE_PINS = [8, 9];
  const wheels = [];
  const axles = [
    { key: 'F', axle: axleFront, label: '前' },
    { key: 'R', axle: axleRear, label: '后' },
  ];

  for (const { key, axle, label } of axles) {
    for (let s = 0; s < AXLE_PINS.length; s++) {
      const pin = AXLE_PINS[s];
      const side = pin === 8 ? '左' : '右';
      const rimId = `w${key}${s}1`;
      const tyreId = `w${key}${s}2`;

      const rim = b.tryAdd('11208', 71, {
        on: axle.id,
        stud: pin,
        receptor: 0,
        up: '-y',
        step: 45,
        id: rimId,
        note: `11208 浅灰轮辋：${label}${side}轮，扣在 18892 的轮销上；盘轴由销定向（沿世界 z），轮面自然立起。`,
      });
      if (!rim.ok) throw new Error(`[Step45 ${label}${side}轮辋] 11208：${rim.message}`);

      const tyre = b.tryAdd('11209', 0, {
        on: rimId,
        stud: 0,
        receptor: 0,
        up: '-y',
        step: 45,
        id: tyreId,
        note: `11209 黑色轮胎：${label}${side}轮，套在 11208 轮辋凸缘上，胎孔与轮辋同轴。`,
      });
      if (!tyre.ok) throw new Error(`[Step45 ${label}${side}轮胎] 11209：${tyre.message}`);

      wheels.push(rim.part, tyre.part);
    }
  }

  refs.wheels = wheels;
  return refs;
}
