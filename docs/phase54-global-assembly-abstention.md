# Phase 54 P54-5：全局装配求解器（P51C）在合成控制上的诚实弃权

本文记录 `tools/bench-global-assembly.mjs`（P51E 合成控制基准）在 `--suite quick` 下
对五个既有场景的实测行为，并把这一行为锁定为回归事实。

## 实测事实（2026-12-20）

命令：

```bash
node tools/bench-global-assembly.mjs --suite quick
```

`SUITES.quick` 的五个场景 —— `ambiguousAbstain`、`noChange`、`technicLegal`、
`translationBom`、`wrongConnection` —— 全部得到：

| 字段 | 观测值 |
|---|---|
| `decision` | `ambiguous` |
| `abstention.abstained` | `true` |
| `abstention.bestId` | `null` |
| `abstention.truncated` | `true` |
| `abstention.expectedAbstention` | 仅 `ambiguousAbstain` 为 `true`，其余四个为 `false`（仍弃权） |
| `cli.truncated` / `cli.hypothesesCount` | `true` / 16（有界） |
| `safety.identityAccepted` / `safety.applied` | `false` / `0` |
| `safety.pathLeaks` | `[]` |
| `summary.abstentionCases` / `failedCases` | `5` / `0` |

没有任何场景给出唯一 `review-candidate`；整份报告不含
`review-candidate`、`blind-test-passed`、`formal-accepted`、`release-ready` 字样。
`summary` 里的 `meanProposedPartF1: 1`、`meanProposedPositionAccuracy: 0.82`、
`meanProposedConnectionF1: 0` 是合成控制上的**协议观测值**，不是真实照片准确率。

## 如何解读

- **这是协议安全 + 弃权结果，不是准确率。** 求解器的「唯一建议条件」要求独立视角组
  支持票、无截断、无冲突、对第二名的 margin 等（见 `docs/phase51-global-assembly.md`）。
  当前五个合成控制在证据门/栅格预算下无法同时满足这些条件，于是如实返回
  `ambiguous` 与 `truncated:true`，不猜、不强行给推荐。这是**正确的 fail-closed 行为**。
- **它不能当作正式证据。** 合成控制不是 holdout，也不是实物复拼；把这份报告喂给
  `tools/formal-release-check.mjs` 不会让任何正式门变绿（`bench-passed` 仍 `failed`，
  `synthetic` 类报告一律 blocked）。正式门禁与 holdout / 实物证据必须分开看。
- **不要为了「看起来有结果」而改它。** 不要强制推荐、不要去掉截断、不要把
  `ambiguous` 包装成通过或失败精度；也不要把这里的合成分数当实拍准确率宣传。

## 回归锁定

`test/phase54-global-assembly-abstention.test.mjs` 跑一次真实 producer（`--suite quick`，
临时目录自清理），断言五个场景的上述 decision 字段、`identityAccepted:false`、`applied:0`、
有界输出、无路径泄漏，以及该报告不能让正式门禁 `release-ready`。

## 运行

```bash
node --check test/phase54-global-assembly-abstention.test.mjs
node --test test/phase54-global-assembly-abstention.test.mjs
node tools/formal-release-check.mjs --json   # 仍 pending，exit 4
```

## 边界

只读；不写 `out/`，不写 holdout/ledger/physical，不修改阈值或求解器语义。
