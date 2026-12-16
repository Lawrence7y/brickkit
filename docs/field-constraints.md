# 字段约束（Phase 39）

三个只读纠错命令都可选用同一份字段声明来限制**本次搜索范围**。它只降低建议的自由度：
声明不是几何真值、身份确认、照片解读或写权限，也不会解除模型里已有的锁定、机构保护、
支撑依赖、Snap 依赖和物理可行性门禁。照片、颜色、候选排名与任何算法观察都不能授予权限。

## 适用命令

- `suggest-corrections`
- `suggest-group-corrections`
- `suggest-joint-corrections`

未传 `--field-constraints` 时，这三个命令的输出与旧版一致：没有 `fieldAudit`，也没有
`fieldChecks` / `fieldDeltas`。传入后，命令先严格校验声明，再只在真实试换队列里放行被允许的
字段变化，并汇总新的 `fieldAudit`。如果物理阶段没有返回本轮 `fieldChecks`，命令失败关闭，不会
退化成旧版结果。

## 声明格式

文件名任意，推荐 `fields.json`。键必须完全匹配，不能多键、少键或带注释：

```json
{
  "format": "brickkit-field-constraints/1",
  "modelSha256": "<64 位小写十六进制>",
  "entries": [
    {
      "partId": "legL",
      "authority": "user-confirmed",
      "confirmed": ["identity", "color", "orientation"],
      "search": ["position", "connection"]
    }
  ]
}
```

- `modelSha256`：模型文件**原始字节**的 SHA-256 小写十六进制摘要。CLI 会自己计算并校验；
  API 调用方必须传入同一个小写摘要。声明中的摘要与实际字节不一致时直接失败。
- `entries`：每条对应模型中一个真实实例 `id`；同一实例只能出现一次，未知或重复实例失败。
  空数组 `[]` 合法，只做来源审计，不新增限制；未列出的实例保持旧版行为。
- `authority`：只能是 `user-confirmed`。它仅描述输入来源，不是加密身份认证。
- `confirmed`：已由用户确认、必须保持现状的字段。它不会替换模型几何或零件号。
- `search`：本轮允许只读搜索的字段；必须是 `identity`、`position`、`orientation`、
  `connection` 的子集。`color` 与 `mechanism` 禁止放进 `search`。
- 两个数组都必须存在、元素唯一、互不重叠；可以为空。其他字段值、未知键、重复项都失败关闭。

可声明的六个维度：

| 字段 | 含义 |
| --- | --- |
| `identity` | 实例的零件设计/件号 |
| `color` | 实例当前颜色 |
| `position` | 平移位置，包括 `at`、`rootAt`、`snot` 所在层 |
| `orientation` | 朝向与转向，包括 `rot`、`up` 以及相关的 Snap 朝向 |
| `connection` | 真实接触端点变化：邻居、连接器索引、stud/receptor/under、Snap `on`/`along` 等 |
| `mechanism` | 机构/运动约束声明；只能出现在 `confirmed`，不能授权搜索 |

语义细则：

- 平移可能同时改变 `position` 和 `connection`：移到不同凸点/孔位必须同时允许两者。
- 刚性移动一组零件时，组内成员相对接口不变的内部连接不算连接变化；外部支撑接触变化仍受约束。
- 静止支撑件不能靠“没有移动”绕过连接审计；若声明冻结了连接，其另一端的接触变化同样会被拒绝。
- `status:confirmed`、`user-confirmed` 的 `lockedFacts`、模型/观察清单里的用户真值锁、手动组锁、
  机构保护、Snap/Mount/锚装依赖和既有物理门禁始终独立生效；字段声明不能把它们解锁。
- 观测到的颜色、照片关联和目录候选只写入审计证据，不构成正向确认。

## 本地生成摘要与声明

在 `$PHOTO_ROOT` 下保留模型和照片素材；以下示例不写回模型：

```bash
export PHOTO_ROOT="${PHOTO_ROOT:-$PWD}"
MODEL="$PHOTO_ROOT/model.brick.json"
node -e 'const fs=require("fs"),c=require("crypto");console.log(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' "$MODEL"
```

把上一条命令输出的 64 位小写摘要填入 `modelSha256`。CLI 用法：

```bash
node cli/brickkit.mjs suggest-corrections "$MODEL" \
  --photos "$PHOTO_ROOT/photos.json" --dir "$PHOTO_ROOT" \
  --field-constraints "$PHOTO_ROOT/fields.json"

node cli/brickkit.mjs suggest-group-corrections "$MODEL" \
  --photos "$PHOTO_ROOT/photos.json" --dir "$PHOTO_ROOT" \
  --group-id module:tower --field-constraints "$PHOTO_ROOT/fields.json"

node cli/brickkit.mjs suggest-joint-corrections "$MODEL" \
  --photos "$PHOTO_ROOT/photos.json" --dir "$PHOTO_ROOT" \
  --group-id module:tower --field-constraints "$PHOTO_ROOT/fields.json"
```

`--field-constraints` 也可以直接接内联 JSON 对象；文件与内联内容都必须是严格 JSON。
CLI 先解析并校验声明，再读取照片和观察输入；参数重复、缺值返回退出码 2，坏声明、摘要不匹配
或阶段失败返回 1，正常完成或如实弃权返回 0。

直接调用 API 时必须同时提供原始对象和真实摘要：

```js
import { suggestCorrections } from './src/core/repair/suggest-corrections.js';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const modelBytes = readFileSync(process.env.MODEL_FILE);
const result = await suggestCorrections(
  JSON.parse(modelBytes.toString('utf8')), photoSet, catalog,
  {
    dir: process.env.PHOTO_ROOT,
    modelSha256: createHash('sha256').update(modelBytes).digest('hex'),
    fieldConstraints: parsedFieldsJson,
    observations: observationsJson ?? null,
  },
);
```

## 输出

启用后顶层多出 `fieldAudit`。以下 JSON 是**报告节选**：为便于阅读只保留一个已声明实例，
省略了其余 `parts` 行和 `fieldAudit.stats`；真实报告中的 `parts` 覆盖全部模型实例，
`fieldAudit.stats` 也非空。

```json
{
  "format": "brickkit-field-audit/1",
  "parts": [
    {
      "partId": "legL",
      "confirmed": ["color", "identity", "orientation"],
      "search": ["connection", "position"],
      "held": ["mechanism"],
      "listed": true,
      "legacyLocks": [],
      "evidence": {}
    }
  ],
  "checks": {
    "examined": 6,
    "blocked": 5,
    "byField": { "orientation": 5 },
    "examples": [
      {
        "code": "field-change-forbidden",
        "partId": "legL",
        "field": "orientation",
        "msg": "orientation 未在声明的 search 中被允许，禁止修改（零件 legL）"
      }
    ],
    "omitted": 4
  }
}
```

`parts` 覆盖全部模型实例。`listed=false` 表示该实例未列出；它的 `search:[]` 只表示“没有本轮
声明”，不是被字段约束冻结。`held` 是既非确认也非搜索的保守保留字段。`legacyLocks` 汇总该实例
在既有模型中生效的全部锁与保护记录：既包括手动/用户/旧版锁（如 `lock-explicit`、
`lock-confirmed`、`lock-facts`、`lock-explicit-group`、`lock-facts-group`），也包括结构依赖与
保护（`mechanism` 机构/斜装运动保护、`lock-support` 显式支撑/装配约束、`unsupported` 未核实
挂接/斜装保护，以及 `lock-dependency` 的 Snap `on`、mount、subassemblyAnchor 父件依赖）。
因此 `legacyLocks` 不是“只有人工锁”的清单，不能当作实例被人工锁死的证据；这些行是既有保护
来源的审计记录，不表示实例所有字段都被冻结，也不表示它所在的整组不能整体刚性移动——具体
哪些变化可进行仍由既有物理门禁和本轮字段声明决定。`evidence.structure` 另列结构关系摘要，
不是结构事实的唯一来源。`evidence` 只收录本次实际提供的照片、颜色、目录候选和几何依赖摘要；
照片编号与哈希只是投影证据来源，不是身份或权限证明。

`fieldAudit.stats` 中的 `parts` 是模型实例总数，`listed` 是声明条数。`legacyLocked` 统计
`legacyLocks` 至少含一行的实例数（任意类别的行都计入），`legacyLockIssues` 是这些行的总数；
`manualLocked`、`confirmedLocked`、`userFactLocked`、`groupLocked`、`mechanismProtected` 等按来源
类别分别计数，类别之间可以重叠（同一实例可同时出现在多个计数中），不能相加当作实例数。
`partsWithPhoto` 统计有照片关联或观察记录的实例（`evidence.photo.observations > 0` 或 `photoIds`
非空）；`partsWithUsableObservations` 只统计其中存在可用观察的实例（`usableObservations > 0` 或
`usableObservationPhotoIds` 非空），有照片不等于有可用观察。

`checks` 描述字段分析，不等于物理预算：`examined` 是已分析的候选变化集数量（同一方案重复出现也
重复计数），`blocked` 是因至少一个未授权字段而被拒绝的候选数，`byField` 按每条违规记录
（提议、实例、字段）计数。因此单个字段计数可以大于 `blocked`：若 552 个被拒提议各改变 4 个
受限实例的 `orientation`，则 `byField.orientation` 为 2208，而 `blocked` 为 552。真正消耗试换预算的
次数见 `stats.stages.physical.evaluated`；零预算时它可以为 0，即使 `examined` 很大。

`examples` 是去重后的有界诊断示例；`omitted` 包含超出示例上限的记录，也包含内容相同而被折叠的
重复记录。合法报告中 `examples.length + omitted` 等于所有违规记录数，也等于 `byField` 各值之和；
上面的节选示例共分析 6 个候选、拒绝 5 个，全部违规记录都是 `orientation`（共 5 条），列出 1 条、
省略 4 条。`fieldDeltas` 保留在可行试换行里，可能包含被连带检查的静止支撑实例。

只要 `blocked > 0`，报告会出现 `field-candidates-excluded`。只有 `blocked === examined` 且
`examined > 0` 时，才会追加 `field-all-candidates-blocked`：本轮所有已检查候选都被字段约束拒绝。
`field-permitted-candidates-insufficient` 只在 `0 < blocked < examined` 且本轮没有形成任何可行复核
候选（`feasibleCount === 0`）时出现，说明仍有通过字段检查的候选，只是因零预算、物理校验或证据
不足未能成为复核候选；若 `feasibleCount > 0`，即使后续排名没有胜出候选，也不会给出该警告；
`blocked === 0` 则不产生任何字段弃权警告。无论哪种情况，都不会把弃权误称为“全部被字段阻断”。
`confirmed` 与未声明的 `held` 字段都保持冻结；请先人工复核声明是否与真实不确定字段一致，命令
不会自行放宽确认事实。报告不会把受限候选送入视觉证据或排名，也不会给出“通过验证”的结论。

报告只包含紧凑编号、计数和中文说明，不包含原始模型、原始照片、绝对路径、二进制、时间戳或
私人来源数组。本功能只做只读审计；文档与报告都不声称在保留集上运行过评估，也不声称任何识别
准确率。
