import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createLiveVlmAdapter,
  runLiveVlm,
} from '../src/core/convert/vlm/live-adapter.js';

test('live VLM is disabled by default and reports an honest pending verdict', async () => {
  const result = await runLiveVlm({ prompt: 'observe' });
  assert.equal(result.status, 'pending-live-llm-api');
  assert.equal(result.verdict.ok, false);
  assert.equal(result.verdict.code, 'pending-live-llm-api');
});

test('pending status cannot be upgraded to ok true', async () => {
  const result = await runLiveVlm({}, {
    enabled: true,
    adapter: async () => ({ status: 'pending-live-llm-api', verdict: { ok: true, code: 'pending-live-llm-api' } }),
  });
  assert.equal(result.status, 'pending-live-llm-api');
  assert.equal(result.verdict.ok, false);
});

test('injected fake adapter uses the same contract', async () => {
  const adapter = createLiveVlmAdapter({
    enabled: true,
    adapter: async (input) => ({ status: 'complete', observations: input, verdict: { ok: true, code: 'fake-ok' } }),
  });
  const result = await adapter({ sample: 1 });
  assert.equal(result.status, 'complete');
  assert.equal(result.verdict.ok, true);
  assert.deepEqual(result.observations, { sample: 1 });
});
