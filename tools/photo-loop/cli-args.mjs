// photo-loop 的 CLI 参数解析与用法文本（从 tools/photo-loop.mjs 抽出，F22 行数预算）。
//
// 只做「argv → 选项对象」的纯映射，不碰运行期状态、不发命令、不读会话目录
//（除了 --spare / --revise-max-actions-by-rule 的 `@file` 内联文件）。
// 抽出的目的单纯是让入口文件回到预算内：本模块被 tools/photo-loop.mjs
// **原样重导出**，公共 API 与 CLI 行为完全不变。

import fs from 'node:fs';
import { STAGE_ORDER, PhotoLoopError } from './protocol.mjs';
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
  --init                 没有清单时用 photo-init 生成
  --calibrate            对缺 roll 的照片跑真实 calibratePhoto 并写回清单
  --max-calibrations <n> 标定上限（默认 8）
  --render               diagnose 走渲染口径（revise 的前提）
  --with-scaffold        all 时插入 scaffold 阶段
  --adopt-scaffold       把脚手架产物写入会话模型（仍是占位骨架，导出会拒绝）
  --archetype <name>     scaffold 构型：auto / tower / fuselage-wing（默认 auto）
  --dims-base <mode>     scaffold 绝对尺度来源：yPlates / xStuds / xz / bottom_xz
  --dims WxDxH           scaffold 显式尺寸（覆盖反解）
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
  const exportKindsRaw = flag('export-kinds', null);
  const exportKinds = typeof exportKindsRaw === 'string' ? exportKindsRaw.split(',').map((s) => s.trim()).filter(Boolean) : null;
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
    calibrate: has('calibrate'),
    maxCalibrations: numeric('max-calibrations', 8),
    render: has('render'),
    withScaffold: has('with-scaffold'),
    adoptScaffold: has('adopt-scaffold'),
    // 构型识别 / 绝对尺度 / 掩膜口径：必须能从会话任务一路传到 CLI（C 阶段接线要求）
    archetype: typeof flag('archetype', null) === 'string' ? flag('archetype', null) : null,
    dimsBase: typeof flag('dims-base', null) === 'string' ? flag('dims-base', null) : null,
    dims: typeof flag('dims', null) === 'string' ? flag('dims', null) : null,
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

