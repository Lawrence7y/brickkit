# 通用竖直通缝候选

`src/core/repair/seam.js` 为多步规划器提供同步、确定性的接缝修复候选。它从
`validate(..., { seamAudit: true, motionAudit: true })` 找到真实的
`vertical-through-seam` 区间，并通过共享 `seam-core` 结构化读取轴、平面、高度与相关零件。
规划器独立搜索通缝本体相邻砖层，以及 `finding.parts` 以外、与通缝端点上下 1 片相邻且有
实际横向重叠的直立矩形件。两块相邻、等高、同色、同步序、同模块的普通满格矩形砖执行有界
精确铺排；可用一块整砖替换，也可重铺成最多四块不同方向的砖/板。候选保持原占地，至少一块
真实跨过接缝；不靠删掉墙段降低告警。所有候选仍经过完整 `validate`。

## API

```js
import { proposeSeamRepairs } from '../src/core/repair/seam.js';

const result = proposeSeamRepairs(model, catalog, {
  lockedIds: ['wall-piece-7'],
  maxCandidates: 5,
  maxEvaluations: 64,
  maxExternalExpansion: 0,
});
// { candidates: [{ model, changes, reason }], evaluations, truncated, diagnostics }
```

`lockedIds` 中的零件不移动、不换件、不删除。候选保持颜色、step、module 和可保留的零件 ID；
仅当被移除的 ID 无引用时才允许移除。普通件若有 `rootAt`，必须与原 `at` 相同，重铺时两者
一起更新。候选不接受扣合/安装引用、机制引用、空洞件、额外接口、特殊碰撞盒、非满格外形或
不一致的 step/module/实例语义。每个候选都必须减少通缝数，且 `validate` 不得新增错误或其他
结构 warning。

矩形件通过目录字段白名单及实际包围盒共同筛选，不会仅凭 `kind`/`size` 推断普通几何。
白名单分两条路径，语义刻意不同：

- **精选目录**（`catalog/parts.json`）：砖/板定义没有额外字段，照旧通过——历史行为逐字保持。
- **合并目录**（精选 + LDraw 实测 `catalog/parts-ldraw.json`）：普通砖/板会多一个数值 `studs`
  （`3001`=8、`3022`=4、`3004`=2…）。本族**只放行可证满格**的数值 `studs`：
  `studs === size[0]*size[1]`，且用 `partConnectors` 在原点姿态实算的连接器必须铺满整张顶面网格
  （每个凸点带 `top-i,k` 标签、覆盖全部整数格）、**只有** `antistud` 底孔、`partBoxes` 只有一个
  实体盒且长宽高与 `size/h` 完全相等。任何一条不满足立刻拒绝。
  两条路径都额外要求 `category` 为 `brick`/`plate`：`2429c01`「Hinge Plate 1×4 Swivel Complete」
  的 `kind` 就是 `plate`、字段也只有简单键，但分类是 `hinge`——目录不记录它的旋转接口，只能靠
  分类把它挡在普通件集合外。

特殊接口保护没有放宽：`studs` 少于/多于面积、非数值（字符串）、以及仍带侧凸点/夹/杆/孔/空洞/
额外碰撞盒/实测缺格（`studCells`）、`kind: "snot"` 等特殊接口的件一律继续拒绝。因此合并目录不再
让整族失效（`test/general-seam.test.mjs` 的「合并 LDraw 目录」用例），而 `22885`（SNOT 1×2 侧凸点砖）
这类件仍然是“不可重铺”的一部分。判据本体导出为 `isPlainRectangleDefinition(def)`，可直接对整份
目录做核对（同一用例逐件校验“放行清单 = 实测满格清单”）。

规划器（`src/core/repair/planner.js`）把 `maxExternalExpansion` 作为**显式可选参数**传给本模块，
并写进报告的 `policy.seam.maxExternalExpansion`（默认 0）：CLI 是
`node tools/plan-repair.mjs model.brick.json --max-external-expansion 1`。
默认 `maxExternalExpansion: 0` 不移动端点层轮廓；需要时可显式设为 `1`，允许换成相同高度、
同横向跨度、轴向多一格的普通砖/板，并通过完整物理校验确认支撑。该外扩选项最大只能为一格，
且 CLI 同名参数也默认为 0。搜索不跨多个课程。无法由该局部重铺
消除的通缝会以 `diagnostics.status: "no-safe-candidate"` 返回；达到搜索或评估上限时
`truncated: true`，不能将预算不足解释为无解。预算参数必须为非负整数。

## CLI

默认只输出报告，不写文件：

```powershell
node tools/repair-seam.mjs examples/model.brick.json --pretty
node tools/repair-seam.mjs examples/model.brick.json --lock p12,p13 --max-evaluations 32
node tools/repair-seam.mjs examples/model.brick.json --max-external-expansion 1
node tools/repair-seam.mjs examples/model.brick.json --out out/model.seam-fixed.brick.json --include-models
```

`--out` 明确写出排序第一的候选，且拒绝覆盖输入模型。无候选时退出码为 1，参数或输入
错误为 2，找到候选为 0。

## 局限

不自动跨多个课程联合重铺、不改步序，也不生成需要新支撑件的结构。旧模型已有的错误和其他
warning 会按问题键做多重集比较；已有问题可保留，但候选不能增加其数量。人工仍应结合原始
设计意图检查候选。

合并目录的放行是保守的：只有「可证满格」的数值 `studs` 才进入普通件集合；没有实测
`studs` 字段的件（如 `3023`、`2429c01`）走的是精选口径原路径，不因为目录升级而改变判定。
若将来 LDraw 实测给出更细的字段（`studCells`、`boxes`、`sideFaces`…），它们不在白名单里，
仍会被拒绝——需要新增接口证据时请显式扩展白名单并同步测试。
