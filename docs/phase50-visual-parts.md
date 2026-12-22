# Phase 50：可视化零件对照清单（review-visual-parts）

Phase 50 在既有照片复核链路上增加一条**只读**的离线对照通道：
把 A（件号外形识别）、B（色号追踪）两个并行组件与既有结构复核（review-structure）接通，
对同一份新鲜现场各自给出可复核的草稿结论，只有**唯一可靠建议**才形成
`baseline` / `proposed` 对照清单（多重集、一件一行），供 `tools/score-visual-parts.mjs`
做离线比较。全程不写回模型、不确认零件身份、没有 `--apply`。

```text
新鲜现场（loadFreshCorrectionContext，与 review-structure 同一入口、同一校验链）
    ├─ A  recognizePartShapes(model, catalog, contexts, { maxTrials, review }) → 件号候选
    ├─ B  trackPartColors(model, catalog, contexts, { maxTrials, review })    → 色号候选
    └─ 结构复核 reviewStructure(model, photos, catalog, { dir, modelSha256, maxTrials })
                         ↓
        合并规则（buildProposed） → baseline / proposed 对照清单 + undecided 弃权披露
```

## CLI 用法

```bash
node tools/review-visual-parts.mjs --model M.brick.json --photos P.photos.json --dir <照片根目录> \
  [--mask-dir <掩膜根目录>] [--max-trials 24] [--pretty]
node tools/review-visual-parts.mjs --help
```

| 参数 | 说明 |
|---|---|
| `--model` | 必需：待复核的 `.brick.json` 模型文件 |
| `--photos` | 必需：照片清单 JSON；整机 exterior/top/bottom 条目用于新鲜现场登记 |
| `--dir` | 必需：本地原图根目录；相对路径只在此根内解析，并做防逃逸与 SHA-256 字节校验 |
| `--mask-dir` | 可选：外部掩膜根目录；仅用于 A/B 新鲜证据加载（结构复核按其自身语义不加掩膜） |
| `--max-trials` | 可选：A/B 与结构复核共用的**正整数**全局预算，1..100，默认 24 |
| `--pretty` / `--help` | 可选：美化输出 / 帮助 |

### 退出码

| 码 | 含义 |
|---|---|
| `0` | 流程完成且 `ok:true`：全部弃权、无任何建议（proposed 与 baseline 相同）也如实成功 |
| `1` | 阶段/组件/协议失败（`ok:false`）：A/B 组件缺失待联调、新鲜现场失败、A/B 封套违规、合并协议错误 |
| `2` | 用法或输入无效：未知/重复/缺值参数、路径不存在、JSON 不可读、模型或照片清单形状非法 |

### 示例

```bash
# 常规复核（预算默认 24）：
node tools/review-visual-parts.mjs --model examples/cottage.brick.json \
  --photos examples/cottage.photos.json --dir assets/photos --pretty > out/review.json

# 带外部掩膜根目录、预算 7：
node tools/review-visual-parts.mjs --model m.brick.json --photos p.json \
  --dir photos --mask-dir photos --max-trials 7 > out/review.json
echo $?
```

## 输出字段（单份 JSON）

```jsonc
{
  "format": "brickkit-review-visual-parts/1",
  "ok": true,                  // false = 阶段/协议失败（退出 1）
  "modelSha256": "…",          // 模型文件字节的 SHA-256
  "errors": [], "warnings": [],
  "identityAccepted": false,   // 恒为 false：本流程无权确认零件身份
  "applied": 0,                // 恒为 0：本流程不写回模型
  "shapes":   { … },           // A 结果（严格封套校验+脱敏后的副本）
  "colors":   { … },           // B 结果（同上）
  "structure": { "ran": true, "ok": true, "decision": "…", "bestId": null,
                 "kind": null, "removeIds": [], "addCount": 0, … },  // 结构复核紧凑摘要
  "baseline": [{ "partNo": "3035", "color": 1 }, …],  // 模型自身零件，一件一行，可重复
  "proposed": [{ "partNo": "3003", "color": 2 }, …],  // 可靠建议应用后的对照清单（多重集）
  "undecided": [{ "partId": "bar", "dimension": "shapes",
                  "code": "locked", "reason": "…" }], // 每一条未决/弃权的原因
  "stats": { "contexts": 4, "budget": { "maxTrials": 24 }, "conflicts": 0, … },
  "limitations": [ … ]
}
```

`baseline` / `proposed` 是**多重集**（同规格零件出现几行就有几行），一件一行、仅含
`{partNo:string, color:integer}`，专供离线比较（配合 `tools/score-visual-parts.mjs` 的
`scoreVisualParts({truth, baseline, proposed})`）。它们**不是**模型修改建议，也不代表候选
能物理通过安装或校验。

## 合并规则（唯一可靠建议才改写 proposed）

1. `proposed` 初始等于 `baseline`；只有 A/B 中 `decision === 'review-candidate'` 的行才改写
   对应实例的件号/色号（A 改 `partNo`、B 改 `color`，两个维度独立、各计一次）。
2. **保护锁**：实例被锁定（新鲜复核行 `effectiveLocked`，或模型显式 `locked`/`lockedIds` 等
   标记的防御性并集）时，替换建议一律弃权（`undecided.code = 'locked'`），保留基线。
3. **冲突不双算**：结构唯一可靠候选（`ranking.decision === 'review-candidate'` 且 `bestId`
   能在 `hypotheses` 中找到）要移除的实例若同时有 A/B 替换建议，则**双方都不应用**——该实例
   保留基线，冲突在 `undecided` 中以 `structure-conflict` 披露；结构候选涉及锁定实例时同样
   整条弃权。
4. **结构应用**：结构唯一候选在无冲突、无锁时才整体应用到对照清单——`removeIds` 删行、
   `addParts` 追加行（`{partNo, color}`，件号必须在目录中、色号必须可归一为整数）。
5. **截断弃权**：A/B 任一结果 `truncated: true` 时该维度整体弃权（即使含 review-candidate 行
   也不应用），`undecided.code = 'truncated-evidence'`。
6. **失败关闭**：A/B 封套畸形（缺布尔字段、`identityAccepted !== false`、`applied !== 0`、
   行重复、引用未知实例、候选件号不在目录、候选色号越界、行内顶层禁用键、thenable 返回等）
   或 A/B 自报 `ok:false` 时整体失败（退出 1），绝不静默降级、绝不让错误看似成功。
7. **结构维度**：结构复核失败/歧义/无证据时弃权并保留全部基线（警告 + `undecided` 披露），
   不影响 A/B 对照清单的有效性；`bestId` 与 `hypotheses` 矛盾属协议错误，整体失败。

## A/B 接口约定（contract.md 摘录）

- A：`src/core/photos/recognize-part-shapes.js` 导出同步 `recognizePartShapes(model, catalog, contexts, options)`；
  B：`src/core/photos/track-part-colors.js` 导出同步 `trackPartColors(model, catalog, contexts, options)`。
- 第 3 参数是 `loadFreshCorrectionContext` 的原始 `contexts`（`{frame, registration}[]`）；
  options 至少含正整数 `maxTrials`（全局预算，默认 24）；A 另要求 `options.review` 携带新鲜
  复核结果以独立核验新鲜复核锁（fail closed），本命令从同一份新鲜现场透传。
- 返回 `{ok, errors:[{code,msg}], truncated, rows, identityAccepted:false, applied:0}`；
  每个草稿实例一行 `{partId, decision, candidate, supportGroups, reasons, …紧凑诊断}`；
  仅 `review-candidate` 有非 null 候选（A 为件号字符串、B 为整数 LDraw 色号，含 0）。
- 输入合法无证据应 `ok:true` 并弃权；单视角/冲突/歧义/遮挡不足不猜。

## 测试

`test/phase50-review.test.mjs`（node:test，全部离线、确定性、有限预算）：

- **纯函数**：参数校验、A/B 封套协议（色号 0、重复行、禁用键、越权字段、thenable）、
  基线构建（字符串色号归一、锁标记并集）、合并规则（无建议不变、锁、冲突不双算、
  结构删行/追加行、截断弃权、协议矛盾失败关闭）、结构摘要与锁集合。
- **编排**（deps 注入确定替身）：成功路径、预算透传、锁、冲突、结构弃权、A/B 失败传播、
  脱敏扫描（禁用键 + 绝对路径正则）。
- **真实 CLI**（spawnSync）：`--help`、用法/输入错误（退出 2）、空照片清单如实失败（退出 1）、
  真实投影合成夹具全链路（A/B 在位时）：退出码与 `ok` 一致、baseline 与模型多重集一致、
  夹具目录指纹前后不变（只读）。
- 若 A/B 并行组件缺失，CLI 必须显式报 `module-unavailable`（待联调），测试按在位与否自动分支，
  不伪造生产接线。

## 限制

- 只读：不修改模型、照片、锁或任何文件；候选与对照清单不确认零件身份，不代表模型验收。
- 结构复核按其自身语义独立重载一次新鲜现场（本命令自己的新鲜现场加载仅服务 A/B），
  两次加载均为只读且确定性。
- A/B 未覆盖的类别（内构/隐藏件、同形异件、连接钉差异、极点遮挡等）见各自组件的
  LIMITATIONS；本命令如实转述其弃权，不补猜。
- `--mask-dir` 只影响 A/B 的新鲜证据加载；结构复核不接受掩膜参数（与 review-structure 一致）。
