# 60239 警车姿态与布局集成（2026-11-09）

> 性质：**实际集成交付**。本阶段只按三项交接的已实现接口接线，不重新全面调查。
> 遵守：不重置/清理/提交/推送；不改 BOM、不改官方 DAT、不扩大 `allowCollision`（仍 2 组）、
> 不伪造扣合、不引入仅本机 `catalog/ldraw-full` 才存在的依赖；不降低结构/视觉门槛；
> `dist/viewer.html` 指纹漂移显式上报路径，不静默改期望锚或目录锁；追加会话已整体实跑一次
> 验收脚本验证「失败传播」修复（EXIT 1=真实失败传播，见 §6.5），产物完整但如实判未就绪。

## 0. 结论先行（含未完成声明）

1. **实例级姿态在 core 判定层接线完成**：`partBoxes` / `partConnectors` / `validate` 现在按
   `p.pose` 产出「姿势后的盒/连接器」，与显示网格（`src/ldraw/loader.mjs` 派生 .dat）、
   CLI/viewer 缓存键（`poseGeometryKey`）共用 `src/core/part-pose.js` 的 `jointTransform()`。
   站姿恒等；任何未知 / 用错零件 / 缺 `boxes` / 非 `up=+y,rot=0` 的 pose 都是显式
   `pose-unsupported` error，**绝不「渲染坐姿、校验站姿」**。
2. **p161 落地真实屈腿坐姿**：`pose=seated-v1`，腿网格、碰撞多盒、颈柱连接器同源；
   BOM 91 件 / 件号不变。实测坐姿局部盒 `[-0.98,0.98,2.375,4.875,-0.452,1.4]`（y 抬到髋轴、
   z 前伸），与屈腿 -90° 网格 bbox（y 2.375..6.375 片、z 到 1.4 格）一致。
3. **坐进驾驶位仍为明确阻塞（不凑绿）**：两条独立、实跑证据见 §3。人仔仍作为独立
   accessory 立在车外，`status=manual-fidelity-in-progress`，绝不宣称还原完成。
4. **L-01 尾部外挑已修复**：p050(60477) 由 `[9,7.5,4]` rot0(z[4,8]) 重解为
   `[9,7.5,1]` rot180（坡面 z 镜像、z[1,5] 收回车宽），真实扣合、顶凸点 z=4.5 仍锁车顶、0E/0W。
5. **L-02 / L-03 / export-ldraw 原点 = 显式未完成边界**（§4），不挪模型坐标抵消、不改目录锁。

## 1. 实际改动（文件 → 内容）

| 文件 | 改动 |
|---|---|
| `src/core/core.js` | 顶部 `import` part-pose.js 纯函数；`partBoxes` 在目录多盒入口一次性按 `p.pose` 派生姿势盒（一处覆盖 core 全部调用方，builder 也从这里 import）；`partConnectors` 在唯一 return 前过 `posePartConnectors`（预置正确的世界↔本地↔LDU-L 坐标回调，当前 POSES 无 tagged connector → 髋榫位置不变，正确物理结论）；validate 的 part 循环加严格 `pose-unsupported` 前置。`restSupports` 接线为交接 #1 既有成果，本阶段未改。 |
| `src/core/builder.js` | `tryAdd` 解构 `pose` 并在 `firstCollision` 前挂到 `placed`，保证 builder 摆放穿模判定与 validate 用同一份姿势几何（防分叉）。站姿不写该字段，逐字节不变。 |
| `src/ldraw/loader.mjs` / `src/viewer/main.js` | 交接 #2 既有成果（已用 `poseGeometryKey`），本阶段未改源码；但 **`node build.mjs` 必须重跑**：旧 `dist/viewer.html`(09:30) 是 pose 上线前编译的，`geomFor` 仍用旧 ``part|color`` 键。 |
| `scripts/modules/60239-subassemblies.mjs` | L-01：p050 `place()` 目标 `[9,7.5,1]` rot180，由 findCandidates→snapPart 求得，扣 p047 stud#1/receptor#3，顶凸点 `[9.5,10.5,4.5]` 与挡风共 z 锁车顶。 |
| `scripts/modules/60239-superstructure.mjs` | p161 加 `pose:'seated-v1'` 及坐姿/阻塞证据注释。 |
| `scripts/gen-60239.mjs` | `meta.knownIssues` 重写为结构化合同（10 条）；新增 `meta.fidelity`（bom / validate / posedMinifig / fixed / inProgress / verdict / evidenceDoc）；`manualEvidence.minifig` 更新；`status` 保持 `manual-fidelity-in-progress`。 |
| `test/p18-60239-full.test.mjs` | P18 ⑶ 陈旧的 `status==='complete'` 硬断言改为「结构化 fidelity 合同」：status/verdict 必须 in-progress、BOM/errors/六审计硬约束保留、fat poser 同源、四项未完成边界逐条可复核、knownIssues 留痕。P18 ⑴ 的 `connectedComponents===4` 保持不变（pose 作为 accessory 不改变支撑/扣合连通，实测仍 4）；负样本未放宽。 |
| `tools/60239-fidelity-final-verify.mjs` | 新增最终验收脚本（详见 §5）。 |
| `docs/60239-fidelity-integration.md` | 本文。 |

**未改**：`catalog/parts.json`、`catalog/assets-v1/`、官方 `catalog/ldraw/parts/`、资产锁、
`test/60239-manual-fidelity.test.mjs`（其 M6「人仔仍在车体外、73200 receptors=0」仍成立）、
`test/rest-support.test.mjs`（RS-20 的 uncertain 结论未放宽）、六审计阈值、`KNOW_CONTACT_PAIRS`。

## 2. 姿态接线闭环（实跑证据）

- `node --check src/core/core.js src/core/builder.js` → OK。
- 定向回归 `node --test test/minifig-pose.test.mjs test/rest-support.test.mjs test/core.test.mjs test/physics-audit.test.mjs test/viewer-xray.test.mjs test/minifig-audit-semantics.test.mjs test/p16c-cabin-minifig.test.mjs` → **111 tests, 111 pass, 0 fail**。
- `p18 + manual-fidelity` → **11/11 pass**（P18 ⑶ 结构化合同生效）。
- `partBoxes` 站/坐对比（本会话探针）：站姿腿盒 `y[0,4.63] z[0.05,1.05]`，坐姿腿盒
  `y[2.375,4.875] z[0.048,1.9]` — 网格/盒同步屈腿，非平移。`partConnectors` 坐姿颈柱
  `[0.5,6,0.5]/[1.5,6,0.5]` 与站姿逐字段相同（髋榫在不转的胯件 3815 上）。
- 错误 pose / 用错零件 / rot≠0 → `validate` 报 `pose-unsupported`（既非静默站姿也非崩溃）。
- **build 前后**：`dist/viewer.html` sha256 `512bf41→6c48555`（已作为 driftPaths 上报，见 §5）。
  重建前 `render --geom ldraw` 报 `fallback:1 ["73200|272"]`（旧键找不到，seated 会退化）；
  重建后 `ldraw:91, fallback:0, noDat:[]`。这是「缓存键与姿态网格对齐」的必要条件，不是掩盖。
- `buildModelGeometries` seated 模型：`data` 键含 `73200|272|pose=seated-v1`、`noDat=[]`、
  `verifyInputHashes()={ok:true,mismatches:[]}`；站/坐 73200 网格 bbox 不同。

## 3. 坐进驾驶位：两条独立硬阻塞（明确未完成，不凑绿）

任务要求「用真实求解支撑把人仔坐入驾驶位；restSupports 因质量代理 uncertain 不能生效时，
不准把 uncertain 重分类成 stable 凑绿，要提供合理证据或明确阻塞」。实跑枚举给出**明确阻塞**：

1. **质量代理（交接 #1 语义）**：`src/core/rest-support.js:151` 把
   `def.kind==='minifig' || def.minifig!=null` 判为 `proxyReliable=false` → 稳定性一律
   `uncertain` → **不产生支撑边**、`floating` 保留（`test/rest-support.test.mjs` RS-20 钉死）。
   对照：非人仔件（3024）在光板 4162 上 `restSupports` 得 `stable` 支撑边、`floating` 消失；
   人仔（73200）同条件只登记 `rest-support-uncertain`、`proxyReliable=false`、`人工复核`。
   把 uncertain 重分类成 stable 就是伪造稳定，明确禁止。
2. **真实承重面几何（本会话全件实跑）**：坐姿 73200 下肢最低盒落在 `.375/.875` 片的半片偏移
   （-90° 绕 y=12 LDU 髋轴的直接后果）。枚举全部整数 `at[1]`、x∈[3,8]、z∈[0,4]：
   11 个「零 3D 穿模」座舱摆位中，**没有任何一个**与真实承重面达成 `computeContact.ok`
   的 +y 面接触（最小面间隙 0.125 片）；`builder.findCandidates('73200',{near:[6,1,2]})`
   返回 **0** 个合法扣合点（73200 `receptors=0`）。即「不用手写坐标制造假连接」时，
   座舱内不存在可证明稳定的合法搁置/扣合面。

因此**没有**把人仔摆进驾驶舱宣称复原完成；`meta.fidelity.inProgress.minifigSeatedInCabin`
标 `blocked` 并写明 uncertain 根因。坐姿只改进「腿的姿态」（真实屈腿），不改连通性。

## 4. L-01 已修 / L-02、L-03、坐标帧未完成

- **L-01 尾部外挑（已修）**：独立评审指出 p050(60477) `at[9,7.5,4]` 精确盒 z[4,8] 横向外挑
  2 格（车宽 z[0,6]）、与 p049 非镜像。逐页对照 page-20/21/22/31：两坡砖应夹尾翼、全在车宽内。
  用 `place()`→findCandidates→snapPart 重解为 `[9,7.5,1]` rot180（z[1,5]），扣 p047 stud#1/
  receptor#3，坡面朝 -z 下降（p049 rot0 的 z 镜像）；顶凸点 `[9.5,10.5,4.5]` 与挡风玻璃共 z
  仍锁 p095(98281)、y=10.5 不变（P17-C ⑶ 的四角 z 一一对应不破坏）；x=9 与 p049 的 x=8 错开
  一格（实测两件放同一 x=8 会 `overlap` error，不可强行 x 对齐）。`validate --seam-audit
  --motion-audit` → ok:true / 0E / 0W / 4 连通块 / 91 件。
- **L-02 前端白件 / 机盖（unknown，未改）**：p100/p150/p151/p152/p153/p140 等是
  「离说明书原位最近的零警告候选」，非 page-28/31/32 机盖四周 y=6.5 原位；93606 三档阶梯
  咬合被简化、p116 格栅偏角。精确落位需 snapPart 重解且缺完整官方分件证据。
  与 7 件共享 LDraw 原点问题叠加：loader 的 `anchorYCorrection` 已在烘焙入口按官方 DAT
  修正，render/viewer/diff/booklet 即时正确；**不挪模型坐标抵消**。
- **L-03 四轮接地（unknown，未改）**：4 条 11209 外胎前底 y=0.308 / 后底 y=-0.692（差 1 片），
  p013/p014 轮轴 `at[1]` 差 1.0；`chassis.mjs` 记为官方 3021 垫板刻意压低后轮拱 1 片的设计
  依据（page-32 Step45 为 4 轮同层装配）。是否真实接地缺陷证据不足，须对照官方轮轴结构复核，
  不只凭 validate 通过判定。
- **export-ldraw 原点残留（residual，只报告路径）**：`core.js:4342 ldrawLine` 直读目录
  `ldrawOrigin`，7 件（54200/85984/93273/29119/29120/11477/15068）`ldrawOrigin[1]=2` 使
  `.ldr/.mpd` 导出偏 -16 LDU=2 片（`docs/ldraw-anchor-fidelity-fix.md §7`）。干净解法是把
  `catalog/parts.json` 这 7 件改为 0（自退役已验证，改后烘焙逐点不变），但会与
  `test/ldraw-anchor-fidelity.test.mjs:94` 的既有基准断言冲突并使目录指纹漂移。
  本阶段按「先报告路径、不静默更新期望锚或目录锁、不为全量绿破坏基准」**不改目录**，
  登记为 `meta.fidelity.inProgress.exportLdrawOrigin='residual'`。

## 5. 最终验收脚本（已编写，追加会话已整体实跑一次，见 §6.5）

`tools/60239-fidelity-final-verify.mjs`（`node` 直接执行，全部子进程 `shell:false`）：

1. `node build.mjs` 重建 dist；记录 dist 前/后 sha256，**漂移写入 `report.driftPaths` 并显式
   上报**（不静默改锚）。
2. 全量显式枚举 `test/*.test.mjs`（当刻 86 个文件名逐个列出，非自动发现）**一次性** `node --test`
   + 必要定向批次，各存完整 stdout/stderr；任何真实失败（含已知基准漂移红测）都进
   `report.gateFailures` 并传播到 `report.ok=false` / `process.exit(1)`，不冒充全绿。
3. `validate --seam-audit --motion-audit --pretty`：门禁 ok / errors=0 / 六结构审计 code=0 /
   其余 warning=0；核对 `meta.fidelity` 结构化合同（status/verdict in-progress、四项
   inProgress、minifigSeatedInCabin 标 blocked+uncertain）+ BOM 零缺零多 91 件。
4. 六向正交 render（az 0/180/270/90 el 5；az 0 el 88/-88）+ 双透视 render（az 35/215 el 26），
   全 `--geom ldraw`，要求每张 `fallback=0 / noDat=[] / ldraw=91`。
5. CLI viewer 导出到 **`out/60239-fidelity-delivery/60239.viewer.html`**（独立新产物，
   防御性守卫禁止覆盖任何旧网页）；由 `meta.fidelity` 生成可见 fidelity 横幅注入该新网页
   （注入在 `</body>` 前、数据脚本之外，不破坏内嵌模型 JSON）。
6. 报告：源/网页 sha256、网页内嵌模型 `assert.deepStrictEqual` + canonical 哈希 + 件数、
   内嵌烘焙几何 seated 缓存键 `73200|272|pose=seated-v1` 存在性、BOM、全部 artifacts 哈希；
   并显式落 `report.visualGate={executed:false,passed:null,...}`（仓库无实拍集，diff 门禁未执行，
   绝不伪造通过）。
7. 所有日志/摘要归档 `out/60239-fidelity-delivery/validation/`，报告
   `out/60239-fidelity-delivery/report.json`；**从零重写、不复用旧报告**；任一门禁失败 →
   写失败报告并 `process.exit(1)`。

## 6.5 独立审查缺陷修复（2026-11-09 追加，本会话实跑）

独立只读审查给出 `ready:false` 并列出三类可修代码缺陷 + 一类诚实 in-progress 阻塞。
按「保持硬约束、不用反向坐标/假连接/标 complete 掩盖」逐项处理：

**(A) 失败传播缺口（已修）**：`tools/60239-fidelity-final-verify.mjs` 旧版把
`test/photo-benchmark.test.mjs` 红测剔出 `FULL_GATED` 且「不据以判脚本失败」→ 真实失败不传播、
脚本 `ok:true`/exit 0。本版改为 `ALL_TESTS` **全量 86 文件一次性** `node --test`、不剔除任何文件；
任何非零退出码进 `report.gateFailures` → 末尾 `report.ok=false` 且 `process.exit(1)`。
knownDrift 只做分类上报（reason/policy/failingSubtests），**不豁免、不冒充全绿、不重冻结**。

**(B) 视觉/说明书门禁声明（已补，不伪造）**：新增 `report.visualGate = { executed:false,
passed:null, overallScore:null, structuralGatePassed:null, diffCommand:null }`，写明仓库无 60239
实拍集（唯一候选 `out/60239-photos-selftest.json` 仅 1 张 page-01.png「self render control」，
`check-photos` → `complete:false`），`brickkit diff` / `overall.score` / `structuralGate.passed`
无法在不伪造证据下运行；AGENTS.md 四大红线第 3 条明确「未满足」，test 绿/render 成功不等于视觉对齐。
`passed` 保持 `null`（未执行既非 true 也非 false），绝不填 `true`。

**(C) 派生 .dat 可复核性（已修）**：`src/ldraw/pose-assets/73200-seated-v1.dat` 旧为手工头、
缺 `inputHashes` 行、许可文案与 `buildPoseDatText` 不一致，仅 3 条 type-1 行一致。现用
`buildPoseDatText('seated-v1')` 重新生成，交付件与生成器**逐字节相等**，头部烘焙
`0 // inputHashes: {...10 个官方 sha256...}` 与正确 `!LICENSE CC BY 4.0 / CC BY 2.0`。
`test/minifig-pose.test.mjs` 新增 `assert.equal(seatedDat(), buildPoseDatText(...))` 与
「头部必须含 inputHashes / 真实 sha」断言锁死不回归。实跑：改前后 seated 烘焙几何
`bakedGeometrySha256 = d3b79a18abe69c…` **逐字节不变**（type-0 注释行被 loader.mjs:134 跳过），
几何零回归；定向 120/120 过。

**全量脚本本会话已整体实跑一次（验证上述修复）**：`node tools/60239-fidelity-final-verify.mjs`
→ **EXIT CODE: 1**（真实失败传播到非零退出码，符合预期 `ready:false`）。产物在
`out/60239-fidelity-delivery/`：8 张 render（front/back/left/right/top/bottom/perspective/
perspective-opposite，每图 `ldraw:91 fallback:0 noDat:[]`，`renders.allClean=true`）、
`60239.viewer.html`（含 fidelity 横幅标 in-progress）、`report.json`、
`validation/` 全量日志。报告关键字段：`ok:false`、`allTestsPassed:false`、
`gateFailures=[{gate:'full-explicit-tests',exitCode:1,failingSubtests:1}]`、
`fullExplicit.enumeratedFileCount:86 / exitCode:1`（全量 1002 tests / 1001 pass / 1 fail =
已知基准漂移红测）、`consistency.{deepEqual,hashEqual,seatedKeyPresent,passed}=true`、
`visualGate.executed:false / passed:null`、`fidelity.verdict:'manual-fidelity-in-progress'`、
`dist.changed:false`（本会话未再改 dist）、`artifacts:11`。
即：产物完整交付供复核，但**如实判未就绪、绝不宣称全量通过**；重冻结 manifest 由 world.run
在证据充分后统一决定。

**诚实保留 in-progress（按任务「证据不足保留 in-progress」，不修）**：坐进驾驶位（§3 两硬阻塞）、
L-02 前端白件原位、L-03 四轮接地、export-ldraw 目录原点、手臂/握方向盘姿态。均不伪造扣合、
不挪模型坐标、不标 complete。

## 6. 未完成 / 未运行登记

- 本会话已整体实跑 `tools/60239-fidelity-final-verify.mjs` 一次（见 §6.5，EXIT 1=真实失败传播）。
  **仍未运行 / 未完成**：booklet/`.mpd` 导出、`brickkit diff` 视觉门禁
  （仓库无 60239 实拍集，`visualGate.executed:false`，不宣称视觉/说明书对齐）；
  `catalog/parts.json` 与资产锁同步（派生几何仍在受控扩展 `src/ldraw/pose-assets/`，未写目录）。
- 未完成：坐进驾驶位（§3）、L-02 前端白件原位、L-03 四轮接地复核、export-ldraw 目录原点
  改正（§4）、手臂/握方向盘姿态（交接 #2 明确未完成，`POSES` 零臂 joint）。
- **bench/manifests 指纹漂移（预存在，不重冻结）**：`test/photo-benchmark.test.mjs:457`
  「真实 manifest：无绑定漂移」钉死 `bench/manifests/lantern-gt.v1.json` 里 `code.core /
  code.loader / code.viewerHtml` 三个 blob 哈希。实测（本会话）：
  `core.js` manifest 期望 `4bc43689…` 连 HEAD 的 `bdb6ce70…` 都对不上（**会话开始前即漂移**，
  属前序并行改动）；`loader.mjs` 期望 `21d0992a…`=HEAD，交接 #2 的 pose 改动使其漂移；
  `dist/viewer.html` 期望 `e295e4ca…`≠HEAD `8c683028…`（manifest 自带注「工作树版含会话条」），
  且本阶段 `node build.mjs` 重建使其进一步变化。三者都不是本阶段「静默改坏的基准」，
  **不运行 `--freeze` 重冻结、不改 manifest、不为全量绿破坏基准**；按任务「先报告路径」
  登记为已知漂移，交 world.run 决定是否在证据充分后统一重冻结。`tools/60239-fidelity-final-verify.mjs`
  把这一条如实记为 `knownDrift`（分类上报 reason/policy/failingSubtests），且**不豁免**：全量 86
  文件一次性跑时该红测使 `exitCode=1` → `gateFailures` → `report.ok=false` / `process.exit(1)`
  （§6.5 实跑 EXIT 1），绝不冒充全量全绿、也绝不擅自 `--freeze`。
- 不改 BOM / 官方 DAT / `allowCollision` / 六审计阈值 / 既有负样本断言。

## 7. 一句话给下游

姿态与缓存键已在判定层闭环、L-01 已修、p18 改为结构化 fidelity 合同；但 **60239 仍是
`manual-fidelity-in-progress`**：人仔是真实屈腿的独立配件、未坐进驾驶位（质量代理 uncertain +
无合法承重面两条硬阻塞），L-02/L-03/export-ldraw 原点仍是显式未完成边界，不得标还原完成。
