# Phase 30 侧装合页与邻板联合修复

## 后续只读转轴诊断

`--pivot-check` 对规划结果做独立诊断，不参与候选排序、写模或退出码判定。`--max-depth 0` 可直接检查旧结果。以下两种入口的 `pivotCheck` 经深比较完全相同，旧模型和计划报告哈希保持不变。报告路径需未被占用。

```sh
d=out/orca-round2/repair
node tools/plan-repair.mjs "$d/final.brick.json" --max-depth 0 --pivot-check --report "$d/pivot-check/diagnosis.json"
node tools/plan-repair.mjs test/fixtures/astra-mecha/raw/model.brick.json --local-joint-repair --pivot-check --report "$d/pivot-check/replay.json"
```

| 活动组 | 杆端与静叶 | 原枢轴 x → 杆轴 x | 静态角 | 静态跨组边数（原轴 → 对齐） |
|---|---|---|---:|---|
| wing88 | r89 ↔ r66 | −2.2 → −2.4 | +45° | 0 → 1 |
| wing90 | r91 ↔ r67 | −2.2 → −2.4 | −45° | 0 → 1 |
| wing92 | r93 ↔ r70 | +2.2 → +2.4 | −45° | 0 → 1 |
| wing94 | r95 ↔ r71 | +2.2 → +2.4 | +45° | 0 → 1 |

`src/core/repair/pivot-check.js` 从装配态几何吻合且已证互补的固定端与活动端求杆轴。所有偏距用格计算，y 片按 PLATE 换算。诊断副本只对齐已知平行共轴接口的 pivot，保留全部声明、成员、步骤和角度。各组按原轴和对齐轴各采 10 点，其余组保持各自静态角。每点运行 seam/motion 校验并重算变换后接口。原轴在绝对角 20° 样点仍匹配，25° 样点起失扣。对齐轴的 40 个样点均无本组错误，但每个样点都有单点悬臂警告。对齐静态姿态新增 4 条 `cantilever-single-stud`，各为一条无凸点锁止的转动副支撑两件、最长 4 格。`rigidGroups[].fixedEdges` 只计跨到固定件的零件对，不能据此推断独立承载能力。

四组均无声明行程。0° 至静态角只用于抽样，照片无法证明完整行程。存在有效 `range` 时另采完整闭区间，步长至多 5°，默认总预算 512 点，超预算整段标为未检查。离散样点无法证明连续扫掠安全。多刚体机构沿用原声明同步运动，每个刚体单独统计固定边。未知接口、锁、非共轴、失扣、新增问题或单点支撑等均需拒绝。`diagnostic-only` 也不授权改模。

现有 `structure-audit.js` 会对 `mechParts` 排除部分转动副警告。将子组件重分类会掩盖同一承力边的风险。仍缺第二条可验证的承力路径或实测锁止承载证据、真实允许行程和连续间隙证据，未应用枢轴修改。无新模型，沿用上一批六面结果。含独立换位、手工锁、未知齿形、单支撑和完整行程测试的回归共 72 项通过，见 `out/orca-round2/repair/pivot-check/tests.log`。

## 联合修复算法

`--local-joint-repair` 显式开启。默认规划器行为保持不变。算法从穿模对选出有合页特征的零件，查询邻近杆与目录中已知互补的夹，保持安装法向，在面内枚举四个旋转角。用杆中心减去原点夹口位置求平移，再检查有限杆段和实际连接器。未知组合不作为连接。组搜索不复用目标和锚点，先尝试共同覆盖冲突，再试单件。

每块外盖下最多重铺一块无语义引用的普通单层板。取外盖底孔的整数格集合，排除中心半格孔，减去新合页的顶凸点，再用同面积目录板完整覆盖余集。复跑重铺以核对动作，保留 ID、颜色、步骤、活动件、枢轴和角度。人工锁、结构锁和声明成员不能改动。计划记录 `interfaces`、`plates` 和 `autoLockExceptions`。方案必须减少穿模，不得产生新穿模对、逐件错误、警告或合页审计问题。多块阻挡板、无法完整覆盖或需要改动声明的方案保守拒绝。

单次肩部搜索至多 8192 个姿态搜索节点、512 个组合节点，每个目标最多保留 8 个选项，组合最多 8 件，另受族评估和候选数限制。`search` 下的 `localJointRepair.shoulder.rejected` 统计锁、接口、距离、重铺、局部干涉和完整审计拒绝次数，按尝试计数。评估预算针对候选，内部几何检查不等同于候选次数。

## 重放

在仓库根目录运行，输出路径须为新文件。已有结果位于 `out/orca-round2/repair/`。两个计划命令因仍有问题均返回 1。

```sh
m=test/fixtures/astra-mecha/raw/model.brick.json
d=out/orca-round2/repair
node tools/plan-repair.mjs "$m" --report "$d/final-default.json"
node tools/plan-repair.mjs "$m" --local-joint-repair --report "$d/final-joint.json" --out "$d/final.brick.json"
node cli/brickkit.mjs validate "$d/final.brick.json" --photos "$d/input-copy/six.photos.json" --seam-audit --motion-audit
node cli/brickkit.mjs diff "$d/final.brick.json" --photos "$d/input-copy/six.photos.json" --dir "$d/input-copy/photos" --out-dir "$d/candidate-six"
node --test test/general-{planner,planner-cli,hinge-compatibility,hinge-repair,seam}.test.mjs test/phase30-*.test.mjs test/seam-core-parity.test.mjs
```

## 结果与限制

原稿 SHA-256 在运行前后均为 `6341d5097d680b7451ad34c9d5bc5faf16198cd4d7f10ceadfae2ff30e4e6a91`。原稿夹具缺少对应 observations，未执行观察证据交叉检查。实拍使用已有六面清单与掩膜副本。基线诊断见 `diagnose-recheck.log`、`validate-recheck.log`、`base-recheck/report.json`。

| 模式 | 件数 | 步数 | 穿模 | 悬空件 | 通缝 | 全部警告 | 六面 joint |
|---|---:|---:|---:|---:|---:|---:|---:|
| 默认 no-solution | 96 | 0 | 4 | 8 | 8 | 9 | 0.86957 |
| 联合 partial | 96 | 1 | 0 | 8 | 8 | 9 | 0.87006 |

唯一动作换四件静叶、重铺两板，六件均记录自动保护例外。完整校验见 `final-validate.json`。两个视觉结构门禁均通过，候选最低单面 0.84822。`review.png` 中四向翼色分布与顶底展开方向大体一致，翼尖及腿间仍有轮廓差异。六面评测输入 `c3.brick.json` 与最终候选逐字节相同。

**候选不可交付拼装。** 装配态四对接口匹配，静态角下四组原枢轴与杆轴相差 0.2 格，仍有 floating 与 scattered-parts。测试中的独立反事实仅对齐枢轴即可清除悬空，却新增四条单凸点悬臂警告，因此没有采用。未改动任何活动组件来规避审计。独立六件平铺用例可完成双合页和一块邻板的联合修复，覆盖平移换名、未知接口、锁、预算和篡改拒绝。回归 68 项通过，见 `tests-final.log`。
