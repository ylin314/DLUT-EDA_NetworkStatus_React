import { test, expect } from '@playwright/test';

const loginUrl = 'https://sso.dlut.edu.cn/cas/login?service=' + encodeURIComponent(
  'http://172.20.30.2:8080/Self/sso_login?wlan_user_ip=192.0.2.8&authex_enable=&type=1',
);

test.beforeEach(async ({ context }) => {
  // Every campus/SSO request is mocked so tests cannot disconnect the developer.
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') {
      await route.continue();
    } else {
      await route.abort('blockedbyclient');
    }
  });
});

async function mockNetwork(context, { initiallyOnline = false, logoutDelayMs = 0, panelDelayMs = 0 } = {}) {
  const requests = [];
  let online = initiallyOnline;
  let authenticated = false;
  const status = () => ({ result: online ? 1 : 0, v4ip: '192.0.2.8', olmac: 'aabbccddeeff' });
  const jsonp = async (route, payload) => {
    const url = new URL(route.request().url());
    await route.fulfill({
      status: 200,
      contentType: 'application/javascript; charset=utf-8',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: `${url.searchParams.get('callback') || 'callback'}(${JSON.stringify(payload)});`,
    });
  };
  await context.route('http://172.20.30.1/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/drcom/chkstatus') await jsonp(route, status());
    else await route.abort();
  });
  await context.route('http://172.20.30.1:801/**', async (route) => {
    const url = new URL(route.request().url());
    requests.push(url.pathname);
    if (url.pathname.endsWith('/loadConfig')) {
      await jsonp(route, { data: { login_method: 1, ac_logout: 0, register_mode: 1 } });
    } else if (url.pathname.endsWith('/cas_auth/login')) {
      await jsonp(route, { result: 1, cas_login_uri: loginUrl });
    } else if (url.pathname.endsWith('/logout')) {
      await new Promise((resolve) => setTimeout(resolve, logoutDelayMs));
      online = false;
      await jsonp(route, { result: 1 });
    } else await route.abort();
  });
  await context.route('http://172.20.30.2:8080/Self/login/logout', async (route) => {
    requests.push('panel-logout');
    await new Promise((resolve) => setTimeout(resolve, panelDelayMs));
    // Reproduce the broken panel's response when it has no logged-in session.
    await route.fulfill({ status: 500, contentType: 'text/html; charset=utf-8', body: '<h1>Internal Server Error</h1>' });
  });
  await context.route('https://sso.dlut.edu.cn/cas/login?**', async (route) => {
    requests.push('login-page');
    await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<h1>模拟统一认证登录页</h1>' });
  });
  return {
    requests,
    authenticate: () => { online = true; authenticated = true; },
    isAuthenticated: () => authenticated,
  };
}

test('login advances past a panel 500 after its response, then waits for actual gateway login', async ({ page, context }) => {
  const network = await mockNetwork(context, { panelDelayMs: 400 });
  await page.goto('/');
  await expect(page.locator('#onlineStatus')).toHaveText('离线');
  const popupPromise = page.waitForEvent('popup');
  await page.locator('#loginBtn').click();
  const popup = await popupPromise;
  await expect(page.getByRole('status')).toContainText('旧面板会话');
  await expect(popup.getByRole('heading')).toHaveText('模拟统一认证登录页');
  await expect(page.getByRole('status')).toContainText('登录页已打开');
  expect(network.requests).toContain('panel-logout');
  expect(network.requests).not.toContain('/eportal/portal/logout');
  network.authenticate();
  await expect(page.getByRole('status')).toHaveText('已连接校园网');
  await expect(page.locator('#loginBtn')).toBeEnabled();
});

test('slow gateway logout succeeds and still opens login when the panel has no session', async ({ page, context }) => {
  const network = await mockNetwork(context, { initiallyOnline: true, logoutDelayMs: 1600 });
  await page.goto('/');
  await expect(page.locator('#onlineStatus')).toHaveText('在线');
  const popupPromise = page.waitForEvent('popup');
  await page.locator('#logoutBtn').click();
  const popup = await popupPromise;
  await expect(page.locator('#loginBtn')).toBeDisabled();
  await expect(popup.getByRole('heading')).toHaveText('模拟统一认证登录页', { timeout: 15000 });
  expect(network.requests.indexOf('/eportal/portal/logout')).toBeLessThan(network.requests.indexOf('panel-logout'));
  expect(network.requests.indexOf('panel-logout')).toBeLessThan(network.requests.indexOf('login-page'));
  network.authenticate();
  await expect(page.getByRole('status')).toHaveText('已连接校园网');
});

test('already offline logout continues to login without asking the student to log into the panel', async ({ page, context }) => {
  const network = await mockNetwork(context);
  await page.goto('/');
  await expect(page.locator('#onlineStatus')).toHaveText('离线');
  const popupPromise = page.waitForEvent('popup');
  await page.locator('#logoutBtn').click();
  const popup = await popupPromise;
  await expect(popup.getByRole('heading')).toHaveText('模拟统一认证登录页');
  expect(network.requests).not.toContain('/eportal/portal/logout');
  await expect(page.getByRole('status')).not.toContainText('先登录');
});

test('unknown gateway result is displayed as unknown and never initiates a logout', async ({ page, context }) => {
  const network = await mockNetwork(context);
  await context.route('http://172.20.30.1/drcom/chkstatus?**', async (route) => {
    await route.fulfill({
      status: 200, headers: { 'Access-Control-Allow-Origin': '*' },
      body: 'callback({"result":2})',
    });
  });
  await page.goto('/');
  await expect(page.locator('#onlineStatus')).toHaveText('暂时无法确认');
  await page.locator('#logoutBtn').click();
  await expect(page.getByRole('status')).toContainText('暂时无法读取网关状态');
  await expect(page.locator('#logoutBtn')).toBeEnabled();
  expect(network.requests).not.toContain('/eportal/portal/logout');
  expect(network.requests).not.toContain('panel-logout');
});

test('cancelling during session cleanup prevents a delayed response from opening login', async ({ page, context }) => {
  const network = await mockNetwork(context, { panelDelayMs: 1500 });
  await page.goto('/');
  await expect(page.locator('#onlineStatus')).toHaveText('离线');
  await page.locator('#loginBtn').click();
  await expect(page.getByRole('status')).toContainText('旧面板会话');
  await page.getByRole('button', { name: '取消操作' }).click();
  await expect(page.getByRole('status')).toContainText('已停止后续操作');
  await expect(page.locator('#loginBtn')).toBeEnabled();
  await new Promise((resolve) => setTimeout(resolve, 1700));
  expect(network.requests).not.toContain('login-page');
});

test('a blocked popup gives an actionable link without submitting logout requests', async ({ page, context }) => {
  const network = await mockNetwork(context);
  await page.goto('/');
  await expect(page.locator('#onlineStatus')).toHaveText('离线');
  await page.evaluate(() => { globalThis.open = () => null; });
  await page.locator('#loginBtn').click();
  await expect(page.getByRole('status')).toContainText('浏览器阻止了认证窗口');
  await expect(page.getByRole('link', { name: '手动打开登录页' })).toBeVisible();
  expect(network.requests).not.toContain('panel-logout');
});



test('the session cleanup request carries the panel SameSite cookie in a top-level navigation', async ({ page, context }) => {
  const network = await mockNetwork(context);
  await context.addCookies([{
    name: 'JSESSIONID', value: 'test-panel-session', domain: '172.20.30.2', path: '/Self',
    httpOnly: true, secure: false, sameSite: 'Lax',
  }]);
  let cookieHeader;
  await context.route('http://172.20.30.2:8080/Self/login/logout', async (route) => {
    cookieHeader = await route.request().headerValue('cookie');
    await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<h1>已退出面板</h1>' });
  });
  await page.goto('/');
  await expect(page.locator('#onlineStatus')).toHaveText('离线');
  const popupPromise = page.waitForEvent('popup');
  await page.locator('#loginBtn').click();
  const popup = await popupPromise;
  await expect(popup.getByRole('heading')).toHaveText('模拟统一认证登录页');
  expect(cookieHeader).toContain('JSESSIONID=test-panel-session');
  expect(network.requests).toContain('login-page');
});

test('closing the preparing window releases buttons and allows a fresh operation', async ({ page, context }) => {
  await mockNetwork(context, { panelDelayMs: 1000 });
  await page.goto('/');
  await expect(page.locator('#onlineStatus')).toHaveText('离线');
  const popupPromise = page.waitForEvent('popup');
  await page.locator('#loginBtn').click();
  const popup = await popupPromise;
  await expect(page.getByRole('status')).toContainText('旧面板会话');
  await popup.close();
  await expect(page.getByRole('status')).toContainText('认证窗口已关闭');
  await expect(page.locator('#loginBtn')).toBeEnabled();
});

test('stopping and resuming login detection does not repeat session cleanup', async ({ page, context }) => {
  const network = await mockNetwork(context);
  await page.goto('/');
  await expect(page.locator('#onlineStatus')).toHaveText('离线');
  const popupPromise = page.waitForEvent('popup');
  await page.locator('#loginBtn').click();
  const popup = await popupPromise;
  await expect(popup.getByRole('heading')).toHaveText('模拟统一认证登录页');
  await page.getByRole('button', { name: '停止检测' }).click();
  await expect(page.getByRole('status')).toContainText('已停止本轮检测');
  await page.getByRole('button', { name: '继续检测' }).click();
  network.authenticate();
  await expect(page.getByRole('status')).toHaveText('已连接校园网');
  expect(network.requests.filter((path) => path === 'panel-logout')).toHaveLength(1);
});

test('rapid repeated authentication clicks only create one gateway logout task', async ({ page, context }) => {
  const network = await mockNetwork(context, { initiallyOnline: true, logoutDelayMs: 500 });
  await page.goto('/');
  await expect(page.locator('#onlineStatus')).toHaveText('在线');
  const popupPromise = page.waitForEvent('popup');
  await page.locator('#logoutBtn').evaluate((button) => {
    button.click();
    button.click();
    button.click();
  });
  const popup = await popupPromise;
  await expect(popup.getByRole('heading')).toHaveText('模拟统一认证登录页');
  expect(network.requests.filter((path) => path === '/eportal/portal/logout')).toHaveLength(1);
  expect(network.requests.filter((path) => path === 'panel-logout')).toHaveLength(1);
});

test('login detection can resume even after the authentication window has been closed', async ({ page, context }) => {
  const network = await mockNetwork(context);
  await page.goto('/');
  await expect(page.locator('#onlineStatus')).toHaveText('离线');
  const popupPromise = page.waitForEvent('popup');
  await page.locator('#loginBtn').click();
  const popup = await popupPromise;
  await expect(popup.getByRole('heading')).toHaveText('模拟统一认证登录页');
  await popup.close();
  await expect(page.getByRole('status')).toContainText('认证窗口已关闭');
  await page.getByRole('button', { name: '继续检测' }).click();
  network.authenticate();
  await expect(page.getByRole('status')).toHaveText('已连接校园网');
});
