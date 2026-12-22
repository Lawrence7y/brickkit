// 「沙箱仓库根」夹具：让 tools/check-beta.mjs 在一个**仓库之外**的目录里，
// 以 `out/beta` 这个仓库内相对路径被真实地检查一次。
//
// ## 为什么需要它
//
// `tools/check-beta.mjs` 的报告目录展示口径是「相对本仓库根的相对名，仓库外一律
// `<external-dir>`」（P54-15C）。要断言「仓库内的相对目录仍显示为相对名」，
// 被检查的包就必须真的待在**某个仓库根的 out/ 下**。
//
// 但本仓库的 `out/` 是工作区产物目录：测试写它会污染用户留存的产物，
// 依赖它又会让用例在全新检出（没有 out/）里必然变红。因此这里搭一个**沙箱仓库根**：
//
//   sandbox/
//     tools/check-beta.mjs   ← 从真仓库**原样复制**（它的 ROOT 由脚本位置决定）
//     tools/beta-integrity.mjs
//     node_modules           ← 目录联接指回真仓库（只为拿到 pdfjs-dist）
//     out/beta/              ← 由**真实生产者** tools/build-beta.mjs --isolated-out 现场构建
//
// 于是 `node sandbox/tools/check-beta.mjs --dir out/beta --json` 走的是货真价实的
// CLI 路径（同一份代码、同样的检查项），只是它的「仓库根」是沙箱：
// 展示名必然是 `out/beta`，而包本身是真的、由真实生产者构建出来的。
//
// 全程只写 os.tmpdir() 下的临时目录；不写仓库 out/、不改任何既有产物。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** 复制真仓库里 checker 依赖的工具文件（相对仓库根）。 */
const CHECKER_FILES = ['tools/check-beta.mjs', 'tools/beta-integrity.mjs'];

/**
 * 搭一个沙箱仓库根并用真实生产者构建 out/beta。
 *
 * @param {object} t node:test 的 TestContext（提供 t.after 清理钩子）
 * @param {string} root 真仓库根
 * @param {object} [opts]
 * @param {number} [opts.buildTimeoutMs] 构建超时（真实构建要起浏览器渲染，约 3 分钟）
 * @returns {{ sandbox: string, checker: string, buildStdout: string, buildStderr: string }}
 */
export function createBetaSandbox(t, root, { buildTimeoutMs = 20 * 60 * 1000 } = {}) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-beta-sandbox-'));
  t.after(() => { fs.rmSync(sandbox, { recursive: true, force: true }); });

  fs.mkdirSync(path.join(sandbox, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(sandbox, 'out'), { recursive: true });
  for (const rel of CHECKER_FILES) {
    const from = path.join(root, rel);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(sandbox, rel));
  }
  // node_modules 只为 pdfjs-dist：目录联接（Windows junction / POSIX symlink），
  // 不复制 35MB 依赖，也不改真仓库。
  const nodeModules = path.join(root, 'node_modules');
  if (fs.existsSync(nodeModules)) {
    fs.symlinkSync(nodeModules, path.join(sandbox, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  }

  // 真实生产者构建发布包（--isolated-out 允许仓库外的新目录）。
  const build = spawnSync(process.execPath, [
    path.join(root, 'tools', 'build-beta.mjs'),
    '--isolated-out', path.join(sandbox, 'out', 'beta'),
  ], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: buildTimeoutMs });

  if (build.status !== 0) {
    const tail = `${build.stdout || ''}\n${build.stderr || ''}`.split('\n').slice(-25).join('\n');
    throw new Error(`真实生产者构建 beta 发布包失败（exit ${build.status}）：\n${tail}`);
  }

  return {
    sandbox,
    checker: path.join(sandbox, 'tools', 'check-beta.mjs'),
    buildStdout: build.stdout || '',
    buildStderr: build.stderr || '',
  };
}
