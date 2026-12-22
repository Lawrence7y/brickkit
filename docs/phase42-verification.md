# 42E：整机照片自动复核对照实验

本页记录 `review-part-hypotheses --auto-targets [--adaptive] [--fine-geometry]` 在本地合成整机样例上的实测表现，供使用者判断该命令目前能做什么、不能做什么。

实验只调用真实 CLI，不传 `--part-id`、不传 `--alternatives`。真值来自隐藏的正确模型；写盘的基线模型只包含故意装错的件号。投影、PNG 和前景掩膜全部由正确模型的解析正交投影生成，**是 synthetic 合成图，不是实拍照片**，不能代表真实光照、纹理、透视、相机误差或人工掩膜误差下的效果。

## 可复现命令

```bash
node --check tools/bench-auto-review.mjs
node --check test/phase42-auto-review-bench.test.mjs
node --test test/phase42-auto-review-bench.test.mjs
node tools/bench-auto-review.mjs            # 完整对照，stdout 是机器可读 JSON
node tools/bench-auto-review.mjs quick      # 测试用的轻量对照
```

`runExperiment({ suite: 'full' | 'quick' })` 是 `tools/bench-auto-review.mjs` 的命名导出。所有照片、掩膜、模型和清单只在 `os.tmpdir()` 新建目录中生成，并在 `finally` 清理；工具不联网、不写回模型或用户目录。

## 实验设置

模型用生产 `createBuilder` 与合并目录构建，按 `STRICT_OPTS` 校验真值模型与错误模型。整机布局为 3035（4×8）底板、两个静止参照 `railW`/`railS`、两个候选位置 `postA`/`postB`；与旧版单目标布局不同。每个样例 8 个正交视角，PNG 与掩膜用 SHA-256 双绑定，掩膜标注为 `synthetic analytic projection from truth model (not real photography)`。

评价分两层：

- CLI 层：自动选中的实例、物理候选数、`evaluated/truncated`、视觉 `support/regress/verdict/netPixels`、排名决策、补拍、`applied/identityAccepted`。
- 独立核对层：把 CLI 候选中每个 `after` 完整重放到基线克隆上，调用生产 `recompute` 与 `STRICT_OPTS validate`，再用生产 `partConnectors`/`connectorPairMatches` 生成真实接触对与端点；位姿差异和连接差异分别报告。候选不会被挪到预设“正确位置”后再计分；不可回放或校验失败时 `physicalGain=null`，不给正增益。

## 两版结果

### 版本 A：旧评测器 + 固定 8 精细候选上限（保留作对照）

这一版的 CLI 输出与 delta 数值仍有参考价值，但独立物理增益算法会按件号把候选重新放到预设位置，可能高估；因此版本 A 的 `physicalGain` 已弃用，不再作为正确性依据。当时 42A 的**精细投影候选预算**固定为 8，超出 8 的候选由 42B 报 `candidates-truncated` 与 `available:false`；表内“候选/evaluated”是 CLI 物理候选数，不应与精细预算的 8 混为一谈。

| 场景 | 模式 | 自动选中 / 应为 | 候选 / evaluated / truncated | 真值名次 | 决策 | fine 预算 | 真值 delta / 最大 delta |
|---|---|---|---|---|---|---|---|
| brickPlateB（砖→板误装） | default | postB / postB | 8 / 8 / true | 1 | ambiguous | 未启用 | — |
| brickPlateB | adaptiveFine | postB / postB | 12 / 12 / true | 1 | ambiguous | 精细 rows=8，available:false，candidates-truncated | 2399 / 2399 |
| plateBrickA（板→砖误装） | default | postA / postA | 7 / 7 / true | 1 | ambiguous | 未启用 | — |
| plateBrickA | adaptiveFine | postA / postA | 11 / 11 / true | 1 | ambiguous | 精细 rows=8，available:false，candidates-truncated | 1976 / 1976 |
| curvedB（弧顶砖误装） | default | postB / postB | 8 / 8 / true | 3 | ambiguous | 未启用 | — |
| curvedB | adaptiveFine | postB / postB | 12 / 12 / true | 3 | ambiguous | 精细 rows=8，available:false，candidates-truncated | 2316 / 2399 |
| correctBaseline | default/adaptiveFine | [] / [] | 0 / 0 / false | 无 | insufficient | adaptiveFine skipped | — |
| lockedNegative | default/adaptiveFine | [] / postB | 0 / 0 / false | 无 | insufficient | adaptiveFine skipped | — |
| slopeB | default/adaptiveFine | [] / postB | 0 / 0 / false | 无 | insufficient | adaptiveFine skipped | — |

### 版本 B：完整 after 回放 + 动态 8..16 精细候选上限（当前）

当前 42A 已按小模型（≤16 实例且 ≤12 已登记视角）在双开关开启时把精细候选预算扩展为实际候选数，范围 8..16，硬上界 16；本实验从 CLI 的 `fine.budget.maxCandidates` / `stats.stages.fineGeometry.budget` 读取上限，而不是在工具里硬编码。未覆盖候选会要求真实 `candidates-truncated` 标记；本轮有候选场景的预算已覆盖全部候选，所以没有未标记缺口。

| 场景 | 模式 | 自动选中 / 应为 | 候选 / evaluated / truncated | 真值名次（support / regress / netPixels） | 独立回放核对 | 决策 | fine 预算与结果 |
|---|---|---|---|---|---|---|---|
| brickPlateB | default | postB / postB | 8 / 8 / true | 1（3 / 0 / 2746） | replay=true，位姿差 0，连接差 0，gain=1 | ambiguous，bestId=null，补拍 3 | 未启用 |
| brickPlateB | adaptiveFine | postB / postB | 12 / 12 / true | 1（3 / 0 / 2746） | replay=true，位姿差 0，连接差 0，gain=1 | ambiguous，bestId=null，补拍 3 | cap=12，expanded=true，rows=12，available=true，truth delta=2399，max=2399 |
| plateBrickA | default | postA / postA | 7 / 7 / true | 1（2 / 0 / 1976） | replay=true，位姿差 0，连接差 0，gain=1 | ambiguous，bestId=null，补拍 3 | 未启用 |
| plateBrickA | adaptiveFine | postA / postA | 11 / 11 / true | 1（2 / 0 / 1976） | replay=true，位姿差 0，连接差 0，gain=1 | ambiguous，bestId=null，补拍 3 | cap=11，expanded=true，rows=11，available=true，truth delta=1976，max=1976 |
| curvedB | default | postB / postB | 8 / 8 / true | 3（3 / 0 / 2746） | replay=true，位姿差 0，连接差 0，gain=1 | ambiguous，bestId=null，补拍 3 | 未启用 |
| curvedB | adaptiveFine | postB / postB | 12 / 12 / true | 3（3 / 0 / 2746） | replay=true，位姿差 0，连接差 0，gain=1 | ambiguous，bestId=null，补拍 3 | cap=12，expanded=true，rows=12，available=true，truth delta=2316，max=2399 |
| correctBaseline | default/adaptiveFine | [] / [] | 0 / 0 / false | 无 | 无候选 | insufficient | adaptiveFine cap=8，skipped=true，rows=0 |
| lockedNegative | default/adaptiveFine | [] / postB | 0 / 0 / false | 无 | 无候选 | insufficient，`target-locked` / `all-suspects-locked` | adaptiveFine cap=8，skipped=true，rows=0 |
| slopeB | default/adaptiveFine | [] / postB | 0 / 0 / false | 无 | 无候选 | insufficient，`no-suspects` | adaptiveFine cap=8，skipped=true，rows=0 |

两版共同结论没有变化：三个可定位误装场景中真值件号/位姿/接口都入榜，但物理候选空间仍 `truncated:true`，CLI 给出 `ambiguous`、`bestId:null`；没有唯一建议、没有实际写回（`applied:0`、`identityAccepted:false`）。表内“第 1 名”是 CLI 稳定排序位置；出现同分并列时它不代表唯一胜出。入榜、排名靠前或精细 delta 较大都不等于身份确认，也不等于已恢复。

## 正确件号但位置/扣位错误的负例

每个有误装的样例都额外构造两种回放负例，不写盘、不进入 CLI 排名：

- `POSE-AT-*`：件号改成真值，但去掉声明扣合、把 `at` 平移一格。
- `POSE-SNAP-*`：件号改成真值，但把 `snap.stud` 改成相邻扣位，并用真实 `recompute` 得到对应 `at` 后再回放。

本轮 8 个负例全部可回放且 `STRICT_OPTS validate` 通过，但都报告 1 个位姿差异、2 条真实连接端点差异，`physicalGain=0`、`connectionGain=0`、`matchesTruth=false`。`pose-negative-false-gain` 计数为 0。这排除了“只换对件号、位置或扣位仍错也被算作恢复”的假阳性。

## 仍未成功的场景与限制

1. `slopeB`（3298 斜坡换成 3004 砖）两种模式都没有自动定位，停在 `no-suspects`，没有进入物理求解；斜坡样例未改动，失败结果保留。
2. `curvedB`（37352 弧顶砖）虽定位到实例并入榜第 3，但前两名是轮廓等价候选；精细证据的真值 `delta=2316` 仍低于最大 `delta=2399`，且物理排名没有因此提升，不能据此确认曲面件身份。
3. 全部场景与两种模式的合计统计有 42 条非真值但视觉 `improved` 的候选记录（不是每个正例各有 42 条），说明轮廓改善只代表解释照片掩膜，不代表真实件号唯一。
4. 精细预算本轮观测到 8、11、12，硬上界 16；`fine-budget-invalid` 与 `fine-uncovered-unmarked` 均为 0。预算扩大只影响附加参考证据，不改变物理门禁或排名结论。
5. 所有 PNG 与掩膜均为合成投影。该实验只能验证本地几何/扣合管线，不能证明真实拍摄条件下的识别效果。
