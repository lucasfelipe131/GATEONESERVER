import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { registerWhatsAppCampaignRoutes } from '../src/whatsapp-campaign-routes.js';
import {
  authorizationFailure,
  CAPABILITIES,
  isTrustedMutationOrigin
} from '../src/authorization.js';

// Only an in-process HTTP server and a recording service are used. No database,
// WhatsApp transport, API credentials, or external requests are involved.
const campaignId = randomUUID();
const customerId = randomUUID();
const adminId = randomUUID();
const previewHash = 'a'.repeat(64);
const draft = { id: campaignId, name: 'Novidades autorizadas', status: 'DRAFT' };
const readiness = { enabled: false, reasons: ['CAMPAIGNS_DISABLED'] };
const headers = {
  'x-test-role': 'admin',
  origin: 'http://localhost'
};
const steppedHeaders = {
  ...headers,
  'x-test-step-up-capability': CAPABILITIES.CAMPAIGN_MANAGE
};
const createBody = { name: draft.name, templateName: 'novidades_gate' };
const consentBody = {
  granted: true,
  source: 'Formulário de marketing',
  evidence: 'Autorização expressa registrada no formulário de teste.'
};
const routes = [
  { method: 'GET', url: '/api/admin/campaigns' },
  { method: 'POST', url: '/api/admin/campaigns', payload: createBody },
  { method: 'GET', url: `/api/admin/campaigns/${campaignId}/preview` },
  { method: 'POST', url: `/api/admin/campaigns/${campaignId}/approve`, payload: { previewHash } },
  { method: 'POST', url: `/api/admin/campaigns/${campaignId}/cancel`, payload: {} },
  { method: 'POST', url: `/api/admin/customers/${customerId}/marketing-consent`, payload: consentBody }
];

function runtime(overrides = {}) {
  const app = Fastify();
  const calls = [];
  const results = {
    list: { items: [draft], readiness },
    create: { campaign: draft },
    preview: {
      campaign: draft,
      preview: {
        hash: previewHash,
        eligible: 1,
        excluded: 1,
        samples: [{ name: 'Cliente de teste', phone: '********1234' }],
        reasons: { MARKETING_CONSENT_MISSING: 1 }
      },
      readiness
    },
    approve: { campaign: { ...draft, status: 'QUEUED' } },
    cancel: { campaign: { ...draft, status: 'CANCELLED' } },
    setConsent: { consent: { customer_id: customerId, granted: true } }
  };
  const campaigns = Object.fromEntries(Object.keys(results).map((method) => [
    method,
    async (...args) => {
      calls.push({ method, args });
      return overrides[method] ? overrides[method](...args) : results[method];
    }
  ]));
  const protect = (capability, { mutation = false, stepUp = false } = {}) => async (request, reply) => {
    const role = request.headers['x-test-role'];
    if (!role) return reply.code(401).send({ code: 'AUTH_REQUIRED' });
    request.user = { id: adminId, role };
    if (mutation && !isTrustedMutationOrigin(request, 'http://localhost')) {
      return reply.code(403).send({ code: 'ORIGIN_DENIED' });
    }
    const scope = request.headers['x-test-step-up-capability'];
    const session = scope ? {
      stepUpCapability: scope,
      stepUpUntil: request.headers['x-test-step-up-until'] || '2999-01-01T00:00:00.000Z'
    } : null;
    const failure = authorizationFailure(request.user, session, capability, { stepUp });
    if (failure) return reply.code(failure.statusCode).send(failure);
  };
  registerWhatsAppCampaignRoutes(app, { campaigns, protect });
  return { app, calls, results };
}

test('campaign routes require authentication and deny the operator role before accessing the service', async (t) => {
  const { app, calls } = runtime();
  t.after(() => app.close());
  for (const route of routes) {
    const unauthenticated = await app.inject(route);
    assert.equal(unauthenticated.statusCode, 401, `${route.method} ${route.url}`);
    const operator = await app.inject({
      ...route,
      headers: { ...steppedHeaders, 'x-test-role': 'operator' }
    });
    assert.equal(operator.statusCode, 403, `${route.method} ${route.url}`);
    assert.equal(operator.json().code, 'CAPABILITY_DENIED');
  }
  assert.deepEqual(calls, []);
});

test('all campaign mutations reject cross-site and opaque origins before accessing the service', async (t) => {
  const { app, calls } = runtime();
  t.after(() => app.close());
  for (const route of routes.filter((item) => item.method === 'POST')) {
    for (const origin of ['https://hostile.example', 'null']) {
      const response = await app.inject({
        ...route,
        headers: { ...steppedHeaders, origin }
      });
      assert.equal(response.statusCode, 403, `${route.url}: ${origin}`);
      assert.equal(response.json().code, 'ORIGIN_DENIED');
    }
    const noOrigin = await app.inject({
      ...route,
      headers: {
        'x-test-role': 'admin',
        'x-test-step-up-capability': CAPABILITIES.CAMPAIGN_MANAGE,
        'sec-fetch-site': 'cross-site'
      }
    });
    assert.equal(noOrigin.statusCode, 403);
    assert.equal(noOrigin.json().code, 'ORIGIN_DENIED');
  }
  assert.deepEqual(calls, []);
});

test('campaign approval and marketing consent need a current capability-scoped step-up', async (t) => {
  const { app, calls } = runtime();
  t.after(() => app.close());
  const protectedRoutes = routes.filter((route) => /approve|marketing-consent/.test(route.url));
  for (const route of protectedRoutes) {
    for (const authorization of [
      headers,
      { ...headers, 'x-test-step-up-capability': CAPABILITIES.CUSTOMER_WRITE },
      { ...steppedHeaders, 'x-test-step-up-until': '2000-01-01T00:00:00.000Z' }
    ]) {
      const response = await app.inject({ ...route, headers: authorization });
      assert.equal(response.statusCode, 403, route.url);
      assert.equal(response.json().code, 'STEP_UP_REQUIRED');
    }
  }
  assert.deepEqual(calls, []);
});

test('campaign list adapts the service items and exposes only its readiness result', async (t) => {
  const { app, calls } = runtime();
  t.after(() => app.close());
  const response = await app.inject({ url: '/api/admin/campaigns', headers });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { campaigns: [draft], readiness });
  assert.deepEqual(calls, [{ method: 'list', args: [] }]);
});

test('creating a campaign normalizes the draft fields without approving or sending it', async (t) => {
  const { app, calls } = runtime();
  t.after(() => app.close());
  const response = await app.inject({
    method: 'POST', url: '/api/admin/campaigns', headers,
    payload: { ...createBody, name: `  ${draft.name}  ` }
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { campaign: draft });
  assert.deepEqual(calls, [{
    method: 'create',
    args: [{ ...createBody, language: 'pt_BR', bodyParameters: [], segment: 'all' }, adminId]
  }]);
});

test('campaign preview preserves the hash, exclusion reasons and masked samples without writing', async (t) => {
  const { app, calls, results } = runtime();
  t.after(() => app.close());
  const response = await app.inject({ url: `/api/admin/campaigns/${campaignId}/preview`, headers });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), results.preview);
  assert.deepEqual(calls, [{ method: 'preview', args: [campaignId] }]);
});

test('approval forwards the exact reviewed hash, schedule and authenticated actor', async (t) => {
  const { app, calls } = runtime();
  t.after(() => app.close());
  const payload = { previewHash, scheduledAt: '2030-01-01T10:00:00.000Z' };
  const response = await app.inject({
    method: 'POST', url: `/api/admin/campaigns/${campaignId}/approve`,
    headers: steppedHeaders, payload
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().campaign.status, 'QUEUED');
  assert.deepEqual(calls, [{ method: 'approve', args: [campaignId, payload, adminId] }]);
});

test('campaign cancellation and marketing-consent changes use the authenticated actor', async (t) => {
  const { app, calls } = runtime();
  t.after(() => app.close());
  const cancelled = await app.inject({
    method: 'POST', url: `/api/admin/campaigns/${campaignId}/cancel`, headers
  });
  assert.equal(cancelled.statusCode, 200);
  assert.equal(cancelled.json().campaign.status, 'CANCELLED');
  const consent = await app.inject({
    method: 'POST', url: `/api/admin/customers/${customerId}/marketing-consent`,
    headers: steppedHeaders, payload: consentBody
  });
  assert.equal(consent.statusCode, 200);
  const withdrawn = await app.inject({
    method: 'POST', url: `/api/admin/customers/${customerId}/marketing-consent`,
    headers: steppedHeaders, payload: { granted: false }
  });
  assert.equal(withdrawn.statusCode, 200);
  assert.deepEqual(calls, [
    { method: 'cancel', args: [campaignId, adminId] },
    { method: 'setConsent', args: [customerId, consentBody, adminId] },
    { method: 'setConsent', args: [customerId, { granted: false }, adminId] }
  ]);
});

test('invalid identifiers, stale-shaped approvals and unproved opt-ins never reach the service', async (t) => {
  const { app, calls } = runtime();
  t.after(() => app.close());
  const invalid = [
    { method: 'GET', url: '/api/admin/campaigns/not-a-uuid/preview' },
    { method: 'POST', url: '/api/admin/campaigns/not-a-uuid/approve', payload: { previewHash } },
    { method: 'POST', url: '/api/admin/campaigns', payload: { ...createBody, approved: true } },
    { method: 'POST', url: '/api/admin/campaigns', payload: { ...createBody, templateName: 'Not Valid!' } },
    { method: 'POST', url: '/api/admin/campaigns', payload: { ...createBody, bodyParameters: 'texto livre' } },
    { method: 'POST', url: '/api/admin/campaigns', payload: { ...createBody, bodyParameters: Array(11).fill('valor') } },
    { method: 'POST', url: `/api/admin/campaigns/${campaignId}/approve`, payload: { previewHash: 'old-preview' } },
    { method: 'POST', url: `/api/admin/campaigns/${campaignId}/approve`, payload: { previewHash, scheduledAt: 'not-a-date' } },
    { method: 'POST', url: `/api/admin/campaigns/${campaignId}/approve`, payload: { previewHash, customerIds: [customerId] } },
    { method: 'POST', url: `/api/admin/campaigns/${campaignId}/cancel`, payload: { force: true } },
    { method: 'POST', url: `/api/admin/customers/${customerId}/marketing-consent`, payload: { granted: true } },
    { method: 'POST', url: `/api/admin/customers/${customerId}/marketing-consent`, payload: { granted: true, source: 'Formulário' } },
    { method: 'POST', url: `/api/admin/customers/${customerId}/marketing-consent`, payload: { ...consentBody, source: '  ' } },
    { method: 'POST', url: `/api/admin/customers/${customerId}/marketing-consent`, payload: { ...consentBody, evidence: '  ' } },
    { method: 'POST', url: `/api/admin/customers/${customerId}/marketing-consent`, payload: { ...consentBody, consent_contact: true } },
    { method: 'POST', url: '/api/admin/customers/not-a-uuid/marketing-consent', payload: consentBody }
  ];
  for (const request of invalid) {
    const response = await app.inject({ ...request, headers: steppedHeaders });
    assert.equal(response.statusCode, 400, JSON.stringify(request));
    assert.equal(response.json().code, 'INVALID_CAMPAIGN_REQUEST');
  }
  assert.deepEqual(calls, []);
});

test('cancellation rejects false, zero and empty-string JSON bodies before accessing the service', async (t) => {
  const { app, calls } = runtime();
  t.after(() => app.close());
  for (const value of [false, 0, '']) {
    const response = await app.inject({
      method: 'POST',
      url: `/api/admin/campaigns/${campaignId}/cancel`,
      headers: { ...headers, 'content-type': 'application/json' },
      payload: JSON.stringify(value)
    });
    assert.equal(response.statusCode, 400, `JSON ${JSON.stringify(value)}`);
    assert.equal(response.json().code, 'INVALID_CAMPAIGN_REQUEST');
  }
  assert.deepEqual(calls, []);
});

test('service errors preserve safe status and codes without exposing transport or database secrets', async (t) => {
  const secret = 'synthetic-private-access-token-never-return';
  const failures = [
    { code: 'CAMPAIGN_PREVIEW_CHANGED', statusCode: 409 },
    { code: 'CAMPAIGN_NOT_FOUND', statusCode: 404 },
    { code: 'CAMPAIGNS_DISABLED', statusCode: 409 },
    { code: `request failed: ${secret}`, statusCode: 500 },
    { statusCode: 200 }
  ];
  for (const failure of failures) {
    const { app } = runtime({
      approve() { throw Object.assign(new Error(`Provider returned Bearer ${secret}`), failure); }
    });
    t.after(() => app.close());
    const response = await app.inject({
      method: 'POST', url: `/api/admin/campaigns/${campaignId}/approve`,
      headers: steppedHeaders, payload: { previewHash }
    });
    assert.equal(response.statusCode, failure.statusCode >= 400 ? failure.statusCode : 503);
    assert.equal(response.json().code,
      failure.code && /^[A-Z][A-Z0-9_]{1,80}$/.test(failure.code) ? failure.code : 'CAMPAIGN_UNAVAILABLE');
    assert.doesNotMatch(response.body, new RegExp(secret));
    assert.doesNotMatch(response.body, /Bearer|stack|Provider returned/);
    assert.equal(typeof response.json().error, 'string');
  }
});
