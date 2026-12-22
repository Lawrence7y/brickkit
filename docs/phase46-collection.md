# Phase 46D：独立实物采集校验到逐件评分的 dev 工作流

本工具把现有 Phase 45D 的诚实闸门串成一条可复跑路径：**公开 dev 元数据检查 → 空白人工采集模板 → 模型/显式 review 候选严格回放生成预测 → 委托既有评测器评分**。它是只读 CLI：不读用户照片，不读正式留出或账本，不写模型/清单，也不把模型当真值。

实现：[`tools/structure-collection.mjs`](../tools/structure-collection.mjs)；回归：[`test/phase46-collection.test.mjs`](../test/phase46-collection.test.mjs)。评分完全委托 [`tools/eval-structure-parts.mjs`](../tools/eval-structure-parts.mjs) 的 `evaluateStructureParts`，不复制任何 TP/FP/FN、precision/recall/F1 公式。

## 1. 实际用法

```bash
# 1) 空白人工采集模板（stdout，不写文件；字段沿用 brickkit-structure-parts-cases/1）
node tools/structure-collection.mjs template

# 2) 按对象检查公开 dev 元数据；不读照片、不读真值文件
node tools/structure-collection.mjs inspect --dataset bench/fixtures/dataset.dev.v1.json

# 3a) 把现有模型经严格物理回放转成预测 cases；truth 保持空白
node tools/structure-collection.mjs predict \
  --dataset bench/fixtures/dataset.dev.v1.json --object <dev objectId> \
  --model <model.json> --model-sha <sha256> > <user-temp>/predicted.json

# 3b) 或把一条明确指定的 review-structure 候选转成预测 cases（绝不自动选榜首）
node tools/structure-collection.mjs predict \
  --dataset bench/fixtures/dataset.dev.v1.json --object <dev objectId> \
  --model <model.json> --model-sha <sha256> \
  --review <review-structure-report.json> --candidate <candidateId> > <user-temp>/predicted.json

# 4) 人工填写 truth 后评分；合成协议回归必须显式 --fixture
node tools/structure-collection.mjs score --dataset <constructed-fixture dataset.json> \
  --cases <filled-cases.json> --fixture [--expected-model-sha <sha256>]

# 真实独立证据对象：不加 --fixture；未满足证据闸门时工具按原门槛拒绝
node tools/structure-collection.mjs score --dataset bench/fixtures/dataset.dev.v1.json \
  --cases <filled-cases.json> [--expected-model-sha <sha256>]
```

退出码：`0` 表示流程完成（协议 fixture 的空真值会带 warning，但只验协议）；`2` 表示用法错误、输入不可读、来源闸门、证据闸门或绑定校验失败。所有错误都是 `{code,msg}` 结构化 JSON，不回显本地路径。

`inspect` 只输出 dev 对象；holdout 只以 `holdoutObjectsExcluded` 计数出现。`predict`/`score` 遇到 holdout objectId 直接拒绝。`score --fixture` 只允许 `constructed-fixture` 对象；非 fixture 模式遇到 `constructed-fixture` 要求显式加旗标。`synthetic-render`/`real-appearance-only` 仍走原 `evaluateStructureParts` 证据闸门，不会被本工具升级。

## 2. 当前公开 dev 的实际状态（实测，2026-12-18）

命令：

```bash
node tools/eval-dataset.mjs bench/fixtures/dataset.dev.v1.json --evidence --json --strict
node tools/structure-collection.mjs inspect --dataset bench/fixtures/dataset.dev.v1.json
```

`--evidence` 与 `inspect` 的关键计数一致：

| 项 | 实测 |
|---|---|
| dev 对象 | 3 |
| `synthetic-reference` | 2 |
| `real-appearance-only` | 1（`lantern-real-gt4`） |
| `independent-evidence` | 0 |
| 逐件能力 `perPart` | 2，均只是合成几何回归 |
| 掩膜复核 | 14 张打分照片中 10 张已复核、4 张未复核；`lantern-real-gt4` 为 0/4 |
| 尺度锚 | 2 个合法且 documented，但来源均为合成推导；实物尺度来源 0 |
| `connection-graph` / `physical-build` | 0 / 0 |
| `realPhotoRestoration` | 0 |
| 汇总缺口 | `truth-bom-missing` 1、`mask-review-incomplete` 1、`scale-anchor-missing` 1、`connection-truth-missing` 2、`real-photo-evidence-missing` 2 |

`inspect` 另外把公开清单看不到的通道明确标为未声明：逐件颜色 0、位姿证据 0、独立实物 BOM 0。每个对象的 `metrics` 都是 `{partNo:null, partNoColor:null, pose:null}`，`denominators.truthInstances/predictionInstances` 都是 `null` 并附 precision/recall 分母说明。**缺数据不是 0 分**；当前公开 dev 不能报真实照片件级 F1。

## 3. 六类独立实物证据分开检查

`inspect` 每个对象输出 `channels`，不把「有照片」当成「有真值」：

1. **独立实物 BOM**：只有 `evidenceClass=independent-evidence` 且真值等级 ≥ `part-bom`、来源命中 `dataset-evidence.js` 的正向清点约定才算 `present`。`truth.modelPath` 只报布尔引用，不作为证据；`v10` 等重建参考不能升级真值。
2. **颜色**：公开 dev 清单只登记 `truth.level/source`，不登记逐件 `items[].color`；`inspect` 因此标 `not-declared-in-public-dev`，下一步指向 checklist §4.1 和 `cli/brickkit.mjs colors`。颜色只有在人工 sidecar 中逐件齐全才评分，BOM 等级本身不证明颜色齐备。
3. **掩膜复核**：直接复用 `buildEvidenceReport`，只统计参与打分的 `kind ∈ exterior/bottom/detail/manual` 且按照片级 split 归属 dev 的条目；未逐张确认保持 `maskReviewed:false`。
4. **尺度**：复用 `expectedDims/scaleReferenceNote` 判定；合成推导锚不能支撑真实对象尺度。需要同框 1×2 标尺照或人工实测三轴且注明已完成来源。
5. **连接**：公开 dev 当前 0 个；本离线件级工具不评连接，有真实 `connection-graph` 时转 `eval-gt`。
6. **位姿**：只有 `physical-build` + `poseVerified:true` + 独立 `poseEvidence` + 逐件 `pose` 才评分；`part-bom + poseVerified`、模型 replay 的 pose 或外观都拒绝升级。

## 4. 预测绑定与防错配

`predict` 的输入与规则：

- 读取显式 `--model` 的字节并计算 SHA-256；声明的 `--model-sha` 必须与字节一致。模型文件只被读取，不写回。
- 严格回放复用生产 `structure-search.js#replayStructureHypothesis`（克隆基线 → 删除 `removeIds` → 追加 `addParts` → `recompute`），再用 `core.validate(..., STRICT_OPTS)` 校验；异常、错误、增删 id 集合不符都拒绝生成预测。
- 基线模式只生成 `{partNo,color,count}` 预测清单；重复件按 `count` 合并，不手写重复 `instanceId`。**不生成 pose、连接或 truth**。
- 候选模式要求同时给 `--review` 和显式 `--candidate`：报告必须是 `brickkit-review-structure/1`、`ok:true`、`applied:0`、`identityAccepted:false`，其 `modelSha256` 必须与模型字节一致，候选 id 必须在 `hypotheses` 中恰好出现一次。即使 `ranking.bestId` 存在也不读取；`bestId`/`decision` 只作为 provenance 披露，`autoTopNotUsed:true`。
- 输出 cases 的 `prediction.provenance` 绑定 `objectId / datasetId / modelSha256 / candidateId / reviewSha256 / replay`；`score --expected-model-sha <sha>` 会核对内部绑定，错配 object、错 SHA、候选绑定缺失均退出 `2`。
- `truth` 原样使用 `template` 的空白模板；模型只生成预测。任何 sidecar 的 `prediction.derivedFromTruth` 只能是 `false`。

本命令不写任何文件；shell 重定向只写到用户自己指定的临时路径。公开 dev 清单不登记模型 SHA，因此绑定是「本次输入字节 SHA + cases provenance 内部一致性」，不是从清单反推模型身份。

## 5. 一次实物拆件清点的最小操作与数据模板

按 [`docs/eval-dataset-collection-checklist.md`](eval-dataset-collection-checklist.md) 现有字段执行，不另造清单字段：

1. **分组登记**：给实物编 `familyId`（同一实物所有重拍共用），给本次采集编唯一 `objectId`，只在公开 dev 登记 `split:"dev"`；留出必须整族封存，本工具不打开。
2. **拍摄**：至少 5 张外观（0/90/180/270 平视 + 顶视，能翻就补底视）；做逐件真值时按外到内、上到下逐层拍 `explode_01.png`…，同件号同颜色成组平铺再拍一张；记录 `id/file/kind/azimuth/elevation/roll/poseSource/role/sha256`。
3. **尺度**：每组第一张同框放 1×2 砖，或与实物同平面放标尺；补 `expectedDims` 和写明来源的 `scaleReferenceNote`。未补前不要凭印象填尺寸。
4. **掩膜复核**：逐张查主体框、背景、细件、标尺四项，四项都过才写 `maskReviewed:true` 并留审核日志；`lantern-real-gt4` 当前 4 张全是 `false`，不能为了清单好看改写。
5. **逐件 BOM**：查 `catalog/parts.json` 确认件号、查 `cli/brickkit.mjs colors` 确认色号，写 `partNo/color/count`（数不清写区间下限并标 `countUncertain:true`），把 `truth.level` 升到 `part-bom`，`truth.source` 写成 `manual-count-from-physical-object` / `实物清点` 这类显式正向约定。
6. **连接 / 拼搭 / 位姿（可选升级）**：从拆解照补 `edges/subAssembly/movable` 才升 `connection-graph`；真的按步骤拼过才升 `physical-build`；位姿还需 `poseEvidence` 与逐件位姿，模型坐标不算实测。
7. **人工sidecar**：用 `node tools/structure-collection.mjs template` 打印空白 cases，填 `truth.items[]`（重复件用 `count`）、`annotator/annotatedAt`，把 `predict` 输出的 `prediction.items` 粘到同一 case；若清单也声明标注人/日期，两边必须逐字一致。填写完再用 `score` 委托评测；本工具不替你写清单或 sidecar。

来源为合成/重建/模型推导、`unverified`、`未经实物清点`、`manual-photo-set-without-part-bom` 等不会升级成独立实物证据；`score` 保持 `evaluateStructureParts` 的原闸门。真实证据缺失时报告 `null` 指标、分母说明和缺项，不会给 0 分。

## 6. 复现与验证

```bash
node --check tools/structure-collection.mjs
node --check test/phase46-collection.test.mjs

node --test test/phase46-collection.test.mjs
node --test test/phase45-eval.test.mjs

node tools/structure-collection.mjs template
node tools/structure-collection.mjs inspect --dataset bench/fixtures/dataset.dev.v1.json
```

新增测试 11/11 通过，Phase 45 件级评测回归 14/14 通过。测试只在 `os.tmpdir()` 构造 dataset/model/review/cases；对公开 dev 清单只跑 `inspect`，不读照片、不消费留出。协议正例的件号 TP/FP/FN 与颜色 TP/FP/FN 和直接调用 `evaluateStructureParts` 的结果逐字段一致；重复件 `3004` 的 `truthCount/predCount/paired` 与错色诊断由既有评测器给出。

## 7. 边界与剩余缺口

- 没有真实独立实物逐件真值：`lantern-real-gt4` 仍只有外观，0/4 掩膜复核、无 BOM/颜色/数量/尺度锚、无连接图/拼搭记录。当前不能报真实照片件级 F1。
- 没有真实 holdout 对象；`inspect` 只输出排除计数，`predict/score` 遇到 holdout 直接拒绝。
- 当前 dev 的合成 `part-bom` 只能做几何回归；`--fixture` 分数带 `realEvidence:false` 和 `fixtureMode:true`，不能进入真实能力分母。
- `predict` 只验证本地严格物理回放，不等于实物拼搭或身份确认；`applied:0`、`identityAccepted:false` 固定不变。
- 连接图评分仍属 `eval-gt`；位姿评分只在 `physical-build` 与独立人工位姿证据成立时开放。

## 8. 来源绑定校验修正（46D 后续）

针对「删掉绑定就能绕过 SHA / 篡改 provenance / 单独改预测项」的漏检，`score` 现在按来源分两种模式：

- **generated-binding**：输入出现 `_binding`、任一 `prediction.provenance`，或显式传 `--expected-model-sha` 时启用。此时必须只有一个 case、顶层 `_binding` 与逐 case provenance 同时存在且逐字段一致；严格校验 `manifest.id`、`objectId`、`modelSha256`、kind/source 对应、`applied=0`、`identityAccepted=false`、`derivedFromTruth:false`、`replay.ok/strictErrors/replayedParts`、候选非空 id 与合法 `reviewSha256`，baseline 不允许伪候选。任何缺失、畸形、不匹配或顶层/条目冲突都在委托评分前失败关闭，退出码 `2`，不输出任何 scoredCases。
- **external-unbound**：没有 `_binding`/`provenance` 且没有 `--expected-model-sha` 的手填 external case 保持原流程；`--fixture` 来源隔离、holdout 拒绝和 `evaluateStructureParts` 的证据门槛不变。

生成与评分都计算同一个确定性 `predictionDigest`：覆盖 `kind/objectId/datasetId/modelSha256/candidateId/reviewSha256/replay/predictionSource/prediction.items`，**不覆盖人工填写的 truth**。单独改件号、颜色、count 或候选 id/reviewSha256 都会摘要失配。该摘要只是内部一致性校验：没有外部信任锚时**不证明真实性，也不冒充防伪**；模型 SHA 仍只是本次输入字节与调用方声明的绑定。

CLI 参数边界同步收紧：`score` 只接受 `--dataset --cases --fixture --expected-model-sha`，不再静默吞掉 `--model-sha/--candidate/--review/--object/--model`；`predict` 只接受 `--dataset --object --model --model-sha --review --candidate`；`inspect` 只接受 `--dataset`；`template` 不接受参数。`predict` 对 `--review` 先读取一次字节，再以同一份字节解析 JSON 并计算 SHA-256。

修正前的失败证据保存在 `.tmp/orca46/D/freeze-before-fix.json` / `.out` 与 `freeze-cli-before-fix.out`：删 provenance 仍 `ok:true/f1=1`；改顶层 objectId、provenance datasetId、baseline 伪候选、count=23 均放行；`score` 额外传 `--model-sha/--candidate/--review` 也放行。修正后同类输入全部失败关闭，证据在 `.tmp/orca46/D/freeze-after-fix.json` / `.out`，新增回归 5 项在 `test/phase46-collection.test.mjs`（总计 16/16）。

```bash
node --check tools/structure-collection.mjs
node --check test/phase46-collection.test.mjs
node --test test/phase46-collection.test.mjs    # 16/16 pass
node --test test/phase45-eval.test.mjs          # 14/14 pass
```

## 9. 生成来源祖先补漏（最小修复）

`bindingRequired` 现在除了 `_binding`、`prediction.provenance` 与显式 `--expected-model-sha`，还检查任一 case 的 `prediction.source`：只要去首尾空白后命中 `PREDICTION_SOURCE` 的两个生成来源之一（`structure-collection-model-replay` / `structure-collection-review-candidate`），就按 generated-binding 处理，必须保留并匹配双绑定。这样即使删掉顶层 `_binding` 和逐 case provenance、也不传 `--expected-model-sha`，由本工具生成的 baseline/review 预测仍不能降级成无约束评分；带首尾空白的生成来源也会被识别，随后因 source 与 kind 的严格一致性校验而拒绝。真正手填的外部来源（如 `candidate-fixture` / `manual-external-candidate`）在既无绑定又无显式 SHA 时仍走 external-unbound 流程。

修正前证据：`.tmp/orca46/D/freeze-generated-source-before.json` / `.out` 显示 baseline 与 review 两类删除双绑定后仍 `ok:true/scoredCases:1`（`partNo.f1` 分别为 1 与 1）。修正后：`.tmp/orca46/D/freeze-generated-source-after.json` / `.out` 显示同输入 `ok:false/scoredCases:null`，错误为 `binding-top-level-missing`，完整生成的输入仍成功。CLI `--help` 与 §1 来源说明同步此边界。

```bash
node --check tools/structure-collection.mjs
node --check test/phase46-collection.test.mjs
node --test test/phase46-collection.test.mjs   # 18/18 pass（追加 2 项，旧断言未改）
node --test test/phase45-eval.test.mjs         # 14/14 pass
```

## 10. 外部 review 的生产锁与候选卫生（G-4 补正）

`predict --review` 不再只靠 `replayStructureHypothesis + validate(STRICT_OPTS)`：在生成预测前会调用生产 `validateFreshReview` → `collectHypothesisLocks`、`analyzeBaselineStructure`、`collectBaselineContext`、`createFieldGuard` 与 `evaluateStructureCandidate`。锁只从**模型可重建字段**导出（显式 `protectedPartIds`/`locked` 等、模块/机构/支撑声明等），外部 review 手写的锁定/确认字段一概不采信；构造的中性 review 所有锁布尔都是 `false`，不冒充新鲜照片复核。生产评估器继续区分严格锁和纯 snap-parent 自动保护；没有照片复核时不会凭空构造 snap-parent 自动锁。

生产守卫会拒绝：超出 `maxRemoved/maxAdded` 的增删数、复用被删实例 id、`locked/confirmed/identityAccepted` 等禁止字段、`snap.on` 悬空、`snap` 与 `at` 不一致导致的索引/位姿漂移、模块/机构字段对被删实例的悬空引用、非法坐标/色号/step、碰撞、孤立件、非目标几何漂移与基线严格校验失败。传给评估器的 `candidate.evidence` 只是满足生产 dispatcher 的非空 token（来源标为 `external-review-hypothesis`），**不是照片证据、不是实物确认**。生成的 `_binding.productionGuard` 只披露这一步已执行；无照片基线 predict 没有候选，故该字段为 `null`。`evaluateStructureParts` 的真值/来源门槛不变。

验证证据：`.tmp/orca46/G/t1b-lock.out` / `t2-cand-hygiene.out` 是修正前放行证据；修正后逐例输出在 `.tmp/orca46/D/g4-t1b-lock-after.out` 与 `g4-t2-cand-hygiene-after.out`，全部 `ok:false` 并给出 `production-locked-target` / `production-invalid-add-id` / `production-forbidden-add-field` / `production-dangling-reference` / `production-snap-index-broken` / `production-invalid-add-step`。新增回归还包括一条由真实 `solveStructure` 生成的 add 候选，经纯函数与 CLI 都能转换，并保持显式指定非榜首的场景。

```bash
node --check tools/structure-collection.mjs
node --check test/phase46-collection.test.mjs
node --test test/phase46-collection.test.mjs   # 20/20 pass（追加 2 项，旧断言未改）
node --test test/phase45-eval.test.mjs         # 14/14 pass
```
