import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

import { mergeCatalogParts } from '../src/core/core.js';
import {
  bakeForBOM,
  bakeHybridModelGeometries,
  collectExportParts,
} from '../src/core/export/ldraw-bundle.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ext = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts;
const curated = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts;
const cat = {
  parts: mergeCatalogParts(ext, curated),
  colors: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors,
};

const CHROME = [
  process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find((p) => fs.existsSync(p));

test('F23-1: bakeForBOM 收集主装配与 submodels 全部零件并支持 .bin.gz 混合回退及色号重映射', () => {
  const model = {
    meta: { name: 'hybrid-submodel-test' },
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'p2', part: '4589b', color: 14, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
    submodels: {
      arm: {
        label: '机械臂',
        parts: [
          { id: 's1', part: '1', color: 15, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
        ],
      },
    },
  };

  assert.equal(collectExportParts(model).length, 3);

  // 空 LDraw roots 时强制走 catalog/geom/<id>.bin.gz 资产回退
  const binOnly = bakeForBOM(model, cat, { roots: [] });
  assert.equal(binOnly.noDat.length, 0);
  assert.equal(binOnly.geomAssets, 3);
  assert.equal(binOnly.source, 'geom-asset');
  assert.ok(binOnly.data['3001|4']?.groups['4']?.length > 0);
  assert.ok(binOnly.data['4589b|14']?.groups['14']?.length > 0);
  assert.ok(binOnly.data['1|15']?.groups['15']?.length > 0, 'submodels 内零件应一同烘焙');
  assert.equal(binOnly.data['1|15']?.groups['16'], undefined, '默认色 16 应被映射到目标色 15');
  assert.ok(binOnly.data['1|15'].stats.triangles > 0);
  assert.ok(binOnly.triangles > 0);

  // 使用精选 LDraw 目录时：3001 与 4589b(alias->4589.dat) 走 .dat，而精选目录缺失 .dat 的 1 走 .bin.gz 混合回退
  const curatedRoot = path.join(ROOT, 'catalog', 'ldraw');
  const hybrid = bakeHybridModelGeometries(model, cat, { roots: [curatedRoot] });
  assert.equal(hybrid.noDat.length, 0);
  assert.ok(hybrid.parts >= 3);
  assert.equal(hybrid.geomAssets, 1);
  assert.equal(hybrid.source, 'hybrid-ldraw+geom-asset');
});

test('F23-2: bakeForBOM 对缺失 .dat 的非站姿件不静默回退站姿 .bin.gz', () => {
  const posedModel = {
    meta: { name: 'posed-no-downgrade' },
    parts: [
      {
        id: 'p1',
        part: '3001',
        color: 4,
        at: [0, 0, 0],
        rot: 0,
        up: '+y',
        pose: 'seated-v1',
        step: 1,
      },
    ],
  };
  const res = bakeForBOM(posedModel, cat, { roots: [] });
  assert.equal(res.geomAssets, 0);
  assert.ok(res.noDat.some((e) => String(e).includes('3001') && String(e).includes('seated-v1')));
});

test('F23-3: CLI brickkit export 默认与 -o/--geom 导出并在 file:// 下 Chromium 零方块降级', { skip: !CHROME && '缺少 Chrome/Edge' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f23-export-'));
  try {
    const modelPath = path.join(tmp, 'sample.brick.json');
    const outHtml = path.join(tmp, 'sample.out.viewer.html');
    const model = {
      meta: { name: 'f23-export-model' },
      parts: [
        { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
        { id: 'p2', part: '4589b', color: 14, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
        { id: 'p3', part: '1', color: 15, at: [4, 0, 0], rot: 0, up: '+y', step: 2 },
      ],
      submodels: {
        moduleA: {
          label: '子组件A',
          parts: [
            { id: 's1', part: '2', color: 1, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
          ],
        },
      },
    };
    fs.writeFileSync(modelPath, JSON.stringify(model, null, 2), 'utf8');

    const stdout = execFileSync(process.execPath, [
      path.join(ROOT, 'cli/brickkit.mjs'),
      'export', modelPath, '-o', outHtml, '--geom', 'ldraw',
    ], { cwd: ROOT, encoding: 'utf8' });

    const cliOut = JSON.parse(stdout);
    assert.equal(cliOut.ok, true);
    assert.equal(cliOut.command, 'export');
    assert.equal(cliOut.geom, 'ldraw');
    assert.equal(cliOut.noDat, 0);
    assert.ok(cliOut.ldraw >= 4);
    assert.ok(cliOut.triangles > 0);
    assert.ok(fs.existsSync(outHtml));

    const html = fs.readFileSync(outHtml, 'utf8');
    assert.match(html, /window\.__BRICK_MODEL__=/);
    assert.match(html, /window\.__LDRAW_GEOM__=/);

    const defaultStdout = execFileSync(process.execPath, [
      path.join(ROOT, 'cli/brickkit.mjs'),
      'export', modelPath,
    ], { cwd: ROOT, encoding: 'utf8' });
    const defaultCli = JSON.parse(defaultStdout);
    assert.equal(defaultCli.ok, true);
    assert.equal(defaultCli.geom, 'ldraw');
    assert.ok(defaultCli.file.endsWith('sample.viewer.html'));
    assert.ok(fs.existsSync(defaultCli.file));

    const paramOut = path.join(tmp, 'sample.param.viewer.html');
    const paramStdout = execFileSync(process.execPath, [
      path.join(ROOT, 'cli/brickkit.mjs'),
      'export', modelPath, '-o', paramOut, '--geom', 'param',
    ], { cwd: ROOT, encoding: 'utf8' });
    const paramCli = JSON.parse(paramStdout);
    assert.equal(paramCli.ok, true);
    assert.equal(paramCli.geom, 'param');
    const paramHtml = fs.readFileSync(paramOut, 'utf8');
    assert.match(paramHtml, /window\.__GEOM_PARAM__=true/);
    assert.doesNotMatch(paramHtml, /window\.__LDRAW_GEOM__=/);

    const browser = await chromium.launch({
      executablePath: CHROME,
      headless: true,
      args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
    });
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
      const pageErrors = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.goto(pathToFileURL(outHtml).href);
      await page.waitForFunction(() => window.brickkit?.state?.objs?.length === 3);

      const inspect = await page.evaluate(() => ({
        geomStat: window.__geomStat,
        objs: window.brickkit.state.objs.length,
        hasSubGeom: Boolean(window.__LDRAW_GEOM__?.data?.['2|1']),
      }));

      assert.equal(pageErrors.length, 0, `pageerror: ${pageErrors.join('; ')}`);
      assert.equal(inspect.geomStat.geom, 'ldraw');
      assert.equal(inspect.geomStat.fallback, 0);
      assert.equal(inspect.geomStat.ldraw, 3);
      assert.equal(inspect.hasSubGeom, true);
    } finally {
      await browser.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F22-1: 6 个核心大文件已完成模块拆分并保持入口体积收敛', () => {
  /**
   * 行数预算（2026-11-29 重冻）。
   *
   * 历史沿革，避免下次再花一遍力气重新论证：
   *   1. `tools/photo-loop.mjs` 669 → 530：`USAGE` + `parseArgs` 整体抽到
   *      `tools/photo-loop/cli-args.mjs`，入口重导出，公共 API 不变（真实下降 139 行）。
   *   2. `src/core/diff.js` 500 → 570：**只上调上限，没有搬代码**。diff.js 被
   *      `bench/manifests/*.json` 冻结了 git blob（`code.diff`），动它会让三份冻结证据
   *      清单失效；要搬必须同轮重跑 benchmark 重冻。
   *   3. `src/viewer/main.js` 5300 → 6400 → 6300（2026-11-29 实测 6224）：
   *      · 2026-11-22 那轮上调到 6400 时给出的理由是「没有可安全抽出的块」——
   *        本轮逐函数复核，这个结论**对大部分代码仍然成立**：`loadModel`(544 行) 引用
   *        10 个模块级单例、`finishBoot`(111 行) 同样 10 个、`reenableControls`(296 行)
   *        9 个；真要拆必须先把这些单例收敛成显式 ctx 注入，属独立重构。
   *      · 但同时查出两处**当时漏掉**的可回收空间，已实际处理：
   *          a) 三个死代码共 81 行（`isSimplifiedGeometry` / `jointLegality` /
   *             `viewportRect`，定义后全文件零调用），已删除；
   *          b) `XRAY-GRADE-BEGIN/END` 之间的分级实现（46 行）本来就自包含
   *             （不引用任何单例，只对 validate 报告做纯函数归集），已抽到
   *             `src/viewer/xray-grade.js`，main.js 改为 import。
   *        合计真实下降 46 行（6270 → 6224），并把预算从 6400 收紧到 6300。
   *      · 剩余空间仍不建议硬拆：再往下抽任何一个 >100 行的函数都要先做 ctx 注入重构。
   *   4. `src/viewer/main.js` 6300 → **5800**（2026-12 实测 5648，净减 637 行）：
   *      上一轮「没有可安全抽出的块」的结论本轮被证伪——**可以**抽，前提是先做 ctx 注入。
   *      两块都是高内聚功能域，抽走后行为逐字不变、无套装名/号分支：
   *        a) 图纸宿主（新标签页入口 / 内联生成 / 弹窗拦截兜底）→ `src/viewer/booklet-host.js`
   *           （`createBookletHost`）。生成计数与启动计时器仍留在 main.js，经 `bookState`
   *           传入，避免同一份状态存两处。
   *        b) 模块树 + 属性栏 + 状态条 → `src/viewer/workbench-panels.js`
   *           （`createWorkbenchPanels`）。`selectionIds` / `independentDisconnectMode` /
   *           `pendingDeleteConfirm` 仍由 main.js 唯一持有，模块经 getter/setter 访问。
   *      预算随实测收紧到 5800（留 500+ 行缓冲，不再贴线）。
   *
   * 结论口径：**预算值必须与实测值一致**，任何人再往上加代码都要重新论证一次。
   */
  const budgets = [
    ['src/core/core.js', 1600],
    ['src/core/builder.js', 2000],
    ['src/core/photo-convert.js', 550],
    ['src/core/diff.js', 570],
    ['tools/photo-loop.mjs', 650],
    ['src/viewer/main.js', 5800],
  ];
  for (const [rel, maxLines] of budgets) {
    const abs = path.join(ROOT, rel);
    assert.ok(fs.existsSync(abs), `缺少入口文件: ${rel}`);
    const lineCount = fs.readFileSync(abs, 'utf8').split(/\r?\n/).length;
    assert.ok(lineCount <= maxLines, `${rel} 行数 ${lineCount} 超出模块化预算 ${maxLines}`);
  }

  const submodules = [
    'src/core/geom/transforms.js',
    'src/core/catalog/merge.js',
    'src/core/photos/check-photos.js',
    'src/core/collision/boxes.js',
    'src/core/connectors/matching.js',
    'src/core/collision/sweep.js',
    'src/core/assembly/mounts.js',
    'src/core/audit/structure-audit.js',
    'src/core/audit/assembly-audit.js',
    'src/core/export/ldraw.js',
    'src/core/builder/step-planner.js',
    'src/core/builder/bond-patterns.js',
    'src/core/convert/subject.js',
    'src/core/convert/layer-profile.js',
    'src/core/convert/seam-symmetry.js',
    'src/core/convert/scaffold-plan.js',
    // 2026-11-30：绝对尺度贯通/量纲验收拆出的两个子模块
    // （photo-convert.js 保持 ≤550 行预算、导出基线仍为 30，未上调任何门槛）
    'src/core/convert/scale-gate.js',
    'src/core/convert/photo-baseline.js',
    // 2026-12-07：Phase 4/5 抽出的照片 IO 边界、表面取色与 VLM 先验闭环子模块
    'src/core/convert/photo-io.js',
    // 2026-12-11（Phase 15 包 B）：低对比度/白底白件掩膜增强通道（opt-in，默认关闭）
    'src/core/convert/low-contrast-mask.js',
    'src/core/convert/parts/surface-color.js',
    'src/core/convert/parts/symmetry-tiler.js',
    'src/core/convert/vlm/observation-priors.js',
    'src/core/convert/vlm/reconstruct-with-priors.js',
    'src/core/diff/mask-extract.js',
    'src/core/diff/render-session.js',
    'src/core/diff/manual-mask.js',
    'src/core/diff/metrics.js',
    'src/core/diff/attribution.js',
    'tools/photo-loop/protocol.mjs',
    'tools/photo-loop/gates.mjs',
    'tools/photo-loop/stages.mjs',
    // 2026-11-22：USAGE + parseArgs 从 photo-loop.mjs 抽出（F22 行数预算）
    'tools/photo-loop/cli-args.mjs',
    'src/viewer/shadow.js',
    'src/viewer/xray-ui.js',
    'src/viewer/photo-ui.js',
    'src/viewer/detail-mount.js',
    'src/viewer/viewer-io.js',
    'src/viewer/geom-refresh.js',
    // 2026-11-29：X-Ray 分级（validate code → 0..3）从 main.js 的 XRAY-GRADE 标记区抽出
    'src/viewer/xray-grade.js',
    // 2026-12：main.js 6300 → 5800 收口抽出的两个高内聚功能域
    'src/viewer/booklet-host.js',
    'src/viewer/workbench-panels.js',
  ];
  for (const rel of submodules) {
    const abs = path.join(ROOT, rel);
    assert.ok(fs.existsSync(abs), `缺少拆分后的子模块: ${rel}`);
    assert.ok(fs.statSync(abs).size > 100, `子模块内容异常偏小: ${rel}`);
  }
});

test('F22-2: 门面重导出数量兼容旧调用方且所有子模块可正常解析/语法合法', async () => {
  const facadeExpect = [
    ['src/core/core.js', 74],
    ['src/core/builder.js', 9],
    ['src/core/photo-convert.js', 30],
    // 55 → 60（2026-11-22 重冻）：新增的 5 个符号来自拆出的子模块重导出
    // （diff-ext / metrics 的新增导出），是既有调用方在用的公共 API，
    // 删掉会破坏兼容；这里按实测值重冻，并保留"数量必须精确"的约束。
    ['src/core/diff.js', 60],
    ['tools/photo-loop.mjs', 73],
  ];
  for (const [rel, expectedCount] of facadeExpect) {
    const ns = await import(pathToFileURL(path.join(ROOT, rel)).href);
    assert.equal(Object.keys(ns).length, expectedCount, `${rel} 导出符号数与基线不一致`);
  }

  // 所有核心/工具子模块均可直接在 Node ESM 中无循环、无缺依赖地导入
  const nodeSubmodules = [
    'src/core/geom/transforms.js',
    'src/core/catalog/merge.js',
    'src/core/photos/check-photos.js',
    'src/core/collision/boxes.js',
    'src/core/connectors/matching.js',
    'src/core/collision/sweep.js',
    'src/core/assembly/mounts.js',
    'src/core/audit/structure-audit.js',
    'src/core/audit/assembly-audit.js',
    'src/core/export/ldraw.js',
    'src/core/builder/step-planner.js',
    'src/core/builder/bond-patterns.js',
    'src/core/convert/subject.js',
    'src/core/convert/layer-profile.js',
    'src/core/convert/seam-symmetry.js',
    'src/core/convert/scaffold-plan.js',
    // 2026-11-30：绝对尺度贯通/量纲验收拆出的两个子模块
    // （photo-convert.js 保持 ≤550 行预算、导出基线仍为 30，未上调任何门槛）
    'src/core/convert/scale-gate.js',
    'src/core/convert/photo-baseline.js',
    // 2026-12-07：Phase 4/5 抽出的照片 IO 边界、表面取色与 VLM 先验闭环子模块
    'src/core/convert/photo-io.js',
    // 2026-12-11（Phase 15 包 B）：低对比度/白底白件掩膜增强通道（opt-in，默认关闭）
    'src/core/convert/low-contrast-mask.js',
    'src/core/convert/parts/surface-color.js',
    'src/core/convert/parts/symmetry-tiler.js',
    'src/core/convert/vlm/observation-priors.js',
    'src/core/convert/vlm/reconstruct-with-priors.js',
    'src/core/diff/mask-extract.js',
    'src/core/diff/render-session.js',
    'src/core/diff/manual-mask.js',
    'src/core/diff/metrics.js',
    'src/core/diff/attribution.js',
    'tools/photo-loop/protocol.mjs',
    'tools/photo-loop/gates.mjs',
    'tools/photo-loop/stages.mjs',
  ];
  for (const rel of nodeSubmodules) {
    const ns = await import(pathToFileURL(path.join(ROOT, rel)).href);
    assert.ok(Object.keys(ns).length > 0, `子模块 ${rel} 无有效导出`);
  }

  // Viewer 新增子模块语法与工厂导出检查（viewer-io 含 esbuild JSON import）
  const viewerMods = [
    ['src/viewer/shadow.js', 'createShadow'],
    ['src/viewer/xray-ui.js', 'createXrayUI'],
    ['src/viewer/photo-ui.js', 'createPhotoWorkbench'],
    ['src/viewer/detail-mount.js', 'createDetailMountFactory'],
    ['src/viewer/viewer-io.js', 'createViewerIO'],
    ['src/viewer/geom-refresh.js', 'createGeomRefresh'],
    // 2026-12：main.js 6300 → 5800 收口抽出的两个高内聚功能域
    ['src/viewer/booklet-host.js', 'createBookletHost'],
    ['src/viewer/workbench-panels.js', 'createWorkbenchPanels'],
  ];
  for (const [rel, fnName] of viewerMods) {
    const abs = path.join(ROOT, rel);
    execFileSync(process.execPath, ['--check', abs], { cwd: ROOT });
    const src = fs.readFileSync(abs, 'utf8');
    assert.match(src, new RegExp(`export\\s+function\\s+${fnName}\\b`), `${rel} 必须导出 ${fnName}`);
  }
});

