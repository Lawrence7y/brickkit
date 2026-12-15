# Phase 30：局部等价合并修复

## 目标与范围

`plan-repair` 新增显式选项 `--local-joint-repair`（库选项 `localJointRepair: true`），包含两种有限动作：

1. 两颗同零件号、颜色、步序、方向和整数落位的普通砖/板完全重合时，按完全相同的实体盒与连接器证据等价合并为一颗，保留一个原 ID。
2. 两颗同色、同步序、同高度、`up: '+y'` 的普通矩形砖/板部分重叠时，在其原二维占用格位并集中枚举恰好两块目录矩形的无交叠精确铺法。两个原 ID 都保留，只改对应 part/at/rot。

两种动作都保留实体并集、凸点/底孔点集和与局部两件之外各零件的真实连接点集合；后者由连接器匹配逐点复核。任何动作都不新增零件 ID，也不修改外部模型字段。候选不得带外部 ID 引用，也不得带模块、机关、子组件、姿势、挂载或其它未支持的实例语义。特殊接口件、不同步序/颜色、不同高度、非直立部分重叠及无法由恰好两块普通矩形铺满的形状均拒绝。

## 锁与校验

- 默认不开启该动作；普通规划的候选生成、自动保护和删除策略保持原行为。
- 显式模式可以在几何等价证明成立时处理该候选涉及的自动可见/不确定保护锁，以及精确重复合并里的 `non-upright` 几何冻结。部分重叠重铺只支持直立件。报告在步骤的 `geometryFreezeReasons` 和 `autoLockExceptions` 中列出可证明的冻结例外与实际自动锁例外 ID。
- 手工锁、`allowFloat`、结构锁、姿势/SNOT/挂载父件冻结、机关成员、子组件成员及外部引用都不能例外；候选生成与最终候选门禁各自复核。
- 每个候选先复核局部格位并集、连接器点集和外部扣合，再通过规划器原有的完整 `validate`、机关兼容审计、逐件问题键和新增问题门禁。任何新问题或未减少穿模都拒绝。
- 族内评估使用原 `maxFamilyEvaluations` 总预算，并在可见件预算中固定预留至多 `candidatesPerFamily` 次；每个局部 overlap 的平面铺法限定并集不超过 256 格、最多 4096 个确定性搜索节点。`maxCandidates: 0` 直接返回 0 候选、0 次评估，不做模型诊断或候选搜索。规划输入只读，CLI 默认只打印报告，写模型仍须显式指定新的 `--out` 路径。

## 使用与报告

```powershell
node tools/plan-repair.mjs model.brick.json --local-joint-repair --json
node tools/plan-repair.mjs model.brick.json --local-joint-repair --out out/fixed.brick.json --report out/plan.json
```

启用时 `policy.localJointRepair` 为 `true`；`search.familyDiagnostics[].families[]` 中的 `visible.localJointRepair` 记录扫描对数、铺法搜索节点、候选数、保护拒绝、不兼容拒绝和预算截断。步骤的 `localJointRepair.action` 可为 `equivalent-coalescence` 或 `two-piece-retile`。第一种会如实降低保留率；第二种保留两个 ID 与零件总数。

此能力不代表通用规划器能修复所有穿模，也不覆盖通缝重铺。Astra 原稿的 `30383/3020` 穿模组合含 `30383` 铰链件（目录 `kind: hinge`、`needsManualBoxes`），不满足普通矩形白名单；`22885` 通缝周边则是 SNOT 特殊件。本轮只读对照如实保留这些阻塞，不用专用重放替代通用规划器。

## Astra 96 件原稿对照

本轮按默认策略和 `--local-joint-repair` 各运行一次，只写报告、不写模型。两种模式均为 `no-solution / locks-block-all`，保留 96/96，剩余 5 errors / 9 warnings。默认族内预算用了 4/128；显式模式用了 8/128，其中局部扫描了 4 对碰撞、生成 0 个候选，4 对均因 `30383` 铰链件带 `needsManualBoxes`、不满足普通矩形白名单而拒绝，未截断。输入 SHA-256 前后相同，报告不包含模型。详情见 `out/orca-phase30/comparison.md` 与两份 JSON 报告。

## 回归

```powershell
node --test test/general-planner.test.mjs test/general-planner-cli.test.mjs test/general-seam.test.mjs test/phase30-local-joint-repair.test.mjs
```

本轮结果为 49 tests、49 passed、0 failed；五个相关源/测试文件 `node --check` 通过，`git diff --check` 无输出。

