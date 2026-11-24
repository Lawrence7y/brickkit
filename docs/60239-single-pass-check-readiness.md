# 60239 单次独立优化周期：检查入口就绪报告

- 周期：`60239-single-pass-v2`（**新周期**，不是旧 `out/60239-fresh-evaluation` ledger 的第三轮）
- 文档日期：2026-11-11
- 范围：`tools/60239-single-pass-preflight.mjs` 的准备期检查入口 + 灯笼基准的代码绑定登记
- 不在本会话范围（按要求留给 `world.run`）：完整 preflight 四段、全量 `node --test`、完整 benchmark verify、任何完整 60239 生成 / render / 导出

---

## 1. 事故记录：旧 preflight 的 `stages = {}` 与 safety 误判

### 1.1 现场

产物 `out/60239-single-pass-v2/preflight-mwavzjvg-cca5b3e2/report.json`（本次会话开始时的实际内容）：

```json
{
  "ok": false,
  "stages": {},
  "counters": { "syntaxFiles": 238, "unitFiles": 7, "fullTestFiles": 93 },
  "safety": {
    "ok": false,
    "problems": [
      { "stage": "syntax", "arg": "--check", "why": "preflight 不得执行生成器" },
      { "stage": "syntax", "arg": "scripts/gen-60239-manual-v2.mjs", "why": "preflight 不得执行生成器" }
    ]
  },
  "commands": [],
  "generatorExecuted": false
}
```

`stages: {}` 不是「四段都没跑」，而是**一段都没开始**：safety 预检在 0 步就失败并 `return 1`，
所以 `commands` 为空、`generatorExecuted` 只是初始化字面量 false，没有任何「生成器未被运行」的证据。

### 1.2 根因（旧实现 `assertSafeCommands`）

旧实现用**子串匹配**判违规：

```js
// 旧代码（已删除）
for (const a of argv || []) {
  if (String(a).includes(generatorRel) || (file && String(file) === generatorRel))
    problems.push({ stage, arg: a, why: 'preflight 不得执行生成器' });
}
```

`syntax` 段构造的命令是 `['--check', 'scripts/gen-60239-manual-v2.mjs']`，
于是生成器路径命中规则 → 判为「执行生成器」。**`--check` 恰好是那个「不执行」的旗标**，
分类器却完全不区分「解析」与「执行」，因此每条 syntax 命令都必然误报，safety.ok 恒为 false，
preflight 在任何仓库状态下都跑不完四段。

### 1.3 本机实测（Node v22.22.2，本会话实际执行）

| 命令 | 观测到的结果 | 结论 |
|---|---|---|
| `node --check target.mjs` | exit 0，无任何输出 | 只解析语法，**不执行**目标文件 |
| `node --check -r ./preload.cjs target.mjs` | 打印 `PRELOAD-RAN`，exit 0 | **预加载在 --check 之前真实执行** |
| `node --check --import ./preload.mjs target.mjs` | 打印 `PRELOAD-RAN`，exit 0 | 同上（ESM 预加载同样执行） |
| `node --check -e '1+1'` | exit 9，`either --check or --eval can be used, not both` | 二者互斥，但语义是「求值」 |
| `node -e "import('./scripts/gen-60239-manual-v2.mjs').then(...)"` | 打印 `LOADED`，exit 0 | **`-e` 可动态 import 并真实执行生成器** |
| `node --check build.mjs build.mjs` | exit 0 | 只检查第一个文件（故语法段必须逐文件） |

因此「安全」的判据必须是**三种状态**而不是一个 flag：

- `syntax-check`：`--check` + 恰好一个脚本目标 + 无预加载 + 无求值 + 无未知开关 → 不执行；
- `exec`：带脚本目标 / 带预加载 / 带未知开关 → 真实执行；
- `eval`：`-e` / `--eval` / `-p` / `--print` → 真实执行，且**没有静态目标可查**（无法靠「argv 里有没有生成器路径」判断）。

---

## 2. 修复内容

### 2.1 `tools/60239-single-pass-preflight.mjs`：命令分类器

新增 `classifyNodeCommand(argv)`（`:154`），返回 `{ mode, executes, targets, preload, evalTokens, unknownFlags, why }`。
规则（与 §1.3 的实测逐条对应）：

| 输入 | mode | executes |
|---|---|---|
| `--check <file>` / `-c <file>` | `syntax-check` | false |
| `--check -r/--require/--import/--loader <mod> <file>` | `exec` | true |
| `--check -e …` / `-e …` / `--eval=…` / `-p …` | `eval` | true |
| `--test <files>` / `bench/run-photo-benchmark.mjs …` | `exec` | true |
| `--check --experimental-strip-types a.mjs`（未知开关） | `exec` | true（保守） |

`assertSafeCommands`（`:211`）重写为按 `mode` 判定，并把分类结果作为 `classified[]` 一并返回：

- 任何 `mode === 'eval'` → 违规（`why` 明确写「内联求值可动态 import 生成器，未执行任何静态目标也不允许（node -e 绕过）」）；
- 任何非空 `preload` → 违规（「预加载模块在 --check 之前真实执行（-r/--import/--loader）」）；
- `syntax` 段：`mode !== 'syntax-check'` 即违规；生成器**允许**作为被检查目标（这正是「能解析但没运行」的证据）；
- 其它段：只允许 `--test` 或 `bench/run-photo-benchmark.mjs` 白名单；指向生成器 / `tools/60239-single-pass-evaluate.mjs` 一律违规。

运行期再加一道 `guard(stage, argv)`（`:478`）：**每条真正要 spawn 的命令在执行前重新分类**，
不允许「构造时安全、执行前被替换」。syntax 段要求 `mode === 'syntax-check'`；其它段拒绝 eval/预加载 + 白名单校验 + 生成器目标检查。

报告里新增可审计证据，而不是只写一个 `generatorExecuted: false` 常量：

```json
"safety": {
  "ok": true,
  "problems": [],
  "commandModes": { "syntax-check": 238 },
  "generatorSyntaxChecked": true,
  "generatorExecuted": false,
  "note": "node --check 只解析语法不执行；-r/--import 预加载与 -e/--eval 内联求值一律拒绝（均可绕过执行生成器）。"
}
```

另外修掉一处「跳过即通过」的漏洞：`report.ok` 现在要求 `skippedStages.length === 0`
（旧实现允许 `--skip benchmark` 仍然 `ok: true`，并把 `code` 留空）。

### 2.2 benchmark 段：完整 verify 命令 + stdout 解析

**命令形态**（按 `bench/run-photo-benchmark.mjs` 的真实 CLI 契约核对）：

```bash
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json --runs-dir <outDir>/bench-runs
```

- 不带 `--only`：实测 `selectStages([])` 返回全部 9 个测量阶段
  （`validate.positive, diagnose.norender, diagnose.render, diff.positive, negatives.validate,
  negatives.flagisolation, negatives.norender, negatives.diff, negatives.render`）；
- 不带 `--fast`（会跳过 v9 的 diff/渲染诊断）、不带 `--freeze` / `--record` / `--accept-expectation-change`；
- `banned` 检查从「只查 3 个冻结旗标」扩展到同时拒绝 `--only` / `--fast`。

**stdout 解析**（旧实现必失效）：`bench/run-photo-benchmark.mjs:1240` 的最终 JSON 是
`JSON.stringify(..., null, 2)` 的**多行**对象，前面还混着 `[bench] …` 进度行。
旧代码 `r.stdout.trim().split('\n').filter(Boolean).pop()` 只能拿到 `}` → `JSON.parse` 必然失败 →
`verdict: null`、`parsed` 恒空。新增 `parseBenchmarkStdout()`（`:262`）：从后往前找「以 `{` 开头且整段可解析」的片段，
同时解析 `报告：…summary.json` 行；找不到就返回 `json: null`（不臆造）。

**summary 定位** `locateBenchmarkSummary()`（`:297`）按四层优先级：
`stdout JSON 的 runDir` → `stdout JSON 的 summary` → `报告：` 行 → 本轮专属 `--runs-dir` 下最新 summary；
全落空返回 `{ path: null, source: 'none' }`，绝不拿历史 run 冒充本轮。

**完整 verify 的证据**从 summary 里读，而不是靠 flag 推断：
`summarizeBenchmarkRun()`（`:324`）提取 `measuredStages`（剔除 hash/probes/preflight/preflight.bake 四个前置阶段），
报告写入 `fullVerify: { executed, proven, measuredStages }`——前置阶段全过但没有任何测量阶段时 `proven: false`。

### 2.3 新增回归测试（`test/60239-single-pass.test.mjs`）

| 用例 | 覆盖 |
|---|---|
| `[SP-13]`（改写） | 命令不含冻结/记录/`--only`/`--fast`；syntax 段逐文件；**`assertSafeCommands(cmds).problems` 必须为空**（事故直接复现） |
| `[SP-13a]` 正例 | `node --check <生成器>` = `syntax-check`、`executes: false`、不报违规；`-c` 别名同样 |
| `[SP-13b]` 反例 | `--check` + `-r/--require/--import/--loader` 全部降级为 `exec` 并被拒绝；含 `--import=./pre.mjs` 等号形式 |
| `[SP-13c]` 反例 | `-e/--eval/-p/--print` 一律 `eval`；`node -e "import('./scripts/gen-60239-manual-v2.mjs')"` 被拒；`--check -e` 仍按 eval；未知开关保守按 exec |
| `[SP-13d]` | 非 syntax 段只允许 `--test` 与基准白名单；直接跑生成器 / runner / 带 `--freeze` 全部拒绝 |
| `[SP-13e]` | 多行 JSON 可解析（对比旧 `split().pop()`）、`报告：` 行、空输出、非法 JSON 不抛 |
| `[SP-13f]` | summary 只认本轮 runDir；`measuredStages` 剔除前置阶段；空 runs-dir 返回 `none` |

---

## 3. 代码绑定登记（`--freeze`）的独立审查

### 3.1 审查前置条件（全部在冻结前逐条实跑）

```
manifest sha256 (冻结前) 97a7e3912590e7a2cfa4a037f84d8d1f1274da78409664b3f37ce76dc94d40c8
冻结前 frozen.at          2026-11-09T01:30:42.013Z（前序会话，不是本轮）
bindings 27 / drift 3     —— 全部是 code.*
```

**输入类绑定（16 条）逐条 OK、漂移 0**：

```
model / generator / photos.manifest / photos.files[0..3] /
catalog.parts / partsLdraw / colors / interfaces / ldrawManifest /
negatives[0..3].model
```

**判据字段逐项 UNCHANGED**（冻结前后对比，脚本逐键 JSON 比较）：

```
minScore 0.9            requireGate true        minValidPhotos 4       maxDegraded 0
requiredPhotoIds        lantern_gt_base_ortho, lantern_gt_side_flat_1, lantern_gt_side_flat_2, lantern_gt_top_ortho
jointW                  {"iou":0.45,"aspect":0.1,"color":0.05,"structure":0.22,"rawIou":0.18}
thicknessThreshold 0.18 diffMode joint
gateProbes              score, silhouetteIoU, peripheralIoU, structureAndColor, chiralMismatch, positionSim-absent-vacuum
negatives               4 条，id / flags / expect 全部不变
```

**digest 三方一致**（冻结前后都是同一个值）：

```
recomputed        088f3ae5261fcee1e6f5b5b15da04e45ef89351a
manifest 字段     088f3ae5261fcee1e6f5b5b15da04e45ef89351a
外部锚 .sha256    088f3ae5261fcee1e6f5b5b15da04e45ef89351a
```

> 这正是「只刷新代码绑定、判据一个字没动」的判据：**`expectationDigest` 不变**，
> 而 `runFreeze` 的结构保证 `expectation / gateProbes / negatives[].expect` 不在可回写范围内。

### 3.2 输入 → 更新的代码绑定（digest 未变）

| trail | 路径 | 冻结前 blob | 冻结后 blob | 字节 | 变化来源 |
|---|---|---|---|---|---|
| `code.core` | `src/core/core.js` | `4bc43689c9cb3ff864f49f8661787beb5d940651` | `14326dfe22147ff8a74854904798944851e09e13` | 293504 | 未提交的工作树改动：`git diff HEAD` = +1938/−144；新增 `seam-disconnected` / `vertical-through-seam` / `stud-intrusion` 等审计实现与判据常量 `STUD_RADIUS 0.28` / `STUD_HEIGHT 0.45` / `STUD_AXIAL_MIN 0.02` |
| `code.loader` | `src/ldraw/loader.mjs` | `21d0992a81f1bbfc1d913755ae493b3f44ba70dd` | `e2b24329f6537f4b5655a25d78fabea9ca9788d2` | 16223 | 未提交：`git diff HEAD` = +75/−10；pose 接线（`poseGeometryKey` / `poseAssetFile`）与锚点修正上移到 `src/ldraw/anchor.mjs` 后的 re-export |
| `code.viewerHtml` | `dist/viewer.html` | `e295e4cac54bb4370006eb7c1bd1bbf10c573aa5` | `181ab0cae8f4cdf81164240b0389b77ee1a8c1ce` | 3947895 | 本会话用仓库既有脚本 `node build.mjs`（`package.json` 的 `build`）重建，纳入 pose 修复 |

`dist/viewer.html` 重建前后：

```
sha256 前 c54cf84bdf3c5458e8a1627fcb91d8bea4f6632d52c25829b8e55c1447406157
sha256 后 0d70981c67da2829a9f219be75eaf4126ebed69991bcd6170b700c865e22356d
build      node build.mjs → exit 0，输出 "dist/viewer.html 3854 KB"
内容校验   含 pose= 缓存键 ✓  含 __BRICK_MODEL__ 注入锚 ✓  bytes 3947895
```

**未改动的判据实现**（关键）：`code.diff`（`src/core/diff.js`）**不在漂移列表**，
blob `9b4adccf94854447db77749acc7443dc7169940a` 与 manifest 一致——即评分/门禁实现没被本轮触碰。

### 3.3 实际执行的冻结命令与结果

```bash
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json \
  --freeze --reason "60239-single-pass-v2 准备期：仅代码绑定漂移（…）…不 --accept-expectation-change，不改期望/阈值/负例。"
```

返回（节选，`EXIT=0`）：

```json
{
  "ok": true,
  "mode": "freeze",
  "frozen": { "at": "2026-11-10T16:30:35.917Z", "reason": "…", "hashAlgorithm": "sha1-git-blob-lf-v1" },
  "expectationDigest": "088f3ae5261fcee1e6f5b5b15da04e45ef89351a",
  "anchor": { "file": "bench/manifests/lantern-gt.v1.expectation.sha256", "existedBefore": true, "acceptedChange": false },
  "bindings": 27,
  "changes": [
    { "trail": "code.core", "path": "src/core/core.js", "from": "4bc43689c9cb3ff8…", "to": "14326dfe22147ff8…" },
    { "trail": "code.loader", "path": "src/ldraw/loader.mjs", "from": "21d0992a81f1bbfc…", "to": "e2b24329f6537f4b…" },
    { "trail": "code.viewerHtml", "path": "dist/viewer.html", "from": "e295e4cac54bb437…", "to": "181ab0cae8f4cdf8…" }
  ],
  "note": "已显式刷新绑定；expectation / gateProbes / negatives[].expect 未改动"
}
```

**关键证据**：`changes` 恰好 3 条、全部 `code.*`；`acceptedChange: false`（**没有**用 `--accept-expectation-change`）；
`anchor.existedBefore: true`（外部锚原本就在，不是新建基线）。

冻结后复算：

```
bindings 27, drift 0
slots {"ok":true,"expected":27,"actual":27,"problems":[]}
digest recomputed = manifest = anchor = 088f3ae5261fcee1e6f5b5b15da04e45ef89351a
manifest sha256 (冻结后) 047e6aa41573afbd92fb4ba9cc394e0ffe1991d421c227e02024bcd3153704a7
```

> manifest 文件 hash 变化只来自 `blob`/`bytes`/`frozen` 三类字段（`runFreeze` 的写盘范围），
> **判定标准的 digest 未变**——这也是 `expectationDigest` 机制存在的意义：文件变了不代表判据变了。

### 3.4 明确未做的事

- **没有** `--accept-expectation-change`；
- **没有**修改 `expectation` / `gateProbes` / `negatives[].expect` / `minScore` / `requireGate` / `minValidPhotos` / `maxDegraded` / `jointW`；
- **没有**「先冻结再改代码」：冻结点是 `2026-11-10T16:30:35.917Z`，在 `node build.mjs` 完成之后，
  且冻结后立即复算 drift = 0（若之后再改 `src/**`，下一次 verify 会如实重新漂移）。

---

## 4. 本会话实际运行的检查（可复现）

```
# 改动范围只读核查
node --input-type=module -e "import { verifyBindings, checkBindingSlots, expectationDigest } from './bench/run-photo-benchmark.mjs'; …"
  → 冻结前 bindings 27 / drift 3（全 code.*）/ slots 27/27 / digest 三方一致
  → 冻结后 bindings 27 / drift 0   / slots 27/27 / digest 三方一致

# 语法自检
node --check tools/60239-single-pass-preflight.mjs                       → exit 0
node --check test/60239-single-pass.test.mjs                             → exit 0

# 入口局部测试（唯一运行的测试）
node --test test/60239-single-pass.test.mjs                              → # tests 36 / # pass 36 / # fail 0

# 构建（既有脚本，不生成模型）
node build.mjs                                                           → exit 0，dist/viewer.html 3854 KB

# 只跑 syntax 段的真实入口探针（用 --skip 明确排除 unit/full/benchmark）
node tools/60239-single-pass-preflight.mjs --skip unit,full,benchmark --out out/…/preflight-syntax-only-probe
  → syntax: 238 files / failed 0 / status passed
  → safety.commandModes = { "syntax-check": 238 }，generatorSyntaxChecked: true，generatorExecuted: false
  → ok: false、code: "stages-skipped"（跳过不算通过）；探针目录已删除，未留在 out/
```

**未运行（按要求留给 `world.run` / 主脚本）**：

- `node tools/60239-single-pass-preflight.mjs`（默认四段完整入口）
- 全量 `node --test` / `npm test`
- 完整灯笼 benchmark verify（`bench/run-photo-benchmark.mjs --manifest …` 不带 `--only`）
- 任何完整 60239 生成器（`scripts/gen-60239-manual-v2.mjs` 的 `--out` 入口 / `generateModel()` 全链）
- render / viewer / booklet / export-ldraw / `brickkit diff`

---

## 5. 交接注意事项

1. **`--check <生成器>` 现在是合法的**：报告里会明确记为 `generatorSyntaxChecked: true` / `generatorExecuted: false`。
   这**不是**「证明生成器能跑通」，只证明它的语法可解析；真跑一次仍是 `world.run` 的唯一一次尝试。
2. **`node -e` 一律被拒绝**，即便它只是 `console.log`。这是刻意收紧：没有静态目标可查时，
   「argv 里有没有生成器路径」这个判据本身就不成立（实测 `-e "import(...)"` 会成功执行）。
3. **跳过不等于通过**：`--skip` 任意段都会让 `ok: false` + `code: "stages-skipped"`。
   正式准备期不应使用 `--skip`。
4. **preflight 仍不冻结任何东西**：`freezeExecuted` 恒为 false，`--freeze` 直接以退出码 2 拒绝。
   本轮的冻结是一次**独立人工审查**后单独执行的命令，不是 preflight 顺手做的。
5. **`code.core` 的工作树改动量很大**（+1938/−144）。它已按「仅代码绑定」登记，
   但**这不等于它已被证明正确**：`core.js` 的审计实现是否与 `AGENTS.md` 的判据一致，
   仍要靠后续的 validate / benchmark 实跑结论，不能引用本文件当作通过证据。
