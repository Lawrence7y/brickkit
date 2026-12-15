# 通用合页接口族审计与候选求解

`connectorPairMatches` 继续执行原有位置、轴线和抽象类型检查。接口族层只对有明确零件身份与目录接口声明的几何作进一步判断；缺少家族证据时返回未知并保留普通杆夹规则，不把同轴当成实物兼容证明。零件归属通过内部 `WeakMap` 关联，不向 `partConnectors()` 返回值增加字段。

## 当前可证明的范围

- 本机精选目录将 `44301` 标为棘轮合页单指端、`44302` 标为双指端；官方 LDraw `44301a.dat`、`44302a.dat` 名称与几何注释相符。本实现只将两种已知轮廓视为互补。目录抽象杆/夹的成功仍不证明实物齿形、材料弹性或装配间隙。
- `4081b` 在精选目录中是 light clip，但本机扩展 LDraw 数据未给它可靠夹口特征；与 `44302` 对齐时报告未知，并且不会计作已完成连接。此处没有足够证据进一步声称两件物理上必不兼容。
- 其余普通 clip/bar 和未知数据沿用既有几何规则。错误轴线依旧拒绝；SNOT 与 bar/clip 不属于可配类型。

## API 与 CLI

```js
auditHingeCompatibility(model, catalog)
proposeHingeRepairs(model, catalog, { lockedIds, maxCandidates, maxEvaluations })
```

审计扫描全模型杆/夹对，包含机构动叶与组外静叶、subassembly 成员、未声明机构的接口；普通杆夹不会触发家族告警。求解器可以在证据足够时把未知活动叶换成目录中互补的已知叶型，再选择活动叶方向、离散朝向与平移，用真实杆轴和有限 `span` 拟合夹口，并同步更新声明的 `pivot` / `axis`。它保持已有 `range`、`angle`、subassembly `restAngle`、锁定零件和其他零件；未知棘轮组合不会被规划成已验证连接。每个非空候选须通过完整 `validate(..., { seamAudit: true, motionAudit: true })` 且零 errors、相对输入无新增 warnings，并且接口审计无新增问题。

`maxCandidates` 与 `maxEvaluations` 必须为有限正整数；负数、`0`、`NaN`、小数和无穷值会抛 `RangeError`，避免静默空操作。预算覆盖端口、配对与姿态评估；耗尽会在 `truncated` / `diagnostics` 明示。没有足够接口数据或无安全改动时返回空 candidates 与具体诊断，不会伪造候选。

```powershell
node tools/repair-hinge.mjs --model examples/model.brick.json --out out/orca-general/t2/report.json
```

本地官方几何检查仅支持接口族推断。没有实际拼装证据，因此不声称任何组合已实拼或物理验收。
