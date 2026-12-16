# Phase 39 字段约束独立验收报告

## 1. 验证拆分与范围

本报告严格区分两类验证：

1. **便携测试（默认套件）**：`test/phase39-field-constraints.test.mjs`，9 个强制用例（E01–E09）。
   测试完全自包含：自造解析几何投影与前景掩膜、真实 `cli/brickkit.mjs`、真实装配校验器；不读取 `PHOTO_ROOT` 或其他私有环境变量，不引用私有绝对路径，不依赖任何 `out/` 下的预存模型、照片或结果，也不向仓库 `out/` 写文件。每个用例只在 `os.tmpdir()` 下用 `fs.mkdtempSync` 创建临时目录，并在 `finally` 中删除。E09 是三条真实 CLI 模式的便携解析对照，不是真实照片实验。

2. **本地真实 flight 实验（独立脚本，不属于默认测试）**：`out/phase39/acceptance/flight-audit.mjs`。
   这是只在本地手动运行的 Node 脚本，必须由调用进程提供 `PHOTO_ROOT` 环境变量；脚本内没有绝对路径回退，缺失即失败退出。它不属于 `node --test` 套件，也不被任何默认测试调用或读取；仅在 `out/phase39/acceptance/` 下写入本次本地实验的输出与日志。真实模型、照片清单、观察清单、前景掩膜与自定义零件包只通过本地脚本处理，不进入便携测试。

本次验收不读取预存的守卫、证据或报告，不联网、不构建、不运行全局套件、不写 Git，也不改动生产代码、既有测试、用户数据、基准或照片。

本次独立产物只有：

- `test/phase39-field-constraints.test.mjs`：便携验收测试，9 个强制用例，无 `skip`/`todo`，无私有路径或 `out/` 依赖。
- `docs/phase39-verification.md`：本报告。
- `out/phase39/acceptance/`：本地草稿目录，包含便携套件日志、本地真实 flight 脚本 `flight-audit.mjs` 及其输出 `flight-summary.json`、`flight-input-hashes.json`、`flight-empty-entries.json`、`flight-audit-run.log`。默认便携测试不向该目录或其他 `out/` 路径写入。

## 2. 便携测试执行

五个 Phase 39 套件按以下顺序**串行**执行，每个套件使用 `--test-concurrency=1`，并在 `PHOTO_ROOT` 未设置（`env -u PHOTO_ROOT`）的环境下运行：

```bash
env -u PHOTO_ROOT node --test --test-concurrency=1 test/field-constraints.test.mjs
env -u PHOTO_ROOT node --test --test-concurrency=1 test/field-deltas.test.mjs
env -u PHOTO_ROOT node --test --test-concurrency=1 test/field-guard.test.mjs
env -u PHOTO_ROOT node --test --test-concurrency=1 test/field-constraints-cli.test.mjs
env -u PHOTO_ROOT node --test --test-concurrency=1 test/phase39-field-constraints.test.mjs
```

原始输出保留在 `out/phase39/acceptance/suite-*.log`。本次结果：

| 套件 | tests | pass | fail | skipped | duration_ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| `field-constraints.test.mjs` | 15 | 15 | 0 | 0 | 146.2146 |
| `field-deltas.test.mjs` | 18 | 18 | 0 | 0 | 334.5846 |
| `field-guard.test.mjs` | 13 | 13 | 0 | 0 | 5665.7454 |
| `field-constraints-cli.test.mjs` | 12 | 12 | 0 | 0 | 23686.9017 |
| `phase39-field-constraints.test.mjs` | 9 | 9 | 0 | 0 | 40705.5017 |
| **合计** | **67** | **67** | **0** | **0** | — |

数值失败断言为 **0**，跳过为 **0**。运行期间仓库 `out/` 下除本验收草稿日志外没有新增或改动文件；`phase39-field-constraints.test.mjs` 只使用 `os.tmpdir()` 临时目录并在结束后清理。真实模型的 0 试换是实际状态，不是把失败改写成通过。

## 3. 便携验收类别

`test/phase39-field-constraints.test.mjs` 的九个强制类别及作用：

| 类别 | 覆盖点 |
| --- | --- |
| E01 | 默认预算 24 下四件联合突破、精确最终位姿、真实字段增量、静止支撑第二端点、证据计数保持、严格重放和输入不写回 |
| E02 | 冻结 `base.connection` 后全部候选在物理试换前被拒，无试换、无视觉证据、无排名候选 |
| E03 | 仅确认、全保留、允许搜索三种声明范围的审计字段和实际候选数均不同 |
| E04 | 单件命令：未授权身份替换被拒而允许的真实平移保留；显式允许 `identity` 后替换才进入试换 |
| E05 | 整组命令与零预算：混合权限审计真实拒绝部分候选；零预算不产生候选且不误称全部字段阻断 |
| E06 | 模型显式锁、`observations.lockedFacts` 用户真值锁、机构保护均不因字段声明而被绕过 |
| E07 | 重复实例、过期摘要、`search` 含禁用字段、字段重叠、假 authority、未知键全部失败关闭 |
| E08 | 未列出实例与 `entries:[]` 审计等价：规范化结果相同，不新增限制 |
| E09 | 便携解析对照：三条真实 CLI 模式（`suggest-corrections`、`suggest-group-corrections`、`suggest-joint-corrections`）在无声明与 `entries:[]` 审计侧车下，模型摘要绑定一致、规范化实质输出逐项相同、原始报告因审计加入而哈希不同、`applied=0` 且 `identityAccepted=false`；陈旧摘要以 `field-constraints-digest-mismatch` 失败关闭 |

E01–E08 的夹具使用 `41539`、`3039`、`3022`、`3020`、`3024` 等真实目录件生成的模型；图像由测试内独立正交投影栅格器从同一组解析盒体生成四个独立朝向，再编码为 PNG 与前景掩膜。投影只用于产生轮廓假设，不作为身份确认。E09 同样使用该便携解析夹具，不读取本地照片目录或任何本地真实 flight 输入。

## 4. 四件联合突破与字段边界

基线相对真值整体错一凸点。结构闭包验证得到 `['legL','legR','span','tip']`，无阻断；默认 `--max-trials 24` 下：

| 指标 | 无声明 | 允许范围 |
| --- | ---: | ---: |
| `stats.trialBudget` | 24 | 24 |
| `stats.stages.physical.evaluated` | 24 | 16 |
| `fieldChecks.examined` | 不输出 | 682 |
| `fieldChecks.blocked` | 不输出 | 552 |
| `byField.orientation` | 不输出 | 2208 |
| `checks.omitted` | 不输出 | 2204 |
| 复核候选 | 1 | 1 |

`fieldChecks` 的计数含义：`examined` 是经字段守卫检查的候选变化集数量（含重复提议，不含中止后的调用）；`blocked` 是其中因至少一个未授权字段而被拒绝的候选提案数；`byField` 按“被拒提案 × 成员零件 × 违规字段”逐项计数，即每个被拒提案对每个发生未授权变化的成员零件和每个违规字段各记一条违规记录。本场景 552 个被拒提案每个都同时改动 `legL`、`legR`、`span`、`tip` 四件的 `orientation`，而 `orientation` 未在任一成员的 `search` 中允许，因此 `byField.orientation = 552 × 4 = 2208`；有界示例只保留前 4 条，其余 `2208 - 4 = 2204` 记入 `omitted`。

允许范围为 `base` 只搜索 `connection`，`legL/legR` 搜索 `position,connection`，`span/tip` 只搜索 `position` 且 `orientation` 保持保留。获胜行 `joint-trial-002` 的四件最终 `at`、`rot`、`up` 与 `snap.on/stud/receptor/under` 全部精确等于真值；`legL/legR` 与 `base` 的边界凸点端点实际改变；严格重放后非成员 `base`、`marker` 与基线逐字段相同。

真实字段增量为：

```text
base  -> [connection]
legL  -> [connection, position]
legR  -> [connection, position]
span  -> [position]
tip   -> [position]
```

这同时验证两点：联合刚性平移时 `span`、`tip` 的内部接口在相对索引空间不变，因此不需要也不能凭“运动”误报成 `connection`；静止的 `base` 虽未作为成员移动，其另一端接触点改变仍被审计为 `connection`。获胜证据的 `supportViews=2`、`regressViews=0`、`netPixels=3224` 在无声明与允许范围下逐项一致；`comparisons` 的试换编号集合严格等于可行试换集合，未授权的转向候选没有进入视觉或排名。

冻结 `base.connection` 的控制得到 `examined=682, blocked=682`，`byField={orientation:2208, connection:682}`，`evaluated=0`，`trials=0`，`comparisons=0`，并出现 `field-all-candidates-blocked`；诊断示例明确指向静止 `base` 的 `connection`。

确认范围的差异同样可复现：`legL` 仅确认 `identity,color,orientation,mechanism` 时，审计的 `held=[connection,position]`，与全部六字段确认的 `held=[]` 和允许 `connection,position` 的 `search` 行不同；前两者均无四件联合获胜候选，后者保留 1 个。确认、保留、允许没有被混为同一状态。

## 5. 三条命令与负向控制

- 单件：拒绝身份搜索时 `examined=2120, blocked=2064`，其中 `identity=1896, orientation=1584`；16 个试换全部是保留零件号的平移，16 个可行。显式允许 `identity` 后 `blocked=1584`，24 个试换中有 16 个真实替换进入队列。允许的颜色字段始终未被加入搜索。
- 整组：`module:bridge` 的混合范围得到 `examined=240, blocked=192`（全部为 `orientation`），仍有 14 个允许候选被实际执行。零预算保持同样计数但 `evaluated=0, trials=0`，并给出 `field-permitted-candidates-insufficient`，没有误报 `field-all-candidates-blocked`。
- 硬锁：显式 `locked`、`observations.lockedFacts` 用户真值锁、机构成员三种情况下均为 `trials=0, evaluated=0`；审计仍保留相应人工锁或机构来源，声明没有把它们改写成可搜索字段。
- 坏声明：六类非法声明全部退出码 1、结构化错误码分别为 `field-constraints-part-id-duplicate`、`field-constraints-digest-mismatch`、`field-constraints-search-field-unsupported`、`field-constraints-field-overlap`、`field-constraints-authority-invalid`、`field-constraints-entry-keys-invalid`；零预算下也不产生试换或成功审计。
- 审计等价：`entries:[]` 与未列出实例的规范化结果 SHA-256 同为 `4cc8d6d96554b2f2fc9562f18b84039ab4b09f285fefceb70361e15156765a04`；`fieldChecks={examined:682,blocked:0,byField:{},examples:[],omitted:0}`，没有把“未声明”伪装成冻结。

所有命令的 `applied=0`、`identityAccepted=false`；夹具内模型、照片、掩膜、观察文件、声明文件在命令前后哈希一致，报告不含临时绝对路径、二进制或原始资料。

## 6. 本地真实 flight 实验（独立脚本，非默认测试）

真实 flight 实验已从默认测试移出，保留在独立本地脚本 `out/phase39/acceptance/flight-audit.mjs`，不再硬编码照片目录，也不存在绝对路径回退。脚本只接受本地进程环境变量 `PHOTO_ROOT`，缺失即抛错；默认便携测试不调用它，也不依赖它的任何输出或本地 flight 输入。

脚本使用本地被忽略的真实 flight 输入：真实模型、照片清单、观察清单、6 张前景掩膜、自定义零件包 `parts.json` 与 8 个自定义几何 `.dat` 文件，以及 `$PHOTO_ROOT` 下由照片清单引用的 21 张原始照片。输入文件合计 31 个（模型、照片清单、观察清单、21 张照片、6 张前景掩膜、自定义 `parts.json`），另有 8 个自定义几何 `.dat` 文件。复现方式：

```bash
PHOTO_ROOT="<本地照片根目录>" node out/phase39/acceptance/flight-audit.mjs
```

脚本自身完成以下操作并断言结果：

1. 在运行前对 31 个输入文件和 8 个自定义几何文件逐文件计算 SHA-256。
2. 用真实模型**原始字节**的 SHA-256 生成空声明 `entries: []` 的侧车 `out/phase39/acceptance/flight-empty-entries.json`，不制作任何用户确认或字段权限。
3. 分别以完全相同的输入对三条真实 CLI 运行两遍：一次无 `--field-constraints`，一次附加 `--field-constraints out/phase39/acceptance/flight-empty-entries.json`。
4. 断言模型摘要绑定、审计格式、审计行数、`applied=0`、`identityAccepted=false`、无绝对路径泄漏，以及无声明版与审计版的规范化实质输出完全相同、原始报告哈希因审计加入而不同。
5. 运行后重新计算 31 个输入与 8 个自定义几何文件的 SHA-256，确认与运行前逐字节一致，并写出 `flight-summary.json`、`flight-input-hashes.json` 和运行日志 `flight-audit-run.log`。

本次运行结果：模型摘要 `6cbe374f1b9559b2b0cee37da7a6830811e77e5b8a6412283e50886745fa24ff`，空声明侧车摘要 `cdc775c2e25bc1cd18229a22b17e7d2c1398cb97211a8db39f2738ee952f2291`，`inputFiles=31`、`customGeometryFiles=8`，`allAssertionsPassed=true`、`inputHashesEqual=true`、`geometryHashesEqual=true`。

| 命令 | 无声明 SHA-256 | `entries:[]` SHA-256 | 规范化双方 SHA-256 | 审计行 | legacy confirmed |
| --- | --- | --- | --- | ---: | ---: |
| `suggest-corrections` | `c40a5dba89ef5aa509309d2c5af1b674b1751b9adf05f974836a9b38d0e9f9ef` | `0e723cf5dc4ccd7094fecdb956173e0eccc309134229d9fd2e921fddc3f8f4ea` | `979c2c75b449dd5805d56996bf9c73154f63052a0c0e9052340f062100cca802` | 106 | 16 |
| `suggest-group-corrections` | `41fd145b113c8a8fa723e11468b3c0e10dca706c7401d0ccff5b66743db526ef` | `b38f8c5efb7df284f634f347508cd9a4855090a467fa3cab9b76966466874c1e` | `35045dd127447ac8415ddb3fa8dfcd98c16151f29ed5b346d52f6c75fa50ffc7` | 106 | 16 |
| `suggest-joint-corrections` | `4c5b95dc2d792b74484bedcaaf55cfadee533ad9f225acc9014e415bd15f5386` | `6da597b200ad8888dba3b94334611d173cf80bba6eb454cf8b62ea32632ef992` | `051a19d1e86fa99cd2d03dd7314a5ca0e07953512bbe6b9186fddbab90c69c0e` | 106 | 16 |

“规范化”只移除本次启用字段功能而新增的 `fieldAudit`、`fieldChecks`、`fieldConstraints`、`fieldDeltas` 和字段边界说明/来源提示，保留建议、统计、证据与限制内容。三条命令的原始报告哈希均因新增审计而不同，规范化后的实质输出哈希两侧相同。

真实联合命令有 `77` 个种子、`19` 个组、`19` 个唯一联合；真实整组命令有 `77` 个组。两者的 `trials=0`、`comparisons=0`、`stats.stages.physical.evaluated=0`；联合统计的排除来源仍是 `lock-confirmed=17`、`mechanism=2`。真实单件命令执行了 24 次试换、产生 16 条比较并实际评估 24 次，但 `identityAccepted=false`，没有把试换可行当成身份确认。三条命令的 `fieldChecks` 分别为 `suggest-corrections: examined=80,blocked=0`、`suggest-group-corrections: examined=0,blocked=0`、`suggest-joint-corrections: examined=0,blocked=0`；空声明没有新增任何限制。

## 7. 限制

1. 真实模型的整组与联合试换实际为 0，这是模型当前锁定/机构与物理门禁的结果；本验收没有伪造用户声明、模型状态或试换来制造复核建议。
2. 真实照片只用于审计来源与原样结果对照，不声称识别准确率，也不把轮廓改善解释为实物已验证。
3. 合成夹具的投影和掩膜是解析盒体假设；它验证字段边界、证据隔离与真实 CLI 管道，不替代真实拍摄保真度评估。
4. 便携测试不读取 `PHOTO_ROOT`，可在无照片环境完全自包含运行；本地真实 flight 脚本则要求本地 `PHOTO_ROOT` 存在，缺失时直接失败退出，不会跳过或改写为通过。
5. 声明只对绑定时的模型字节有效；模型字节变化后必须重新计算摘要，否则应失败关闭。
