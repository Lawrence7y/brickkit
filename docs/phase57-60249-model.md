# Phase 57C 修订轮（v5 终）— LEGO City 60249 主车底盘（步骤 1–9 连续全覆盖，25 件）

> 本轮为**修订轮**：在首轮独立测试冻结（`out/phase57/chassis/initial/`、
> `out/phase57/chassis/independent-first-check.json`）后，按任务授权读取了参考转录
> （`bench/fixtures/instructions/60249-chassis-6305219.json`、`docs/phase57-60249-chassis.md`）
> 与协调者标注图（`.tmp/p57-lead-60249-positions.png`、`.tmp/p57-lead-60249-calls.png`）做修订。
> **本轮结果属于「已参考答案的修正后结果」**，交叉验证时不应与首轮独立测试同权计分。
> 参考答案文件本身未做任何修改；首轮冻结产物未做任何修改；
> `out/phase57/chassis/revised-23-check.json`（协调者实跑交叉结果，8/9 步、23/25）原样保留；
> 23 件缺件阶段归档于 `out/phase57/chassis/revised-23/`（生成器/模型/文档/报告/交付物快照）。

## 1. 交付物（本轮全部刷新）

| 文件 | 说明 |
|---|---|
| `scripts/gen-phase57-60249-chassis.mjs` | 生成器（`--out` 支持临时输出；默认 `examples/phase57-60249-chassis.brick.json`） |
| `examples/phase57-60249-chassis.brick.json` | 模型（**25 件**，步骤 1–9 连续全覆盖；`meta.sourceSet=60249`、`meta.instructionsVariant=60249-street-sweeper-6305219`、`meta.buildMode='handheld'`） |
| `test/phase57-60249-model.test.mjs` | 离线测试 7 例（复现/结构/方向位置/扣合/负例/诊断留痕），`node --test` 7 pass 0 fail |
| `out/phase57/model-60249/` | validate 三审计报告、12 张渲染（6 正交 + 4 斜视 + p16/p12 同角度比对）、viewer/PDF/LDraw、`6157-blocker.json`（含 v4 勘误）、`recheck-25.json`（bench-instructions 实跑件级对照：9/9 步 25/25 件全命中）、`recheck.json`（仅官方 PDF 页数/哈希核对，非件级报告） |
| 中间产物 | `.tmp/p57-model-60249/`（页面渲染、裁剪、探针脚本，不入库） |

## 2. 修订内容（相对首轮的更正，逐条有图纸证据）

| # | 首轮误判 | 修订后（v3） | 证据 |
|---|---|---|---|
| 1 | 步骤 5 模块旁挂在主板左侧（x=-4） | **4×4 底托板在主板正下方托住主板**（主板抬高 1 片 y∈[1,2)），两列砖墙（1×1+科技轴孔砖 1×2+1×1）立在底托左右列 x=-1/2，夹住主板；4×8 上盖压墙顶（z∈[1,9)），与滚刷支架行相邻非叠放 | p12/p13/p14；p13 高倍特写可见主板灰缘从两墙之间穿出、墙顶承上盖 |
| 2 | 两片 15573 旋转 90° 对角布置 | 长轴**沿 x**（rot0）跨两列，占行 z∈[3,4)/[6,7)，中央凸点同在 x=1 | 57G 几何复核 + p12 行投影测量 |
| 3 | 红 1×4 光面板判「半格不可表达，省略」 | **已落地**：on/stud snap 从跳线板中央凸点求半格，at=[0.5,3,3] rot270，底孔同时扣住两片跳线板中央凸点 (x=1, z=3.5/6.5)，零手填小数 | p9 高倍特写（面板居中跨列、两端压跳线板）+ builder snap 实测 |
| 4 | 两弧面斜砖 rot0/rot180 混乱 | 后砖 [0,2,1] rot0（高缘贴黑砖）、前砖 [0,2,7] **rot180**（高缘贴车头端）——高端各朝外；前砖低尾让红面板 0.5 片间隙从上方越过 | p9/p16；builder 碰撞实测（rot0 会撞红面板） |
| 5 | 步骤 7 判「6157 缺件」 | **两片已装**：6157（Plate 2×2 with 2 Wheel Pins，size[3,2] h=2，中央凸点平台+两端轮销，element 4211569），底面后左 [-0.5,0,1] / 前右 [-0.5,0,7] 错位 | 目录几何独立核查替换为 LDraw 精确多盒后 snap 可解算可安装；p14/p15/p16 |
| 6 | 步骤 9 判 3039（45° 2×2） | **30363**（18° 斜板 2×4，element 4509915）：[0,5,5] rot0，抬起端双凸点朝车尾，低端朝车头黄柄 | p16 高倍特写（斜面明显 4 长缓坡）+ 参考转录 |
| 7 | 绿=10、沙=28、黄件 3839b、透明红 4073 圆板 | **绿=2**（LEGO Colour ID 28→LDraw CODE 2）、**沙=19**（ID 5→19）、**黄件 48336**（单管把柄，element 4501232）、**透明红 3024**（28554 的 LDraw 等价件，非圆板 4073） | 57E 官方 LDConfig 数字映射 + p6/p16 特写（单管把柄、方形红板） |
| 8 | 步骤 8 黑板位存疑 | 两片 3023 装主板两端底面 z∈[0,1)/[9,10)，紧接前后轮销板端（p15 像素实测：黑板-轮销-底托-轮销-黑板） | 57G p15 像素实测（441/480/559/638/679，26.5px/格） |

## 3. 步骤 7（两片 6157 轮销板）——阻塞史与解决

23 件阶段曾因 6157 目录保守碰撞盒阻塞而缺件（当时按协调者裁定以 (a) 方案暂缺，绝不豁免碰撞、不挪错误位）。
**后续目录几何独立核查将 6157 替换为 LDraw 精确多盒（17 盒），阻塞解除，两片已原位补装（v5，25 件）**。
历史阻塞证据保留于 6157-blocker.json（原失败记录 + v4 勘误 + snap 实证正确位）；复现脚本 .tmp/p57-model-60249/repro-6157.mjs。

- 当时估位：底面装主板 z∈[1,3)/[7,9)（后左/前右错位，studs 对齐主板底孔 x=0.5/1.5, z=1.5/2.5 与 7.5/8.5），黑板紧接两端 z∈[0,1)/[9,10)。
- 阻塞史：6157 旧目录盒含两片端部凸起（本体上方 local x∈[0,1) 高 0.5 片、x∈[2,3) 高 1 片），任意 x 平移下总有一片落在
  2 格宽主板板体内 → add 报穿模；装 4×8 底面则与弧面砖/红面板相交。
- 解除：目录几何独立核查替换为 LDraw 精确多盒后，snap 解算并安装成功（见 v5 模型与 recheck-25.json 25/25）。
- 历史证据：`6157-blocker.json`（原失败记录 + v4 勘误）；脚本 `.tmp/p57-model-60249/repro-6157.mjs`。

## 4. 坐标与朝向约定（正立车体、车头=+z、地面 y=0）

| 部件 | at / rot | 占位 |
|---|---|---|
| 3832 主板（72 深蓝灰） | [0,1,0] rot90 | x∈[0,2) z∈[0,10) y∈[1,2) |
| 32000 黑砖（0） | [0,2,0] rot0（孔朝 ±z） | x∈[0,2) z∈[0,1) y∈[2,5) |
| 47457 后/前弧面砖（71） | [0,2,1] rot0 / [0,2,7] rot180 | 高缘 z=1 / z=9（各朝外），y∈[2,4) |
| 15573 跳线板 ×2（19 沙） | [0,2,3] / [0,2,6] rot0 | 跨两列，行 z∈[3,4)/[6,7)，中央凸点 (1,·,3.5)/(1,·,6.5) |
| 2431 红光面板（4） | snap → [0.5,3,3] rot270 | x∈[0.5,1.5) z∈[3,7) y∈[3,4) |
| 3031 底托（2 绿） | [-1,0,3] rot0 | x∈[-1,3) z∈[3,7) y∈[0,1) |
| 墙列 3005/32064/3005（2 绿） | [-1,1,3] / [-1,1,4] rot90 / [-1,1,6]；x=2 同 | y∈[1,4)，十字孔朝 ±x |
| 3035 上盖（2 绿） | [-1,4,1] rot90 | x∈[-1,3) z∈[1,9) y∈[4,5) |
| 滚刷支架 3710/3024×2/48336/3710 | [-1,2,9] / [-1,3,9]&[2,3,9] / [0,3,9] / [-1,4,9] | y∈[2,5)，跨尾行 x∈[-1,3)，把柄朝 +z |
| 6157 轮销板 ×2（71） | **已装**：[-0.5,0,1]（后左）/ [-0.5,0,7]（前右）rot0，底面凸点平台插主板底孔，轮销朝 ±x | 后左/前右错位 |
| 3023 黑板 ×2（0） | [0,0,0] / [0,0,9] rot0 | y∈[0,1)，z∈[0,1)/[9,10) |
| 30363 斜板（71） | [0,5,5] rot0 | x∈[0,2) z∈[5,9) y∈[5,8)，抬起端朝车尾 |

## 5. 校验与核对

- `validate --seam-audit --motion-audit --assembly-audit`（25 件）：**ok=true，0 errors，0 warnings**，
  六个结构审计 code 全零，连通分量=1，BOM 25/25 无碰撞告警（`out/phase57/model-60249/validate-report.json`）。
- **PDF 页数（两种 PDF 务必区分）**：官方原件 `6305219.pdf` 实际 **48 页**（pdfjs 解析 = 逐页渲染 = 夹具 source.pageCount，三方一致；sha256 一致；首轮所引「页树 /Count 明文扫描」为不可靠启发式已弃用）；本模型导出的 **A4 拼装图纸 `phase57-60249-chassis.booklet.pdf` 为 23 页**（按步骤重组的拼装册，与官方原件页数本就不同，不可混比）。核对数据见 `recheck.json`（仅官方 PDF 页数/哈希核对）；**件级对照报告为 `recheck-25.json`（bench-instructions 实跑：9/9 步、25/25 件全命中、颜色 exact 25）**。
- 测试：`node --test test/phase57-60249-model.test.mjs` → 7 pass / 0 fail（离线、无缓存、无既有 out/ 依赖）。
- 导出：viewer（LDraw 实几何）、A4 拼装图纸 PDF、MPD，与 12 张渲染同目录。

## 6. 本轮 viewer/booklet 修复与真实浏览器验证（57J）

**根因**：浏览器端 `geom.js` 无法从 fs 加载 `catalog/assets-v1/overrides`（getBuiltinFs 短路，
构建期 define 注释已如实标注），6157 等覆盖层盒在浏览器缺失 → 导出册的浏览器端校验报
p001×p021/p022 穿模两条（23 页版的第 2 页，复现件已存
`.tmp/p57-model-60249/booklet-with-overlaps-DIAGNOSTIC-ONLY.pdf`，仅诊断用）。
且 CLI embed 的晚注入 `catTag` 会整体覆盖构建期补丁。

**修复（最小化，授权范围内）**：
- `src/viewer/build-utils.mjs`：`buildCatPatchScript` 通用注入覆盖层——读取
  `catalog/assets-v1/overrides/*.json`（全部件，不硬编码），LDU→格换算后作为基础层写入补丁；
  人仔校准叠加其上（优先级：基础合并目录 < 覆盖层 < 人仔校准 < CLI localParts）。
- `build.mjs`：传入 `rootDir`。
- `cli/brickkit.mjs` `embed()`：晚注入改为 `Object.assign(window.__BRICK_CAT_PATCH__||{}, patch)`——
  叠加而非覆盖，保留全部基础层。
- `dist/viewer.html`：重建（旧件已备份至 `.tmp/p57-model-60249/viewer-html-backup-20261222-171340/`）。

**验证（真实浏览器 = booklet 生成走 playwright chromium 逐页渲染，命令与结果）**：
```text
命令：node build.mjs
      node cli/brickkit.mjs booklet examples/phase57-60249-chassis.brick.json -o out/phase57/model-60249/phase57-60249-chassis.booklet.pdf
核对：pdfjs 逐页文本提取（.tmp/p57-model-60249/booklet-verify.json）
结果：22 页；穿模/重叠字样 0 处；几何包缺失/覆盖层缺失/目录告警 0 处；
      封面 BOM「个零件」与「25 件全」在（pdfjs 分项提取）；核心完整模型视图 1 页；
      校验页 0 页（浏览器端校验 0 告警，23→22 页正是空告警页消失，非删页）。
```

## 7. 交叉验证提示

1. 本轮**已参考答案**：仅按「修正后结果」计分；首轮冻结产物（`out/phase57/chassis/initial/`、
   `independent-first-check.json`）未改动，可作独立对照。
2. 步骤 7 的 23 件缺件阶段为 **builder 保守碰撞盒阻塞史**：v4 snap 实证正确位、v5 已原位补装两片（见 §3/§6）；
   目标位、snap 解算位、碰撞盒、全部备选位排除记录见 `6157-blocker.json`。
3. 步骤 4 红光面板、步骤 8 黑板的半格/底面位均由 snap 或底孔扣合实证，无手填小数。
4. 渲染比对：`render-manual-p16.png`（az115/el28）与官方 p16 同角度——错位轮销板（左后/右前）、
   30363 低端贴黄柄、48336 单管把柄均一一对应。
5. 实跑件级对照：`node tools/bench-instructions.mjs examples/phase57-60249-chassis.brick.json --fixture bench/fixtures/instructions/60249-chassis-6305219.json --pdf .tmp/p57-official/6305219.pdf --steps 1-9 --variant 60249-street-sweeper-6305219 --out out/phase57/model-60249/recheck-25.json` → 9/9 步 pass、25/25 件命中、颜色 exact 25。
