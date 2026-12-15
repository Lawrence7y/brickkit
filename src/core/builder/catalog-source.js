/**
 * @fileoverview Builder 的零件目录来源归一：让 `createBuilder` 与 CLI 拿到**同一份**目录。
 *
 * ── 一、为什么需要这个模块（根因）────────────────────────────────────────────
 * CLI 的 `cat` 是 `mergeCatalogParts(parts-ldraw.json, parts.json)`——**按字段**合并：
 * 精选目录决定「这件是什么」（kind / size / h / 名称），扩展目录补上官方 .dat 实测出来的
 * 连接器坐标（bars / clips / holes / axleHoles / sideStuds / studCells / antistudCells…）。
 *
 * Builder 此前两条入口都不是这份目录：
 *   · `createBuilder()` 默认走 `loadFullCatalog()`，用的是**条目级** `{ ...ext, ...curated }`。
 *     精选目录定义过的件（2540 / 63868 / 11476 / 3700 …共 38 件）整条吞掉实测接口，
 *     连接器退回「按 kind 猜位置」的合成分支——正是 `src/core/catalog/merge.js` 文件头
 *     记录的历史缺陷（那里修了 CLI / 查看器 / tools / 测试共 10 处，漏了 Builder 这条）。
 *   · 文档推荐写法 `createBuilder({ catalog: JSON.parse(fs.readFileSync('catalog/parts.json')) })`
 *     只传精选目录：扩展目录 4,300+ 件与全部实测接口都不在，`add` 直接报 missing-part，
 *     `snap` 的 `receptor` 序号表也少一截。因此历史生成脚本不得不手写一次
 *     `catalog.parts = mergeCatalogParts(ext, curated)` 才能对上 CLI（例：
 *     `out/astra-ab/kit/gen.mjs:4-5`、`out/ext-audit` 下的 `gen-*.mjs`、脚手架里 hasMountedParts 分支）。
 *
 * 后果不是「少几个凸点」，而是**同一份 .brick.json 两个入口算出两套装配坐标**。实测（修复前）：
 *   · 2540 开放式侧把柄板：CLI `studs` = 2 顶凸点 + **1 根**实测杆（pos [1,1,1.5]，span 0.95）；
 *     Builder = 2 顶凸点 + **2 根**猜出来的杆（[0.5,0.5,1.22] / [1.5,0.5,1.22]）；
 *   · 同一段 `snap --parent … --stud 2 --part 11476 --receptor 2 --up +y`：
 *     CLI 落位 `at [0,0,0]`；Builder 落位 `at [-0.5,0,0]` 并判成与父件穿模（直接抛错）；
 *   · 3700 科技砖：CLI 4 个底孔（2 antistud + 2 hole），Builder 只有 2 个（hole 整条丢失）。
 *
 * ── 二、归一规则（normalizeBuilderCatalog）────────────────────────────────────
 *   ① 未传 catalog                → 仓库完整目录（mergeCatalogParts 结果，含 curated / ext / colors）
 *   ② 传入仓库精选目录            → 键集逐一等于 `catalog/parts.json` 时，按字段合并扩展目录后使用
 *   ③ 传入仓库全量目录            → 键集同时覆盖 curated 与 ext 时（典型是历史脚本手写的
 *                                   `{ ...ext, ...curated }`），再走一次 mergeCatalogParts 修正
 *                                   （实测幂等：4,609 件的条目与连接器逐字段不变）
 *   ④ CLI 风格已合并目录          → 自带 `curated` 与 `ext` 两个来源对象时原样使用，不重复合并
 *   ⑤ 其它（自定义 / 子集 / 合成）→ **原样使用**，除非显式 `mergeExt: true`
 *
 * 自定义目录的语义因此保持不变：只认自己声明的零件（`catWithout([...])` 删掉的件不会被
 * 扩展目录「复活」），合成件号（测试里的假件）也不会被注入 4,300 件真零件。想强制统一到
 * CLI 那一份就传 `createBuilder({ catalog, mergeExt: true })`。
 *
 * ── 三、缓存与副作用 ────────────────────────────────────────────────────────
 * `catalog/parts-ldraw.json` 2.8 MB，解析一次 ~180 ms，而测试里 `createBuilder` 会被调上百次，
 * 所以解析结果按「仓库根 + 三个文件的 size/mtime」缓存。`mergeCatalogParts` 对只存在于扩展
 * 目录的条目是**按引用**放进结果（并可能补写 `needsExactBoxCheck: true`，幂等），对精选目录
 * 覆盖的条目则是新对象，因此缓存不会把「合并结果」的修改带到下一次调用里。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeCatalogParts } from '../catalog/merge.js';

/** 仓库根（本文件位于 <root>/src/core/builder/） */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** 解析后的目录来源缓存：key = 仓库根绝对路径，value = { sig, data }（三个文件变了 sig 即失效） */
const SOURCE_CACHE = new Map();

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/** 根目录解析：显式参数 > BRICKKIT_ROOT > 仓库自身（与脚手架脚本的检索口径一致） */
function resolveRoot(rootDir) {
  const raw = typeof rootDir === 'string' && rootDir.trim() ? rootDir : (process.env.BRICKKIT_ROOT || REPO_ROOT);
  return path.resolve(raw);
}

/** 三个目录文件的 size:mtime 指纹（缺文件记 '-'），用于让缓存跟着文件内容走 */
function signatureOf(files) {
  return files.map((file) => {
    try {
      const st = fs.statSync(file);
      return `${st.size}:${st.mtimeMs}`;
    } catch {
      return '-';   // 文件不存在：交给读取方按「可选/必需」分别处理
    }
  }).join('|');
}

function readJsonOrNull(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw new Error(`Builder 读取零件目录失败：${file}（${err && err.message ? err.message : err}）`);
  }
}

/**
 * 读取（并缓存）仓库的精选目录 / 扩展目录 / 颜色表。
 * @param {string} [rootDir] 仓库根；省略时按 BRICKKIT_ROOT → 仓库自身解析
 * @returns {{root:string, curatedFile:object, curated:object, ext:object, colors:object,
 *            curatedIds:string[], extIds:string[]}|null}
 *          `catalog/parts.json` 不存在时返回 null（仓库外运行 + 自定义目录的合法场景）
 */
export function repoSources(rootDir) {
  const root = resolveRoot(rootDir);
  const curatedPath = path.join(root, 'catalog', 'parts.json');
  const extPath = path.join(root, 'catalog', 'parts-ldraw.json');
  const colorsPath = path.join(root, 'catalog', 'colors.json');
  const sig = signatureOf([curatedPath, extPath, colorsPath]);
  const cached = SOURCE_CACHE.get(root);
  if (cached && cached.sig === sig) return cached.data;

  const curatedFile = readJsonOrNull(curatedPath);
  if (!curatedFile || !curatedFile.parts || typeof curatedFile.parts !== 'object') {
    SOURCE_CACHE.delete(root);
    return null;
  }
  const extFile = readJsonOrNull(extPath);
  const colorsFile = readJsonOrNull(colorsPath);
  const data = {
    root,
    curatedFile,
    curated: curatedFile.parts,
    ext: (extFile && extFile.parts && typeof extFile.parts === 'object') ? extFile.parts : {},
    colors: (colorsFile && colorsFile.colors && typeof colorsFile.colors === 'object') ? colorsFile.colors : {},
    curatedIds: Object.keys(curatedFile.parts),
    extIds: Object.keys((extFile && extFile.parts) || {}),
  };
  SOURCE_CACHE.set(root, { sig, data });
  return data;
}

/** 用仓库来源组装完整目录（与 CLI 的 `cat` 同构，额外带上 curated/ext 便于下游判定「已合并」） */
function fullCatalogOf(src) {
  return {
    ...src.curatedFile,                    // format / version / units / note 等元信息沿用精选目录
    parts: mergeCatalogParts(src.ext, src.curated),
    colors: src.colors,
    curated: src.curated,
    ext: src.ext,
  };
}

/**
 * 仓库完整目录（`createBuilder()` 的默认目录，与 CLI 逐字段同源）。
 * @param {string} [rootDir] 仓库根
 * @returns {{parts:object, colors:object, curated:object, ext:object}}
 */
export function loadRepoCatalog(rootDir) {
  const src = repoSources(rootDir);
  if (!src) {
    const curatedPath = path.join(resolveRoot(rootDir), 'catalog', 'parts.json');
    throw new Error(`loadRepoCatalog 找不到目录文件：${curatedPath}（仓库外请显式传入 catalog，或用 BRICKKIT_ROOT 指向仓库根）`);
  }
  return fullCatalogOf(src);
}

/**
 * 把覆盖层碰撞盒写回**调用方传入**的目录条目。
 *
 * 这是 `createBuilder` 历来的可观察副作用（旧实现只把 `catalog/assets-v1/overrides/` 的
 * `collision.boxes` 写进传入的 def）。现在模型用的是归一后的新合并表，但调用方手里的 def
 * 仍然会拿到同一份覆盖盒——`test/physics-m1.test.mjs` 的
 * 「createBuilder automatically applies overrides if given raw unmerged catalog」断言这一点。
 * 调用方自己给了碰撞盒的件不覆盖（自定义优先）。
 */
function mirrorOverrideBoxes(targetParts, mergedParts) {
  for (const [id, def] of Object.entries(targetParts)) {
    const m = mergedParts[id];
    if (!def || !m || !Array.isArray(m.boxes) || !m.boxes.length) continue;
    if (Array.isArray(def.boxes) && def.boxes.length) continue;
    def.boxes = m.boxes;
    if (m.boxesSource !== undefined) def.boxesSource = m.boxesSource;
    if (m.boxesIncomplete !== undefined) def.boxesIncomplete = m.boxesIncomplete;
    def.needsExactBoxCheck = true;
  }
}

/** CLI 风格目录：自带 curated / ext 两个来源对象（说明上游已经合并过一次） */
function isMergedStyle(catalog) {
  const cur = catalog && catalog.curated;
  const ext = catalog && catalog.ext;
  const isMap = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  return isMap(cur) && isMap(ext);
}

/** 传入 parts 的形态：'curated'（键集=精选目录）/ 'full'（同时覆盖 curated 与 ext）/ 'custom' */
function shapeOf(parts, src) {
  const ids = Object.keys(parts);
  if (ids.length === src.curatedIds.length && src.curatedIds.every((id) => hasOwn(parts, id))) return 'curated';
  if (src.curatedIds.every((id) => hasOwn(parts, id)) && src.extIds.every((id) => hasOwn(parts, id))) return 'full';
  return 'custom';
}

/**
 * 判定某个 catalog 会走哪条来源分支（诊断/测试用，不改变任何状态）。
 * @param {object|null|undefined} catalog
 * @param {{rootDir?:string}} [opts]
 * @returns {'default'|'curated'|'full'|'cli'|'custom'|'unavailable'}
 */
export function catalogSourceKind(catalog, opts = {}) {
  if (!catalog) return 'default';
  if (!catalog.parts || typeof catalog.parts !== 'object') return 'custom';
  if (isMergedStyle(catalog)) return 'cli';
  const src = repoSources(opts.rootDir);
  if (!src) return 'unavailable';          // 仓库外运行：没有基准可比，按自定义处理
  return shapeOf(catalog.parts, src);
}

/**
 * 把 Builder 的 catalog 归一到「与 CLI 同一份目录」。
 *
 * 规则见文件头 §二。返回的对象与入参**可能是同一个**（自定义目录原样返回），
 * 因此调用方不得依赖返回值是新对象；需要判等时用 `Object.is`。
 *
 * @param {object|null|undefined} catalog 调用方传入的 catalog（可省略）
 * @param {{rootDir?:string, mergeExt?:boolean}} [opts]
 *        `rootDir`：仓库根（缺省按 BRICKKIT_ROOT → 仓库自身）；`mergeExt`：true 强制把传入 parts
 *        当精选骨架合并扩展目录，false 强制原样使用（两者都优先于自动判定）
 * @returns {object} 归一后的 catalog
 */
export function normalizeBuilderCatalog(catalog, opts = {}) {
  if (!catalog) return loadRepoCatalog(opts.rootDir);
  if (opts.mergeExt === false) return catalog;
  if (!catalog.parts || typeof catalog.parts !== 'object') return catalog;   // 交给 createBuilder 报它自己的中文错误
  const src = repoSources(opts.rootDir);
  if (!src) return catalog;                                                  // 仓库外：没有可合并的来源，保持自定义语义
  const kind = isMergedStyle(catalog) ? 'cli' : shapeOf(catalog.parts, src);
  if (opts.mergeExt !== true && (kind === 'cli' || kind === 'custom')) return catalog;
  // 合并：以传入 parts 为精选骨架（人手核对/自定义定义优先），扩展目录只补实测字段与独有件
  const curatedParts = catalog.parts;
  const parts = mergeCatalogParts(src.ext, curatedParts);
  mirrorOverrideBoxes(curatedParts, parts);
  const colors = catalog.colors && typeof catalog.colors === 'object' && Object.keys(catalog.colors).length
    ? catalog.colors
    : src.colors;
  return { ...catalog, parts, colors, curated: curatedParts, ext: src.ext };
}
