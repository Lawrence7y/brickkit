#!/usr/bin/env node
/**
 * `npm run test:fast` —— 日常迭代用的快速回归入口（~15–90 秒，无需 Chromium）。
 *
 * ── 定位 ────────────────────────────────────────────────────────────────────
 * `npm run test:all`（`test` + `test:e2e`）要跑完整单测与端到端浏览器套件，实测约 31 分钟。
 * 日常改一行就想知道「有没有把核心物理/校验/门禁/规范一致性/近期 Phase 的关键不变量弄坏」，
 * 等不起。本脚本挑一组**稳定、无浏览器依赖、单文件即可自证**的用例跑一遍，全绿就放行，
 * 红了就当场定位到具体文件。它是**旁挂入口**：不改变、不替换 `test` / `test:e2e` / `test:all`
 * 的任何语义，只在 `package.json` 里新增一条 `test:fast`。
 *
 * ── Windows 约束（硬要求）───────────────────────────────────────────────────
 * 用户明确要求：**不许弹命令提示符黑窗**。因此一切子进程调用只走 `spawnSync(process.execPath, …)`
 * 且显式 `windowsHide: true`，**严禁** detached 与 shell 选项——
 * 前者会开出独立控制台窗口，后者会让 cmd.exe 参与进来再多开一层窗口。
 * 不经过 npm 转发（`npm run` 在 Windows 下本身就是一次 cmd 层），直接 exec `node --test`。
 *
 * ── 用法 ────────────────────────────────────────────────────────────────────
 *   node tools/run-fast-tests.mjs                 # 跑全部快速用例
 *   node tools/run-fast-tests.mjs --list          # 只列清单（不跑），每行一个相对路径
 *   node tools/run-fast-tests.mjs --list --json   # 清单 + 分组说明的 JSON
 *   node tools/run-fast-tests.mjs --filter mask   # 只跑路径含 `mask` 的用例
 *   node tools/run-fast-tests.mjs test/core.test.mjs test/builder.test.mjs
 *                                                 # 传位置参数 = 只跑这些（追加到清单之后过滤）
 *   node tools/run-fast-tests.mjs -- --test-name-pattern "P13B.4"
 *                                                 # `--` 之后原样透传给 `node --test`
 *   node tools/run-fast-tests.mjs --concurrency 4 # 覆盖默认并发
 *
 * 退出码：0 = 全部通过；1 = 有失败或清单为空；2 = 参数非法。
 * 任何一步失败都会把该文件的 `node --test` 原始输出整段打印出来，不做二次摘要——
 * 快速入口的价值是「一眼看到失败在哪」，不是再让人去翻日志。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 快速清单。每条都写明「它守住什么」，而不是只列文件名——
 * 后来者要判断「我这次改动该跑哪几组」时，看的是这些说明。
 *
 * 入选判据（全部满足）：
 *   1. 不需要 Chromium / Playwright / 浏览器（`test/e2e/**` 一律不收）；
 *   2. 不依赖网络、不依赖外部数据集下载；
 *   3. 单文件自足（不靠别的测试先跑出产物）；
 *   4. **实测单文件 ≤ 25 秒**（`--test-name-pattern` 只决定跑哪些用例，
 *      不能省掉模块顶层 import 与 `diagnosePhotoOnly` 那类重型端到端重建，
 *      所以筛选必须按**整文件实测耗时**做，不能按"看起来只是单测"猜）。
 *
 * ── 实测耗时（2026-12-11，Windows / Node 22.22.2，单文件串行）────────────────
 * 收入的文件：单文件耗时从毫秒级到十几秒不等；全清单整跑约 1–2 分钟（文件数/用例数随 Phase 增补而变，
 * 以 `--list` 输出为准，不在此硬钉数字）。
 * Phase 16 包 B 新增的 `test/phase16-cli-gates-and-model-tier.test.mjs` 占比最大（单文件 12.1 s，
 * 内含两次真实 CPU 渲染 `diff`，已并行）；它守住「CLI 会不会说假话」，不能挪去 `npm test`。**刻意不收**的：
 *   · `test/phase13-low-elevation-visual-hull.test.mjs` **218 s**——8 格端到端
 *     `diagnosePhotoOnly` × `plain`/`BOM` 重建，快速入口等不起（它仍在 `npm test` 里）；
 *   · `test/phase15-low-contrast-mask-and-fast-test.test.mjs` **186 s**——本包的增强验证
 *     要做 60239 六视角 + 四模型端到端，属于**验收套件**而非快速回归；
 *   · `test/phase7-hygiene-and-ceilings.test.mjs` **38 s**——含夹具复算，同样留给 `npm test`；
 *   · `60239-*.test.mjs`（重型合成/手册套件）、`photo-benchmark.test.mjs`（跑整份基准清单）、
 *     `diff*.test.mjs` 的浏览器分支、`viewer-*.test.mjs`（要 dist 产物）、以及任何 `e2e` 目录下的用例。
 */
export const FAST_TESTS = Object.freeze([
  // ── 核心物理与校验（4 大红线：零穿模 / 凸点扣底孔 / 结构审计 / 步骤支撑）──────
  { file: 'test/core.test.mjs', why: '核心校验主干：穿模、悬空、步骤支撑顺序、warning 精确断言' },
  { file: 'test/builder.test.mjs', why: 'builder API 契约（add/on/stud/at 与自动坐标）' },
  { file: 'test/instruction-motion.test.mjs', why: '主体和分组装配、关节行程、运动覆盖与待机复位' },
  { file: 'test/flight1215-v5.test.mjs', why: 'Phase 31 装配/动作回归：手持机芯回装路径、双脚锁止与合拢行程连续、四套动作限位与复位' },
  { file: 'test/flight1215-keyframes.test.mjs', why: 'Phase 31 关键帧运动：双侧镜像独立区间、短时碰撞不可跳过、非法关键帧拒绝' },
  { file: 'test/paired-hinge.test.mjs', why: 'Phase 31 配对铰链：双轴扣合与反向闭合、缺失/错位轴 fail-closed、等速扫掠碰撞' },
  { file: 'test/builder-guard.test.mjs', why: 'builder 的 fail-closed 护栏（非法件号/颜色/越界）' },
  { file: 'test/builder-mirrored-pair.test.mjs', why: '镜像/手性对替换与左右对称坐标' },
  { file: 'test/defect-gates.test.mjs', why: '缺陷门禁：结构审计码与降级行为' },
  { file: 'test/ground-support.test.mjs', why: '落地支撑与单连通判定' },

  // ── 模块化 / 规范一致性 / 去硬编码守卫 ────────────────────────────────────
  { file: 'test/m4-optimizations.test.mjs', why: 'F22：6 个大文件已拆分、子模块可解析、门面导出数不变' },
  { file: 'test/docs-spec-consistency.test.mjs', why: 'AGENTS/CLAUDE/SKILL 三副本逐字一致（改规范只改 AGENTS）' },
  { file: 'test/phase7-hygiene-and-ceilings.test.mjs', why: '去硬编码守卫（src 里不得出现套装名/套装号条件分支）' },

  // ── 照片掩膜与转换边界（Phase 4/6/13/15 的关键不变量）──────────────────────
  { file: 'test/photo-convert-boundary.test.mjs', why: 'photo-io fail-closed 边界：非法目录/越界路径/解码失败' },
  { file: 'test/mask-fragmentation-and-rescue.test.mjs', why: '掩膜碎片化判据与白底救援的采纳闸门' },
  { file: 'test/mask-dark-part-recall.test.mjs', why: '深色件召回不退化' },
  { file: 'test/mask-scoring-reproducibility.test.mjs', why: '掩膜实现确定性与评分可复现' },
  { file: 'test/phase15-fast-entry-contract.test.mjs', why: '本入口自身的契约：清单存在、package.json 接线、Windows 不弹黑窗、参数语义' },
  // Phase 16 包 B：本文件里两次真实 CLI `diff`（CPU 渲染，约 5.5 s/次）已改并行，
  // 整文件实测 12.1 s（Windows / Node 22）。它是「CLI 是否在说假话」这个类别唯一的守卫：
  // 降级视角假绿、eval-gt --ceilings 空合同、booklet 虚报页数，三者都不会被别的用例捕获。
  { file: 'test/phase16-cli-gates-and-model-tier.test.mjs', why: 'Phase 16 包 B：diff 降级假绿审计 + eval-gt --ceilings 门禁 + booklet 真实页数 + 模型能力分级四维门槛' },

  // ── Part-F1 门禁与冻结上界 ──────────────────────────────────────────────
  { file: 'test/part-f1-ceiling.test.mjs', why: 'Part-F1 冻结上界（reachColor / partColorMax 只升不降）' },

  // ── 近期 Phase 关键单测（Phase 14 屋顶/侧甲对称 + SNOT 回退）──────────────
  { file: 'test/phase14-roof-phase-and-slope.test.mjs', why: 'Phase 14 包 A：屋顶相位锚定与坡面/侧甲对称' },
  { file: 'test/phase14-snot-symmetry-and-suite.test.mjs', why: 'Phase 14 包 B：侧甲候选表轮换回退与批量复测工具' },

  // ── 构建/导出最小闭环（不需要 dist 与浏览器）──────────────────────────────
  { file: 'test/ldraw.test.mjs', why: 'LDraw 导出坐标/朝向/色号映射' },
  { file: 'test/catalog-merge.test.mjs', why: '精选目录与 LDraw 合并后的件号解析' },

  // ── 说明书图纸真值核对（Phase 56C）──────────────────────────────────────────
  { file: 'test/phase56-instructions.test.mjs', why: '官方说明书逐步骤真值核对：全命中/错色/错件/件号冲突/多余件/朝向置信分级/范围与整机准确率禁令/缺页越界/来源摘要不符/离线 CLI；不分发 PDF，真实 PDF 仅存在时可选 smoke' },
  { file: 'test/phase56-31099-main.test.mjs', why: '31099 全册 34 步真值：前9步逐字复用一致性、累计 102 件口径、assumed 件号标记、轮胎近似声明、翻转/镜像/子组件事实、步骤10-13金标、离线与 --pdf 全册对照；不分发 PDF' },
]);

function parseArgv(argv) {
  const opts = { list: false, json: false, filter: null, concurrency: null, passthrough: [], explicit: [] };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--') { opts.passthrough = argv.slice(i + 1); break; }
    if (tok === '--list') { opts.list = true; continue; }
    if (tok === '--json') { opts.json = true; continue; }
    if (tok === '--filter') {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error('--filter 需要取值');
      opts.filter = v;
      i += 1;
      continue;
    }
    if (tok.startsWith('--filter=')) { opts.filter = tok.slice('--filter='.length); continue; }
    if (tok === '--concurrency') {
      const v = Number(argv[i + 1]);
      if (!Number.isInteger(v) || v < 1) throw new Error('--concurrency 需要 ≥1 的整数');
      opts.concurrency = v;
      i += 1;
      continue;
    }
    if (tok.startsWith('--concurrency=')) {
      const v = Number(tok.slice('--concurrency='.length));
      if (!Number.isInteger(v) || v < 1) throw new Error('--concurrency 需要 ≥1 的整数');
      opts.concurrency = v;
      continue;
    }
    if (tok === '-h' || tok === '--help') { opts.help = true; continue; }
    if (tok.startsWith('-')) throw new Error(`未知选项：${tok}`);
    // 位置参数：必须是 test/ 下的 .test.mjs（与 --list 输出同一种写法，粘贴即用）
    if (!/^test\/.+\.test\.mjs$/.test(tok)) {
      throw new Error(`位置参数必须是 test/ 下的 .test.mjs 相对路径，收到 ${tok}`);
    }
    opts.explicit.push(tok);
  }
  return opts;
}

const USAGE = `用法：
  node tools/run-fast-tests.mjs                   跑全部快速用例
  node tools/run-fast-tests.mjs --list            只列清单
  node tools/run-fast-tests.mjs --list --json     清单 + 说明的 JSON
  node tools/run-fast-tests.mjs --filter <子串>   只跑路径含该子串的用例
  node tools/run-fast-tests.mjs --concurrency N   覆盖默认并发（默认 2）
  node tools/run-fast-tests.mjs <a.test.mjs> ...  只跑这些文件（须在清单内或路径合法）
  node tools/run-fast-tests.mjs -- --test-name-pattern "P13B.4"
                                                   -- 之后的参数原样透传给 node --test`;

/** 选定要跑的清单（排序稳定，便于逐字断言与复现）。 */
export function selectFastTests({ filter = null, explicit = [] } = {}) {
  let picked = FAST_TESTS.slice();
  if (explicit.length) {
    const wanted = new Set(explicit);
    picked = picked.filter((t) => wanted.has(t.file));
    const missing = explicit.filter((f) => !FAST_TESTS.some((t) => t.file === f));
    if (missing.length) {
      throw new Error(`以下文件不在快速清单内：${missing.join(', ')}（先用 --list 看清单；确要跑请用 node --test）`);
    }
  }
  if (filter) picked = picked.filter((t) => t.file.includes(filter));
  return picked.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

function main() {
  let opts;
  try {
    opts = parseArgv(process.argv.slice(2));
  } catch (e) {
    console.error(`[test:fast] ${e.message}\n\n${USAGE}`);
    return 2;
  }
  if (opts.help) { console.log(USAGE); return 0; }
  // 先确认清单里的文件真的存在：清单漂移（文件被改名/删除）必须当场报错，
  // 而不是让 `node --test` 用「0 个用例、0 失败」的绿报告把缺失掩盖过去。
  const absent = FAST_TESTS.filter((t) => !fs.existsSync(path.join(ROOT, t.file)));
  if (absent.length) {
    console.error(`[test:fast] 清单里的文件不存在（清单已漂移）：\n${absent.map((t) => `  - ${t.file}`).join('\n')}`);
    return 1;
  }

  let selected;
  try {
    selected = selectFastTests({ filter: opts.filter, explicit: opts.explicit });
  } catch (e) {
    console.error(`[test:fast] ${e.message}`);
    return 2;
  }
  if (!selected.length) {
    console.error('[test:fast] 过滤后没有任何用例可跑（清单为空）');
    return 1;
  }

  if (opts.list) {
    if (opts.json) {
      console.log(JSON.stringify({
        root: ROOT,
        count: selected.length,
        tests: selected,
      }, null, 2));
    } else {
      for (const t of selected) console.log(t.file);
    }
    return 0;
  }

  const concurrency = opts.concurrency ?? 2;
  const files = selected.map((t) => t.file);
  const args = [
    '--test',
    `--test-concurrency=${concurrency}`,
    ...files,
    ...opts.passthrough,
  ];
  const started = Date.now();
  console.log(`[test:fast] ${files.length} 个文件 / 并发 ${concurrency} …`);
  // windowsHide: true —— 硬要求：Windows 下不得弹出新的 cmd/conhost 窗口。
  // 不用 detached（会开独立控制台）、不用 shell（会多一层 cmd）。
  const res = spawnSync(process.execPath, args, {
    cwd: ROOT,
    stdio: 'inherit',
    windowsHide: true,
    // 显式清掉可能让 Node 走交互式输出的环境变量，保证在 CI/管道里也是纯文本
    env: { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR ?? '0' },
  });
  const elapsedMs = Date.now() - started;
  if (res.error) {
    console.error(`[test:fast] 无法启动 node --test：${res.error.message}`);
    return 1;
  }
  const code = res.status ?? 1;
  if (code !== 0) {
    console.error(`[test:fast] 失败（exit ${code}），清单见 --list；上面的输出即原始报告，本脚本不做二次摘要`);
    return 1;
  }
  console.log(`[test:fast] 全部通过（${files.length} 个文件，${(elapsedMs / 1000).toFixed(1)} s）`);
  return 0;
}

// 直接执行才跑主流程；被测试 import 时只暴露 FAST_TESTS / selectFastTests（不产生副作用）。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
