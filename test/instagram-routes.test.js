import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { registerInstagramRoutes } from '../src/instagram-routes.js';
import { CAPABILITIES, authorizationFailure, isTrustedMutationOrigin } from '../src/authorization.js';

const id = randomUUID(), adminId = randomUUID(), previewHash = 'a'.repeat(64);
const draft = { name: 'Teste de calendário', imageUrl: 'https://media.example.com/immutable.jpg', caption: 'Legenda de teste.' };
const headers = { 'x-test-role': 'admin', origin: 'http://localhost' };
const approvedHeaders = { ...headers, 'x-test-step-up-capability': CAPABILITIES.SOCIAL_MANAGE };
const routes = [
  { method: 'GET', url: '/api/admin/instagram/posts' },
  { method: 'POST', url: '/api/admin/instagram/posts', payload: draft },
  { method: 'PUT', url: `/api/admin/instagram/posts/${id}`, payload: draft },
  { method: 'GET', url: `/api/admin/instagram/posts/${id}/preview` },
  { method: 'POST', url: `/api/admin/instagram/posts/${id}/approve`, payload: { previewHash } },
  { method: 'POST', url: `/api/admin/instagram/posts/${id}/cancel`, payload: {} },
  { method: 'POST', url: `/api/admin/instagram/posts/${id}/reconcile`, payload: {} },
  { method: 'POST', url: '/api/admin/instagram/caption', payload: { topic: 'Atendimento próximo' } },
  { method: 'GET', url: '/api/admin/instagram/insights?days=30' },
  { method: 'POST', url: '/api/admin/instagram/insights/sync', payload: {} },
  { method: 'POST', url: '/api/admin/instagram/insights/recommendations', payload: { goal: 'ACQUISITION', planCode: 'monthly' } }
];

function runtime(overrides = {}) {
  const app = Fastify(), calls = [];
  const results = { list: { items: [{ id, ...draft, status: 'DRAFT' }], readiness: { ready: false } },
    create: { post: { id, ...draft } }, updateDraft: { post: { id, ...draft } },
    preview: { post: { id, ...draft }, preview: { hash: previewHash }, readiness: { ready: true } },
    approve: { post: { id, status: 'QUEUED' } }, cancel: { post: { id, status: 'CANCELLED' } },
    reconcile: { post: { id, status: 'PUBLISHED' }, confirmed: true }, suggest: { caption: 'Legenda fundamentada.', altText: 'Conferir imagem.' },
    insightsList: { posts: [], ranking: [], recommendations: [], readiness: { ready: false } },
    insightsSync: { sync: { status: 'PARTIAL' }, report: { posts: [] } },
    insightsRecommend: { recommendation: { id, status: 'DRAFT' } } };
  const record = method => async (...args) => {
    calls.push({ method, args });
    return overrides[method] ? overrides[method](...args) : results[method];
  };
  const protect = (capability, { mutation = false, stepUp = false } = {}) => async (request, reply) => {
    const role = request.headers['x-test-role'];
    if (!role) return reply.code(401).send({ code: 'AUTH_REQUIRED' });
    request.user = { id: adminId, role };
    if (mutation && !isTrustedMutationOrigin(request, 'http://localhost')) return reply.code(403).send({ code: 'ORIGIN_DENIED' });
    const scope = request.headers['x-test-step-up-capability'];
    const session = scope ? { stepUpCapability: scope, stepUpUntil: request.headers['x-test-step-up-until'] || '2999-01-01T00:00:00Z' } : null;
    const denied = authorizationFailure(request.user, session, capability, { stepUp });
    if (denied) return reply.code(denied.statusCode).send(denied);
  };
  registerInstagramRoutes(app, { protect,
    instagram: Object.fromEntries(Object.keys(results).filter(name => name !== 'suggest').map(name => [name, record(name)])),
    contentAgent: { suggest: record('suggest') },
    insights: { list: record('insightsList'), sync: record('insightsSync'), recommend: record('insightsRecommend') } });
  return { app, calls, results };
}

test('Instagram endpoints require authentication and deny operators before touching services', async t => {
  const { app, calls } = runtime(); t.after(() => app.close());
  for (const route of routes) {
    assert.equal((await app.inject(route)).statusCode, 401, route.url);
    const response = await app.inject({ ...route, headers: { ...approvedHeaders, 'x-test-role': 'operator' } });
    assert.equal(response.statusCode, 403, route.url); assert.equal(response.json().code, 'CAPABILITY_DENIED');
  }
  assert.deepEqual(calls, []);
});

test('all Instagram mutations reject untrusted, opaque and cross-site origins', async t => {
  const { app, calls } = runtime(); t.after(() => app.close());
  for (const route of routes.filter(route => route.method !== 'GET')) {
    for (const origin of ['https://other.example','null']) {
      assert.equal((await app.inject({ ...route, headers: { ...approvedHeaders, origin } })).statusCode, 403, route.url);
    }
    const response = await app.inject({ ...route, headers: { 'x-test-role': 'admin', 'sec-fetch-site': 'cross-site',
      'x-test-step-up-capability': CAPABILITIES.SOCIAL_MANAGE } });
    assert.equal(response.statusCode, 403, route.url);
  }
  assert.deepEqual(calls, []);
});

test('Instagram publication approval requires fresh capability-scoped password confirmation', async t => {
  const { app, calls } = runtime(); t.after(() => app.close());
  for (const auth of [headers, { ...headers, 'x-test-step-up-capability': CAPABILITIES.CAMPAIGN_MANAGE },
    { ...approvedHeaders, 'x-test-step-up-until': '2000-01-01T00:00:00Z' }]) {
    const response = await app.inject({ ...routes[4], headers: auth });
    assert.equal(response.statusCode, 403); assert.equal(response.json().code, 'STEP_UP_REQUIRED');
  }
  assert.deepEqual(calls, []);
  const payload = { previewHash, scheduledAt: '2030-01-01T15:30:00.000Z' };
  assert.equal((await app.inject({ ...routes[4], payload, headers: approvedHeaders })).statusCode, 200);
  assert.deepEqual(calls, [{ method: 'approve', args: [id, payload, adminId] }]);
});

test('Instagram route contract preserves exact draft, preview, actor and safe reconciliation', async t => {
  const { app, calls, results } = runtime(); t.after(() => app.close());
  for (const route of routes.filter(route => !route.url.endsWith('/approve'))) {
    const response = await app.inject({ ...route, headers });
    assert.equal(response.statusCode, 200, route.url);
    if (route.method === 'GET') assert.deepEqual(response.json(), route.url.includes('/insights') ? results.insightsList : route.url.endsWith('/preview') ? results.preview : results.list);
  }
  assert.deepEqual(calls.find(call => call.method === 'create').args, [{ ...draft, altText: '', isAiGenerated: false }, adminId]);
  assert.deepEqual(calls.find(call => call.method === 'updateDraft').args, [id, { ...draft, altText: '', isAiGenerated: false }, adminId]);
  assert.deepEqual(calls.find(call => call.method === 'preview').args, [id]);
  assert.deepEqual(calls.find(call => call.method === 'cancel').args, [id, adminId]);
  assert.deepEqual(calls.find(call => call.method === 'reconcile').args, [id, adminId]);
  assert.deepEqual(calls.find(call => call.method === 'suggest').args, [{ topic: 'Atendimento próximo', planCode: null }]);
  assert.deepEqual(calls.find(call => call.method === 'insightsList').args, [{ days: 30 }]);
  assert.deepEqual(calls.find(call => call.method === 'insightsSync').args, [{ actorId: adminId }]);
  assert.deepEqual(calls.find(call => call.method === 'insightsRecommend').args, [{ goal: 'ACQUISITION', planCode: 'monthly' }, adminId]);
});

test('malformed IDs, content, approvals and forced bodies never reach Instagram services', async t => {
  const { app, calls } = runtime(); t.after(() => app.close());
  const invalid = [
    { method: 'GET', url: '/api/admin/instagram/posts/invalid/preview' },
    { method: 'POST', url: '/api/admin/instagram/posts', payload: { ...draft, caption: '' } },
    { method: 'POST', url: '/api/admin/instagram/posts', payload: { ...draft, approved: true } },
    { method: 'POST', url: '/api/admin/instagram/posts', payload: { ...draft, caption: 'a'.repeat(2201) } },
    { method: 'POST', url: '/api/admin/instagram/posts', payload: { ...draft, isAiGenerated: 'true' } },
    { method: 'PUT', url: `/api/admin/instagram/posts/${id}`, payload: { ...draft, providerMediaId: '111' } },
    { ...routes[4], payload: { previewHash: 'stale' } },
    { ...routes[4], payload: { previewHash, scheduledAt: 'tomorrow' } },
    { ...routes[4], payload: { previewHash, force: true } },
    { ...routes[5], payload: { force: true } },
    { ...routes[6], payload: { retry: true } },
    { ...routes[7], payload: { topic: 'ok' } },
    { ...routes[7], payload: { topic: 'Oferta clara', planCode: 'invented' } },
    { ...routes[7], payload: { topic: 'Oferta clara', priceCents: 100 } },
    { ...routes[8], url: '/api/admin/instagram/insights?days=0' },
    { ...routes[8], url: '/api/admin/instagram/insights?days=91' },
    { ...routes[8], url: '/api/admin/instagram/insights?accountId=123' },
    { ...routes[9], payload: { automatic: true } },
    { ...routes[10], payload: { goal: 'ADS', budget: 100 } },
    { ...routes[10], payload: { goal: 'ACQUISITION', planCode: 'invented' } }
  ];
  for (const request of invalid) {
    const response = await app.inject({ ...request, headers: approvedHeaders });
    assert.equal(response.statusCode, 400, JSON.stringify(request)); assert.equal(response.json().code, 'INVALID_INSTAGRAM_REQUEST');
  }
  assert.deepEqual(calls, []);
});

test('provider error text and private credentials never escape Instagram routes', async t => {
  for (const failure of [{ code: 'INSTAGRAM_PREVIEW_STALE', statusCode: 409 }, { code: 'INSTAGRAM_POST_NOT_FOUND', statusCode: 404 },
    { code: 'Bearer synthetic-private-token', statusCode: 500 }, { code: 'INSTAGRAM_PROVIDER_UNAVAILABLE', statusCode: 200 }]) {
    const { app } = runtime({ approve: () => { throw Object.assign(new Error('Provider Bearer synthetic-private-token'), failure); } });
    t.after(() => app.close()); const response = await app.inject({ ...routes[4], headers: approvedHeaders });
    assert.equal(response.statusCode, failure.statusCode >= 400 ? failure.statusCode : 503);
    assert.doesNotMatch(response.body, /synthetic-private-token|Bearer|Provider|stack/);
    assert.equal(typeof response.json().error, 'string');
  }
});

test('insight collection and recommendations return safe errors without provider content', async t => {
  for (const [method, route] of [['insightsSync', routes[9]], ['insightsRecommend', routes[10]]]) {
    const { app } = runtime({ [method]: () => {
      throw Object.assign(new Error('Provider Bearer synthetic-private-token'), {
        code: 'INSTAGRAM_INSIGHTS_PERMISSION_REQUIRED', statusCode: 409
      });
    } });
    t.after(() => app.close());
    const response = await app.inject({ ...route, headers });
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().code, 'INSTAGRAM_INSIGHTS_PERMISSION_REQUIRED');
    assert.match(response.json().error, /métricas/);
    assert.doesNotMatch(response.body, /synthetic-private-token|Bearer|Provider|stack/);
  }
});
