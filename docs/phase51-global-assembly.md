# Phase 51C — 全局位姿 + 连接联合求解（`solveGlobalAssembly`）

## 目的与定位

Phase 51C 是 Phase 51 并行流水线（见 `.tmp/orca51/contract.md`）中**唯一做最终选择的模块**：
消费 Phase 51A（`global-position-candidates.js`，固定相机位置候选）与 Phase 51B
（`global-connection-evidence.js`，真实连接图证据）的输出，做有界、确定性的
beam / branch-and-bound 联合评分，并按「位置轮廓证据优先、连接图独立硬约束、
颜色永不掩盖位置错位」的口径给出四态结论：

- `review-candidate`（唯一建议，附 `bestId`）
- `ambiguous`（多解并列 / 单视角支持 / 证据冲突 / 截断 / 回退）
- `insufficient`（无证据 / 输入非法 / 模块缺失 / 基线不合法 / 预算为零）
- `keep`（所有候选被淘汰或不可行，保留基线）

它仍然只是**只读复核草稿**：`identityAccepted` 恒为 `false`、`applied` 恒为 `0`，
不写回模型、不确认零件身份、不读真值或隔离集、不联网。

## API

```js
import { solveGlobalAssembly, replayGlobalAssemblyHypothesis,
         GLOBAL_ASSEMBLY_FORMAT, GLOBAL_ASSEMBLY_LIMITS, GLOBAL_ASSEMBLY_THRESHOLDS }
  from './src/core/repair/solve-global-assembly.js';

const report = solveGlobalAssembly(model, catalog, contexts, {
  maxTrials: 24,        // 0..100，beam / B&B 联合评估预算（0 = 只做输入/锁/模块校验）
  maxCandidates: 64,    // 1..240，透传给 A 的枚举上限
  maxChanges: 3,        // 1..3，透传给 A；≥2 时启用有界成对组合求解
  mode: 'bom',          // 'bom' | 'photo'，仅披露候选设计域
  partNumbers: ['3005'],// 仅 mode:'bom' 下允许的显式件号域（对换件候选硬过滤）
  photoEvidence: true,  // 透传给 A（false 时 A 跳过栅格残差测量）
  observations: null,   // 结构化用户事实锁
  review: null,         // 新鲜零件复核（锁来源；畸形即失败关闭）
});
```

`contexts` 是已登记的固定相机上下文数组（A 内部做 SHA-256 + 球面方向 ≤20° 独立组去重），
与 reviewStructure 路径使用的同一套新鲜现场元数据；求解器本身同步运行、
不重新读取像素、不重拟合相机。

### 生产模块加载（同步 + 失败关闭）

契约要求求解器同步导出，因此 A/B 通过 `createRequire` 同步加载（Node ≥22.12 的
`require(esm)`）。任一模块缺失、不可解析或缺导出时，返回
`ok:false` + `module-unavailable` / `module-missing-export` + `decision:'insufficient'`
（待集成语义），**绝不伪造输出**。`options.deps = { positionCandidates, connectionEvidence }`
仅供测试注入确定替身（两者必须同时提供，与 Phase 50 C 的 deps 模式一致）。

## 流水线（六段）

1. **输入协议与冻结**：model/catalog/contexts 快照 JSON 串；退出前逐一比对，
   任何改动报 `input-mutated` 失败关闭。循环/二进制结构直接 `input-not-json` 拒绝。
2. **选项 / 锁 / 基线**：预算与 mode/partNumbers 严格校验（`partNumbers` 只能在
   `mode:'bom'` 下出现，件号必须存在于合并目录）；`collectHypothesisLocks` 汇集模型锁、
   观测锁与新鲜复核锁；基线必须通过 `validate(..., STRICT_OPTS)`（与 A 同口径，
   含结构错误的草稿不生成候选）。
3. **Phase 51A 枚举**：透传 `maxCandidates/maxChanges/photoEvidence/observations`；
   A 的错误/警告逐条转发（前缀 `position-candidates:`）；A 上游 `truncated` 或
   fallback/refit 警告直接置全局截断（阻止唯一建议）。
4. **准入（逐候选失败关闭）**：形状校验（id 唯一、`changes` 1..maxChanges、
   `after.id` 一致、`step` 不得改动、变更字段 ∈ {part,at,rot,up,snot,snap,rootAt,color}）、
   锁定实例拒绝、BOM 域硬过滤、无变化拒绝（仅颜色变化不算修复）、忽略颜色的物理位姿去重。
5. **有界 beam + branch-and-bound**：位置分 `posScore = tierBase + 0.1·强度占比`
   （tier ∈ supported/single-group/none/conflict，由 A 的独立组残差证据映射）；
   乐观上界 `bound = 0.75·posScore + 0.25·1`（连接分上界恒为 1）。按上界降序取前
   `maxTrials` 个进 beam；`maxChanges≥2` 时对 beam 内改动实例不相交的候选两两组合
   （≤16 个组合，联合支持票取成员较小值，不继承并集虚票）。整组候选物化为完整模型后
   **一次性交给 B** 做生产物理核验。上界低于当前最优的未评估候选记 `boundPruned`
   （安全剪枝，不算截断）；仍可能胜出的记 `budgetPruned` 并置 `truncated`。
6. **硬门 + 评分 + 回放**（按序）：
   - 门 1 `physical-invalid`：B 判 `physicalValid:false`（生产 recompute +
     `validate(STRICT_OPTS)` + 真实碰撞/连接器核验；面贴候选在此淘汰——B 的
     `face-touch`/`floating-part`/新增结构错误都计入）；
   - 门 2 `disconnects-model`：连通分量多于基线；
   - 门 3 `introduces-floating-part`：基线已连接的零件在候选中悬空（防御性，通常被门 2 覆盖）；
   - 门 4 `changed-part-disconnected`：被改实例在候选连接图中没有任何真实连接边
     （纯 AABB 面接触没有边，同样落在此门）；
   - 通过者计算连接分 `connScore = 0.6·刚性占比 + 0.4·基线面贴修复度`，
     总分 `total = 0.75·posScore + 0.25·connScore`；
   - 全部可行候选再经 `replayGlobalAssemblyHypothesis`（生产 recompute）与一次
     `validate(STRICT_OPTS)` 复核（新增错误/告警即 `replay-failed` 淘汰）。

## 唯一建议条件（全部满足才 `review-candidate`）

1. 运行内存在 ≥1 个独立注册视角组（否则 `insufficient`：无照片证据）；
2. 无证据回退 / 重拟合标记、无栅格截断（否则 `ambiguous: evidence-fallback`）；
3. 无任何预算截断（A 上游、B 上游、beam/B&B、组合预算；否则 `ambiguous: budget-truncated`）；
4. 领先候选独立支持票 `supportViews ≥ 2`（组合候选取成员较小值；
   否则 `single-view-support` / `no-position-support`）；
5. 证据无冲突（任一独立组强度为负；否则 `evidence-conflict`）；
6. 对第二名同时保有 `totalMargin ≥ 0.05` 且 `positionMargin ≥ 0.02`
   （否则 `top-candidates-tied`——位置并列时连接分/颜色都不能制造唯一建议）。

## 输出外壳

```json
{
  "format": "brickkit.phase51c.global-assembly/1",
  "ok": true, "errors": [], "warnings": [], "truncated": false,
  "decision": "review-candidate", "bestId": "P51-…-…",
  "hypotheses": [{
    "id": "P51-…", "kind": "resnap", "subkind": "…",
    "changes": [{ "partId": "cap", "after": { "…完整实例对象…" } }],
    "changedParts": ["cap"], "isCombo": false,
    "positionDelta": { "at": {…}, "rot": {…}, "up": {…}, "part": {…}, "identityPreserving": true },
    "positionEvidence": { "tier": "supported", "supportViews": 2, "groups": ["g1","g2"], "…": 0 },
    "connectionEdges": [{ "a": "deck", "b": "cap", "kind": "rigid", "count": 1 }],
    "connection": { "physicalValid": true, "components": 1, "snapContacts": 2, "unsupportedContacts": 0 },
    "scores": { "position": 0.95, "connection": 1, "total": 0.9625 }
  }],
  "rows": [{ "id": "…", "posScore": 0.95, "connScore": 1, "total": 0.9625, "support": 2,
             "tier": "supported", "physicalValid": true, "eliminated": null, "pruned": null }],
  "stats": { "budgets", "modules", "views", "candidates", "pruning", "baseline",
             "scoring", "domain", "blocked", "decisionReasons", "truncated", "sanitized" },
  "limitations": ["…7 条固定中文披露…"],
  "identityAccepted": false, "applied": 0
}
```

- `rows` 覆盖全部被评估/剪枝候选（≤64），含淘汰码与剪枝类型（`bound`=安全剪枝，`budget`=预算截断）。
- `stats.blocked` 收录全部逐候选/逐条目诊断（≤64，去重）。
- `stats.modules` 披露 A/B 来源（`module`=生产模块 / `injected`=测试注入）。
- 输出经最终脱敏遍历：禁用键（frame/path/buffer/truth…）丢弃、路径串替换 `<path>`、
  非有限数置空、深/宽封顶，全部损失计入 `stats.sanitized`；结果可 JSON 往返。
- 候选 id 规则：A 单改候选沿用 A 的 `P51-<partId>-<hash>`；组合候选 `X51-<idA>+<idB>`；
  同一输入恒定（确定性 FNV 双 lane 哈希，与 A 同风格）。

## BOM / photo 域语义

`mode` 只声明候选设计域来源，不从真值推导、不注入答案：

- `mode:'bom'` + `partNumbers`：显式有界件号域。对**换件**候选做硬过滤
  （`after.part` 不在域内即 `candidate-outside-domain` 淘汰并在 `stats.domain.filtered` 计数）；
  纯位姿候选不受影响。域外/未知件号在选项校验即失败关闭。
- `mode:'photo'`：沿用 A 的有界目录族（同脚印同类件），不接受 `partNumbers`。
- 不传 `mode`：`stats.domain.mode = null`，行为与 photo 相同。

## 与 A/B 的证据语义对齐（2026-12-20 联调修订）

对真实 A/B 做逐场景联调诊断（translationBom 等 5 个 E 快速套件场景）后确认：

- **A 的 tier 语义**：`supported` 只表示「≥2 个独立视角组产生了残差行」，与增益正负无关；
  全零增益的旋转候选也会拿到 `supported`。因此 C 的支持票数只认**增益 > 0 的视角组**
  （`positionEvidence.supportViews`），全零行不构成支持 —— 这挡住了「把无变化旋转候选
  推成唯一建议」的假阳性；负增益组走 `evidence-conflict` 弃权。
- **A 的统计形状**（当前版）：独立组数在 `stats.evidence.groups`，注册视角数在
  `stats.views.registered`；旧字段 `stats.contexts.*` 不再存在。C 采用容错读取链
  `stats.evidence.groups → stats.contexts.independentGroups → 假设行并集`，
  `stats.views.registered → stats.contexts.registered`。
- **A 的栅格预算边界行为**：`maxPhotoRasters=96`（6 视角 × 2 栅格/候选 ≈ 8 个候选）。
  预算恰好打满时 A 既不置顶层 `truncated`，也不给后续候选任何 `capped` 标记，
  只留下 `stats.views.rasters === rasterCap` 与未测量候选的 `used:false`。C 据此新增
  **证据覆盖门**：开启照片证据且存在已测候选时，凡有完全未测量的准入候选即置
  `truncated` 并记 `evidence-coverage-truncated`，放弃唯一建议（未测量的候选可能更好）。
  此门由 C 从自身持有的候选行诚实推导，不要求 A 改动。

## 跨任务联调结论（E 快速套件全 insufficient 的根因）

对真实 `tools/review-global-assembly.mjs` 调用的诊断（复刻 translationBom 场景 +
基準夹具对照）定位：**5 个场景的 `insufficient` 均非 C 产生** —— 失败发生在 D 的
新鲜现场加载阶段，C 从未运行。确切错误链：

1. `mask-path-escape`（localize-parts `resolveDeclaredFile`，逐视角 severe skip）：
   E 的 `writeFixture` 把掩膜写在 `<caseRoot>/masks/`（与 `--dir` 指向的
   `<caseRoot>/photos` 平级），并在清单里用**绝对路径**声明；D 的契约参数没有
   `--mask-dir`，localize 的批准根只有 `--dir`，绝对路径不在根内 → 全部视角被跳过。
2. `input-integrity-failed`（stage: locations）：存在 severe skip 时如实拒绝宣称成功。
3. `location-invalid`（stage: locations）：0 帧通过 → 定位阶段失败。
4. `loadFreshCorrectionContext` 返回 null → D 直接输出
   `decision:'insufficient'`（携带上述错误），不调 C。

修复归属：E 侧把掩膜写入 `photos/masks/` 并用清单相对路径声明（与 phase50 配方一致），
或协调员决定给 D 增加 `--mask-dir` 透传。C 侧行为正确（失败关闭、不伪造），无需也
不应为此放宽任何校验。用「掩膜在 --dir 内 + 相对路径」的等价夹具验证：5 个场景全部
到达 C，返回 `ok:true, decision:'ambiguous'`（诚实弃权），其中 translationBom 因
A 栅格预算只测量了 8/49 个候选，由证据覆盖门额外披露 `evidence-coverage-truncated`。

## 已知限制（与 `limitations` 一致）

- 求解器同步运行，A/B 经 `createRequire` 加载；缺模块时 `module-unavailable` 失败关闭（待集成）。
- 基线必须严格合法（与 A 同口径）；含结构错误的草稿不求解。
- A 的非目标漂移口径意味着「移动带子件的父件」需要子件随行变更（多 change 候选 /
  组合候选）；单改候选仍以叶零件为主。
- 门 3（新增悬空）与门 2（拆分模型）在连通分量计数上通常重合，门 3 是防御性冗余。
- 组合求解仅做两两组合（≤16 个/次），三件以上联合修复不在本阶段预算内。
- 位置分中的强度占比是**运行内相对归一**（以本次候选最大正强度为参照），
  跨调用不可直接比较；绝对证据强度以 `positionEvidence.strength` 为准。
- 截断安全策略保守：凡上界仍可能胜出的未评估候选都置 `truncated` 并放弃唯一建议；
  证据覆盖门（未测量候选 + rasterCap 已声明）同样触发弃权。

## 文件

- `src/core/repair/solve-global-assembly.js`：求解器与 `replayGlobalAssemblyHypothesis`。
- `test/phase51-solver.test.mjs`：30 项测试（平移/旋转错位、面贴淘汰、错连淘汰、
  硬门单元化、多解弃权、单视角/无证据/冲突弃权、BOM/photo 域、双重截断、预算零、
  双通道锁、组合求解与虚票防御、输入冻结、输出脱敏、deps 协议、输入协议、
  基线门槛、确定性、真实 A+B 生产接线、回放、上限披露）。
- `docs/phase51-global-assembly.md`：本文档。

## 运行

```bash
node --check src/core/repair/solve-global-assembly.js
node --test test/phase51-solver.test.mjs
```
