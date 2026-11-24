# 独立评测数据字段规范（brickkit-eval-dataset/1）

本文件定义 PRD S03 的评测数据协议：一条清单描述「一组用于评测的实物/合成样本」，明确样本来源、
所属集合（开发 dev / 留出 holdout）、照片机位、掩膜审查状态与真值等级。

- 代码实现：[`src/core/optimize/dataset.js`](../src/core/optimize/dataset.js)
- 校验工具：[`tools/eval-dataset.mjs`](../tools/eval-dataset.mjs)
- 默认开发夹具：[`bench/fixtures/dataset.dev.v1.json`](../bench/fixtures/dataset.dev.v1.json)
- 人工采集流程：[`eval-dataset-collection-checklist.md`](eval-dataset-collection-checklist.md)

清单是**纯数据判定**的唯一输入：本模块不读图片文件、不联网、不抛异常，全部返回结构化结果。
因此「有没有真值」「能不能进优化器」这类问题可以直接进测试与 CI 闸门。

```bash
node tools/eval-dataset.mjs bench/fixtures/dataset.dev.v1.json --strict      # 有 error 或泄漏即退出码 1
node tools/eval-dataset.mjs bench/fixtures/dataset.dev.v1.json --json        # 只出 JSON
node tools/eval-dataset.mjs bench/fixtures/dataset.dev.v1.json \
  --optimizer-view lantern-real-gt4 --split dev                              # 优化器实际能看到什么
node tools/eval-dataset.mjs                                                  # 打印用法，退出码 2
```

## 1. 顶层字段

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `schema` | string | 是 | 固定 `brickkit-eval-dataset/1`。版本不匹配直接拒绝（`schema-unsupported`），避免新旧字段语义混用。 |
| `id` | string | 建议 | 清单标识，如 `dataset.dev.v1`。变更分组或增删样本时应换 id 或另存新版本，不要原地改写历史分母。 |
| `note` | string | 否 | 自由说明。**不要**在这里写留出样本的真值细节，它可能被人工整份转发。 |
| `createdAt` | string | 建议 | 登记日期 `YYYY-MM-DD`。 |
| `objects` | array | 是 | 对象数组，见下。 |

## 2. 对象字段（`objects[]`）

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `objectId` | string | 是 | 对象唯一标识，**全清单唯一**（`object-id-duplicate`）。评测分母锚点：同一 objectId 的样本集合不得被悄悄替换。 |
| `familyId` | string | 是 | 实物家族标识。**同一实物的外观、拆解、说明书、换颜色重拍、换机位补拍必须共用 familyId**，否则泄漏检查无法识别「同一实物跨集合」。 |
| `sourceType` | enum | 是 | `real-photo` / `real-manual` / `synthetic-render` / `constructed-fixture`，见 §4。 |
| `capturedAt` | string | 建议 | 采集日期 `YYYY-MM-DD`。合成渲染填渲染日期。 |
| `split` | enum | 是 | `dev` / `holdout`，对象级默认分组（`split-invalid`）。 |
| `note` | string | 否 | 该对象的自由说明。**合成渲染对象的 note 里不能出现 `real-photo` / `real photo` / `实拍` 字样**（会被判冒充，见 §5）。 |
| `photos` | array | 是 | 非空照片数组（`photos-empty`）。 |
| `truth` | object | 是 | 真值登记，见 §3。**即使没有真值也必须显式写出** `{ "level": "none", "source": "无逐件真值（待采集）" }`。 |

## 3. 照片字段（`photos[]`）与真值（`truth`）

### 3.1 照片

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `id` | string | 建议 | 照片标识，**同一对象内唯一**（`photo-id-duplicate`）。不同对象可复用同名 id（各自命名空间）。缺失 id 目前不报错，但会让留出兜底（`assertNoHoldoutLeak`）失去依据，采集时必须填。 |
| `file` | string | 是 | 照片路径（相对仓库根）。为空报 `photo-file-missing`。 |
| `kind` | enum | 建议 | `exterior` / `top` / `bottom` / `detail` / `manual` 等拍摄视角。决定是否参与打分：`exterior` / `bottom` / `detail` / `manual` 参与，未审掩膜会报 `mask-not-reviewed`。 |
| `azimuth` | number | 是 | 方位角（度）。必须是有限数（`photo-pose-missing`）；`0` 正、`90` 右、`180` 背、`270` 左。 |
| `elevation` | number | 是 | 俯仰角（度）。必须是有限数。`88` / `-90` 这类正交端面视角也要如实记录。 |
| `roll` | number | 否 | 相机滚转（度）。竖构图拍摄时用来对齐，不影响泄漏判定。 |
| `poseSource` | string | 建议 | 机位来源：`measured`（实测/标定）、`exif`、`manual-label`、`inferred`。**不要把推断值写成 measured**——机位误差会直接伪装成几何误差。 |
| `split` | enum | 否 | 照片级分组覆盖，缺省继承对象级 `split`。只有确实需要时（例如同一次采集里的补拍被单独划出）才写，且**必须与对象级一致**，否则是 `object-split-conflict`。 |
| `sha256` | string | 建议 | 64 位十六进制照片内容 hash（`photo-sha256-invalid`）。用于「同一张图跨集合」检测；缺失不报错，但会弱化泄漏检查。 |
| `maskReviewed` | boolean | 建议 | 掩膜是否经人工确认。不为 `true` 且 `kind` 参与打分时报 `mask-not-reviewed` 警告。 |
| `role` | enum | 建议 | `appearance` / `exploded` / `manual` / `detail`（外观 / 拆解 / 说明书 / 细节）。**只有 `appearance` 对优化器可见**，见 §6。 |

`role` 与 `kind` 的区别：`kind` 是拍摄视角（怎么拍的），`role` 是这张图在评测里承担什么证据（拿来干什么）。
同一张 `kind: exterior` 的照片，`role` 可以是 `appearance`（评外观）或 `detail`（评局部）。

### 3.2 真值

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `level` | enum | 是 | `none` / `appearance-only` / `part-bom` / `connection-graph` / `physical-build`，见 §3.3。 |
| `source` | string | 是 | 真值来源说明字符串。没有真值也要写清「无」的理由（`truth-source-missing`）。 |
| `modelPath` | string | 否 | 真值模型文件路径。留出对象填了它、而 dev 对象也引用同一路径时报 `truth-in-holdout-exposed`。 |
| `note` | string | 否 | 补充说明。 |

### 3.3 真值等级（`TRUTH_LEVELS`）

| level | 含义 | 能报什么指标 |
|---|---|---|
| `none` | 完全没有真值。 | 只能报过程指标（是否跑完、耗时、是否触发门禁）。**不能**报任何正确率。 |
| `appearance-only` | 只有照片，没有件号/数量/连接记录。 | 外观指标（IoU、轮廓、颜色分布）、过程指标。**不能**报逐件正确率。 |
| `part-bom` | 有件号+颜色+数量的 BOM。 | 外观 + 逐件数量/颜色正确率。仍不能判连接关系是否合乎实物。 |
| `connection-graph` | 在 BOM 之上有零件间连接关系。 | 外观 + 逐件 + 连接正确率（能否扣上、是否漏连/假连）。 |
| `physical-build` | 人工实际按图纸拼搭验证过。 | 外观 + 逐件 + 连接 + 实物可拼性（步骤、机关行程、稳定性）。 |

等级是**单调增强**的：高等级包含低等级能力。`none` 的样本只能报过程指标，不许拿外观分数冒充质量结论。

## 4. 四类来源（`sourceType`）与「不能互相冒充」

| sourceType | 含义 | 典型真值等级 | 能证明什么 |
|---|---|---|---|
| `real-photo` | 真实乐高实物，用相机拍的。 | `appearance-only` → `physical-build` | 真实照片 → 模型的还原能力。**唯一**能支撑「照片还原」结论的来源。 |
| `real-manual` | 以真实说明书页为输入（照片/扫描/PDF 页）。 | `physical-build` / `connection-graph` | 说明书理解与步骤复现能力。 |
| `synthetic-render` | 已知模型离线渲染出来的图。 | `part-bom` / `connection-graph` | 几何回归（渲染→重建是否自洽）。**不代表**真实拍摄能力。 |
| `constructed-fixture` | 人工构造的最小夹具（合成场景、拼接 JSON 等）。 | `none` / 外观 | 逻辑/协议回归，例如「校验器能拦住某类错」。 |

硬规则：

1. **合成基准不能标成 `real-photo`**。`sourceType: 'synthetic-render'` 的对象，只要 `truth.source`、`note`、`familyId`
   任一字段出现 `real-photo` / `real photo` / `real_photo` / `实拍` 字样（大小写不敏感），即报错
   `synthetic-labeled-real-photo`：合成基准必须标 synthetic-render，不能冒充真实照片。
   这条守的是最容易被无意违反的一处——把渲染图的 familyId 写成 `lantern-real-photo` 就足以误导所有下游统计。
2. **没有真值的样本只能报外观与过程指标**（`truth.level === 'none'` 或 `appearance-only` 时，
   报告里不许出现逐件/连接正确率）。
3. **`constructed-fixture` 不得进入「能力矩阵」的分母**：它证明的是代码路径，不是还原能力。

## 5. 校验规则与错误码

`validateDataset(manifest) → { ok, errors, warnings, stats }`，`ok === (errors.length === 0)`。
每条 error `{ code, msg, path }`，`path` 指向字段位置（如 `objects[2].photos[0].sha256`），可直接定位。

### 5.1 阻断性 error

| code | 判定条件 |
|---|---|
| `schema-missing` | 清单不是对象，或缺 `schema`。 |
| `schema-unsupported` | `schema` 不是 `brickkit-eval-dataset/1`。 |
| `objects-missing` | 缺 `objects`。 |
| `object-not-array` | `objects` 不是数组，或数组元素不是对象。 |
| `object-id-missing` | 对象缺 `objectId`。 |
| `object-id-duplicate` | `objectId` 全局重复。 |
| `family-id-missing` | 缺 `familyId`（缺它就判不出同一实物跨集合）。 |
| `source-type-invalid` | `sourceType` 不在四类之内。 |
| `split-invalid` | 对象级 `split` 缺失/非法，或照片级 `split` 覆盖值非法。 |
| `photos-empty` | `photos` 缺失或空数组。 |
| `photo-id-duplicate` | 同一对象内 `id` 重复。 |
| `photo-file-missing` | `file` 为空，或照片项不是对象。 |
| `photo-pose-missing` | `azimuth` / `elevation` 不是有限数。 |
| `photo-sha256-invalid` | 给了 `sha256` 但不是 64 位十六进制。 |
| `truth-level-invalid` | 缺 `truth`，或 `truth.level` 不在 `TRUTH_LEVELS` 内。 |
| `truth-source-missing` | 缺 `truth.source`（含「无真值」时也必须写）。 |
| `synthetic-labeled-real-photo` | 合成对象出现「实拍」字样（见 §4）。 |

### 5.2 不阻断但必须报的 warning

| code | 判定条件 | 为什么必须报 |
|---|---|---|
| `mask-not-reviewed` | `maskReviewed !== true` 且 `kind ∈ {exterior, bottom, detail, manual}`。 | 掩膜脏（背景杂物、主体框贴边）会让 IoU 静静崩掉，把「掩膜没审」变成「模型不行」。 |
| `holdout-without-truth` | 留出对象 `truth.level === 'none'`。 | 留出集至少要有外观指标，否则无法判断是否过拟合。 |
| `dev-holdout-same-family` | 同一 `familyId` 同时出现在 dev 与 holdout。 | 这就是泄漏（同 `family-split-leak`，但泄漏检查在 CLI 里单独计数）。 |

`stats = { objects, photos, bySplit, bySourceType }`，其中 `bySplit` / `bySourceType` 形如
`{ dev: { objects, photos }, ... }`：对象按对象级分组计，照片按**有效**分组计（照片级覆盖优先）。
非法值归入 `unknown` 桶而不会消失。

## 6. 泄漏判定（`detectGroupLeakage`）

```js
detectGroupLeakage(manifest) → { leaks: [{ code, objectId, groups, detail }], ok }
```

| code | 判定 | 为什么算泄漏 |
|---|---|---|
| `family-split-leak` | 同一 `familyId` 的对象同时出现在 dev 与 holdout。 | 同一实物的外观/拆解/说明书/换色重拍是同一条信息的不同视角。把它拆到两个集合，等于用答案的一半去调参再考另一半。 |
| `duplicate-photo-hash-across-splits` | 同一 `sha256` 出现在不同分组的照片里。 | 同一张图既当开发素材又当留出题。改个文件名/换个目录都拦不住，只有内容 hash 能拦。 |
| `object-split-conflict` | 同一 `objectId` 被登记到两个集合；或对象级 `split` 与照片级 `split` 不一致。 | 对象级与照片级分组自相矛盾，下游取哪一层都可能出错。 |
| `truth-in-holdout-exposed` | 留出对象的 `truth.modelPath` 与 dev 对象引用的 `modelPath` / 照片 `file` 字符串相同。 | 若 dev 侧就是同一份模型，留出真值已经泄漏。**此项按字符串相等判定，msg 明确要求人工确认**——不同实物复用同一路径模板也会命中。 |

`ok === (leaks.length === 0)`。CLI 的 `--strict` 把 `error` 与 `leak` 都算阻断。

## 7. 优化器可见范围（`optimizerView`）

```js
optimizerView(manifest, { objectId, split = 'dev' })
// → { ok, photos, withheld: { count, ids }, truth, reasons }
```

规则（每一条都有测试）：

1. `objectId` 找不到 → `{ ok: false, reasons: ['object-not-found'], photos: [], truth: null }`。
2. 对象的 `split` 与请求 `split` 不一致 → `reasons: ['split-mismatch']`。**留出对象不能被以 dev 身份拿到**。
3. 对象本身就是留出且请求 holdout → `reasons: ['holdout-not-exposed']`，`photos: []`。
   留出样本永远不出图，这是刻意的：评测侧拿渲染图对账就够了，优化器不需要。
4. `photos` 只含 `role === 'appearance'` **且**有效分组为 `dev` 的照片。
   `manual` / `exploded` / 留出照片一律进 `withheld`（只给 id 计数，不给内容）。
5. `truth` 仅在「对象在 dev 且 `truth.level !== 'none'`」时透出 `{ level, source }`。
   `modelPath` 等细节不透出；留出或 `none` 时为 `null`。
6. 可见照片走字段白名单：`id / file / kind / azimuth / elevation / roll / poseSource / sha256 / split / role`。
   **不透出 `note`**——自由文本里常年夹着「这块其实是 2×4 顶替」「左臂少一格」这类真值线索。
7. `photos` 为空时追加 `reasons: ['no-appearance-photos']` 但 `ok` 仍为 `true`：这是数据缺项提示，不是拒绝。

配套兜底 `assertNoHoldoutLeak(manifest, exposedPhotoIds) → { ok, violations: [{ code: 'holdout-photo-exposed', photoId }] }`：
不管调用方怎么拿到 id 列表，只要里面出现留出照片（含照片级 `split` 覆盖、对象级继承两种情况）就报违规。
建议在「送进优化器/调参脚本之前」对实际输入 id 列表跑一次，比口头约定可靠。

## 8. 覆盖率与 real-data-pending

```js
summarizeCoverage(manifest) → { bySourceType, bySplit, byTruthLevel, objects, photos,
                               holdoutObjects, realDataPending, realDataPendingReasons }
```

`bySourceType` / `bySplit` / `byTruthLevel` 都是 `{ key: { objects, photos } }`，四个来源、两个分组、
五个真值等级**固定出现**（值为 0 也列出），便于把两次统计直接对齐比较。

`realDataPending` 只有一条含义：**清单里没有任何 `sourceType === 'real-photo'` 的对象**。
只要有一个真实实拍对象，它即为 `false`。

`realDataPendingReasons` 是中文的**具体缺项清单**，与 `realDataPending` 相互独立（可能一个都不缺，
也可能 `realDataPending === false` 但仍缺留出集）。当前至少覆盖：

- 缺少真实实拍对象（`real-photo`）→ 只有合成渲染/构造夹具，不能证明真实照片还原能力；
- 缺少真实说明书对象（`real-manual`）；
- 缺少留出（holdout）对象 → 全在 dev，无法判断是否对开发集过拟合；
- 缺少 `physical-build` 级真值 → 无法验证结构、机关在实物上可复现；
- 缺少逐件真值（`part-bom` 及以上）→ 只能报外观与过程指标。

「真实数据不足」时的正确姿势：

1. 合成基准照常登记（`sourceType: synthetic-render`），**但报告里必须标明它不代表真实拍摄能力**；
2. 真实实拍不足时如实给出 `realDataPending: true` 与缺项理由，**不要**用合成样本凑数把结论说圆；
3. 留出集没采集就写「留出集待采集」，不要在 dev 里挑几个样本临时改标 holdout——那会同时踩
   `family-split-leak` 与 `dev-holdout-same-family`。

## 9. 当前状态（2026-11-17）

`bench/fixtures/dataset.dev.v1.json` 登记 3 个对象 / 14 张照片，全部 dev：

| objectId | sourceType | 照片 | truth.level | 备注 |
|---|---|---|---|---|
| `cottage-synthetic-01` | synthetic-render | 5 | part-bom | 渲染自分辨率已知模型 `examples/cottage.brick.json` |
| `mecha-synthetic-01` | synthetic-render | 5 | part-bom | 同上，`examples/mecha.brick.json` |
| `lantern-real-gt4` | real-photo | 4 | appearance-only | 真实照片，**无逐件真值**，掩膜未逐张人工确认（故报 `mask-not-reviewed`） |

已知缺项（`summarizeCoverage` 实测输出）：无 holdout 对象、无 `real-manual` 对象、无 `physical-build` 真值、
真实实拍无逐件真值。这些是待采集项，见 [采集清单](eval-dataset-collection-checklist.md)。
