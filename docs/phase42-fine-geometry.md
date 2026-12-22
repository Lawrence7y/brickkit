# Phase 42B — 精细 LDraw 三角面投影与排名复核证据

## 1. 目的与边界

`compareFinePartEvidence(model, catalog, contexts, hypotheses, { maxCandidates: 8 } = {})` 只做一件事：把 **Phase 41 的零件候选**放到**真实官方 DAT 实体三角面**下做多视角固定机位几何复核，输出可复核的补充证据数字。**它不是** 41A 方盒评分的替代品，也绝不修改输入模型、原评分、入选资格，更不确认零件身份：

- `identityAccepted` 恒为 `false`，`applied` 恒为 `0`；
- 与方盒分数（41A `rankPartHypotheses`）**完全分开**：本模块不调用、不混合盒评分，只在 `prepareContexts` 里复用它做 provenance 校验（验证 `registration.owners` 与帧来源一致），计分全部来自三角面；
- 纯同步、确定性、零写盘、零网络、无输入修改；预算有界、报告紧凑（不含原始帧 / 路径 / TypedArray / 大量三角面）。

## 2. API 合同

```js
import { compareFinePartEvidence } from './src/core/photos/fine-part-evidence.js';

const result = compareFinePartEvidence(model, catalog, contexts, hypotheses, { maxCandidates: 8 });
```

| 参数 | 来源 | 说明 |
|---|---|---|
| `model` | 待复核整机 | `{ parts:[完整实例] , ... }`，只读 |
| `catalog` | 合并目录 | `{ parts:{件号:def}, colors }`，真实件号必须能在 `catalog/ldraw-full/parts/*.dat` 命中 |
| `contexts` | `loadFreshCorrectionContext(...).contexts` | `{ frame, registration }[]`，与 41A/36B 同源 |
| `hypotheses` | `solvePartHypotheses(...).hypotheses` | `[{ id, changes:[{ partId, after: 完整实例 }] }]` |
| `options.maxCandidates` | 调用方 | 默认 8，硬上限 64；超出即截断并 `available=false` |
| `options.thresholds` | 调用方 | 仅可**收紧**判定灵敏度；预算字段（含 `hardMaxCandidates`）一律钳制到冻结硬上限，不可放大 |
| `options.resolve` | 测试注入 | 可选，与 `createResolver` 同签名；正常 CLI 不传。用于注入残缺 DAT resolver 验证 fail-closed（不读官方数据以外的源） |

返回：

```js
{
  ok, errors:[{code,msg}], warnings:[{code,msg}], available:boolean,
  rows:[{
    id,                 // 假设 id
    delta,              // 有限数，正=轮廓残差下降（改善）
    support,            // 独立视角组中支持票数（重复帧/同向不重复计）
    regress,            // 独立视角组中回退票数（永不丢弃）
    views:[{ photoId, group, verdict, delta, gained, lost, clipped, reasons }]
  }],
  stats, limitations:string[], identityAccepted:false, applied:0
}
```

`delta` 的口径：每个独立视角组先聚（组内回退取最差一票、支持取非不可用成员均值），再对全组 `Σ(beforeError) − Σ(afterError)`；`beforeError/afterError` 是**三角面二值前景掩膜与照片前景掩膜的逐像素不一致数**（含相对基线新增的越界像素），因此 `delta > 0` 表示相对照片前景的几何残差下降。`views[].delta = beforeError − afterError` 是单视角同一口径。

## 3. 真实几何管线

1. **读真实 DAT**：`fine-part-geometry.js` 用 `src/ldraw/loader.mjs` 的 `createResolver` + `buildPart`。递归展开官方子文件、BFC `INVERTNEXT` 绕组、负行列式镜像，应用目录 `ldrawOrigin` 与 `anchorYCorrection`；非站姿用仓内受控派生 `.dat`，派生件缺失返回 `null`（绝不静默回退站立网格或方盒）。缓存的是**本地**三角面（键 `part|color|pose`），世界变换按实例单独施加。
2. **世界坐标**：本地三角面顶点经 `src/core/geom/transforms.js` 的 `partCenter` + `rotateLocalVec` 施加 `at/rot/up/snot/侧装`，得到世界坐标（x/z 格、y 片），y 再乘 `PLATE=0.4` 变成与 `visibility.computeFrame` 完全一致的「米制格」。任何 `subassemblies/mechanisms` 的非零 `restAngle/angle` 判为不支持并 fail-closed（精细面不能套用盒的 OBB 外接近似）。
3. **固定取景 + CPU 光栅**：`fine-part-raster.js` 直接用 `ctx.baselineFrame.frame.project`（来自 `createBaselineProjectionFrame`）投影三角面；三遍法深度归属（全局最近深度 → `depthEps` 容差达成计数 → 唯一/并列 `-2` 结算），正交深度重心插值精确。候选在整数偏移栅格上光栅化（`[0,w)×[0,h)` 采样逐位一致），越界像素如实计数。
4. **同一次配准**：`ctx.warpStep` 来自 `buildWarpTransformStep(scale, dx, dy, roll)`，逆查表把光栅映射到照片像素格；roll 只施加一次，不重配准、不重拟合、不建模透视。
5. **只比二值轮廓并集**：内部面 / 内缘 / 纹饰不改变外掩膜即不计分（杜绝「把内缘变化当外轮廓」）；改善只认可唯一归属到被改实例、且候选仍在该视角前景可见至少 `minCandidateVisiblePixels` 像素的像素变化；越界增加按 full-support 计为错误并否决支持（杜绝「裁切奖励」）。

### 3.1 残缺 DAT 保守校验（修复静默截断）

`buildPart` 可能**返回三角面但几何不完整**：例如注入 resolver 屏蔽 `stud*.dat` 时，`3001` 的 `stats.missingFiles=11`、只剩 28 个三角面（完整时 700）。旧版 `createFineGeometryProvider` 只看 `built.groups` 非空就返回 `reason:null`，把残缺几何当完整。`validateBuiltGeometry` 现在按以下顺序保守校验，任一失败即返回显式通用 reason 码：

| 检查 | reason 码 | 含义 |
|---|---|---|
| `stats.missingFiles > 0` | `ldraw-missing-subfiles` | 子文件缺失（几何不完整） |
| `stats.cycles > 0` | `ldraw-cycles` | 递归引用循环 |
| `stats.tooDeep > 0` | `ldraw-too-deep` | 超出递归深度 |
| `stats.malformed > 0` | `ldraw-malformed-lines` | 非法 DAT 行被跳过 |
| 坐标非有限 / 9 浮点不对齐 | `ldraw-nonfinite-coordinates` / `ldraw-incomplete-coordinates` | 顶点数据损坏 |

**无路径泄露**：reason 只含通用码，`stats` 只带数字计数（如 `missingFiles:11`），**不读取也不传播** `built.notes`（其中的 `missing:stud4.dat` 等含文件名）。基线几何残缺失效 → `ok:false, available:false, rows:[]`；候选几何残缺失效 → warning + 跳过、不产生支持票。测试 F09/F09b 用注入 resolver 实测了这两种路径。

**侧装/SNOT 对齐**：`worldTrianglesFor` 的世界坐标经测试 F10 逐顶点与仓库内既有 `localToWorld`（`src/core/geom/transforms.js` 的权威实现，非本模块自身）核对，覆盖 `11211` 侧凸点件与 `3023` 在 `up=+x/-z/-y`、`rot=0/90/180/270`、`snot=0..3` 下的真实 DAT，最大偏差 < 1e-6，且不同姿态世界坐标确实不同（避免同一实现自我验证的假阳性）。

## 4. 能否真正区分？——实测可复核数字

所有数字来自 `test/phase42-fine-geometry.test.mjs`（真实仓库目录 + 官方 DAT，96×96，变换 `scale=0.85, dx=dy=8, roll=0`）。精确像素随分辨率/变换变化，但**关系**稳定：

| 场景 | 真实几何 | 方盒证据（41A） | 精细证据（42B） |
|---|---|---|---|
| 1×1 圆件 vs 方砖，`3005` ↔ `3062b` | `partBoxes` **逐字节相同** | `score=0`、`identical-projection`、`indistinguishable-geometry` —— 完全不可分 | 三视角各 `gained=180, lost=0`、`verdict=support`，`support=3`、`delta>0` —— **可靠区分** |
| 2×2 斜面 vs 方砖，`3003` ↔ `3039` | 占地相同；斜面轮廓为平滑斜边而非台阶 | 台阶盒轮廓面积与精细轮廓不同（测试断言二者不等） | 斜面可见角 `az=90/270` 各 `gained=909/887`、`support=2`、`delta>0`；沿平侧 `az=0` 正确判 `identical-projection` |
| 遮挡：2×4 盖住 2×2 目标，`az=0` 隐藏 / `az=90` 可见 | 目标在隐藏视角完全不可见 | — | 隐藏视角 `gained=0`、`verdict=neutral`；可见视角 `gained=140`、`verdict=support` |

**结论**：在「同盒不同形」的圆件/方砖、以及斜面方向这类角度上，精细三角面提供了方盒**根本无法产生**的区分力——方盒把二者判为同一几何、零分、弃权，而精细投影给出稳定的多视角支持票与正残差改善。这正是 Phase 41 排名复核需要的补充证据；它不会取代方盒分数，而是独立成一路。

## 5. 误差界限与已知限制

- **像素量化界限**：96×96 下一个像素约对应相机平面 `包围盒尺寸/96` 格；`minSupportNetPixels=8` 与 `photoFg×0.1%` 取大者作为噪声底，低于此的改善不计支持票。分辨率越高界限越小。
- **边界不确定带**：照片掩膜与基线掩膜的 1 像素边界同时命中的变化像素计入 `uncertaintyPixels`；支持票要求 `netPixels > uncertaintyPixels × supportBoundaryUncertaintyFactor(=1)`，回退票要求 `loss > uncertainty × 0.5`。因此纯边缘抖动不会刷出支持票，代价是边缘型真实改善可能被保守弃权（测试 F03 的可见角需足够大增益才过线）。
- **一次加 roll**：配准的 `roll` 来自 Phase 35 已锁定变换，相机方位角/俯仰角不再搜索；`roll` 与 `transform.roll` 不一致在 `prepareContexts` 即被拒绝。
- **深度并列**：多方共深度像素记为 `-2`，不能被算作唯一归属支持；这避免「并列凑票」。
- **透视/着色**：正交投影，不建模透视畸变；不读颜色、不判连接合法性、不确认身份。
- **预算**：默认最多 8 个候选（`hardMaxCandidates=64`）；单件 ≤20000 三角面、整机 ≤200000、零件 ≤256、上下文 ≤64、`maxExpandedSide=512`。触界即可观测（`warnings` / `stats`），`available=false` 或 `ok:false`。`options.thresholds` 只能**收紧**这些预算，不能放大：`hardMaxCandidates` 恒取冻结值，`maxCandidates` 与所有几何预算经 `clampBudgets` 钳制到硬上限（测试 F11），放大请求直接 `invalid-max-candidates` 失败。判定灵敏度阈值（如 `minSupportNetPixels`）允许覆盖。
- **不可用判据**：缺 DAT / DAT 子文件缺失 / 循环 / 递归过深 / 非法行 / 坐标损坏（候选 warning 跳过 / 基线 error）、不支持的静态斜装姿态、空候选、无可用上下文、预算截断、非法输入（改 id/色/状态/注入字段、`part` 不在目录等）均 fail-closed；正确性不明时 `available=false`、`rows=[]` 或弃权，不声称唯一。

## 6. 与 42A CLI 的接入点

CLI（42A）只需 import `compareFinePartEvidence`，把 `loadFreshCorrectionContext` 的 `contexts` 与 `solvePartHypotheses` 的 `hypotheses` 原样传入，把返回的 `rows` 作为独立诊断块附加到 Phase 41 排名报告；**不要**把 `delta` 加进 41A 的 `score`，也不要据此改 `bestId`/入选资格。本模块不提供 CLI，也不触碰任何实物/锁/照片/正式盲测/账本数据。
