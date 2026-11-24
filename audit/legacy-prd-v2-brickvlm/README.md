# 历史 PRD v2 BrickVLM 特训模型路线归档

**归档日期**：2026-11-04  
**归档状态**：已彻底废弃并封存（DEPRECATED & ARCHIVED）

---

## 归档背景与架构决策

在项目早期（PRD v2 探索期），曾尝试走过基于视觉语言模型（Qwen2-VL-2B / 3B QLoRA）的本地微调特训模型路线（BrickVLM），试图通过多模态大模型直接预测单步拼装动作及动作打分。

经过多轮审计与留出集真实评测：
1. **验收指标未能达标**：结构识别 F1 分数为 0.0，端到端完成率为 0/3，缺乏泛化性与物理可靠性。
2. **算力与部署冗余**：微调模型需要大显存（PyTorch / Transformers / CUDA）和数万张带标注渲染图，与轻量可交付的独立工程目标冲突。
3. **技术路线收敛**：项目全面收敛并确立了 **Harness 确定性工具链** 路线。

---

## 当前正式路线：Harness 确定性工具链

本项目（BrickKit）的所有核心能力严格运行在纯确定性数学、几何与图像算法之上，杜绝任何本地特训神经网络权重与黑盒推理：
- **程序化搭建与约束**：`src/core/builder.js`、`createBuilder`
- **精确扣合与空闲凸点计算**：`node cli/brickkit.mjs snap`、`node cli/brickkit.mjs studs`
- **物理与装配静态校验**：`node cli/brickkit.mjs validate`
- **数值与色块结构对账**：`node cli/brickkit.mjs diff`（正交投影、前景轮廓 IoU、长宽比、粗色类结构相似度）
- **观察清单守恒门禁**：`node cli/brickkit.mjs check-observations`
- **照片对账与尺寸反解**：`src/core/photo-convert.js`、`src/viewer/photo-workbench.js`
- **单文件导出**：`node cli/brickkit.mjs viewer`、`node cli/brickkit.mjs booklet`、`node cli/brickkit.mjs export-ldraw`

---

## 本归档目录所包含的废弃文件清单

- `brickvlm/`：旧版 Python 推理服务（`serve.py`）。
- `training/`：旧版 Qwen QLoRA 训练与评测脚本（`train_qwen_qlora.py`、`brickvlm_data.py` 等）。
- `tools/brickvlm/`：旧版多模态数据集生成与划分工具（`gen_trajectory_dataset.mjs` 等）。
- `tools/brickvlm-reward.mjs`：旧版早期强化学习/奖励函数脚本。
- `tools/gen-training-steps.mjs`：旧版 SFT 训练数据生成工具。
- `tools/lib/`：旧版训练数据辅助脚本（`open-studs.mjs`、`snap-gt.mjs`）。
- `tools/prd-v2/`：旧版 Colab 评测与四步闭环脚本。
- `test/brickvlm.test.mjs`、`test/brickvlm-contracts.test.mjs`、`test/real-assembly-curriculum.test.mjs`：针对上述训练数据集契约与模型测试套件。
- `docs/BrickVLM训练架构.md`：旧版训练架构设计草案。
