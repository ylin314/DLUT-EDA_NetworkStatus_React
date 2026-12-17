import test from 'node:test';
import assert from 'node:assert/strict';
import { resetPanelSession } from '../src/services/authWindow.js';
import { SELF_LOGOUT_URL } from '../src/services/campusNetwork.js';
import { delay } from '../src/services/asyncTasks.js';

function createContext() {
  const authWindow = new EventTarget();
  authWindow.closed = false;
  const navigations = [];
  authWindow.location = { replace: (url) => navigations.push(url) };
  return { window: authWindow, sentinel: { closed: false }, navigations };
}

test('session reset waits for navigation commit rather than a fixed hop delay', async () => {
  const context = createContext();
  let completed = false;
  const reset = resetPanelSession(context, { timeoutMs: 1000 }).then(() => { completed = true; });
  await delay(5);
  assert.equal(completed, false);
  assert.deepEqual(context.navigations, [SELF_LOGOUT_URL]);
  context.window.dispatchEvent(new Event('pagehide'));
  await reset;
  assert.equal(completed, true);
});

test('a committed upstream error page also releases session cleanup', async () => {
  const context = createContext();
  const reset = resetPanelSession(context, { timeoutMs: 1000 });
  context.window.dispatchEvent(new Event('pagehide'));
  await reset;
});

test('discarded preparing frame provides a fallback commit signal', async () => {
  const context = createContext();
  context.sentinel.closed = true;
  await resetPanelSession(context, { timeoutMs: 1000 });
});

test('closing the authentication window is reported separately', async () => {
  const context = createContext();
  const reset = resetPanelSession(context, { timeoutMs: 1000 });
  context.window.closed = true;
  context.window.dispatchEvent(new Event('pagehide'));
  await assert.rejects(reset, { code: 'WINDOW_CLOSED' });
});

test('session cleanup deadline does not silently assume it succeeded', async () => {
  const context = createContext();
  await assert.rejects(resetPanelSession(context, { timeoutMs: 5 }), { code: 'SESSION_UNCONFIRMED' });
});

test('cancelled cleanup removes navigation observers', async () => {
  const context = createContext();
  const controller = new AbortController();
  const reset = resetPanelSession(context, { signal: controller.signal, timeoutMs: 1000 });
  controller.abort();
  await assert.rejects(reset, { name: 'AbortError' });
  context.window.dispatchEvent(new Event('pagehide'));
});
