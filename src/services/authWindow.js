import { abortError, throwIfAborted } from './asyncTasks.js';
import { CampusAuthError } from './campusAuth.js';
import { SELF_LOGOUT_URL } from './campusNetwork.js';

export function openAuthWindow() {
  // A fresh window starts on our origin even when an earlier login tab is cross-origin.
  const authWindow = window.open('about:blank', '_blank');
  if (!authWindow || authWindow.closed) {
    throw new CampusAuthError('POPUP_BLOCKED', '浏览器阻止了认证窗口。请允许本站弹出窗口后重试，或使用下方的登录链接。');
  }
  try {
    authWindow.document.open();
    authWindow.document.write(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>正在准备校园网认证</title><style>
body{font-family:system-ui,"Microsoft YaHei",sans-serif;margin:0;padding:64px 24px;text-align:center;background:#f7f9fc;color:#263348}
h1{font-size:24px}p{line-height:1.8;color:#536278}
</style></head><body><h1>正在准备校园网认证</h1>
<p>正在检查本机状态并准备登录，请暂时保留此窗口。<br>操作进度显示在原来的校园网状态页。</p>
<iframe hidden title="认证页面切换检测" src="about:blank"></iframe></body></html>`);
    authWindow.document.close();
    const sentinel = authWindow.document.querySelector('iframe')?.contentWindow;
    if (!sentinel) throw new Error('无法初始化认证窗口');
    return { window: authWindow, sentinel, loginOpened: false };
  } catch {
    authWindow.close();
    throw new CampusAuthError('WINDOW_UNAVAILABLE', '无法准备认证窗口，请检查浏览器的弹出窗口权限后重试。');
  }
}

export function assertAuthWindowOpen(context) {
  if (context?.window.closed) {
    throw new CampusAuthError('WINDOW_CLOSED', '认证窗口已关闭，可以重新点击按钮打开。');
  }
}

export function navigateAuthWindow(context, url) {
  assertAuthWindowOpen(context);
  try {
    context.window.location.replace(url);
  } catch {
    throw new CampusAuthError('WINDOW_UNAVAILABLE', '无法切换认证窗口，请重新打开登录。');
  }
}

export function resetPanelSession(context, { signal, timeoutMs = 30000 } = {}) {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const authWindow = context.window;
    let deadline;
    let pollTimer;
    let commitTimer;
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(deadline);
      globalThis.clearTimeout(pollTimer);
      globalThis.clearTimeout(commitTimer);
      signal?.removeEventListener('abort', onAbort);
      try {
        authWindow.removeEventListener('pagehide', onPageHide);
      } catch {
        // The old document may already have been replaced by a cross-origin response.
      }
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => finish(abortError());
    const onPageHide = () => {
      // pagehide occurs when the response commits. The next task lets that commit finish.
      // This also advances after an upstream 500 when there was no panel session to clear.
      commitTimer = globalThis.setTimeout(() => {
        finish(authWindow.closed
          ? new CampusAuthError('WINDOW_CLOSED', '认证窗口已关闭，可以重新打开登录。') : null);
      }, 0);
    };
    const checkNavigation = () => {
      if (authWindow.closed) {
        finish(new CampusAuthError('WINDOW_CLOSED', '认证窗口已关闭，可以重新打开登录。'));
      } else if (context.sentinel.closed) {
        // Discarding the preparing page also closes its child browsing context.
        // This covers browsers that omit pagehide on an initial about:blank document.
        finish();
      } else {
        pollTimer = globalThis.setTimeout(checkNavigation, 100);
      }
    };
    try {
      authWindow.addEventListener('pagehide', onPageHide, { once: true });
      signal?.addEventListener('abort', onAbort, { once: true });
      deadline = globalThis.setTimeout(() => finish(new CampusAuthError(
        'SESSION_UNCONFIRMED', '旧面板会话的清理请求尚未完成，请检查认证窗口或稍后重试。',
      )), timeoutMs);
      navigateAuthWindow(context, SELF_LOGOUT_URL);
      checkNavigation();
    } catch (error) {
      finish(error);
    }
  });
}

export function closePreparingWindow(context) {
  if (!context || context.loginOpened) return;
  try {
    context.window.close();
  } catch {
    // Closing an already discarded browsing context has no further effect.
  }
}
