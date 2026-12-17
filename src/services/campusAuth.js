import { delay, isAbortError, throwIfAborted, withAbort } from './asyncTasks.js';
import { getClientIp, getGatewayState } from './campusNetwork.js';

export class CampusAuthError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CampusAuthError';
    this.code = code;
  }
}

export async function waitForGatewayState({
  target, readStatus, signal, timeoutMs = 30000, intervalMs = 800, confirmations = 1, checkOperation = () => {},
}) {
  throwIfAborted(signal);
  const deadline = new AbortController();
  const cancel = () => deadline.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  const timer = globalThis.setTimeout(cancel, timeoutMs);
  let status = null;
  let observedState = 'unknown';
  let matches = 0;
  try {
    while (!deadline.signal.aborted) {
      checkOperation();
      try {
        status = await withAbort(() => readStatus({ signal: deadline.signal }), deadline.signal);
        checkOperation();
        observedState = getGatewayState(status);
        matches = observedState === target ? matches + 1 : 0;
        if (matches >= confirmations) return { matched: true, status, observedState };
      } catch (error) {
        if (error instanceof CampusAuthError) throw error;
        if (isAbortError(error) && deadline.signal.aborted) break;
        observedState = 'unknown';
        matches = 0;
      }
      try {
        await delay(observedState === 'unknown' ? intervalMs * 2 : intervalMs, deadline.signal);
      } catch (error) {
        if (!isAbortError(error)) throw error;
      }
    }
    throwIfAborted(signal);
    return { matched: false, status, observedState };
  } finally {
    globalThis.clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    deadline.abort();
  }
}

export async function runCampusAuth({
  intent, signal, readStatus, logout, resolveLoginUrl, resetSession, openLogin,
  onProgress = () => {}, waitForState = waitForGatewayState, checkOperation = () => {},
  logoutTimeoutMs = 30000, loginTimeoutMs = 120000,
}) {
  onProgress('checking');
  let status;
  try {
    status = await withAbort(() => readStatus({ signal }), signal);
  } catch {
    throwIfAborted(signal);
    throw new CampusAuthError('STATUS_UNAVAILABLE', '暂时无法读取网关状态，请检查校园网连接后重试。');
  }
  throwIfAborted(signal);
  checkOperation();
  const state = getGatewayState(status);
  if (state === 'unknown') {
    throw new CampusAuthError('STATUS_UNAVAILABLE', '网关状态暂时无法确认，请重新检测。');
  }
  if (intent === 'login' && state === 'online') return { outcome: 'already-online' };
  if (!getClientIp(status)) {
    throw new CampusAuthError('IP_UNAVAILABLE', '网关未返回本机 IP，请检查校园网连接后重试。');
  }

  let disconnected = state === 'offline';
  if (intent === 'logout' && state === 'online') {
    onProgress('disconnecting');
    try {
      await withAbort(() => logout(status, { signal }), signal);
    } catch (error) {
      // A lost response does not establish whether the device is still online.
      if (isAbortError(error)) throw error;
    }
    throwIfAborted(signal);
    onProgress('verifying-logout');
    const result = await waitForState({
      target: 'offline', readStatus, signal, timeoutMs: logoutTimeoutMs, confirmations: 2, checkOperation,
    });
    throwIfAborted(signal);
    if (!result.matched) {
      throw new CampusAuthError('LOGOUT_UNCONFIRMED', result.observedState === 'online'
        ? '网关仍报告本机在线，尚未确认注销。可以重试，无需先登录账户明细。'
        : '暂时无法确认本机是否已下线，请重新检测。无需先登录账户明细。');
    }
    status = result.status;
    disconnected = true;
  }

  onProgress('preparing-login');
  const loginUrl = await withAbort(() => resolveLoginUrl(status, { signal }), signal);
  throwIfAborted(signal);
  onProgress('clearing-session');
  await withAbort(() => resetSession({ signal }), signal);
  throwIfAborted(signal);
  await openLogin(loginUrl);
  throwIfAborted(signal);
  onProgress('awaiting-login');
  const result = await waitForState({ target: 'online', readStatus, signal, timeoutMs: loginTimeoutMs, checkOperation });
  throwIfAborted(signal);
  return { outcome: result.matched ? 'online' : 'pending', loginUrl, disconnected };
}
