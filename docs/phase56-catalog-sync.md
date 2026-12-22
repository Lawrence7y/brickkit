# Phase 56H：颜色表变更后同步资产索引与三份照片基准

日期：2026-12-22 · 任务：56H（恢复 out/phase56/engineering/final/npm-test.log 中 5 项失败）

## 1. 背景与根因

`catalog/colors.json` 新增合法颜色 **321 Dark Azure（深天蓝，#469BC3）**（`git diff` 仅此 5 行，须保留）。
该改动让两处派生物过期，对应 npm-test.log 的 5 项失败：

| 失败项 | 报错 | 根因 |
|---|---|---|
| `[AS-04] 最小 0.3 夹具`（187） | `asset-lock-index-stale` | `catalog/assets-v1/index.json` 的 `sourceHashes.colors` 还是旧 colors.json 的哈希 |
| `[AS-04] 非法定位图必须报错`（188） | 期望 `unknown-connector`，实际 `asset-lock-index-stale` | 同上（过期态短路了负例诊断） |
| `[AS-03] 嵌套组件 + 刚性挂装`（189） | `asset-lock-index-stale` | 同上 |
| `[N6] 回归钉（C/P5）`（526） | `errors=["asset-lock-index-stale"]`（文件头注明 K2 过期态、C1 后自愈） | 同上 |
| `真实 manifest：结构合规、无绑定漂移…`（4714） | `catalog.colors` 绑定漂移 `ac4f51ca… → a8bc3e94…`（blob-mismatch） | 三份 `bench/manifests/*.v1.json` 钉的还是旧 colors.json blob |

三份 manifest（cottage / lantern-gt / mecha）pre-freeze 只读 verify 均报**且仅报 1 处漂移**：`catalog.colors`。
即绑定漂移仅为预期的颜色新增，无其他输入/代码漂移。

## 2. 资产索引同步（最小更新，未重编译落盘）

**方法**：在独立临时目录用原工具重建，对照后再做最小同步——

1. `node cli/brickkit.mjs assets compile --out .tmp/p56h/assets-v1`（新目录，无 `--force`，不触碰主目录）：
   4714 件、`buildWarnings: 0`、内建 `verify` problemCount 0。
2. 对照临时产物与 `catalog/assets-v1/index.json`：
   - `sourceHashes` 仅 `colors` 一条不同（curated `9b2fb20f…`、extracted `9eced888…`、geometry `42e00232…` 均一致）；
   - **但 4714 条 `parts` 条目中 4338 条 contentHash 不同**。
3. **隔离并报告（未同步这 4338 条）**：逐件核对证实该差异与 321 无关——旧 definitions 的
   `source.sha256` 全部是旧一代 `catalog/parts-ldraw.json`（`e22aa348…`），而 index 头部与现行
   parts-ldraw（`9eced888…`）一致。这是 git 历史造成的**既有混合态**（index 头部在 f7c2ec0b 更新过、
   definitions 停留在 schema 1.1.0 时代；`test/catalog-semantics.test.mjs` 文件头记为「K2 过期态，
   待正式迁移 C1（S3 重编译）后自然恢复」）。整个目录目前自洽（`assets verify` 4714/4714 通过），
   若现在整库重编译落盘会改写 4338 个 definitions，超出本任务「只同步 321 带来的确定性差异」的范围。
4. **最小同步**：把临时构建产出的 `sourceHashes.colors`（sha256 `5e735487218f059a3bbc63db35603516a828b01156935951a1d0813b3ed14d7b`、
   bytes 4121）**逐字移植**进 `catalog/assets-v1/index.json`（非手算指纹）。补丁的核验口径：
   补丁后主库 index 的 `sourceHashes`（全部四条，含 colors）与临时重建产物**完全相等**；
   但 **`parts` 条目并不全等**——主库与重建产物相差 4338 条（即上迹第 3 点的既有历史漂移，与 321 无关，
   见 §2.3 与下方追加实验），另有 `generatedAt` 时间戳差异（易变元数据，非 321 引起，保持不动）。
   **不得声称整个文件除时间戳外等价。**
5. **追加单变量 A/B 实验（2026-12-22 复核）**：在两份独立临时副本中用相同工具、相同源码、生产参数
   （`--force --fixtures`，同 `package.json assets:build`）编译，唯一变量为 colors.json（HEAD 旧色 vs 当前新色）：
   321 的全部影响仅 `index.sourceHashes.colors.{sha256,bytes}`（另加易变 `generatedAt`）；
   **definitions（4714 件）剔除 `recordedAt` 后 0 条语义差异、0 条 contentHash 差异，parts 条目 0 条差异**，
   overrides/profiles 完全相同。主库对两份重编结果的实际差异同为 4345 条 parts 条目，逐一定性为
   4338 条历史漂移（`source.sha256=e22aa348…` 旧一代，仅差 `source.sha256`+`contentHash`）
   + 7 条夹具证据缺失（14417/2444/2780/3020/4740/48336/63868，主库缺 `--fixtures` 时代写入的
   `verifiedConnectorTypes`/note），**无一条可归于 321，无未解释差异**。
   证据：`out/phase56/recovery/catalog/phase56h-ab-evidence.{md,json}`。

**变更**：`catalog/assets-v1/index.json` 仅 2 行（sha256 + bytes）。definitions / overrides / profiles / fixtures 未动。

## 3. 三份照片基准重冻（原 CLI，显式留痕）

确认漂移仅为 `catalog.colors` 后，逐份执行：

```bash
node bench/run-photo-benchmark.mjs --manifest bench/manifests/<name>.v1.json \
  --freeze --accept-input-change --reason "56H recovery: catalog color 321 Dark Azure added to catalog/colors.json; re-pin catalog.colors input binding to resync photo baselines (expectation/gateProbes/negatives untouched)"
```

- `--accept-input-change` 是 freeze 对输入类绑定（`catalog.*`）变化的唯一合法入口（B8-3 设计），
  确认连同 reason 记入 `frozen.acceptedInputChanges`（恰好 1 条：`catalog.colors ac4f51ca… → a8bc3e94…`）；
  **未使用** `--accept-expectation-change`。
- 与备份（`.tmp/p56h/backup/`，含 SHA256SUMS）逐字段 diff，三份均**只有**：
  `catalog.colors.{blob,bytes}` 重钉（`a8bc3e94…`/4121）+ `frozen.{at,reason}` 更新 + `acceptedInputChanges` 1 条。
  模型/照片/负例/阈值探针/评分权重零改动。
- **expectationDigest 前后完全一致**：cottage `4de1837c…`、lantern-gt `15732065…`、mecha `299d0802…`；
  三份 `*.expectation.sha256` 外部锚文件字节级不变（freeze 回写同值）。
- 注：freeze 按工具设计整体替换 `frozen` 记录，phase33 时代的 2 条旧 `acceptedInputChanges`
  （partsLdraw/ldrawManifest）随之归档进 git 历史（其事实由当时 commit 记录，非丢失）。

## 4. 验证结果

| 检查 | 结果 |
|---|---|
| `assets verify`（主目录，只读） | ok，checked 4714，problems 0 |
| `--only hash` verify × 3 | 全部 exit 0，drift 0 |
| `node --test test/assets-assembly.test.mjs` | 49/49 通过（AS-03/04 自愈） |
| `node --test test/catalog-semantics.test.mjs` | 9/9 通过（N6 自愈） |
| `node --test test/photo-benchmark.test.mjs` | 43/43 通过（真实 manifest 测试） |
| `node --test test/assets-compile-output.test.mjs` | 2/2 通过（资产一致性旁证） |
| `node --test test/docs-spec-consistency.test.mjs` | 4/4 通过（README 颜色数 41 项与 321 后一致） |
| 完整三份基准（`--runs-dir out/phase56/recovery/bench-runs`） | 全部 `bench-passed`（exit 0） |

完整基准实分数（diff.positive）：
- **cottage 0.9917**（run `cottage.v1-20261222T025431Z`，68.4s）
- **lantern-gt 0.9025**（run `lantern-gt.v1-20261222T025553Z`，含 6 条负例 validate/flag-isolation/diff/render 全过）
- **mecha 0.9762**（run `mecha.v1-20261222T025904Z`）

缺失材料：无（三份的照片、模型、浏览器渲染阶段全部执行，无降级、无跳过）。

验证输出：`out/phase56/recovery/catalog/`（freeze/verify/test 日志）、`out/phase56/recovery/bench-runs/`（完整基准报告）。
临时产物：`.tmp/p56h/`（临时编译目录、manifest 备份 + SHA256SUMS、pre-freeze 漂移运行报告）。

## 5. 本任务改动的文件（完整清单）

- `catalog/assets-v1/index.json`（sourceHashes.colors 2 行；321 确定性差异）
- `bench/manifests/cottage.v1.json`、`bench/manifests/lantern-gt.v1.json`、`bench/manifests/mecha.v1.json`
  （catalog.colors 绑定 + frozen 记录；判定标准零改动）
- `docs/phase56-catalog-sync.md`（本文件，新增）
- `catalog/colors.json` 的 321 新增为**既有未提交改动**，本任务保留未动。

## 6. 未解决 / 范围外事项

- **4338 条 definitions 的既有 K2 漂移**（definitions 落后于现行 parts-ldraw.json 一代，另有 7 件缺
  `--fixtures` 夹具证据：14417/2444/2780/3020/4740/48336/63868）：
  属既定迁移路线（C1/S3 整库重编译，含生产参数 `--fixtures`），需独立任务执行，本任务按「隔离并报告」处理。
  单变量 A/B 实验证实两者均与 321 无关（见 §2.5 与 `out/phase56/recovery/catalog/phase56h-ab-evidence.md`）。
- npm-test.log 中其余 10 项失败（SP-2、P54 系列 junction/sandbox 守卫、A4 同形异件、NEW-3 夹具契约等）
  与颜色表无关，不在本任务范围。
