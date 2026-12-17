import test from 'node:test';
import assert from 'node:assert/strict';
import { runCampusAuth, waitForGatewayState } from '../src/services/campusAuth.js';
import { delay } from '../src/services/asyncTasks.js';

const offline = { result: 0, v4ip: '192.0.2.8' };
const online = { result: 1, v4ip: '192.0.2.8' };

function harness(overrides = {}) {
  const calls = [];
  const options = {
    intent: 'login',
    readStatus: async () => offline,
    logout: async () => { calls.push('logout'); return { result: 1 }; },
    resolveLoginUrl: async () => { calls.push('resolve'); return 'https://example.test/login'; },
    resetSession: async () => { calls.push('reset-session'); },
    openLogin: async () => { calls.push('open-login'); },
    waitForState: async ({ target, confirmations }) => {
      calls.push(`wait-${target}-${confirmations || 1}`);
      return { matched: true, status: target === 'online' ? online : offline };
    },
    onProgress: (phase) => calls.push(phase),
    ...overrides,
  };
  return { calls, options };
}

test('login prepares the session and waits for gateway confirmation', async () => {
  const { calls, options } = harness();
  assert.equal((await runCampusAuth(options)).outcome, 'online');
  assert.deepEqual(calls, [
    'checking', 'preparing-login', 'resolve', 'clearing-session', 'reset-session',
    'open-login', 'awaiting-login', 'wait-online-1',
  ]);
});

test('logout goes through the gateway before clearing the panel and opening login', async () => {
  const { calls, options } = harness({ intent: 'logout', readStatus: async () => online });
  assert.equal((await runCampusAuth(options)).outcome, 'online');
  assert.deepEqual(calls, [
    'checking', 'disconnecting', 'logout', 'verifying-logout', 'wait-offline-2',
    'preparing-login', 'resolve', 'clearing-session', 'reset-session',
    'open-login', 'awaiting-login', 'wait-online-1',
  ]);
});

test('logout on an already offline device still continues to login', async () => {
  const { calls, options } = harness({ intent: 'logout' });
  const result = await runCampusAuth(options);
  assert.equal(result.outcome, 'online');
  assert.equal(result.disconnected, true);
  assert.ok(!calls.includes('logout'));
  assert.ok(calls.includes('open-login'));
});

test('login on an online device does not clear sessions or disconnect it', async () => {
  const { calls, options } = harness({ readStatus: async () => online });
  assert.equal((await runCampusAuth(options)).outcome, 'already-online');
  assert.deepEqual(calls, ['checking']);
});

test('a lost logout response does not override confirmed offline state', async () => {
  const { calls, options } = harness({
    intent: 'logout', readStatus: async () => online,
    logout: async () => { throw new Error('response lost'); },
  });
  assert.equal((await runCampusAuth(options)).outcome, 'online');
  assert.ok(calls.includes('open-login'));
});

test('logout acknowledgement alone cannot establish that the device is offline', async () => {
  const { calls, options } = harness({
    intent: 'logout', readStatus: async () => online,
    waitForState: async () => ({ matched: false, status: online, observedState: 'online' }),
  });
  await assert.rejects(runCampusAuth(options), { code: 'LOGOUT_UNCONFIRMED' });
  assert.ok(!calls.includes('reset-session'));
  assert.ok(!calls.includes('open-login'));
});

test('an unknown initial status never causes a logout or opens an incorrect login', async () => {
  const { calls, options } = harness({ readStatus: async () => ({ result: 2 }) });
  await assert.rejects(runCampusAuth(options), { code: 'STATUS_UNAVAILABLE' });
  assert.deepEqual(calls, ['checking']);
});

test('a status request timeout is reported as unavailable instead of leaving an operation busy', async () => {
  const { options } = harness({ readStatus: async () => { throw new DOMException('timeout', 'AbortError'); } });
  await assert.rejects(runCampusAuth(options), { code: 'STATUS_UNAVAILABLE' });
});

test('missing device IP prevents sending a logout request', async () => {
  const { calls, options } = harness({ intent: 'logout', readStatus: async () => ({ result: 1 }) });
  await assert.rejects(runCampusAuth(options), { code: 'IP_UNAVAILABLE' });
  assert.deepEqual(calls, ['checking']);
});

test('an unfinished login remains pending instead of being declared failed', async () => {
  const { options } = harness({ waitForState: async () => ({ matched: false, observedState: 'unknown' }) });
  assert.equal((await runCampusAuth(options)).outcome, 'pending');
});

test('cancellation during session cleanup prevents subsequent login navigation', async () => {
  const controller = new AbortController();
  let release;
  const { calls, options } = harness({
    signal: controller.signal,
    resetSession: () => new Promise((resolve) => { release = resolve; }),
  });
  const operation = runCampusAuth(options);
  await delay(2);
  controller.abort();
  await assert.rejects(operation, { name: 'AbortError' });
  release();
  await delay(1);
  assert.ok(!calls.includes('open-login'));
});

test('cancellation after logout confirmation prevents clearing sessions and opening login', async () => {
  const controller = new AbortController();
  const { calls, options } = harness({
    intent: 'logout', readStatus: async () => online, signal: controller.signal,
    waitForState: async () => { controller.abort(); return { matched: true, status: offline }; },
  });
  await assert.rejects(runCampusAuth(options), { name: 'AbortError' });
  assert.ok(!calls.includes('resolve'));
});

test('status polling tolerates transient network errors and then confirms offline', async () => {
  const responses = [new Error('slow'), { result: 3 }, offline, offline];
  const result = await waitForGatewayState({
    target: 'offline', timeoutMs: 1000, intervalMs: 1, confirmations: 2,
    readStatus: async () => {
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response;
    },
  });
  assert.equal(result.matched, true);
  assert.equal(responses.length, 0);
});

test('unknown responses and timeouts are never treated as offline', async () => {
  const result = await waitForGatewayState({
    target: 'offline', timeoutMs: 15, intervalMs: 1,
    readStatus: async () => ({ result: 5 }),
  });
  assert.equal(result.matched, false);
  assert.equal(result.observedState, 'unknown');
});

test('offline confirmations must be consecutive', async () => {
  const responses = [offline, online, offline, offline];
  const result = await waitForGatewayState({
    target: 'offline', timeoutMs: 1000, intervalMs: 1, confirmations: 2,
    readStatus: async () => responses.shift(),
  });
  assert.equal(result.matched, true);
  assert.equal(responses.length, 0);
});

test('polling deadline also bounds a status request that never settles', async () => {
  const result = await waitForGatewayState({
    target: 'offline', timeoutMs: 10, readStatus: () => new Promise(() => {}),
  });
  assert.equal(result.matched, false);
  assert.equal(result.observedState, 'unknown');
});

test('cancelling polling aborts a shared request wait promptly', async () => {
  const controller = new AbortController();
  const operation = waitForGatewayState({
    target: 'online', signal: controller.signal, timeoutMs: 10000,
    readStatus: () => new Promise(() => {}),
  });
  controller.abort();
  await assert.rejects(operation, { name: 'AbortError' });
});

test('fatal operation checks end polling instead of being mistaken for network errors', async () => {
  const { CampusAuthError } = await import('../src/services/campusAuth.js');
  await assert.rejects(waitForGatewayState({
    target: 'online', readStatus: async () => online,
    checkOperation: () => { throw new CampusAuthError('WINDOW_CLOSED', 'closed'); },
  }), { code: 'WINDOW_CLOSED' });
});
