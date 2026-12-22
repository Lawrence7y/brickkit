// Phase 57A：官方说明书来源清单离线核验工具（tools/instruction-sources.mjs）测试。
// 全部离线：不读取、不分发任何 PDF 或图片；真实 PDF 只做「本地缓存存在时」的可选 smoke。
// 覆盖：格式、重复文号、错摘要格式、非法页数/字节、非官方 URL、内嵌字节、
//       单册/造型歧义警告、步骤页区间越界、推荐样本一致性、cache-miss 明确报告、
//       CLI 离线模式与「指定缓存目录核对摘要/页数/封面」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  FORMAT,
  validateFixture,
  isOfficialHttpsUrl,
  verifyCache,
  inspectCachedPdf,
  sha256File,
} from '../tools/instruction-sources.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools', 'instruction-sources.mjs');
const FIXTURE = path.join(ROOT, 'bench', 'fixtures', 'instruction-sources.v1.json');
const REAL = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const EXCLUDED = ['31099', '11001', '31100', '31062', '60239'];

const clone = () => JSON.parse(JSON.stringify(REAL));
const codes = (r) => r.errors.map((e) => e.code);
const warnCodes = (r) => r.warnings.map((w) => w.code);

/* --------------------------------------------------------- 格式与真实清单 */
test('57A-1: 真实清单格式合法，3 个来源均单册、官方 HTTPS、无内嵌字节', () => {
  const v = validateFixture(REAL, { excludedSets: EXCLUDED });
  assert.deepEqual(v.errors, [], `fixture 校验错误：${JSON.stringify(v.errors)}`);
  assert.equal(REAL.format, FORMAT);
  assert.equal(REAL.sources.length, 3);
  assert.deepEqual(REAL.sources.map((s) => s.set.number), ['60177', '60249', '60179']);
  for (const s of REAL.sources) {
    assert.equal(s.booklet.total, 1);
    assert.equal(s.booklet.sequence, '1/1');
    assert.equal(s.booklet.additional, false);
    assert.equal(s.constraints.multiModel, false);
    assert.match(s.sha256, /^[0-9a-f]{64}$/);
    assert.ok(isOfficialHttpsUrl(s.officialPage));
    assert.ok(isOfficialHttpsUrl(s.pdfUrl));
  }
});

test('57A-2: 不信任文件名/标题——每条都从官方 pdfUrl 的实际路径取文号并绑定', () => {
  for (const s of REAL.sources) {
    const m = s.pdfUrl.match(/\/pdf\/[^/]+\/([^/?]+)\.pdf$/);
    assert.ok(m, `${s.id} pdfUrl 不是实际 PDF 链接`);
    assert.equal(m[1], s.docNumber, `${s.id} pdfUrl 文号与 docNumber 不一致`);
    // 封面与完成图判读都必须给出页码和方法（不是空话）
    assert.ok(s.coverReading.visual && s.coverReading.method);
    assert.ok(s.completionDisplay.visual && s.completionDisplay.method);
    assert.equal(s.completionDisplay.stepNumber, null, '完成展示页不得有编号步骤号');
    assert.ok(s.referencePage.type);
    assert.ok(Array.isArray(s.independentSteps.pdfPageRange));
    // 主模型编号步骤与页码必须分开记录
    const ps = s.pageStructure;
    assert.ok(ps && ps.mainModelNumberedSteps, '必须有 pageStructure.mainModelNumberedSteps');
    assert.ok(ps.mainModelNumberedSteps.evidence, '必须给出步骤号/页码分离的字号证据');
  }
});

test('57A-2b: 页码与步骤号分离——不得把页码当步骤号（字号证据）', () => {
  const expected = {
    '60249-6305219': { first: [5, 1], last: [43, 34], completion: 44 },
    '60177-6222318': { first: [4, 1], last: [53, 44], completion: 54 },
    '60179-6222282': { first: [6, 1], last: [76, 73], completion: 77 },
  };
  for (const s of REAL.sources) {
    const e = expected[s.id];
    const ms = s.pageStructure.mainModelNumberedSteps;
    assert.deepEqual(ms.pdfPageRange, [e.first[0], e.last[0]], `${s.id} 主模型页码范围`);
    assert.deepEqual(ms.stepRange, [e.first[1], e.last[1]], `${s.id} 主模型步骤号范围`);
    assert.notEqual(ms.pdfPageRange[0], ms.stepRange[0], `${s.id} 起始页码不得等于步骤号`);
    assert.equal(s.completionDisplay.pdfPage, e.completion);
    assert.equal(s.completionDisplay.stepNumber, null);
  }
});

/* ------------------------------------------------------------ 负例（离线） */
test('57A-3: format 不符必须报错', () => {
  const f = clone(); f.format = 'brickkit-instructions-gt/1';
  const v = validateFixture(f, { excludedSets: EXCLUDED });
  assert.ok(codes(v).includes('format-mismatch'));
});

test('57A-4: 重复文号必须报错（多造型不可混用同一文号）', () => {
  const f = clone();
  f.sources[1].docNumber = f.sources[0].docNumber;
  f.sources[1].pdfUrl = `https://assets.prod.dbix.i.lego.com/pdf/60249/${f.sources[0].docNumber}.pdf`;
  const v = validateFixture(f, { excludedSets: EXCLUDED });
  assert.ok(codes(v).includes('doc-number-duplicate'), JSON.stringify(v.errors));
});

test('57A-5: 错摘要格式（非 64 位十六进制）必须报错', () => {
  const f = clone(); f.sources[0].sha256 = 'abc123';
  const v = validateFixture(f, { excludedSets: EXCLUDED });
  assert.ok(codes(v).includes('sha256-invalid'));
});

test('57A-6: 错误文件——非官方 HTTPS / 非 PDF 路径 / 非 PDF 魔数声明必须报错', () => {
  const bad = [
    { k: 'officialPage', v: 'http://www.lego.com/en-us/service/building-instructions/60177', code: 'official-page-invalid' },
    { k: 'officialPage', v: 'https://evil.example.com/60177', code: 'official-page-invalid' },
    { k: 'pdfUrl', v: 'https://www.lego.com/en-us/service/building-instructions/60177', code: 'pdf-url-not-doc' },
  ];
  for (const b of bad) {
    const f = clone(); f.sources[0][b.k] = b.v;
    const v = validateFixture(f, { excludedSets: EXCLUDED });
    assert.ok(codes(v).includes(b.code), `${b.v} 应报 ${b.code}：${JSON.stringify(v.errors)}`);
  }
});

test('57A-7: 错误文件——内嵌 PDF 字节必须报错（清单只存元数据）', () => {
  const f = clone(); f.sources[0].evil = '%PDF-1.7\n...';
  const v = validateFixture(f, { excludedSets: EXCLUDED });
  assert.ok(codes(v).includes('embedded-bytes'));
});

test('57A-8: 非法页数/字节/步骤页越界必须报错', () => {
  const f1 = clone(); f1.sources[0].pageCount = 0;
  assert.ok(codes(validateFixture(f1, { excludedSets: EXCLUDED })).includes('page-count-invalid'));
  const f2 = clone(); f2.sources[0].bytes = -1;
  assert.ok(codes(validateFixture(f2, { excludedSets: EXCLUDED })).includes('bytes-invalid'));
  const f3 = clone(); f3.sources[0].independentSteps.pdfPageRange = [3, 999];
  assert.ok(codes(validateFixture(f3, { excludedSets: EXCLUDED })).includes('step-range-out-of-range'));
});

test('57A-9: 仓库已有套装号不得复用', () => {
  const f = clone(); f.sources[0].set.number = '31099';
  const v = validateFixture(f, { excludedSets: EXCLUDED });
  assert.ok(codes(v).includes('set-excluded'));
});

test('57A-10: 非单册/多造型给出警告（不硬判错，但显式提示逐册核实）', () => {
  const f = clone();
  f.sources[0].booklet = { sequence: '1/3', total: 3, additional: false };
  f.sources[0].constraints.multiModel = true;
  const v = validateFixture(f, { excludedSets: EXCLUDED });
  assert.ok(warnCodes(v).includes('booklet-not-single'));
  assert.ok(warnCodes(v).includes('multi-model'));
});

test('57A-11: recommended 必须指向存在的来源并给出限制', () => {
  const f = clone(); f.recommended.id = 'does-not-exist';
  assert.ok(codes(validateFixture(f, { excludedSets: EXCLUDED })).includes('recommended-unknown'));
  const g = clone(); g.recommended.limitations = [];
  assert.ok(warnCodes(validateFixture(g, { excludedSets: EXCLUDED })).includes('recommended-limitations-missing'));
});

/* -------------------------------------------------- 缓存缺失（离线明确报告） */
test('57A-12: 缓存缺失明确报告为 cache-miss，不静默跳过、不致命', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p57-empty-'));
  const results = await verifyCache(REAL, tmp);
  assert.equal(results.length, 3);
  for (const r of results) {
    const miss = r.checks.find((c) => c.code === 'cache-miss');
    assert.ok(miss, `${r.id} 应有 cache-miss`);
    assert.equal(miss.severity, 'info');
    assert.ok(miss.detail.includes('不联网下载'));
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('57A-13: 错误文件在缓存核对中判 error（非 PDF 魔数 + 跳过读取）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p57-wrong-'));
  fs.writeFileSync(path.join(tmp, '6222318.pdf'), 'not a pdf');
  const results = await verifyCache(REAL, tmp);
  const r = results.find((x) => x.docNumber === '6222318');
  assert.ok(r.checks.some((c) => c.code === 'pdf-magic' && !c.ok));
  assert.ok(r.checks.some((c) => c.code === 'pdf-read-failed' && !c.ok));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('57A-13b: 错摘要在缓存核对中判 error（有效 PDF 但摘要不符）', async (t) => {
  const src = path.join(REAL_CACHE, '6305219.pdf');
  if (!fs.existsSync(src)) { t.skip('本地官方缓存不存在'); return; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p57-sha-'));
  // 把有效 PDF 放到错误文号路径下：页数/摘要/套装号均与清单不符
  fs.copyFileSync(src, path.join(tmp, '6222318.pdf'));
  const results = await verifyCache(REAL, tmp);
  const r = results.find((x) => x.docNumber === '6222318');
  assert.ok(r.checks.some((c) => c.code === 'sha256' && !c.ok));
  assert.ok(r.checks.some((c) => c.code === 'page-count' && !c.ok));
  assert.ok(r.checks.some((c) => c.code === 'set-on-cover' && !c.ok));
  fs.rmSync(tmp, { recursive: true, force: true });
});

/* --------------------------------------- 真实缓存可选 smoke（本地存在才跑） */
const REAL_CACHE = path.join(ROOT, '.tmp', 'p57-official');
test('57A-14: 本地存在官方 PDF 时实测摘要/页数/封面（否则跳过）', async (t) => {
  const pdf = path.join(REAL_CACHE, '6305219.pdf');
  if (!fs.existsSync(pdf)) { t.skip('本地缓存不存在 .tmp/p57-official/6305219.pdf'); return; }
  const info = await inspectCachedPdf(pdf);
  const src = REAL.sources.find((s) => s.docNumber === '6305219');
  assert.equal(info.sha256, src.sha256);
  assert.equal(info.bytes, src.bytes);
  assert.equal(info.pageCount, src.pageCount);
  assert.ok(info.coverText.includes('60249'));
});

/* ------------------------------------------------------------- CLI 离线 */
test('57A-15: CLI 离线模式（无 --cache）只做格式校验，退出 0', async () => {
  const out = path.join(os.tmpdir(), `p57-cli-${process.pid}-fmt.json`);
  const { stdout } = await execFileAsync(process.execPath, [CLI, '--fixture', FIXTURE, '--out', out, '--quiet']);
  assert.equal(stdout, '');
  const report = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(report.validation.ok, true);
  assert.equal(report.summary.sources, 3);
  assert.equal(report.summary.cacheMiss, null);
  fs.rmSync(out, { force: true });
});

test('57A-16: CLI 指定缓存目录核对 SHA/页数/封面（本地缓存存在时）', async (t) => {
  if (!fs.existsSync(path.join(REAL_CACHE, '6222318.pdf'))) { t.skip('本地官方缓存不存在'); return; }
  const out = path.join(os.tmpdir(), `p57-cli-${process.pid}-cache.json`);
  await execFileAsync(process.execPath, [CLI, '--fixture', FIXTURE, '--cache', REAL_CACHE, '--out', out, '--quiet']);
  const report = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(report.summary.cacheMiss, 0);
  for (const r of report.cacheResults) {
    const errChecks = r.checks.filter((c) => c.severity === 'error' && !c.ok);
    assert.deepEqual(errChecks, [], `${r.id} 存在错误核对项`);
  }
  fs.rmSync(out, { force: true });
});
