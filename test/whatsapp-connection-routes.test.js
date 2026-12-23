import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import QRCode from 'qrcode';
import { registerWhatsAppConnectionRoutes } from '../src/whatsapp-connection-routes.js';
import { CAPABILITIES, authorizationFailure, isTrustedMutationOrigin } from '../src/authorization.js';

const origin = 'https://gate-one-whatsapp-production-a763.up.railway.app';
const token = 'synthetic-administrator-token-for-tests';
const headers = { 'x-test-role': 'admin', origin: 'http://localhost' };
const qr = await QRCode.toDataURL('synthetic-pairing-code-not-a-real-account', { width: 360 });
const routes = [
  { method: 'GET', url: '/api/admin/whatsapp/connection' },
  { method: 'POST', url: '/api/admin/whatsapp/connection/connect' }
];
const snapshot = (status = 'awaiting_qr', patch = {}) => ({ status, connected: status === 'connected',
  qr: status === 'awaiting_qr' ? qr : null, account: '5511000000000:device',
  lastError: 'Bearer synthetic-private-provider-secret', reconnectAttempts: 2, ...patch });

async function runtime({ config, fetchImpl, statuses = ['awaiting_qr'], limits = false } = {}) {
  const app = Fastify(), calls = [], authorizations = [];
  if (limits) await app.register(rateLimit, { global: false });
  let configReads = 0;
  const protect = (capability, { mutation = false } = {}) => async (request, reply) => {
    authorizations.push({ capability, mutation });
    const role = request.headers['x-test-role'];
    if (!role) return reply.code(401).send({ code: 'AUTH_REQUIRED' });
    if (mutation && !isTrustedMutationOrigin(request, 'http://localhost')) return reply.code(403).send({ code: 'ORIGIN_DENIED' });
    const denied = authorizationFailure({ role }, null, capability);
    if (denied) return reply.code(denied.statusCode).send(denied);
  };
  registerWhatsAppConnectionRoutes(app, { protect,
    getConfig: async () => { configReads++; return config || { GATE_ONE_WHATSAPP_QR_URL: origin, GATE_ONE_WHATSAPP_ADMIN_TOKEN: token }; },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (fetchImpl) return fetchImpl(url, options);
      return Response.json(snapshot(statuses[Math.min(calls.length - 1, statuses.length - 1)]));
    } });
  return { app, calls, authorizations, configReads: () => configReads };
}
function assertSafe(response) {
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.doesNotMatch(response.body, /5511000000000|synthetic-private-provider-secret|Bearer|x-admin-token|administrator-token|stack|lastError|account/);
}

test('both connection routes deny unauthenticated users and operators before configuration or upstream access', async t => {
  const r = await runtime(); t.after(() => r.app.close());
  for (const route of routes) {
    const anonymous = await r.app.inject(route); assert.equal(anonymous.statusCode, 401); assertSafe(anonymous);
    const operator = await r.app.inject({ ...route, headers: { ...headers, 'x-test-role': 'operator' } });
    assert.equal(operator.statusCode, 403); assertSafe(operator);
  }
  assert.equal(r.configReads(), 0); assert.equal(r.calls.length, 0);
  assert.ok(r.authorizations.every(item => item.capability === CAPABILITIES.SETTINGS_WRITE));
});

test('connect rejects cross-site and opaque origins before outbound access', async t => {
  const r = await runtime(); t.after(() => r.app.close());
  for (const input of [{ ...headers, origin: 'https://other.example' }, { ...headers, origin: 'null' },
    { 'x-test-role': 'admin', 'sec-fetch-site': 'cross-site' }]) {
    const response = await r.app.inject({ ...routes[1], headers: input });
    assert.equal(response.statusCode, 403); assertSafe(response);
  }
  assert.equal(r.configReads(), 0); assert.equal(r.calls.length, 0);
});

test('only a bounded PNG QR and public connection state leave the proxy; the admin token stays on the server', async t => {
  const r = await runtime(); t.after(() => r.app.close());
  const response = await r.app.inject({ ...routes[0], headers });
  assert.equal(response.statusCode, 200); assertSafe(response);
  assert.deepEqual(Object.keys(response.json()).sort(), ['configured','message','qr','status']);
  assert.equal(response.json().configured, true); assert.equal(response.json().status, 'awaiting_qr');
  assert.equal(response.json().qr, qr); assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].url, `${origin}/api/status`);
  assert.equal(r.calls[0].options.method, 'GET'); assert.equal(r.calls[0].options.redirect, 'error');
  assert.equal(r.calls[0].options.headers['x-admin-token'], token);
  assert.ok(r.calls[0].options.signal instanceof AbortSignal);
  assert.equal(r.calls[0].options.body, undefined);
});

test('unconfigured, unexpected or injected destinations never receive an admin token', async t => {
  for (const url of [undefined, 'https://outside.example', `${origin}/api/disconnect`, `${origin}?action=disconnect`,
    `${origin}#qr`, 'https://user:password@gate-one-whatsapp-production-a763.up.railway.app', `${origin}:8443`,
    'https://gate-one-whatsapp-production-a763.up.railway.app.attacker.example', 'http://127.0.0.1',
    'https://gate-one-whatsapp.railway.internal', 'http://gate-one-whatsapp.railway.internal:3001']) {
    const r = await runtime({ config: { GATE_ONE_WHATSAPP_QR_URL: url, GATE_ONE_WHATSAPP_ADMIN_TOKEN: token } });
    t.after(() => r.app.close());
    for (const [index, route] of routes.entries()) {
      const response = await r.app.inject({ ...route, headers });
      assert.equal(response.statusCode, index ? 409 : 200); assertSafe(response);
      assert.deepEqual(response.json(), { configured: false, status: 'unconfigured', qr: null, message: 'A conexão do WhatsApp aguarda configuração.' });
    }
    assert.equal(r.calls.length, 0);
  }
  const missing = await runtime({ config: { GATE_ONE_WHATSAPP_QR_URL: origin } }); t.after(() => missing.app.close());
  assert.equal((await missing.app.inject({ ...routes[1], headers })).statusCode, 409); assert.equal(missing.calls.length, 0);
});

test('exact private origin is supported without exposing its URL or accepting request-supplied controls', async t => {
  const r = await runtime({ config: { GATE_ONE_WHATSAPP_QR_URL: 'http://gate-one-whatsapp.railway.internal/', GATE_ONE_WHATSAPP_ADMIN_TOKEN: token } });
  t.after(() => r.app.close());
  const valid = await r.app.inject({ ...routes[0], headers }); assert.equal(valid.statusCode, 200); assertSafe(valid);
  assert.equal(r.calls[0].url, 'http://gate-one-whatsapp.railway.internal/api/status');
  const before = r.calls.length;
  for (const payload of [{ url: 'https://outside.example' }, { reset: true }, { disconnect: true }, { force: true }]) {
    const response = await r.app.inject({ ...routes[1], headers, payload });
    assert.equal(response.statusCode, 400); assertSafe(response);
  }
  const query = await r.app.inject({ ...routes[0], url: `${routes[0].url}?url=https://outside.example`, headers });
  assert.equal(query.statusCode, 400); assertSafe(query); assert.equal(r.calls.length, before);
  assert.equal((await r.app.inject({ method: 'DELETE', url: routes[0].url, headers })).statusCode, 404);
  assert.equal((await r.app.inject({ method: 'POST', url: `${routes[0].url}/disconnect`, headers })).statusCode, 404);
});

test('connect reuses connected, connecting or awaiting QR states and never resets the session', async t => {
  for (const status of ['connected','connecting','awaiting_qr']) {
    const r = await runtime({ statuses: [status] }); t.after(() => r.app.close());
    const response = await r.app.inject({ ...routes[1], headers, payload: {} });
    assert.equal(response.statusCode, 200); assertSafe(response); assert.equal(response.json().status, status);
    assert.equal(r.calls.length, 1); assert.equal(r.calls[0].options.method, 'GET');
    if (status !== 'awaiting_qr') assert.equal(response.json().qr, null);
  }
});

test('connect first reads status and posts only for recoverable disconnected states', async t => {
  for (const status of ['disconnected','error','qr_expired']) {
    const r = await runtime({ statuses: [status,'connecting'] }); t.after(() => r.app.close());
    const response = await r.app.inject({ ...routes[1], headers }); assert.equal(response.statusCode, 200); assertSafe(response);
    assert.equal(response.json().status, 'connecting');
    assert.deepEqual(r.calls.map(call => [call.options.method, call.url]), [['GET',`${origin}/api/status`],['POST',`${origin}/api/connect`]]);
    assert.ok(r.calls.every(call => call.options.headers['x-admin-token'] === token && call.options.redirect === 'error'));
  }
});

test('untrusted QR formats, oversized content and contradictory provider states fail safely without connecting', async t => {
  for (const invalid of [snapshot('awaiting_qr', { qr: 'https://outside.example/qr.png' }),
    snapshot('awaiting_qr', { qr: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }),
    snapshot('awaiting_qr', { qr: 'data:image/png;base64,PHNjcmlwdD48L3NjcmlwdD4=' }),
    snapshot('awaiting_qr', { qr: 'data:image/png;base64,' + Buffer.from(qr.split(',')[1], 'base64').subarray(0,33).toString('base64') }),
    snapshot('awaiting_qr', { qr: 'data:image/png;base64,' + 'A'.repeat(310_000) }),
    snapshot('connected', { connected: false }), snapshot('unknown-private-status'), null]) {
    const r = await runtime({ fetchImpl: async () => Response.json(invalid) }); t.after(() => r.app.close());
    const response = await r.app.inject({ ...routes[1], headers }); assert.equal(response.statusCode, 503); assertSafe(response);
    assert.equal(response.json().status, 'error'); assert.equal(response.json().qr, null); assert.equal(r.calls.length, 1);
  }
  const large = await runtime({ fetchImpl: async () => new Response('A'.repeat(410_000)) }); t.after(() => large.app.close());
  const response = await large.app.inject({ ...routes[0], headers }); assert.equal(response.statusCode, 503); assertSafe(response);
});

test('provider failures, redirects and aborted reads never reveal error text or continue with connect', async t => {
  for (const fetchImpl of [async () => { throw new Error(`Bearer ${token} private provider exception`); },
    async () => new Response('private provider body', { status: 401 }),
    async () => new Response('private redirect', { status: 302, headers: { Location: 'https://outside.example' } }),
    async () => new Response('{broken private json', { status: 200 })]) {
    const r = await runtime({ fetchImpl }); t.after(() => r.app.close());
    const response = await r.app.inject({ ...routes[1], headers }); assert.equal(response.statusCode, 503); assertSafe(response);
    assert.equal(r.calls.length, 1); assert.equal(response.json().qr, null);
  }
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 10_000);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 5);
    return controller.signal;
  });
  const aborted = await runtime({ fetchImpl: async (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new Error(`private timeout ${token}`)), { once: true });
  }) });
  t.after(() => aborted.app.close());
  const response = await aborted.app.inject({ ...routes[0], headers }); assert.equal(response.statusCode, 503); assertSafe(response);
});

test('per-route read and connect limits are enforced with no-store on rate-limit responses', async t => {
  const r = await runtime({ statuses: ['connected'], limits: true }); t.after(() => r.app.close());
  for (let n = 0; n < 3; n++) assert.equal((await r.app.inject({ ...routes[1], headers })).statusCode, 200);
  const stopped = await r.app.inject({ ...routes[1], headers }); assert.equal(stopped.statusCode, 429); assertSafe(stopped);
  for (let n = 0; n < 30; n++) assert.equal((await r.app.inject({ ...routes[0], headers })).statusCode, 200);
  const limited = await r.app.inject({ ...routes[0], headers }); assert.equal(limited.statusCode, 429); assertSafe(limited);
  assert.equal(r.calls.length, 33);
});
