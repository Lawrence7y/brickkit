# Phase 54 P54-2：测试证据生产者（test evidence producer）

`tools/test-evidence.mjs` 把**一次真实发生的测试运行**变成 `tools/formal-release-check.mjs
--tests-report` 可消费的最小摘要（格式 `brickkit-test-evidence/1`）。它是 tests 门唯一
文档化的证据来源：没有真实运行就没有摘要，失败或输出损坏一律 fail closed。

## 记录的测试命令（测试运行 → 门禁可消费摘要）

```bash
# 单文件 / 多文件：位置参数必须是真实存在的测试文件（相对调用方 cwd 或绝对路径）
node tools/test-evidence.mjs test/core.test.mjs
node tools/test-evidence.mjs --out /tmp/test-evidence.json -- test/core.test.mjs test/diff.test.mjs

# 调用方显式给出的测试命令（按空格分词，shell:false）
node tools/test-evidence.mjs --exec "node --test test/builder.test.mjs"

# CLI 退出码：0=通过，1=失败/损坏（摘要仍产出，ok:false），2=用法错误（未运行、无摘要）
```

## 摘要形状（与 `evaluateTestsGate` 的契约）

```json
{
  "format": "brickkit-test-evidence/1",
  "identityAccepted": false,
  "applied": 0,
  "command": "node --test --test-concurrency=2",
  "files": ["test/core.test.mjs"],
  "exitCode": 0,
  "ok": true,
  "counts": { "pass": 12, "fail": 0, "skip": 1 },
  "error": null,
  "generatedAt": "2026-12-20T09:00:00.000Z"
}
```

- `ok:true` 的充要条件：子进程 exit 0、`node --test` TAP 可解析、`pass > 0`、
  `fail === 0`、`cancelled === 0`，且 `pass + fail + skipped + cancelled + todo === tests`
  （计数自洽：截断/拼接的输出不会被当成一次完整运行）。
- 失败摘要保留解析出的计数与结构化 `error.code`（`tests-failed` / `tests-cancelled` /
  `no-tests-run` / `command-exit-nonzero` / `tap-unparseable` / `tap-count-mismatch` /
  `spawn-error` / `run-timeout`），但 `ok` 恒为 `false`。
- 摘要里**没有** `status` / `verdict` / 分数字段；固定 `identityAccepted:false`、
  `applied:0`。子进程原始 TAP 原样转发到本工具的 stderr 供人排查，不进摘要（可能含路径）。

## 门禁消费

`tools/formal-release-check.mjs --tests-report <file>` → `tests` 门（P54-3 收紧后）：

- **只接受** `format === 'brickkit-test-evidence/1'` 的生产者形状，且内部字段必须自洽：
  `ok:true` 当且仅当 `exitCode === 0 && error === null && counts.fail === 0 && counts.pass > 0`
  （同时要求非空 `command`、非负整数 `exitCode`、`counts.pass/fail/skip` 为非负整数、
  `error` 为 `null` 或 `{code}`）。自相矛盾的摘要 → `tests-report-inconsistent` fail closed；
- 旧的两种手写友好形状（`{ok,counts:{pass,fail}}` / `{ok,passed,failed}`）**不再被接受**：
  它们可以被不运行任何测试地手写出来，P54-3 起一律 fail closed
  （reason: `tests-report-legacy-shape`；此形状无外部消费者，仅存在于 P54-1 同期的未发布测试夹具）；
- 带任何合成/夹具标记（`synthetic`、`evidenceClass:'protocol-fixture'`、`fixture`、
  `realEvidence:false`、`runId` 含 fixture/synthetic 字样）的摘要 → `tests-report-synthetic`
  fail closed；
- 缺摘要 → `pending`（诚实等待）；JSON 损坏 → `failed`；
- `ok:false` 的真实失败摘要 → `tests-report-failed`；只有 skip 没有 pass 的运行到不了
  `passed`（`pass > 0` 是硬条件）。

## 信任边界（P54-3，显式声明，不假装已解决）

门禁核对的是**形状与内部自洽**，不是**出处**：一份完整仿造 `brickkit-test-evidence/1`
形状且内部自洽的手写摘要仍能通过形状核对 —— 这条边界无法在不引入新协议（签名/HMAC
密钥基础设施或可验证的运行回执）的前提下消除，本阶段不做、也不宣称已解决。因此：

- **运行规则（操作约定）**：正式验收报告中的 `--tests-report` 必须由
  `node tools/test-evidence.mjs` 在可信环境里对真实测试运行产出，禁止人工编写或拷贝
  旧报告改数；`generatedAt` + `command` + `files` + `exitCode` 是审计时人工核对出处的最低线索；
- 若需要密码学出处保证，必须另立协议（如带密钥的运行回执），届时门禁再行升级；
  在那之前，门禁的承诺止步于：stub / 合成标记 / 失败 / 损坏 / 旧形状 / 自相矛盾摘要
  全部 fail closed，真实生产者路径畅通。

## 边界（硬要求）

- 默认摘要只写 stdout；只有显式 `--out <file>` 才落盘，且由调用方指定路径——本工具
  **不会**默认写 `out/` 下任何正式证据路径；
- 不静默跑大套件：空选（没有任何测试文件且无 `--exec`）是用法错误（exit 2），不产生摘要；
- 不读取 holdout 真值 / 原图 / ledger；不写 plan/dataset/ledger；不改变任何门槛、rubric、
  holdout、physical、ledger 或 catalog 语义；
- 子进程环境剔除 `NODE_TEST_CONTEXT`：外层 `node --test` 内嵌套调用时，内层 runner 否则会
  误判递归而静默跳过全部文件（表现为空 TAP，被如实判为 `tap-unparseable` fail closed）。

## 覆盖测试

`test/phase54-test-evidence.test.mjs`（node:test，全部离线、临时目录、测后清理）：

- `P54-2a` 真实通过的 `node --test` 运行 → 摘要 `ok:true`，喂给门禁 `tests: passed`，
  整体仍 `pending`/exit 4；
- `P54-2b` 真实失败运行 → `ok:false`/`tests-failed`，门禁 `tests: failed`、整体
  `release-blocked`；
- `P54-2c` 只有 skip 的运行不算通过（`pass>0` 是硬条件）；
- `P54-2d` 非 TAP 损坏输出 → `tap-unparseable` fail closed；
- `P54-2e` TAP 计数不自洽 → `tap-count-mismatch` fail closed；
- `P54-2f` 空选 / 未知参数 → 用法错误 exit 2，无摘要；
- `P54-2g` 手写旧形状与各类合成标记摘要永远不能让 tests 门通过；同时显式钉住「完整仿造
  生产者形状的自洽摘要仍可通过形状核对」这一已知信任边界（见下文）；
- `P54-3a` 生产者形状但内部自相矛盾的摘要（exitCode≠0、带 error、有失败、只有 skip、
  缺 command/exitCode/计数、error 非法、ok:false）全部 fail closed；
- `P54-2h` TAP 汇总行解析 + CLI 退出码与落盘摘要一致（含失败路径落盘 `ok:false`）；
- `P54-2i` 仓库默认 formal 结论仍 `pending` / exit 4 / `identityAccepted:false` / `applied:0`。

## 运行

```bash
node --check tools/test-evidence.mjs
node --test test/phase54-test-evidence.test.mjs
node --test test/phase54-producer-roundtrip.test.mjs test/phase53-release.test.mjs
node tools/formal-release-check.mjs --json   # 仍 pending，exit 4
```
