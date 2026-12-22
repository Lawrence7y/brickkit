// 防逃逸用例的「受保护真实目录」夹具。
//
// ## 为什么需要它
//
// `tools/eval-holdout.mjs`（resolveExplicitReportFile）、`tools/formal-holdout-run.mjs`、
// `tools/formal-evidence-snapshot.mjs` 三处的报告路径守卫都用 **realpath** 判定：
// 「目标（或其父目录）的真实路径一旦落进仓库根 / 仓库 out/ 之内，就拒绝」。
// 要触发这条拒绝分支，夹具里必须存在一个**真实存在**的仓库内目录，让祖先 junction
// 能「折回」仓库里。
//
// 历史上这些用例直接把 junction 指向 `out/obj-cottage-diff`——那是**工作区里的历史产物**：
//   · 全新检出（out/ 被 .gitignore，且快照明确排除 out/）里根本没有这个目录，
//     用例会以 `report-parent-missing` / `parent-missing` 之类的**环境错误**收场，
//     而不是它本来要断言的「拒绝写入」；
//   · 用例的成败取决于机器上碰巧跑过什么产物，不可重复。
//
// ## 本夹具的做法
//
// 在仓库 `out/` 下建一个**测试专属、带唯一名字**的真实子目录，用完即删：
//   · 既有产物一律不读、不写、不删（只新建自己那一个目录）；
//   · `out/` 本身若原本不存在则创建，但**永不删除**（并发用例可能正指向它，
//     删掉会让别人的 junction 变成悬空链接、把并发测试搞成偶发红）；
//   · 名字带 pid + 随机串，测试之间互不覆盖。
//
// 断言目标不变：仍然是「真实路径折回仓库 out/ 之内 → 拒绝」，只是夹具来源从
// 「历史产物」换成「本用例自己造、并且一定会清理掉的目录」。

import fs from 'node:fs';
import path from 'node:path';

export const FIXTURE_PREFIX = '__bk-protected-out-';

/**
 * 在仓库 `out/` 下准备一个受保护的真实目录，供 junction/symlink 折回场景使用。
 *
 * @param {object} t node:test 的 TestContext（提供 t.after 清理钩子）
 * @param {string} root 仓库根
 * @returns {{ repoOut: string, nested: string, nestedName: string }}
 */
export function createProtectedOutFixture(t, root) {
  const repoOut = path.join(root, 'out');
  const nestedName = `${FIXTURE_PREFIX}${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const nested = path.join(repoOut, nestedName);
  fs.mkdirSync(nested, { recursive: true });
  t.after(() => {
    // 只删自己建的那一个目录；非空（别人往里写了东西）就保留，绝不递归删。
    try { fs.rmdirSync(nested); } catch { /* 已清理或非空：留给下一轮 */ }
  });
  return { repoOut, nested, nestedName };
}

/**
 * 平台相关的「祖先链接」类型：Windows 用 junction（目录联接），POSIX 用 dir symlink。
 * @returns {'junction'|'dir'}
 */
export function ancestorLinkKind() {
  return process.platform === 'win32' ? 'junction' : 'dir';
}
