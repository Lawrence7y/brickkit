# Phase 35 整机零件定位验收

本记录验证 `localize-parts` 在原始整机照片上的端到端行为，并用独立生成的解析测试检查投影边界、遮挡弃权与颜色证据。结论基于本地实际执行；计数只反映投影假设与一致性证据，不等于零件身份真值准确率。

## 1. 可复现步骤

### 1.1 输入哈希（执行前后一致）
```bash
sha256sum out/flight1215-v5/flight.brick.json out/flight1215-v5/flight.photos.json
(cd out/flight1215-v5/masks && sha256sum *.png)
PHOTO_ROOT="$PHOTO_ROOT" python -c "import json,hashlib,os; d=json.load(open('out/flight1215-v5/flight.photos.json',encoding='utf-8')); root=os.environ['PHOTO_ROOT']; [print(hashlib.sha256(open(os.path.join(root,p['file']),'rb').read()).hexdigest(),p['file']) for p in d['photos'] if p.get('kind') in ('exterior','top','bottom')]"
```
三组哈希在执行前后均一致。原始照片根目录通过 shell 参数 `$PHOTO_ROOT` 提供。

### 1.2 真实 CLI
```bash
node cli/brickkit.mjs localize-parts out/flight1215-v5/flight.brick.json \
  --photos out/flight1215-v5/flight.photos.json \
  --dir "$PHOTO_ROOT" \
  --mask-dir out/flight1215-v5/masks \
  --parts-dir out/flight1215-v5/parts-pack --pretty
```
退出码 0，stderr 为空。完整输出与摘要保存在 `out/phase35/acceptance/`（本地留存，可选路径，非跟踪交付物）。

### 1.3 测试
```bash
node --test --test-concurrency=1 \
  test/register-views.test.mjs \
  test/locate-visible.test.mjs \
  test/fuse-locations.test.mjs \
  test/localize-parts-cli.test.mjs \
  test/phase35-localization.test.mjs

node --test --test-concurrency=1 \
  test/general-visibility.test.mjs \
  test/general-visibility-cli.test.mjs \
  test/general-visibility-owners.test.mjs \
  test/general-part-visual.test.mjs \
  test/general-part-visual-cli.test.mjs
```
第一组 **44/44 通过**（36 个模块测试 + 8 个独立验收测试）；第二组 **48/48 通过**。日志见 `out/phase35/acceptance/`。无 skip、无 todo。

## 2. 独立验收测试

`test/phase35-localization.test.mjs` 的像素、掩膜与 owner 图均由文件内的解析公式生成，不调用 `projectVisibleOwners`、`registerViews` 或 `extractPhotoMask` 制造帧；测试直接调用真实 B/C 实现或真实 CLI，无条件跳过。

1. **解析式 shift/scale**：`scale=2, dx=6, dy=4, roll=0` 手工映射；断言 `rectNorm` 回到原始帧像素、coverage=1、内部样本合法、种入的错误颜色产生 observation-level mismatch、`identityAccepted=false`。
2. **部分遮挡**：owner 存在但 mask 挖掉右侧 30%；断言可见框收缩且 coverage≈0.7。
3. **降级/不确定弃权**：degraded 帧和 uncertain 登记均不产出观察或颜色结论。
4. **重复 SHA 与前后反转**：同 SHA 合并为 1 个独立视角；`az=0` 与 `az=180` 是独立方向，但 consistent/mismatch 冲突时不会确认身份。
5. **隐藏与歧义**：零覆盖观察被阻断；无观察零件为 unobserved；重复 ID 报告错误并丢弃观察。
6. **无样本颜色弃权**：mismatch 但无内部样本时降级为 unknown。
7. **CLI 帮助契约**：真实脚本 `--help` 返回 format/usage。
8. **CLI 端到端解析照片**：独立生成 front/back 两张 PNG 照片和掩膜（1×1 砖的横向布局：左/右前砖、经缺口可见的后排、前后均被遮挡的中间砖；`az=0/180, el=0, roll=0`），运行真实 `localize-parts`。断言前后视角的左右实例顺序与镜像关系、遮挡砖 `unobserved`、前砖 planted wrong color 在 observation 上为 mismatch（后视角 consistent）、所有行 `identityAccepted=false`。

## 3. 真实 CLI 结果

### 3.1 输入筛选
清单共 21 条：6 条整机（4 exterior + 1 top + 1 bottom）与 15 条局部（9 detail + 5 module + 1 interior）。CLI 准备 6 帧；15 条局部全部以 `unsupported-kind` 进入 `skipped[]`。模型 106 件与结果 106 行一一对应：缺 0、多 0、重复 0。

### 3.2 已准备 6 帧 ≠ 已登记 6 帧
修复前 6 帧全部 registered（含 top/bottom），产生 361 条观察。修复后仍准备 6 帧，但只有 **4 个 exterior registered**；top 与 bottom 变为 **uncertain**，原因是 `ambiguous-in-plane-roll` + `symmetry-swaps-instance-owners`，`observationCount=0`，不贡献观察或投票。`usableViews=4`，观察降为 248。

roll 缺省时记为 0 且 `rollLocked=false`；0 只是默认对齐值，**不是**实例归属证据。只有当竞争的面内对称变换会交换实例归属时才弃权；真正对称、不改变归属的顶/底视图仍可登记。

### 3.3 对齐指标
`stats.registration.meanIoU=0.7658` 是 **6 条已准备帧** 的平均（0.7381 / 0.8021 / 0.7735 / 0.8190 / 0.7737 / 0.6883）；只看 4 条 registered 外视角，均值约 **0.7921**。逐视角初始 IoU 依次为 0.7289 / 0.7183 / 0.7728 / 0.7558 / 0.7624 / 0.5011（按 top、四个 exterior、bottom 的顺序）。`commonYawApplied=false`，`commonYawReason=declared-pose-default`，`commonYawGain=0.0112`。top/bottom 的 IoU 较高但实例归属不唯一，因此被正确弃权。

### 3.4 局部化数量
修复后 106 行：`multi-view=85`、`single-view=17`、`unobserved=4`；颜色 verdict：`unknown=84`、`mismatch=11`、`conflict=7`、`consistent=4`。修复前为 99/6/1 与 unknown 73 / mismatch 11 / conflict 15 / consistent 7。变化来自两个不确定顶/底视角不再提供独立证据，模型和输入未变。

全部 106 行与所有观察的 `identityAccepted` 均为 false；没有写回模型或自动确认。actions 共 59 条：`single-view-mismatch-retake 24`、`single-view-corroboration-retake 13`、`corroborated-mismatch-review 11`、`color-conflict-review 7`、`unobserved-retake 4`。

四个 unobserved 中，`back-upper` 修复前已经是 unobserved；真正由 single-view 变为 unobserved 的只有 3 件：`left-lower-seat`、`right-lower-seat`、`front-upper`。

### 3.5 具体例子
- `left-panel`：3 个 exterior 视角，两个 mismatch（`#565742`/`#4D4229`，ΔE 18.46/21.12），一个 mixed-sample 弃权；聚合为 mismatch。
- `right-panel`：az=90 与 180 判 consistent（`#E53729` ΔE 8.92；`#B94E38` ΔE 8.82），az=0 窄边弃权；聚合为 consistent。
- `front-face` 修复后的 3 条观察：`az=0 coverage=1 mismatch`、`az=90 coverage=0.8125 unknown`、`az=270 coverage=0.176 unknown`（`edge-only-sample`）。低覆盖的 az=270 没有产生颜色结论；现有证据不足以把低覆盖本身归因为 mismatch/conflict 的原因。
- `hub-pin`、`left-roof-f` 等单视角目标的 samplePixels=0，保持 unknown；这些是“看见投影但无法可靠取色”的例子。

## 4. 结论与限制

1. CLI 在原始输入上成功运行，输入哈希不变；6 帧整机通过准备但只有 4 帧可用于定位，未标注 roll 且实例归属会被对称交换的顶/底视图被正确弃权。
2. 独立解析测试证明 B/C 和 CLI 在已知几何下给出正确投影框、真实覆盖度、左右实例与镜像关系，并在遮挡、重复图像、相反方向冲突、无样本颜色时按契约弃权；没有自动身份确认。
3. 计数（85/17/4、颜色 4/11/7/84）只说明证据结构与一致性，不是 ground-truth 准确率。相机姿态、掩膜质量、装配对称性和窄边低覆盖都会影响 verdict；例如 `front-face` 的低覆盖观察本身是 unknown。
4. 完整 JSON/日志仅存于本地 `out/phase35/acceptance/`；文档中不出现原始照片文件名或本机绝对路径。
