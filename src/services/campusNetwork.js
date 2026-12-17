import { abortError, isAbortError, throwIfAborted } from './asyncTasks.js';

export const DRCOM_STATUS_URL = 'http://172.20.30.1/drcom/chkstatus?callback=';
export const SELF_LOGOUT_URL = 'http://172.20.30.2:8080/Self/login/logout';
export const GATEWAY_PORTAL_URL = 'http://172.20.30.1:801/eportal/portal/';
export const DRCOM_LOGOUT_URL = 'http://172.20.30.1/drcom/logout';

const SELF_SSO_LOGIN_URL = 'http://172.20.30.2:8080/Self/sso_login';
const CAS_LOGIN_URL = 'https://sso.dlut.edu.cn/cas/login';
const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
let callbackSequence = 0;

export function getGatewayState(payload) {
  if (payload?.result === 1 || payload?.result === '1') return 'online';
  if (payload?.result === 0 || payload?.result === '0') return 'offline';
  return 'unknown';
}

export function getClientIp(payload) {
  return payload?.v4ip || payload?.v46ip || '';
}

function clientParams(payload, config = {}) {
  return {
    login_method: Number(config.login_method ?? 1),
    wlan_user_ip: getClientIp(payload),
    wlan_user_ipv6: payload.v6ip || '',
    wlan_user_mac: String(payload.olmac || payload.ss4 || '000000000000').replace(/[:-]/g, ''),
    wlan_ac_ip: payload.wlan_ac_ip || payload.acip || '',
    wlan_ac_name: payload.wlan_ac_name || '',
    mac_type: 1,
    authex_enable: '',
  };
}

export function buildSelfServiceUrl() {
  const url = new URL(CAS_LOGIN_URL);
  url.searchParams.set('service', SELF_SSO_LOGIN_URL);
  return url.toString();
}

export function buildLoginUrl(ip, params = {}) {
  const serviceUrl = new URL(SELF_SSO_LOGIN_URL);
  for (const [key, value] of Object.entries({ ...params, wlan_user_ip: String(ip), authex_enable: '', type: '1' })) {
    serviceUrl.searchParams.set(key, String(value));
  }
  const loginUrl = new URL(CAS_LOGIN_URL);
  loginUrl.searchParams.set('service', serviceUrl.toString());
  return loginUrl.toString();
}

export function parseDrcomPayload(arrayBuffer) {
  const text = new TextDecoder('gbk').decode(arrayBuffer);
  const match = text.match(/\(\s*(\{[\s\S]*\})\s*\)\s*;?\s*$/);
  if (!match) throw new Error('无法识别校园网状态响应');
  return JSON.parse(match[1]);
}

export async function fetchDrcomStatus({ signal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
  throwIfAborted(signal);
  const controller = new AbortController();
  const abortRequest = () => controller.abort();
  const timeout = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  signal?.addEventListener('abort', abortRequest, { once: true });
  try {
    const response = await fetch(DRCOM_STATUS_URL, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    const payload = parseDrcomPayload(await response.arrayBuffer());
    if (getGatewayState(payload) === 'unknown') throw new Error('校园网返回了未知状态');
    return payload;
  } finally {
    globalThis.clearTimeout(timeout);
    signal?.removeEventListener('abort', abortRequest);
  }
}

// The gateway's own portal uses JSONP on port 801, which does not advertise CORS.
// Only fixed, trusted campus endpoints may be used here.
export function requestGatewayJsonp(endpoint, params = {}, { signal, timeoutMs = 10000 } = {}) {
  throwIfAborted(signal);
  const url = new URL(endpoint);
  const trustedOrigins = ['http://172.20.30.1', 'http://172.20.30.1:801'];
  if (!trustedOrigins.includes(url.origin)) throw new Error('不可信的校园网接口');
  const callback = `__dlutCampusAuth_${Date.now()}_${++callbackSequence}`;
  url.searchParams.set('callback', callback);
  url.searchParams.set('jsVersion', '4.X');
  url.searchParams.set('v', String(Date.now()));
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));

  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    let timer;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      script.remove();
      delete globalThis[callback];
      if (error) reject(error);
      else resolve(value);
    };
    const onAbort = () => finish(abortError());
    globalThis[callback] = (payload) => finish(null, payload);
    script.charset = 'utf-8';
    script.src = url.toString();
    script.onerror = () => finish(new Error('无法访问校园网认证接口'));
    timer = globalThis.setTimeout(() => finish(new Error('校园网认证接口暂未响应')), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      document.head.appendChild(script);
    } catch (error) {
      finish(error);
    }
  });
}

export async function fetchGatewayConfig(payload, options) {
  const response = await requestGatewayJsonp(`${GATEWAY_PORTAL_URL}page/loadConfig`, {
    program_index: '',
    wlan_vlan_id: payload.vlanid || 1,
    wlan_user_ip: globalThis.btoa(getClientIp(payload)),
    wlan_user_ipv6: globalThis.btoa(payload.v6ip || ''),
    wlan_user_ssid: '',
    wlan_user_areaid: '',
    wlan_ac_ip: '',
    wlan_ap_mac: '',
    gw_id: '000000000000',
  }, options);
  if (!response?.data || !Number.isFinite(Number(response.data.login_method))) {
    throw new Error('无法读取网关认证配置');
  }
  return response.data;
}

export function buildGatewayLogoutRequest(payload, config = {}) {
  const params = clientParams(payload, config);
  const acLogout = Number(config.ac_logout || 0);
  if (params.login_method === 0 && acLogout === 0) {
    return { endpoint: DRCOM_LOGOUT_URL, params: {} };
  }
  return {
    endpoint: `${GATEWAY_PORTAL_URL}logout`,
    params: {
      ...params,
      user_account: 'drcom',
      user_password: '123',
      ac_logout: acLogout,
      register_mode: Number(config.register_mode || 1),
      wlan_vlan_id: payload.vlanid || 1,
    },
  };
}

export async function logoutGateway(payload, options) {
  // These control fields and routing follow the current gateway's native scripts.
  const config = await fetchGatewayConfig(payload, options);
  const { endpoint, params } = buildGatewayLogoutRequest(payload, config);
  return requestGatewayJsonp(endpoint, params, options);
}

export function isCampusLoginUrl(value, ip) {
  try {
    const url = new URL(value);
    const service = new URL(url.searchParams.get('service'));
    return url.origin === new URL(CAS_LOGIN_URL).origin && url.pathname === '/cas/login'
      && service.origin === new URL(SELF_SSO_LOGIN_URL).origin && service.pathname === '/Self/sso_login'
      && service.searchParams.get('wlan_user_ip') === ip;
  } catch {
    return false;
  }
}

export async function resolveCampusLoginUrl(payload, options) {
  const ip = getClientIp(payload);
  if (!ip) throw new Error('无法获取本机校园网 IP');
  try {
    const response = await requestGatewayJsonp(`${GATEWAY_PORTAL_URL}cas_auth/login`, clientParams(payload), options);
    if (getGatewayState(response) === 'online' && isCampusLoginUrl(response.cas_login_uri, ip)) {
      return response.cas_login_uri;
    }
  } catch (error) {
    if (isAbortError(error)) throw error;
  }
  throwIfAborted(options?.signal);
  return buildLoginUrl(ip, clientParams(payload));
}
