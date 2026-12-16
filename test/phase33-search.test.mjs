// Phase 33：默认检索可达性、精确件号、别名/变体真实性与兼容性回归。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeCatalogParts } from '../src/core/core.js';
import { searchByDimensions } from '../src/core/dimension-search.js';
import { isExactPartQuery, searchCatalogParts } from '../src/core/catalog/search-catalog.mjs';
import { ALIAS_LINKS, RELATED_ID_ENTRIES, RECOMMENDED_EXT_ONLY, SEARCH_NOTES, VARIANT_NOTES } from '../src/core/catalog/search-metadata.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli', 'brickkit.mjs');
const cliCatalog = (...args) => JSON.parse(execFileSync(process.execPath, [CLI, 'catalog', ...args], {
  cwd: ROOT, encoding: 'utf8', maxBuffer: 12 * 1024 * 1024,
}));
const ext = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts;
const curated = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts;
const merged = mergeCatalogParts(ext, curated);

test('默认无关键词保持精选清单契约；精确件号无需 --all 即可命中合并目录', () => {
  const base = cliCatalog();
  assert.equal(base.count, Object.keys(curated).length);
  assert.equal(base.source, 'curated');
  assert.equal(base.recommendation, undefined);

  for (const id of ['3001', '2356', '35480', '20482', '33909', '26601', '32828', '32028', '60474', '24201', '28192', '49307']) {
    const r = cliCatalog(id);
    assert.ok(r.parts.some((p) => p.partId === id), `${id} 应可被精确检索`);
    assert.ok(r.exactCount >= 1, `${id} 应有 exactCount`);
  }
  assert.equal(isExactPartQuery('35480'), true);
  assert.equal(isExactPartQuery('2x4'), false, '尺寸表达式不得误判为件号');
  assert.equal(isExactPartQuery('brick'), false, '英文关键词不得误判为件号');
  assert.equal(isExactPartQuery('u9158'), true, '带数字字母的件号应视为精确件号');
});

test('英文关键词在所有显式范围仍按文本匹配；unknown/constructor 不抛错', () => {
  for (const q of ['brick', 'snot', 'hinge', 'bracket', 'plate', 'axle']) {
    const r = searchCatalogParts({ curated, merged, query: q });
    assert.ok(r.rows.length > 0, `${q} 应命中英文文本搜索`);
    assert.ok(r.rows.every((row) => row.matchType === 'text'));
    assert.equal(r.meta.exactCount, 0);
  }
  for (const q of ['brick', 'plate']) {
    assert.ok(cliCatalog(q).count > 0);
    assert.ok(cliCatalog(q, '--all').count > 0);
    assert.ok(cliCatalog(q, '--scope', 'curated').count > 0);
  }
  assert.equal(searchCatalogParts({ curated, merged, query: 'constructor' }).rows.length, 0);
  assert.equal(searchCatalogParts({ query: 'unknown-id-xyz' }).rows.length, 0);
});

test('静态元数据目标均存在于当前合并目录', () => {
  for (const link of ALIAS_LINKS) assert.ok(merged[link.to], `别名目标 ${link.to} 不在当前合并目录`);
  for (const [id] of RECOMMENDED_EXT_ONLY) assert.ok(merged[id], `推荐件 ${id} 不在当前合并目录`);
  for (const note of Object.values(VARIANT_NOTES)) {
    for (const alt of note.alternatives) assert.ok(merged[alt.id], `变体候选 ${alt.id} 不在当前合并目录`);
  }
  for (const note of Object.values(SEARCH_NOTES)) {
    for (const alt of note.alternatives) assert.ok(merged[alt.id], `QA 候选 ${alt.id} 不在当前合并目录`);
  }
});

test('强别名双向可查，返回真实目录件号并标注 ID 映射来源', () => {
  const from = cliCatalog('99563');
  assert.equal(from.exactCount, 0);
  assert.equal(from.aliasCount, 1);
  assert.deepEqual(from.parts.map((p) => p.partId), ['96910']);
  assert.equal(from.parts[0].matchType, 'alias-target');
  assert.equal(from.parts[0].matchedViaAlias.from, '99563');
  assert.equal(from.parts[0].matchedViaAlias.kind, 'ldraw-alias');
  assert.equal(from.parts[0].matchedViaAlias.equivalence, 'unverified-id-mapping');

  const to = cliCatalog('96910');
  assert.equal(to.exactCount, 1);
  assert.ok(to.parts[0].aliases.some((a) => a.from === '99563'));
  assert.match(to.notes.join(' '), /不代表几何\/模具等价/);

  const moved = cliCatalog('3709');
  assert.deepEqual(moved.parts.map((p) => p.partId), ['3709b']);
  assert.equal(moved.parts[0].matchedViaAlias.kind, 'ldraw-moved-to');

  const official = cliCatalog('4589b');
  assert.deepEqual(official.parts.map((p) => p.partId), ['4589b', '59900']);
  assert.equal(official.parts[1].matchedViaAlias.kind, 'official-filename-alias');
  assert.equal(official.parts[1].partId, '59900', '返回件号必须是目录中真实存在的目标，不得改写成查询号');
});

test('映射变体只给明确标注的候选，不静默替换不同模具', () => {
  const grille = cliCatalog('61409');
  const alt = grille.parts.find((p) => p.matchType === 'variant-alternative');
  if (alt) {
    assert.equal(alt.partId, '61409b');
    assert.equal(alt.variant.equivalence, 'unverified');
    assert.match(alt.variant.warning, /不得静默替代/);
    assert.ok(grille.exactCount + grille.alternativeCount >= 1);
  }

  const openO = cliCatalog('30237b');
  if (!merged['30237b']) {
    assert.ok(!openO.parts.some((p) => p.partId === '30237'), '30237 的 Thick U-Clip 不得冒充 Open O Clip 30237b');
    assert.equal(openO.alternativeCount, 0);
  }
  assert.ok(openO.notes.some((n) => /30237a/.test(n)));

  const seats = cliCatalog('4079');
  assert.ok(!seats.parts.some((p) => p.partId === '4079b'), '未收录的座椅变体不得伪造为已有件');
});

test('未知件号与尺寸查询不产生碰撞命中', () => {
  const unknown = cliCatalog('999999999');
  assert.equal(unknown.count, 0);
  assert.equal(unknown.aliasCount, 0);
  assert.equal(unknown.alternativeCount, 0);

  const dim = cliCatalog('2x4');
  assert.ok(dim.count > 0);
  assert.ok(dim.parts.some((p) => p.partId === '3001'));
  assert.ok(dim.parts.every((p) => p.matchType === 'text'));
});

test('连接器过滤对精确件号与别名目标同样生效', () => {
  const r = cliCatalog('35480', '--has-connectors');
  assert.equal(r.count, 1);
  assert.deepEqual(r.filters, { hasConnectors: true, semantics: 'engine-modeled-connectors' });

  const aliasFiltered = cliCatalog('99563', '--has-connectors');
  assert.ok(aliasFiltered.parts.every((p) => p.matchType !== 'alias-target' || p.partId === '96910'));
  assert.equal(aliasFiltered.filters.hasConnectors, true);

  const noConnector = cliCatalog('103671-f1', '--all', '--has-connectors');
  assert.equal(noConnector.count, 0, '当前无接口软管不得被别名/推荐逻辑误列为可用件');
  assert.equal(cliCatalog('2356', '--all', '--has-connectors').count, 1);
});

test('推荐范围与中文别名把高频扩展件带入默认查询，来源明确', () => {
  const rec = cliCatalog('--scope', 'recommended');
  assert.ok(rec.count > Object.keys(curated).length);
  assert.equal(rec.scope, 'recommended');
  assert.match(rec.source, /recommended-high-use/);
  assert.match(rec.recommendation.source, /Rebrickable/);
  assert.ok(rec.parts.some((p) => p.partId === '35480' && p.recommended));
  assert.ok(rec.parts.some((p) => p.partId === '96910' && p.aliasTarget));

  const zh = cliCatalog('圆端板');
  assert.ok(zh.parts.some((p) => p.partId === '35480'));
  const aliasZh = cliCatalog('金条');
  assert.ok(aliasZh.parts.some((p) => p.partId === '96910'));

  const direct = searchCatalogParts({ curated, merged, query: '35480' });
  assert.equal(direct.rows[0].partId, '35480');
  assert.match(direct.meta.recommendation.source, /Rebrickable/);
});

test('新收录高频件进入推荐范围并有中文检索提示', () => {
  for (const id of ['30031', '5414', '4368']) {
    assert.ok(RECOMMENDED_EXT_ONLY.some(([rid]) => rid === id), `${id} 应在推荐元数据中`);
    const r = cliCatalog(id);
    assert.equal(r.exactCount, 1);
    assert.ok(r.parts[0].recommended === true);
    assert.ok((r.parts[0].zhAliases || []).length > 0, `${id} 应有中文提示`);
  }
  assert.ok(cliCatalog('人仔车把').parts.some((p) => p.partId === '30031'));
  assert.ok(cliCatalog('科技曲柄盘').parts.some((p) => p.partId === '4368'));
  assert.ok(cliCatalog('右缺口弧形斜砖').parts.some((p) => p.partId === '5414'));
});

test('QA 的名称碰撞与子件/总成说明保持诚实', () => {
  const fern = cliCatalog('2682');
  assert.equal(fern.alternativeCount, 1);
  const alt = fern.parts.find((p) => p.matchType === 'variant-alternative');
  assert.equal(alt.partId, '2682a');
  assert.match(alt.variant.note, /名称碰撞/);
  assert.match(alt.variant.warning, /不得静默替代/);

  const seat = cliCatalog('4079b');
  assert.ok(seat.parts.some((p) => p.partId === '4079' && p.matchType === 'variant-alternative'));
  assert.match(seat.notes.join(' '), /中心浇口标记未核实/);

  for (const id of ['46490', '69633', '40145']) {
    const r = cliCatalog(id);
    assert.ok(r.exactCount >= 1);
    assert.ok(r.notes.some((n) => /子件|总成|旋转茎板/.test(n)), `${id} 应有诚实说明`);
  }
});

test('显式选择与共享 helper 的既有行为保持兼容', () => {
  const all = cliCatalog('2356', '--all');
  assert.equal(all.count, 1);
  assert.equal(all.source, 'curated+ldraw-auto');
  assert.equal(all.scope, 'all');

  const scopeAll = cliCatalog('2356', '--scope', 'all');
  assert.equal(scopeAll.count, 1);
  assert.equal(scopeAll.source, 'curated+ldraw-auto');

  assert.equal(searchByDimensions(curated, '2356').length, 0, '共享 helper 自身仍按传入目录检索');
  assert.equal(cliCatalog('35480', '--scope', 'curated').count, 0, '显式 curated 范围不引入扩展件');
  assert.equal(cliCatalog('4589b', '--scope', 'curated').count, 1);
  assert.equal(cliCatalog('2356', '--all', '--has-connectors').count, 1);
});


test('A12 legacy --all 3001 keeps prefix matches with exact hit first', () => {
  const r = cliCatalog('--all', '3001');
  assert.equal(r.count, 4);
  assert.equal(r.exactCount, 1);
  assert.equal(r.parts[0].partId, '3001');
  assert.equal(r.parts[0].matchType, 'exact');
  assert.ok(r.parts.every((p) => String(p.partId).startsWith('3001')));

  assert.equal(cliCatalog('3001').count, 1);
  assert.equal(cliCatalog('2356').exactCount, 1);
  assert.equal(cliCatalog('2356', '--scope', 'curated').count, 0);
});

test('source manifest related IDs surface present canonical targets only', () => {
  for (const entry of RELATED_ID_ENTRIES) {
    const present = entry.to.filter((id) => merged[id]);
    const r = cliCatalog(entry.from);
    assert.equal(r.exactCount, merged[entry.from] ? 1 : 0, entry.from);
    assert.equal(r.relatedCount, present.length, entry.from);
    assert.deepEqual(
      r.parts.filter((p) => p.matchType === 'related-alternative').map((p) => p.partId),
      present,
      entry.from,
    );
    for (const row of r.parts.filter((p) => p.matchType === 'related-alternative')) {
      assert.equal(row.related.from, entry.from);
      assert.equal(row.related.equivalence, 'unverified-same-name-related');
      assert.match(row.related.warning, /不是精确命中/);
      assert.match(row.related.evidence, /manifest|Rebrickable|BrickLink/);
    }
    assert.ok(!r.parts.some((p) => entry.to.some((id) => !merged[id] && p.partId === id)));
  }
});

test('2682a explicitly carries Rebrickable 2682 fern keyword note', () => {
  const r = cliCatalog('2682a');
  assert.ok(r.notes.some((n) => /Rebrickable[^\n]*2682/.test(n) && /蕨/.test(n)));
  const row = r.parts.find((p) => p.partId === '2682a');
  assert.ok((row.zhAliases || []).some((a) => /Rebrickable 2682/.test(a)));
});
