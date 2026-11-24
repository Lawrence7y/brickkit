# 60239-single-pass-v2 回归修复记录（浏览器共同根因 + 目录合并入口）

本文件记录 `out/60239-single-pass-v2/preflight-mwb2x3z5-26ac0b02/report.json` 那次**真实 preflight**
（`# tests 1134 / pass 1124 / fail 10`，benchmark `bench-assert-failed`）暴露的两处实际回归，以及
修复后的局部验证证据。本文件只覆盖 **实现修复**；全量测试与完整基准由主脚本统一执行一次，
本会话**没有**运行完整 60239 生成器、完整重建、完整 `diff` 全量基准或导出。

## 1. 输入证据（本轮实际读取）

| 证据 | 位置 | 关键事实 |
|---|---|---|
| preflight 报告 | `out/60239-single-pass-v2/preflight-mwb2x3z5-26ac0b02/report.json` | `full` 阶段 `# tests 1134 / # pass 1124 / # fail 10`；`benchmark` 阶段 `bench-assert-failed`，6 条 failure |
| 全量 stdout | `.../logs/full.stdout.txt` | 10 条 `not ok` 的堆栈全部是 `page.waitForFunction ... Timeout`（除判例 71/220 为断言） |
| 基准 stdout | `.../logs/benchmark.stdout.txt` | `diagnose.render failed`、`diff.positive error`、`negative.diff.lantern-v9 error`、`negative.render.lantern-v9 failed` |
| 基准 summary | `.../bench-runs/lantern-gt.v1-20261110T193237Z/summary.json` | `poseCalibration expected=">= 4" actual=1`；`modelMeanRelWidth.anyPositive expected=true actual=[0,0,0,0,0]`；`thickness.strongNegative expected=">= 3" actual=0` |
| 基准输入诊断 | `.../bench-runs/.../diagnose.v10.json`、`diagnose.lantern-v9.json` | 两者的 `poseCalibration` 都是 `[{ "error": "page.waitForFunction: Timeout 60000ms exceeded." }]` —— 失败在**渲染会话**，不在诊断算法 |

判例 71（`test/anti-anchor-benchmark.test.mjs:58`）是**同一根因的下游现象**，不是独立问题：
它的失败信息里 `thicknessMismatch` 全是 **正号**（`0.876 / 0.838 / 0.758 / 0.733 / 0.732`），
正是「模型侧掩膜全 0 → `modelMeanRelWidth = 0` → 只能出【以板代砖告警】、出不了【层厚过满告警】」
的确定结果。判例 220（`test/catalog-merge.test.mjs:122`）才是另一条独立问题。

## 2. 共同根因：`prepareModel` 丢失 `validate()`，导致整页 `ReferenceError`

**症状**：8 条浏览器判例（167 / 1094 / 1116 / 1117 / 1120 / 1121 / 1122 / 1126）全部超时在
`page.waitForFunction(...)`，且 3 个基准阶段（`diagnose.render`、`diff.positive`、
`negative.diff.lantern-v9`）报 `page.waitForFunction: Timeout 60000ms exceeded`。
基准 summary 里 `poseCalibration` 只剩 1 条 `{error: ...}`、`modelMeanRelWidth` 全 0、
`thickness.strongNegative = 0`，都是同一原因的**下游现象**（没有渲染掩膜 → 宽度剖面恒 0）。

**定位过程（实测，非推断）**：

1. 用未压缩的 esbuild 构建（`minify: false` + `sourcemap: inline`，只写到 `.probe/`，不入库）加载页面，
   `pageerror` 给出精确堆栈：
   ```
   ReferenceError: report is not defined
       at prepareModel (.../viewer-debug.html:50917)
       at loadModel  (.../viewer-debug.html:50974)
   ```
2. 对照源码：`src/viewer/main.js` 的 `prepareModel()` 里，`const report = validate(model, cat);` 这一行在
   本轮改动中被删掉（`git diff HEAD -- src/viewer/main.js` 可见 `-  const report = validate(model, cat);`），
   但 `prepared` 对象仍返回 `report`（`src/viewer/main.js:308`），`commitModel` 仍解构并写入
   `S.model = model; S.report = report;`（`src/viewer/main.js:315`）。
3. 于是 `prepareModel` 一进入就抛 `ReferenceError` → `loadModel` 未捕获 → 模块顶层执行中断 →
   `window.brickkit` 从未挂载（探针实测 `typeof window.brickkit === "undefined"`），
   `window.__shotReady` / `window.__bookReady` 也永远不置位。

这解释了为什么失败面横跨「默认页面 / 截图模式 / 图纸模式」三种入口：**它们共用同一个启动路径**。
所以 `diff.positive` 与 `negative.diff.lantern-v9` 的 `waitForFunction` 超时、`diagnose.render`
的 `poseCalibration` 退化、以及 A1 里层厚失配只剩正号（判例 71），都不是阈值或算法问题，
**不能用延长 timeout 掩盖**。

**修复**（`src/viewer/main.js:224-228`）：恢复载入路径上的基础校验，并写清它与懒计算审计的分工：

```js
function prepareModel(model) {
  const stat = { ldraw: 0, fallback: 0, fallbackKeys: new Set() };
  // 基础校验（errors / warnings / info / stats）：载入路径必须同步算好，buildUI、详情卡与
  // 图纸都直接读 S.report。重审计（seamAudit + motionAudit）才走懒计算 ensureAudit()，
  // 两者不能混为一谈——这里少一行就会在 commitModel 里抛 ReferenceError，整页载入失败。
  const report = validate(model, cat);
  ...
```

X-Ray 的 `seamAudit + motionAudit` 仍保持懒计算（`ensureAudit()`，`src/viewer/main.js:563`），
没有把重审计塞回载入路径，因此这次修复**不改变**载入耗时口径。

**实测耗时**（修复前后都用同一入口，`examples/lantern.reconstructed.v10.brick.json`，88 件）：

```
plain validate ms 37.6 / 11.4 / 11.5   （三次同进程采样，warm）
```

## 3. 判例 220：唯一目录合并入口的静态失败

**症状**：`test/catalog-merge.test.mjs:158` 报
`test/60239-single-pass.test.mjs:238  const cat = { parts: { ...ext, ...curated }, ... }`。

**性质**：这是**真实语义**问题，不只是静态样式。`mergeCatalogParts` 的合并策略是「以精选目录为骨架 +
显式白名单继承」（`src/core/core.js:178-188` 的注释写明：`{...e, ...c}` 会把扩展目录按品类推断的近似
几何 `boxes/studCells` 当成实测值漏进来）。手写 `{ ...ext, ...curated }` 会让该测试里的 `cat`
与 CLI / 查看器 / GT 抽取用的目录**不是同一份**，测出来的姿态导出能力就不可信。

**修复**（`test/60239-single-pass.test.mjs:233-241`）：改用唯一入口，并保留原断言：

```js
const { mergeCatalogParts } = await import('../src/core/core.js');
...
const cat = { parts: mergeCatalogParts(ext, curated), colors: ... };
```

没有删除或放松任何断言；`assert.equal(good.supported, true)` / `bad.supported === false` /
`miss.reason === 'pose-asset-missing'` 全部保持原样。

## 4. `modelMeanRelWidth` 全 0 与 `poseCalibration = 1`：不改期望

这两项**不是**判决标准问题，而是 §2 的下游现象。证据链：

1. 基准 summary 的 `diagnose.v10.json` 里 `poseCalibration` 只有一条 `{error: "page.waitForFunction: Timeout ..."}`；
   `src/core/photo-convert.js:2147-2155` 的 `calibratePoses` 抛错时正是写 `[{ error: e.message }]`。
2. `computeLayerProfile` 的宽度剖面完全来自 `renderMaskInfo`（`src/core/photo-convert.js:650-699`）：
   没有渲染掩膜 → `rRowWidths` 为空 → `rMaxOverall = 1` → `rBandRows = 0` →
   `modelMeanRelWidth` 落到 `? : modelRelWidth` 分支，而 `modelRelWidth = 0/1 = 0`。
   代码路径是确定的，不涉及阈值。
3. 修复后用最小诊断（`bands: 5`，**未**跑完整基准）实测：

| 用例 | `poseCalibration` | `modelMeanRelWidth` | `thicknessMismatch` ≤ -0.18 |
|---|---|---|---|
| v10（正样本） | 4 | `[0.866, 0.998, 0.999, 0.994, 0.853]` | 3 条（-0.267 / -0.265 / -0.236） |
| v9（负样本） | 4 | 有正值 | 3 条 |

对应基准的期望 `poseCalibrationMin >= 4`、`modelMeanRelWidthAnyPositive === true`、
`minNegativeThickness >= 3` **全部自然满足**，manifest 的 expectation / gateProbes /
negatives[].expect 一个字节都没有改动（`expectationDigest` 仍为 `088f3ae5261fcee1e6f5b5b15da04e45ef89351a`，
外部锚 `bench/manifests/lantern-gt.v1.expectation.sha256` 未变）。

## 5. 显式 freeze：只重冻代码绑定

`dist/viewer.html` 属 `code.viewerHtml`（代码/构建产物类），按授权显式重冻，**没有**
`--accept-expectation-change`：

```
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json --freeze \
  --reason "60239-single-pass-v2 修复 viewer prepareModel 丢失 validate() 导致的 ReferenceError 后，
            用 node build.mjs 重建 dist/viewer.html；仅 code.viewerHtml 代码绑定漂移，
            expectation/gateProbes/negatives[].expect/输入类绑定均未改动"
```

实测结果（原样摘录）：

```
"ok": true,
"expectationDigest": "088f3ae5261fcee1e6f5b5b15da04e45ef89351a",
"anchor": { "existedBefore": true, "acceptedChange": false },
"bindings": 27,
"changes": [ { "trail": "code.viewerHtml", "path": "dist/viewer.html",
               "from": "181ab0cae8f4cdf81164240b0389b77ee1a8c1ce",
               "to":   "8417da6ce0bce07b2c33b922bee444e8ab3df97e" } ]
```

`bindings: 27`（槽位 27/27，无缺失）、`changes` 只有 1 条代码绑定、`acceptedChange: false`
（没有走 expectation-change 通道）。输入类绑定（model / generator / photos / catalog / negatives）
漂移 0。

## 6. 局部验证（本会话实际执行）

| 命令 | 结果 |
|---|---|
| `node build.mjs` | `dist/viewer.html 3854 KB`（重建一次） |
| 探针：默认页 / `?shot=1` / `#view=book` 三种入口同时握手 | 三条均 `ok: true`，`pageerror: []` |
| `node --test test/v1-viewer-load-guard.test.mjs` | `pass 4 / fail 0`（含原判例 1116） |
| `node --test test/viewer-xray.test.mjs test/viewer-stepbar-mobile.test.mjs test/booklet-camera.test.mjs` | `pass 11 / fail 0`（含原判例 1126 / 1122 / 167） |
| `node --test test/viewer-photo-workbench.test.mjs test/v1-viewer-mechanism-runtime.test.mjs` | `pass 4 / fail 0`（含原判例 1120 / 1117） |
| `node --test test/viewer-session-page.test.mjs test/v1-booklet-parity.test.mjs` | `pass 4 / fail 0`（含原判例 1121 / 1094） |
| `node --test test/anti-anchor-benchmark.test.mjs` | `pass 6 / fail 0`（含原判例 71） |
| `node --test test/catalog-merge.test.mjs test/60239-single-pass.test.mjs` | `pass 48 / fail 0`（含原判例 220） |
| `node --test test/photo-benchmark.test.mjs test/photo-benchmark-anchor.test.mjs` | `pass 41 / fail 0` |
| `node --test test/core.test.mjs test/assembly-booklet.test.mjs test/v1-booklet-parity.test.mjs test/portable-source.test.mjs` | `pass 38 / fail 0` |
| `node --test test/catalog-*.test.mjs`（6 个目录测试文件） | `pass 76 / fail 0` |
| `node cli/brickkit.mjs diff ... --photo lantern_gt_side_flat_1`（单张，最小） | `score 0.9144`、`structuralGate.passed true` |
| `node bench/run-photo-benchmark.mjs ... --verify --only preflight` | `failures: []` |

**未执行**（按本轮约束留给主脚本一次性执行）：完整 60239 生成器、完整重建、全量 render/导出、
完整 `diff` 基准（`verify-full` 的全部测量阶段）、1134 条全量测试。

## 7. 未越界声明

- 未修改 `scripts/gen-*.mjs` 生成器、`src/core/*` 诊断算法、`examples/lantern*` 模型/照片、
  以及他人负责的新 minifig 校准模块。
- 未改任何阈值、`allowCollision`、期望、`gateProbes`、`negatives[].expect`。
- 未 reset / clean / commit / push。临时探针目录 `.probe/`（未压缩调试构建与浏览器探针脚本）
  只在定位阶段使用，已删除；同批删除的试跑产物为 `out/probe-diff-single/` 与两次
  `out/bench-runs/lantern-gt.v1-20261110T195025Z`（freeze 前 hash 校验）/ `...195314Z`（freeze 后
  `--only preflight` 复验），均为 `out/` 下、`.gitignore` 已忽略的试跑产物。
