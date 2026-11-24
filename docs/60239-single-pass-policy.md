# 60239 单次独立优化周期协议（single-pass-v2）

> 性质：**新用户请求授权的独立优化周期**。本周期只允许**一次完整尝试**，与历史两轮
> `out/60239-fresh-evaluation/{initial,remedy}-*` 及其 ledger / rubric / expectation / 评分 / 产物
> **完全独立**——它不是旧 ledger 的第三轮，不读旧 ledger 当轮次依据，也不向旧 ledger 追加任何记录。
>
> 配套实现：
> - `tools/60239-single-pass-preflight.mjs`（准备期检查入口；不执行生成器）
> - `tools/60239-single-pass-evaluate.mjs`（唯一一次完整尝试的 runner）
> - `test/60239-single-pass.test.mjs`（最小 fixture 测试；不消耗真实 reservation）

---

## 1. 一次性授权与周期间边界

| 项 | 值 |
|---|---|
| 周期 id | `60239-single-pass-v2` |
| 输出根 | `out/60239-single-pass-v2/` |
| 生成器（预期） | `scripts/gen-60239-manual-v2.mjs` |
| 说明书约束（预期） | `examples/60239.manual-constraints.v2.json` |
| 尝试次数 | **1**（完整尝试一次，结果无论好坏都停止） |
| remedy / 第二轮 / force | **不存在**：runner 不解析 `--round`、`--remedy`、`--force`、`--force-reserve` 等参数；未知参数直接拒绝 |
| 旧 ledger | `out/60239-fresh-evaluation/.round-ledger.json` **只读**；runner 记录其运行前后 sha256，必须不变 |
| 旧评分锚 | `docs/60239-fresh-{scoring-rubric,expectation}.json` 及其 `.sha256` **只读**；runner 只重算校验、不改写、不 `--freeze` |

历史两轮与评分「原样保留」是硬约束：本 runner **不写** `out/60239-fresh-evaluation/` 下任何路径，
不覆盖 `examples/60239*.brick.json`，不删除/重命名任何历史产物。

## 2. 持久 reservation（唯一一次尝试的凭证）

- 文件：`out/60239-single-pass-v2/.reservation.json`（**只写一次**，原子 `wx` 创建）。
- 任何一次 runner 启动，**第一件事**是检查该文件与 `run-*` 目录：
  - 文件存在且校验和正确 → 拒绝（`reservation-consumed`，退出码 2）。
  - 文件存在但 JSON 非法 / 校验和不符 → 拒绝（`reservation-malformed`，退出码 2，fail-closed）。
  - 文件不存在但输出根下已存在任何 `run-*` 目录 → 拒绝（`attempt-already-consumed`，退出码 2）。
  - 文件不存在且无 `run-*` → 继续静态就绪检查；就绪检查通过后**先写 reservation**，再启动生成器。
- 语义：reservation 一旦落盘，**中断、崩溃、超时、Ctrl-C 都算耗用**；不需要实现信号处理来「归还」，
  因为下一次启动必然被上面的存在性检查拒绝。不存在任何清除 / 重新预留入口。
- 静态就绪检查（生成器/约束/BOM/期望锚/`cli/brickkit.mjs`/`catalog/ldraw/manifest.json` 存在且可解析，
  生成器源码静态禁读扫描）**不属于完整尝试**：失败时退出码 2 且**不写** reservation（因为还没有开始生成）。
  这条边界写进 report 的 `notStarted` 原因里，便于审计。
- reservation 内容（含 `checksum = sha256(canonical(payload 去掉 checksum))`）：
  `schema/version/cycle/unique/reservedAt/runDir/generator{path,sha256}/constraints{path,sha256}/
  expectation{path,sha256}/ldrawRoots/history[{status,at,note}]`。
  `status` 只做记录（`reserved → attempted → completed|failed`），**不参与放行判断**——判断只看文件是否存在。

## 3. 生成器契约

runner 以固定参数启动生成器（`shell:false`，独立新进程）：

```bash
node scripts/gen-60239-manual-v2.mjs \
  --out out/60239-single-pass-v2/run-<unique>/model.brick.json \
  --trace-out out/60239-single-pass-v2/run-<unique>/build-trace.json \
  --constraints examples/60239.manual-constraints.v2.json
```

- 生成器必须：退出码 0、stdout 为合法 JSON、`--out` 指定的文件真实存在且可解析。
- 生成器**不得**写回 `examples/60239*.brick.json`、旧 `out/60239-*`、旧 ledger 或本周期 reservation。
- runner 对生成器源码做静态扫描（去注释后只匹配 `import` / `import(` / `readJSON(` / `readFileSync(` /
  `require(` 语句）：命中旧 60239 模型、旧 `scripts/modules/60239-*`、旧 `gen-60239*.mjs`、旧评估报告
  即记 `clean-rebuild-violation` 失败（退出码 1）。守卫用的字面量数组本身不算命中（与旧 runner 同法去除）。

## 4. 固定 LDraw roots 与真实依赖哈希（不靠「cache disabled」声明）

默认 `src/ldraw/loader.mjs:29` 的 roots 顺序是 `catalog/ldraw-full` 优先、`catalog/ldraw` 兜底，
而 `catalog/ldraw-full` 是**未跟踪**的本机镜像（`.gitignore` 已忽略）。因此本周期：

1. **固定根 = `catalog/ldraw`**（已跟踪的官方子集，`catalog/ldraw/manifest.json` 逐文件 sha256）。
2. 从本轮模型实际用到的每个 `part` 出发，沿 `.dat` 的 `type-1` 引用做**闭包**，逐文件 sha256：
   - 记 `closure.files[] = { path, sha256 }`、`closure.digest`（排序后 `path:sha` 的 sha256）；
   - 与 `catalog/ldraw/manifest.json` 的 `files[path].sha256` 逐条核对，任何缺失/不符 → 失败。
3. 若本机存在 `catalog/ldraw-full`，对同一闭包**逐文件再算一遍哈希**并记录 `hashDiffs`；
   这是诊断证据，不是放行依据。
4. **实际烘焙一致性**：runner 在进程内用固定根调用 `buildModelGeometries(model, cat, { roots: [catalog/ldraw] })`，
   与 CLI 产出的 `model.viewer.html` 中 `window.__LDRAW_GEOM__` 做 canonical SHA-256 比对；
   不等 → `ldraw-bake-divergence` 失败。这条比「声明禁用缓存」强：它证明 CLI 默认 roots 解析出的
   几何与固定根**逐字节一致**（同一模型、同一闭包），render / booklet 走同一 `bakeFor` 路径。
5. **姿态资产**：模型里每个非站姿 `pose` 都解析 `poseAssetFile(part, pose)`，记录其存在性与 sha256；
   缺失 → `pose-asset-missing` 失败。另调用 `verifyInputHashes()` 核对官方 DAT 输入哈希
   （`src/ldraw/part-pose.mjs:55`），不符 → 失败。

## 5. 必须执行的审计

`validate` 必须同时带三个旗标（`cli/brickkit.mjs:157-160`、`src/core/core.js:3821-3831`）：

```bash
node cli/brickkit.mjs validate <本轮model> --seam-audit --motion-audit --assembly-audit --pretty
```

- 六个结构码必须全 0：`seam-disconnected` / `vertical-through-seam` / `cantilever-single-stud` /
  `stud-intrusion` / `hinge-overconstrained` / `mech-collision`。
- 装配动力学新增两码 `insertion-blocked` / `step-cantilever` 逐条记录；**非 0 记为 gate failure**
  （客观「这一步装不进去 / 刚放上就掉」），但不改写任何历史 rubric 的硬失败定义与分数封顶。
- `validate.ok !== true`、`errors.length !== 0`、或**任何 warning 非 0**（含非六码 warning）→ 失败。
  这是比旧 runner 更严的口径，只收紧不放宽。
- 不启用 `--strict-assembly`（避免把「连通分量数」这一未在本周期定义的判据塞进门槛）。

## 6. 产物与失败口径

| 阶段 | 必须产物 | 失败条件（任一即退出码 1） |
|---|---|---|
| 生成 | `model.brick.json`、`build-trace.json` | 退出码非 0 / stdout 非 JSON / 文件缺失或不可解析 |
| 校验 | `logs/validate.json` | 退出码非 0 / `ok:false` / errors / warnings / 六码非 0 / 装配两码非 0 |
| BOM | `report.bom` | 缺 BOM 文件 / 逐 (件号,颜色) 有 missing 或 extra |
| 渲染 | 8 张 PNG（正/背/左/右/顶/底/双透视） | 退出码非 0 / PNG 缺失或 < 1KB / `fallback !== 0` / `noDat` 非空 |
| viewer | `model.viewer.html` | 导出失败 / 内嵌模型缺失 / `assert.deepStrictEqual` 失败 / canonical hash 不等 / 件数不等 |
| booklet | `model.booklet.pdf` | 导出失败 / 文件缺失 / < 20KB（防空白 PDF） |
| LDraw | `model.mpd`（或单文件 `.ldr`，按 CLI 返回的 `format`） | 导出失败 / 文件缺失 / 非 LDraw 行 |
| 证据 | `report.json` + 完整 stdout/stderr | 任何 spawn 失败（`r.error`）→ `spawn-error`，显式失败 |

**子进程一律 `spawnSync(process.execPath, args, { shell:false })`**，完整 stdout/stderr 落
`<run>/logs/<label>.stdout.txt|stderr.txt`；`r.error`（无法启动）不吞、不当成空输出。

### 姿态不支持：产出但明确失败，不假装成功

- 当前 `toLDraw` 的零件行由 `ldrawLine()` 生成（`src/core/core.js:4367-4377`），只消费
  `at/rot/up/snot`，**不消费 `pose`** → 非站姿件导出的 MPD 是站姿网格。
- 当前 booklet 的 `geometryFor` 调用只传 `(part, color)`（`src/viewer/main.js:715`），
  Booklet 缓存键是 `part|color`（`src/viewer/booklet.js:201-217`），**丢失 pose** → 非站姿件在图纸里是站姿。
- 因此：模型含非站姿件时，runner **仍然产出** booklet 与 MPD，但在 report 里写
  `exports.poseGaps[] = { code: 'pose-unsupported-in-booklet'|'pose-unsupported-in-ldraw-export',
  parts, evidence }`，并把它们计入 `gateFailures` → 整体 `ok:false`、退出码 1。
  产物照常保留，状态标 `produced-with-pose-gap`，绝不声称「姿态已正确导出」。
- 若模型没有非站姿件，`poseGaps` 为空，不产生此项失败。

### 不做的两件事

- **不评分**：本周期不读、不改、不重算历史 rubric / expectation 分数；report 不填 `rawScore/finalScore`。
  最终评分仍由独立评分员按历史锚执行；expectation digest 必须与 `docs/60239-fresh-expectation.sha256` 一致。
- **不跑全量测试、不跑 benchmark**：按用户授权，全量测试与 benchmark 由 preflight / 后续主脚本统一执行，
  runner 只在 `tests/benchmark` 字段记录 `{ executed:false, reason }`；若传入 `--preflight-report`，
  则记录其路径、sha256 与结论作为链接证据（不改写、不复制成自己的结论）。

## 7. preflight 入口（准备期）

`tools/60239-single-pass-preflight.mjs` 只做四段，按顺序：

1. `syntax`：显式枚举仓库内 `.js/.mjs`（`src/ cli/ bench/ tools/ scripts/ test/ build.mjs`），
   **每文件一个 `node --check` 进程**。实测 `node --check a.mjs b.mjs` 只检查第一个文件且退出码 0，
   所以多文件必须逐个 spawn（`buildCommands()` 用 `kind: 'per-file'`，测试 `[SP-13]` 钉死）。
2. `unit`：显式列出的聚焦测试文件，`node --test --test-concurrency=2 <files...>`。
3. `full`：显式枚举 `test/*.test.mjs`（排序）后一次性 `node --test --test-concurrency=2 <files...>`，
   绕开 Windows 上 `npm` + glob 的 spawn 问题（`package.json` 的 `test` 脚本用的是 glob 形式）。
4. `benchmark`：`node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json --only hash,probes`。
   只做「绑定 / 期望 / 阈值探针」前置校验；完整 diff/render/负样本由后续主脚本统一执行，
   report 里记 `fullVerify.executed = false`。命令串与运行期都有断言不含
   `--freeze` / `--record` / `--accept-expectation-change`。

禁止事项（结构性保证）：

- **绝不 import / 执行生成器**：preflight 只对 `scripts/gen-60239-manual-v2.mjs` 做存在性与 sha256 记录，
  从不 spawn 它；也不生成 60239 模型。`assertSafeCommands()` 会在运行前扫描一遍命令表。
- 不写 reservation、不创建 `run-*`、不碰历史 ledger / rubric / expectation。
- 日志完整落 `out/60239-single-pass-v2/preflight-<unique>/`；任一段失败 → 退出码 1（不是 0）。
- 生成器或约束缺失 = 未就绪（`ok:false`、`code:'not-ready'`、退出码 1），但**仍会跑完四段**，
  这样缺件期间也能拿到 syntax / 全量测试 / 基准漂移的真实信号；它不会代为生成任何东西。
- benchmark 绑定漂移（当前 3 项）逐条从 benchmark 自己的 `summary.json` 转录进 report，
  **只上报、不重冻**。

## 8. 历史与工作区保护

- 不 reset / 不 clean / 不 commit / 不 push；不删除任何既有未提交修改或历史产物。
- runner 启动前后记录并比对：旧 ledger、`docs/60239-fresh-scoring-rubric.json` 与 `.sha256`、
  `docs/60239-fresh-expectation.json` 与 `.sha256` 的 sha256；任一变化 → `history-integrity` 失败。
- 不降低结构 / 视觉阈值；不扩大 `allowCollision`（本周期 runner 不写模型，模型里的声明由生成器负责，
  runner 只按 `validate` 结果如实记录 `declaredOverlaps`）；不伪造扣合 / 稳定 / 视觉证据。

## 9. 退出码

| 码 | 含义 |
|---|---|
| 0 | 一次完整尝试全部通过（无 failure、无 gate failure） |
| 1 | 尝试已执行但失败（含姿态导出缺口、缺证据、spawn 失败） |
| 2 | 未开始即拒绝（reservation 已耗用 / 损坏 / 输入未就绪）——**不写新 reservation** |

## 10. 交接说明

已交付文件（本仓库，均未提交）：

| 文件 | 行数 | 角色 |
|---|---|---|
| `tools/60239-single-pass-evaluate.mjs` | 1135 | 一次性 runner：reservation、固定 LDraw roots/依赖哈希、生成、validate（seam/motion/assembly）、BOM、8 视角、viewer、booklet、MPD、report |
| `tools/60239-single-pass-preflight.mjs` | 411 | 准备期四段检查；不执行生成器、不写 reservation |
| `docs/60239-single-pass-policy.md` | 225 | 本文（协议 + 交接） |
| `test/60239-single-pass.test.mjs` | 677 | 最小 fixture：失败退出、防重复、损坏 reservation、缺证据、无 `--freeze`、姿态缺口、全链路产物 |

### 10.1 本会话实际运行的检查（可复现）

| 命令 | 结果 |
|---|---|
| `node --check tools/60239-single-pass-evaluate.mjs` | 退出 0 |
| `node --check tools/60239-single-pass-preflight.mjs` | 退出 0 |
| `node --check test/60239-single-pass.test.mjs` | 退出 0 |
| `node --test test/60239-single-pass.test.mjs` | **29 tests / 29 pass / 0 fail**（TAP `# pass 29`） |
| `node tools/60239-single-pass-preflight.mjs --skip full,benchmark --out out/.../preflight-probe` | syntax `passed`、unit `passed`；因生成器/约束缺失 `ok:false`、退出 1（探针目录已删） |
| `node tools/60239-single-pass-preflight.mjs --skip syntax,unit,full --out out/.../preflight-bench-probe3` | benchmark 如实报 3 项绑定漂移（`code.core` / `code.loader` / `code.viewerHtml`），exit 2，**未 --freeze**；探针目录已删 |
| `node tools/60239-single-pass-evaluate.mjs`（真实仓库根） | 退出 **2 / `not-ready`**，明确列出缺 `scripts/gen-60239-manual-v2.mjs`、`examples/60239.manual-constraints.v2.json`；**未写 reservation**，`out/60239-single-pass-v2/` 仍为空 |
| 固定根闭包探针（一次性脚本，已删） | 旧模型 47 个件号 → `catalog/ldraw` 闭包 264 文件、缺 0；与 `catalog/ldraw-full` 同闭包逐文件哈希 0 差异 |

### 10.2 明确**未**运行（按授权留给后续主脚本 / 集成人）

- 完整 preflight（含 `full` 全量测试段）：按用户授权由后续主脚本统一执行，本会话未重复跑。
- evaluator 的完整链路：生成器与约束文件尚不存在，真实仓库根上是 `not-ready`；**唯一一次完整尝试尚未消耗**。
- 完整 60239 生成、8 视角 render、booklet / MPD / viewer 导出、`brickkit diff`：全部未运行。
- benchmark `--freeze`：从未运行，也不打算在 preflight / runner 里运行。

### 10.3 交接给集成人的待办与判定线

1. **生成器与约束文件尚不存在**（截至本文写作确认缺失）。preflight 会以 `not-ready`（退出 1）报出；
   在两者按 §3 契约落地前**不要**运行 evaluator——一旦 reservation 落盘即耗用唯一一次机会。
2. 生成器作者与评估执行者分离；evaluator 不自评、不写 `rawScore/finalScore/qualified`。
3. **代码绑定登记由集成人独立审查**：`bench/manifests/lantern-gt.v1.json` 当前 verify 报 3 项绑定漂移
   （`code.core` / `code.loader` / `code.viewerHtml`）。本周期**绝不**自动 `--freeze`、不改
   `expectationDigest` / `.expectation.sha256`；漂移原样上报，由集成人决定是否显式重冻并说明理由。
   `expectation digest` 本身（`ca13d31e…`）与 `docs/60239-fresh-expectation.sha256` 一致，本会话已核对。
4. 唯一一次执行命令（确认 §10.3.1 完成后）：
   ```bash
   node tools/60239-single-pass-preflight.mjs
   node tools/60239-single-pass-evaluate.mjs --preflight-report out/60239-single-pass-v2/preflight-<unique>/report.json
   ```
   第二条命令**只能执行一次**；`--round` / `--remedy` / `--force*` 全部会被拒（退出码 2）。
5. 若模型含非站姿件（当前 `toLDraw` 与 booklet 几何链路都不消费 `pose`），runner 仍产出 booklet/MPD，
   但记 `poseGaps` + gate failure（退出 1），状态 `produced-with-pose-gap`——这是如实失败，不是成功。
