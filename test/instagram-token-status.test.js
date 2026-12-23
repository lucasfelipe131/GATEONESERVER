import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { inspectInstagramTokenStatus } from '../src/services/instagram-token-status.js';
import { registerInstagramTokenStatusRoute } from '../src/instagram-token-status-routes.js';
import { CAPABILITIES, authorizationFailure, isTrustedMutationOrigin } from '../src/authorization.js';
import { loadConfig } from '../src/config.js';

const TOKEN = 'EAA-synthetic-private-instagram-token-never-return';
const APP = '2643107896115685', ACCOUNT = '17841476420442456';
const checkedAt = '2026-12-23T12:00:00.000Z';
const now = () => new Date(checkedAt);
const config = { INSTAGRAM_LOGIN_TYPE: 'facebook', INSTAGRAM_ACCOUNT_ID: ACCOUNT,
  INSTAGRAM_APP_ID: APP, INSTAGRAM_GRAPH_VERSION: 'v27.0', INSTAGRAM_ACCESS_TOKEN: TOKEN };
const expiry = Date.parse('2027-02-20T12:00:00Z') / 1000;
const metadata = overrides => ({ data: { app_id: APP, is_valid: true, expires_at: expiry,
  data_access_expires_at: expiry + 86400, scopes: ['instagram_basic', 'instagram_content_publish', 'instagram_manage_insights'], ...overrides } });
const json = (value, options) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' }, ...options });

function provider(body = metadata(), options = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (options.failure) throw options.failure;
    return new URL(url).pathname.endsWith('/debug_token') ? (options.response || json(body))
      : json(options.account || { id: ACCOUNT });
  };
  return { calls, fetchImpl };
}

test('token inspection uses only the configured stored token, a fixed Meta origin and an exact safe result', async () => {
  const { calls, fetchImpl } = provider(metadata({ unknown: TOKEN,
    scopes: ['ads_management', TOKEN, 'instagram_basic', 'instagram_basic', 'instagram_content_publish', 'instagram_manage_insights'],
    granular_scopes: [{ scope: 'ads_management', target_ids: [TOKEN] }], user_id: TOKEN }));
  const result = await inspectInstagramTokenStatus({ config, fetchImpl, now });
  assert.deepEqual(result, { availability: 'verified', isValid: true, expiryKind: 'timestamp',
    expiresAt: '2027-02-20T12:00:00.000Z', dataAccessExpiresAt: '2027-02-21T12:00:00.000Z', appId: APP,
    scopes: ['instagram_basic', 'instagram_content_publish', 'instagram_manage_insights'], checkedAt, reason: 'VALID' });
  assert.equal(calls.length, 2);
  const inspection = new URL(calls[0].url), account = new URL(calls[1].url);
  assert.equal(inspection.origin, 'https://graph.facebook.com');
  assert.equal(inspection.pathname, '/v27.0/debug_token');
  assert.equal(inspection.searchParams.get('input_token'), TOKEN);
  assert.equal(account.href, `https://graph.facebook.com/v27.0/${ACCOUNT}?fields=id`);
  for (const call of calls) {
    assert.equal(call.init.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(call.init.redirect, 'error');
    assert.equal(call.init.method, 'GET');
    assert.ok(call.init.signal instanceof AbortSignal);
  }
  assert.equal(calls[0].init.signal, calls[1].init.signal, 'both requests share the ten-second deadline');
  assert.doesNotMatch(JSON.stringify(result), /synthetic-private|ads_management|granular_scopes|user_id|input_token|Bearer/);
});

test('zero, absent, expired and invalid metadata have distinct outcomes and never invent a 60-day expiry', async () => {
  const cases = [
    { value: { expires_at: 0, data_access_expires_at: 0 }, expected: { isValid: true, expiryKind: 'none', expiresAt: null, reason: 'NO_EXPIRY_REPORTED' }, calls: 2 },
    { value: { expires_at: undefined, data_access_expires_at: undefined }, expected: { isValid: true, expiryKind: 'unknown', expiresAt: null, reason: 'EXPIRY_UNAVAILABLE' }, calls: 2 },
    { value: { is_valid: false }, expected: { isValid: false, expiryKind: 'timestamp', expiresAt: '2027-02-20T12:00:00.000Z', reason: 'INVALID' }, calls: 1 },
    { value: { expires_at: Date.parse('2026-12-23T11:59:59Z') / 1000 }, expected: { isValid: false, expiryKind: 'timestamp', expiresAt: '2026-12-23T11:59:59.000Z', reason: 'EXPIRED' }, calls: 1 },
    { value: { data_access_expires_at: Date.parse('2026-12-22T12:00:00Z') / 1000 }, expected: { isValid: false, expiryKind: 'timestamp', expiresAt: '2027-02-20T12:00:00.000Z', reason: 'DATA_ACCESS_EXPIRED' }, calls: 1 }
  ];
  for (const item of cases) {
    const p = provider(metadata(item.value));
    const result = await inspectInstagramTokenStatus({ config, fetchImpl: p.fetchImpl, now });
    assert.equal(result.availability, 'verified');
    for (const [key, expected] of Object.entries(item.expected)) assert.equal(result[key], expected, key);
    assert.equal(p.calls.length, item.calls);
    assert.notEqual(result.expiresAt, '1970-01-01T00:00:00.000Z');
  }
});

test('an unexpected app or an inaccessible configured Instagram account is not verified', async () => {
  for (const [p, reason, calls] of [
    [provider(metadata({ app_id: '999999999' })), 'APP_MISMATCH', 1],
    [provider(metadata(), { account: { id: '999999999', username: TOKEN } }), 'ACCOUNT_MISMATCH', 2]
  ]) {
    const result = await inspectInstagramTokenStatus({ config, fetchImpl: p.fetchImpl, now });
    assert.equal(result.availability, 'unavailable'); assert.equal(result.isValid, null);
    assert.equal(result.reason, reason); assert.equal(result.appId, null); assert.equal(result.expiresAt, null);
    assert.equal(p.calls.length, calls);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-private|999999999/);
  }
});

test('configuration and unsupported login modes are rejected before making any provider request', async () => {
  const p = provider();
  const cases = [
    [{ INSTAGRAM_LOGIN_TYPE: 'instagram' }, 'LOGIN_TYPE_UNSUPPORTED'],
    [{ INSTAGRAM_APP_ID: undefined }, 'APP_ID_REQUIRED'],
    [{ INSTAGRAM_ACCESS_TOKEN: undefined }, 'NOT_CONFIGURED'],
    [{ INSTAGRAM_ACCOUNT_ID: '' }, 'NOT_CONFIGURED'],
    [{ INSTAGRAM_ACCESS_TOKEN: 'Bearer token with spaces' }, 'CONFIG_INVALID'],
    [{ INSTAGRAM_ACCESS_TOKEN: 'a'.repeat(8193) }, 'CONFIG_INVALID'],
    [{ INSTAGRAM_APP_ID: 'https://other.example' }, 'CONFIG_INVALID'],
    [{ INSTAGRAM_ACCOUNT_ID: '../me' }, 'CONFIG_INVALID'],
    [{ INSTAGRAM_GRAPH_VERSION: 'v27.0/../../../other' }, 'CONFIG_INVALID']
  ];
  for (const [values, reason] of cases) {
    const result = await inspectInstagramTokenStatus({ config: { ...config, ...values }, fetchImpl: p.fetchImpl, now });
    assert.equal(result.reason, reason); assert.equal(result.availability, 'unavailable');
  }
  assert.equal(p.calls.length, 0);
});

test('denied introspection, rate limits, redirects and timeouts never imply that the user token is invalid', async () => {
  const cases = [
    [provider(null, { response: json({ error: { code: 190, message: TOKEN } }, { status: 400 }) }), 'PROVIDER_DENIED'],
    [provider(null, { response: json({ error: { message: TOKEN } }, { status: 403 }) }), 'PROVIDER_DENIED'],
    [provider(null, { response: json({ error: { message: TOKEN } }, { status: 401 }) }), 'PROVIDER_DENIED'],
    [provider(null, { response: json({ error: { message: TOKEN } }, { status: 429 }) }), 'PROVIDER_RATE_LIMITED'],
    [provider(null, { response: new Response(TOKEN, { status: 302, headers: { location: `https://other.example/${TOKEN}` } }) }), 'PROVIDER_UNAVAILABLE'],
    [provider({ error: { code: 190, message: TOKEN } }), 'PROVIDER_DENIED'],
    [provider(null, { failure: new DOMException(`https://graph.facebook.com/debug_token?input_token=${TOKEN}`, 'TimeoutError') }), 'PROVIDER_UNAVAILABLE']
  ];
  for (const [p, reason] of cases) {
    const result = await inspectInstagramTokenStatus({ config, fetchImpl: p.fetchImpl, now });
    assert.equal(result.availability, 'unavailable'); assert.equal(result.isValid, null); assert.equal(result.reason, reason);
    assert.equal(p.calls.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-private|other\.example|debug_token|input_token|Bearer|stack/);
  }
});

test('malformed or oversized provider metadata cannot escape the bounded whitelist', async () => {
  const malformed = [metadata({ expires_at: -1 }), metadata({ expires_at: '2027-02-20' }), metadata({ expires_at: 0.5 }),
    metadata({ data_access_expires_at: Number.MAX_SAFE_INTEGER }), metadata({ is_valid: 'true' }),
    metadata({ app_id: TOKEN }), { data: [] }, { data: { is_valid: true } }, []];
  for (const value of malformed) {
    const p = provider(value), result = await inspectInstagramTokenStatus({ config, fetchImpl: p.fetchImpl, now });
    assert.equal(result.reason, 'PROVIDER_RESPONSE_INVALID'); assert.equal(result.isValid, null);
  }
  for (const response of [new Response('{not-json'), new Response(JSON.stringify({ ...metadata(), padding: TOKEN.repeat(2000) }),
    { headers: { 'content-length': '1' } }), new Response('{}', { headers: { 'content-length': '70000' } })]) {
    const p = provider(null, { response }), result = await inspectInstagramTokenStatus({ config, fetchImpl: p.fetchImpl, now });
    assert.equal(result.reason, 'PROVIDER_RESPONSE_INVALID');
    assert.doesNotMatch(JSON.stringify(result), /synthetic-private|not-json/);
  }
});

test('every inspection reads the current credential rather than reusing metadata from an earlier token', async () => {
  const p = provider(), rotated = { ...config, INSTAGRAM_ACCESS_TOKEN: 'EAA-second-synthetic-token' };
  await inspectInstagramTokenStatus({ config, fetchImpl: p.fetchImpl, now });
  await inspectInstagramTokenStatus({ config: rotated, fetchImpl: p.fetchImpl, now });
  assert.equal(new URL(p.calls[0].url).searchParams.get('input_token'), TOKEN);
  assert.equal(new URL(p.calls[2].url).searchParams.get('input_token'), rotated.INSTAGRAM_ACCESS_TOKEN);
});

test('rejected response streams are cancelled instead of buffering a private provider body', async () => {
  for (const options of [{ status: 403 }, { headers: { 'content-length': '70000' } }]) {
    let cancelled = false;
    const response = new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(70000)); },
      cancel() { cancelled = true; }
    }), options);
    const p = provider(null, { response });
    const result = await inspectInstagramTokenStatus({ config, fetchImpl: p.fetchImpl, now });
    assert.equal(result.availability, 'unavailable'); assert.equal(cancelled, true);
  }
});

test('a stored Meta app secret authenticates only introspection and never enters URLs or safe metadata', async () => {
  const secret = '0123456789abcdef0123456789abcdef';
  const p = provider(metadata({ ignored_secret: secret }));
  const result = await inspectInstagramTokenStatus({ config: { ...config, META_APP_SECRET: secret }, fetchImpl: p.fetchImpl, now });
  assert.equal(result.availability, 'verified'); assert.equal(result.appId, APP);
  assert.equal(new URL(p.calls[0].url).searchParams.get('input_token'), TOKEN);
  assert.equal(p.calls[0].init.headers.Authorization, `Bearer ${APP}|${secret}`);
  assert.equal(p.calls[1].init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(p.calls.length, 2);
  assert.equal(p.calls[0].init.signal, p.calls[1].init.signal);
  assert.ok(p.calls.every(call => !call.url.includes(secret) && !call.url.includes(encodeURIComponent(secret))));
  assert.ok(!JSON.stringify(result).includes(secret));
  const mismatch = provider(metadata({ app_id: '999999999' }));
  const wrongApp = await inspectInstagramTokenStatus({ config: { ...config, META_APP_SECRET: secret }, fetchImpl: mismatch.fetchImpl, now });
  assert.equal(wrongApp.reason, 'APP_MISMATCH'); assert.equal(wrongApp.isValid, null);
});

test('unusable or absent app secrets preserve stored-token behavior without manufacturing a credential', async () => {
  for (const secret of [undefined, '', 'not-a-meta-app-secret', 'a'.repeat(32) + '\r\n', 'a'.repeat(31) + '|']) {
    const p = provider();
    const result = await inspectInstagramTokenStatus({ config: { ...config, META_APP_SECRET: secret }, fetchImpl: p.fetchImpl, now });
    assert.equal(result.availability, 'verified'); assert.equal(result.reason, 'VALID');
    assert.equal(p.calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
    assert.ok(!Object.hasOwn(result, 'authMode'));
  }
});

test('invalid app credentials and bounded non-2xx errors disclose neither the app secret nor a false token expiry', async () => {
  const secret = 'abcdefabcdefabcdefabcdefabcdefab';
  const cases = [
    [400, { error: { code: 190, message: `${TOKEN} ${secret}` } }, 'PROVIDER_DENIED'],
    [400, { error: { code: 4, message: secret } }, 'PROVIDER_RATE_LIMITED'],
    [401, { error: { code: 190, message: secret } }, 'PROVIDER_DENIED'],
    [403, { error: { code: 10, message: secret } }, 'PROVIDER_DENIED'],
    [422, { error: { code: 190, message: secret } }, 'PROVIDER_DENIED'],
    [422, { error: { code: '190', message: secret } }, 'PROVIDER_UNAVAILABLE'],
    [422, { error: { code: 4, message: secret } }, 'PROVIDER_RATE_LIMITED'],
    [500, { error: { code: 190, message: secret } }, 'PROVIDER_UNAVAILABLE']
  ];
  for (const [status, body, reason] of cases) {
    const p = provider(null, { response: json(body, { status }) });
    const result = await inspectInstagramTokenStatus({ config: { ...config, META_APP_SECRET: secret }, fetchImpl: p.fetchImpl, now });
    assert.equal(result.reason, reason); assert.equal(result.availability, 'unavailable');
    assert.equal(result.isValid, null); assert.equal(result.expiryKind, 'unknown');
    assert.equal(result.expiresAt, null); assert.equal(result.dataAccessExpiresAt, null);
    assert.equal(p.calls.length, 1); assert.equal(p.calls[0].init.headers.Authorization, `Bearer ${APP}|${secret}`);
    assert.ok(!p.calls[0].url.includes(secret)); assert.ok(!JSON.stringify(result).includes(secret));
    assert.ok(!JSON.stringify(result).includes(TOKEN));
  }
});

async function routeRuntime(options = {}) {
  const app = Fastify(), calls = [];
  await app.register(rateLimit, { global: false });
  const protect = (capability, { mutation = false, stepUp = false } = {}) => async (request, reply) => {
    const role = request.headers['x-test-role'];
    if (!role) return reply.code(401).send({ code: 'AUTH_REQUIRED' });
    if (mutation && !isTrustedMutationOrigin(request, 'http://localhost')) return reply.code(403).send({ code: 'ORIGIN_DENIED' });
    const failure = authorizationFailure({ role }, null, capability, { stepUp });
    if (failure) return reply.code(failure.statusCode).send(failure);
  };
  registerInstagramTokenStatusRoute(app, { protect, getConfig: async () => {
    calls.push('config'); if (options.configFailure) throw new Error(TOKEN); return config;
  }, inspect: async input => { calls.push(input); return inspectInstagramTokenStatus({ ...input, fetchImpl: provider().fetchImpl, now }); } });
  return { app, calls };
}
const route = { method: 'POST', url: '/api/admin/integrations/instagram/token-status', payload: {} };
const headers = { 'x-test-role': 'admin', origin: 'http://localhost' };

test('token-status route requires integration permission and a trusted origin without granting or requiring step-up', async t => {
  const { app, calls } = await routeRuntime(); t.after(() => app.close());
  for (const [requestHeaders, expected] of [[{}, 401], [{ ...headers, 'x-test-role': 'operator' }, 403],
    [{ ...headers, origin: 'https://other.example' }, 403], [{ ...headers, origin: 'null' }, 403]]) {
    assert.equal((await app.inject({ ...route, headers: requestHeaders })).statusCode, expected);
  }
  assert.deepEqual(calls, []);
  const response = await app.inject({ ...route, headers });
  assert.equal(response.statusCode, 200); assert.equal(response.json().availability, 'verified');
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(calls[1].config, config);
});

test('token-status rejects client credentials and normalizes internal failures without exposing secrets', async t => {
  const { app, calls } = await routeRuntime(); t.after(() => app.close());
  const invalid = await app.inject({ ...route, payload: { token: TOKEN }, headers });
  assert.equal(invalid.statusCode, 400); assert.equal(invalid.json().code, 'INVALID_INSTAGRAM_TOKEN_STATUS_REQUEST');
  assert.deepEqual(calls, []); assert.doesNotMatch(invalid.body, /synthetic-private/);
  const failing = await routeRuntime({ configFailure: true }); t.after(() => failing.app.close());
  const failure = await failing.app.inject({ ...route, headers });
  assert.equal(failure.statusCode, 503); assert.equal(failure.json().code, 'INSTAGRAM_TOKEN_STATUS_UNAVAILABLE');
  assert.doesNotMatch(failure.body, /synthetic-private|stack|Bearer/);
});

test('token-status provider diagnostic is rate-limited independently from other integration operations', async t => {
  const { app, calls } = await routeRuntime(); t.after(() => app.close());
  for (let count = 0; count < 6; count++) assert.equal((await app.inject({ ...route, headers })).statusCode, 200);
  assert.equal((await app.inject({ ...route, headers })).statusCode, 429);
  assert.equal(calls.length, 12);
});

test('optional expected Instagram app ID is validated without storing any token metadata', () => {
  const env = { DATABASE_URL: 'postgres://localhost/gate', COOKIE_SECRET: 'a'.repeat(40) };
  assert.equal(loadConfig(env).INSTAGRAM_APP_ID, undefined);
  assert.equal(loadConfig({ ...env, INSTAGRAM_APP_ID: '' }).INSTAGRAM_APP_ID, undefined);
  assert.equal(loadConfig({ ...env, INSTAGRAM_APP_ID: '  ' }).INSTAGRAM_APP_ID, undefined);
  assert.equal(loadConfig({ ...env, INSTAGRAM_APP_ID: APP }).INSTAGRAM_APP_ID, APP);
  assert.equal(loadConfig({ ...env, INSTAGRAM_APP_ID: ` ${APP} ` }).INSTAGRAM_APP_ID, APP);
  assert.throws(() => loadConfig({ ...env, INSTAGRAM_APP_ID: '../other' }), /INSTAGRAM_APP_ID/);
});
