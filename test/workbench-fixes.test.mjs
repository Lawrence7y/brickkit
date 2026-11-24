// 针对零件库未适配误报、下表面凹陷几何、断开连接工具栏及缩略图缓存失效的系统回归测试
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createEngine } from '../src/editor/engine-adapter.js';
import { createPlacementMachine } from '../src/editor/placement-state.js';
import { createDocument } from '../src/editor/document-store.js';
import { createEvents } from '../src/editor/events.js';
import { createTray } from '../src/editor/tray-store.js';
import { cat, partGeometry } from '../src/viewer/geom.js';
import { PLATE, validate } from '../src/core/core.js';
import { loadCatalog } from '../scripts/gen-60239-manual-v3.mjs';
import { createGeomRefresh } from '../src/viewer/geom-refresh.js';
import { createThumbnails } from '../src/editor/thumbnails.js';
import { createMouseDrag } from '../src/editor/mouse-drag.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const model60239 = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/60239.brick.json'), 'utf8'));

describe('Issue 1: 零件扣合枚举防误报与工作台落地下拉保底', () => {
  it('在已搭满的 60239 上尝试放置 3001 / 3020 / 2431 / 3003 返回 collision 而非 unsupported-connector', () => {
    const engine = createEngine({ cat, getModel: () => model60239 });

    for (const partId of ['3001', '3020', '2431', '3003']) {
      const res = engine.enumeratePlacements({ partId, preferTopStuds: true });
      assert.equal(res.items.length, 0, `${partId} 在搭满的 60239 上应无空位候选`);
      assert.equal(res.noSolutionReason, 'collision', `${partId} 失败原因应为 collision，实际 ${res.noSolutionReason}`);
      assert.ok(
        res.noSolutionDetail.includes('当前模型表面没有可扣合的空位，可暂放工作台地面或先断开周围零件'),
        `应给出清晰的中文指引，实际为: ${res.noSolutionDetail}`
      );
      assert.notEqual(res.noSolutionReason, 'unsupported-connector', '绝不得将空间碰撞误报为接口尚未适配');
    }
  });

  it('底面无受体的零件（2780 / 3705 / 30374）返回 no-receptor 且引导暂放工作台地面，2654 可反向扣合悬挑底孔', async () => {
    const engine = createEngine({ cat, getModel: () => model60239 });
    const fullCat = await loadCatalog();

    for (const partId of ['2780', '3705', '30374']) {
      const res = engine.enumeratePlacements({ partId });
      assert.equal(res.items.length, 0, `${partId} 无受体，候选数应为 0`);
      assert.equal(res.noSolutionReason, 'no-receptor', `${partId} 失败原因应为 no-receptor，实际 ${res.noSolutionReason}`);
      assert.ok(
        res.noSolutionDetail.includes('可暂放工作台地面'),
        `应引导用户暂放工作台地面，实际为: ${res.noSolutionDetail}`
      );
      assert.notEqual(res.noSolutionReason, 'unsupported-connector', '无受体零件不得误报为接口尚未适配');
    }

    // 2654 虽无底孔受体，但带 4 个顶凸点，可反向扣合到 60239 的悬挑底孔上；逐条校验零错误
    const res2654 = engine.enumeratePlacements({ partId: '2654', maxResults: 200 });
    assert.ok(res2654.items.length > 0, '2654 在 60239 上应有合法反向扣合候选');
    for (const cand of res2654.items) {
      const vp = engine.validatePlacement(cand, model60239);
      assert.equal(vp.ok, true, `2654 反向候选 validatePlacement 失败: ${JSON.stringify(vp.errors)}`);
      assert.equal(vp.errors.length, 0);
      const nextModel = structuredClone(model60239);
      nextModel.parts.push(engine.partFromCandidate(cand, { color: 15, step: 99 }));
      const coreRep = validate(nextModel, fullCat);
      assert.equal(coreRep.errors.length, 0, `2654 反向候选 core.validate 报错: ${JSON.stringify(coreRep.errors)}`);
    }
  });

  it('placeOnGround 保底：在空场景与已有模型旁均能安全落在地面 y=0 且无碰撞', () => {
    const events = createEvents();
    const tray = createTray({ events, initial: [] });
    const doc = createDocument({ cat, events, model: { parts: [] } });
    const engine = createEngine({ cat, getModel: () => doc.modelSnapshot() });
    const placement = createPlacementMachine({ events, engine, tray, document: doc });

    // 1. 空模型落地
    const r1 = placement.placeOnGround({ partId: '3001', color: 0 });
    assert.equal(r1.ok, true, '空模型应成功放置到地面');
    assert.ok(r1.part, '应返回放置的零件');
    assert.equal(r1.part.at[1], 0, '地面零件 at[1] 必须等于 0');

    // 2. 在已有模型（cottage）场景旁落地
    const cottage = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/cottage.brick.json'), 'utf8'));
    const doc2 = createDocument({ cat, events, model: structuredClone(cottage) });
    const engine2 = createEngine({ cat, getModel: () => doc2.modelSnapshot() });
    const placement2 = createPlacementMachine({ events, engine: engine2, tray, document: doc2 });

    const r2 = placement2.placeOnGround({ partId: '3001', color: 15 });
    assert.equal(r2.ok, true, '在已有模型旁应成功放置到地面');
    assert.ok(r2.part, '应返回放置的零件');
    assert.equal(r2.part.at[1], 0, '地面零件 at[1] 必须等于 0');
    assert.ok(doc2.modelSnapshot().parts.some((p) => p.id === r2.part.id), '新放置的零件必须已加入模型');
  });

  it('commit() 在无合法候选时自动转为 placeOnGround 落地于 y=0，不产生原点碰撞', () => {
    const events = createEvents();
    const cottage = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/cottage.brick.json'), 'utf8'));
    const tray = createTray({ events });
    const added = tray.add({ partId: '2780', color: 15 });
    const doc = createDocument({ cat, events, model: structuredClone(cottage) });
    const engine = createEngine({ cat, getModel: () => doc.modelSnapshot() });
    const placement = createPlacementMachine({ events, engine, tray, document: doc });

    const takeRes = placement.take({ key: added.item.key });
    assert.equal(takeRes.ok, true);
    assert.equal(placement.snapshot().candidates.length, 0, '2780 在 cottage 上无候选');

    const commitRes = placement.commit();
    assert.equal(commitRes.ok, true, '无候选时 commit() 应安全落地');
    assert.ok(commitRes.part, '应返回落地的零件');
    assert.equal(commitRes.part.at[1], 0, '落地零件 at[1] 必须等于 0');
    assert.ok(doc.modelSnapshot().parts.some((p) => p.id === commitRes.part.id), '落地零件必须成功提交进文档');
  });
});

describe('Issue 2: 零件库 3D 预览下表面凹陷几何与缩略图失效', () => {
  it('14769（Tile Round 2x2）生成中空底腔与中心管，具有朝下的内腔顶壁面片', () => {
    const d = cat.parts['14769'];
    assert.ok(d, '目录应包含 14769');
    assert.equal(d.kind, 'round');
    assert.equal(Boolean(d.antistudCenter), true);

    const H = d.h * PLATE;
    const { main } = partGeometry('14769');
    const pos = main.attributes.position;
    const norm = main.attributes.normal;

    let recessedDownVerts = 0;
    for (let i = 0; i < pos.count; i++) {
      const y = pos.getY(i);
      const ny = norm.getY(i);
      if (ny < -0.5 && y > 0.04 && y < H - 0.01) {
        recessedDownVerts++;
      }
    }
    assert.ok(
      recessedDownVerts >= 12,
      `14769 应生成内部凹腔朝下顶壁顶点（实际 ${recessedDownVerts}）`
    );
  });

  it('4865b（Panel 1x2x1）生成中空底腔，具有朝下的内腔顶壁面片', () => {
    const panelId = cat.parts['4865b'] ? '4865b' : '4865';
    const d = cat.parts[panelId];
    assert.ok(d, `目录应包含 panel ${panelId}`);

    const H = d.h * PLATE;
    const { main } = partGeometry(panelId);
    const pos = main.attributes.position;
    const norm = main.attributes.normal;

    let recessedDownVerts = 0;
    for (let i = 0; i < pos.count; i++) {
      const y = pos.getY(i);
      const ny = norm.getY(i);
      if (ny < -0.5 && y > 0.04 && y < H - 0.01) {
        recessedDownVerts++;
      }
    }
    assert.ok(
      recessedDownVerts >= 6,
      `${panelId} 应生成内部凹腔朝下顶壁顶点（实际 ${recessedDownVerts}）`
    );
  });

  it('createGeomRefresh 在资产就绪时触发缩略图缓存失效', () => {
    const invalidated = [];
    const mockThumbnails = {
      invalidateParts(ids) {
        invalidated.push(...ids);
      },
    };

    const events = createEvents();
    const refresh = createGeomRefresh({
      thumbnails: mockThumbnails,
      events,
      requestRender: () => {},
      documentStore: { modelSnapshot: () => ({ parts: [] }) },
    });

    refresh.applyGeomAssetRefresh(['14769', '3001']);
    assert.deepEqual(invalidated, ['14769', '3001'], '应正确调用 thumbnails.invalidateParts');
  });

  it('thumbnails.invalidateParts 同时清理内存与持久化存储', () => {
    const deletedPersistKeys = [];
    const mockPersist = {
      get: async () => null,
      set: async () => {},
      del: async (k) => { deletedPersistKeys.push(k); },
    };
    const thumbs = createThumbnails({ persist: mockPersist });
    thumbs.invalidateParts(['14769']);
    assert.ok(deletedPersistKeys.some((k) => k.includes('14769')), '应当清理 14769 在持久化层中的缓存');
    thumbs.dispose?.();
  });
});

describe('Issue 3: 断开连接与独立移动', () => {
  it('mouseDrag 在 breakConnections=true 时只移动目标零件单个 id', () => {
    let committedIds = null;
    let committedBreak = null;
    const model = structuredClone(model60239);
    const engine = createEngine({ cat, getModel: () => model });
    const drag = createMouseDrag({
      engine,
      getModel: () => model,
      worldOfAt: (at) => ({ x: at[0], y: at[1], z: at[2] }),
      rayAt: (x, y) => ({ origin: { x: (x - 100) / 10, y: 50, z: 0 }, direction: { x: 0, y: -1, z: 0 } }),
      validateModel: () => ({ ok: true, errors: [], warnings: [] }),
      onCommit: ({ ids, breakConnections }) => {
        committedIds = ids;
        committedBreak = breakConnections;
        return { ok: true, revision: 1 };
      },
    });

    // cone1 属于路障组件（包含多个零件）
    const dep = drag.dependencyOf('cone1');
    assert.ok(dep.compIds.length > 1, 'cone1 初始具有相连的组件零件');

    // 以 breakConnections=false 开始拖动
    drag.begin({ partId: 'cone1', clientX: 100, clientY: 100, breakConnections: false });

    // 拖动位移
    drag.move({ clientX: 150, clientY: 100 });

    // 释放时指定 breakConnections: true（例如按住 Shift 或独立断开）
    drag.end({ breakConnections: true });

    assert.equal(committedBreak, true, '应当以 breakConnections: true 提交');
    assert.deepEqual(committedIds, ['cone1'], '独立断开时必须仅移动单件，绝不得将同组件零件一起带走');
  });
});
