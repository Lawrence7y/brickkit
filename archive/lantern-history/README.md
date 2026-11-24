# 灯笼（lantern）历史版本归档

本目录**只是历史存档**，不是当前工作基线，也不参与任何测试或构建。

## 为什么归档

灯笼模型已经迭代到 v10，并已确立两个必须原地保留的版本：

| 文件 | 角色 | 位置 |
|---|---|---|
| `examples/lantern.reconstructed.v10.brick.json` | **黄金基线**（负样本对照的"正确解"） | `examples/`（原地） |
| `examples/lantern.observations.v10.json` | v10 观察清单 | `examples/`（原地） |
| `examples/lantern.reconstructed.v9.brick.json` | **负样本**（防锚定基准的"错误解"） | `examples/`（原地） |
| `examples/lantern.observations.v9.json` | v9 观察清单 | `examples/`（原地） |
| `scripts/gen-lantern-v10.mjs` | v10 搭建脚本 | `scripts/`（原地） |

`test/anti-anchor-benchmark.test.mjs` 用 **v9 作负样本、v10 作黄金基线**，两者必须留在 `examples/`，
不能移动。除此之外的 **v2~v8** 中间迭代版本只对"当初为什么走错、后来怎么纠正"有溯源价值，
留在 `examples/` 会与 v9/v10 混淆（新人接手时极易把 v3/v4 的旧零件编号与 `"status": "proven"`
断言当成有效结论 —— 这正是 AGENTS.md 第三条红线「换员防锚定」要防的事）。

因此把 v2~v8 的模型、观察清单、照片清单与全部旧生成脚本收进本目录，让 `examples/` 只剩
当前有效基线。

## 被谁取代

- `lantern.reconstructed.v3 ~ v8.brick.json` → 被 `examples/lantern.reconstructed.v10.brick.json` 取代
  （v9 是刻意保留的负样本，不是"更旧的版本"，所以不在本目录）。
- `lantern.observations.v2 ~ v8.json` → 被 `examples/lantern.observations.v10.json` 取代。
- `lantern.photos.v2.json`、`lantern.photos.v3.json` → 被 `examples/lantern.photos.gt.json`
  （黄金真值机位清单）与 `examples/lantern.photos.json` 取代。
- `gen-lantern.mjs`、`gen-lantern-symmetric.mjs`、`gen-lantern-v2.mjs ~ gen-lantern-v9.mjs`
  → 被 `scripts/gen-lantern-v10.mjs` 取代。

## 如何取回

本目录是普通工作区文件，取回只需复制回 `examples/`（若已提交，也可用 git 直接取历史版本）：

```bash
# 方式一：从工作区复制
cp archive/lantern-history/lantern.reconstructed.v5.brick.json examples/

# 方式二：从 git 历史取（归档前的提交里路径仍是 examples/）
git show <归档前的提交>:examples/lantern.reconstructed.v5.brick.json > /tmp/v5.json
```

取回后如需重新运行旧搭建脚本，注意脚本里的相对路径（`../src/core/builder.js`、`../catalog/parts.json`）
是按 `examples/` 层级写的，**从本目录直接运行会解析失败**，必须复制回 `examples/` 再执行。

## 注意

- 归档内容**未做任何修改**，是 `git mv` 原样搬移。
- 这里的旧 `observations` 里可能存在已被后续版本推翻的结论（v9 负样本正是为了暴露这类错误）。
  引用前请按 AGENTS.md 第三条「换员防锚定铁律」先跑 `diff` / `check-observations` / `convert-diagnose`。
- `audit/clean-rebuild-20261102/` 下的历史快照自带这些文件的副本，是独立存档，未随本次归档改动。
