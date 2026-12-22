# Phase 45D：独立实物件级评测与采集记录

本工具只回答一件事：**给定一份人工逐件真值和一份候选预测，离线算出件号/颜色多重集指标与缺件、多件、错色、替换诊断，并明确哪些通道没有真值、不可评分。**

- 实现：[`tools/eval-structure-parts.mjs`](../tools/eval-structure-parts.mjs)
- 回归：[`test/phase45-eval.test.mjs`](../test/phase45-eval.test.mjs)
- 真值采集规范：[`docs/eval-dataset-collection-checklist.md`](eval-dataset-collection-checklist.md) §1.3 / §4
- 证据分级：[`docs/eval-dataset-collection-checklist.md`](eval-dataset-collection-checklist.md) §9
- 留出协议：[`docs/holdout-run-protocol.md`](holdout-run-protocol.md)

边界：

- **只读**：不写清单、不写真值、不读照片、不访问正式留出账本、不联网、不上传、不写回模型。
- **不碰 A/B/C 接口**：不导入 Phase 45 A/B/C 新增模块，也不改旧评测器。
- **不评身份**：诊断中的替换件只是 `diagnosticOnly` 候选，不构成身份确认或自动写回建议。
- **复用旧指标**：件号/颜色 TP/FP/FN、precision/recall/F1 直接调用 `tools/eval-gt.mjs` 的 `evaluateAgainstGroundTruth`；本工具只补结构诊断、证据闸门和重复件配对完整性校验。若两者计数不一致，整个 case 以 `metric-diagnostic-mismatch` 失败关闭。

---

## 1. 当前真实数据状态（实测，2026-12-18）

对当前公开开发清单执行：

```bash
node tools/eval-dataset.mjs bench/fixtures/dataset.dev.v1.json --evidence --json --strict
```

实测摘要：

| 项 | 实测 |
|---|---|
| dev 对象 | 3 |
| `synthetic-reference` | 2 |
| `real-appearance-only` | 1（`lantern-real-gt4`） |
| `independent-evidence` | 0 |
| `part-bom` 对象 | 2，均为合成参考 |
| `connection-graph` / `physical-build` | 0 / 0 |
| `realPhotoRestoration` | 0 |
| `lantern-real-gt4` 逐件能力 | `perPart:false`；掩膜复核 `0/4`；无尺度锚 |
| 汇总缺口 | `truth-bom-missing` 1、`mask-review-incomplete` 1、`scale-anchor-missing` 1、`connection-truth-missing` 2、`real-photo-evidence-missing` 2 |

对当前默认清单提交 `lantern-real-gt4` 的 appearance-only sidecar：

```text
status=2, ok=false, scoredCases=0, rejectedCases=1
error codes: independent-evidence-missing, truth-per-part-missing, truth-items-empty
```

结论：**当前仓库没有独立实物逐件真值，不能报真实照片的件级 F1。** 合成参考的 `part-bom` 只能做几何回归，不能冒充实物评测；`lantern` 的四张照片只有外观，没有 BOM、颜色、数量、连接或拼搭记录。留出集未采集、未打开、未消费；本工具只以 `holdoutObjectsExcluded` 计数出现，不输出留出内容。

---

## 2. 人工标注能力分层

| 层级 | sidecar / 清单要求 | 可评分通道 | 不可评分通道 |
|---|---|---|---|
| L0 `none` | 无真值 | 无；整 case 拒绝 | 全部 |
| L1 `appearance-only` | 只有照片/外观 | 无；整 case 拒绝 | 件号、颜色、位姿、连接 |
| L2 `part-bom`（仅件号） | `truth.items[].partNo` 齐全 | 件号多重集 | 颜色、位姿 |
| L3 `part-bom`（完整 BOM） | `partNo + color + count` 齐全 | 件号 + 件号/颜色多重集 | 位姿、连接 |
| L4 `connection-graph` | 在 L3 之上另有人工连接记录 | 同 L3 | 本工具不评连接，转 `eval-gt` |
| L5 `physical-build` + 独立位姿证据 | 实际拼搭验证；另需 `poseVerified:true`、`poseEvidence:{verified:true,source,annotator,annotatedAt}` 且逐件给 `pose` | 同 L3 + 位姿 | 连接仍转 `eval-gt` |

**位姿不是 BOM 清点附赠品。** `part-bom`（即使附了一堆 `pose` 字段和 `poseVerified:true`）不能升级位姿通道；`poseEvidence.source` 必须命中以下显式人工实物来源之一：`manual-pose-from-physical-object`、`physical-pose-measurement`、`manual-build-verified-pose`、`disassembly-pose-check`、`实物逐件位姿实测`、`拆解逐件位姿核对`、`人工拼搭位姿验证`。含模型推导/重建/渲染/反推语义的来源一律拒绝。`--fixture` 协议回归固定用 `protocol-fixture-manual-labels`，且输出不算真实证据。

真实证据闸门：`sourceType` 必须为 `real-photo` 或 `real-manual`，清单内 `truth.level >= part-bom`，`truth.source` 命中 `dataset-evidence.js` 的独立实物来源正向约定，并且 `buildEvidenceReport` 判为 `independent-evidence`。sidecar 的 `level/source` 必须与清单登记一致；`annotator/annotatedAt` 是 sidecar 人工标注记录，若清单也显式声明，则必须逐字一致且两边都通过非占位标注人/真实日期格式校验（同为占位或 `2026-13-99` 也拒绝），冲突或格式无效时拒绝，不能靠 sidecar 偷偷替换。

协议回归闸门：只有清单 `sourceType: constructed-fixture` 且显式加 `--fixture` 才允许评分；报告标 `fixtureMode:true`、`realEvidence:false`，分数只能验协议，不能进入真实能力分母。

---

## 3. sidecar 输入格式

运行：

```bash
node tools/eval-structure-parts.mjs --dataset <dataset.json> --cases <cases.json> [--fixture]
node tools/eval-structure-parts.mjs --template
```

`--template` 在 stdout 打印空模板，不写文件。最小结构：

```json
{
  "schema": "brickkit-structure-parts-cases/1",
  "cases": [{
    "objectId": "<清单中的 dev objectId>",
    "scope": "whole",
    "truth": {
      "level": "part-bom",
      "source": "manual-count-from-physical-object",
      "annotator": "<人工标注人>",
      "annotatedAt": "YYYY-MM-DD",
      "poseVerified": false,
      "poseEvidence": null,
      "items": [
        { "partNo": "3001", "color": 4, "count": 2 },
        { "partNo": "3004", "color": 14, "count": 1 }
      ]
    },
    "prediction": {
      "source": "<候选来源，不得等于 truth.source>",
      "derivedFromTruth": false,
      "items": [
        { "partNo": "3001", "color": 4, "count": 1 }
      ]
    }
  }]
}
```

字段约束：

- `objectId` 必须在同一份 `brickkit-eval-dataset/1` 清单中存在；`holdout` 直接拒绝。同一 sidecar 内 `objectId` 不得重复。
- `scope` 缺省 `whole`。局部重建写清区域名；真值和预测都只列该区域的物理件，分母就是 `truthInstances`。
- `partNo` 必须存在于当前合并目录；`color` 必须是色表中的整数色号。`count` 是 1..1000 的整数，缺省 1。单个 case 的 `truth + prediction` 展开实例总数上限 1000；超限在展开前拒绝，避免构造巨大对象。
- 重复件用 `count` 展开；`instanceId` 只允许 `count=1`。逐件位姿必须逐条列出，禁止 `pose + count>1`。
- `pose` 必须是 `{at:[x,层,z],rot,up,snot?}`，`up` 为六向之一。位姿评分要求 `truth.level === 'physical-build'`、独立 `poseEvidence` 和逐件位姿全部成立；仅有 `poseVerified:true` 或 `part-bom` 清点会被拒绝。
- `prediction.source` 必填、不能是占位符或空白；与 `truth.source` 仅差首尾空白也算同源并拒绝。`prediction.derivedFromTruth` 只能省略或严格为 `false`，其他值一律拒绝。清单自身有 `error` 或分组泄漏时整批拒绝。
- 重复 `objectId` 只保留第一条进入分母；重复 case 被拒且不计入 `scoredCases` / `realEvidenceCases` / `fixtureCases` / `totalTP`。
- CLI 退出码：`0` 输入合法并产出报告；`2` 无效输入或被诚实规则拒绝。没有"部分通过"的中间档。

---

## 4. 输出与指标语义

每个 case 输出：

- `evidence`：`evidenceClass` / `sourceType` / `realEvidence` / `fixtureMode` / `truthLevel` / `declaredSource` / 标注人和日期 / `poseEvidence`（未评位姿时为 `null`）。
- `scoreable`：`partNo` / `color` / `pose` 三个通道是否评分。
- `unscoreable`：每个不可评分通道的 `code + reason`。
- `denominators`：`truthInstances` / `predictionInstances`，以及各通道的 prediction/truth 分母。
- `metrics.partNo` / `metrics.partNoColor` / `metrics.pose`：`tp/fp/fn/precision/recall/f1` 或 `null`。位姿通道复用 eval-gt 的统一全局对齐结果（禁止逐件独立对齐）。
- `diagnostics`：缺件/多件逐键计数、同件号错色候选、跨件号替换候选、重复键的 `truthCount/predCount/paired` 与 `noDuplicatePairing` 完整性断言。诊断按实例数守恒：同件号错色先按 `count` 消费，剩余实例才进入替换候选；`diagnosticPairing.conservation` 不守恒则整 case 拒绝。候选均标 `diagnosticOnly`，不确认身份。
- `warnings` / `errors`：分层缺口与失败原因；被拒 case 没有 `metrics`。

空集口径（报告顶层 `emptySetPolicy` 明确写出）：

| 情形 | 结果 |
|---|---|
| truth=0 且 prediction=0 | TP=FP=FN=0，precision=recall=F1=1（沿用 `eval-gt`） |
| truth=0 且 prediction>0 | TP=0，FP=prediction，FN=0，precision=recall=F1=0 |
| prediction=0 且 truth>0 | TP=0，FP=0，FN=truth，precision=recall=F1=0 |

precision 分母是预测实例数，recall 分母是真值实例数。真实评测中空 truth 被拒绝；只有 `--fixture` 协议回归允许空集并带 warning。重复件配对始终按键计数 `min(truthCount,predCount)`，每个实例只进入一对，未配对实例进入 `missing`/`extra`；诊断与 eval-gt 的 TP/FP/FN 不一致时整个 case 拒绝输出。

---

## 5. 复现命令

语法与回归：

```bash
node --check tools/eval-structure-parts.mjs
node --check test/phase45-eval.test.mjs
node --test test/phase45-eval.test.mjs
node tools/eval-structure-parts.mjs --template
node tools/eval-dataset.mjs bench/fixtures/dataset.dev.v1.json --evidence --json --strict
```

合成正反例（全在临时目录，不写仓库；正例缺/多/重复，反例 appearance-only）：

```bash
node --input-type=module - <<'EOF'
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase45d-demo-'));
const dataset = {
  schema: 'brickkit-eval-dataset/1', id: 'dataset.p45d.demo',
  objects: [{
    objectId: 'obj-1', familyId: 'fam-1', sourceType: 'constructed-fixture', split: 'dev',
    photos: [{ id: 'p0', file: 'p0.png', kind: 'top', azimuth: 0, elevation: 88, role: 'appearance' }],
    truth: { level: 'part-bom', source: 'protocol-fixture-manual-labels' },
  }],
};
const cases = {
  schema: 'brickkit-structure-parts-cases/1',
  cases: [{
    objectId: 'obj-1',
    truth: { level: 'part-bom', source: 'protocol-fixture-manual-labels', items: [
      { partNo: '3001', color: 4, count: 2 }, { partNo: '3004', color: 14, count: 1 },
    ] },
    prediction: { source: 'candidate-fixture', items: [
      { partNo: '3001', color: 4, count: 1 },
      { partNo: '3004', color: 5, count: 1 },
      { partNo: '3622', color: 5, count: 1 },
    ] },
  }],
};
const dp = path.join(dir, 'dataset.json');
const cp = path.join(dir, 'cases.json');
fs.writeFileSync(dp, JSON.stringify(dataset));
fs.writeFileSync(cp, JSON.stringify(cases));
const p = spawnSync(process.execPath, [
  'tools/eval-structure-parts.mjs', '--dataset', dp, '--cases', cp, '--fixture',
], { encoding: 'utf8' });
console.log('status', p.status);
console.log(p.stdout);
fs.rmSync(dir, { recursive: true, force: true });
EOF
```

预期：正例 `status=0`，`partNo` 为 `tp=2/fp=1/fn=1`，`partNoColor` 为 `tp=1/fp=2/fn=2`，`duplicatePairing.strict.duplicateKeys` 记录 `3001` 的 `truthCount=2/predCount=1/paired=1`，`realEvidence=false`。把 `--fixture` 去掉则 `status=2`、`independent-evidence-missing`。把 `truth.level` 改为 `appearance-only`，在默认开发清单上用 `lantern-real-gt4` 跑则 `status=2`、`truth-per-part-missing`，`scoredCases=0`。

---

## 6. 明确缺口

- 当前没有真实实物的逐件 BOM 真值：`lantern-real-gt4` 是 `appearance-only`，掩膜复核 `0/4`，无尺度锚；不能由 `v10` 重建模型或照片外观升级为真值。
- 当前没有 `connection-graph` / `physical-build` 真值，也没有真实 holdout 对象；本工具不打开、不消费留出集和账本。
- 位姿通道只在 `physical-build` 真值、独立人工 `poseEvidence` 和逐件位姿同时成立时评分；`part-bom + poseVerified` 被拒绝。没有位姿证据时输出 `null` 并给 `pose-truth-not-declared` / `pose-evidence-insufficient`，不拿外观、BOM 清点或模型坐标冒充实测。
- 连接图不在本离线件级工具范围内；有真实连接真值时应使用 `tools/eval-gt.mjs`，并遵守其 catalog/物理校验口径。
- 协议夹具输出只证明管线可跑通，不构成任何真实实物能力证据。
