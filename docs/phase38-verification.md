# Phase 38 联合纠错独立验收记录（Task E）

本文只记录本地可复现证据与边界，不宣称真实模型准确率提升；不改动实现、夹具、输入或既有测试。

## 1. 自足受控夹具与端到端唯一正确 winner

新增 `test/phase38-joint-corrections.test.mjs`，完全自足：`catalog` 来自公开目录数据，照片/掩膜由文件内独立解析正交相机与栅格化生成（不导入生产投影/登记实现），通过真实 CLI 驱动。

夹具：固定大底板 `41539` + 不参与模块的外部斜坡地标 `3039`；`module:legs` 含两个彼此独立、各自扣在底板上的 2×2 板 `legL/legR`；`module:bridge` 含横跨两支脚的 2×4 桥 `span` 与其上偏置 1×1 地标 `tip`。基线把整个联合沿 z 错开 1 stud，真值由同一模型在正确 stud 生成 4 个独立方向（0°/90°/180°/270°）解析照片。自然种子 `module:legs` 闭包为 `['legL','legR','span','tip']`，两个真实组件 `module:bridge`、`module:legs`，新增 `span/tip`，无 blocker。不存在单一完整分支可解：`branch:base` 因 confirmed 底板锁定，`branch:legL` 与声明组部分重叠。

默认 24 预算下 Phase38 CLI 只出现 1 个 `review-candidate`，即种子 `module:legs` 的完整联合 winner， trial 的四个成员 `at/rot/up/snap` 全部逐件精确匹配真值（含 `legL/legR` 基准 `stud 19/35 → 18/34`，`span/tip` 同量刚体平移）；`boundaryPairs` 含两条外部支撑 `legL→base`、`legR→base`，各 4 个真实 stud/receptor 对，前后索引全部改变；内部 `span→legL`、`tip→span` 的父件与扣合索引不变。按完整姿态回放后：`base/marker` 字节相同，strict `validate` 无 error/warning，`recompute` 后逐件 `at` 精确等于真值。候选比较为 `improved`、独立支持视角 ≥2、回归 0、净像素 >0；动作仅为人工复核，不含 apply/confirm/accept。`applied=0`、`identityAccepted=false`，无二进制/临时绝对路径，输入文件哈希与文件清单前后相同。

同输入对照（E02）：Phase37 CLI 只能给出 `module:bridge`（`span/tip`）的局部候选，不会移动 `legL/legR`，也不是跨组件联合；`module:legs` 在 Phase37 非刚性不可选。Phase38 才给出完整四件联合的精确 winner。

## 2. 负例与边界（全部通过）

`test/phase38-joint-corrections.test.mjs` 另含：正确基线无假阳性；显式 `locked` 成员使联合被锁定、0 试换；机构 Intersection 被结构化阻断、0 试换；任意真子集/伪造成员调用纯试合 API 失败关闭，未知 `--group-id` 退出 1；`--max-trials 0` 如实 0 试换/0 候选/0 比较；重复照片字节被 `duplicate-sha256` 去重且不算独立视角，矛盾证据经未改动的 `rankGroupCorrections` 不提名；等效并列证据返回 `ambiguous`，弱 trial 不进入竞争集合。无测试跳过、无 special case。

## 3. 测试命令与结果（限定范围、串行）

```bash
node --test --test-concurrency=1 \
  test/joint-closure.test.mjs \
  test/joint-plan.test.mjs \
  test/joint-trials.test.mjs \
  test/suggest-joint-corrections-cli.test.mjs \
  test/phase38-joint-corrections.test.mjs
```
结果：47 tests / 47 pass / 0 fail / 0 skipped（日志 `out/phase38/acceptance/five-suites.log`）。其中本任务新增套件 9 tests / 9 pass。未跑全局 suite/build/install，未做 Git 写操作。

## 4. 真实 flight1215-v5 CLI 本地实跑

在最新代码（含 C 的 provenance 修正，`src/core/repair/joint-plan.js` mtime 2026-12-16 20:25）上，以新鲜上下文运行：

```bash
PHOTO_ROOT="$PHOTO_ROOT" node cli/brickkit.mjs suggest-joint-corrections \
  out/flight1215-v5/flight.brick.json \
  --photos out/flight1215-v5/flight.photos.json \
  --dir "$PHOTO_ROOT" \
  --mask-dir out/flight1215-v5/masks \
  --parts-dir out/flight1215-v5/parts-pack \
  --observations out/flight1215-v5/flight.observations.json \
  --max-trials 24 --pretty
```
实际执行脚本将 `--dir` 指向本地私有照片根（文档/追踪文件中只使用 `$PHOTO_ROOT`）。退出码 0，stderr 0 字节，`ok=true`，`errors=[]`，`format=brickkit-joint-corrections/1`，`modelSha256=6cbe374f1b9559b2b0cee37da7a6830811e77e5b8a6412283e50886745fa24ff`。输出与协调者最新 provenance 重跑 `out/phase38/coordinator-flight-provenance.json` 的 `decisions`、`actions` 逐字一致。

阶段计数：`review.parts=106`，`locations.frames=6/registered=4/uncertain=2`，`plan.groups=19/seeds=77/requests=0`，`physical.budget=24/evaluated=0/trials=0`，`visual.comparisons=0`，`rank.decisions=19/actions=19`。`stats.skipped={"unsupported-kind":15}`，`contexts=4`，`repeatedIssues=78`，`truncatedIssues=0`，净化丢弃/截断/缓冲计数均为 0。27 条 warning：`part-status-inferred×24`、`no-joint-requests×1`、`baseline-scope×1`、`evidence-not-geometry×1`。6 视角：top/elevation 88 与 bottom/elevation -88 为 `uncertain`，四张 exterior（az 0/90/180/270，el 4/5/4/5）为 `registered`；固定/歧义视图口径明确，uncertain 不参与改进判定。

## 5. 77 种子与 Phase37 final 对照、18 例细节

对照源：`out/phase37/coordinator/flight-final.json`（Phase37 final：77 groups / 0 requests / 0 trials / decisions locked 59 + insufficient 18）与 `out/phase38/acceptance/flight-seed-comparison.json`。Phase38 `seeds[]` 报告 77 个自然唯一种子，`baselineCode` 与 Phase37 `excluded.code` 逐行一致（0 mismatch）：`locked 59 / declared-partial 14 / external-dependent 4`。65 个种子发生闭包扩展；19 个唯一联合（103 个发现前组、26 个别名）全部保留为诊断行，`uniqueUnions=19`。联合去重后 `groups.excludedByCode={"mechanism":2,"lock-confirmed":17}`；`requested=0`、实际物理评估 `evaluated=0`，19 个 decision 全为 `locked`，action 全为 `group-correction-locked-skip`。

4 个 `external-dependent`：`module:back-frame`、`module:front-frame`（各 9 个自然成员，闭包各 +78 → 87 件）、`module:back-root`、`module:front-root`（各 4 个自然成员，闭包各 +7 → 11 件）。14 个 `declared-partial`：back/front 的 bracket/left/right 分支各 +84~85，left 分支 +37~39，right 分支 +43~48。这些行在 Phase38 中都保留原始编号、来源、证据码、扩展步骤与 blocker；没有一个因“看起来完整”而被偷偷请求试换。

阻断类型被分别保留，不折叠成单一原因：结构/机构 `mechanism-intersection`（分支与已声明机构运动件相交）、`motion-subassembly`、`angled-subassembly`（斜置子组件）、`external-mount-dependent`/`explicit-mount-dependency`（外部或显式挂装依赖）、`unsupported`；来源型 `lock-confirmed`（confirmed 状态 / 已确认锁定等保护，独立于视觉证据，不等同人工显式 lock）。C 的 provenance 修正已生效：原先 aggregate `inputLocked`（由 confirmed 状态派生）不再误报为 explicit；本次最新输出仅出现 `lock-confirmed` 主因 17 行与 `mechanism` 主因 2 行。`effectiveLocked` 依赖保护未被当成人工锁。

## 6. 哈希、隐私、交叉引用、无写回

输入哈希：21 张原图 + 6 张掩膜 + `flight.brick.json` + `flight.photos.json` + `flight.observations.json` + `parts-pack/parts.json` = **31 个核心哈希**；另含 `parts-pack/parts/*.dat` 8 个 = 39 个文件全部前后 SHA-256 一致（`flight-before.sha256` / `flight-after.sha256`，changed=0）。脚本 `out/phase38/acceptance/flight-run.mjs` 仅写本目录。

报告隐私/联检（`flight-privacy.json`）：无 Windows 盘符绝对路径、无项目根绝对路径、无 `$PHOTO_ROOT` 泄漏，无 binary/raw/pixels 字段。交叉引用：77 `seeds[].closureGroupId` 指向真实 `groups[]` 或 null；seed → union → trial → comparison → decision → action 的 groupId/trialId 一一对应；可行 trial 的 `boundaryPairs` 在受控夹具中端到端验证。真实 flight 因 0 请求/0 试换没有可行 trial，不能据此宣称地理准确性提升。

## 7. 范围与限制

- 本验收是只读建议：不改模型、不解锁、不确认身份、不改变 validate/diff 结论；真实受保护飞行模型没有任何 accuracy gain 结论。
- 真实 flight 的 4 个 external-dependent 与 14 个 partial 种子虽被完整闭包扩展，但都因真实机构/挂装/confirmed 保护而没有进入试换；这是弃权证据，不是改进证据。
- 受控 winner 的装置为公开目录件号 + 解析照片，非生产投影；仅证明 Phase38 端到端选择与严格物理/视觉门槛，不证明真实零件身份。
- 所有命令、日志、JSON 证据均在 `out/phase38/acceptance/`；追踪文件只用 `$PHOTO_ROOT`，不含私有绝对路径。

## 产物清单

- 测试：`test/phase38-joint-corrections.test.mjs`
- 本记录：`docs/phase38-verification.md`
- 本地证据：`out/phase38/acceptance/{five-suites.log,flight-run.mjs,flight-joint.json,flight-summary.json,flight-seed-comparison.json,flight-problematic-seeds.json,flight-blockers.json,flight-privacy.json,flight-before.sha256,flight-after.sha256}`
