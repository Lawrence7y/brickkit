#!/usr/bin/env node
/**
 * Phase 25-B：BrickKit 公开 Beta 的**离线可重复打包**入口。
 *
 *   node tools/build-beta.mjs                      # 首页/拍摄页六文件 + 全部模型素材 → out/beta
 *   node tools/build-beta.mjs --assets-only        # 只产出 assets（models/images/manuals），不复制首页六文件
 *   node tools/build-beta.mjs --assets-only --reuse-assets
 *                                                  # 严格复用已验证、且来源 sha256 未变化的资产（前端迭代用）
 *   node tools/build-beta.mjs --out out/beta       # 目标目录只能落在仓库内（默认 out/beta）
 *   node tools/build-beta.mjs --help
 *
 * ── 为什么要这样一个工具 ────────────────────────────────────────────────────
 * Beta 包必须能「拿到仓库就重跑一遍、产物完全对得上」：不联网、不读历史 `out/` 产物、
 * 不依赖 cwd、不写 `dist/`、不碰用户其它文件。因此本工具把三件事做得非常显式：
 *
 *   1. **输入与产物都是白名单**：输入只读 `beta/`（A/C 六文件）、`examples/`（三套精修模型、
 *      灯笼真值照片）、`catalog/`、`dist/viewer.html`、`cli/brickkit.mjs`；产物只写
 *      `out/beta/{index.html,style.css,home.js,photos.html,photos.js,photos.css}`、
 *      `out/beta/models/*`、`out/beta/images/*`、`out/beta/manuals/*` 与清单 `.beta-build.json`。
 *      白名单以外的文件（用户放在 out/beta 里的任何东西）一律不读、不覆盖、不删除。
 *   2. **先暂存再交付**：所有产物先写进 `out/.beta-stage-*`，逐个校验通过后才复制进目标目录，
 *      中途失败不会留下半套包（目标目录里只会出现「校验过的完整文件」）。
 *   3. **每个产物都真的被量过**：PNG 必须 1000×800、带 alpha 通道、透明底、内容不贴边（防裁切）；
 *      PDF 必须能被 pdfjs 解析、页页 842×595（A4 横版）；模型 HTML 必须内嵌真实 LDraw 几何
 *      （`__LDRAW_GEOM__` + `__GEOM_PARAM__=false`，且 CLI 报 `noDat === 0`）；照片必须真的转成竖直。
 *
 * ── 可重复的边界 ────────────────────────────────────────────────────────────
 * 同一份输入（同一 `dist/viewer.html`、同一模型、同一 CLI）重复构建时：`.brick.json` 是逐字节拷贝、
 * `models/*.html` 与 `images/*.png` 实测 sha256 完全一致（同一 HTML 同一机位连截两次哈希相同）。
 * `manuals/*.pdf` 由 Chromium 的 `page.pdf()` 产出，内嵌 `CreationDate/ModDate`，因此**不是逐字节可重复**；
 * 可重复的是内容（页数/页幅/排版）。清单里存的是每次实际产物的 sha256，不假装 PDF 稳定。
 * `--reuse-assets` 的复用条件是「来源指纹 + 产物 sha256 + 上次校验」三项全对。改本工具自身的
 * 生成逻辑（而不是输入）时，必须升 `SCHEMA`，让旧清单整体失效——否则会复用旧逻辑产出的资产。
 *
 * ── 为什么 PNG 要二次截图 ───────────────────────────────────────────────────
 * `cli render` 的截图走 Playwright 元素截图且不开 `omitBackground`，产物是不带 alpha 的
 * 合成图（背景被合成为白）。Beta 契约要求「透明底」，而 CLI 没有暴露该开关；因此在
 * **同一份 CLI 生成的 `models/<id>.html`**（内嵌真实 LDraw 几何）上，用 `#shot=1` 同一套
 * 相机参数再截一次 `#c` 画布并 `omitBackground: true`，得到真正的 RGBA。
 * `cli render` 仍然被调用：它负责证明「CLI 渲染通道能出图」，并用其输出核对尺寸与不空图；
 * 交付的是那张带 alpha 的同机位截图（两者是同一场景、同一相机）。
 *
 * ── 透明底为什么必须「真截图」而不是抠图 ───────────────────────────────────
 * 这台查看器在 SHOT 模式会画一层**接触阴影**（半透明黑），并且模型本身也有白色/灰色零件。
 * 用「把背景色抠掉」的做法，会把阴影抠成灰块、或把白零件和浅灰零件一起吃掉。
 * 只有 `omitBackground` 的真实 alpha 通道能同时保住零件与阴影。
 *
 * ── 灯笼原始初稿的口径（防锚定）─────────────────────────────────────────────
 * `lantern-draft.*` 只来自 `tools/eval-candidate-reachability.mjs` 的
 * `loadSuiteCatalog / selectSpecs('lantern') / diagnoseSample(...)` 返回的 `visualHull.model`：
 * 即「4 张实拍照片 + 明确 10×10×36 尺寸、`partAccurate: true`、无 BOM、无人工先验」的
 * 原始基线。**不读 truth、不读历史分数、不做结构搜索**。初稿的 parts 原样保留，只补展示用
 * 元数据（名称/说明/`draft: true`/声明尺寸），用来和 v10 精修版明确区分。
 *
 * ── 退出码 ──────────────────────────────────────────────────────────────────
 *   0  构建成功（或 `--help`）
 *   1  构建失败：输入缺失/模型与契约不符/CLI 渲染失败/产物校验失败
 *   2  参数错误：未知参数、缺实参、`--out` 越界或指向受保护目录
 *
 * 导出的函数全部是纯的或显式接收 `root`；被测试 import 时**不产生任何副作用**
 * （只有以本文件为入口执行时才跑 `main`）。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 清单格式版本。任何字段语义变化都要升版本，旧清单随之失效（宁可重跑，不冒用旧资产）。 */
export const SCHEMA = 'brickkit-beta-build/1';

export const USAGE = `BrickKit Beta 离线打包（Phase 25-B）

用法：
  node tools/build-beta.mjs [--out out/beta] [--assets-only] [--reuse-assets]
  node tools/build-beta.mjs --help

参数：
  --out <相对路径>   目标目录，默认 out/beta。必须是仓库内相对路径，且不得指向 dist/ 等受保护目录。
  --assets-only      只产出模型素材（models/ images/ manuals/），不要求也不复制首页六文件。
  --reuse-assets     严格复用目标目录里「已验证、且来源 sha256 与生成参数都没变」的资产；
                     任一条件不满足就重新生成那个资产（不是整包跳过）。
  --help, -h         打印本帮助并退出 0。

输入（只读，全部仓库相对路径）：
  beta/{index.html,style.css,home.js,photos.html,photos.js,photos.css}   首页/拍摄页六文件（--assets-only 时不要求）
  examples/cottage.brick.json                     林间小屋 77 件 / 15 步
  examples/lantern.reconstructed.v10.brick.json   粉紫灯笼 88 件 / 16 步
  examples/mecha.reconstructed.brick.json         四翼机甲 87 件 / 12 步
  examples/lantern-photos-gt/lantern_gt_side_flat_1.jpg + examples/lantern.photos.gt.json
                                                  灯笼原始照片（初稿的诊断输入）与展示照片
  catalog/{parts.json,parts-ldraw.json,colors.json} + catalog/ldraw[-full]/
  dist/viewer.html                                由 npm run build 产出；缺失即报错，本工具不改 dist/
  cli/brickkit.mjs                                 viewer / render / booklet 三个子命令

产物（out/beta 下，只有白名单内的路径会被写）：
  index.html style.css home.js photos.html photos.js photos.css
  models/{cottage,lantern,mecha,lantern-draft}.html          单文件工作台（内嵌真实 LDraw 几何）
  models/{cottage,lantern,mecha,lantern-draft}.brick.json    可编辑数据
  images/{cottage,lantern,mecha}.png                         1000×800 透明底 3/4 视角
  images/cottage-exploded.png                                1000×800 透明底模块爆炸图
  images/lantern-draft.png                                   1000×800 透明底，视角与 lantern.png 一致
  images/lantern-photo.jpg                                   校正朝向后的竖直照片
  manuals/{cottage,lantern,mecha}.pdf                        A4 横版拼装图纸
  .beta-build.json                                           资产来源指纹/校验结果清单（供 --reuse-assets）

退出码：0 成功 / 1 构建失败 / 2 参数错误。
`;

// ── 常量：输入与产物白名单 ───────────────────────────────────────────────────

/** 首页六文件的源（仓库根的 `beta/`）与目标（out/beta 根目录，扁平）。 */
export const SITE_FILES = Object.freeze([
  'index.html', 'style.css', 'home.js', 'photos.html', 'photos.js', 'photos.css',
]);

export const SITE_SOURCE_DIR = 'beta';

/** 展示照片的源文件（契约点名的那张）。 */
export const PHOTO_SOURCE = 'examples/lantern-photos-gt/lantern_gt_side_flat_1.jpg';

/** 灯笼初稿的诊断输入：照相机位清单 + 照片目录（尺寸由 SUITE_MODELS 声明为 10×10×36）。 */
export const DRAFT_PHOTOS = 'examples/lantern.photos.gt.json';
export const DRAFT_PHOTO_DIR = 'examples/lantern-photos-gt';

/** 三套精修模型的契约：文件名与件数/步数必须对得上，对不上直接失败（说明输入被换过）。 */
export const MODEL_SPECS = Object.freeze({
  cottage: Object.freeze({
    source: 'examples/cottage.brick.json',
    parts: 77,
    steps: 15,
    label: '林间小屋',
    note: '门框精细碰撞未完全验证；可开门、屋顶可整体取下。',
  }),
  lantern: Object.freeze({
    source: 'examples/lantern.reconstructed.v10.brick.json',
    parts: 88,
    steps: 16,
    label: '粉紫灯笼（v10 精修）',
    note: '45° 对角双轴镜像对称 + 端盖穿芯咬合的人工整理重建。',
  }),
  mecha: Object.freeze({
    source: 'examples/mecha.reconstructed.brick.json',
    parts: 87,
    steps: 12,
    label: '四翼机甲',
    note: '用 builder 与真实连接器重算扣合位置；外观仍需逐模块实拍验收。',
  }),
});

/** 灯笼原始初稿：无源文件，由照片基线现场生成。 */
export const DRAFT_SPEC = Object.freeze({
  id: 'lantern-draft',
  label: '粉紫灯笼 · 照片自动初稿',
  /** SUITE_MODELS 声明的绝对尺寸（片为 y）。初稿校验必须证明它确实是这个尺寸。 */
  dims: Object.freeze({ xStuds: 10, zStuds: 10, yPlates: 36 }),
  basename: 'lantern-draft',
});

/** 3/4 视角（三张精修图、初稿图共用同一机位；初稿图与 lantern.png 必须视角一致）。 */
export const RENDER_VIEW = Object.freeze({ az: 35, el: 26, w: 1000, h: 800 });
/** 小屋模块爆炸图：68% + module 模式，实测不裁边（四边留白 ≥ 45px）。 */
export const EXPLODE_VIEW = Object.freeze({ ...RENDER_VIEW, explode: 68, emode: 'module' });
export const IMAGE_SIZE = Object.freeze({ width: RENDER_VIEW.w, height: RENDER_VIEW.h });

/**
 * 产物计划。顺序即依赖顺序：`copy-model`/`draft-model` 先落地 `.brick.json`，
 * 再 `viewer` 出对应 HTML（内嵌真实 LDraw 几何），最后 `render` 才能从该 HTML 截透明图。
 */
export const ASSET_SPECS = Object.freeze([
  // 可编辑数据（四套）
  Object.freeze({ rel: 'models/cottage.brick.json', kind: 'copy-model', model: 'cottage' }),
  Object.freeze({ rel: 'models/lantern.brick.json', kind: 'copy-model', model: 'lantern' }),
  Object.freeze({ rel: 'models/mecha.brick.json', kind: 'copy-model', model: 'mecha' }),
  Object.freeze({ rel: 'models/lantern-draft.brick.json', kind: 'draft-model', model: 'lantern-draft' }),
  // 单文件工作台（四套）
  Object.freeze({ rel: 'models/cottage.html', kind: 'viewer', model: 'cottage' }),
  Object.freeze({ rel: 'models/lantern.html', kind: 'viewer', model: 'lantern' }),
  Object.freeze({ rel: 'models/mecha.html', kind: 'viewer', model: 'mecha' }),
  Object.freeze({ rel: 'models/lantern-draft.html', kind: 'viewer', model: 'lantern-draft' }),
  // 透明底 1000×800 图（三套精修 + 小屋爆炸 + 灯笼初稿）
  Object.freeze({ rel: 'images/cottage.png', kind: 'render', model: 'cottage', view: RENDER_VIEW }),
  Object.freeze({ rel: 'images/lantern.png', kind: 'render', model: 'lantern', view: RENDER_VIEW }),
  Object.freeze({ rel: 'images/mecha.png', kind: 'render', model: 'mecha', view: RENDER_VIEW }),
  Object.freeze({ rel: 'images/cottage-exploded.png', kind: 'render', model: 'cottage', view: EXPLODE_VIEW }),
  Object.freeze({ rel: 'images/lantern-draft.png', kind: 'render', model: 'lantern-draft', view: RENDER_VIEW }),
  // 原始照片（竖直校正）
  Object.freeze({
    rel: 'images/lantern-photo.jpg',
    kind: 'photo',
    source: PHOTO_SOURCE,
    rotate: -90,
    quality: 86,
  }),
  // A4 横版图纸（三套精修）
  Object.freeze({ rel: 'manuals/cottage.pdf', kind: 'booklet', model: 'cottage' }),
  Object.freeze({ rel: 'manuals/lantern.pdf', kind: 'booklet', model: 'lantern' }),
  Object.freeze({ rel: 'manuals/mecha.pdf', kind: 'booklet', model: 'mecha' }),
]);

/** 资产清单文件（在目标目录里，dot 开头，避免被静态服务器当页面）。 */
export const MANIFEST_NAME = '.beta-build.json';

/**
 * 包的版本信息：来自仓库 `package.json` 的 `name` / `version`（只读，本工具不改它）。
 * 清单与 `--reuse-assets` 都按这份记录核对，旧执照/错版不复用。
 * @returns {{name:string, version:string}}
 */
export function readPackageVersion(root = ROOT) {
  const file = path.join(root, 'package.json');
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    throw new Error(`读不到 package.json（${file}）：${e.message}`);
  }
  const name = typeof pkg.name === 'string' ? pkg.name.trim() : '';
  const version = typeof pkg.version === 'string' ? pkg.version.trim() : '';
  if (!name || !version) throw new Error('package.json 缺少 name 或 version：无法记录候选版本');
  return Object.freeze({ name, version });
}

/** 清单里记录的版本信息是否与当前 package.json 一致（缺字段/错版都不算一致）。 */
export function versionMatches(manifestVersion, { name, version }) {
  return Boolean(manifestVersion && typeof manifestVersion === 'object'
    && manifestVersion.name === name && manifestVersion.version === version);
}

/** 与指纹绑定、必须当前的版本信息：name + version。 */
export function buildVersion(root = ROOT) {
  return readPackageVersion(root);
}

/** `out/beta` 下允许被本工具写入的全部相对路径（白名单；清单文件另算）。 */
export function plannedAssetPaths() {
  return ASSET_SPECS.map((s) => s.rel);
}

export function plannedSitePaths() {
  return SITE_FILES.map((f) => `${SITE_SOURCE_DIR}/${f}`);
}

/** `resolveTargetDir` 拒绝写入的仓库目录（源码/素材/构建产物）。 */
const PROTECTED_DIRS = Object.freeze([
  'dist', 'beta', 'catalog', 'src', 'cli', 'tools', 'test', 'examples', 'schema', 'docs', 'scripts', 'node_modules',
  'assets', 'bench', 'work',
]);

// ── 参数解析（纯函数，零 I/O）────────────────────────────────────────────────

/**
 * @param {string[]} argv 不含 node / 脚本路径
 * @returns {{out:string, assetsOnly:boolean, reuseAssets:boolean, help:boolean}}
 */
export function parseArgs(argv = []) {
  const out = { out: 'out/beta', assetsOnly: false, reuseAssets: false, help: false };
  const list = Array.isArray(argv) ? argv.map(String) : [];
  const boolFlags = new Map([['--assets-only', 'assetsOnly'], ['--reuse-assets', 'reuseAssets']]);
  let outExplicit = false;
  let isolatedSeen = false;
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (boolFlags.has(a)) { out[boolFlags.get(a)] = true; continue; }
    if (a === '--out') {
      const v = list[i + 1];
      if (v === undefined || v.startsWith('-')) throw new Error(`参数 --out 缺少实参（下一个是 ${JSON.stringify(v ?? null)}）`);
      out.out = v;
      outExplicit = true;
      i++;
      continue;
    }
    if (a === '--isolated-out') {
      if (isolatedSeen) throw new Error('参数 --isolated-out 不得重复');
      const v = list[i + 1];
      if (v === undefined || v === '' || v.startsWith('-')) throw new Error(`参数 --isolated-out 缺少实参（下一个是 ${JSON.stringify(v ?? null)}）`);
      out.isolatedOut = v;
      isolatedSeen = true;
      i++;
      continue;
    }
    throw new Error(`未知参数 ${JSON.stringify(a)}；可用：--out <路径> --isolated-out <新目录> --assets-only --reuse-assets --help`);
  }
  if (isolatedSeen && outExplicit) throw new Error('--isolated-out 与 --out 互斥');
  if (isolatedSeen && out.reuseAssets) throw new Error('--isolated-out 与 --reuse-assets 互斥（隔离构建要求全新目录）');
  return out;
}

/**
 * 把 `--out` 解析成仓库内绝对路径，并挡掉三种越界：绝对路径、仓库外、受保护目录。
 * 默认 `out/beta`；不接受 `dist/` 或任何源码目录（构建绝不修改它们）。
 */
export function resolveTargetDir(root, outArg = 'out/beta') {
  const raw = String(outArg ?? '').trim();
  if (!raw) throw new Error('--out 不能为空');
  if (path.isAbsolute(raw)) throw new Error(`--out 必须是仓库内相对路径（收到绝对路径 ${raw}）`);
  const target = path.resolve(root, raw);
  const rel = path.relative(root, target);
  if (!rel || rel === '.') throw new Error('--out 不能指向仓库根目录');
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`--out 必须位于仓库内（收到 ${raw}）`);
  if (rel === 'out') throw new Error('--out 不能是 out/ 本身：请给具体子目录（默认 out/beta），免得把页面文件写进共享的 out/ 根');
  const head = rel.split(path.sep)[0];
  if (PROTECTED_DIRS.includes(head)) {
    throw new Error(`--out 不能指向受保护目录 ${head}/（构建不改源码、素材与 dist）`);
  }
  return { abs: target, rel: rel.split(path.sep).join('/') };
}

/** 仓库相对路径（统一正斜杠，便于清单与日志）。 */
export function relFromRoot(root, absPath) {
  return path.relative(root, absPath).split(path.sep).join('/');
}

/**
 * 解析显式 `--isolated-out <新目录>`：允许仓库外的全新目录（含系统临时目录），
 * 拒绝已存在目标、缺失/符号链接父目录、以及经 realpath 指向仓库根 / out / 受保护目录的路径。
 */
export function resolveIsolatedTargetDir(root, isolatedArg) {
  const raw = String(isolatedArg ?? '').trim();
  if (!raw) throw new Error('--isolated-out 不能为空');
  const abs = path.resolve(raw);
  try {
    fs.lstatSync(abs);
    throw new Error(`--isolated-out 目标已存在：拒绝覆盖（${raw}）`);
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }
  const parent = path.dirname(abs);
  let pst;
  try {
    pst = fs.lstatSync(parent);
  } catch {
    throw new Error('--isolated-out 父目录不存在（不会递归创建父目录）');
  }
  if (pst.isSymbolicLink() || !pst.isDirectory()) {
    throw new Error('--isolated-out 父路径必须是真实存在的普通目录（拒绝符号链接）');
  }
  const parentReal = fs.realpathSync(parent);
  const rootReal = fs.realpathSync(root);
  const canonical = path.join(parentReal, path.basename(abs));
  const relToRoot = path.relative(rootReal, canonical);
  if (!relToRoot || relToRoot === '.') throw new Error('--isolated-out 不能指向仓库根目录');
  const insideRoot = !relToRoot.startsWith('..') && !path.isAbsolute(relToRoot);
  if (insideRoot) {
    const head = relToRoot.split(path.sep)[0];
    if (head === 'out' || PROTECTED_DIRS.includes(head)) {
      throw new Error(`--isolated-out 不能指向仓库 ${head}/ 目录`);
    }
  }
  return { abs: canonical, rel: '<isolated-beta>', isolated: true };
}

/** 创建构建暂存目录；隔离模式下暂存与 _tmp 全部落在目标目录内部，绝不回退到仓库 out/。 */
export function createBuildStage({ root, target }) {
  if (target?.isolated) {
    fs.mkdirSync(target.abs, { recursive: false });
    try {
      const stageDir = fs.mkdtempSync(path.join(target.abs, '.beta-stage-'));
      const tmpDir = path.join(stageDir, '_tmp');
      fs.mkdirSync(tmpDir, { recursive: true });
      return {
        stageDir,
        tmpDir,
        cleanup({ succeeded = false } = {}) {
          fs.rmSync(stageDir, { recursive: true, force: true });
          if (!succeeded) fs.rmSync(target.abs, { recursive: true, force: true });
        },
      };
    } catch (err) {
      fs.rmSync(target.abs, { recursive: true, force: true });
      throw err;
    }
  }
  const outRoot = path.join(root, 'out');
  fs.mkdirSync(outRoot, { recursive: true });
  const stageDir = fs.mkdtempSync(path.join(outRoot, '.beta-stage-'));
  const tmpDir = path.join(stageDir, '_tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  return {
    stageDir,
    tmpDir,
    cleanup() {
      fs.rmSync(stageDir, { recursive: true, force: true });
    },
  };
}

function cliArgPath(root, absPath) {
  const rel = relFromRoot(root, absPath);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : path.resolve(absPath);
}

// ── 构建前检查 ───────────────────────────────────────────────────────────────

/**
 * 纯检查：只接收「存在性/读文本」探针，方便单测直接用假文件系统跑，不碰真实磁盘。
 *
 * @param {object} opts
 * @param {(rel:string)=>boolean} opts.existsFile
 * @param {(rel:string)=>boolean} opts.existsDir
 * @param {(rel:string)=>string} opts.readText
 * @param {boolean} [opts.assetsOnly=false]
 * @returns {string[]} 问题清单（空数组 = 通过）
 */
export function preflightIssues({ existsFile, existsDir, readText, assetsOnly = false }) {
  const issues = [];
  const needFile = (rel, hint) => { if (!existsFile(rel)) issues.push(hint ? `缺少 ${rel}：${hint}` : `缺少文件 ${rel}`); };
  const needDir = (rel, hint) => { if (!existsDir(rel)) issues.push(hint ? `缺少目录 ${rel}：${hint}` : `缺少目录 ${rel}`); };

  needFile('cli/brickkit.mjs', 'Beta 素材必须由真实 CLI 生成，不能用旧 out/ 产物替代');
  if (!existsFile('dist/viewer.html')) {
    issues.push('缺少 dist/viewer.html：请先运行 npm run build（本工具只读 dist，不会修改它）');
  } else {
    // 只认真正的工作台壳：缺注入槽的旧/坏文件会让 viewer 静默生成没有模型的 HTML。
    const html = String(readText('dist/viewer.html') ?? '');
    if (!html.includes('<!--MODEL')) {
      issues.push('dist/viewer.html 里没有 <!--MODEL--> / <!--MODEL_SLOT--> 注入槽，疑似旧产物：请重新运行 npm run build');
    }
  }

  for (const file of ['catalog/parts.json', 'catalog/parts-ldraw.json', 'catalog/colors.json']) needFile(file);
  if (!existsDir('catalog/ldraw-full') && !existsDir('catalog/ldraw')) {
    issues.push('缺少 LDraw 几何目录 catalog/ldraw-full/ 或 catalog/ldraw/：viewer/render 需要真实 .dat 零件几何');
  }

  for (const [id, spec] of Object.entries(MODEL_SPECS)) needFile(spec.source, `契约要求的 ${id} 示例模型不存在`);
  needFile(PHOTO_SOURCE, '灯笼展示照片缺失');
  needFile(DRAFT_PHOTOS, '灯笼初稿需要照片机位清单');
  needDir(DRAFT_PHOTO_DIR, '灯笼初稿需要原始照片目录');
  needFile('tools/eval-candidate-reachability.mjs', '灯笼初稿只能由照片基线（visualHull.model）生成');

  needDir('node_modules/playwright', '请先 npm install（透明截图与 PDF 都依赖 playwright）');
  needDir('node_modules/sharp', '请先 npm install（照片竖直校正与透明 PNG 校验依赖 sharp，属 optionalDependency）');
  needFile('node_modules/pdfjs-dist/legacy/build/pdf.mjs', '请先 npm install（PDF 实体校验依赖 pdfjs-dist）');

  if (!assetsOnly) {
    for (const file of SITE_FILES) {
      needFile(`${SITE_SOURCE_DIR}/${file}`, '首页/拍摄页六文件由 25-A/25-C 交付；可先用 --assets-only 只产出素材');
    }
  }
  return issues;
}

/** 真实文件系统版本的 preflight。 */
export function preflight({ root = ROOT, assetsOnly = false } = {}) {
  const abs = (rel) => path.join(root, rel);
  return preflightIssues({
    assetsOnly,
    existsFile: (rel) => {
      try { return fs.statSync(abs(rel)).isFile(); } catch { return false; }
    },
    existsDir: (rel) => {
      try { return fs.statSync(abs(rel)).isDirectory(); } catch { return false; }
    },
    readText: (rel) => fs.readFileSync(abs(rel), 'utf8'),
  });
}

// ── 模型形状校验（输入约束 / 初稿口径）──────────────────────────────────────

/** 逐件最小形状检查：缺 `part/color/at` 的件会让 viewer 与 booklet 静默画丢。 */
function partShapeIssues(parts, label) {
  const issues = [];
  if (!Array.isArray(parts) || parts.length === 0) {
    issues.push(`${label} 没有 parts[]`);
    return issues;
  }
  const bad = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p || typeof p !== 'object') { bad.push(`#${i}`); continue; }
    if (typeof p.part !== 'string' || !p.part) { bad.push(`#${i}(part)`); continue; }
    if (p.color === undefined || p.color === null) { bad.push(`#${i}(${p.part}@color)`); continue; }
    if (!Array.isArray(p.at) || p.at.length !== 3 || p.at.some((v) => !Number.isFinite(Number(v)))) {
      bad.push(`#${i}(${p.part}@at)`);
    }
  }
  if (bad.length) issues.push(`${label} 有 ${bad.length} 件缺少 part/color/at：${bad.slice(0, 5).join('、')}`);
  return issues;
}

/**
 * 精修模型对契约（件数/步数）的形状校验。返回问题清单，空数组 = 通过。
 * @param {{parts:number, steps:number}} spec
 * @param {object} model
 */
export function checkModelShape(spec, model) {
  const issues = [];
  if (!model || typeof model !== 'object') return ['模型不是对象'];
  issues.push(...partShapeIssues(model.parts, '模型'));
  if (spec && Number.isInteger(spec.parts) && Array.isArray(model.parts) && model.parts.length !== spec.parts) {
    issues.push(`零件数 ${model.parts.length} 与契约要求的 ${spec.parts} 不一致（输入被替换过？）`);
  }
  if (spec && Number.isInteger(spec.steps)) {
    if (!Array.isArray(model.steps)) {
      issues.push(`缺少 steps[]（契约要求 ${spec.steps} 步）`);
    } else if (model.steps.length !== spec.steps) {
      issues.push(`步数 ${model.steps.length} 与契约要求的 ${spec.steps} 不一致`);
    }
  }
  if (model.format !== undefined && model.format !== 'brickbuild') issues.push(`format 必须是 brickbuild，实测 ${model.format}`);
  return issues;
}

/**
 * 灯笼初稿的校验：必须能证明「10×10×36、来自 photos-only 基线」，且 parts 是真件。
 * 初稿不接受 steps（那是精修版才有的整理结果）。
 */
export function checkDraftShape(model, { dims = DRAFT_SPEC.dims } = {}) {
  const issues = [];
  if (!model || typeof model !== 'object') return ['初稿不是对象'];
  issues.push(...partShapeIssues(model.parts, '初稿'));
  const d = model.meta && model.meta.visualHull && model.meta.visualHull.dims;
  if (!d || typeof d !== 'object') {
    issues.push('初稿缺少 meta.visualHull.dims：无法证明它来自声明尺寸的照片基线');
  } else {
    for (const key of ['xStuds', 'zStuds', 'yPlates']) {
      if (Number(d[key]) !== Number(dims[key])) {
        issues.push(`初稿声明尺寸 ${key}=${d[key]} 与契约 ${dims[key]} 不一致`);
      }
    }
  }
  return issues;
}

// ── 哈希 / 清单 / 复用 ──────────────────────────────────────────────────────

export function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function sha256File(file) {
  return sha256Buffer(fs.readFileSync(file));
}

/** 目录签名：只累加 (相对路径, 字节数)，37k 文件的 LDraw 全库也能 1 秒内跑完。 */
export function dirSignature(root, relDir) {
  const base = path.join(root, relDir);
  const rows = [];
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { walk(path.join(dir, entry.name), nextRel); continue; }
      if (!entry.isFile()) continue;
      const st = fs.statSync(path.join(dir, entry.name));
      rows.push(`${nextRel}\t${st.size}`);
    }
  };
  walk(base, '');
  rows.sort();
  return sha256Buffer(Buffer.from(rows.join('\n'), 'utf8'));
}

/** 资产来源指纹：kind + 参数 + 按路径排序的来源 sha256/目录签名。 */
export function computeFingerprint({ spec, sources = {}, params = null }) {
  const sorted = Object.fromEntries(Object.entries(sources).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const canonical = JSON.stringify({ schema: SCHEMA, rel: spec.rel, kind: spec.kind, params, sources: sorted });
  return sha256Buffer(Buffer.from(canonical, 'utf8'));
}

/** 读目标目录里的清单；不存在/坏 JSON/格式不符一律返回 null（当作没有可复用资产）。 */
export function readManifest(targetDir) {
  const file = path.join(targetDir, MANIFEST_NAME);
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || parsed.format !== SCHEMA) return null;
  if (!parsed.assets || typeof parsed.assets !== 'object') return null;
  return parsed;
}

/**
 * 严格复用判定：三项全对才复用 —— 来源指纹一致、目标文件 sha256 一致、上次校验 ok。
 * 任何一项不满足都只重生成这一条资产，而不是整包回退。
 */
export function assessAssetReuse({ manifest, spec, fingerprint, currentHash, version = null }) {
  if (!manifest || manifest.format !== SCHEMA) return { reusable: false, reason: 'manifest-missing' };
  // 旧版/错版清单整体不复用：版本信息不是当前 package.json 时，指纹再像也不盖章。
  if (version && !versionMatches(manifest.version, version)) return { reusable: false, reason: 'version-mismatch' };
  const rec = manifest.assets[spec.rel];
  if (!rec) return { reusable: false, reason: 'asset-absent' };
  // 条目自身版本也必须与当前 package.json 一致：同版本清单里混进一条旧版本资产，
  // 不能用旧字节冒充新版本（--reuse-assets 的「盖章」必须逐条成立，而不是只看顶层）。
  if (version && !versionMatches(rec.version, version)) return { reusable: false, reason: 'version-mismatch' };
  if (rec.fingerprint !== fingerprint) return { reusable: false, reason: 'sources-changed' };
  if (!rec.sha256 || rec.sha256 !== currentHash) return { reusable: false, reason: 'artifact-changed' };
  if (!rec.validation || rec.validation.ok !== true) return { reusable: false, reason: 'not-validated' };
  return { reusable: true, reason: 'verified' };
}

// ── 产物校验：PNG / PDF / 照片 ──────────────────────────────────────────────

async function loadSharp() {
  try {
    const mod = await import('sharp');
    return mod.default ?? mod;
  } catch (e) {
    throw new Error(`缺少 sharp（optionalDependency）：照片转向与透明 PNG 校验都需要它；先 npm install。原始错误：${e.message}`);
  }
}

/**
 * 透明 PNG 体检：尺寸、alpha 通道、透明底、非空图、不贴边（防裁切）。
 * @returns {Promise<{ok:boolean, errors:string[], stats:object}>}
 */
export async function inspectTransparentPng(buffer, {
  width = IMAGE_SIZE.width,
  height = IMAGE_SIZE.height,
  minInkRatio = 0.01,
  minTransparentRatio = 0.15,
  minMargin = 8,
} = {}) {
  const sharp = await loadSharp();
  const errors = [];
  let meta;
  try { meta = await sharp(buffer).metadata(); } catch (e) { return { ok: false, errors: [`无法解码 PNG：${e.message}`], stats: {} }; }
  if (meta.width !== width || meta.height !== height) {
    errors.push(`尺寸 ${meta.width}×${meta.height} 应为 ${width}×${height}`);
  }
  if (!meta.hasAlpha) errors.push('没有 alpha 通道（不是透明底）');
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const total = info.width * info.height;
  let ink = 0, clear = 0;
  let minX = info.width, minY = info.height, maxX = -1, maxY = -1;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const a = data[(y * info.width + x) * 4 + 3];
      if (a === 0) { clear++; continue; }
      if (a > 8) {
        ink++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  const inkRatio = total ? ink / total : 0;
  const transparentRatio = total ? clear / total : 0;
  if (inkRatio < minInkRatio) errors.push(`不透明内容只占 ${(inkRatio * 100).toFixed(2)}%（疑似空图/全透明）`);
  if (transparentRatio < minTransparentRatio) errors.push(`完全透明像素只占 ${(transparentRatio * 100).toFixed(1)}%（背景没透）`);
  const margins = maxX < 0 ? null : [minX, minY, info.width - 1 - maxX, info.height - 1 - maxY];
  if (!margins) {
    errors.push('找不到不透明内容（全透明）');
  } else if (Math.min(...margins) < minMargin) {
    errors.push(`内容贴边（四边留白 ${margins.join('/')}px，要求 ≥ ${minMargin}px），疑似被裁切`);
  }
  return {
    ok: errors.length === 0,
    errors,
    stats: {
      width: meta.width, height: meta.height, hasAlpha: Boolean(meta.hasAlpha),
      inkRatio: Number(inkRatio.toFixed(4)), transparentRatio: Number(transparentRatio.toFixed(4)),
      margins,
    },
  };
}

/** A4 横版：CSS @page 的 842×595pt（allowance 3pt）。 */
export const A4_LANDSCAPE = Object.freeze({ width: 841.92, height: 594.96, tolerance: 3 });

/**
 * PDF 体检：真实可解析、≥1 页、每页都是 A4 横版。读不到 pdfjs 就报错，
 * 不能把「没验证」当「通过」。
 */
export async function inspectPdf(file, { root = ROOT, minBytes = 50_000 } = {}) {
  const errors = [];
  let buf;
  try { buf = fs.readFileSync(file); } catch (e) { return { ok: false, errors: [`读不到 PDF：${e.message}`], stats: {} }; }
  if (buf.length < minBytes) errors.push(`PDF 只有 ${buf.length} 字节（要求 ≥ ${minBytes}：真实图纸含多页 LDraw 渲染，空壳 PDF 不算）`);
  if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') errors.push('文件头不是 %PDF-');
  const entry = path.join(root, 'node_modules/pdfjs-dist/legacy/build/pdf.mjs');
  if (!fs.existsSync(entry)) {
    return { ok: false, errors: [...errors, '缺少 pdfjs-dist，无法验证 PDF 是否真能打开'], stats: { bytes: buf.length } };
  }
  const pdfjs = await import(pathToFileURL(entry).href);
  let doc;
  try {
    doc = await pdfjs.getDocument({ data: new Uint8Array(buf), disableFontFace: true }).promise;
  } catch (e) {
    return { ok: false, errors: [...errors, `PDF 无法解析：${e.message}`], stats: { bytes: buf.length } };
  }
  try {
    const pages = Number(doc.numPages);
    if (!Number.isInteger(pages) || pages < 1) errors.push(`PDF 页数异常：${doc.numPages}`);
    const sizes = [];
    for (let i = 1; i <= pages; i++) {
      const page = await doc.getPage(i);
      const vp = page.getViewport({ scale: 1 });
      sizes.push([Number(vp.width.toFixed(2)), Number(vp.height.toFixed(2))]);
    }
    for (const [w, h] of sizes) {
      if (Math.abs(w - A4_LANDSCAPE.width) > A4_LANDSCAPE.tolerance
        || Math.abs(h - A4_LANDSCAPE.height) > A4_LANDSCAPE.tolerance) {
        errors.push(`页面尺寸 ${w}×${h}pt 不是 A4 横版 ${A4_LANDSCAPE.width}×${A4_LANDSCAPE.height}pt`);
        break;
      }
    }
    return {
      ok: errors.length === 0,
      errors,
      stats: { bytes: buf.length, pages, pageSize: sizes[0] ?? null, allPagesSameSize: sizes.every((s) => s[0] === sizes[0][0] && s[1] === sizes[0][1]) },
    };
  } finally {
    if (doc && doc.destroy) await doc.destroy().catch(() => {});
  }
}

/**
 * 照片竖直校正。契约点名的那张是 1024×768 横拍、相机的 roll=270°：
 * 只有逆时针 90°（`rotate: -90`）能把薄荷绿底座端转到下方、棚顶端转到上方；
 * 顺时针 90° 会上下颠倒（底座跑到顶上）。sharp 的 `rotate` 正值是顺时针。
 */
export async function rotatePhotoAsset({ sourceFile, destFile, rotate = -90, quality = 86 } = {}) {
  const sharp = await loadSharp();
  const source = await sharp(sourceFile).metadata();
  const buffer = await sharp(sourceFile)
    .rotate(rotate)
    .jpeg({ quality, chromaSubsampling: '4:4:4' })
    .toBuffer();
  fs.mkdirSync(path.dirname(path.resolve(destFile)), { recursive: true });
  fs.writeFileSync(destFile, buffer);
  return { source, rotate, width: source.height, height: source.width, bytes: buffer.length };
}

// ── 暂存与交付 ───────────────────────────────────────────────────────────────

function assertInside(baseDir, target, label) {
  const rel = path.relative(baseDir, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`${label} 越界：${target} 不在 ${baseDir} 内`);
  }
}

/**
 * 把暂存目录里的**白名单**文件逐个落到目标目录：写同目录临时文件再 rename，
 * 保证每个目标文件要么是旧的完整版本、要么是新的完整版本（不会出现半截文件）。
 * 只写 `relPaths` 内的路径，目标目录里的其它文件一律不动。
 *
 * @returns {{written:string[], bytes:number}}
 */
export function deliver({ stageDir, targetDir, relPaths, fsImpl = fs, tmpSuffix = `.bk-${process.pid}.tmp` }) {
  const written = [];
  let bytes = 0;
  const parents = new Set();
  for (const rel of relPaths) {
    if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
      throw new Error(`白名单路径非法：${JSON.stringify(rel)}`);
    }
    parents.add(path.dirname(path.join(targetDir, rel)));
  }
  // 先清掉**我们自己**以前失败留下的临时文件（`.bk-<pid>.tmp`）：它们不是用户文件，
  // 但留在包里既占体积又会让 Windows 的 rename 撞上锁。
  for (const dir of parents) {
    let entries = [];
    try { entries = fsImpl.readdirSync(dir); } catch { continue; }
    for (const name of entries) {
      if (!/\.bk-\d+\.tmp$/.test(name)) continue;
      try { fsImpl.rmSync(path.join(dir, name), { force: true }); } catch { /* 后面会再报真错误 */ }
    }
  }
  for (const rel of relPaths) {
    const src = path.join(stageDir, rel);
    const dst = path.join(targetDir, rel);
    assertInside(stageDir, src, '暂存路径');
    assertInside(targetDir, dst, '交付路径');
    const st = fsImpl.statSync(src);
    if (!st.isFile()) throw new Error(`暂存里 ${rel} 不是普通文件`);
    fsImpl.mkdirSync(path.dirname(dst), { recursive: true });
    const tmp = `${dst}${tmpSuffix}`;
    fsImpl.copyFileSync(src, tmp);
    try {
      renameWithRetry(fsImpl, tmp, dst);
    } catch (e) {
      // 失败必须清掉自己的临时文件：包里不能留下半截大文件。
      try { fsImpl.rmSync(tmp, { force: true }); } catch { /* 尽力而为 */ }
      throw new Error(`交付 ${rel} 失败（${e.code || e.message}）：目标文件可能被其它进程占用，关掉预览/浏览器后重跑`);
    }
    written.push(rel);
    bytes += st.size;
  }
  return { written, bytes };
}

function omitKey(obj, key) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) if (k !== key) out[k] = v;
  return out;
}

/** Windows 上目标文件被别的进程短暂读着时 rename 会 EPERM/EBUSY：重试几次再失败。 */
function renameWithRetry(fsImpl, from, to, attempts = 3) {
  let lastError = null;
  for (let i = 0; i < attempts; i++) {
    try { fsImpl.renameSync(from, to); return; } catch (e) {
      lastError = e;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
    }
    // 同步小睡：交付是串行流程，这里不值得引入异步重试。
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  }
  throw lastError;
}

// ── CLI 调用（argv 数组，不用 shell）────────────────────────────────────────

/** 调 `cli/brickkit.mjs` 子命令：cwd = 仓库根、参数用数组、不经过 shell、不弹 Windows 控制台。 */
export function runCli({ root = ROOT, argv, timeoutMs = 600_000 } = {}) {
  if (!Array.isArray(argv) || argv.length === 0) throw new Error('runCli 需要 argv 数组');
  const res = spawnSync(process.execPath, [path.join(root, 'cli/brickkit.mjs'), ...argv], {
    cwd: root,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) {
    const hint = res.error.code === 'ETIMEDOUT' ? `（超时 ${timeoutMs}ms）` : '';
    throw new Error(`调用 CLI ${argv[0]} 失败${hint}：${res.error.message}`);
  }
  const stdout = String(res.stdout ?? '').trim();
  const lastLine = stdout.split(/\r?\n/).filter(Boolean).pop() ?? '';
  let payload = null;
  try { payload = lastLine ? JSON.parse(lastLine) : null; } catch { payload = null; }
  if (res.status !== 0) {
    const detail = payload && payload.error ? payload.error : (String(res.stderr ?? '').trim().slice(-1200) || lastLine.slice(-1200));
    throw new Error(`CLI ${argv[0]} 退出码 ${res.status}：${detail || '(无输出)'}`);
  }
  if (!payload) throw new Error(`CLI ${argv[0]} 没有返回 JSON 回包：${lastLine.slice(-800) || '(空)'}`);
  if (payload.ok === false) throw new Error(`CLI ${argv[0]} 报 ok:false：${payload.error ?? JSON.stringify(payload).slice(0, 800)}`);
  return payload;
}

// ── 浏览器（透明截图）───────────────────────────────────────────────────────

/**
 * 启动浏览器：优先本机 Chrome / Edge（不写死绝对路径），也接受
 * `BRICKKIT_BETA_CHANNEL`（如 `chrome`/`msedge`）与 `CHROMIUM_PATH`（CLI 同款环境变量）覆盖。
 * playwright 自带的 chromium-headless-shell 在部分机器上未下载，因此逐个尝试并保留最后一条错误。
 */
export async function launchBetaBrowser({ chromium } = {}) {
  const pw = chromium ?? (await import('playwright')).chromium;
  const args = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
  const channel = String(process.env.BRICKKIT_BETA_CHANNEL ?? '').trim();
  const chromiumPath = String(process.env.CHROMIUM_PATH ?? '').trim();
  const candidates = [];
  if (channel) candidates.push({ channel });
  else {
    if (chromiumPath) candidates.push({ executablePath: chromiumPath });
    candidates.push({ channel: 'chrome' }, { channel: 'msedge' }, {});
  }
  const failures = [];
  for (const candidate of candidates) {
    try {
      return await pw.launch({ ...candidate, args });
    } catch (e) {
      failures.push(`${describeCandidate(candidate)}: ${String(e.message ?? e).split('\n')[0]}`);
    }
  }
  throw new Error('无法启动浏览器：透明截图需要本机 Chrome/Edge 或 playwright 浏览器。\n'
    + `已尝试：${failures.join('；')}\n`
    + '修法：装 Chrome/Edge，或运行 npx playwright install chromium，或用 BRICKKIT_BETA_CHANNEL / CHROMIUM_PATH 指定。');
}

function describeCandidate(candidate) {
  if (candidate.channel) return `channel=${candidate.channel}`;
  if (candidate.executablePath) return `executablePath=${candidate.executablePath}`;
  return 'playwright-bundled';
}

/**
 * 从 CLI 生成的 `models/<id>.html`（内嵌真实 LDraw 几何）截透明画布：
 * 与 `cli render` 完全同一套 `#shot=1` 参数，唯一区别是 `omitBackground: true`。
 */
export async function captureTransparentPng({ browser, htmlPath, view = RENDER_VIEW, timeoutMs = 120_000 } = {}) {
  if (!browser) throw new Error('captureTransparentPng 需要已启动的浏览器');
  const viewport = { width: Number(view.w), height: Number(view.h) };
  const q = new URLSearchParams({
    shot: '1',
    az: String(view.az),
    el: String(view.el),
    w: String(viewport.width),
    h: String(viewport.height),
  });
  if (view.explode !== undefined && view.explode !== null) {
    q.set('explode', String(view.explode));
    q.set('emode', String(view.emode ?? 'module'));
  }
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(`pageerror: ${e.message}`));
  page.on('requestfailed', (req) => errs.push(`requestfailed: ${req.url()}`));
  page.on('response', (res) => { if (res.status() >= 400) errs.push(`http ${res.status()}: ${res.url()}`); });
  try {
    await page.goto(`${pathToFileURL(htmlPath).href}#${q.toString()}`);
    try {
      await page.waitForFunction(() => window.__shotReady === true, null, { timeout: timeoutMs });
    } catch (e) {
      const detail = errs.length ? `；页面错误：${errs.slice(0, 4).join(' | ')}` : '';
      throw new Error(`等待查看器画面就绪失败（${timeoutMs}ms）：${String(e.message).split('\n')[0]}${detail}`);
    }
    const buffer = await page.locator('#c').screenshot({ omitBackground: true });
    if (errs.length) throw new Error(`查看器在截图时报告错误：${errs.slice(0, 4).join(' | ')}`);
    return buffer;
  } finally {
    await page.close().catch(() => {});
  }
}

// ── 灯笼原始初稿（照片基线，不读真值）────────────────────────────────────────

/**
 * 只补展示元数据：名称/说明/`draft: true`/声明尺寸。`parts` 原样返回（同一数组，不重排不裁剪）。
 * 加 `format`/`version` 是让产物仍是一份合法的可编辑 brickbuild 模型，不改变任何几何。
 */
export function applyDraftMeta(model, { dims = DRAFT_SPEC.dims, label = DRAFT_SPEC.label } = {}) {
  const vh = (model.meta && model.meta.visualHull) || {};
  const declared = vh.dims || dims;
  return {
    format: 'brickbuild',
    version: '0.2',
    meta: {
      ...(model.meta || {}),
      name: label,
      front: (model.meta && model.meta.front) || '+z',
      description: '由 4 张实拍照片在明确 10×10×36 尺寸、无 BOM、无人工先验的条件下自动生成的原始基线初稿；'
        + '仅供与 v10 精修版对照，不是可直接照拼的结果。',
      note: '未做人工整理：无分步、无 BOM 校验、无结构/接缝审计；与精修版 examples/lantern.reconstructed.v10.brick.json 不是同一份数据。',
      source: 'visual-hull-baseline',
      draft: true,
      declaredDims: {
        xStuds: Number(declared.xStuds), zStuds: Number(declared.zStuds), yPlates: Number(declared.yPlates),
      },
    },
    parts: model.parts,
  };
}

/**
 * 现场跑照片基线：`loadSuiteCatalog → selectSpecs('lantern') → diagnoseSample`，
 * 取 `visualHull.model`。**不传 truth、不读历史分数、不做结构搜索。**
 */
export async function generateDraftModel({ root = ROOT, log = () => {} } = {}) {
  const toolPath = path.join(root, 'tools/eval-candidate-reachability.mjs');
  const mod = await import(pathToFileURL(toolPath).href);
  log('加载合并目录（parts-ldraw + parts + minifig 内腔校正）…');
  const catalog = mod.loadSuiteCatalog(root);
  const specs = mod.selectSpecs(['lantern']);
  if (!specs || !specs.length) throw new Error('selectSpecs([lantern]) 没有返回样本');
  const spec = specs[0];
  log(`照片基线诊断：${spec.photos} + ${spec.dir}（dims ${spec.dims.xStuds}×${spec.dims.zStuds}×${spec.dims.yPlates}，无 BOM、无先验）…`);
  const diag = await mod.diagnoseSample({ spec, catalog });
  const visualHull = diag && diag.visualHull;
  if (!visualHull || typeof visualHull !== 'object') throw new Error('diagnoseSample 没有返回 visualHull（拒绝把缺基线当成功）');
  if (!visualHull.model) throw new Error('visualHull.model 缺失：照片基线没有产出模型');
  return { model: visualHull.model, spec };
}

// ── 资产生成 ────────────────────────────────────────────────────────────────

function modelSpecFor(id) {
  if (id === DRAFT_SPEC.id) return null;
  const spec = MODEL_SPECS[id];
  if (!spec) throw new Error(`未知模型 id ${id}`);
  return spec;
}

function stagePath(stageDir, rel) {
  return path.join(stageDir, rel);
}

function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/**
 * 生成一条资产到暂存目录，并就地做**这条资产自己的**校验（失败抛错，不留半成品）。
 * @returns {Promise<{rel:string, bytes:number, sha256:string, validation:object, extra:object}>}
 */
async function generateAsset({ spec, ctx }) {
  const { root, stageDir, log } = ctx;
  const out = stagePath(stageDir, spec.rel);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  let validation = { ok: true };
  let extra = {};

  switch (spec.kind) {
    case 'copy-model': {
      const modelSpec = modelSpecFor(spec.model);
      const src = path.join(root, modelSpec.source);
      const model = JSON.parse(fs.readFileSync(src, 'utf8'));
      const issues = checkModelShape(modelSpec, model);
      if (issues.length) throw new Error(`${modelSpec.source} 不符合契约：${issues.join('；')}`);
      fs.copyFileSync(src, out);
      if (sha256File(src) !== sha256File(out)) throw new Error(`${spec.rel} 复制后内容不一致`);
      validation = { ok: true, parts: model.parts.length, steps: model.steps.length };
      extra = { source: modelSpec.source, parts: model.parts.length, steps: model.steps.length };
      log(`模型数据 ${spec.rel}（${model.parts.length} 件 / ${model.steps.length} 步）`);
      break;
    }
    case 'draft-model': {
      log('生成灯笼原始初稿（照片 visualHull 基线，无 BOM/无先验）…');
      const { model } = await generateDraftModel({ root, log });
      const issues = checkDraftShape(model);
      if (issues.length) throw new Error(`灯笼初稿不符合契约：${issues.join('；')}`);
      const patched = applyDraftMeta(model);
      const recheck = checkDraftShape(patched);
      if (recheck.length) throw new Error(`灯笼初稿补元数据后校验失败：${recheck.join('；')}`);
      writeJsonFile(out, patched);
      validation = {
        ok: true, parts: patched.parts.length, draft: true,
        dims: patched.meta.declaredDims,
      };
      extra = { source: 'visual-hull-baseline', parts: patched.parts.length };
      log(`初稿 ${spec.rel}（${patched.parts.length} 件，${validation.dims.xStuds}×${validation.dims.zStuds}×${validation.dims.yPlates}）`);
      break;
    }
    case 'viewer': {
      const modelRel = `models/${spec.model}.brick.json`;
      const modelAbs = stagePath(stageDir, modelRel);
      if (!fs.existsSync(modelAbs)) throw new Error(`viewer 依赖的 ${modelRel} 还没生成（计划顺序错了）`);
      const payload = runCli({
        root,
        argv: ['viewer', cliArgPath(root, modelAbs), '-o', cliArgPath(root, out), '--geom', 'ldraw'],
        timeoutMs: 300_000,
      });
      if (payload.geom !== 'ldraw') throw new Error(`viewer ${spec.rel} 没有走 ldraw 几何（实际 ${payload.geom}）`);
      if (!(Number(payload.ldraw) > 0)) throw new Error(`viewer ${spec.rel} 没有烘焙任何 LDraw 零件（ldraw=${payload.ldraw}）`);
      if (Number(payload.noDat ?? 0) !== 0) {
        throw new Error(`viewer ${spec.rel} 有 ${payload.noDat} 个零件缺 .dat 只能回退参数化几何：${(payload.fallbackKeys || []).join(',')}`);
      }
      const html = fs.readFileSync(out, 'utf8');
      if (!html.includes('window.__BRICK_MODEL__=')) throw new Error(`viewer ${spec.rel} 没内嵌模型数据`);
      if (!html.includes('window.__LDRAW_GEOM__=')) throw new Error(`viewer ${spec.rel} 没内嵌真实 LDraw 几何`);
      if (!html.includes('window.__GEOM_PARAM__=false')) throw new Error(`viewer ${spec.rel} 的几何标记不是 ldraw`);
      const bytes = fs.statSync(out).size;
      if (bytes < 1024 * 1024) throw new Error(`viewer ${spec.rel} 只有 ${(bytes / 1024).toFixed(0)}KB，疑似未内嵌几何`);
      validation = { ok: true, ldrawParts: payload.ldraw, noDat: 0, bytes };
      extra = { ldraw: payload.ldraw, triangles: payload.triangles ?? null, noDat: 0 };
      log(`工作台 ${spec.rel}（真实 LDraw 零件 ${payload.ldraw} 种，${(bytes / 1048576).toFixed(1)}MB）`);
      break;
    }
    case 'render': {
      const modelRel = `models/${spec.model}.brick.json`;
      const htmlRel = `models/${spec.model}.html`;
      const modelAbs = stagePath(stageDir, modelRel);
      const htmlAbs = stagePath(stageDir, htmlRel);
      for (const [rel, abs] of [[modelRel, modelAbs], [htmlRel, htmlAbs]]) {
        if (!fs.existsSync(abs)) throw new Error(`render 依赖的 ${rel} 还没生成（计划顺序错了）`);
      }
      const view = spec.view;
      // 1) CLI 渲染：证明 CLI 通道能出图，并用它的输出核对尺寸/非空（不进包）。
      const opaque = path.join(ctx.tmpDir, `${spec.rel.replace(/[/\\]/g, '_')}.cli.png`);
      const argv = ['render', cliArgPath(root, modelAbs), '-o', cliArgPath(root, opaque),
        '--az', String(view.az), '--el', String(view.el), '--w', String(view.w), '--h', String(view.h)];
      if (view.explode !== undefined && view.explode !== null) {
        argv.push('--explode', String(view.explode), '--emode', String(view.emode ?? 'module'));
      }
      const cli = runCli({ root, argv, timeoutMs: 300_000 });
      const sharp = await loadSharp();
      const cliMeta = await sharp(opaque).metadata();
      if (cliMeta.width !== view.w || cliMeta.height !== view.h) {
        throw new Error(`CLI render ${spec.rel} 输出 ${cliMeta.width}×${cliMeta.height}，应为 ${view.w}×${view.h}`);
      }
      const cliStats = await sharp(opaque).stats();
      const cliMean = cliStats.channels.slice(0, 3).reduce((s, c) => s + c.mean, 0) / 3;
      if (!(cliMean < 253)) throw new Error(`CLI render ${spec.rel} 几乎是纯白（均值 ${cliMean.toFixed(1)}），疑似空图`);
      if (Number(cli.noDat ?? 0) !== 0) throw new Error(`CLI render ${spec.rel} 有 ${cli.noDat} 个零件缺 .dat`);
      // 2) 同一份 HTML、同一机位，截真正带 alpha 的画布。
      const png = await captureTransparentPng({ browser: await ctx.getBrowser(), htmlPath: htmlAbs, view });
      fs.writeFileSync(out, png);
      const report = await inspectTransparentPng(png, { width: view.w, height: view.h });
      if (!report.ok) throw new Error(`${spec.rel} 未通过透明图校验：${report.errors.join('；')}`);
      validation = { ok: true, ...report.stats, cliRenderMean: Number(cliMean.toFixed(2)), cliNoDat: 0 };
      extra = { view: { ...view }, cliGeom: cli.geom, explode: view.explode ?? null };
      log(`透明图 ${spec.rel}（${report.stats.width}×${report.stats.height}，留白 ${report.stats.margins.join('/')}px）`);
      break;
    }
    case 'booklet': {
      const modelRel = `models/${spec.model}.brick.json`;
      const modelAbs = stagePath(stageDir, modelRel);
      if (!fs.existsSync(modelAbs)) throw new Error(`booklet 依赖的 ${modelRel} 还没生成（计划顺序错了）`);
      log(`生成图纸 ${spec.rel}（A4 横版，较慢）…`);
      const payload = runCli({
        root,
        argv: ['booklet', cliArgPath(root, modelAbs), '-o', cliArgPath(root, out), '--geom', 'ldraw'],
        timeoutMs: 600_000,
      });
      const report = await inspectPdf(out, { root });
      if (!report.ok) throw new Error(`${spec.rel} 未通过 PDF 校验：${report.errors.join('；')}`);
      validation = { ok: true, ...report.stats, cliPages: payload.pages ?? null };
      extra = { pages: report.stats.pages, pageSize: report.stats.pageSize };
      log(`图纸 ${spec.rel}（${report.stats.pages} 页，${report.stats.pageSize.join('×')}pt）`);
      break;
    }
    case 'photo': {
      const sourceAbs = path.join(root, spec.source);
      const res = await rotatePhotoAsset({
        sourceFile: sourceAbs, destFile: out, rotate: spec.rotate, quality: spec.quality,
      });
      const sharp = await loadSharp();
      const meta = await sharp(out).metadata();
      const errors = [];
      if (meta.format !== 'jpeg') errors.push(`格式 ${meta.format} 不是 jpeg`);
      if (meta.width !== res.source.height || meta.height !== res.source.width) {
        errors.push(`旋转后 ${meta.width}×${meta.height} 不等于源图 ${res.source.width}×${res.source.height} 交换后的尺寸`);
      }
      if (!(meta.height > meta.width)) errors.push(`旋转后仍是横图 ${meta.width}×${meta.height}（要求竖直）`);
      if (errors.length) throw new Error(`${spec.rel} 未通过照片校验：${errors.join('；')}`);
      validation = { ok: true, width: meta.width, height: meta.height, rotate: spec.rotate, sourceSize: [res.source.width, res.source.height] };
      extra = { source: spec.source, rotate: spec.rotate };
      log(`展示照片 ${spec.rel}（${meta.width}×${meta.height}，已转竖直）`);
      break;
    }
    default:
      throw new Error(`未知资产类型 ${spec.kind}（${spec.rel}）`);
  }

  const bytes = fs.statSync(out).size;
  const sha256 = sha256File(out);
  return { rel: spec.rel, bytes, sha256, validation, extra };
}

// ── 来源指纹（哪些输入变了就必须重生成）────────────────────────────────────

/**
 * 每条资产的来源集合：
 *   · CLI 生成物（viewer/render/booklet）：模型文件 + cli/brickkit.mjs + dist/viewer.html
 *     + 三个目录索引文件 + LDraw 几何目录签名（任一变了，几何/排版就可能变）。
 *   · 初稿：照片基线工具 + 照片清单 + 4 张实拍照片 + 三个目录索引文件（+ 初稿下游的 CLI 生成物另算）。
 *   · 照片：源照片。
 *   · copy-model：源模型。
 */
/** 每条资产的来源集合（供 check-beta --verify-sources 复用同一规则重算）。 */
export function sourcesForAsset(spec, { root, hashCache, dirCache }) {
  const cacheHash = (rel) => {
    if (!hashCache.has(rel)) hashCache.set(rel, sha256File(path.join(root, rel)));
    return hashCache.get(rel);
  };
  const sources = {};
  const addCatalogSources = () => {
    for (const rel of ['catalog/parts.json', 'catalog/parts-ldraw.json', 'catalog/colors.json']) sources[rel] = cacheHash(rel);
    for (const dirRel of ['catalog/ldraw-full', 'catalog/ldraw']) {
      const abs = path.join(root, dirRel);
      if (!fs.existsSync(abs)) continue;
      if (!dirCache.has(dirRel)) dirCache.set(dirRel, dirSignature(root, dirRel));
      sources[`${dirRel}/`] = dirCache.get(dirRel);
    }
  };
  const addCliSources = () => {
    sources['cli/brickkit.mjs'] = cacheHash('cli/brickkit.mjs');
    sources['dist/viewer.html'] = cacheHash('dist/viewer.html');
    addCatalogSources();
  };
  /** 初稿的上游：照片基线工具 + 照片清单 + 实拍照片 + 目录索引（不含任何 truth）。 */
  const addDraftUpstreamSources = () => {
    sources['tools/eval-candidate-reachability.mjs'] = cacheHash('tools/eval-candidate-reachability.mjs');
    sources[DRAFT_PHOTOS] = cacheHash(DRAFT_PHOTOS);
    for (const rel of [`${DRAFT_PHOTO_DIR}/lantern_gt_side_flat_1.jpg`, `${DRAFT_PHOTO_DIR}/lantern_gt_side_flat_2.jpg`,
      `${DRAFT_PHOTO_DIR}/lantern_gt_base_ortho.jpg`, `${DRAFT_PHOTO_DIR}/lantern_gt_top_ortho.jpg`]) {
      const abs = path.join(root, rel);
      if (fs.existsSync(abs)) sources[rel] = cacheHash(rel);
    }
    addCatalogSources();
  };
  switch (spec.kind) {
    case 'copy-model':
      sources[modelSpecFor(spec.model).source] = cacheHash(modelSpecFor(spec.model).source);
      break;
    case 'draft-model':
      addDraftUpstreamSources();
      break;
    case 'viewer':
    case 'render':
    case 'booklet':
      if (spec.model === DRAFT_SPEC.id) {
        // 初稿的 `.brick.json` 是现场生成的（不在仓库里），指纹只能挂在它的上游：
        // 照片基线工具/照片/目录任一变了，初稿模型与它的 HTML/PNG 都必须重做。
        addDraftUpstreamSources();
      } else {
        sources[modelSpecFor(spec.model).source] = cacheHash(modelSpecFor(spec.model).source);
      }
      addCliSources();
      break;
    case 'photo':
      sources[spec.source] = cacheHash(spec.source);
      break;
    default:
      throw new Error(`未知资产类型 ${spec.kind}`);
  }
  return sources;
}

/** 与指纹绑定的生成参数（改了参数就必须重生成，即使来源没变）。 */
/** 与指纹绑定的生成参数（供 check-beta --verify-sources 复用同一规则重算）。 */
export function paramsForAsset(spec) {
  if (spec.kind === 'render') return { geom: 'ldraw', ...spec.view, transparent: true };
  if (spec.kind === 'viewer') return { geom: 'ldraw' };
  if (spec.kind === 'booklet') return { geom: 'ldraw', page: 'A4-landscape' };
  if (spec.kind === 'photo') return { rotate: spec.rotate, quality: spec.quality, format: 'jpeg' };
  if (spec.kind === 'draft-model') return { baseline: 'visual-hull', bom: false, priors: false, dims: DRAFT_SPEC.dims };
  if (spec.kind === 'copy-model') return { copy: true };
  return null;
}

// ── 主流程 ──────────────────────────────────────────────────────────────────

function logLine(message) {
  console.error(`[beta] ${message}`);
}

export async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    console.error(`build-beta: ${e.message}`);
    console.error(USAGE);
    return 2;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  let target;
  try {
    target = args.isolatedOut ? resolveIsolatedTargetDir(ROOT, args.isolatedOut) : resolveTargetDir(ROOT, args.out);
  } catch (e) {
    console.error(`build-beta: ${e.message}`);
    return 2;
  }

  const startedAt = Date.now();
  const stage = createBuildStage({ root: ROOT, target });
  const { stageDir, tmpDir } = stage;
  let succeeded = false;

  const ctx = {
    root: ROOT, stageDir, tmpDir, log: logLine,
    browser: null,
    async getBrowser() {
      if (!this.browser) {
        logLine('启动浏览器（透明截图）…');
        this.browser = await launchBetaBrowser();
      }
      return this.browser;
    },
  };

  try {
    logLine(`构建前检查（输入白名单，只读）…${args.assetsOnly ? ' [--assets-only]' : ''}`);
    const issues = preflight({ root: ROOT, assetsOnly: args.assetsOnly });
    if (issues.length) {
      for (const issue of issues) console.error(`[beta] ✗ ${issue}`);
      throw new Error(`构建前检查失败（${issues.length} 项，见上）`);
    }

    // 精修模型的契约核对：件数/步数不符说明输入被换过，必须先停下。
    for (const [id, spec] of Object.entries(MODEL_SPECS)) {
      const model = JSON.parse(fs.readFileSync(path.join(ROOT, spec.source), 'utf8'));
      const modelIssues = checkModelShape(spec, model);
      if (modelIssues.length) throw new Error(`${spec.source}（${id}）不符合契约：${modelIssues.join('；')}`);
    }
    logLine('输入自检通过（三套精修模型件数/步数与契约一致）');

    const packageVersion = readPackageVersion(ROOT);
    const manifest = args.reuseAssets ? readManifest(target.abs) : null;
    if (args.reuseAssets) {
      if (!manifest) logLine('没有可用旧清单：全部重新生成');
      else if (!versionMatches(manifest.version, packageVersion)) {
        logLine(`旧清单版本 ${JSON.stringify(manifest.version ?? null)} 与当前 package.json ${packageVersion.name}@${packageVersion.version} 不一致：全部重新生成`);
      } else logLine('读取到同版本旧清单：逐条验证来源指纹与产物 sha256');
    }
    const hashCache = new Map();
    const dirCache = new Map();
    const records = [];

    for (const spec of ASSET_SPECS) {
      const outAbs = path.join(target.abs, spec.rel);
      let reused = false;
      if (manifest) {
        const sources = sourcesForAsset(spec, { root: ROOT, hashCache, dirCache });
        const fingerprint = computeFingerprint({ spec, sources, params: paramsForAsset(spec) });
        let currentHash = null;
        try { if (fs.statSync(outAbs).isFile()) currentHash = sha256File(outAbs); } catch { currentHash = null; }
        const verdict = assessAssetReuse({ manifest, spec, fingerprint, currentHash, version: packageVersion });
        if (verdict.reusable) {
          fs.mkdirSync(path.dirname(stagePath(stageDir, spec.rel)), { recursive: true });
          fs.copyFileSync(outAbs, stagePath(stageDir, spec.rel));
          // 复用也要重跑体检：清单说「验证过」不等于文件现在还是好的。
          const revalidated = await revalidateAsset({ spec, root: ROOT, file: stagePath(stageDir, spec.rel) });
          if (revalidated.ok) {
            reused = true;
            records.push({
              rel: spec.rel, bytes: fs.statSync(stagePath(stageDir, spec.rel)).size,
              sha256: sha256File(stagePath(stageDir, spec.rel)), fingerprint,
              version: packageVersion,
              sources, params: paramsForAsset(spec), reused: true,
              // 复检只重算「便宜的那几项」，旧清单里的丰富字段（件数/页数/机位留白）要保留：
              // 合并而不是覆盖，免得一次复用把所有诊断元数据清成最小集。
              // 旧版曾把 PNG/PDF 体检结果嵌在 `stats` 里，合并时剔掉它，保证清单只有一种扁平形状。
              validation: {
                ...omitKey(manifest.assets[spec.rel].validation || {}, 'stats'),
                ...revalidated.validation,
                ok: revalidated.ok,
                errors: revalidated.validation.errors ?? [],
              },
              extra: manifest.assets[spec.rel].extra ?? null,
            });
            logLine(`复用 ${spec.rel}（来源与指纹一致，已通过复检）`);
          } else {
            logLine(`旧 ${spec.rel} 复检失败（${revalidated.validation.errors.join('；')}）：重新生成`);
          }
        }
      }
      if (reused) continue;
      const result = await generateAsset({ spec, ctx });
      const sources = sourcesForAsset(spec, { root: ROOT, hashCache, dirCache });
      const fingerprint = computeFingerprint({ spec, sources, params: paramsForAsset(spec) });
      records.push({ ...result, fingerprint, version: packageVersion, sources, params: paramsForAsset(spec), reused: false });
    }

    // 生成期间输入被改过（并发编辑模型/照片）会让指纹与实际产物错位：整批重算一次指纹核对。
    {
      const verifyCache = new Map();
      for (const record of records) {
        const spec = ASSET_SPECS.find((s) => s.rel === record.rel);
        const sources = sourcesForAsset(spec, { root: ROOT, hashCache: verifyCache, dirCache });
        const fingerprint = computeFingerprint({ spec, sources, params: paramsForAsset(spec) });
        if (fingerprint !== record.fingerprint) {
          throw new Error(`输入在构建期间发生变化（${record.rel}）：请重跑，避免交付「旧字节 + 新指纹」的错位包`);
        }
      }
    }

    // 首页六文件：只在完整构建时复制（--assets-only 不动它们，也不要求它们存在）。
    const siteRecords = [];
    if (!args.assetsOnly) {
      logLine(`复制首页/拍摄页六文件（${SITE_SOURCE_DIR}/ → 目标根目录）…`);
      for (const name of SITE_FILES) {
        const src = path.join(ROOT, SITE_SOURCE_DIR, name);
        const dst = stagePath(stageDir, name);
        const st = fs.statSync(src);
        if (!st.isFile() || st.size === 0) throw new Error(`${SITE_SOURCE_DIR}/${name} 为空或不是普通文件`);
        fs.copyFileSync(src, dst);
        siteRecords.push({ rel: name, bytes: st.size, sha256: sha256File(dst) });
      }
    }

    logLine(`交付：${records.length} 条资产${siteRecords.length ? ` + ${siteRecords.length} 个页面文件` : ''} → ${target.rel}`);
    const deliverList = [...records.map((r) => r.rel), ...siteRecords.map((r) => r.rel)];
    deliver({ stageDir, targetDir: target.abs, relPaths: deliverList.slice().sort() });

    // 交付后按字节复核：复制/落盘出问题时不能报 ok。
    for (const record of [...records, ...siteRecords]) {
      const landed = sha256File(path.join(target.abs, record.rel));
      if (landed !== record.sha256) throw new Error(`交付后 ${record.rel} 的 sha256 与暂存不一致（写入被截断或改动）`);
    }

    const manifestOut = {
      format: SCHEMA,
      tool: 'tools/build-beta.mjs',
      // 候选版本：记录本次打包所用 package.json 的 name/version（--reuse-assets 也按它门控）。
      package: packageVersion,
      version: packageVersion,
      target: target.rel,
      render: { ...RENDER_VIEW, explode: EXPLODE_VIEW.explode, emode: EXPLODE_VIEW.emode },
      assets: Object.fromEntries(records
        .slice()
        .sort((a, b) => (a.rel < b.rel ? -1 : 1))
        .map((r) => [r.rel, {
          kind: ASSET_SPECS.find((s) => s.rel === r.rel).kind,
          fingerprint: r.fingerprint,
          version: r.version,
          sources: r.sources,
          params: r.params,
          sha256: r.sha256,
          bytes: r.bytes,
          validation: r.validation,
          extra: r.extra ?? null,
        }])),
      // `--assets-only` 不碰也不清点页面文件：清单明确写 null，而不是让 `site: []` 被读成「包里没有页面」。
      assetsOnly: Boolean(args.assetsOnly),
      site: args.assetsOnly ? null : siteRecords,
    };
    const manifestTmp = path.join(target.abs, `${MANIFEST_NAME}.$${process.pid}.tmp`);
    fs.writeFileSync(manifestTmp, `${JSON.stringify(manifestOut, null, 2)}\n`, 'utf8');
    fs.renameSync(manifestTmp, path.join(target.abs, MANIFEST_NAME));

    const reusedCount = records.filter((r) => r.reused).length;
    const totalBytes = [...records, ...siteRecords].reduce((s, r) => s + r.bytes, 0);
    console.log(JSON.stringify({
      ok: true,
      out: target.rel,
      version: packageVersion.version,
      assetsOnly: args.assetsOnly,
      assets: records.length,
      site: siteRecords.length,
      reused: reusedCount,
      generated: records.length - reusedCount,
      bytes: totalBytes,
      durationMs: Date.now() - startedAt,
      files: [
        ...records.slice().sort((a, b) => (a.rel < b.rel ? -1 : 1)).map((r) => ({ path: r.rel, bytes: r.bytes, reused: r.reused })),
        ...siteRecords.map((r) => ({ path: r.rel, bytes: r.bytes, reused: false })),
      ],
      manifest: target.isolated ? MANIFEST_NAME : `${target.rel}/${MANIFEST_NAME}`,
      note: '离线静态包：不联网、不读历史 out/ 产物、不改 dist/；PNG 为真实 alpha 透明底，PDF 为 A4 横版。',
    }));
    succeeded = true;
    return 0;
  } catch (e) {
    console.error(`[beta] 失败：${e.message}`);
    return 1;
  } finally {
    if (ctx.browser) await ctx.browser.close().catch(() => {});
    stage.cleanup({ succeeded });
  }
}

/** 复用前的复检：按资产类型重跑**便宜**的那部分校验（尺寸/alpha/页幅/几何内嵌/照片方向）。 */
async function revalidateAsset({ spec, root, file }) {
  try {
    switch (spec.kind) {
      case 'copy-model': {
        const modelSpec = modelSpecFor(spec.model);
        const model = JSON.parse(fs.readFileSync(file, 'utf8'));
        const issues = checkModelShape(modelSpec, model);
        return { ok: issues.length === 0, validation: { ok: issues.length === 0, errors: issues, parts: model.parts.length, steps: model.steps.length } };
      }
      case 'draft-model': {
        const model = JSON.parse(fs.readFileSync(file, 'utf8'));
        const issues = checkDraftShape(model);
        const dims = model.meta?.visualHull?.dims ?? null;
        return {
          ok: issues.length === 0,
          validation: {
            ok: issues.length === 0, errors: issues, draft: true,
            parts: Array.isArray(model.parts) ? model.parts.length : 0,
            dims: dims ? { xStuds: dims.xStuds, zStuds: dims.zStuds, yPlates: dims.yPlates } : null,
          },
        };
      }
      case 'viewer': {
        const html = fs.readFileSync(file, 'utf8');
        const errors = [];
        if (!html.includes('window.__BRICK_MODEL__=')) errors.push('没内嵌模型');
        if (!html.includes('window.__LDRAW_GEOM__=')) errors.push('没内嵌 LDraw 几何');
        if (!html.includes('window.__GEOM_PARAM__=false')) errors.push('几何标记不是 ldraw');
        return { ok: errors.length === 0, validation: { ok: errors.length === 0, errors } };
      }
      case 'render': {
        const report = await inspectTransparentPng(fs.readFileSync(file), { width: spec.view.w, height: spec.view.h });
        return { ok: report.ok, validation: { ok: report.ok, errors: report.errors, ...report.stats } };
      }
      case 'booklet': {
        const report = await inspectPdf(file, { root });
        return { ok: report.ok, validation: { ok: report.ok, errors: report.errors, ...report.stats } };
      }
      case 'photo': {
        const sharp = await loadSharp();
        const meta = await sharp(file).metadata();
        const errors = [];
        if (meta.format !== 'jpeg') errors.push(`格式 ${meta.format}`);
        if (!(meta.height > meta.width)) errors.push(`仍是横图 ${meta.width}×${meta.height}`);
        return { ok: errors.length === 0, validation: { ok: errors.length === 0, errors, width: meta.width, height: meta.height, rotate: spec.rotate } };
      }
      default:
        return { ok: false, validation: { ok: false, errors: [`未知资产类型 ${spec.kind}`] } };
    }
  } catch (e) {
    return { ok: false, validation: { ok: false, errors: [e.message] } };
  }
}

// 直接执行才跑主流程；被测试 import 时只暴露纯函数（不创建目录、不渲染、不退出）。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }, (e) => {
    console.error(`[beta] 未捕获失败：${e && e.stack ? e.stack : e}`);
    process.exitCode = 1;
  });
}
