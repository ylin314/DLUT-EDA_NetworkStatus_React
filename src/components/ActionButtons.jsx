import { useEffect, useRef, useState } from 'react';
import { Modal } from 'antd';
import { buildLoginUrl, buildSelfServiceUrl, getClientIp, logoutGateway, resolveCampusLoginUrl } from '../services/campusNetwork';
import { CampusAuthError, runCampusAuth, waitForGatewayState } from '../services/campusAuth';
import { assertAuthWindowOpen, closePreparingWindow, navigateAuthWindow, openAuthWindow, resetPanelSession } from '../services/authWindow';

const SELF_SSO_URL = buildSelfServiceUrl();
const PROGRESS = {
  checking: '正在读取本机网关状态…',
  disconnecting: '正在向网关提交本机注销…',
  'verifying-logout': '正在确认本机已下线，网络较慢时会继续检测…',
  'preparing-login': '正在准备校园网登录…',
  'clearing-session': '正在清理旧面板会话，完成后自动打开登录页…',
  'awaiting-login': '登录页已打开，请在认证窗口完成登录。本页会自动检测连接状态。',
};

function ActionButtons({ data, refreshStatus }) {
  const [operation, setOperation] = useState({ phase: 'idle', intent: 'login', busy: false });
  const activeOperation = useRef(null);
  const authContext = useRef(null);

  useEffect(() => () => {
    activeOperation.current?.abort();
    closePreparingWindow(authContext.current);
  }, []);

  const setProgress = (controller, phase) => {
    if (activeOperation.current !== controller || controller.signal.aborted) return;
    setOperation((previous) => ({ ...previous, phase, busy: true, message: PROGRESS[phase] }));
  };

  const finishOperation = (controller, result) => {
    if (activeOperation.current !== controller || controller.signal.aborted) return;
    activeOperation.current = null;
    if (result.outcome === 'already-online') closePreparingWindow(authContext.current);
    setOperation((previous) => ({
      ...previous,
      phase: result.outcome === 'pending' ? 'pending' : 'success',
      busy: false,
      message: result.outcome === 'pending'
        ? `${previous.intent === 'logout' && result.disconnected ? '本机已确认下线，登录页已打开。' : ''}尚未确认校园网连接成功，可继续完成登录，再点击“继续检测”。`
        : '已连接校园网',
    }));
  };

  const failOperation = (controller, error) => {
    if (activeOperation.current !== controller || controller.signal.aborted) return;
    activeOperation.current = null;
    closePreparingWindow(authContext.current);
    const loginWindowClosed = error?.code === 'WINDOW_CLOSED' && authContext.current?.loginOpened;
    setOperation((previous) => ({
      ...previous,
      phase: loginWindowClosed ? 'pending' : 'error',
      busy: false,
      message: loginWindowClosed
        ? '认证窗口已关闭，暂未确认校园网连接。若已完成登录，可继续检测连接状态。'
        : error instanceof CampusAuthError ? error.message : '认证流程暂未完成，请检查校园网连接后重试。',
      popupBlocked: error?.code === 'POPUP_BLOCKED',
    }));
  };

  const startAuth = async (intent) => {
    // This ref closes the gap before React paints the disabled buttons.
    if (activeOperation.current) return;
    const controller = new AbortController();
    activeOperation.current = controller;
    closePreparingWindow(authContext.current);
    authContext.current = null;
    setOperation({ phase: 'checking', intent, busy: true, message: PROGRESS.checking });
    try {
      // Opening synchronously in the click handler preserves the user gesture.
      const context = openAuthWindow();
      authContext.current = context;
      const result = await runCampusAuth({
        intent,
        signal: controller.signal,
        readStatus: refreshStatus,
        logout: logoutGateway,
        resolveLoginUrl: resolveCampusLoginUrl,
        resetSession: (options) => resetPanelSession(context, options),
        openLogin: (url) => {
          navigateAuthWindow(context, url);
          context.loginOpened = true;
        },
        onProgress: (phase) => setProgress(controller, phase),
        checkOperation: () => assertAuthWindowOpen(context),
      });
      finishOperation(controller, result);
    } catch (error) {
      failOperation(controller, error);
    }
  };

  const continueChecking = async () => {
    if (activeOperation.current) return;
    const controller = new AbortController();
    activeOperation.current = controller;
    setProgress(controller, 'awaiting-login');
    try {
      const result = await waitForGatewayState({
        target: 'online', readStatus: refreshStatus, signal: controller.signal, timeoutMs: 120000,
      });
      finishOperation(controller, { outcome: result.matched ? 'online' : 'pending' });
    } catch (error) {
      failOperation(controller, error);
    }
  };

  const cancelOperation = () => {
    activeOperation.current?.abort();
    activeOperation.current = null;
    closePreparingWindow(authContext.current);
    setOperation((previous) => ({
      ...previous, busy: false, phase: authContext.current?.loginOpened ? 'pending' : 'cancelled',
      message: authContext.current?.loginOpened
        ? '已停止本轮检测，登录窗口仍可使用。完成登录后可继续检测。'
        : '已停止后续操作。已提交的注销请求可能仍在处理，本机状态以网关检测为准。',
    }));
  };

  const openExternal = (url) => {
    const opened = window.open(url, '_blank');
    if (opened) {
      opened.opener = null;
      return;
    }
    Modal.warning({
      title: '浏览器阻止了新窗口',
      content: <a href={url} target="_blank" rel="noopener noreferrer">点击这里继续打开页面</a>,
      okText: '确定',
    });
  };

  const handlePay = () => Modal.confirm({
    title: '充值网费',
    content: '充值网费时需选择“开发区校区”！',
    okText: '确定',
    cancelText: '取消',
    onOk: () => openExternal('http://ecardpayment.dlut.edu.cn/'),
  });

  const hasConnected = data?.networkState === 'online' && operation.phase === 'pending';
  const fallbackIp = getClientIp(data);
  const fallbackUrl = fallbackIp ? buildLoginUrl(fallbackIp) : 'http://172.20.30.1/';
  const message = hasConnected ? '已连接校园网' : operation.message;
  const statusKind = hasConnected ? 'success' : operation.phase;

  return (
    <>
      <div className="button-container" aria-busy={operation.busy}>
        <button id="loginBtn" disabled={operation.busy} onClick={() => startAuth('login')}>
          {operation.busy && operation.intent === 'login' ? '正在处理…' : '跳转登录'}
        </button>
        <button id="logoutBtn" disabled={operation.busy} onClick={() => startAuth('logout')}>
          {operation.busy && operation.intent === 'logout'
            ? operation.phase === 'awaiting-login' ? '等待登录…' : '正在处理…' : '注销登录'}
        </button>
        <button id="selfServiceBtn" onClick={() => openExternal(SELF_SSO_URL)}>账户明细</button>
        <button id="payBtn" onClick={handlePay}>网费充值</button>
      </div>
      {message && (
        <section className={`auth-progress auth-progress-${statusKind}`} aria-label="校园网认证进度">
          <p role="status" aria-live="polite">{message}</p>
          <div className="auth-progress-actions">
            {operation.busy && (
              <button type="button" onClick={cancelOperation}>
                {operation.phase === 'awaiting-login' ? '停止检测' : '取消操作'}
              </button>
            )}
            {!operation.busy && operation.phase === 'pending' && !hasConnected && (
              <button type="button" onClick={continueChecking}>继续检测</button>
            )}
            {!operation.busy && operation.phase === 'error' && (
              <button type="button" onClick={() => startAuth(operation.intent)}>重新尝试</button>
            )}
            {operation.popupBlocked && (
              <a href={fallbackUrl} target="_blank" rel="noopener noreferrer">手动打开登录页</a>
            )}
          </div>
        </section>
      )}
    </>
  );
}

export default ActionButtons;
