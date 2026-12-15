# Phase 28 第三轮：Part-F1 路径测试跨平台修正

本轮只做最小测试修正：`test/part-f1-loop.test.mjs`。未改产品代码、其他测试、评分、门槛、配置、Git、构建产物或上一轮快照/记录；未提交、推送、安装或转派，也未重跑全量套件。HEAD 仍为 `59f16d4a8d123fa6dc8192b18b0aac03cc755977`；开始前已跟踪修改为 32 个，结束后为 33 个，新增的 1 个就是本文件。

## 1. 前置证据与契约

第一、二组原始日志均已保留。`out/orca-round2/delivery/final-check/part-f1-loop-d-temp.log` 显示旧测试在 D repo + D TEMP 下 9 tests / 8 pass / 1 fail：第 189 行期望绝对路径 `D:/.../tmp/testtmp/bk-pf1-ok-*/truth/ok.truth.brick.json`，实际为 `../tmp/testtmp/bk-pf1-ok-*/truth/ok.truth.brick.json`。同轮 `part-f1-loop-c-temp.log` 在 D repo + C TEMP 下 9/9 通过，证明旧测试依赖 Windows 跨盘 `path.relative` 返回绝对路径的偶然语义。

实现契约未改：

- `tools/photo-loop/protocol.mjs:132`：`truth = relPosix(root, abs(truthRaw))`；`relPosix`（`:162`）为 `path.relative(root, file).split(path.sep).join('/')`。
- `tools/photo-loop/protocol.mjs:133`：`truthFile = abs(truthRaw)`，保留实际绝对读取路径。
- `tools/photo-loop/stages.mjs:407,497`：`binding.truth` 直接采用上述归一字符串；`:465` 用 `binding.truthFile` 读取真值模型。
- `tools/photo-loop/gates.mjs:421-429`：导出门禁以归一后的 `truth` 字符串判断绑定是否过期。该行为本轮完全未动。

## 2. 最小测试改动

完整差异见 `out/orca-round3/paths/code-diff.txt`，改动仅限三处：

1. `test/part-f1-loop.test.mjs:25`：从 `protocol.mjs` 同时导入 `expectedPartF1Binding`，用于新增的直接绑定单测；没有导入 `relPosix` 或任何生产 helper 来计算测试期望值。
2. 原第 189 行的绝对路径断言改为三项严格断言：
   - `partF1.binding.truth === path.relative(ROOT, layout.truthFile).split(path.sep).join('/')`：断言生产记录口径是 repo 相对 posix 字符串；期望值由 Node 标准库直接计算。
   - `partF1.binding.truth.includes('\\') === false`：断言正斜线格式。
   - `path.resolve(ROOT, partF1.binding.truth) === layout.truthFile`：断言归一字符串仍精确指回同一真值文件，跨盘时采用 Node 平台实际语义。
3. 新增 `expectedPartF1Binding：同根同盘的真值路径归一为相对 posix 且可解析回同一文件`：在临时目录下构造同一个根下的 `repoRoot`、库外真值与库内真值，覆盖绝对路径输入和相对路径输入；断言同盘相对、正斜线、`path.resolve` 回同一文件、`truthFile` 仍为绝对路径。该回归不依赖当前机器是否跨盘。

F1 分数、门槛、缺上界、绑定过期、导出门禁和冻结枚举断言均保留，未跳过、未放松。

## 3. 实际验证命令与计数

全部命令 cwd 为 `/d/Project/brickkit`，只给测试子进程设置 `TEMP/TMP/TMPDIR`，使用新目录；实际 `os.tmpdir()` 写入各日志。

### 3.1 D 盘仓库 + D 盘临时目录（同盘）

```bash
TMP=D:/phase28-round3-postfix-3W1TmA TEMP=... TMPDIR=... \
  node --test test/part-f1-loop.test.mjs
```

`os.tmpdir()` = `D:\phase28-round3-postfix-3W1TmA`；结果：`10 tests / 10 pass / 0 fail / 0 skipped / exit 0`，13,448.2097 ms。日志：`out/orca-round3/paths/post-fix-d-temp.log`。

### 3.2 D 盘仓库 + C 盘临时目录（跨盘）

```bash
TMP=/tmp/phase28-round3-postfix-vVNI4j TEMP=... TMPDIR=... \
  node --test test/part-f1-loop.test.mjs
```

`os.tmpdir()` = `C:\Users\Administrator\AppData\Local\Temp\phase28-round3-postfix-vVNI4j`；结果：`10 tests / 10 pass / 0 fail / 0 skipped / exit 0`，2,744.4134 ms。日志：`out/orca-round3/paths/post-fix-c-temp.log`。

`/tmp` 是 Git-Bash 的 POSIX 视图，传给 Node 后解析为上述 C 盘路径，已按 `os.tmpdir()` 实测核对。

### 3.3 绑定/门禁专项

```bash
node --test --test-name-pattern 'binding|绑定|gate|门槛|过期|F1' test/part-f1-loop.test.mjs
```

同盘 D TEMP；`os.tmpdir()` = `D:\phase28-round3-focused-QZSZOL`；结果：`9 tests / 9 pass / 0 fail / 0 skipped / exit 0`，2,930.1701 ms。日志：`out/orca-round3/paths/focused-binding-gate.log`。正则筛出 9 个相关用例，不是完整 10 项文件计数。

## 4. 代码差异与哈希

- `git diff -- test/part-f1-loop.test.mjs` 原始输出：`out/orca-round3/paths/code-diff.txt`。
- 修正后测试文件 SHA256：`14aa24799a5352104616e4cba0a0e6611fce77268543915cd98ed7540921911e`。
- 产品文件哈希（未改）：`tools/photo-loop/protocol.mjs` `25211c0c…`、`stages.mjs` `81b23971…`、`gates.mjs` `26c6c7ab…`；完整值见 `file-hashes.txt`。

执行过程中有数次 shell 启动失败（未产生命令结果），以及一次在日志目录创建前的相对路径写入失败；这些尝试均未执行测试或产生结果，已用干净重跑覆盖。说明见 `run-notes.txt`，权威结果只取上述三份日志。

## 5. 结论与剩余风险

- 旧测试在同盘 D/D 下因绝对路径断言失败；修正后同盘与跨盘均 10/10 通过，新增同根同盘回归也通过。
- 正式绑定路径契约仍是 repo 相对 posix 字符串，`truthFile` 是绝对读取路径；导出门禁的过期绑定比较行为未变。
- 本轮没有运行全量 `npm test` / `npm run test:all`；此前整套补验的 `4,126 tests / 4,113 pass / 2 fail / 11 skip` 仍是历史记录，不得据本轮局部通过改写成全套通过。
- 最终集成须等其他任务完成，并在完整输入与合法 Git 元数据下重跑全套；当前只消除了 Part-F1 路径用例的跨平台测试误判。
