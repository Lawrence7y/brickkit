# Phase 43D — 网页会话补拍登记与消歧摘要

## 1. 职责与边界

本阶段只增加**本地会话后端的两个真实能力**，不碰共享引擎、旧测试、用户已有会话、模型、实物锁、真值、正式数据与账本：

1. `photo-register-retake`：把用户已经通过原 `POST /api/photos` 上传、但尚未进入受控照片清单的一张整机补拍图，按**人工实测角度**原子追加到当前会话清单。
2. `photo-part-review` 的网页摘要：在原排名之外兼容 43A 的 `disambiguate:true` 消歧报告，按新排序给网页展示，同时保留旧字段与旧报告兼容性。

两个任务刻意不同：登记任务只写清单一行；复核任务只读、不写回、不确认身份。前端在登记成功后必须**另行**入队并执行新的 `photo-part-review` 任务，不能把登记结果冒充复核结论或交付结论。

涉及文件仅限：`tools/session-retake.mjs`、`tools/session-serve.mjs`、`tools/session-part-review.mjs`、本测试与本文档。`--no-executors` 仍不注册任何执行器；photo-loop 原有八阶段协议与任务参数白名单不变。

## 2. 补拍登记的真实 HTTP 合同

### 2.1 上传

沿用原接口，不改服务端上传逻辑：

```http
POST /api/photos?name=retake.png
Content-Type: image/png

<原始图片字节>
```

返回体里前端**只需**保存 `sha256`（以及展示用的 `file` / `bytes`）。登记请求绝不能传文件名、路径、模型或清单。

### 2.2 入队并执行登记

```http
POST /api/tasks
{
  "kind": "photo-register-retake",
  "params": {
    "photoSha256": "<64 位小写十六进制 sha256>",
    "azimuth": 35,
    "elevation": 75,
    "roll": -12
  }
}
POST /api/tasks/<taskId>/run
```

`params` 必须**恰好**包含这四个键；多一个键（如 `file`、`model`、`kind`、`source`）即 `invalid-register-params`。角度必须是有限数字，范围如下（单位：度）：

| 字段 | 合法范围 | 说明 |
|---|---:|---|
| `azimuth` | `0..360` | 水平方位角，闭区间；`360` 与 `0` 同向但按用户填写值保存 |
| `elevation` | `-90..90` | 俯仰角；同时决定新行 `kind` |
| `roll` | `-180..180` | 相机滚转，必须由人工实测，不接受缺失或假定值 |

`photoSha256` 必须是**小写** `[0-9a-f]{64}`，不接受大写、短摘要或文件名代替。

`kind` 由 `elevation` 确定性派生，不允许客户端指定：

- `elevation >= 60` → `top`
- `elevation <= -60` → `bottom`
- 其余 → `exterior`

分类只用于清单结构，不替代后续视觉/几何证据校验。

### 2.3 成功结果字段

任务成功后 `task.result` 至少包含：

```json
{
  "ok": true,
  "stage": "photo-register-retake",
  "format": "brickkit-session-retake/1",
  "photoId": "retake_<sha前16位>",
  "photoSha256": "...",
  "azimuth": 35,
  "elevation": 75,
  "roll": -12,
  "kind": "top",
  "width": 64,
  "height": 32,
  "binding": { "modelSha": "...", "modelN": 1, "photoHash": "...", "photoVersion": 2, "photoCount": 6, "manifest": "session-controlled" },
  "registeredAt": "2026-..."
}
```

结果里没有会话绝对路径、原图文件名、原图字节或旧照片内容。`photoId` 稳定地来自摘要；若清单已有同前缀 id，会追加 `_2`、`_3` 保证唯一。

### 2.4 `/api/info` 回传

登记写入 `loop/photos.json`（不存在时用 `photos.json`）后，`GET /api/info` 的 `photos[]` 会按现有合并逻辑回传新行，前端可立即读到：

```json
{
  "file": "<服务端文件名>",
  "sha256": "...",
  "id": "retake_...",
  "kind": "top",
  "azimuth": 35,
  "elevation": 75,
  "roll": -12
}
```

前端不应再信任上传响应的本地文件名来判定机位，应以 `/api/info` 为准。

## 3. 服务端安全检查（全部失败关闭）

执行器按以下顺序检查；任一失败都返回 `failed`，**不写清单、不改模型/锁/其他文件**：

1. 参数严格白名单、角度范围与摘要格式。
2. 任务输入版本与当前会话模型/照片版本一致（`assertInputVersion`，与 photo-loop 协议同口径）。
3. 会话已有模型；清单可读、`photos` 为非空数组。
4. 旧清单逐行校验：
   - 文件名是 `photos/` 内的相对路径，符号链接也不能逃逸；
   - 原图存在，声明的 `sha256` 与实际字节一致；
   - 所有整机图（`exterior`/`top`/`bottom`，非 `open`/`half`）的 `azimuth/elevation/roll` 齐全且非 `assumed`，至少有一张；`detail`/`interior`/`module` 不参与整机机位判定。
5. 按 `store.listPhotoFiles()` 与 `photos/` 实际字节找摘要唯一匹配的一张；索引摘要与实际字节不符、零匹配或多匹配都拒绝。
6. 该摘要/文件名不得已出现在清单中；同摘要已登记即 `photo-already-registered`。
7. 从真实图片头读 `width/height`，再用仓库内已有的 `sharp` 对同一字节做一次受限完整解码（只输出 1×1），核对解码尺寸与文件头一致；截断、损坏、伪头或解码组件不可用都在写清单前失败（`image-decode-failed` / `image-decode-unavailable`），不猜尺寸。

写入在 `.photos-manifest.lock` 短临界区内完成，并在锁内再次执行 1–6，同时复查：

- 任务版本、`model.sha`/`model.n`、`photos.hash/version/count` 与执行前一致；
- 清单文件字节摘要与执行前一致；
- 候选文件摘要未变且仍未登记。

追加只做 `{...旧清单, photos:[...旧条目, 新行]}`，通过同目录临时文件 + rename 原子替换；旧条目的 id、file、元信息、机位、掩膜、真值、锁等字段逐项原样保留，不做 `--init`、不重排、不重写格式。

新行的来源字段明确是人工实测：`poseSource:'measured'`、`poseConfidence:'measured'`、`angleSource:'manual-measured'`、`source:'web-session-retake/manual-measured'`、`measuredBy:'human'`。执行器不写 `foregroundMask`，不把 `retakes[].suggestions` 的规划角度写成实测值，不调用任何模型写回接口。

## 4. 前端对接顺序

1. 上传新图，保存返回的 `sha256`。
2. 用户填写三个角度；前端只按上表做范围提示，不传 `file`/`kind`。
3. 入队并运行 `photo-register-retake`，用 `task.result.stage` 确认不是复核任务。
4. 刷新 `/api/info`，确认新照片的机位字段。
5. **另起** `photo-part-review` 任务（`params` 仍是原来的 `autoTargets:true` 或 1–3 个 `partIds`），用其结果展示候选/疑点。
6. 任何登记失败都不得显示「已复核」「可交付」；复核仍受锁定实例、门禁、截断与身份未确认约束。

## 5. 消歧摘要合同（43A 结果 → 网页）

`createPartReviewExecutor` 调真实 runner 时增加 `disambiguate:true`；原 `ranking`、原 `fineGeometry`、原参数白名单与预算均保留。若报告含 `report.disambiguation`：

```js
{
  ok: true,
  decision: 'review-candidate' | 'ambiguous' | 'insufficient' | 'keep',
  bestId: '<合法 id>' | null,
  ranked: [{ id, baseRank, rank, delta, support, regress, reasons: [...] }],
  reasons: [...],
  usedFine: true | false,
  truncated: true | false,
  identityAccepted: false,
  applied: 0
}
```

执行器会校验所有必填字段、枚举、候选 id 归属与唯一性、`rank`/`baseRank` 是 1..候选数内唯一整数、`support`/`regress` 是非负整数或协议明确的 null、`delta` 有限或 null、排名唯一覆盖全部物理候选、`identityAccepted===false`、`applied===0`。若 `decision==='review-candidate'`，`bestId` 必须是物理候选中消歧排名的第一行且 `rank===1`；物理搜索、基础排名、消歧任一路 `truncated:true` 时不得唯一，`usedFine:true` 同时截断也会被拒绝。`usedFine:false` 时三路精细数值必须都是 null，不能借用基础分数。

`usedFine:true` 时还要求 `fineGeometry.ok===true`、`available===true`、无 errors、无 `stats.candidatesSkipped`、未截断、无重复/未知/跳过精细行，`rows` 逐一覆盖全部物理候选，`delta/support/regress` 与消歧行逐项相同；任一缺行、重复、非法数值或统计数不一致都失败。正常弃权（`insufficient`、`bestId:null`、空排名）不是错误；缺少 `disambiguation` 的旧报告继续走原 `ranking` 语义。

网页摘要保持旧字段与接口，并按以下规则扩展：

- `decision` / `bestId`：消歧可用时取新值，否则取原排名；
- 新增顶层 `usedFine`、`baseDecision`、`baseBestId`：原排名/原最优候选始终可追溯；
- `candidates[]` 按新排名排序，每行新增 `rank`、`baseRank`、`fineDelta`；缺消歧时 `rank`/`baseRank` 用原顺序、`fineDelta:null`；
- `candidateChanges` 仍是顶层平坦表，保留前 36 行；
- `suspects[].reasons`、`retakes[].partIds` 等原有行数组合同不变，私有路径会被清洗。

存盘限制未放宽：候选最多 12 行、扁平变更最多 36 行、精细行最多 12 行，超出的数量在 `candidatesOmitted` / `fineRowsOmitted` 中如实报告。身份确认恒 `false`、写回恒 `0`，不因消歧改变 diff/validate 门禁。

## 6. 验证

`test/phase43-session-retake.test.mjs` 覆盖：

- 真实 HTTP 上传 → 登记 → `/api/info` 重读；旧清单条目逐项一致；新行尺寸/来源/kind 正确；
- 重复登记、越界参数、入队后上传换版均失败且不写清单；锁与模型字节不变；
- 无模型、无清单、清单不可读、旧整机未标定、旧图缺失/摘要不符、目录逃逸、无唯一候选、清单并发编辑均失败关闭；
- 真实 PNG/JPEG/WebP 解码尺寸与截断伪图失败；HTTP 上传伪图后登记失败且不写清单；
- 消歧矛盾结论（bestId 不存在/非首位、物理/基础/消歧截断仍唯一、重复 rank、负票数、精细缺行或错误）失败关闭，正常弃权与旧报告兼容，新排名字段与 `candidateChanges` 在真实任务存盘后仍完整；
- `--no-executors` 不注册新 kind。

运行：`node --test test/phase43-session-retake.test.mjs`。
