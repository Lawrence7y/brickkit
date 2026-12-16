# localize-parts：整机多视角零件定位（Phase 35 D）

`localize-parts` 把一组**正常装配的整机照片**在本地准备成统一工作帧，串接 A（视角登记）/B（可见零件观察）/C（跨视角融合），输出可被智能体复算的投影假设。它不上传任何数据，也不写回模型、照片清单或零件目录。

## 用法

```bash
node cli/brickkit.mjs localize-parts <model.brick.json> \
  --photos <photos.json> \
  --dir <照片根目录> \
  [--mask-dir <掩膜根目录>] \
  [--parts-dir <自定义零件库目录>] \
  [--pretty]
```

`node cli/brickkit.mjs localize-parts --help` 输出机器可读用法说明；根帮助 `node cli/brickkit.mjs --help` 也列出本命令。

- `--photos`：照片清单 JSON，使用 `photos[]`。
- `--dir`：原图根目录。清单里的相对 `file` 只能解析到这个根内。
- `--mask-dir`：可选掩膜根目录。外部掩膜可以放在该根或 `--dir` 内；声明为绝对路径时也必须落在批准根内。
- `--parts-dir`：沿用 CLI 既有逻辑，在调用本命令前合并到目录；本命令不再实现第二套目录加载。
- `--pretty`：美化 stdout JSON；不传则紧凑单行输出。

退出码：`0` 流程完成且没有 error；`1` 输入、路径、完整性、帧准备、视角登记、可见零件观察或跨视角融合错误；`2` 用法错误（缺参数、参数无值、未知参数）。

## 只接受哪些照片

按清单顺序处理，但每帧只进入后续流程一次。只有同时满足下列条件的条目会成为 Frame：

- `kind` 必须是 `exterior` / `top` / `bottom`。`detail` / `module` / `interior` / `manual` 一律跳过，原因是局部或说明书照片不能代表整机。
- `state` 缺省、`closed`、`assembled` 或 `normal` 视为正常装配；`open`、`displaced` 等状态跳过。
- 必须声明有限数值 `azimuth`（或 `az`）、`elevation`（或 `el`）。缺少方位角不会被假定为 0。`roll` 缺省时记为 0 且 `rollLocked=false`；声明时必须为有限数值，并原样按顺时针角度传给视角登记与可见零件观察组件。
- `file` 必须是 `--dir` 内的相对路径；`..` 段、绝对路径、经符号链接逃出根目录的路径都被拒绝。
- 清单声明 `sha256` 时，原图字节必须逐字节匹配；未声明时也会计算实际 SHA-256 用于去重。同一 SHA-256 只保留第一次出现的条目，重复快照不算独立视角。
- 声明的 `width` / `height` 若存在，必须为正整数且宽高比与原图一致；缺失时按实际图像尺寸处理并给出 warning。

不满足条件的条目写入 `skipped[]`，每条带 `code`、`msg`、`photoId`，并说明属于排除类还是声明不可信。路径、哈希、掩膜声明等不可信情况还会产生一条汇总 error，使该次运行不会以“成功”收尾。

## 掩膜与工作帧

优先复用现有两条掩膜通道：

- 声明 `foregroundMask` 时，必须同时提供 `sha256`（掩膜字节）与 `photoSha256`（所绑定原图字节），并且 `reviewed === true`。`src/core/external-photo-mask.js` 会做双重哈希绑定、真 PNG 二值、全不透明、纵横比一致和缩放后非空/非满图的严格校验。任何一步失败都跳过该视角，绝不回退到自动分割。
- 未声明外部掩膜时使用 `src/core/diff/mask-extract.js` 的 `extractPhotoMask`。走 `ellipse-fallback` 或任何 `degraded` 结果的条目不进入定位流程。

工作帧保持原始未裁剪构图：按原图宽高比等比缩放，长边约 224px，每边不小于 32px、不大于 256px。坐标仍是未旋转原图左上角 `x 右 / y 下` 的像素网格；`rgba` 为 `w*h*4` 的 `Uint8Array`，`mask` 为 `w*h` 的 0/1 `Uint8Array`。外部掩膜的缩放到工作网格也走同一口径，不做 crop、补边或 EXIF 旋转。

输入预算：清单最多 64 条、最多 32 帧；单图 64 MiB、累计 512 MiB；掩膜单文件 32 MiB；原图像素上限 1 亿。超限条目显式跳过，不静默截断。

## A / B / C 串接

1. 把准备好的 `frames` **一次**传给 `src/core/photos/register-views.js` 的 `registerViews(model, catalog, frames)`。每个输入帧必须恰好返回一行；重复行、缺失行和未知帧都直接失败。
2. 只把 `status === 'registered'` 的**完整登记行（含 owners/ids）**逐帧交给 `src/core/photos/locate-visible.js` 的 `locateVisibleParts(model, catalog, frame, registration)`；`uncertain` 视角留在视图摘要里，但不产生零件位置。密集缓冲只从报告与融合入参中剥离。
3. 传给 `src/core/photos/fuse-locations.js` 的 `views` 是**每个输入帧恰好一个对象**：`{...cleanRegistration, observations:[...compactObservations]}`。`uncertain` 视角也必须出现，且 `observations: []`；不是把观察作为独立条目交错追加。每个观察的 `sha256` 必须与所属帧一致，错配直接记录 error。
4. 每条观察只保留契约字段，`sampleRectNorm` / `observedHex` / `deltaE` 的空值保留为 `null`，并强制 `identityAccepted=false`；融合输出只保留 `{code,msg,partId?,photoIds,priority}` 形式的 actions。

任一段返回 `ok:false`、缺少合法 `ok` 状态，或融合结果缺少 `parts` / `actions` 数组时，即使没有逐条 error，最终 `ok` 也为 `false`。若视角登记、可见零件观察或跨视角融合组件尚不存在或导出不符，报告写入 `fusion-component-unavailable` error，并保留已完成帧准备的 `preparedFrames`（只有 photoId、sha256、kind、工作尺寸和掩膜来源）；不会用替身算法伪造定位结果。

## stdout 报告

顶层字段：

```text
format, modelSha256, ok, errors, warnings, stats, views, parts, actions,
skipped, limitations
```

- `format`：固定为 `brickkit-part-locations/1`。
- `modelSha256`：CLI 读取模型文件实际字节计算；模块直调时可用 `modelSha256` 选项传入，否则按模型 JSON 的稳定序列化计算。
- `views[]`：每个输入帧一条紧凑登记摘要，包含 `photoId/sha256/kind/w/h/status/reasons/pose/iou/initialIoU/transform/maskSource/observationCount`。不含 `owners`、`ids`、原始像素或重复观察。
- `parts[]`：C 输出的逐零件结果，包含输入姿态与状态，并保留 B 证据；`identityAccepted` 恒为 `false`。
- `actions[]`：中文的补拍/复核建议。
- `skipped[]`：每个未进入管线的条目一条 `{code,msg,photoId?}`，说明局部照片、非装配状态、重复字节、路径逃逸、哈希不符、掩膜未核对或降级等原因。
- `errors[]` / `warnings[]`：均为 `{code,msg,photoId?,partId?}`。
- `limitations[]`：中文限制声明。
- `stats`：D 自身计数与预算使用量，外加 `registration`（含 `commonYawDelta` / `commonYawApplied` / `commonYawReason` / `commonYawGain` / `commonYawAmbiguous` / `commonYawConflict` 等紧凑诊断）和 `fusion` 子对象；来自融合组件的统计不会覆盖 D 的计数。`preparedFrames` 只在没有可用视图或定位组件未就绪时出现，用于明确列出已准备帧的哈希。

报告里没有 typed array、Buffer、本机绝对路径或照片原始字节；stdout 写完后再设置退出码，因此在管道中也能拿到完整 JSON。

## 解释边界

- 位置是**投影假设**，不是零件身份确认；不得写回模型或把零件标记为 confirmed。
- 颜色只作一致性观察，不据此推断几何或身份。
- 遮挡零件不会被推断位置；跨视角结论需要独立方位证据，连接关系不能代替佐证。
- 不改变 `diff`、`validate`、`review-parts` 的门槛或结论；不访问浏览器与网络。
