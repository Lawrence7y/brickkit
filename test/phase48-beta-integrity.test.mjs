// Phase 48D：离线 Beta 来源与完整性核验（--verify-sources）的专项测试。
//
// 只测 `tools/beta-integrity.mjs` + `tools/build-beta.mjs` 的版本门控 + `tools/check-beta.mjs`
// 的 CLI 形态；全部夹具是 os.tmpdir() 下的隔离目录（按要求不写 out/beta / dist / 仓库源码），
// 不改任何仓库文件，不跑真实渲染。
//
// 覆盖：
//   · 真阳性：按「打包器当前规则」自洽生成的清单 + 文件 → 全部严格检查通过、退出 0、包逐字节不变
//   · 负例：旧清单（无版本）、版本不符、来源摘要变化、参数变化、资产字节被改、页面被改、
//     页面源被改、缺文件、多余文件、重复 key、路径越界（清单 rel / sources）、伪造来源条目、
//     布尔/类型错误、sources 缺失
//   · CLI 形态：child_process 真跑 `--verify-sources [--json] [--quiet] [--browser]`；
//     默认（不带 --verify-sources）行为与退出码保持兼容；browser 缺浏览器仍失败
//   · --reuse-assets 的版本门控：旧版/错版清单不会被「盖章」为可复用（复用同一 assessAssetReuse）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import * as build from '../tools/build-beta.mjs';
import {
  duplicateJsonKeys, expectedEntries, inspectArtifacts, inspectManifest, isSafeRel,
  recomputeAssetInputs, safePath, verifyBetaSources,
} from '../tools/beta-integrity.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHECKER = path.join(ROOT, 'tools/check-beta.mjs');

// ───────────────────────── 夹具：可自洽的最小仓库根 ─────────────────────────

/** 造一个「小仓库根」：把全部来源文件按当前仓库内容复制到临时根，package.json 版本可改。 */
function makeFixtureRoot(t, { version = '0.3.0-fixture', extraSources = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca48d-src-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const copy = (rel, destRel = rel) => {
    const from = path.join(ROOT, rel);
    const to = path.join(dir, destRel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (!fs.existsSync(from)) throw new Error(`夹具依赖源码缺失：${rel}（当前仓库应有该文件）`);
    fs.copyFileSync(from, to);
  };
  const files = [
    'cli/brickkit.mjs', 'dist/viewer.html', 'tools/eval-candidate-reachability.mjs',
    build.DRAFT_PHOTOS, build.PHOTO_SOURCE,
    'catalog/parts.json', 'catalog/parts-ldraw.json', 'catalog/colors.json',
    ...Object.values(build.MODEL_SPECS).map((m) => m.source),
    ...extraSources,
  ];
  for (const rel of files) copy(rel);
  for (const name of build.SITE_FILES) {
    const to = path.join(dir, 'beta', name);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const real = path.join(ROOT, 'beta', name);
    if (fs.existsSync(real)) fs.copyFileSync(real, to);
    else fs.writeFileSync(to, `<!doctype html><title>${name}</title>\n`); // 只在本夹具里允许缺页面源
  }
  for (const d of ['catalog/ldraw', 'catalog/ldraw-full']) {
    const to = path.join(dir, d);
    fs.mkdirSync(to, { recursive: true });
    fs.writeFileSync(path.join(to, 'fixture.dat'), `fixture ${d}\n`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  pkg.version = version;
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  return { dir, pkgName: pkg.name, version };
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * 按「打包器当前规则」生成一份自洽清单 + 固定文件（不跑真实渲染：字节是夹具字节）。
 * @returns {{pkgDir:string, manifest:object, manifestFile:string}}
 */
function makeSelfConsistentPackage(t, { version = '0.3.0-fixture', assetsOnly = false } = {}) {
  const { dir: root, pkgName } = makeFixtureRoot(t, { version });
  const pkgDir = path.join(root, 'out', 'beta');
  fs.mkdirSync(pkgDir, { recursive: true });
  const assets = {};
  for (const spec of build.ASSET_SPECS) {
    const re = recomputeAssetInputs(spec, { root });
    assert.equal(re.ok, true, `夹具无法重算 ${spec.rel}：${re.errors?.join('；')}`);
    const data = Buffer.from(`fixture-bytes:${spec.rel}:v1\n`, 'utf8');
    const dest = safePath(pkgDir, spec.rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
    assets[spec.rel] = {
      kind: spec.kind,
      fingerprint: re.fingerprint,
      version: { name: pkgName, version },
      sources: re.sources,
      params: re.params,
      sha256: sha256(data),
      bytes: data.length,
      validation: { ok: true, errors: [] },
    };
  }
  let site = null;
  if (!assetsOnly) {
    site = [];
    for (const name of build.SITE_FILES) {
      const data = fs.readFileSync(path.join(root, 'beta', name));
      fs.writeFileSync(path.join(pkgDir, name), data);
      site.push({ rel: name, bytes: data.length, sha256: sha256(data) });
    }
  }
  const manifest = {
    format: build.SCHEMA,
    tool: 'tools/build-beta.mjs',
    package: { name: pkgName, version },
    version: { name: pkgName, version },
    target: 'out/beta',
    buildStartedAt: new Date().toISOString(),
    assets,
    assetsOnly,
    site,
  };
  const manifestFile = path.join(pkgDir, build.MANIFEST_NAME);
  fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  return { root, pkgDir, manifest, manifestFile };
}

const readManifest = (pkgDir) => JSON.parse(fs.readFileSync(path.join(pkgDir, build.MANIFEST_NAME), 'utf8'));
const writeManifest = (pkgDir, manifest) => fs.writeFileSync(path.join(pkgDir, build.MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`);

/** 树哈希：证明核验只读（前后逐字节一致）。 */
function treeHash(dir) {
  const parts = [];
  const walk = (d, prefix) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(d, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(abs, rel);
      else parts.push(`${rel}:${fs.statSync(abs).size}:${sha256(fs.readFileSync(abs))}`);
    }
  };
  walk(dir, '');
  return parts.join('|');
}

const checkById = (checks, id) => checks.find((c) => c.id === id);
const failDetail = (checks, id) => {
  const hit = checkById(checks, id);
  assert.ok(hit, `缺少检查项 ${id}；实有：${checks.map((c) => c.id).join(', ')}`);
  assert.equal(hit.status, 'fail', `期望 ${id} 失败，实际 ${hit.status}：${hit.detail}`);
  return hit.detail;
};
const passOk = (checks, id) => {
  const hit = checkById(checks, id);
  assert.ok(hit, `缺少检查项 ${id}`);
  assert.equal(hit.status, 'pass', `${id} 应为 pass：${hit.detail}`);
};

// ───────────────────────── 真阳性 ─────────────────────────

test('真阳性：按当前打包规则自洽的包，严格核验 14 项全部通过且只读', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  const before = treeHash(pkgDir);
  const res = await verifyBetaSources({ dir: pkgDir, root });
  assert.deepEqual(res.failures, []);
  assert.equal(res.counts.fail, 0);
  assert.equal(res.checks.length, 14);
  for (const id of ['manifest/format', 'manifest/complete', 'manifest/unique', 'manifest/version', 'manifest/fields',
    'manifest/rel', 'sources/known', 'sources/fingerprint', 'sources/params', 'sources/site',
    'artifacts/exist', 'artifacts/sha256', 'artifacts/unlisted', 'reuse/verdict']) {
    passOk(res.checks, id);
  }
  assert.equal(treeHash(pkgDir), before, '严格核验不得改动包');
});

test('真阳性（--assets-only 形态）：site=null 时不要求页面文件，其余照查', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t, { assetsOnly: true });
  const res = await verifyBetaSources({ dir: pkgDir, root });
  assert.deepEqual(res.failures, []);
  assert.equal(checkById(res.checks, 'manifest/complete').status, 'pass');
  assert.equal(checkById(res.checks, 'sources/site').status, 'pass');
});

// ───────────────────────── 负例：旧清单与版本 ─────────────────────────

test('负例：旧清单没有版本信息 → 版本/字段/复用三项失败，并点名 package.json', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  const m = readManifest(pkgDir);
  delete m.version;
  delete m.package;
  for (const rec of Object.values(m.assets)) delete rec.version;
  writeManifest(pkgDir, m);
  const res = await verifyBetaSources({ dir: pkgDir, root });
  assert.match(failDetail(res.checks, 'manifest/version'), /与(?:当前 )?package\.json|不一致/);
  assert.match(failDetail(res.checks, 'manifest/fields'), /version/);
  assert.match(failDetail(res.checks, 'reuse/verdict'), /不能复用/);
  assert.equal(checkById(res.checks, 'artifacts/sha256').status, 'pass', '字节本身没变，只有版本不符');
});

test('负例：清单记录的版本与 package.json 不一致（错版）→ 失败并指出两个版本', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t, { version: '0.3.0-fixture' });
  const m = readManifest(pkgDir);
  m.version.version = '0.2.0';
  m.package.version = '0.3.0-fixture'; // package 与 version 也不一致 → fields 报
  writeManifest(pkgDir, m);
  const res = await verifyBetaSources({ dir: pkgDir, root });
  const d = failDetail(res.checks, 'manifest/version');
  assert.match(d, /0\.2\.0/);
  assert.match(d, /0\.3\.0-fixture/);
  assert.match(failDetail(res.checks, 'reuse/verdict'), /不能复用/);
});

test('负例：单条资产版本不符 → 点名该资产；其余仍展示完整清单', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  const m = readManifest(pkgDir);
  m.assets['models/cottage.brick.json'].version.version = '0.0.1-old';
  writeManifest(pkgDir, m);
  const res = await verifyBetaSources({ dir: pkgDir, root });
  assert.match(failDetail(res.checks, 'manifest/version'), /models\/cottage\.brick\.json/);
});

// ───────────────────────── 负例：来源摘要与参数变化 ─────────────────────────

test('负例：仓库源码变化（源摘要变化）→ 来源指纹失败并点名相对路径与新旧摘要', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  fs.appendFileSync(path.join(root, 'cli/brickkit.mjs'), '\n// changed after build\n');
  const res = await verifyBetaSources({ dir: pkgDir, root });
  const d = failDetail(res.checks, 'sources/fingerprint');
  assert.match(d, /cli\/brickkit\.mjs/);
  assert.match(d, /来源变化/);
  assert.match(d, /images\/cottage\.png/);
  assert.match(failDetail(res.checks, 'reuse/verdict'), /不能复用/);
  assert.equal(checkById(res.checks, 'artifacts/sha256').status, 'pass', '包内字节未变，是来源变了');
});

test('负例：初稿照片源变化 → 初稿资产来源指纹失败并点名照片相对路径', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  fs.appendFileSync(path.join(root, 'examples/lantern-photos-gt/lantern_gt_top_ortho.jpg'), Buffer.from([0]));
  const res = await verifyBetaSources({ dir: pkgDir, root });
  const d = failDetail(res.checks, 'sources/fingerprint');
  assert.match(d, /examples\/lantern-photos-gt\/lantern_gt_top_ortho\.jpg/);
  assert.match(d, /models\/lantern-draft\.html|models\/lantern-draft\.brick\.json|images\/lantern-draft\.png/);
});

test('负例：清单 params 被改 → sources/params 失败并指出两边参数', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  const m = readManifest(pkgDir);
  m.assets['images/cottage.png'].params = { ...m.assets['images/cottage.png'].params, az: 99 };
  writeManifest(pkgDir, m);
  const res = await verifyBetaSources({ dir: pkgDir, root });
  const d = failDetail(res.checks, 'sources/params');
  assert.match(d, /images\/cottage\.png/);
  assert.match(d, /99/);
});

test('负例：清单指纹字段被单改 → sources/fingerprint 报「指纹字段被改」', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  const m = readManifest(pkgDir);
  m.assets['images/lantern.png'].fingerprint = 'a'.repeat(64);
  writeManifest(pkgDir, m);
  const res = await verifyBetaSources({ dir: pkgDir, root });
  const d = failDetail(res.checks, 'sources/fingerprint');
  assert.match(d, /images\/lantern\.png/);
  assert.match(d, /指纹字段被改|记录被改\/伪造|来源集合一致/);
});

// ───────────────────────── 负例：包内字节被篡改 ─────────────────────────

test('负例：交付资产字节被改 → artifacts/sha256 失败，点名相对路径与新旧摘要', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  const file = path.join(pkgDir, 'images/mecha.png');
  const orig = fs.readFileSync(file);
  fs.writeFileSync(file, Buffer.concat([orig, Buffer.from('tamper')]));
  const res = await verifyBetaSources({ dir: pkgDir, root });
  const d = failDetail(res.checks, 'artifacts/sha256');
  assert.match(d, /images\/mecha\.png/);
  assert.match(d, /实际 sha256/);
  assert.match(d, /清单记录/);
  assert.match(failDetail(res.checks, 'reuse/verdict'), /images\/mecha\.png/);
});

test('负例：页面文件被改 → artifacts/sha256 失败，点名页面名', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  fs.appendFileSync(path.join(pkgDir, 'index.html'), '\n<!-- tamper -->\n');
  const res = await verifyBetaSources({ dir: pkgDir, root });
  assert.match(failDetail(res.checks, 'artifacts/sha256'), /index\.html/);
});

test('负例：页面源码（beta/）变化 → sources/site 失败，点名 beta/ 路径', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  fs.appendFileSync(path.join(root, 'beta', 'home.js'), '\n// changed\n');
  const res = await verifyBetaSources({ dir: pkgDir, root });
  const d = failDetail(res.checks, 'sources/site');
  assert.match(d, /beta\/home\.js/);
  assert.equal(checkById(res.checks, 'artifacts/sha256').status, 'pass', '包内页面字节未改，是源码变了');
});

// ───────────────────────── 负例：缺失 / 多余 / 结构 ─────────────────────────

test('负例：交付资产缺失 → artifacts/exist 点名缺的文件', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  fs.rmSync(path.join(pkgDir, 'manuals/mecha.pdf'));
  const res = await verifyBetaSources({ dir: pkgDir, root });
  assert.match(failDetail(res.checks, 'artifacts/exist'), /manuals\/mecha\.pdf/);
});

test('负例：包内出现清单外文件（含伪装普通文件）→ artifacts/unlisted 失败', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  fs.writeFileSync(path.join(pkgDir, 'unexpected.txt'), 'hi');
  fs.mkdirSync(path.join(pkgDir, 'models'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'models', 'ghost.brick.json'), '{}');
  const res = await verifyBetaSources({ dir: pkgDir, root });
  const d = failDetail(res.checks, 'artifacts/unlisted');
  assert.match(d, /unexpected\.txt/);
  assert.match(d, /models\/ghost\.brick\.json/);
});

test('负例：清单缺字段（fingerprint / validation）→ manifest/fields 逐项点名', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  const m = readManifest(pkgDir);
  delete m.assets['models/cottage.brick.json'].fingerprint;
  delete m.assets['models/lantern.html'].validation;
  m.assets['images/cottage.png'].sha256 = 'not-a-hash';
  writeManifest(pkgDir, m);
  const res = await verifyBetaSources({ dir: pkgDir, root });
  const d = failDetail(res.checks, 'manifest/fields');
  assert.match(d, /models\/cottage\.brick\.json/);
  assert.match(d, /fingerprint/);
  assert.match(d, /models\/lantern\.html/);
  assert.match(d, /validation/);
  assert.match(d, /images\/cottage\.png/);
  assert.match(d, /sha256/);
});

test('负例：清单不是对象 / 坏 JSON → 全部严格项失败并说明根因', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  fs.writeFileSync(path.join(pkgDir, build.MANIFEST_NAME), '{ not json');
  const res = await verifyBetaSources({ dir: pkgDir, root });
  assert.equal(res.counts.pass, 1, '只有与清单无关的 sources/known 仍可通过');
  assert.equal(checkById(res.checks, 'sources/known').status, 'pass');
  assert.match(checkById(res.checks, 'manifest/format').detail, /不是合法 JSON/);
  for (const id of ['sources/fingerprint', 'artifacts/sha256', 'reuse/verdict']) {
    assert.equal(checkById(res.checks, id).status, 'fail');
  }
});

test('负例：清单缺一条固定条目 / 多一条未知条目 → manifest/complete 点名', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  const m = readManifest(pkgDir);
  delete m.assets['models/mecha.html'];
  m.assets['models/extra.brick.json'] = { ...m.assets['models/cottage.brick.json'] };
  writeManifest(pkgDir, m);
  const res = await verifyBetaSources({ dir: pkgDir, root });
  const d = failDetail(res.checks, 'manifest/complete');
  assert.match(d, /缺少资产条目 models\/mecha\.html/);
  assert.match(d, /未知资产条目 models\/extra\.brick\.json/);
});

test('负例：重复 key（JSON.parse 静默丢第一条）→ manifest/unique 失败', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  const raw = fs.readFileSync(path.join(pkgDir, build.MANIFEST_NAME), 'utf8');
  // 在 assets 对象里重复一个资产 key（值相同，JSON.parse 看不出）
  const needle = '"models/cottage.brick.json": {';
  const idx = raw.indexOf(needle);
  assert.ok(idx > 0);
  const valueStart = raw.indexOf('{', idx);
  // 找到该条目对象结束（按括号配平）
  let depth = 0; let end = -1;
  for (let i = valueStart; i < raw.length; i++) {
    if (raw[i] === '{') depth++;
    else if (raw[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  assert.ok(end > 0, '找不到条目结尾');
  // 重复整个条目：片段从 key 到对象结尾，插在它自己后面（属于同一个 assets 对象）
  const entry = raw.slice(idx, end);
  const dup = raw.slice(0, end) + ',\n  ' + entry + raw.slice(end);
  JSON.parse(dup); // 仍是合法 JSON：静默去重
  fs.writeFileSync(path.join(pkgDir, build.MANIFEST_NAME), dup);
  const res = await verifyBetaSources({ dir: pkgDir, root });
  const d = failDetail(res.checks, 'manifest/unique');
  assert.match(d, /models\/cottage\.brick\.json/);
  assert.match(d, /重复 key/);
});

test('工具函数：duplicateJsonKeys 只查对象层、不误报字符串里的同名文本', () => {
  assert.deepEqual(duplicateJsonKeys('{"a":1,"b":{"a":2}}'), []);
  assert.deepEqual(duplicateJsonKeys('{"a":"say \\"a\\": 1","b":"x \\"a\\": 2"}'), []);
  const dup = duplicateJsonKeys('{"a":1,"a":2}');
  assert.equal(dup.length, 1);
  assert.equal(dup[0].key, 'a');
  assert.equal(duplicateJsonKeys('{"x":{"k":1,"k":2}}')[0].path, 'x');
  assert.equal(duplicateJsonKeys('not json {'), null);
});

// ───────────────────────── 负例：路径越界（不信任清单路径）─────────────────────────

test('负例：清单资产 rel 越界（../ / 绝对路径）→ manifest/rel 失败，且不去读越界文件', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  const m = readManifest(pkgDir);
  // 在清单里塞入越界 key：正确实现应拒绝，且绝不能去读取这些路径
  m.assets['../../package.json'] = { ...m.assets['models/cottage.brick.json'] };
  m.assets['C:/windows/win.ini'] = { ...m.assets['models/cottage.brick.json'] };
  writeManifest(pkgDir, m);
  const res = await verifyBetaSources({ dir: pkgDir, root });
  const d = failDetail(res.checks, 'manifest/rel');
  assert.match(d, /越界或非相对/);
  // 不能因为越界 key 而报「资产缺失」之外的误判：它本来就不该被当成合法资产
  assert.equal(checkById(res.checks, 'artifacts/exist').status, 'pass', '越界 key 不得被当资产去读');
});

test('负例：清单 site rel 越界 → manifest/rel 失败并点名该条目', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  const m = readManifest(pkgDir);
  m.site.push({ rel: '../../outside.html', bytes: 1, sha256: '0'.repeat(64) });
  writeManifest(pkgDir, m);
  const res = await verifyBetaSources({ dir: pkgDir, root });
  const d = failDetail(res.checks, 'manifest/rel');
  assert.match(d, /outside\.html/);
});

test('负例：清单 sources 里塞入越界/未知来源路径 → sources/fingerprint 失败并点名，不读该路径', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  const m = readManifest(pkgDir);
  m.assets['images/cottage.png'].sources['../../secret.txt'] = 'f'.repeat(64);
  m.assets['images/cottage.png'].sources['tools/not-in-whitelist.mjs'] = 'e'.repeat(64);
  writeManifest(pkgDir, m);
  const res = await verifyBetaSources({ dir: pkgDir, root });
  const d = failDetail(res.checks, 'sources/fingerprint');
  assert.match(d, /images\/cottage\.png/);
  assert.match(d, /secret\.txt|不在当前规则/);
  assert.match(d, /not-in-whitelist/);
});

test('工具函数：isSafeRel / safePath 拒绝绝对路径、盘符、反斜杠、.. 与空段', () => {
  assert.equal(isSafeRel('models/cottage.brick.json'), true);
  for (const bad of ['../x', 'a/../../x', '/abs/x', 'C:\\x', 'C:/x', 'a\\b', '', '.', 'a/./b', 'a//b', 'a/\u0000b']) {
    assert.equal(isSafeRel(bad), false, `应拒绝 ${JSON.stringify(bad)}`);
  }
  const base = path.join(os.tmpdir(), 'orca48d-base');
  assert.equal(safePath(base, 'a/b'), path.join(base, 'a', 'b'));

  assert.equal(safePath(base, '../x'), null);
  assert.equal(safePath(base, '/x'), null);
});

test('负例：清单写「干净」的 sources 但实际来源集合不同（新增未知 key 配合法哈希）仍失败', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  const m = readManifest(pkgDir);
  const rec = m.assets['models/cottage.brick.json'];
  rec.sources['examples/cottage.brick.json'] = '0'.repeat(64); // 篡改来源摘要
  writeManifest(pkgDir, m);
  const res = await verifyBetaSources({ dir: pkgDir, root });
  const d = failDetail(res.checks, 'sources/fingerprint');
  assert.match(d, /models\/cottage\.brick\.json/);
  assert.match(d, /来源变化|记录被改\/伪造|来源指纹与当前源码不一致/);
});

// ───────────────────────── --reuse-assets 版本门控（打包器）─────────────────────────

test('打包器 --reuse-assets 门控：同版本 + 指纹/哈希/校验全对才复用；旧版/错版清单整体不复用', () => {
  const spec = build.ASSET_SPECS[0];
  const sources = { 'examples/cottage.brick.json': 'a'.repeat(64) };
  const fp = build.computeFingerprint({ spec, sources, params: { copy: true } });
  const currentHash = 'b'.repeat(64);
  const version = { name: 'brickkit', version: '0.3.0' };
  const rec = { fingerprint: fp, sha256: currentHash, validation: { ok: true }, version };
  const base = { format: build.SCHEMA, version, assets: { [spec.rel]: rec } };

  assert.deepEqual(build.assessAssetReuse({ manifest: base, spec, fingerprint: fp, currentHash, version }),
    { reusable: true, reason: 'verified' });

  // 旧清单：没有 version 字段 → 不盖章
  const oldManifest = { format: build.SCHEMA, assets: { [spec.rel]: { ...rec, version: undefined } } };
  assert.equal(build.assessAssetReuse({ manifest: oldManifest, spec, fingerprint: fp, currentHash, version }).reason, 'version-mismatch');

  // 错版：清单版本与当前 package.json 不同 → 不复用（即使指纹/哈希都对）
  const wrongManifest = { format: build.SCHEMA, version: { name: 'brickkit', version: '0.2.0' }, assets: { [spec.rel]: rec } };
  assert.equal(build.assessAssetReuse({ manifest: wrongManifest, spec, fingerprint: fp, currentHash, version }).reason, 'version-mismatch');

  // 资产条目自身版本不符也要拦
  const wrongAsset = { format: build.SCHEMA, version, assets: { [spec.rel]: { ...rec, version: { name: 'brickkit', version: '0.2.0' } } } };
  assert.equal(build.assessAssetReuse({ manifest: wrongAsset, spec, fingerprint: fp, currentHash, version }).reason, 'version-mismatch');

  // 兼容：不传 version 的旧调用方照旧走指纹/哈希/校验三条件
  assert.equal(build.assessAssetReuse({ manifest: base, spec, fingerprint: fp, currentHash }).reusable, true, '不传 version 保持旧三条件');
  assert.equal(build.assessAssetReuse({ manifest: base, spec, fingerprint: 'other', currentHash, version }).reason, 'sources-changed');
  assert.equal(build.assessAssetReuse({ manifest: base, spec, fingerprint: fp, currentHash: 'x', version }).reason, 'artifact-changed');
});

test('打包器版本读取：缺 package.json / 缺字段 直接报错；完整时返回 name+version', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca48d-pkg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => build.readPackageVersion(dir), /package\.json/);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x' }));
  assert.throws(() => build.readPackageVersion(dir), /version/);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '1.0.0' }));
  assert.throws(() => build.readPackageVersion(dir), /name/);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: ' x ', version: ' 1.0.0 ' }));
  assert.deepEqual(build.readPackageVersion(dir), { name: 'x', version: '1.0.0' });
  assert.deepEqual(build.buildVersion(dir), { name: 'x', version: '1.0.0' });
  assert.equal(build.versionMatches({ name: 'x', version: '1.0.0' }, { name: 'x', version: '1.0.0' }), true);
  assert.equal(build.versionMatches({ name: 'x', version: '0.9.0' }, { name: 'x', version: '1.0.0' }), false);
  assert.equal(build.versionMatches(undefined, { name: 'x', version: '1.0.0' }), false);
});

// ───────────────────────── CLI 形态与兼容 ─────────────────────────

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [CHECKER, ...args], {
    cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 120000, env: { ...process.env, ...env },
  });
}

test('CLI：parseArgs 兼容默认值并识别 --verify-sources，未知参数仍报错', () => {
  assert.equal(build.SCHEMA, 'brickkit-beta-build/1');
  // check-beta 的 parseArgs 是导出函数：直接调用验证，避免启动整包
  return import('../tools/check-beta.mjs').then(({ parseArgs }) => {
    assert.deepEqual(parseArgs([]), {
      dir: path.join(ROOT, 'out/beta'), browser: false, json: false, quiet: false, timeout: 120000, help: false, verifySources: false,
    });
    assert.equal(parseArgs(['--verify-sources']).verifySources, true);
    assert.equal(parseArgs(['--dir', 'x', '--verify-sources', '--browser', '--json']).verifySources, true);
    assert.equal(parseArgs(['--dir', 'x', '--verify-sources', '--browser']).browser, true);
    assert.throws(() => parseArgs(['--verify-source']), /未知参数/);
  });
});

test('CLI：--help 列出 --verify-sources 并退出 0；未知参数退出 2', () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--verify-sources/);
  assert.match(help.stdout, /自洽性/);
  const bad = runCli(['--verify-source', '--json']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /未知参数/);
});

test('CLI：真跑 --verify-sources --json 对「旧清单 + 改动源码」的旧包安全失败（退出 1，给出相对路径）', (t) => {
  // 只在隔离夹具上跑：把真仓库源码的副本 + 一份「旧清单」放临时目录，用 --dir 指向它
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  const m = readManifest(pkgDir);
  delete m.version; delete m.package;
  for (const rec of Object.values(m.assets)) delete rec.version;
  m.assets['images/cottage.png'].sources['cli/brickkit.mjs'] = '0'.repeat(64);
  writeManifest(pkgDir, m);

  // 注意：CLI 的 --verify-sources 用的是仓库 ROOT 作为源码根（不是夹具 root）；直接调 API 不便在此断言 CLI 退出码，
  // 因此这里用 `--dir` 指向夹具包 + 真实 ROOT，验证「旧清单会失败且退出码 1」。
  const res = runCli(['--dir', pkgDir, '--verify-sources', '--json']);
  assert.equal(res.status, 1, `期望退出 1，stdout=${res.stdout.slice(0, 300)} stderr=${res.stderr.slice(0, 300)}`);
  const report = JSON.parse(res.stdout);
  assert.equal(report.ok, false);
  assert.ok(report.failures.some((f) => f.id === 'manifest/version'), '旧清单应命中 manifest/version');
  const verify = report.checks.filter((c) => c.verify);
  assert.equal(verify.length, 14, '严格核验项应全部出自 beta-integrity');
  assert.ok(report.checks.some((c) => c.id === 'sources/known'));
  assert.ok(report.checks.every((c) => c.verify === true ? ['manifest/format', 'manifest/complete', 'manifest/unique',
    'manifest/version', 'manifest/fields', 'manifest/rel', 'sources/known', 'sources/fingerprint', 'sources/params',
    'sources/site', 'artifacts/exist', 'artifacts/sha256', 'artifacts/unlisted', 'reuse/verdict'].includes(c.id) : true));
});

test('CLI：不带 --verify-sources 保持旧行为（不加载严格核验项，静态黑盒检查照旧）', (t) => {
  const { pkgDir } = makeSelfConsistentPackage(t);
  const res = runCli(['--dir', pkgDir, '--json']);
  const report = JSON.parse(res.stdout);
  assert.equal(report.checks.some((c) => c.id.startsWith('manifest/') || c.id.startsWith('artifacts/') || c.id.startsWith('reuse/')), false,
    '默认模式不应加载严格核验项');
  // 旧静态黑盒检查仍独立运行：对夹具（非真实 HTML/PDF/PNG）它应报静态失败，而不是崩溃或报严格项
  assert.ok(report.checks.some((c) => c.id === 'files/required'));
  assert.ok(report.checks.every((c) => c.verify === undefined));
  assert.equal(res.status, report.ok ? 0 : 1, '退出码仍由静态检查结果决定');
});

test('CLI：--verify-sources --browser 缺浏览器时不得当作通过（退出 1）', (t) => {
  const { pkgDir } = makeSelfConsistentPackage(t);
  const res = runCli(['--dir', pkgDir, '--verify-sources', '--browser', '--json'], { BETA_CHECK_FORCE_NO_BROWSER: '1' });
  assert.equal(res.status, 1);
  const report = JSON.parse(res.stdout);
  assert.equal(report.checks.find((c) => c.id === 'browser/available').status, 'fail');
  assert.equal(report.checks.some((c) => c.id.startsWith('browser/') && c.status === 'pass'), false);
});

// ───────────────────────── 组合：核验只读的副作用检查 ─────────────────────────

test('只读：严格核验前后包与源码根逐字节一致（含失败路径）', async (t) => {
  const { root, pkgDir } = makeSelfConsistentPackage(t);
  const beforePkg = treeHash(pkgDir);
  const beforeSrc = treeHash(path.join(root, 'cli'));
  fs.appendFileSync(path.join(pkgDir, 'index.html'), 'tamper\n');
  const afterTamper = treeHash(pkgDir);
  const res = await verifyBetaSources({ dir: pkgDir, root });
  assert.equal(checkById(res.checks, 'artifacts/sha256').status, 'fail');
  assert.equal(treeHash(pkgDir), afterTamper, '失败时也不得改动包');
  assert.equal(treeHash(path.join(root, 'cli')), beforeSrc, '不得改动源码');
  assert.notEqual(beforePkg, afterTamper);
});

// ───────────────────────── 文档/兼容：期望清单与打包器同源 ─────────────────────────

test('契约同源：严格核验的固定清单与 build-beta 的 ASSET_SPECS / SITE_FILES 完全一致', () => {
  const { assets, site } = expectedEntries();
  assert.deepEqual(assets, build.plannedAssetPaths().slice().sort());
  assert.deepEqual(site, build.plannedSitePaths().map((p) => p.replace(/^beta\//, '')).sort());
  assert.equal(assets.length, 17);
  assert.equal(site.length, 6);
});
