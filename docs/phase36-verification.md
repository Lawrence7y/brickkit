# Phase 36 纠错建议独立验收

本记录在不改动实现源码、不改动原始输入的前提下，独立复核 `suggest-corrections` 的真实 CLI 行为。受控几何照片由文件内的解析正交投影生成，真值不来自被测投影或任何生产流水线；真实整机照片只用于只读运行与计数核对，不宣称零件身份准确率或实物收益。

## 1. 可复现步骤

### 1.1 受控几何端到端测试（自包含，不依赖被忽略目录）

```bash
node --test --test-concurrency=1 test/phase36-corrections.test.mjs
node --test --test-concurrency=1 \
  test/correction-trials.test.mjs \
  test/correction-evidence.test.mjs \
  test/correction-plan.test.mjs \
  test/suggest-corrections-cli.test.mjs \
  test/phase36-corrections.test.mjs
node --test --test-concurrency=1 \
  test/register-views.test.mjs test/locate-visible.test.mjs \
  test/fuse-locations.test.mjs test/localize-parts-cli.test.mjs \
  test/phase35-localization.test.mjs test/part-review.test.mjs \
  test/review-parts-cli.test.mjs test/phase34-review-integration.test.mjs \
  test/general-visibility.test.mjs test/general-visibility-cli.test.mjs \
  test/general-visibility-owners.test.mjs test/general-part-visual.test.mjs \
  test/general-part-visual-cli.test.mjs
```

第一组 **12/12**，第二组 **73/73**，第三组 **117/117** 通过；无 skip、无 todo。日志见 `out/phase36/acceptance/e-tests-run.log`、`out/phase36/acceptance/five-tests.log` 与 `out/phase36/acceptance/related-regressions.log`（本地留存，非交付依赖）。

### 1.2 真实 CLI（只读，照片根目录由外部给出）

输入哈希在下列命令执行前后一致（仅列文件名占位，不记录本机照片路径）：

```bash
sha256sum out/flight1215-v5/flight.brick.json \
  out/flight1215-v5/flight.photos.json \
  out/flight1215-v5/flight.observations.json
PHOTO_ROOT="<由调用方提供>"
node cli/brickkit.mjs suggest-corrections \
  out/flight1215-v5/flight.brick.json \
  --photos out/flight1215-v5/flight.photos.json \
  --dir "$PHOTO_ROOT" \
  --mask-dir out/flight1215-v5/masks \
  --parts-dir out/flight1215-v5/parts-pack \
  --observations out/flight1215-v5/flight.observations.json \
  --pretty > out/phase36/acceptance/flight-main.json
```

退出码 0，stderr 为空。显式定向模式（实例来自当次自动选中的目标，不在测试里硬编码）：

```bash
node cli/brickkit.mjs suggest-corrections \
  out/flight1215-v5/flight.brick.json \
  --photos out/flight1215-v5/flight.photos.json \
  --dir "$PHOTO_ROOT" \
  --mask-dir out/flight1215-v5/masks \
  --parts-dir out/flight1215-v5/parts-pack \
  --observations out/flight1215-v5/flight.observations.json \
  --part-id "<当次自动选中的实例>" --max-trials 6 \
  --pretty > out/phase36/acceptance/flight-targeted.json
```

退出码 0；该模式只返回 1 个目标、6 次试换、6 条比对、1 个决策，结论同为 `keep`。完整 JSON 与 stderr 存于 `out/phase36/acceptance/`（本地留存）。

## 2. 受控几何证据（独立解析真值）

`test/phase36-corrections.test.mjs` 用文件内公式独立栅格化：解析正交相机 `roll=0`、`el=0`、`az=0/180/90/270`，pad=0.08；每个零件由真实目录条目的 `size/h` 展开成轴对齐盒，像素中心落在盒投影矩形内即置前景；`az=180` 对 x 取镜像，`az=90/270` 对 z 取镜像。照片 RGB 直接取目录色号，掩膜是独立二值图，均由 sharp 编码为 PNG，清单中的 SHA-256 与文件字节一致。没有调用 `projectVisibleOwners`、`registerViews` 或任何生产投影函数生成真值。

装置一（E02）：一个 8×2×3 的真实基座件，一个 2×2×3 的真实顶件。基线把顶件放在比真值左移一 stud 的真实凸点上；真值照片把顶件放在相邻的真实凸点上。装置二（E11/E12）：一个 6×4×3 的真实基座件，基线顶件在 `[1,3,1]`，真值在 `[2,3,0]`（x/z 双向错位，四方向视角可分离深度）。两装置顶件均不声明 `snap.on`、不设置 `locked/confirmed/manualLock/protected`，颜色与目录一致；凸点/底孔来自真实件号，没有伪造连接器。

### 2.1 前后两视角：更优证据并列必须弃权

E02 中两张照片均登记成功，`pose.az=0/180`、`el=0`、`roll=0`，SHA 不同。正确位置的 move（`before.at=[1,3,0]`，`after.at=[2,3,0]`，`after.part` 不变，`after.snap.on='base'`）状态为 `feasible`；该试换在 2 个独立方向均为 `support`，`regressViews=0`，`netPixels=3224`。但前后两视角都把 z 当深度，无法区分 `[2,3,0]`、`[2,3,-1]`、`[2,3,1]` 及目录同形件。6 个试换以相同 3224 净改善并列最优，另有 1 个净改善仅 1612 的错误替代件。排名给出 `ambiguous`，把 6 个最优试换列为 `competingTrialIds`（其中包含正确件号与坐标的 move），明确不得退而推荐更弱的未阻塞候选；因此没有 `review-candidate` 推荐动作，但有 `correction-ambiguous-review` 动作提示人工复核。这个测试专门防止“只要出现 improved 就接受”的假通过。

### 2.2 四方向视角 + 有界搜索：唯一胜者精确匹配

E11 用装置二声明 front/right/back/left 四张输入照片；但 front 与 back 的 PNG 字节相同（装置在 x 方向对称），`stats.skipped['duplicate-sha256']=1`，实际只登记 front/right/left 3 帧；拟合方位约 12°/102°/282°（仅作记录，不作为金标准）。`--part-id top --max-trials 20` 是显式的搜索范围约束：前 20 次试换包含 7 个原始 3003 位移（含错误深度 `[2,3,1]`），但把与真实件同投影、同位置的目录等价件（第 21 试换）排除在范围外；并不覆盖所有可能位置。这不是放宽门禁：错误深度 `[2,3,1]` 在正面改善却在两个侧视角回归，被判 `regressed`；正确位置 `[2,3,0]` 在 3 个独立登记方向支持、无回归，成为唯一 `improved`。断言 `review-candidate.trialId` 对应的 `after.part` 必须精确为真实设计、`after.at` 精确为 `[2,3,0]`、`snap.on='base'`，且动作携带同一 trialId。

### 2.3 四方向视角 + 默认预算：坐标恢复但身份不唯一

E12 在**完全相同**的装置二输入照片上使用默认预算（不传 `--max-trials`，即 24），同样 `--part-id top`；与 E11 一样声明 4 方向、front/back 字节相同、`stats.skipped['duplicate-sha256']=1`、只登记 3 帧。24 次试换中有 3 个 improved：真实 3003 在 `[2,3,0]`（net 2203）、目录等价设计 17485 在**同一坐标**（net 2203，逐视角 gained/lost 与前者相同），以及净改善仅 1598 的较弱设计。排名给出 `ambiguous`，`competingTrialIds` 只含前两个同证据最优试换，排除较弱设计，没有推荐候选但有 `correction-ambiguous-review` 动作。测试按证据、件号与坐标断言（不依赖 trial 编号）：正确坐标出现在最优并列中，默认搜索不能唯一确定件号身份。

### 2.4 其余负向与只读检查

正确基线未错位时 `improved=0` 且无复核候选；矛盾证据中正确 move 至少有一个真实 support 视角和一个真实 regression 视角，最终无候选；同字节重复照片只登记 1 个视角且无候选；锁定顶件状态为 `locked`、无试换、无候选；零预算无试换/比对/建议；错误替代件必须实际出现在试换列表、其比对不得为 improved，任何胜者都不得是该设计；未知实例/件号失败关闭，缺 `--part-id` 属用法错误；改动照片字节或掩膜哈希退出 1；两次同命令输出逐字节一致。所有报告的 `identityAccepted=false`，无 dense buffer、无临时绝对路径、无自动写回；输入文件 SHA 与目录清单在 CLI 前后一致。

## 3. 真实 CLI 结果（只读）

### 3.1 输入筛选与视角

清单共 21 条：4 条 exterior、1 条 top、1 条 bottom，以及 15 条局部（module/detail/interior）。CLI 准备 6 帧；4 条 exterior 登记成功，`top` 与 `bottom` 为 uncertain 且 `observationCount=0`，不参与几何投票。被跳过的 15 条局部视角记录在 `stats.skipped['unsupported-kind']=15`（输出没有顶层 `skipped[]` 字段）。注意：这些局部照片并非完全不参与流程；它们进入 Phase34 零件复核（例如颜色/候选与锁定判断），只是不提供可登记的整机几何视角。106 件模型对应 106 个目标行，缺 0、多 0、重复 0。

已登记 4 视角的平均 IoU 约 0.7921；effective contexts 为 4。未登记的两条视角仍出现在摘要中，但 `obs=0`，不把它们当作独立证据或已确认事实。

### 3.2 目标、试换、比对、计数

106 个目标中仅 1 个被选中（自动选中，不在测试里硬编码），其余 105 个因锁定/受保护不进入请求。该选中目标的信号是轮廓残差与低覆盖，候选件号均标注为假设/几何候选，不是观测结论。物理阶段 24 次试换（16 feasible、8 rejected），预算未超；视觉阶段对 16 个可行试换各产生 1 条比对，全部 `regressed`，`improved=0`。排名给出 106 个决策：`locked=105`、`keep=1`；105 条动作全部为 `correction-locked-skip`，没有任何 `apply/confirm/accept`，`applied=0`、`identityAccepted=false`。

### 3.3 结构锁定与 snap.on 父件锁定的区别

105 个锁定目标的原因包含不同机制，不能混为一谈：

- **结构锁定**：子组件模块成员、挂接点（`mount=`，结构固定）、机构运动件、被其他件依赖等。本模型共有 23 个普通模块成员实例（`right=19`、`ties=2`、`roof=2`，其中包含可正常选中、未被锁定的 `right-cheese`）；普通 `p.module` 成员本身不等于锁定，只有子组件模块等结构原因才进入锁定判定。这类锁定来自模型/机构结构，说明试换可能破坏装配或机构语义。
- **snap.on 父件锁定**：某零件被其他零件作为 `snap.on` 父件依赖。当前报告中 `lockReasons` 含“作为 snap.on 父件依赖”的目标为 **67 个**（逐一检查 `lockReasons` 数组得到，且都属于已锁定目标）。这是“别件扣在本件上”的连接依赖，不等于用户显式手动锁；自动试换不得擅自改父件或拆掉别件锚点，因此同样不请求。
- 同一零件可同时命中多类原因（统计类别允许重叠）；另有少量 `confirmed` 状态锁定。所有锁定目标都没有试换、没有复核候选，即使显式指定也不解锁。

受控装置刻意让顶件没有 `snap.on` 父锁、也没有结构锁定，因此正确位置的 move 才是物理可行的；这不是说真实整机里的锁定零件“可以安全试换”。

### 3.4 未观测/不投票计数

两条 uncertain 整机视角（`top/bottom`）的 `observationCount=0`，不计入独立方向，也不产生颜色或几何结论；15 条局部视角以 `unsupported-kind` 进入 `stats.skipped`，不提供可登记视角，但仍参与复核阶段。真实运行中的低覆盖观察只作为选中信号之一，不能当作投票证据。所有统计只描述当前输入与门禁下的证据结构，不代表 ground-truth 准确率。

## 4. 结论与限制

1. 受控解析照片证明：在“单 stud 错位、真实连接、无父锁、匹配颜色、多独立方向”的条件下，正确坐标可被物理试换与视觉比对识别；前后双视角因深度不可分而正确弃权，四视角有界搜索给出精确件号与坐标的唯一候选，四视角默认搜索只恢复坐标并把同形目录件保留为并列、不宣称件号身份。确定性、只读性、哈希一致性与失败关闭也通过。
2. 正确基线无假阳性；矛盾/重复/锁定/零预算/错误件号均按契约弃权或失败关闭；锁定目标没有推荐，更弱结果不会被推荐。
3. 真实整机 CLI 在当前输入下给出 `improved=0`、无复核候选，105 个锁定目标只有跳过动作；显式定向模式同样没有改进。
4. 本次没有发现契约违背；所有日志仅本地保存，文档不包含原始照片文件名、绝对路径或任何自动接受结论。
5. 限制：解析照片是正交近似，不能替代实物拍摄；受控装置只覆盖构造出的错位/遮挡，不证明任意几何下的召回；真实照片的掩膜质量、对称性、相机偏差与装配锁定会显著影响结果；所有候选/比对只供人工复核，不等同于零件身份、实物可达性或成功率的承诺。
