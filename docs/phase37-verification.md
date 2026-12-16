# Phase37 端到端整组纠错验收记录

## 范围与独立性

本记录只覆盖 `test/phase37-group-corrections.test.mjs` 与 `docs/phase37-verification.md` 的收尾修正。受控装置使用真实目录件号（3007 基座、3039 外部地标、3004/3024 顶件）、`snapPart` 真实凸点扣合和真实模块声明；照片与掩膜由测试文件内独立解析正交投影生成，不使用生产投影、登记或掩膜实现。外部地标仅固定相机登记，不参与候选组。

## 关键验收点与结果

- `F01` 真实 CLI 整组平移：4 个独立方向视角；发现 `module:tower`；默认预算 24，实际试换大于 0；唯一 `review-candidate` 的 `trialId` 精确指向把 `t1` 从 `[2,3,1]` 移到 `[2,3,0]`、`t2` 从 `[2,6,1]` 移到 `[2,6,0]` 的可行 trial；外部支撑从 `base#5/0` 改到 `base#4/0`，内部 `t2→t1` 扣合保持；严格回放后坐标与目标模型逐项一致，`base`/`landmark` 不变，严格 `validate` 无错误/警告。`identityAccepted=false`，`applied=0`。
- `F02` 正确基线：无假阳性候选。
- `F03` 组内成员用户锁定：整组锁定，无试换、比对或推荐。
- `F04` 重复字节照片按 SHA 去重；排名层验证一支持一回归不得成为 `review-candidate` 或提名 trial。
- `F05` 零预算：真实执行次数 0，空建议，退出码 0。
- `F06` 显式选择器：未知组退出 1；已知组只报告该组。
- `F07` 预算越界退出 2；照片字节篡改导致哈希失败退出 1；输入恢复一致。
- `F08` 只验证显式人工锁定：手动 `locked` 的成员使整组锁定；整组模式不覆盖人工锁定。
- `F08B` 在 F01 同一批未修改输入上分别运行 `suggest-corrections` 与 `suggest-group-corrections`：Phase36 中 `t1` 因 `t2` 的真实 snap 依赖受保护、无 `t1` 单件试换或推荐；Phase37 中同一整塔得到与 F01 一致的唯一精确候选。依赖保护不等于人工锁定。
- `F09` 明确要求存在 `rotation=90` 的可行试换，并用测试内盒心公式独立重算每个成员的 x/z/y 姿态；所有成员共享同一四分之一转，而不只检查“非零旋转”。
- `F10` 外部 snap 依赖/子件截断、物理分离假模块和可动机构声明均被排除。
- `F11` 等效最优证据并列时 `ambiguous`，劣质 trial 不进入 `competingTrialIds`；深度不可观测时不要求唯一身份。

## 命令与计数

本轮要求的是窄范围命令（Phase37 验收文件 + Phase36 验收文件，不是全量套件）：

```bash
node --test --test-concurrency=1 \
  test/phase37-group-corrections.test.mjs \
  test/phase36-corrections.test.mjs
```

- 本轮结果：**24/24 通过**，失败 0；`test/phase37-group-corrections.test.mjs` 为 **12/12**，`test/phase36-corrections.test.mjs` 为 **12/12**。
- 此前一批全量命令覆盖五个新套件与 `test/phase36-corrections.test.mjs`，记录在新增 F08B 前为 83/83；该数字不是本轮窄范围命令结果，本轮未重跑全量套件。

真实飞行模型命令（原始参数，`$PHOTO_ROOT` 为本机私密照片根目录占位符）：

```bash
node cli/brickkit.mjs suggest-group-corrections \
  out/flight1215-v5/flight.brick.json \
  --photos out/flight1215-v5/flight.photos.json \
  --dir "$PHOTO_ROOT" \
  --mask-dir out/flight1215-v5/masks \
  --parts-dir out/flight1215-v5/parts-pack \
  --observations out/flight1215-v5/flight.observations.json \
  --pretty
```

- 退出码 0，stdout 为单个 JSON，stderr 为空。
- 输入哈希前后一致：模型、照片清单、观察清单、6 个掩膜、零件包以及 `$PHOTO_ROOT` 内 21 个图片文件均无变化。哈希清单只在本地 `out/phase37/acceptance/`。
- 完整结果只在本地 `out/phase37/acceptance/flight-result.json`；摘要在同目录 `flight-summary.txt`、`flight-analysis.txt`、`flight-decisions.txt`。

## 真实飞行模型结果（不声称准确率提升）

- 顶层：`ok=true`，`format=brickkit-group-corrections/1`，`applied=0`，`identityAccepted=false`，`errors=0`，`warnings=27`。
- 视角：6 个整机帧，4 个 `registered` exterior（az 0/90/180/270，el 4/5/4/5），2 个 `uncertain`（top el 88、bottom el -88）。
- 发现与去重：去重前 103 个候选，别名 26 个，输出 77 个唯一组。`stats.groups`：`discovered=77`、`reported=77`、`selected=0`、`requested=0`、`discoveredBeforeDedup=103`、`aliases=26`、`omitted=0`、`limitOmitted=0`。
- 排除与决策：`excludedByCode` 为 `locked=59`、`declared-partial=14`、`external-dependent=4`；77 个决策为 `locked=59`、`insufficient=18`，没有 `review-candidate`。`stats.stages.physical.evaluated=0`，预算 24 未消耗；`trials=0`、`comparisons=0`、`improved=0`。
- 锁定/依赖样例：`branch:back-bar`、`branch:back-beam` 因机构运动件等被锁定；`branch:back-bracket1`、`branch:back-left` 因与声明分组部分重叠被排除；`module:back-frame`、`module:back-root` 因外部依赖被排除。动作与决策一一对应：`group-correction-locked-skip` 59、`group-correction-insufficient` 18。
- 重叠成员计数不可相加：77 个组的成员行合计 767，但唯一实例只有 106。
- 同一真实模型的单目标 Phase36 对照：106 个目标，1 个请求，24 次试换，16 个可行比对，105 个 `locked`、1 个 `keep`，无 `review-candidate`。受控 F01/F08B 说明依赖保护下整组模式可在可靠证据中给出候选；真实模型两组命令均无推荐。

## 关联问题记录

初始联调中的 `rank-action-invalid` 已记录；另一个长 `photoId` 的 `rank-action-invalid` 由协调方与 D 复现。两项都不是本验收用例的通过条件，也没有据此放宽门禁或改变推荐门槛。

## 限制

- 真实飞行模型的 77 个组均被锁定、声明部分重叠或外部依赖挡住，未执行任何物理组试换；不能从该真实案例推断整组纠错准确率提升。
- B 的相机诊断表明：登记可能从整帧轮廓吸收整组位移；缺少外部锚点或两个以上独立方向时，整组残差会被削弱甚至消失。该诊断只解释弃权风险，不作为独立真值来源，也不放宽门禁；受控正例因此使用外部地标与四方向独立视角。
- 受控案例使用二值轮廓与真实目录颜色，不声明零件身份，不把颜色或局部色块当作身份依据。
- 私有照片路径仅以 `$PHOTO_ROOT` 出现在文档中；原始输出、哈希和日志只保存在本地 `out/phase37/acceptance/`。
