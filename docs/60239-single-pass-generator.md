# 60239 单次独立周期 · 说明书驱动生成器（gen-60239-manual-v2）

> 交付范围：`scripts/gen-60239-manual-v2.mjs`（新增）、`src/core/interface-contract.js`（新增通用约束层）、
> `test/interface-contract.test.mjs`（10 条）、`test/60239-manual-generator.test.mjs`（17 条）。
> 同时修正 `tools/60239-single-pass-evaluate.mjs` 的 booklet 姿态探测误判与 `test/60239-single-pass.test.mjs` 的 SP-11 期望。
>
> **未执行**（按任务书）：完整 60239 生成器整机运行、world.run、render、viewer、booklet、export-ldraw、diff、
> 全量 `node --test`、preflight 四段、任何 reservation / freeze。
> 本文所有数字都来自本会话的**组件级**实跑；没有任何「整机复原完成」的断言。

---

## 1. 交付物

| 文件 | 行数 | 角色 |
|---|---|---|
| `scripts/gen-60239-manual-v2.mjs` | 1214 | 生成器：只读 constraints + BOM + 目录，按 45 步计划落位，写 `--out` / `--trace-out` |
| `src/core/interface-contract.js` | 445 | 通用严格接口层：点名父件 + 显式接口 kind + 按父件复算扣合 + 区域/包络过滤 + 去重/姿态诊断 |
| `test/interface-contract.test.mjs` | 222 | 10 条最小反例（含「裸 builder 会放过、本层必须拒绝」的对照） |
| `test/60239-manual-generator.test.mjs` | 349 | 17 条组件级测试（throughStep 局部建造，绝不整机） |

## 2. 生成器契约（与 runner 逐字对齐）

```bash
node scripts/gen-60239-manual-v2.mjs \
  --out        out/60239-single-pass-v2/run-<unique>/model.brick.json \
  --trace-out  out/60239-single-pass-v2/run-<unique>/build-trace.json \
  --constraints examples/60239.manual-constraints.v2.json
```

- 只接受这三个参数；未知参数 → stdout `{ok:false, code:'bad-args'}`，退出码 2。
- **stdout 只有一个机器 JSON**；人类可读进度写 stderr（`[60239-gen] ...`）。
- 退出码：0 = 全部自检通过；1 = 已生成但存在 blocker（部分模型仍会落盘）。
- 失败时**仍然写** `--out`（`meta.incomplete: true`）与 `--trace-out`（`incomplete: true`），保留最大诊断量。
- 不写 `examples/60239*.brick.json`、不碰旧 `out/60239-*`、不碰 reservation、不 freeze、不 commit。

### 2.1 静态禁读扫描（本会话实跑）

```bash
node --input-type=module -e "import fs from 'node:fs'; import { scanGeneratorSource } from './tools/60239-single-pass-evaluate.mjs';
console.log(scanGeneratorSource(fs.readFileSync('scripts/gen-60239-manual-v2.mjs','utf8')))"
# → {"forbiddenImportHits":[],"forbiddenInputHits":[]}
```

## 3. 三条硬纪律如何落地

### 3.1 不手写悬空坐标

| 情形 | 做法 | 位置 |
|---|---|---|
| 基座底盘 | 唯一车体显式整数 `at: [0,0,0]` | `buildPlanSteps` Step 1 |
| 车外路锥 | 显式 `at: [13/15, 0, 0]`（y=0 地面，车外道具，`accessory: true`） | `placeCones` |
| 其余全部 | `snapPart` 由 `findCandidates` 候选计算 | `interface-contract.applyStrictPlacement` |
| 人仔搁置 | `contact-solver.solveRestContacts` 反解 `at.y = 承重顶面 − 盒底`，坐标来自求解器输出 | `placeMinifig` |

### 3.2 不做全局最近目标搜索

每个落位都带 `parent` / `parents[]` + `requireStudKinds` / `requireReceptorKinds`（或显式 `anyInterface:true`）。
`anchor` 只在同一父件、同一接口的候选之间做局部定向（`anchorRadius`）。**没有任何一处**按全模型距离选件：
`findStrictPlacements` 只把契约里点名的 `parentParts` 传给 builder。

兜底阶梯（`place()` 内）依次是：原契约 → 去掉 region/anchor 的同契约 → minEngaged 降到 2 →
同父件 + 显式 `anyInterface`（≥2 点）→ 计划里显式列出的 `carriers` ∪ `chassis`。
**每一档都保留**：点名父件、≥2 点真实扣合（轴向接口除外）、车体包络 `CAR_BOUNDS`。

### 3.3 多点扣合按**点名父件**复算

`expectedEngagementOnParent()` 只对 `chassis.on` 这一件数配对，且额外认 `rim↔tyre` 轴向配合
（`core.partsConnected` 的同一口径，`src/core/core.js:1783`）。这绕开了 builder 的两处宽松：

| builder 现状 | 证据 | 本层对策 |
|---|---|---|
| `minEngagedConnectors` 对**全部已有零件**累加（`src/core/builder.js:1169-1188`） | 实跑：单凸点锥上的 3023b 在裸 builder 里 `ok:true`，但点名父件只有 1 对 | 逐候选复算后剔除（IC-3/IC-4） |
| 显式 `on+stud+receptor` 分支不读 minEngaged/require*（`src/core/builder.js:911-930`） | 实跑：同一参数 `findCandidates` 0 候选、`tryAdd` 仍成功 | 落位后复算，不足即返回 `engagement-verification-failed`（IC-4） |

## 4. BOM 决策（openQuestions 消解）

| id | 决策 | 依据 |
|---|---|---|
| `whitePlateIdentity` | Step19 记 **85984 白 ×2**（不是 3023b） | 600dpi 裁切：p17 Step19 图标带可见斜切下缘；BOM 恰好有 85984 c15 ×2 且 45 步图例对它的使用次数为 0 |
| `frontBumperLift` | Step30 前杠 87609 下方垫 **3023b 白 ×2** | p23 Step30 白框总成显示抬高台阶（与 p16/17 后杠同构）；BOM 3023b 白 6 件才闭合 |
| `duplicateJumper` | 只生成 **2×34103**（Step23） | p19/p23 同一图标；BOM 只有 2 件 |
| `plateAtBothEnds` | 只生成车尾 **2431 c15 ×1** | BOM 只有 1 件白 1×4；车头 PN60239 作贴纸图案，不占零件 |

算术闭合（`test/60239-manual-generator.test.mjs` GM-5 实跑）：图例 89 → 3023b|15 减 2、85984|15 加 2
（身份替换、总数不变）→ 3023b|15 再加 2（前杠补桩）→ **91**，且逐 (件号,颜色) 与 BOM 差集为空。

## 5. 组件级实跑结果（throughStep 局部建造）

`makeEngine({ throughStep: N })` 是**测试专用**哨兵（CLI 从不传它）；它让局部断言能在不产出整机的前提下覆盖真实接口。

| throughStep | 零件 | validate（三旗标） |
|---|---|---|
| 8 | 14 | `ok:true`，0 error / 0 warning |
| 13 | 19 | `ok:true`，0 / 0 |

整条计划（throughStep 45）当前的**如实**读数：

```
parts 53 / steps 30 / trace 83 / placed 53 / failed 30
failuresByStep: 7:22889 12:3010 13:3666 14:50745×4 22:32059 25:47456+3069b
                26:60477×2 28:4162 30:3023b×2 33:54200 40:2420×2 41:27263×2
                42:29119×2+29120×2 43:98281 44:2431 45:11208+11209（前后各一轴）
BOM: pass=false，missing 30 条（3023b|15 4/6、4162|15 1/2、3010|1 1/2、3666|1 1/2、
     22889|1 1/2、50745|15 0/4、29119/29120/27263/60477/2420/98281 均 0、人仔 4 件 0、轮胎 2/4 …）
轮件：executed=true，grounded 2（后轴两条胎），nested 2（轮辋），chassisY −1.5（93273 前脸坡板）
      → chassisDrags=true ⇒ 不能宣称四轮共面
```

这些都是**在当前目录接口下真实拿不到**的落位，不是被脚本「跳过」的：

- `50745`（轮拱）：`30414`/`52107` 的侧凸点朝 `+z`，而 `50745` 的受体朝 `-y`（up=`+y`）——方向不匹配；
  up=`+z` 时受体位置落在 [1.5,3.75,0.8]，与侧凸点 [4.5,2.25,4] 相距 2 格以上。`builder` 侧 317 个候选全 `collision`。
- `32059`（4×6 26° 斜板）：座舱地板剩余凸点只有 4 颗，且大面积与已落位的侧围/沙色砖重叠（320 collision）。
- `98281`（车顶 4×6）：同因（2560 collision）；车顶没落成 ⇒ 人仔入舱的 `roof-missing` 是**前置缺失**，不是「已入舱」。
- `11208/11209`：前轴两块轮轴砖只落成 1 块（`x0..3` 段的下表面受体只有 y=1.5 那 8 颗，被 `3002`/`3710` 占掉后无位），
  故 4 组轮位只落 2 组。

## 6. trace 契约

`build-trace.json` 每条：

```jsonc
{
  "step": 19, "page": 17, "pagePng": "page-17.png", "pageSha256": "<64 hex>",
  "part": "85984", "color": 15, "label": "白色 1×2 斜面（左）",
  "level": "INFERENCE", "source": "decisions.whitePlateIdentity：…",
  "requested": { "parents": ["rearBumper"], "requireStudKinds": ["top"], "minEngaged": 2, … },
  "attempts": [ { "contract": {...}, "ok": false, "code": "no-valid-interface",
                  "candidateCount": 0, "rejected": { "engagement": …, "bounds": …,
                  "builder": { "collision": 1280, "intrusion": 6 } } } ],
  "status": "placed",                 // 或 "failed"
  "actual": { "id": "tailHouseL", "at": [8,7,1], "rot": 0, "up": "+y",
              "parent": "rearBumper", "stud": 3, "receptor": 0,
              "engagedOnParent": 2, "pinsAxis": null }
}
```

- `FACT` / `INFERENCE` / `UNKNOWN` 逐条写在 `level` + `source`；`UNKNOWN` 的条目（如 2432、29119/20、50745 后两件）
  即使落成也不升级为 FACT。
- `rejected.builder` 保留 builder 自己的淘汰明细（collision / intrusion / engagement），
  这样「0 候选」能区分「接口不存在」与「接口存在但全撞件」。
- `poseAmbiguity` 段：同一 (件号,颜色) 若出现多于一种姿态且接口不同 → `ambiguous:true`。
  当前计划人仔链是 `stand`（未落成），没有跨姿态同件号，因此该段为空。

## 7. 人仔入舱（要求，不是可选项）

`placeMinifig()` 的判据链（全部真实几何，不靠 `accessory` 标签）：

1. 车顶必须在模型里（否则 `roof-missing`，并带 `measured.roofPresent:false`）。
2. 承重面 = 车顶足迹内所有非人仔件的**真实盒顶面**；障碍 = 全车（含关闭车顶）。
3. `solveRestContacts`（组件模式：73200 `seated-v1` + 76382 + 3626b + 11303，offset 0/6/(1,12,1)/(1,15,1)）
   在 `containment`（车顶足迹）内枚举，`clearance.roofIds` 强制车顶在障碍里。
4. 序列化 `restSupports`（`minContact 0.25`）→ `b.tryAdd(73200, …, {pose:'seated-v1', allowFloat:true})`。
5. 链内三件用 `minifig` 榫↔榫眼（`76382→73200`、`3626b→76382`）与 `top→minifig socket`（`11303`）。
6. **独立几何门** `minifigInCabin()`：链足迹 ⊆ 车顶足迹，且 `chainTop ≤ 车顶底面`。

本会话实测：车顶本身没落成，所以返回 `roof-missing`（`measured.roofPresent:false`）。
**没有**把人仔摆到车外充数（`E.b.getPart('minifig') === null`，见 GM-13）。

## 8. 轮件共面（真实圆柱口径）

`wheelAudit()` 用 `core.wheelCylinder` + `vehicle-contact.wheelGroundFindings`，
`chassisY` = 非轮件最低实体面。当前读数：后轴两胎 `contactY = −0.53` 接地、轮辋正确嵌套；
前轴只有 1 块轮轴砖，无轮；`93273` 前脸坡板底面 −1.5 → `chassisDrags:true`。
因此**不宣称**四轮共面通过（GM-9 只在 4 组轮位齐全时才断言 `coplanar`）。

## 9. 本轮修正的 runner 缺陷（booklet 姿态探测）

`tools/60239-single-pass-evaluate.mjs:345` 的 `probeBookletPoseSupport` 只认模板字符串
`const key = \`...\${pose}\``；而实现已改为 `const key = poseGeometryKey(part, code, pose)`
（`src/viewer/booklet.js:211`）。旧探测因此返回 `supported:false`，runner 会把
「已支持姿态」误记为 `pose-unsupported-in-booklet` → 整体 exit 1。

修正后实跑：

```
probeBookletPoseSupport(真实源码) → supported:true, cacheKeyForm:'poseGeometryKey()',
  bookletCacheKey:'poseGeometryKey(part, code, pose)'
旧式「不含 pose」的合成源码 → supported:false（fail-closed 保留）
poseGeometryKey(part, code)（无 pose 参数）→ supported:false
模板字符串写法 → supported:true, cacheKeyForm:'template-literal'
```

运行时判据另有一套（`src/viewer/pose-geometry.js:181` `probeBookletPoseCapability`），
本会话实跑 `supported:true / distinct:true`。两者一致，不再有假阴性。

`test/60239-single-pass.test.mjs` 的 SP-11 期望已同步改为「真支持 + 三条反例」。
`node --test test/60239-single-pass.test.mjs` → **29/29 pass**。

## 10. 本会话实际跑过的检查（可复现）

```bash
node --check scripts/gen-60239-manual-v2.mjs                       # 0
node --check src/core/interface-contract.js                        # 0
node --check test/interface-contract.test.mjs                      # 0
node --check test/60239-manual-generator.test.mjs                  # 0
node --test test/interface-contract.test.mjs                       # 10/10 pass
node --test test/60239-manual-generator.test.mjs                   # 17/17 pass（每次 ~4 分钟，含一次整条计划构建）
node --test test/60239-single-pass.test.mjs                        # 29/29 pass
node --test test/60239-single-pass.test.mjs test/interface-contract.test.mjs   # 39/39 pass
node --test test/builder.test.mjs                                  # 38 pass / 0 fail
node --test test/assembly-interface-pose.test.mjs                  # 14 pass / 0 fail
```

生成器 CLI 本身（**写临时目录**，非仓库产物）：

```bash
TMPD=$(node -e "console.log(require('os').tmpdir())")
node scripts/gen-60239-manual-v2.mjs \
  --out "$TMPD/bk60239-genprobe/model.brick.json" \
  --trace-out "$TMPD/bk60239-genprobe/build-trace.json" \
  --constraints examples/60239.manual-constraints.v2.json
# 退出码 1；stdout 单个 JSON：stage='done-with-blockers'，parts=49、
# blockers=[minifigInsertion(roof-missing), bom(bom-mismatch), validate-warnings(3)]
# model.meta.buildTrace=87 条、unresolved=3；restSupports=null（人仔未落位）
```

页面证据（600 dpi 重渲染，输出到系统临时目录后已删除）：

```bash
node tools/manual-pages.mjs assets/instructions-lego/60239_book1.pdf -o "$TMPD/bk60239-pages600" --dpi 600
```

用于核对：p17 Step19 白件斜面轮廓、p16/p23 白框总成抬高台阶、p26 前脸 PN60239 图案、
p33 掀顶入舱、p19/p23 同一 34103 图标。

## 11. 明确**未**运行（留给主脚本 / 集成人）

- 完整 60239 生成器整机运行（`generateModel()` 全链 + 写仓库路径）：**未运行**。CLI 只跑过写临时目录的那一次探针。
- 8 视角 render、viewer、booklet、export-ldraw、`brickkit diff`、`world.run`：全部**未运行**。
- 全量 `node --test`、preflight 四段、benchmark verify：**未运行**（按任务书归主脚本）。
- reservation / freeze / commit / push：**未触碰**（`out/60239-single-pass-v2/` 仍为空）。
- `examples/60239*.brick.json`、旧 `out/60239-*`、历史 ledger / rubric / expectation：**未读写改写**。

## 12. 唯一执行命令（集成人确认后）

```bash
# ① 准备期（不消耗尝试；生成器/约束已存在 → 应不再报 not-ready）
node tools/60239-single-pass-preflight.mjs

# ② 唯一一次完整尝试（只执行一次；落盘 reservation 即耗用）
node tools/60239-single-pass-evaluate.mjs \
  --preflight-report out/60239-single-pass-v2/preflight-<unique>/report.json
```

**执行前必须确认的三件事**（本会话留下的判定线，不构成放行）：

1. 生成器当前的组件级读数是 `parts 53 / BOM missing 30`（§5）。按 runner 的口径，
   这会直接 `bom-reconcile` 失败 → 退出码 1。这是**如实失败**，不是可绕过的形式问题。
2. 人仔因车顶未落成返回 `roof-missing`；`restSupports` 为 `null`。若最终模型仍无车顶，
   `minifigInsertion` 会进 `unresolved` 并在 report 里如实体现。
3. 姿态：`73200 seated-v1` 只在人仔落成时才会出现；当前计划里没有非站姿实例，
   因此 runner 的 `poseGaps` 本应为空（前提是人仔也未落位）。

## 13. 交接给底层负责人的接口缺口（证据在本会话实跑）

| 缺口 | 证据 | 影响 |
|---|---|---|
| `22889` 无侧凸点 | `partConnectors` 实跑：12 个 top、0 个 side | p12/p13 的 POLICE 砖无法按页面贴到侧外壁 → 只有 1 侧落成 |
| `27263` 只有底孔 | 5 个 antistud、0 个 top | p31 Step42 的 29119/29120 无法扣在其上（0 候选） |
| `50745` 受体朝 `-y`，侧凸点朝 `+z` | up=`+z` 时受体 [1.5,3.75,0.8] vs 侧凸点 [4.5,2.25,4] | 四个轮拱全部拿不到 ≥2 点侧挂 → 0 落位 |
| `32059`/`98281` 大面积与已落位件重叠 | builder rejected.collision 320 / 2560 | 车顶缺失 → 人仔无法入舱 |
| 28324 下表面受体分布 | y=1.5 只在 x≈0..2 / x≈10..12；y=0.5 在 x≈4..8 | 两块轮轴砖只能落在端点平台下；`x0..3` 段被 `3002`/`3710` 占后无位 |

这些都需要**目录几何/连接器口径**层面的修正或补充证据，不是生成器调参能解决的。
