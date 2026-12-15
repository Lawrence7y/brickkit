# Phase 26 碰撞几何修复

## 问题与结果

在 `mergeCatalogParts` 的 4,609 件目录基线上，修改前全量调用 `partBoxes` 得到 3 件 `bracket` 抛出缺少 `vH/dir` 的目录错误，19 件玻璃/窗格因 `occupies:false` 返回空盒。空盒使相同位置的窗格无法进入 Builder 与 `validate` 的 3D 碰撞检查。

修复后，这 22 件均从 `catalog/geom/<part>.bin.gz` 的官方 LDraw 网格得到非空多盒；对合并后的 4,609 件逐一调用 `partBoxes` 不再抛异常。未登记覆盖的 `occupies:false` 零件仍返回空盒；`needsExactBoxCheck` 只让它们经过精确分支，不会为它们创造碰撞实体。

## 覆盖生成

运行 `node tools/gen-phase26-geometry.mjs` 可重建 `src/core/collision/phase26-geometry-data.js`，只依赖已提交的 `catalog/geom/<id>.bin.gz`、`catalog/geom/index.json` 和 `catalog/parts-ldraw.json`；不要求 `.gitignore` 中的 `catalog/ldraw-full/`。生成器会校验压缩网格 SHA-256 与索引一致，并把 22 件目录定义指纹写入产物；网格来源记录为 `catalog/parts-ldraw.json` 中的官方 LDraw 自动提取信息。

网格按 0.02 格体素扫描填充，再合并为局部 AABB 多盒；盒坐标的 Y 转为 BrickKit 片单位。0.02 格细度小于现有碰撞门槛 0.04 格。它是保守的网格覆盖，可能在极窄空隙处多报，不能替代连续三角面相交证明。`partBoxes` 对所有 6 向朝向和 0/90/180/270° 旋转使用同一局部盒变换。

三个支架的网格覆盖优先于通用 `bracket` 公式，因此不会捏造缺失的 `vH/dir`。覆盖数据只含实体盒，不添加/修改侧凸点或底孔字段；原连接器数据保持不变。覆盖匹配官方目录定义的名称、类型、尺寸、高度、LDraw 原点与来源字段；同编号但不同定义的用户自定义件不会套用。显式 `collisionBoxes` / `boxes` 优先。未登记的 `occupies:false` 自定义件仍返回空盒。

## 针对性证据

- `test/phase26-geometry.test.mjs` 核对全部 22 个源网格哈希、4,609 件无 `partBoxes` 异常、窗格单件与相邻摆放、同位窗格在 Builder 和 `validate` 中拦截、60601 与 4608 在夹具嵌入位置没有几何重叠，以及 73200 坐姿始终采用变换后的碰撞盒。嵌窗结果只证明无碰撞，不证明两个零件机械扣合。
- 支架反例使用 `42446` 官方网格的实际外挑范围：与其底座边缘相邻放置的 `3023` 若穿入竖臂，会被 `partsCollide` 检出。该夹具刻意不宣称缺失连接器字段可用于扣合。
- `Builder` 与 CLI/浏览器共用 `partBoxes` / `partsCollide`；没有为这些入口分别实现碰撞规则。

嵌窗夹具只验证几何穿模：当前目录没有为 60601 与 4608 的滑入式配合建模机械连接器，所以 `validate` 仍可能报告独立的 `floating`/连通状态；本修复不伪造连接来消除该结构报告。
