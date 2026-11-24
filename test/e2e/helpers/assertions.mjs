// test/e2e/helpers/assertions.mjs
// Domain-specific assertion utilities for BrickKit CLI and JSON outputs.

import assert from 'node:assert/strict';

/**
 * Assert that a CLI response has the expected process exit code.
 *
 * @param {{ status: number, signal?: string|null, stdout: string, stderr: string }} res
 * @param {number} expectedCode
 * @param {string} [msg]
 */
export function assertExitCode(res, expectedCode, msg) {
  const detail = `Expected exit code ${expectedCode}, got ${res.status}. Stderr:\n${res.stderr}\nStdout:\n${res.stdout}`;
  assert.equal(res.status, expectedCode, msg ? `${msg} (${detail})` : detail);
}

/**
 * Assert that a CLI response represents a successful execution with ok: true.
 *
 * @param {{ status: number, json: any, stdout: string, stderr: string }} res
 * @param {string} [msg]
 */
export function assertJsonSuccess(res, msg) {
  assertExitCode(res, 0, msg);
  assert.ok(res.json, `Expected valid JSON response in stdout. Output: ${res.stdout}`);
  const okValue = res.json.ok !== undefined ? res.json.ok : res.json.passed;
  assert.equal(okValue, true, `${msg ? `${msg}: ` : ''}Expected ok/passed === true, got: ${JSON.stringify(res.json)}`);
}

/**
 * Assert that a CLI response contains an error or failure signal.
 *
 * @param {{ status: number, json: any, stdout: string, stderr: string }} res
 * @param {string|RegExp|number} [expectedErrorCodeOrStatus]
 * @param {string} [msg]
 */
export function assertJsonError(res, expectedErrorCodeOrStatus, msg) {
  if (typeof expectedErrorCodeOrStatus === 'number') {
    assertExitCode(res, expectedErrorCodeOrStatus, msg);
  } else {
    assert.notEqual(res.status, 0, msg || `Expected non-zero exit code, got ${res.status}`);
  }

  if (res.json) {
    if (res.json.ok !== undefined) {
      assert.equal(res.json.ok, false, `${msg ? `${msg}: ` : ''}Expected json.ok === false`);
    }
    if (expectedErrorCodeOrStatus instanceof RegExp || typeof expectedErrorCodeOrStatus === 'string') {
      const serialized = JSON.stringify(res.json) + '\n' + res.stderr;
      const regex = typeof expectedErrorCodeOrStatus === 'string'
        ? new RegExp(expectedErrorCodeOrStatus)
        : expectedErrorCodeOrStatus;
      assert.match(serialized, regex, `${msg ? `${msg}: ` : ''}Expected error to match ${expectedErrorCodeOrStatus}`);
    }
  }
}

/**
 * Assert that an object has all specified top-level properties.
 *
 * @param {object} obj
 * @param {string[]} fields
 * @param {string} [msg]
 */
export function assertObjectHasFields(obj, fields, msg) {
  assert.ok(obj && typeof obj === 'object', 'Target must be an object');
  for (const f of fields) {
    assert.ok(f in obj, `${msg ? `${msg}: ` : ''}Missing required property "${f}" in ${JSON.stringify(obj)}`);
  }
}

/**
 * Assert structural gate status from diff or check results.
 *
 * @param {object} report
 * @param {boolean} expectedPassed
 */
export function assertStructuralGate(report, expectedPassed) {
  const gate = report?.overall?.structuralGate || report?.structuralGate;
  assert.ok(gate, 'Report must contain structuralGate field');
  assert.equal(gate.passed, expectedPassed, `Expected structuralGate.passed to be ${expectedPassed}`);
}
