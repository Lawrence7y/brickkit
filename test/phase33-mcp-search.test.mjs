// Phase 33 MCP catalog_search regression: shared search semantics reach MCP too.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMcpServer } from '../src/mcp/server.js';
import { mergeCatalogParts } from '../src/core/core.js';
import { RELATED_ID_ENTRIES } from '../src/core/catalog/search-metadata.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const server = createMcpServer({ rootDir: ROOT });
const tool = server.tools.find((t) => t.name === 'catalog_search');
assert.ok(tool, 'catalog_search tool must exist');

test('MCP catalog_search exposes and shares the new search scope', async () => {
  const props = tool.inputSchema.properties;
  assert.equal(props.scope.enum.includes('curated'), true);
  assert.equal(props.scope.enum.includes('recommended'), true);
  assert.equal(props.scope.enum.includes('all'), true);
  assert.equal(props.hasConnectors.type, 'boolean');

  const brick = await tool.handler({ query: 'brick', limit: 5 });
  assert.equal(brick.ok, true);
  assert.ok(brick.count > 0, 'English keyword must not be misread as an exact part ID');
  assert.equal(brick.exactCount, 0);
  assert.equal(brick.scope, 'default');
  assert.match(brick.source, /recommended-high-use/);
  assert.equal(brick.parts.length, 5, 'limit must still cap MCP results');

  const curated = await tool.handler({ query: 'brick', scope: 'curated', limit: 5 });
  assert.equal(curated.scope, 'curated');
  assert.equal(curated.source, 'curated');
  assert.ok(curated.count > 0);

  const all = await tool.handler({ query: 'brick', all: true, limit: 5 });
  assert.equal(all.scope, 'all');
  assert.equal(all.source, 'curated+ldraw-auto');
  assert.ok(all.count >= curated.count);
});

test('MCP catalog_search supports exact/alias/hasConnectors and color filters', async () => {
  const exact = await tool.handler({ query: '30031', limit: 3 });
  assert.equal(exact.exactCount, 1);
  assert.ok(exact.parts.some((p) => p.partId === '30031' && p.recommended));

  const alias = await tool.handler({ query: '99563', limit: 3 });
  assert.equal(alias.aliasCount, 1);
  assert.equal(alias.parts[0].partId, '96910');
  assert.equal(alias.parts[0].matchType, 'alias-target');

  const connector = await tool.handler({ query: '2356', hasConnectors: true, limit: 3 });
  assert.deepEqual(connector.filters, { hasConnectors: true, semantics: 'engine-modeled-connectors' });
  assert.equal(connector.count, 1);
  const noConnector = await tool.handler({ query: '103671-f1', all: true, hasConnectors: true, limit: 3 });
  assert.equal(noConnector.count, 0);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-mcp-search-'));
  try {
    const avail = path.join(tmp, 'avail.json');
    fs.writeFileSync(avail, JSON.stringify({ 3001: [4, 71] }, null, 2));
    const colored = await tool.handler({
      query: '3001',
      limit: 1,
      colorAvailabilityPath: avail,
      colorFilter: 71,
    });
    assert.equal(colored.count, 1);
    assert.equal(colored.parts[0].colorAvailable, true);
    assert.equal(colored.parts[0].availableColorsCount, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MCP catalog_search keeps preview contract', async () => {
  const res = await tool.handler({
    query: '3001',
    limit: 1,
    includeImage: true,
    previewLimit: 1,
    noBrowser: true,
  });
  assert.equal(res.ok, true);
  assert.ok(res.contactSheet, 'preview metadata must be preserved');
  assert.ok(Array.isArray(res._mcpImages) && res._mcpImages.length === 1);
});


test('MCP catalog_search keeps A12 --all prefix semantics and exposes related IDs', async () => {
  const all = await tool.handler({ query: '3001', all: true, limit: 20 });
  assert.equal(all.count, 4);
  assert.equal(all.exactCount, 1);
  assert.equal(all.parts[0].partId, '3001');
  assert.ok(all.parts.every((p) => String(p.partId).startsWith('3001')));

  const ext = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts;
  const curated = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts;
  const merged = mergeCatalogParts(ext, curated);
  for (const entry of RELATED_ID_ENTRIES) {
    const present = entry.to.filter((id) => merged[id]);
    const r = await tool.handler({ query: entry.from, limit: 20 });
    assert.equal(r.relatedCount, present.length, entry.from);
    assert.deepEqual(
      r.parts.filter((p) => p.matchType === 'related-alternative').map((p) => p.partId),
      present,
      entry.from,
    );
  }

  const fern = await tool.handler({ query: '2682a', limit: 3 });
  assert.ok(fern.notes.some((n) => /Rebrickable[^\n]*2682/.test(n) && /蕨/.test(n)));
});
