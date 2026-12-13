import test from 'node:test';
import assert from 'node:assert/strict';
import { getMcpPrompt } from '../src/mcp/prompts.js';

const prompt = (args) => getMcpPrompt('reconstruct-from-photos', {
  photosDir: 'photos', modelName: 'demo', ...args,
}).messages[0].content.text;

test('看图选形只判断框内表面，保留局部范围和无提示基线', () => {
  const text = prompt({ choiceDims: '8x8x29' });
  assert.match(text, /角标框内.*可见表面/);
  assert.match(text, /不要按字母顺序/);
  assert.match(text, /角度.*冲突.*`\?`/);
  assert.match(text, /scope: "local-surfaces".*原样.*scaffold_generate/);
  assert.match(text, /无提示基线.*省略 `observations`/);
  assert.match(text, /`enabled` 只表示尝试/);
  assert.match(text, /`applied: true` 才说明局部选件被采纳.*选件变化/);
  assert.match(text, /`attemptedSurfaceHintHits` 是尝试命中.*`surfaceHintHits` 是最终采纳命中/);
  assert.match(text, /`applied: false` 时整批保留基线.*`surfaceHintHits` 为空/);
  assert.match(text, /`obs-local-no-hit`[\s\S]*`obs-local-unchanged`[\s\S]*`obs-local-outside-region`[\s\S]*`obs-local-unsafe`/);
  assert.match(text, /不要声称还原率提升/);
});

test('仅对有步序警告且没有自定步骤的生成稿另存重排结果，并复验', () => {
  const text = prompt({ choiceDims: '8x8x29' });
  const [planning] = text.split('### 阶段 2');
  const audits = planning.split('model_validate(seamAudit: true, motionAudit: true)');
  assert.equal(audits.length, 3, '重排前后均须在本阶段校验');
  const repair = audits[1];
  assert.match(repair, /step-order.*没有用户自定步骤.*auto_step\(.*force: true.*outPath: <新文件>/);
  assert.ok(repair.includes('parts[].step') && repair.includes('steps[]'));
  for (const args of [{}, { choiceDims: '8x8x29', observationsPath: 'out/known.json' }]) {
    assert.doesNotMatch(prompt(args), /角标框|local-surfaces|auto_step/);
    // 局部清单的回退读法只属于 choiceDims 专属提示，默认与 observationsPath 提示不得出现。
    assert.doesNotMatch(prompt(args), /applied: true|attemptedSurfaceHintHits|obs-local-no-hit/);
  }
});
