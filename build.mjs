// 打包成单个自包含 HTML：dist/viewer.html
//
// **样式顺序是这个构建的关键**，顺序错了会出现"规则写了但不生效"的静默失败：
//   1. src/viewer/style.css        工作台基础样式（历史累积）
//   2. src/viewer/style-v3.css     布局承载 + 设计令牌（#stage/#topbar/#panel 等）
//   3. 子模块样式（零件库 / 装配 UI）——它们有自己的一套定位（如 .wb-asm-rail 的
//      absolute+top:50%），会在同优先级下覆盖前面写过的规则
//   4. src/viewer/style-v3-override.css   **最后**：专门覆盖子模块的定位
//
// 为什么拆成 2 和 4 两个文件：v3 的令牌（--v3-*）必须早于子模块，这样子模块里的
// var(--accent) 能拿到暖棕；但 v3 对 .wb-asm-rail 这类子模块内部元素的**定位覆盖**
// 必须晚于子模块，否则被同优先级规则盖掉（实测：写了 position:static 但
// 计算值仍是 absolute，rail 压住状态条 33px）。
import * as esbuild from 'esbuild';
import fs from 'fs';
import path from 'path';
import { mergeCatalogParts } from './src/core/core.js';
import { assembleViewerCss, buildCatPatchScript } from './src/viewer/build-utils.mjs';
import { bakeHybridModelGeometries } from './src/core/export/ldraw-bundle.js';

const _curatedParts = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts;
const _extParts = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts;
const cat = { parts: mergeCatalogParts(_extParts, _curatedParts, {}) };
const excludeHugeBaked = new Set(['41539', '3036', '35', '36', '11209', '28324']);
const priorityPartIds = [
  '3001', '3020', '3023', '3004', '3005', '3022', '3710', '3062b', '3941',
  '3037', '3039', '3700', '60470', '48336', '584', '87087',
  '4733', '11211', '99780', '99781', '3068b', '3024', '3003',
  '3010', '60596', '3622', '3065', '60623', '3041', '3021',
  '22885', '99206', '41769', '41770', '24299', '24307', '60478', '63868',
  '44301', '3795', '3031',
  // 示例模型用件（60239 v3 / lantern v10 / mecha / cottage / trex / 31062-bird）
  '11208', '11303', '15207', '15573', '18892', '22889', '2412a',
  '2420', '2431', '2432', '27263', '29119', '29120', '3002',
  '3023b', '30414', '3069b', '32059', '34103', '35480', '3626b', '3666',
  '4032', '4070', '4073', '4162', '43722a', '43723a', '4740', '47456',
  '50745', '52107', '54200', '57783', '59900', '60477', '73081', '73200',
  '76382', '85984', '87609', '93273', '93606', '98138', '98281',
  // 31062 机器小鸟专用件（确保离线单文件含全部 35 种零件真实 LDraw 几何）
  '4032a', '6091', '2540', '14417', '14704', '2412b', '18674',
  '24201', 'u9158', '3623', '3070b', '11291', '61678', '30367b',
  // 零件库高频品类补充（车轮/轮毂/拱门/弧斜面/支架/人仔等）
  '11477', '15068', '2456', '3043', '4081b', '3659', '6182', '3307',
  '6014', '6015', '56902', '42610', '27261', '92946', '32952', '18677',
  '2444', '60897',
].filter((id) => !excludeHugeBaked.has(id));
const priorityPoses = [
  { part: '73200', color: 272, pose: 'seated-v1' },
  { part: '76382', color: 212, pose: 'arms-forward-v1' },
];
// 发布产物只依赖仓库内的 .dat 和按件几何。精选 .dat 缺件时用同一份已跟踪的二进制资产，
// 不让工作站私有的 ldraw-full 镜像决定哪个示例能在 file:// 下使用真实几何。
const priorityParts = [...priorityPartIds.map((part) => ({ part, color: 16 })), ...priorityPoses];
const embedded = bakeHybridModelGeometries({ parts: priorityParts }, cat, {
  roots: [path.resolve('catalog/ldraw')],
});
const roundGroups = (groups) => Object.fromEntries(Object.entries(groups || {}).map(([color, data]) => [
  color, data.map((v) => Math.round(v * 1000) / 1000),
]));
const bakedData = Object.fromEntries(Object.entries(embedded.data).map(([key, row]) => [
  key, { groups: roundGroups(row.groups), lines: roundGroups(row.lines) },
]));
if (embedded.noDat.length) {
  throw new Error(`[build] 离线示例缺少几何资产：${embedded.noDat.join(', ')}`);
}
const ldrawBakedScript = `<script>window.__LDRAW_BAKED__=${JSON.stringify({ data: bakedData }).replace(/</g, '\\u003c')};</script>`;

let catPatchScript = '';
try {
  catPatchScript = buildCatPatchScript(cat, { precision: 4, rootDir: path.resolve('.') });
} catch (e) {
  console.warn(`[build] 目录补丁生成失败：${e.message}`);
}

/**
 * 精选真实几何包（`catalog/ldraw-pack.json`，由 tools/build-ldraw-pack.mjs 生成）。
 *
 * 上面那 33 件是「模型内嵌烘焙」，只覆盖示例模型用到的零件；库里 4605 件里其余
 * 精选件（165 件的 .dat 依赖闭包，522 个文件，gzip 后约 0.12MB）走这个包。
 * 内联进单文件后仍然**完全离线**：不联网、不读盘、不需要服务器。
 *
 * 包不存在时构建不失败——查看器会回退参数化，并在 UI 上如实标注「真实几何包缺失」。
 * 那不是"修好了"，所以这里打一条显眼的警告。
 */
let ldrawPackScript = '';
const PACK_FILE = 'catalog/ldraw-pack.json';
if (fs.existsSync(PACK_FILE)) {
  const raw = fs.readFileSync(PACK_FILE, 'utf8');
  const meta = JSON.parse(raw);
  ldrawPackScript = `<script>window.__LDRAW_PACK__=${raw.replace(/</g, '\\u003c')};</script>`;
  console.log(`[build] 精选真实几何包：${meta.files} 个 .dat，${meta.curatedParts?.length ?? 0} 件，`
    + `gzip ${(meta.bytesGz / 1024).toFixed(0)} KB`);
} else {
  console.warn(`[build] 缺少 ${PACK_FILE}：库卡/详情/舞台将对全部零件使用参数化外形（真实几何缺失）。`
    + `运行 node tools/build-ldraw-pack.mjs 重新生成。`);
}

/**
 * 全库**按件真实几何**清单（`catalog/geom/index.json`，由 tools/build-geom-assets.mjs 生成）。
 *
 * 只内联清单（id → [tris, gzBytes]），**绝不内联几何本体**：全库量化后 gzip 约 60–85 MB，
 * 单件平均 ~20 KB，按件 fetch 才是「打开即可用」的做法。内联清单让页面**不用先请求** index.json
 * 就知道「哪些件有官方几何」，于是库列表的「可添加」过滤是同步的。
 *
 * 索引缺失时**不崩**：打印警告，全库回退参数化外形（并如实标注），
 * 与「真实几何包缺失」的处理保持一致 —— 缺资产是缺数据，不是构建失败。
 *
 * 两个环境变量（自测/部署用，默认就是仓内相对路径）：
 *   BRICKKIT_GEOM_DIR  index.json 所在目录（默认 catalog/geom）
 *   BRICKKIT_GEOM_URL  页面 fetch 单件几何用的 URL 前缀（默认与 GEOM_DIR 相同，相对 page URL）
 */
const GEOM_DIR = process.env.BRICKKIT_GEOM_DIR || 'catalog/geom';
const GEOM_URL = process.env.BRICKKIT_GEOM_URL || GEOM_DIR;
let geomAssetsScript = '';
const GEOM_INDEX = `${GEOM_DIR}/index.json`;
if (fs.existsSync(GEOM_INDEX)) {
  try {
    const raw = JSON.parse(fs.readFileSync(GEOM_INDEX, 'utf8'));
    const parts = {};
    let tris = 0;
    let gzBytes = 0;
    for (const [id, row] of Object.entries(raw.parts || {})) {
      // 完整清单（{tris,gzBytes,...}）与紧凑清单（[tris,gzBytes]）都吃
      const t = Array.isArray(row) ? Number(row[0]) : Number(row?.tris);
      const g = Array.isArray(row) ? Number(row[1]) : Number(row?.gzBytes);
      parts[id] = [Number.isFinite(t) ? t : 0, Number.isFinite(g) ? g : 0];
      tris += Number.isFinite(t) ? t : 0;
      gzBytes += Number.isFinite(g) ? g : 0;
    }
    const compact = {
      format: raw.format || 'brickkit-geom-assets',
      version: Number(raw.version) || 1,
      quantScale: Number(raw.quantScale) || 1000,
      base: GEOM_URL,
      generatedAt: raw.generatedAt || '',
      parts,
    };
    geomAssetsScript = `<script>window.__GEOM_ASSETS__=${JSON.stringify(compact).replace(/</g, '\\u003c')};</script>`;
    console.log(`[build] 全库按件几何清单：${Object.keys(parts).length} 件，`
      + `声明 ${(tris / 1000).toFixed(0)}k 三角形 / gzip ${(gzBytes / 1024 / 1024).toFixed(1)} MB（按件懒加载，不内联）`);
  } catch (err) {
    console.warn(`[build] ${GEOM_INDEX} 解析失败（${err.message}）：全库按件几何不可用，回退参数化外形`);
  }
} else {
  console.warn(`[build] 缺少 ${GEOM_INDEX}：页面只能对「内嵌烘焙 + 精选包」显示真实几何，`
    + `其余件一律参数化外形（UI 会如实标注「真实几何待加载/不可用」）。`
    + `生成命令：node tools/build-geom-assets.mjs`);
}

/**
 * 可添加零件权威清单（`catalog/editable-parts.json`）。
 *
 * 只内联 kept 的件号数组（约 30 KB）：零件库默认只列这批件，
 * 派生兜底（逐件跑 partConnectors 判接口数）保留在 catalog-index.js，缺清单时照样能算。
 */
let editableScript = '';
const EDITABLE_FILE = 'catalog/editable-parts.json';
if (fs.existsSync(EDITABLE_FILE)) {
  try {
    const raw = JSON.parse(fs.readFileSync(EDITABLE_FILE, 'utf8'));
    const kept = (raw.kept || []).map(String);
    const payload = {
      format: raw.format || 'brickkit-editable-parts',
      version: Number(raw.version) || 1,
      counts: raw.counts || null,
      kept,
    };
    editableScript = `<script>window.__EDITABLE_PARTS__=${JSON.stringify(payload).replace(/</g, '\\u003c')};</script>`;
    console.log(`[build] 可添加零件清单：${kept.length} 件（全库 ${raw.counts?.catalog ?? '?'}，剔除 ${raw.counts?.dropped ?? '?'}）`);
  } catch (err) {
    console.warn(`[build] ${EDITABLE_FILE} 解析失败（${err.message}）：零件库退回「逐件按连接器现算」口径`);
  }
} else {
  console.warn(`[build] 缺少 ${EDITABLE_FILE}：零件库的可添加过滤退回按连接器现算（较慢，但结果同源）`);
}

const r = await esbuild.build({
  entryPoints: ['src/viewer/main.js'],
  bundle: true,
  minify: true,
  format: 'iife',
  write: false,
  target: 'es2020',
  loader: { '.json': 'json' },
  legalComments: 'none',
  // 浏览器专用精确 define：只把 `import.meta.dirname` 置为 undefined。
  //
  // 为什么需要：目录覆盖层定位（src/core/catalog/merge.js 的 moduleProjectRoot）用
  // `import.meta.dirname` 找「与来源模块同源的项目根」。浏览器 bundle 是 IIFE 格式，
  // esbuild 会把 `import.meta` 置空并打印 `[empty-import-meta]` 警告（构建仍成功、产物正确，
  // 只是噪声）。这里**精确**定义这一个字段 → 编译成 `void 0`，零警告；
  // 运行时 `moduleProjectRoot()` 因 `here` 为空直接返回 null（浏览器本来就没有 fs，
  // 覆盖层加载路径整体短路），语义不变。
  //
  // 约束：① 不改 output format（仍是 iife）；② 不静默过滤警告；③ 不替代其他 import.meta 字段
  // （只定义 `import.meta.dirname` 这一个）；④ Node 侧（不走本 bundle）行为完全不受影响。
  define: { 'import.meta.dirname': 'undefined' },
});
const js = r.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');

const css = assembleViewerCss(path.resolve('.'), { onWarn: (msg) => console.warn(msg) });

const html = fs.readFileSync('src/viewer/template.html', 'utf8')
  .replace('/*CSS*/', () => css)
  // <!--MODEL--> 在页面里承担"内嵌模型/几何"的位置；包必须与它同批注入，
  // 否则启动时 __LDRAW_GEOM__ 先于 __LDRAW_PACK__ 存在，建场景会先按参数化跑一批。
  // 注入几何与包之后**再留一个 model 槽**：
  // 旧实现把 <!--MODEL--> 一次用掉，导致 CLI 的 embed() 再 replace 时打空 ——
  // 于是 `brickkit render` 对任何模型都渲染同一张默认页（两个不同模型产出逐字节相同的 PNG）。
  // 现在 build 保留 <!--MODEL_SLOT-->，embed() 优先填这个槽。
  // 顺序：内嵌烘焙 → 按件几何清单 → 可添加清单 → 精选包 → 模型槽。
  // 清单必须早于包：启动时 display-geometry 用清单判断「这件是否可能拿到按件几何」，
  // 库列表的「可添加」过滤也在第一帧就要读到 __EDITABLE_PARTS__。
  .replace('<!--MODEL-->', () => ldrawBakedScript + catPatchScript + geomAssetsScript + editableScript + ldrawPackScript + '<!--MODEL-->')
  .replace('//JS', () => js);

fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/viewer.html', html);
console.log('dist/viewer.html', (html.length / 1024).toFixed(0) + ' KB', 'baked parts:', Object.keys(bakedData).length);
