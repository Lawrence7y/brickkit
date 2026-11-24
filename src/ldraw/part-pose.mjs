// src/ldraw/part-pose.mjs
// 派生姿态几何的「受控扩展」入口：把官方 DAT 的子件实例矩阵按 jointTransform() 重排，
// 生成一份仓内受控派生 .dat（src/ldraw/pose-assets/），供 loader.mjs 烘焙。
//
// 与 src/core/part-pose.js 的关系（唯一变换源，杜绝「网格转了、盒没转」）：
//   · part-pose.js 导出 jointTransform / poseMeshMatrix / posePartBoxes / posePartConnectors；
//   · 本模块把 poseMeshMatrix() 的 9 个数**直接写进**派生 .dat 的 type-1 行；
//   · 测试逐行比对「.dat 里的矩阵 === poseMeshMatrix()」，并对「旋转后网格 bbox ⊆ 变换后盒」做闭环。
//
// 官方素材/许可/输入哈希（不依赖 catalog/ldraw-full 未跟踪素材）：
//   · 几何来源：仓内**已跟踪**官方 LDraw 镜像 catalog/ldraw/parts/{73200,3815c01,3815,3816,3817,
//     76382,3818,3819,3820}.dat 与 catalog/ldraw/parts/s/3815s01.dat（git ls-files 已确认）。
//     LDraw 官方零件库，许可 CC BY 4.0 / CC BY 2.0（见各 .dat 头 `0 !LICENSE`），
//     官方许可页 https://library.ldraw.org/license；assets-v1/definitions/73200.json
//     的 source.license 同为 "CC BY 2.0"（见 catalog/assets-v1/definitions/73200.json:11-13）。
//   · 派生件本身是 Unofficial_Subpart，继承上述许可；不冒充官方件、不回写官方目录。
//   · INPUT_HASHES 逐文件记录 sha256（用 sha256sum 实测，见 docs/minifig-pose-implementation.md），
//     任何官方源变化都必须重新生成并复核矩阵/包围盒。
//   · 本模块默认只读仓内 tracked 镜像；ldraw-full 仅是 loader 的可选优先位，不作为唯一依赖。
//
// 「不修改官方 DAT / parts 目录 / 资产锁」：本模块只新增 src/ldraw/pose-assets/ 与自身；
// 不写 catalog/、不动 catalog/assets-v1/index.json 的 contentHash / assetLock。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { POSES, normalizePose, poseMeshMatrix, poseMeshInstance, poseForPart, HIP_AXIS_LDU, SEATED_ANGLE_DEG, posePartBoxes, posePartConnectors, poseGeometryKey } from '../core/part-pose.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');
export const POSE_ASSET_DIR = path.join(HERE, 'pose-assets');

export const DERIVED_LICENSE = Object.freeze({
  license: 'CC BY 4.0 / CC BY 2.0 (LDraw.org official parts)',
  licenseUrl: 'https://library.ldraw.org/license',
  note: '派生几何 (Unofficial_Subpart) 继承官方零件库许可；仅重排子件实例矩阵，不新增官方件号。',
});

/** 官方输入文件 sha256（sha256sum 实测）。改任一源 ⇒ 必须重新复核派生矩阵与包围盒。 */
export const INPUT_HASHES = Object.freeze({
  'catalog/ldraw/parts/73200.dat': '2af56c59d7e53416b62548403ab55edf5426ef36a9554dd9c32c1ddf63fde4a7',
  'catalog/ldraw/parts/3815c01.dat': 'aa9b5ceb0176693142e13ed08b58b9d760a95d8176c535359da3e819477525e9',
  'catalog/ldraw/parts/3815.dat': '97817b8d90131f69072c3caaff606591ea96aa766f7ec8cd5b570e0bd2abca06',
  'catalog/ldraw/parts/3816.dat': 'e8c09f1639b6ce3b38c975f44e71a1e3fb80fe61a37c96da63f8866eafd832bb',
  'catalog/ldraw/parts/3817.dat': '90510c11a90f6599bc14005e2a41b89cc625e71e41b5f8b54f62f44ffb9513fd',
  'catalog/ldraw/parts/s/3815s01.dat': '791653113e0304bb4e6b584d1d252d2ea5af85ea50be9c2e0afa9a07526344cb',
  'catalog/ldraw/parts/76382.dat': 'c126609ddcc8cfc0923c146ced4608d9d2e5d79624293f40816230ad8d768b01',
  'catalog/ldraw/parts/3818.dat': '26c380709d59d175ef5441a3014aad60392b40f4c7c94db6651450b03b58d088',
  'catalog/ldraw/parts/3819.dat': '604c257daffba455d0a57523d7f2a36700a4ca25328714a555bf93d8f2c9b4cb',
  'catalog/ldraw/parts/3820.dat': '13959ac6763f2a1b5d8b076c99e73951b6eb9586ad486e32bf772a69a726f42f',
});

/** 复核官方输入哈希（纯读）；返回 { ok, mismatches[] }，不抛错、不改文件。 */
export function verifyInputHashes(root = REPO_ROOT) {
  const mismatches = [];
  for (const [rel, want] of Object.entries(INPUT_HASHES)) {
    const f = path.join(root, rel);
    if (!fs.existsSync(f)) { mismatches.push({ rel, want, got: null, reason: 'missing' }); continue; }
    const got = createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    if (got !== want) mismatches.push({ rel, want, got, reason: 'changed' });
  }
  return { ok: mismatches.length === 0, mismatches };
}

/** 从 73200.dat 抽出对 3815c01 的 type-1 行颜色码（Physical_Colour shortcut 强制黄色 14）。 */
export function officialShortcutColor(root = REPO_ROOT) {
  const txt = fs.readFileSync(path.join(root, 'catalog', 'ldraw', 'parts', '73200.dat'), 'utf8');
  const line = txt.split(/\r?\n/).find((l) => /^1\s+\d+\s+.*\s3815c01\.dat\s*$/.test(l.trim()));
  if (!line) throw new Error('73200.dat 缺 3815c01.dat 引用');
  return line.trim().split(/\s+/)[1];   // '14' = 黄色（Physical_Colour）
}

/** 从 3815c01.dat 抽出 3815/3816/3817 三条 type-1 行（官方站立姿态），供生成派生件对照。 */
export function officialSubfileLines(root = REPO_ROOT) {
  const txt = fs.readFileSync(path.join(root, 'catalog', 'ldraw', 'parts', '3815c01.dat'), 'utf8');
  return txt.split(/\r?\n/).filter((l) => /^1\s+\d+\s+.*\s381[567]\.dat\s*$/.test(l.trim()))
    .map((l) => { const t = l.trim().split(/\s+/); return { color: t[1], pos: t.slice(2, 5).map(Number), m: t.slice(5, 14).map(Number), file: t[14] }; });
}

/**
 * 生成派生 .dat 文本（纯函数：只读 POSES + 官方子件行，返回字符串，不落盘）。
 * 站姿返回 null（表示「用官方 .dat，不生成任何派生件」）—— 站姿完全不变。
 * 关键：矩阵数字来自 poseMeshMatrix()，与 part-pose.js 的关节变换是同一个源。
 */
export function buildPoseDatText(poseId, root = REPO_ROOT) {
  const id = normalizePose(poseId);
  if (id === 'stand-v1') return null;
  const spec = POSES[id];
  if (spec.measuredBoxes) {
    const source = fs.readFileSync(path.join(root, 'catalog', 'ldraw', 'parts', `${spec.part}.dat`), 'utf8');
    const rows = source.split(/\r?\n/).filter(l => /^1\s/.test(l.trim())).map(l => {
      const t=l.trim().split(/\s+/), pos=t.slice(2,5).map(Number), matrix=t.slice(5,14).map(Number), file=t.slice(14).join(' ');
      const moved=poseMeshInstance(id,file,pos,matrix);
      return `1 ${t[1]} ${moved.pos.join(' ')} ${moved.matrix.join(' ')} ${file}`;
    });
    return [`0 Articulated ${spec.part} - ${id} (DERIVED, NOT OFFICIAL)`,`0 Name: ${spec.part}-${id}.dat`,'0 !LDRAW_ORG Unofficial_Subpart',`0 !LICENSE ${DERIVED_LICENSE.license} : see CAreadme.txt`,`0 // source: ${spec.source}`,`0 // angleBasis: ${spec.angleBasis}`,`0 // inputHashes: ${JSON.stringify(INPUT_HASHES)}`,'0 BFC CERTIFY CCW',...rows,'0',''].join('\n');
  }
  const lines = officialSubfileLines(root);
  if (lines.length !== 3) throw new Error(`3815c01.dat 子件行数异常：期望 3，实际 ${lines.length}`);
  // 73200.dat 是 Physical_Colour shortcut：它在对 3815c01 的引用上把颜色锁成黄色 14。
  // 派生件必须继承这个颜色码，否则子件行的 16（inherit）会让整件跟随实例主色而不是黄色，
  // 与站立官方 .dat 的渲染口径不一致（不是「同一姿态的不同零件」而是颜色错件）。
  const shortcutColor = officialShortcutColor(root);
  const out = [];
  out.push(`0 ~Minifig Hips and Legs (Complete) Yellow - ${id} (DERIVED, NOT OFFICIAL)`);
  out.push(`0 Name: ${spec.part}-${id}.dat`);
  out.push(`0 Author: BrickKit derived geometry (generated from src/ldraw/part-pose.mjs)`);
  out.push(`0 !LDRAW_ORG Unofficial_Subpart`);
  out.push(`0 !LICENSE ${DERIVED_LICENSE.license} : see CAreadme.txt`);
  out.push(`0 // source: ${spec.source}`);
  out.push(`0 // angleBasis: ${spec.angleBasis}`);
  out.push(`0 // inputHashes: ${JSON.stringify(INPUT_HASHES)}`);
  out.push(`0 BFC CERTIFY CCW`);
  for (const l of lines) {
    const M = poseMeshMatrix(id, l.file);              // ← 与碰撞盒/连接器共用的唯一变换源
    // 子件实例原点 = 髋轴 pivot；矩阵已含绕 pivot 的旋转（type-1 语义 v' = M·v + pos）。
    out.push(`1 ${shortcutColor} ${l.pos.join(' ')} ${M.join(' ')} ${l.file}`);
  }
  out.push('0');
  return out.join('\n') + '\n';
}

/** 派生 .dat 的路径：src/ldraw/pose-assets/<part>-<pose>.dat。 */
export function poseAssetFile(part, pose) {
  const id = normalizePose(pose);
  if (id === 'stand-v1') return null;                  // 站姿无派生件
  return path.join(POSE_ASSET_DIR, `${part}-${id}.dat`);
}

/** 供 loader 使用的 resolver 兜底：pose 派生件优先于官方件返回文本（默认关，opt-in）。 */
export function poseResolverHook({ part, pose, resolveOfficial }) {
  const id = normalizePose(pose);
  if (id === 'stand-v1') return resolveOfficial();     // 站姿：完全走官方路径，零改动
  const f = poseAssetFile(part, pose);
  if (f && fs.existsSync(f)) return fs.readFileSync(f, 'utf8');
  return null;                                         // 无派生件 → 明确失败，不静默回退成站姿网格
}

/** Logical monochrome assemblies may inherit their instance colour instead
 * of the Physical_Colour shortcut's fixed child colours. Source DAT stays intact.
 */
export function poseDatForDefinition(text, def) {
  if (def?.poseChildColorInheritance !== true) return text;
  return '0 BrickKit posed assembly - inherits instance colour\n' + text.replace(/^1[\t ]+\S+[\t ]+/gm, '1 16 ');
}

export { POSES, poseForPart, HIP_AXIS_LDU, SEATED_ANGLE_DEG, poseMeshMatrix, posePartBoxes, posePartConnectors, poseGeometryKey };
