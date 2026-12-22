# Phase 56 回归隔离契约（测试与临时目录 / `out/` 的关系）

> 适用范围：`test/` 下**不得依赖工作区 `out/` 产物、不得写工作区 `out/`、不得依赖仓库被放在哪**的用例。
> 本文件是 56J 任务沉淀的硬约束：**全新检出（没有 `.git`、没有 `out/`）里，回归必须可重复通过。**

---

## 1. 背景：8 项「环境相关失败」

`out/phase56/engineering/final/acceptance.md` §5.1 记录了 8 项在「仓库外系统临时目录 + 无 `.git` + 无 `out/`」的隔离副本里变红的回归：

| 失败 | 根因 | 本次处理 |
|---|---|---|
| `[SP-2] 沙箱重定向：只允许 os.tmpdir() 之下，真实仓库根被拒绝` | 用例把「真实仓库根」当作越界样例；隔离副本里仓库本身就在 `os.tmpdir()` 之下，判定翻转成「允许」 | 改成**与仓库位置无关**的越界样例（临时目录的同级兄弟路径），并把「仓库根在临时目录内外」两种情形分别如实断言 |
| `P54-9d` / `P54-9f` / `P54-9g` / `P54-13b` / `P54-13e` | 防逃逸用例把 junction 指向 `out/obj-cottage-diff`——**工作区历史产物**，全新检出里不存在，于是以 `report-parent-missing` / `parent-missing` 收场，而不是它要断言的「拒绝写入」 | 改用 `test/helpers/protected-out-fixture.mjs`：用例**自建**一个带唯一名字的真实子目录，用完即删 |
| `P54-15C-f` | 用例断言「仓库内相对目录 `out/beta` 被如实展示为相对名」，前提是仓库 `out/beta` 里有一份**真的**发布包 | 改用 `test/helpers/beta-sandbox.mjs`：搭一个**沙箱仓库根**（checker 原样复制 + `node_modules` 目录联接），`out/beta` 由**真实生产者** `tools/build-beta.mjs --isolated-out` 现场构建 |
| `夹具契约 NEW-3` | 夹具 `bench/fixtures/part-f1-ceilings.v1.json` 里 lantern/cottage 的占据体在被 gitignore 的 `out/` 下；「是否被忽略」由 git 判定，没有 `.git` 时翻转成 `present`，凭空多出两条「产物不在磁盘上」的错误 | 与本文件其它用例一致地注入 `isIgnored: () => true`（工具自带的测试注入点），断言目标与 `deepEqual` 原样保留 |

**没有一条是靠放宽断言、跳过、删除或模拟通过解决的**：所有拒绝路径、防逃逸、脱敏、完整性断言都原样保留，
只是「夹具从哪来」从「工作区历史产物」换成了「用例自己造、并且一定会清理掉的临时输入」。

---

## 1.1 附：`P54-6e` 的隔离契约（目录核验 / 完整 LDraw 镜像）

> 这一节更正此前的一处**错误归因**（详见 `out/phase56/engineering/final/e2e-clean/acceptance.md`）。

**事实**：受跟踪的 `catalog/ldraw/verification.json` 在主工作区、源快照、纯净检出副本里**逐字节相同**
（SHA-256 `73712a925ad9b8c1e66da64a0711bb5cb01a94a509e8df3dd9139e0407867002`，
`total=4714 / verified=4714 / missing=0 / results=4714 / hardErrors=0`）。
它**不是**过期产物，也没有被写坏。

此前出现的「372 条 / missing 4342」是**隔离目录缺少完整官方镜像时 `catalog-verify` 的实时重算结果**
（重算写在系统临时副本里，不写仓库根），不是受跟踪产物的状态。
纯净检出之所以缺，是因为 `catalog/ldraw-full/`（602MB 官方全量镜像）**不随仓库分发**。

**契约**（`test/phase54-evidence-snapshot.test.mjs`）：

| 用例 | 前提 | 断言 |
|---|---|---|
| `P54-6e`（正向） | `catalog/ldraw-full/` **存在** | 真实 `catalog-verify` 复算**全部**合并目录件（`verified === total`）、`missing === 0`、`hardErrors === []`、快照 exit 0、正式门禁 `pending`/exit 4、受跟踪 `verification.json` 哈希不变 |
| `P54-6e-slim`（负例） | `catalog/ldraw-full/` **不存在**，且分发的 `catalog/ldraw` 只是子集（按件号解析口径，分发子集能覆盖的件 < 合并目录件数） | 真实生产者返回**失败码**（`catalog-verify` exit 1、快照 step `failed`、整体 exit 1）；fresh 报告的缺失集**逐条可依据**（每个缺失件在分发子集里确实没有对应 `.dat`，每个被复算行确实有）；子集内仍有有效行且**无硬错误**；正式门禁**拒绝**（`release-blocked`/exit 1，不得停在 pending）；受跟踪的 4714 条产物哈希**不变** |

**两条互斥且都登记**：

- 缺镜像 → `P54-6e` **显式登记为跳过并写明原因**（不是静默转走负例），`P54-6e-slim` 实际运行。
- 有镜像 → `P54-6e` 全量正向断言照跑，`P54-6e-slim` **显式登记为跳过并写明原因**。
- 镜像**在位但损坏/不全** → 仍然走正向用例并让它红；**不得**转走负例（负例的前提是「镜像不存在」）。

**不许**：把失败说成通过、跳过真实目录复算、用旧产物代替本次复算、在仓库根直接跑会写
`verification.json` 的命令（`catalog-verify --dir catalog/ldraw` 会无条件写该文件；正式快照工具
内部只写系统临时副本，测试只经由该工具执行）。

证据：`out/phase56/recovery/isolation/p54-6e-verification-artifact-facts.log`、
`p54-6e-with-full-mirror.log`、`p54-6e-without-full-mirror.log`、`p54-6e-slim-mutation-probe.log`。

---

## 2. 隔离契约（硬要求）

1. **不读工作区 `out/` 产物当夹具。** `out/` 被 `.gitignore`，快照也明确排除它；
   任何用例的成败都不许取决于「这台机器上碰巧跑过什么」。
2. **不写工作区 `out/`。** 需要「仓库内的目录」当夹具时，在 `out/` 下建**带唯一名字的测试专属子目录**
   （`__bk-protected-out-<pid>-<随机串>`），用完只删自己那一个；`out/` 本身**永不删除**
   （并发用例可能正指向它，删掉会把别人的 junction 变成悬空链接）。
3. **不依赖仓库被放在哪。** 断言「越界」时用**合成路径**（例如系统临时目录的同级兄弟），
   不要拿「真实仓库根」当越界样例——仓库本身可能在临时目录之下。
4. **临时输入一律放 `os.tmpdir()`，测完即清理**；沙箱目录（checker 副本、发布包）也在临时目录里。
5. **真实生产者构建优先于手搓假包。** 需要一份「真的能通过全部检查」的产物时，
   跑真实生产者（`tools/build-beta.mjs`），不要手搓一个只够骗过断言的最小包。
6. **不许把历史产物复制进临时目录冒充修复。**
7. **缺前置条件的用例要显式登记跳过并写明原因**，并且**另配一条实际运行的严格负例**：
   负例必须自己判定前置条件（不是靠「正例跳过了」推断），必须钉住真实生产者的**失败**语义，
   不得把失败说成通过、不得用旧产物代替本次复算。参见 §1.1（`P54-6e` / `P54-6e-slim`）。

---

## 3. 新增夹具工具

### 3.1 `test/helpers/protected-out-fixture.mjs`

```js
import { createProtectedOutFixture, ancestorLinkKind } from './helpers/protected-out-fixture.mjs';

const protectedOut = createProtectedOutFixture(t, ROOT);   // t = node:test 的 TestContext
// protectedOut.repoOut    → <repo>/out
// protectedOut.nested     → <repo>/out/__bk-protected-out-<唯一名>   （真实目录）
// protectedOut.nestedName → 目录名（拼进 junction 路径）
```

- 用途：防逃逸用例（祖先 junction / symlink 折回仓库）的「受保护真实目录」。
- 清理：`t.after` 里只 `rmdir` 自己建的那一个（非空则保留）；`out/` 本身不动。

### 3.2 `test/helpers/beta-sandbox.mjs`

```js
import { createBetaSandbox } from './helpers/beta-sandbox.mjs';

const sandbox = createBetaSandbox(t, ROOT);   // 内部跑一次真实 build-beta（约 3 分钟）
// sandbox.sandbox → <tmp>/…（沙箱仓库根）
// sandbox.checker → <tmp>/…/tools/check-beta.mjs（原样复制，ROOT 因此指向沙箱）
```

沙箱结构：

```
sandbox/
  tools/check-beta.mjs      ← 从真仓库原样复制（它的「仓库根」由脚本位置决定）
  tools/beta-integrity.mjs
  node_modules              ← 目录联接指回真仓库（只为 pdfjs-dist）
  out/beta/                 ← 真实生产者 tools/build-beta.mjs --isolated-out 的产物
```

于是 `node sandbox/tools/check-beta.mjs --dir out/beta --json`（cwd = sandbox）走的是**货真价实的 CLI 路径**：
同一份代码、同样的检查项，只是「仓库根」是沙箱——展示名必然是 `out/beta`，
而包本身是真实生产者构建出来的（不是手搓的假包）。

**代价**：真实构建要起浏览器渲染，约 170 秒。这是 `npm test` 里唯一需要 Chromium 的新增点
（`npm run test:fast` 的清单不含 `test/phase54-producer-boundary-hardening.test.mjs`，快速入口仍然无需浏览器）。

---

## 4. 复现方式（全新检出、无 `.git`、无 `out/`）

```bash
# 1) 把源码快照复制到仓库外的系统临时目录
TD=$(node -e "const os=require('os'),p=require('path'),f=require('fs');console.log(f.mkdtempSync(p.join(os.tmpdir(),'bk-iso-')))" | tr -d '\r')
node out/phase56/engineering/corrected/copy-to-temp.mjs --src out/phase56/engineering/final/source --dst "$TD"

# 2) 装依赖（离线）
cd "$TD" && npm ci --offline --no-audit --no-fund

# 3) 跑这 8 项（外加同文件里名字相近的关联用例）
node --test --test-concurrency=2 \
  --test-name-pattern='SP-2|P54-9d|P54-9f|P54-9g|P54-13b|P54-13e|P54-15C-f|NEW-3' \
  test/60239-single-pass.test.mjs test/phase40-holdout.test.mjs test/phase53-holdout-run.test.mjs \
  test/phase54-evidence-snapshot.test.mjs test/phase54-producer-boundary-hardening.test.mjs \
  test/phase7-hygiene-and-ceilings.test.mjs
```

修复前：8 项失败；修复后：全部通过（证据见 `out/phase56/recovery/isolation/`）。

---

## 5. 证据

| 文件 | 内容 |
|---|---|
| `out/phase56/recovery/isolation/before-isolated-8.log` | 修复前：隔离副本里 8 项失败的原始 TAP 输出 |
| `out/phase56/recovery/isolation/after-isolated-8.log` | 修复后：隔离副本里同一组用例全绿 |
| `out/phase56/recovery/isolation/after-isolated-full-files.log` | 修复后：6 个受影响测试文件整文件跑完的结果 |
| `out/phase56/recovery/isolation/after-main-repo-8.log` | 修复后：主仓库工作区里同一组用例全绿 |
| `out/phase56/recovery/isolation/after-main-repo-full-files.log` | 修复后：主仓库工作区 6 个受影响测试文件整文件跑完的结果 |
| `out/phase56/recovery/isolation/after2-isolated-full-files.log` | 追加改造后：纯净环境 6 个受影响测试文件整文件复跑（137 通过 / 1 跳过 / 0 失败） |
| `out/phase56/recovery/isolation/after2-main-repo-full-files.log` | 追加改造后：主仓库工作区 6 个受影响测试文件整文件复跑（137 通过 / 1 跳过 / 0 失败） |
| `out/phase56/recovery/isolation/p54-6e-verification-artifact-facts.log` | 事实核对：受跟踪 `verification.json` 是完整 4714 条产物（主库/源快照/纯净副本逐字节相同） |
| `out/phase56/recovery/isolation/p54-6e-with-full-mirror.log` | 有完整镜像环境：正向 `P54-6e` 通过、负例显式跳过 |
| `out/phase56/recovery/isolation/p54-6e-without-full-mirror.log` | 无完整镜像环境：正向显式跳过、负例 `P54-6e-slim` 实际运行并通过 |
| `out/phase56/recovery/isolation/p54-6e-slim-mutation-probe.log` | 负例非空洞性证明：把「失败」断言反转成「通过」后立刻变红 |
| `out/phase56/recovery/isolation/REPORT.md` | 结论：哪些在纯净环境 / 主仓库复现通过 |
