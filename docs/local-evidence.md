# `brickkit local-evidence` 局部照片证据与磁盘完整性审计

`local-evidence` 用于审计 `detail`（细节特写）、`module`（拆解组件）与 `interior`（内部构造）三类局部照片与模型零件之间的显式证据关联，并可选校验原图文件在磁盘上的路径安全性与 SHA-256 字节完整性，以及可选基于人工显式局部色块标注的外观对比。

---

## 1. 命令语法与参数

```bash
node cli/brickkit.mjs local-evidence <model.brick.json> \
  --photos <photos.json> \
  [--observations <obs.json>] \
  [--dir <photo-root> [--regions <regions.json>]] \
  [--pretty]
```

| 参数 | 必填 | 说明 |
|---|---|---|
| `<model.brick.json>` | ✔ | 模型文件 |
| `--photos <photos.json>` | ✔ | 照片清单（包含 `detail`/`module`/`interior` 等局部照片元数据） |
| `--observations <obs.json>` | | 可选，观察清单，供 `auditLocalEvidence` 做交叉引用检查 |
| `--dir <photo-root>` | | 可选，照片根目录；提供后触发磁盘原图与 SHA-256 字节完整性校验 |
| `--regions <regions.json>` | | 可选，局部外观色块标注数组；**必须同时提供 `--dir`** |
| `--pretty` | | 美化 JSON 输出 |
| `--help` / `-h` | | 打印本命令用法说明（退出码 `0`） |

### 退出码契约

- `0`：审计与（若开启）磁盘完整性 / 局部外观对账全部通过（`ok === true`）。
- `1`：存在审计 error、局部原图缺失/路径逃逸/SHA-256 失配，或 `--regions` 局部外观对账 `!appearance.ok`。
- `2`：CLI 用法错误（缺必需参数、提供了 `--regions` 但未传 `--dir`、JSON 解析或文件读取失败、或依赖核心模块不可用）。

---

## 2. 运行模式与三类完整性状态的严格区分

**不传 `--dir` 时只做元数据审计**，绝不读取磁盘照片（此时 `stats.checkedLocalPhotos = 0`，与 `stats.totalLocalPhotos`、`stats.notCheckedNoDirPhotos` 严格分离）；**传入 `--dir` 时**只按相对路径检查 `kind` 为 `detail`、`module` 或 `interior` 的照片原图，拒绝绝对路径、`..` 路径穿越以及指向 `--dir` 外部的符号链接 / 目录联接（symlink / junction）。

另外，顶层 `errors` 与 `warnings` 会合并元数据审计、`fileIntegrity` 与 `--regions`（`appearance`）三方的全部条目，`stats.errors` / `stats.warnings` 始终等于最终合并数组长度，同时保留 `fileIntegrity` 与 `appearance` 各自的嵌套明细。

输出中的 `fileIntegrity` 与 `photos[].fileIntegrity.status` 严格区分以下状态，绝不混淆：

| 状态 | 含义 | `verified` | 命令结果 |
|---|---|---|---|
| `not-checked-no-dir` | 未提供 `--dir`，仅审计元数据，未读取磁盘文件 | `false` | 不报错，但明确标记未核验字节 |
| `missing-declared-hash` | 已提供 `--dir` 且文件存在，但清单未声明 `sha256` | `false` | 发出 `local-photo-missing-sha256` warning；**不冒充已验证** |
| `verified` | 已提供 `--dir`，文件在目录内且实际 SHA-256 与声明一致 | `true` | 通过 |
| `missing-file` / `missing-file-field` | 缺少 `file` 字段、文件不存在或不是普通文件 | `false` | 硬失败（error，退出码 `1`） |
| `path-escape` | 绝对路径、`..` 越界或符号链接/目录联接逃逸出 `--dir` | `false` | 硬失败（error，退出码 `1`） |
| `hash-mismatch` / `invalid-declared-hash` | 声明的 `sha256` 格式非法或与实际字节 SHA-256 不一致 | `false` | 硬失败（error，退出码 `1`） |

---

## 3. `--regions <regions.json>` 显式局部色块标注格式

`--regions` 必须与 `--dir` 配合使用。文件必须是 JSON 数组，每一项对应一块人工或上游显式标注的**可见表面色块**：

```json
[
  {
    "photoId": "MVIMG_20261215_194446",
    "partId": "p042",
    "rectNorm": [0.42, 0.35, 0.06, 0.05]
  }
]
```

- `photoId`：对应 `photos.json` 中的照片 `id`。
- `partId`：对应 `model.brick.json` 中 `parts[].id`。
- `rectNorm`：`[x, y, w, h]`，以**原始照片左上角为原点**的归一化坐标（`0..1`），应紧贴该零件在原图上无遮挡的纯色可见区域。

CLI 会将结果直接挂载在 `report.appearance`（`{ ok, errors, warnings, stats, comparisons }`）；若 `appearance.ok !== true`，`local-evidence` 整体返回 `ok: false` 并以退出码 `1` 失败。

---

## 4. 明确声明与局限性（必读）

1. **元数据关联 ≠ 视觉匹配**：`photos[].partIds`、`parts[].localPhotoIds` 或 `observations` 链接只表明记录了“哪张局部照片拍到了哪个零件”，**不能证明**模型零件的颜色、造型或空间朝向与照片一致。
2. **SHA-256 字节通过 ≠ 视觉匹配**：`verified` 仅证明磁盘原图未被修改、替换或丢失，与照片内容是否支持当前零件假设无关。
3. **无全局打分**：本命令不替代 `brickkit diff`，不计算全局轮廓 IoU、外围重合度或对称/手性门禁（`structuralGate`）。
4. **无三维几何确认**：即使启用 `--regions`，也仅对显式标注的局部色块做外观颜色比对，**不验证**三维坐标、凸点扣合、穿模或可动机构运动净空（这些仍需 `validate --seam-audit --motion-audit` 与 `diff`）。

---

## 5. 只读示例参考

仓库中已有的 `out/flight1215-v5/flight.brick.json`、`out/flight1215-v5/flight.photos.json`、`out/flight1215-v5/flight.observations.json` 可作为只读元数据输入示例（若无原图目录，可不传 `--dir` 仅审计元数据）。
