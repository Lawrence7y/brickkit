// 规范三副本一致性门禁。
//
// 背景：仓库里 `AGENTS.md` / `CLAUDE.md` / `SKILL.md` 是同一份技能规范的三个副本，
// 会被不同宿主**分别注入**到模型上下文里。它们曾经漂移过：AGENTS 已升级到「四大红线」
// （含换员防锚定协议、`stud-intrusion` 凸点圆柱），CLAUDE/SKILL 还停在「三大红线」，
// 且 CLAUDE 的第 4 步还写着不含 `--seam-audit --motion-audit` 的旧校验口径。
// 模型同时读到两套互斥的铁律时，会按最省事的那份执行——规范文本因此成了缺陷来源。
//
// 本测试把「三份逐字相同」变成机器可校验的事实：改规范只改 AGENTS.md，然后三处同步。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILES = ['AGENTS.md', 'CLAUDE.md', 'SKILL.md'];

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** 去掉 CRLF 差异，只比较内容本身（Windows 检出的行尾与本测试无关）。 */
const normalize = (s) => s.replace(/\r\n/g, '\n');

test('规范三副本（AGENTS/CLAUDE/SKILL）逐字一致', () => {
  const base = normalize(read('AGENTS.md'));
  for (const rel of FILES.slice(1)) {
    const other = normalize(read(rel));
    assert.equal(
      other,
      base,
      `${rel} 与 AGENTS.md 不一致：规范只允许改 AGENTS.md 后三处同步（当前 ${rel} ${other.split('\n').length} 行，AGENTS.md ${base.split('\n').length} 行）`,
    );
  }
});

test('规范必须保留四道红线与防锚定接管流程（防止回退成旧版三红线）', () => {
  const src = normalize(read('AGENTS.md'));
  for (const needle of [
    '## 一、核心原则（四大红线）',
    'stud-intrusion',
    'seam-disconnected',
    'vertical-through-seam',
    'cantilever-single-stud',
    '换员防锚定铁律',
    'check-observations',
    'obs-poisoned-evidence',
    '--seam-audit --motion-audit',
  ]) {
    assert.ok(src.includes(needle), `AGENTS.md 缺少关键规范条目：${needle}`);
  }
  // 旧版口径不得复活：单独一条 seam-audit 等于漏掉 motion 审计
  assert.ok(!/validate [^\n]*--seam-audit --pretty\n/.test(src) || src.includes('--motion-audit'),
    '校验步骤不得只写 --seam-audit 而漏掉 --motion-audit');
});

test('规范与 README 的目录口径从真实数据计算', () => {
  const src = normalize(read('AGENTS.md'));
  const readJSON = (path) => JSON.parse(read(path));
  const curated = Object.keys(readJSON('catalog/parts.json').parts);
  const extended = Object.keys(readJSON('catalog/parts-ldraw.json').parts);
  const merged = new Set([...curated, ...extended]).size.toLocaleString('en-US');
  const colors = Object.keys(readJSON('catalog/colors.json').colors).length;
  const editable = readJSON('catalog/editable-parts.json');
  const hidden = new Set([...curated, ...extended]).size - editable.kept.length;
  const readme = read('README.md');
  assert.ok(src.includes(`${curated.length} 种精选零件`), '规范中的精选目录数字落后');
  assert.ok(src.includes(`合并后 ${merged}`), '合并目录数字落后');
  for (const phrase of [
    `**${curated.length}** 个候选`, `**${merged}** 个件号`, `**${colors}** 项`,
    `**${editable.kept.length.toLocaleString('en-US')}** 个可添加件号`, `**${hidden}** 个可以`,
  ]) assert.ok(readme.includes(phrase), `README 目录数字不匹配：${phrase}`);
});


test('60239 BOM 的明细合计与来源标注不混用', () => {
  const bom = JSON.parse(read('examples/60239.bom.json'));
  assert.equal(bom.totalParts, bom.parts.reduce((sum, row) => sum + row.qty, 0));
  assert.equal(bom.reportedSetParts, bom.crossCheck.bricksetSetPagePieces);
  assert.equal(bom.crossCheck.delta, bom.totalParts - bom.reportedSetParts);
});
