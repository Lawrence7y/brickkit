/**
 * @fileoverview BrickKit MCP 参数化工作流提示词（prompts/list 与 prompts/get）。
 * 把《VLM 重建编排指南》的核心工作流封装成开箱即用的标准化 Prompt，供支持 MCP Prompts 的客户端一键触发。
 */

import { parseDimsOverride } from '../core/convert/scale-gate.js';

export const MCP_PROMPTS = [
  {
    name: 'reconstruct-from-photos',
    description: '多角度乐高实拍照片从零端到端 3D 重建完整工作流（建档掩膜 → 模块与空腔拆分 → 视觉选件 → 物理拼装 → 机关扫掠 → 视觉对账与导出）。',
    arguments: [
      { name: 'photosDir', description: '实拍照片所在目录路径', required: true },
      { name: 'modelName', description: '目标模型名称（如 "police-car" 或 "cottage"）', required: true },
      { name: 'backgroundMode', description: '背景模式：auto / mat / chroma-baseplate / plain（默认 auto）', required: false },
      { name: 'colorAvailabilityPath', description: '可选：离线颜色可买性映射表（Rebrickable CSV / JSON）路径', required: false },
      { name: 'bomPath', description: '可选：已知 BOM / 零件袋清单路径', required: false },
      { name: 'observationsPath', description: '可选：observations v2 清单路径，会原样传给 scaffold_generate 作为软先验（需配 partAccurate: true）', required: false },
      { name: 'choiceDims', description: '已确认的宽格 x 深格 x 高片（如 8x8x29）。提供时启用 photo_choices 看图选形，已有 observationsPath 时优先用清单。', required: false },
    ],
  },
  {
    name: 'refine-model-regions',
    description: '针对已有草稿模型的视觉与面内砖缝精细对齐（diff_run 定位否决视角 → region_diagnose 面内偏移诊断 → photo_crop 数凸点 → model_edit 修正）。',
    arguments: [
      { name: 'modelPath', description: '待精修的 .brick.json 模型路径', required: true },
      { name: 'photosPath', description: '对应的 .photos.json 清单路径', required: true },
      { name: 'photosDir', description: '实拍照片目录路径', required: true },
      { name: 'focusArea', description: '可选：重点关注的局部区域、视角或模块描述', required: false },
    ],
  },
  {
    name: 'verify-and-rig-mechanisms',
    description: '对模型中的可开合门/盖/翼/可拆卸顶盖执行刚性锁死排查、自动铰接轴发现、扫掠净空验证与开关双格对比图确认。',
    arguments: [
      { name: 'modelPath', description: '目标 .brick.json 模型路径', required: true },
      { name: 'module', description: '可选：仅聚焦的模块 id（缺省则扫描全模型）', required: false },
      { name: 'outPath', description: '可选：验证并写入 mechanisms[] 后的输出模型路径', required: false },
    ],
  },
  {
    name: 'pick-part-visually',
    description: '看图精准选件与取色闭环（白平衡取色 → 离线特征匹配 + 3/4+TOP 双视角图版确认 → 可选颜色可买性过滤）。',
    arguments: [
      { name: 'photoPath', description: '局部裁切或特写零件照片路径', required: true },
      { name: 'query', description: '可选：尺寸或连接器检索关键词（如 "1x2 clip"、"snot"、"2x4"）', required: false },
      { name: 'colorAvailabilityPath', description: '可选：离线颜色可买性表路径', required: false },
      { name: 'colorFilter', description: '可选：期望检查的 LDraw 色号（整数字符串，如 "71"）', required: false },
    ],
  },
];

// 普通参数渲染保持不变；仅对会破坏 Markdown 代码段/行结构或加粗语法的字符做转义。
function safeCode(value) {
  return String(value).replace(/`/g, '\u0060').replace(/\r\n?|\n/g, '\\n');
}
function safeInline(value) {
  return String(value).replace(/`/g, '\u0060').replace(/\*/g, '\\*').replace(/\r\n?|\n/g, '\\n');
}

function createInvalidParamsError(msg) {
  const err = new Error(msg);
  err.code = -32602;
  return err;
}

export function listMcpPrompts() {
  return MCP_PROMPTS.map(({ name, description, arguments: args }) => ({
    name,
    description,
    arguments: args.map((a) => ({ ...a })),
  }));
}

function buildMaskInstruction(backgroundMode, photosDir) {
  const mode = (backgroundMode || 'auto').trim().toLowerCase();
  if (mode === 'mat') {
    return `- 检测到使用 **BrickKit A4 标定垫**：先挑选 1 张实拍图调用 \`calibration_mat_detect\` 校验四角标靶、\`px/stud\` 比例与 8 格参考色白平衡，随后对目录 \`${photosDir}\` 运行 \`mask_gen(strategy: "mat")\` 并用 \`mask_preflight\` 检查主连通块占比。`;
  }
  if (mode === 'chroma-baseplate') {
    return `- 检测到使用 **单色/双色乐高颗粒底板**：对目录 \`${photosDir}\` 调用 \`mask_gen(strategy: "chroma-baseplate", chromaColor: "auto")\` 剥离亮面颗粒底板与镜面反光（保留纯白砖），随后用 \`mask_preflight\` 检查掩膜是否碎片化。`;
  }
  if (mode === 'plain') {
    return `- 使用 **纯色哑光背景**：运行 \`mask_gen(strategy: "default")\` 与 \`mask_preflight\`；若照片含大量白色砖贴浅色背景，后续在 \`scaffold_generate\` / \`diff_run\` / \`region_diagnose\` 开启 \`whiteRescue: true\`。`;
  }
  return `- **背景策略自适应**：先挑 1 张照片尝试 \`calibration_mat_detect\`；命中标定垫走 \`mask_gen(strategy: "mat")\`，若实拍为绿/蓝亮面乐高底板走 \`mask_gen(strategy: "chroma-baseplate", chromaColor: "auto")\`，否则走 \`mask_gen(strategy: "default")\`，并用 \`mask_preflight\` 验收掩膜质量。`;
}

export function getMcpPrompt(name, rawArgs = {}) {
  const def = MCP_PROMPTS.find((p) => p.name === name);
  if (!def) {
    throw createInvalidParamsError(`未知 Prompt：${name}`);
  }
  if (rawArgs !== undefined && rawArgs !== null && (typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
    throw createInvalidParamsError('Prompt arguments 必须是 JSON 对象');
  }

  const args = {};
  for (const argDef of def.arguments) {
    const val = rawArgs?.[argDef.name];
    if (val !== undefined && val !== null && typeof val !== 'string') {
      throw createInvalidParamsError(`Prompt "${name}" 参数 ${argDef.name} 必须是字符串（MCP prompt arguments 值类型为 string）`);
    }
    if (typeof val === 'string' && val.includes('\u0000')) {
      throw createInvalidParamsError(`Prompt "${name}" 参数 ${argDef.name} 不得包含 NUL 控制字符`);
    }
    const s = val === undefined || val === null ? '' : val.trim();
    if (argDef.required && !s) {
      throw createInvalidParamsError(`Prompt "${name}" 缺少必填参数：${argDef.name}`);
    }
    args[argDef.name] = s;
  }

  let text = '';
  if (name === 'reconstruct-from-photos') {
    const availLine = args.colorAvailabilityPath
      ? `- 选件时务必携带 \`colorAvailabilityPath: "${safeCode(args.colorAvailabilityPath)}"\`，并可用 \`color_availability_check\` 提前确认冷门件与颜色是否在现实中可买。`
      : '- 选件后建议用 `colors_list` 核对 LDraw 色号，避免使用目录外色号。';
    const bomLine = args.bomPath
      ? `- 已知 BOM/零件袋位于 \`${safeCode(args.bomPath)}\`：请在 \`check_photos\` 传入 \`bomPath\` 限定候选范围，并用 \`bom_bag_check\` 随时防止超用或遗漏。`
      : '- 若关键结构件或隐藏内部构造存在歧义，先用 `grill_scan` 提取高增益问题向我确认，再用 `grill_apply` 锁死真值。';
    const useChoices = args.choiceDims && !args.observationsPath;
    if (useChoices && (typeof rawArgs.choiceDims !== 'string' || !parseDimsOverride(args.choiceDims))) {
      throw createInvalidParamsError('choiceDims 需要已确认的 WxDxH 字符串（宽格 x 深格 x 高片，如 8x8x29）');
    }
    const source = `photosPath: <本次 photos.json>, dir: ${JSON.stringify(args.photosDir)}, dims: ${JSON.stringify(args.choiceDims)}`;
    const planningLines = useChoices ? [
      `4. 先调 \`photo_choices(${source})\`。按 tasks 顺序看 PNG，只判断各角度照片中角标框内的可见表面。3–4 个候选代表件只示意形状，不能证明实物件号或内部空腔。不要按字母顺序猜答案。`,
      '- 不同角度的证据冲突或看不清时选 `?`。保留原参数，再调 `photo_choices`，加上本轮 `setId` 和 `answers: [{taskId, optionId, confidence}]`。`confidence` 默认 0.7，低于 0.5 跳过。不要填写三维坐标、件号或证据。',
      `- 成功且 \`observations\` 非空时，保留 v2 清单顶层的 \`scope: "local-surfaces"\`，原样传给 \`scaffold_generate(${source}, outPath: <脚手架 .mjs 输出路径>, partAccurate: true, observations: <返回的 observations>)\`。核对 \`partAccurate.observationPriors\`：\`enabled\` 只表示尝试，\`applied: true\` 才说明局部选件被采纳并引起选件变化，\`attemptedSurfaceHintHits\` 是尝试命中，\`surfaceHintHits\` 是最终采纳命中。\`applied: false\` 时整批保留基线、\`surfaceHintHits\` 为空，按 \`warnings\` 里的 \`obs-local-no-hit\` / \`obs-local-unchanged\` / \`obs-local-outside-region\` / \`obs-local-unsafe\` 说明原因，不要声称还原率提升。没有可采纳答案时保留无提示基线，省略 \`observations\`，不得传空值或编造证据。`,
      '- 运行脚手架后先调 `model_validate(seamAudit: true, motionAudit: true)`。仅当出现 `step-order` 且没有用户自定步骤时，才调 `auto_step(modelPath: <生成的模型>, force: true, outPath: <新文件>)`。核实只有 `parts[].step` 和 `steps[]` 改变，再对新文件重跑 `model_validate(seamAudit: true, motionAudit: true)`，确认步序警告消失且无新增问题。',
    ] : [
      '4. 在动手摆件前先规划模块拆分（底盘/核心骨架/外观壳/独立子组件/可开合部分）、内部必须预留的空腔位置，以及支撑大悬臂的错缝内部骨架（标 `status: "inferred"`）。',
    ];
    // 传了 observationsPath 才插入这一段：无参数时提示词逐字与旧版一致。
    const obsPath = safeCode(JSON.stringify(args.observationsPath));
    const obsLine = args.observationsPath
      ? `- 本次提供了 observations v2 清单 ${obsPath}：初稿脚手架带它生成 —— \`scaffold_generate(photosPath: <本任务的 photos.json>, dir: ${JSON.stringify(args.photosDir)}, outPath: <脚手架 .mjs 输出路径>, partAccurate: true, observationsPath: ${obsPath})\`。显式写 \`partAccurate: true\`，不要同时传 \`l4: true\` 或 \`noVisualHull: true\`，也不要改成内联 \`observations\`。清单只能来自这个文件：不要自编几何，也不要为了凑通过改写 \`region\` 数字。`
      : '';
    const obsVerifyLines = args.observationsPath
      ? [
        '- 回包先看 `partAccurate.observationPriors`，只核对清单里实际有的类型：有 `surfaces` 段看 `surfaceHintHits` 的命中格数；有 `cavities` 段看 `cavityVoxels` / `cavities` / `cavitiesRejected`；有 `assemblies` / `inventory` 段看 `snotHints` / `preferredFamilies` / `inventoryHints`。`enabled: true` 只表示通道打开，不等于命中；清单里没有的类型不必汇报为零。',
        '- `warnings` 非空表示有部分先验没生效（如 `obs-region-out-of-bounds`），要如实说明。若返回 `ok:false`（如 `obs-photo-mismatch` / `obs-priors-unusable` / `obs-not-applied`），不要改照片 id、改 `region` 数字或补造 `evidence` 去凑通过：证据不足时先 `grill_scan` 向我确认，或去掉 `observationsPath` 退回纯照片路径，把该结构标 `status: "inferred"` 并在交付里说明。',
      ]
      : [];

    text = [
      `请使用 BrickKit MCP 从实拍照片目录 \`${safeCode(args.photosDir)}\` 重建乐高模型 **${safeInline(args.modelName)}**。请严格按以下六阶段推进，每步依据工具返回的数值与图像决策：`,
      '',
      '### 阶段 0：建档、机位检查与背景掩膜',
      `1. 先读资源 \`brickkit://docs/vlm-playbook\`（如尚未阅读）掌握全部红线。`,
      `2. 调用 \`photo_init\` 扫描 \`${safeCode(args.photosDir)}\` 生成初始 \`photos.json\`，再调 \`check_photos\` 核对环绕/顶底/可开合机位完整性。`,
      buildMaskInstruction(args.backgroundMode, args.photosDir),
      '',
      useChoices ? '### 阶段 1：按已确认的尺寸看图选择局部表面形状' : '### 阶段 1：尺度反解、模块拆解与隐藏支撑推理',
      '3. 调用 `photo_slice(bands: 7)` 获取分层宽高轮廓与对称度；局部看不清时用 `photo_crop(showGrid: true)` 放大数凸点与片高。',
      ...planningLines,
      bomLine,
      ...(obsLine ? [obsLine] : []),
      ...obsVerifyLines,
      '',
      '### 阶段 2：看图选件与精准取色',
      '5. **禁止手猜件号与颜色**：特征零件用 `identify_part(includeImage: true)` 或 `catalog_search(includeImage: true)` 看 `3/4 + TOP` 双视角图版选型；用 `sample_color` 提取 CIELAB 主色。',
      availLine,
      '',
      '### 阶段 3：分模块零穿模装配',
      '6. 用 `module_manage` 定义模块（可先拼再挂的屋顶/机翼设 `subassembly: true` + `autoAttachStep: true`）。',
      '7. 用 `studs_inspect`、`snap_compute`、`candidates_enumerate` 与 `model_edit(op: "add", on: ..., rejectOnNewError: true)` 逐件扣合，严禁捏造悬空或错缝垂直通缝。',
      '8. 每完成一个模块调 `model_validate(seamAudit: true, motionAudit: true)` 与 `model_render(module: ...)` 复核。',
      '',
      '### 阶段 4：可开合机关发现与扫掠验证',
      '9. 对所有门、盖、翼或可拆卸模块先调 `mechanism_discover` 检查 `rigidLocks` 与净空，再调 `mechanism_manage(op: "upsert", autoAxis: true, includeImage: true)` 验证扫掠无碰并核对开关双格图。',
      '',
      '### 阶段 5：双门槛对账与交付导出',
      '10. 运行 `model_render(preset: "six-view")` 与 `diff_run(includeImages: true, maxImages: 4)`；若外轮廓合格但砖缝错位，对对应角度跑 `region_diagnose(includeImage: true)` 修正高度。',
      '11. 确保 `model_validate(seamAudit: true, motionAudit: true, assemblyAudit: true)` 零错误且 `diff_run` 满足 `overall.score >= 0.6` 与 `structuralGate.passed === true` 后，再用 `export_bundle` 导出 `.viewer.html`、`.booklet.pdf` 与 `.ldr`/`.mpd`。',
    ].join('\n');
  } else if (name === 'refine-model-regions') {
    const focus = args.focusArea ? `\n- **重点排查区域/问题描述**：${safeInline(args.focusArea)}` : '';
    text = [
      `请对现有模型 \`${safeCode(args.modelPath)}\` 对照照片清单 \`${args.photosPath}\`（目录 \`${safeCode(args.photosDir)}\`）执行精密视觉与物理精修。${focus}`,
      '',
      '按以下闭环逐轮推进：',
      '1. 先跑基线诊断（防锚定）：并发或依次调用 `model_validate(seamAudit: true, motionAudit: true)`、`convert_diagnose` 与 `diff_run(includeImages: true, maxImages: 4)`。若触发 `thicknessMismatch`、`hasHorizontalAsymmetry` 或 `seamDiagnosis.hasDetachedCantilevers`，优先修结构骨架而非仅换色。',
      '2. 对得分最低或触发 `structuralGate` 否决的视角，先用 `calibrate_pose` 排查是否为机位标注偏差（偏差 >15° 时优先校正 `photos.json`）。',
      '3. 对外轮廓已接近但正面砖缝/条纹/窗框错位的视角，调用 `region_diagnose(includeImage: true)` 查 `worstRegions` 与 `estimatedShiftY`，再用 `photo_crop(showGrid: true)` 数清实际片高与凸点数。',
      '4. 每次修改采用 `studs_inspect` / `snap_compute` / `model_edit(rejectOnNewError: true)`，确保不引入新穿模、悬空或垂直通缝。',
      '5. 修改后复跑 `diff_run(includeImages: true)`、`model_render(preset: "six-view")` 与 `model_validate(seamAudit: true, motionAudit: true)`，直到同时满足 `overall.score >= 0.6`、`structuralGate.passed === true` 与零校验错误。',
    ].join('\n');
  } else if (name === 'verify-and-rig-mechanisms') {
    const scopeLine = args.module
      ? `- 本次聚焦模块 \`${safeCode(args.module)}\`：先调用 \`mechanism_discover(modelPath: "${safeCode(args.modelPath)}", module: "${safeCode(args.module)}")\`。`
      : `- 全模型扫描：先调用 \`mechanism_discover(modelPath: "${safeCode(args.modelPath)}")\` 列出所有模块及铰接候选。`;
    const writeLine = args.outPath
      ? `写回路径 \`${safeCode(args.outPath)}\``
      : '测试确认无误后给出写回模型的可执行变更方案或原地更新';

    text = [
      `请对模型 \`${safeCode(args.modelPath)}\` 进行可开合/可拆卸机构发现、刚性锁死排查与运动扫掠验证：`,
      '',
      scopeLine,
      '1. 若结果中 `rigidLocks` 非空，必须先调 `studs_inspect` 查看被顶/侧凸点扣死的零件，并用 `model_edit` 把刚性锁死连接替换为光面件或留出活动间隙（不能硬写 `hinge` 掩盖锁死）。',
      '2. 检查候选轴线 `hingeAxes`：确保 `offAxisConnectors` 为空（防止 `hinge-overconstrained` 多轴打架），并参考 `maxPosDeg` / `maxNegDeg` 与 `blockers` 确定实际不碰静件的安全行程（可拆卸盖板核对 `removableClearance.liftUp.clear`）。',
      '3. 先运行 `mechanism_manage(op: "test", autoAxis: true, includeImage: true)` 做非破坏性扫掠试算，亲眼检查返回的 `[Closed | Open]` 双格对比图是否与真实打开方式一致。',
      `4. 验证无 \`mech-axis\` / \`mech-locked\` / \`hinge-overconstrained\` / \`mech-clearance\` / \`mech-collision\` 后，调用 \`mechanism_manage(op: "upsert", autoAxis: true, rejectOnNewError: true)\`（${writeLine}），再运行一次 \`model_validate(seamAudit: true, motionAudit: true)\` 最终确认。`,
    ].join('\n');
  } else if (name === 'pick-part-visually') {
    const colorFilterNum = args.colorFilter !== '' && Number.isInteger(Number(args.colorFilter))
      ? Number(args.colorFilter)
      : null;
    const queryLine = args.query
      ? `- 按描述 \`${safeCode(args.query)}\` 调 \`catalog_search(query: "${safeCode(args.query)}", includeImage: true, dualView: true${args.colorAvailabilityPath ? `, colorAvailabilityPath: "${safeCode(args.colorAvailabilityPath)}"` : ''}${colorFilterNum !== null ? `, colorFilter: ${colorFilterNum}` : ''})\` 生成另一组候选图版横向对比。`
      : '- 如几何初筛未直接命中，按目测尺寸/接口关键词（如 `1x2 clip`、`snot`、`bracket`、`slope`）补充调用 `catalog_search(includeImage: true, all: true)` 扩大图版选件。';
    const availLine = args.colorAvailabilityPath
      ? `- 最后调用 \`color_availability_check(availabilityPath: "${safeCode(args.colorAvailabilityPath)}", part: <候选件号>, color: <目标LDraw色号>)\` 验证该零件×颜色是否买得到；买不到时选用返回的 Top-3 Lab 近似可买色。`
      : '- 调用 `colors_list` 核对 `sample_color` 命中的 LDraw 色号与中文色名。';

    text = [
      `请针对局部特写照片 \`${safeCode(args.photoPath)}\` 执行看图选件与取色：`,
      '',
      '1. 如有需要看清凸点数、斜面弧度或把柄/夹口细节，先调 `photo_crop(showGrid: true)` 放大主体部位，并用 `sample_color` 取其 CIELAB 主色。',
      `2. 调用 \`identify_part(imagePath: "${safeCode(args.photoPath)}", topK: 8, includeImage: true, dualView: true${args.colorAvailabilityPath ? `, colorAvailabilityPath: "${safeCode(args.colorAvailabilityPath)}"` : ''})\` 获取离线几何+颜色候选清单及 \`3/4 + TOP\` 双视角对比图版。`,
      queryLine,
      availLine,
      '3. 最终汇报选定件号、LDraw 色号、关键判定依据（尺寸/接口/外观对比）以及是否存在现实缺色替代建议。',
    ].join('\n');
  }

  return {
    description: def.description,
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text,
        },
      },
    ],
  };
}
