# reconstructions/ —— 项目内全部还原模型归档

> 本目录由 `node tools/archive-reconstructions.mjs --apply` 生成，**请勿手工改文件名**；要改名就改脚本里的规则再重跑。
> 逐文件来源与证据见 [MANIFEST.csv](MANIFEST.csv)（5110 行）。

## 命名规范

```
<模型名>_还原的模型_<还原所用AI模型>_<还原日期>_工具-<是|否|未记录>.brick.json
```

| 字段 | 取值 | 依据 |
|---|---|---|
| 模型名 | `meta.name`，没有就用文件名（`state-0012` 这类弱名会补上父目录） | 模型自述 |
| 还原的模型 | 固定字面量，标识「这是实物/套装的还原件，不是零件示意或测试夹具」 | — |
| 还原所用 AI 模型 | `gpt-6.2-sol` / `deepseek-v4.1-flash` / `minimax-m4` / `qwen4-max` / `step-5` / `6.1luna` / **`未记录`** | 路径规则（`out/tier-eval-*/<model>/`、`out/audit-*-gpt62sol/`…）或 `meta.author` |
| 还原日期 | `YYYY-MM-DD` | `meta.createdAt` > `meta.generatedAt` > 路径日期（`run-20261026`、`closeout-20261103`…） > 文件 mtime |
| 使用项目工具 | **是** / **否** / **未记录** | 是：`meta.buildScript/generator/scaffold/buildTrace/photoSet` 或同级 `diff/report.json`、`*.validate.json`、`diagnose.json`；否：`.tmp`/`.tmpwork`/`test` 下且无任何工具证据；其余未记录 |

**为什么要写「未记录」**：本仓库早期产物的 `meta` 里没有 AI 归属字段（5,347 个文件里只有 181 个写过 `createdAt`、80 个写过 `createdBy`）。标准是「宁可写未记录，也不编一个看起来合理的小写」——同 `docs/model-tier-standard.md` §5.2 的口径。

## 统计

- 源文件 **5340** 个 → 唯一内容 **5110** 个（字节级重复 230 个，实体只留一份，来源全在 MANIFEST）
- 体积约 **54.0 MB**
- 日期有据（非 mtime 兜底）：**4665 / 5110**

### 按「还原所用 AI 模型」

| AI 模型 | 件数 |
|---|---:|
| 未记录 | 5092 |
| gpt-6.2-sol | 6 |
| minimax-m4 | 4 |
| deepseek-v4.1-flash | 2 |
| qwen4-max | 2 |
| step-5 | 2 |
| 6.1luna | 1 |
| minimax | 1 |

### 按「是否使用项目工具」

| 取值 | 件数 |
|---|---:|
| 未记录 | 4568 |
| 是 | 514 |
| 否 | 28 |

### 按类别

| 类别 | 件数 |
|---|---:|
| 轨迹快照 | 4364 |
| 过程稿/其它 | 460 |
| 夹具/临时 | 142 |
| 成品/历史版本 | 78 |
| 评测/基准产物 | 56 |
| 引擎回环测试 | 10 |

### 建议先看的正本（成品入口）

- `林间小屋（示例）_还原的模型_未记录_2026-10-24_工具-是__examples-cottage.brick.json`
  ← `examples/cottage.brick.json`
- `粉紫灯笼（v10-·-45°-对角双轴镜像对称-+-21-片轴向对齐-+-端盖穿芯咬合）_还原的模型_未记录_2026-11-05_工具-是.brick.json`
  ← `examples/lantern.reconstructed.v10.brick.json`（与该文件字节相同，实体归并到 `examples/lantern.reconstructed.brick.json`）
- `机甲实物重建-·-连接重算基线_还原的模型_未记录_2026-11-29_工具-是.brick.json`
  ← `examples/mecha.reconstructed.brick.json`
- `黄灰小飞船_还原的模型_未记录_2026-11-21_工具-是.brick.json`
  ← `out/yellow-gray-spaceship/yellow-gray-spaceship.brick.json`
- `31058-威猛恐龙-T-Rex（说明书还原-v6）_还原的模型_未记录_2026-10-25_工具-是__examples-trex.reconstructed.brick.json`
  ← `examples/trex.reconstructed.brick.json`
- `60239-官方说明书-v3-—-整车-91-件完整验证_还原的模型_未记录_2026-11-29_工具-是.brick.json`
  ← `examples/60239.brick.json`
- `31062-机器小鸟-Robot-Bird（第-3-变型-·-说明书还原）_还原的模型_未记录_2026-11-29_工具-是.brick.json`
  ← `examples/31062-bird.brick.json`

## 归档口径

- **`未记录` ≠ `未使用`**：早期产物没有留下 AI 归属/工具证据字段，只能如实写 `未记录`。要补，就给 `meta` 加 `aiModel` / `createdAt` / `buildScript`，重跑本脚本即可自动回填。
- **含程序生成的课程轨迹**：`out/prd-v2/**/trajectory/**/states/*.brick.json` 共 4364 件，是「程序按族生成的训练/回归轨迹快照」，不是实拍还原件；按要求一并收录，靠文件名里的 `state-00NN` 与 MANIFEST 的「类别」列区分。
- **只复制不搬迁**：原件留在 `examples/`、`out/`、`archive/` 等处。`examples/lantern.reconstructed.v10.brick.json` 等被 8 个测试文件与 `tools/*.mjs` 按路径引用。
- **含历史版本**：同名模型的不同版本（灯笼 v3–v10、60239 stage1/2、飞船各 attempt…）内容不同 → sha256 不同 → 各自独立成件，全部保留。
- **含坏样本**：`examples/60239.fixed.brick.json`（overlap×19 / floating×1）是负样本夹具，同样归档并在此声明其用途，避免被误当成品。
- **重复只留一份实体**：`audit/**`、`out/v1-closeout/**`、`out/closeout-20261103/source/**` 里的快照副本与正本字节相同，实体归并到正本（`examples/` > `archive/` > `work/` > `out/` 优先级），路径全部记在 MANIFEST。

## 复核

```bash
# 任意一件都应 errors: []（历史上故意保留的负样本除外）
node cli/brickkit.mjs validate "reconstructions/<文件名>" --seam-audit --motion-audit
```
