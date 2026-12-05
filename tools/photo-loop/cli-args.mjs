// photo-loop 的 CLI 参数解析与用法文本（从 tools/photo-loop.mjs 抽出，F22 行数预算）。
//
// 只做「argv → 选项对象」的纯映射，不碰运行期状态、不发命令、不读会话目录
//（除了 --spare / --revise-max-actions-by-rule 的 `@file` 内联文件）。
// 抽出的目的单纯是让入口文件回到预算内：本模块被 tools/photo-loop.mjs
// **原样重导出**，公共 API 与 CLI 行为完全不变。

import fs from 'node:fs';
import path from 'node:path';
import { STAGE_ORDER, PhotoLoopError } from './protocol.mjs';
import { assertOptimizerInputSplit } from '../../src/core/optimize/dataset.js';
import { optimizeUsage, parseOptimizeFlags } from './optimize-cli.mjs';
export const USAGE = `用法：node tools/photo-loop.mjs <会话id> <阶段[,阶段…]|all|optimize> [选项]

阶段（固定顺序）：${STAGE_ORDER.join(' → ')}
  inspect   扫描照片 / 机位判定 / check-photos 覆盖检查（--init 生成清单，--calibrate 真实标定 roll）
  scaffold  生成脚手架占位骨架（默认只落 loop/，--adopt-scaffold 才写会话模型）
  validate  validate --seam-audit --motion-audit（0 error + 6 个结构码全 0 才算通过）
  diagnose  convert-diagnose（默认 --no-render；--render 才有层厚口径）
  diff      diff 双门槛（score ≥ 0.6 且 structuralGate.passed）
  revise    有限自动修订（R1/R4，需要渲染口径诊断；changed>0 才写回模型）
  export    三件套导出（前置：validate 通过 + diff 达标 + 机位已标定 + 版本绑定）

${optimizeUsage()}

选项：
  --work-root <dir>      work/<session> 的父目录（默认仓库根；测试可指向临时目录）
  --repo-root <dir>      仓库根（默认按本文件位置推导）
  --photos <file>        照片清单（默认 <会话>/loop/photos.json）
  --photo-dir <dir>      照片目录（默认 <会话>/photos）
  --preset <name>        拍照分层预设：ortho-minimal, set-bom, full-orbit（默认 full-orbit）
  --bom <file>           BOM 零件清单文件路径或 JSON（配合 set-bom）
  --init                 没有清单时用 photo-init 生成（已有清单带实测 roll 时会拒绝覆盖，
                         因为 photo-init 只写 az=0/el=0 且不带 roll，覆盖会静默丢失机位）
  --force-reinit         配合 --init：显式确认「重扫并覆盖清单」，会丢掉 roll/sha256/subject
  --calibrate            对缺 roll 的照片跑真实 calibratePhoto 并写回清单
  --max-calibrations <n> 标定上限（默认 8）
  --render               diagnose 走渲染口径（revise 的前提）
  --with-scaffold        all 时插入 scaffold 阶段
  --adopt-scaffold       把脚手架产物写入会话模型（仍是占位骨架，导出会拒绝）
  --archetype <name>     scaffold 构型：auto / tower / fuselage-wing（默认 auto）
  --dims-base <mode>     scaffold 绝对尺度来源：yPlates / xStuds / xz / bottom_xz
  --dims WxDxH           scaffold 显式尺寸（覆盖反解，同时驱动 Visual Hull 雕刻）
  --expected-dims WxDxH  已知的真实尺寸：scaffold 产物必须逐轴落在 ±15% 且体积比 ≥ 0.55（默认口径，见 src/core/convert/scale-gate.js），否则 scale-mismatch
  --dataset <file>       评测清单（brickkit-eval-dataset/1）：与 --object-id 一起用时，既从对象读取 expectedDims，
                         也硬拦截 holdout 对象进入优化/修订（holdout 只能走 tools/eval-holdout.mjs）
  --object-id <id>       --dataset 中被重建的对象 id（必须存在，且 split 必须是 dev）
  --aspect-xy <num>      scaffold 照片宽/高（自洽基准高度；不传则按实测 targetXY 自动重跑一次）
  --white-rescue         scaffold 用白底修复掩膜（白翼贴白底时必须开）
  --export-kinds <list>  导出子集：viewer,booklet,ldraw（默认全部）
  --corrections <keys>   本次要消费的纠正 key（逗号分隔；只有真被动作触及才写回执）
  --spare <json|@file>   备件表 [{part,color,qty}]（photo-revise 的库存来源）
  --allow-cantilever     启用 R2 悬臂/立柱宽度微调（仍需该层带具备渲染口径厚度证据）
  --no-color-correction  禁用 R3 颜色纠正（默认启用；需要与当前模型绑定的 diff 报告）
  --no-isolate-modules   关闭敏感模块隔离（默认隔离：SNOT/机关模块不参与自动修订）
  --revise-max-actions <n>        修订动作总预算（默认 6）
  --revise-max-actions-by-rule <json|@file>  逐规则预算，如 {"R1":2,"R3":4}
  --cantilever-min-delta <n>      R2 触发的 |deltaStuds| 下限（默认 0.8）
  --allow-bom-stock      允许把模型自身 BOM 里的件当备件（默认不允许）
  --min-valid-photos <n> diff 防真空：非降级照片下限（默认 1）
  --max-degraded <n>     diff 防真空：降级照片上限（默认 0）
  --force                忽略复用缓存，强制重跑
  --json                 只输出 JSON 摘要
  -h, --help             显示本帮助

退出码：0 = 阶段成功 / 循环 completed；1 = 验证失败或阶段失败；3 = 受阻但可继续（机位/证据/待确认）；2 = 用法错误。
安全边界：所有外部命令走固定命令集、参数数组、shell:false；本工具不执行任意命令。`;

export function parseArgs(argv = []) {
  const list = Array.isArray(argv) ? argv.map(String) : [];
  if (list.includes('-h') || list.includes('--help')) return { help: true };
  const flag = (name, def = null) => {
    const i = list.indexOf(`--${name}`);
    if (i < 0) return def;
    const v = list[i + 1];
    if (v === undefined || v.startsWith('--')) return true;
    return v;
  };
  const has = (name) => list.includes(`--${name}`);
  const numeric = (name, def) => {
    const raw = flag(name, null);
    if (raw === null) return def;
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new PhotoLoopError('invalid-number', `--${name} 必须是数字，收到 ${raw}`, { status: 2 });
    return n;
  };
  // 位置参数：sessionId 与 stages（跳过所有以 -- 开头的 flag 及其值）
  const positional = [];
  for (let i = 0; i < list.length; i += 1) {
    const tok = list[i];
    if (tok.startsWith('--')) {
      const next = list[i + 1];
      if (next !== undefined && !next.startsWith('--')) i += 1;
      continue;
    }
    if (tok.startsWith('-') && tok.length > 1) { const next = list[i + 1]; if (next !== undefined && !next.startsWith('-')) i += 1; continue; }
    positional.push(tok);
  }
  const sessionId = positional[0] || '';
  const stages = positional[1] || 'all';
  let spare = null;
  const spareRaw = flag('spare', null);
  if (typeof spareRaw === 'string') {
    const text = spareRaw.startsWith('@') ? fs.readFileSync(spareRaw.slice(1), 'utf8') : spareRaw;
    try { spare = JSON.parse(text); } catch (err) { throw new PhotoLoopError('invalid-spare', `--spare 不是合法 JSON：${err.message}`, { status: 2 }); }
    if (!Array.isArray(spare)) throw new PhotoLoopError('invalid-spare', '--spare 必须是数组 [{part,color,qty}]', { status: 2 });
  }
  const correctionsRaw = flag('corrections', null);
  const correctionKeys = typeof correctionsRaw === 'string' ? correctionsRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
  // 量纲验收：已知真实尺寸（可选项），写成 WxDxH。格式错直接 exit 2，不静默忽略。
  let expectedDims = null;
  const expectedRaw = flag('expected-dims', null);
  if (typeof expectedRaw === 'string') {
    const m = expectedRaw.match(/^(\d+)[xX×](\d+)[xX×](\d+)$/);
    if (!m) throw new PhotoLoopError('invalid-expected-dims', `--expected-dims 格式非法：${expectedRaw}（应为 WxDxH，如 10x10x30）`, { status: 2 });
    expectedDims = { xStuds: Number(m[1]), zStuds: Number(m[2]), yPlates: Number(m[3]) };
    if (![expectedDims.xStuds, expectedDims.zStuds, expectedDims.yPlates].every((v) => v >= 2)) {
      throw new PhotoLoopError('invalid-expected-dims', `--expected-dims 每轴必须 ≥ 2：${expectedRaw}`, { status: 2 });
    }
  }
  const exportKindsRaw = flag('export-kinds', null);
  const exportKinds = typeof exportKindsRaw === 'string' ? exportKindsRaw.split(',').map((s) => s.trim()).filter(Boolean) : null;

  // —— 评测清单绑定（P3 holdout 框架）——
  // `--dataset` + `--object-id` 有两个用途，缺一不可：
  //   1) 输入侧硬拦截：holdout 对象**不许**进入 photo-loop 的优化/修订链路。这条链路会反复
  //      diff（可能几十轮），一旦吃进留出样本，盲测就永久失效；因此在这里直接抛错
  //      （status 2 = 用法错误），而不是等到 export 或 optimize 阶段再喊停。
  //   2) 尺度锚注入：`--expected-dims` 没显式给时，从清单对象的 `expectedDims` 取，
  //      让「标尺 → expectedDims → scale gate」这条链在 photo-loop 里也能闭环。
  const datasetPath = typeof flag('dataset', null) === 'string' ? flag('dataset', null) : null;
  const objectId = typeof flag('object-id', null) === 'string' ? flag('object-id', null) : null;
  if (datasetPath && !objectId) {
    throw new PhotoLoopError('dataset-object-id-missing', '--dataset 必须与 --object-id 一起用：只有指名对象才能判定它属于 dev 还是 holdout', { status: 2 });
  }
  if (objectId && !datasetPath) {
    throw new PhotoLoopError('object-id-dataset-missing', '--object-id 必须与 --dataset 一起用：没有清单就无法判定该对象属于 dev 还是 holdout', { status: 2 });
  }
  if (datasetPath && objectId) {
    let dataset = null;
    try {
      const raw = fs.readFileSync(path.resolve(datasetPath), 'utf8');
      dataset = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    } catch (err) {
      throw new PhotoLoopError('dataset-unreadable', `--dataset 读取或解析失败：${datasetPath}（${err.message}）`, { status: 2 });
    }
    const guard = assertOptimizerInputSplit(dataset, { objectIds: [objectId] });
    if (!guard.ok) {
      const detail = guard.violations.map((v) => `[${v.code}] ${v.target}`).join('；');
      throw new PhotoLoopError('holdout-exposed', `holdout 对象不得进入 photo-loop 优化/修订；请改用 node tools/eval-holdout.mjs（${detail}）`, { status: 2, details: { violations: guard.violations } });
    }
    const object = (Array.isArray(dataset?.objects) ? dataset.objects : []).find((o) => o && o.objectId === objectId);
    if (!object) {
      // 清单里没有这个对象：不猜，也不静默当 dev 放行。
      throw new PhotoLoopError('dataset-object-not-found', `--dataset 中找不到 objectId=${objectId}：无法确认它属于 dev`, { status: 2 });
    }
    if (!expectedDims && object.expectedDims) {
      const d = object.expectedDims;
      const dims = { xStuds: Number(d.xStuds), zStuds: Number(d.zStuds), yPlates: Number(d.yPlates) };
      // 清单里的锚点若不合法，宁可报错也不要用半截尺寸去量——那会得出假的「尺度通过」。
      if (![dims.xStuds, dims.zStuds, dims.yPlates].every((v) => Number.isFinite(v) && v > 0)) {
        throw new PhotoLoopError('dataset-expected-dims-invalid', `--dataset 对象 ${objectId} 的 expectedDims 非法：${JSON.stringify(d)}`, { status: 2 });
      }
      expectedDims = dims;
    }
  }

  // 逐规则预算（JSON，如 `{"R1":2,"R3":4}`）：不给就按活跃规则数均分。
  let reviseMaxActionsByRule = null;
  const byRuleRaw = flag('revise-max-actions-by-rule', null);
  if (typeof byRuleRaw === 'string') {
    try { reviseMaxActionsByRule = JSON.parse(byRuleRaw.startsWith('@') ? fs.readFileSync(byRuleRaw.slice(1), 'utf8') : byRuleRaw); } catch (err) {
      throw new PhotoLoopError('invalid-revise-budget', `--revise-max-actions-by-rule 不是合法 JSON：${err.message}`, { status: 2 });
    }
    if (!reviseMaxActionsByRule || typeof reviseMaxActionsByRule !== 'object' || Array.isArray(reviseMaxActionsByRule)) {
      throw new PhotoLoopError('invalid-revise-budget', '--revise-max-actions-by-rule 必须是对象 {"R1":2,"R3":4}', { status: 2 });
    }
  }
  return {
    help: false,
    sessionId,
    stages,
    workRoot: typeof flag('work-root', null) === 'string' ? flag('work-root', null) : null,
    repoRoot: typeof flag('repo-root', null) === 'string' ? flag('repo-root', null) : null,
    photos: typeof flag('photos', null) === 'string' ? flag('photos', null) : null,
    photoDir: typeof flag('photo-dir', null) === 'string' ? flag('photo-dir', null) : null,
    preset: typeof flag('preset', null) === 'string' ? flag('preset', null) : 'full-orbit',
    bom: typeof flag('bom', null) === 'string' ? flag('bom', null) : null,
    observations: typeof flag('observations', null) === 'string' ? flag('observations', null) : null,
    init: has('init'),
    // --init 默认拒绝覆盖带实测 roll 的清单（photo-init 不知道机位，覆盖即丢失）；
    // 这个旗标是唯一放行入口，显式确认"我知道会丢 roll/sha256/subject"。
    forceReinit: has('force-reinit'),
    calibrate: has('calibrate'),
    maxCalibrations: numeric('max-calibrations', 8),
    render: has('render'),
    withScaffold: has('with-scaffold'),
    adoptScaffold: has('adopt-scaffold'),
    // 构型识别 / 绝对尺度 / 掩膜口径：必须能从会话任务一路传到 CLI（C 阶段接线要求）
    archetype: typeof flag('archetype', null) === 'string' ? flag('archetype', null) : null,
    dimsBase: typeof flag('dims-base', null) === 'string' ? flag('dims-base', null) : null,
    dims: typeof flag('dims', null) === 'string' ? flag('dims', null) : null,
    expectedDims,
    // 清单绑定：`expectedDims` 可能就是从 dataset 取来的，回传来源便于状态与报告复述。
    dataset: datasetPath,
    objectId,
    aspectXY: numeric('aspect-xy', null),
    whiteRescue: has('white-rescue'),
    exportKinds,
    correctionKeys,
    spare,
    minValidPhotos: numeric('min-valid-photos', 1),
    maxDegraded: numeric('max-degraded', 0),
    // —— 逐规则开关（S05）：CLI / 任务 / 默认执行器共用同一份语义 ——
    allowCantileverAdjust: has('allow-cantilever'),
    allowColorCorrection: !has('no-color-correction'),
    isolateSafeModules: !has('no-isolate-modules'),
    reviseMaxActions: numeric('revise-max-actions', null),
    reviseMaxActionsByRule,
    cantileverMinDelta: numeric('cantilever-min-delta', null),
    allowBomStock: has('allow-bom-stock'),
    // —— optimize 模式（S09/S10）：参数解析在 photo-loop/optimize-cli.mjs ——
    ...parseOptimizeFlags({ flag, has, numeric }),
    force: has('force'),
    json: has('json'),
  };
}

