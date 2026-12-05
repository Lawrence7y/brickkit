const PENDING_STATUS = 'pending-live-llm-api';

function pendingResult(reason = '线上 VLM API 尚未接入，离线流程不会伪造通过结论') {
  return {
    status: PENDING_STATUS,
    verdict: { ok: false, code: PENDING_STATUS, message: reason },
  };
}

function normalizeResult(result) {
  if (!result || typeof result !== 'object') {
    return {
      status: 'adapter-invalid-result',
      verdict: { ok: false, code: 'adapter-invalid-result', message: '注入的 VLM adapter 必须返回对象' },
    };
  }
  const status = result.status || 'complete';
  if (status === PENDING_STATUS || result.verdict?.code === PENDING_STATUS) {
    return {
      ...result,
      status: PENDING_STATUS,
      verdict: {
        ...(result.verdict || {}),
        ok: false,
        code: PENDING_STATUS,
      },
    };
  }
  if (!result.verdict || typeof result.verdict !== 'object' || typeof result.verdict.ok !== 'boolean') {
    return {
      ...result,
      status: 'adapter-invalid-result',
      verdict: { ok: false, code: 'adapter-invalid-result', message: 'VLM adapter result 缺少 verdict.ok 布尔值' },
    };
  }
  return { ...result, status, verdict: { ...result.verdict } };
}

/**
 * Execute an explicitly injected live adapter. Without an enabled adapter this
 * always returns a fail-closed pending result and performs no network access.
 */
export async function runLiveVlm(input, options = {}) {
  const enabled = options.enabled === true;
  const adapter = options.adapter;
  if (!enabled || typeof adapter !== 'function') {
    return pendingResult();
  }
  try {
    return normalizeResult(await adapter(input, options));
  } catch (error) {
    return {
      status: 'adapter-error',
      verdict: { ok: false, code: 'adapter-error', message: String(error?.message || error) },
    };
  }
}

/** Create a callable adapter with a fixed enabled/fake implementation boundary. */
export function createLiveVlmAdapter(options = {}) {
  return (input, invocationOptions = {}) => runLiveVlm(input, { ...options, ...invocationOptions });
}

export const pendingLiveVlm = pendingResult;
export const runLiveAdapter = runLiveVlm;
