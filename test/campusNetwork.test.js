import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DRCOM_STATUS_URL,
  buildLoginUrl,
  buildSelfServiceUrl,
  fetchDrcomStatus,
  parseDrcomPayload,
} from '../src/services/campusNetwork.js';

test('parseDrcomPayload parses the Dr.COM callback format', () => {
  const input = new TextEncoder().encode('callback({"result":1,"v4ip":"172.16.1.2"})');
  assert.deepEqual(parseDrcomPayload(input), { result: 1, v4ip: '172.16.1.2' });
});

test('parseDrcomPayload rejects malformed responses', () => {
  const input = new TextEncoder().encode('not jsonp');
  assert.throws(() => parseDrcomPayload(input), /无法识别/);
});

test('buildLoginUrl safely embeds IPv4 and IPv6 addresses', () => {
  for (const ip of ['172.16.1.2', '2001:db8::1']) {
    const loginUrl = new URL(buildLoginUrl(ip));
    const serviceUrl = new URL(loginUrl.searchParams.get('service'));
    assert.equal(serviceUrl.searchParams.get('wlan_user_ip'), ip);
    assert.equal(serviceUrl.searchParams.get('authex_enable'), '');
    assert.equal(serviceUrl.searchParams.get('type'), '1');
  }
});

test('buildSelfServiceUrl embeds the self-service endpoint', () => {
  const loginUrl = new URL(buildSelfServiceUrl());
  assert.equal(loginUrl.hostname, 'sso.dlut.edu.cn');
  assert.equal(loginUrl.searchParams.get('service'), 'http://172.20.30.2:8080/Self/sso_login');
});

test('fetchDrcomStatus uses the local endpoint and parses its response', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.equal(url, DRCOM_STATUS_URL);
    assert.equal(options.cache, 'no-store');
    assert.ok(options.signal instanceof AbortSignal);
    return new Response('callback({"result":1})');
  };

  try {
    assert.deepEqual(await fetchDrcomStatus(), { result: 1 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchDrcomStatus aborts a stalled request after its timeout', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  });

  try {
    await assert.rejects(fetchDrcomStatus({ timeoutMs: 5 }), { name: 'AbortError' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// Authentication routing follows the gateway protocol without depending on panel login.
test('gateway state classification only accepts explicit online and offline results', async () => {
  const { getGatewayState } = await import('../src/services/campusNetwork.js');
  assert.equal(getGatewayState({ result: '0' }), 'offline');
  assert.equal(getGatewayState({ result: '1' }), 'online');
  for (const payload of [null, {}, { result: 2 }, { result: false }, { result: null }]) {
    assert.equal(getGatewayState(payload), 'unknown');
  }
});

test('native logout uses portal routing for the current CAS configuration', async () => {
  const { buildGatewayLogoutRequest, GATEWAY_PORTAL_URL } = await import('../src/services/campusNetwork.js');
  const request = buildGatewayLogoutRequest({ v4ip: '192.0.2.8', olmac: 'aa:bb:cc:dd:ee:ff' }, {
    login_method: 1, ac_logout: 0, register_mode: 1,
  });
  assert.equal(request.endpoint, `${GATEWAY_PORTAL_URL}logout`);
  assert.equal(request.params.wlan_user_ip, '192.0.2.8');
  assert.equal(request.params.wlan_user_mac, 'aabbccddeeff');
});

test('native logout supports direct Dr.COM routing when configured by the gateway', async () => {
  const { buildGatewayLogoutRequest, DRCOM_LOGOUT_URL } = await import('../src/services/campusNetwork.js');
  assert.deepEqual(buildGatewayLogoutRequest({}, { login_method: 0, ac_logout: 0 }), {
    endpoint: DRCOM_LOGOUT_URL, params: {},
  });
});

test('CAS login redirects must point to the configured campus service and current device', async () => {
  const { isCampusLoginUrl } = await import('../src/services/campusNetwork.js');
  assert.equal(isCampusLoginUrl(buildLoginUrl('192.0.2.8'), '192.0.2.8'), true);
  assert.equal(isCampusLoginUrl(buildLoginUrl('192.0.2.9'), '192.0.2.8'), false);
  assert.equal(isCampusLoginUrl('javascript:alert(1)', '192.0.2.8'), false);
  assert.equal(isCampusLoginUrl('https://other.example/cas/login', '192.0.2.8'), false);
});

test('JSONP gateway calls clean up callback and script after a valid response', async () => {
  const { requestGatewayJsonp, GATEWAY_PORTAL_URL } = await import('../src/services/campusNetwork.js');
  let callback;
  let removed = false;
  const previousDocument = globalThis.document;
  globalThis.document = {
    createElement: () => ({ remove: () => { removed = true; } }),
    head: { appendChild: (script) => {
      callback = new URL(script.src).searchParams.get('callback');
      globalThis[callback]({ result: 1 });
    } },
  };
  try {
    assert.deepEqual(await requestGatewayJsonp(`${GATEWAY_PORTAL_URL}logout`), { result: 1 });
    assert.equal(removed, true);
    assert.equal(Object.hasOwn(globalThis, callback), false);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test('JSONP rejects endpoints outside the campus gateway', async () => {
  const { requestGatewayJsonp } = await import('../src/services/campusNetwork.js');
  assert.throws(() => requestGatewayJsonp('https://example.com/'), /不可信/);
});

test('fetchDrcomStatus rejects unknown results instead of claiming the device is offline', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('callback({"result":2})'));
  await assert.rejects(fetchDrcomStatus(), /未知状态/);
});

test('an already cancelled status read never sends a request', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('callback({"result":1})'));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(fetchDrcomStatus({ signal: controller.signal }), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 0);
});


test('JSONP deadline and cancellation clean up their callbacks and scripts', async () => {
  const { requestGatewayJsonp, GATEWAY_PORTAL_URL } = await import('../src/services/campusNetwork.js');
  const callbacks = [];
  let removed = 0;
  const previousDocument = globalThis.document;
  globalThis.document = {
    createElement: () => ({ remove: () => { removed++; } }),
    head: { appendChild: (script) => { callbacks.push(new URL(script.src).searchParams.get('callback')); } },
  };
  try {
    await assert.rejects(requestGatewayJsonp(`${GATEWAY_PORTAL_URL}logout`, {}, { timeoutMs: 5 }), /暂未响应/);
    const controller = new AbortController();
    const request = requestGatewayJsonp(`${GATEWAY_PORTAL_URL}logout`, {}, { signal: controller.signal });
    controller.abort();
    await assert.rejects(request, { name: 'AbortError' });
    assert.equal(removed, 2);
    for (const callback of callbacks) assert.equal(Object.hasOwn(globalThis, callback), false);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test('login address resolution uses a validated native URI and safely falls back on interface errors', async () => {
  const { resolveCampusLoginUrl, getClientIp } = await import('../src/services/campusNetwork.js');
  const previousDocument = globalThis.document;
  let nextPayload = { result: 1, cas_login_uri: buildLoginUrl('192.0.2.8') };
  let raiseNetworkError = false;
  globalThis.document = {
    createElement: () => ({ remove() {} }),
    head: { appendChild: (script) => {
      if (raiseNetworkError) script.onerror();
      else globalThis[new URL(script.src).searchParams.get('callback')](nextPayload);
    } },
  };
  try {
    const payload = { result: 0, v4ip: '192.0.2.8' };
    assert.equal(await resolveCampusLoginUrl(payload), nextPayload.cas_login_uri);
    nextPayload = { result: 1, cas_login_uri: 'https://untrusted.example/login' };
    let fallback = new URL(await resolveCampusLoginUrl(payload));
    assert.equal(fallback.hostname, 'sso.dlut.edu.cn');
    assert.equal(new URL(fallback.searchParams.get('service')).searchParams.get('wlan_user_ip'), getClientIp(payload));
    raiseNetworkError = true;
    fallback = new URL(await resolveCampusLoginUrl(payload));
    assert.equal(fallback.hostname, 'sso.dlut.edu.cn');
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});
