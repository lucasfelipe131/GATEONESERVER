import test from 'node:test';
import assert from 'node:assert/strict';
import { automaticProvisioningDecision, createAutomaticProvisioningProofIssuer,
  AUTOMATIC_PROVISIONING_PROOF_MAX_AGE_MS } from '../src/services/automatic-provisioning-policy.js';

const NOW = '2026-12-23T14:00:00.000Z';
const ACTIVATED = '2026-12-23T10:00:00.000Z';
const SHA = 'a'.repeat(40), DIGEST = 'b'.repeat(64);
const id = value => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
// Provider identifiers, route and credit costs are synthetic observations, not
// mappings for a real BitPanel layout. Costs deliberately differ from months.
const PLANS = {
  monthly: [1, 3000, 2, '2027-01-23'], quarterly: [3, 8500, 5, '2027-03-23'],
  semiannual: [6, 15000, 8, '2027-06-23'], annual: [12, 27000, 14, '2027-12-23']
};
function fixture(code = 'monthly') {
  const [months, price, credits, expiry] = PLANS[code];
  const subject = { renewalId: id(1), customerId: id(2), subscriptionId: id(3), paymentId: id(4), chargeId: id(5), username: 'synthetic.new.42' };
  const policy = { enabled: true, provider: 'mercadopago', operation: 'provision', activatedAt: ACTIVATED,
    validatedAt: '2026-12-23T09:50:00.000Z', validUntil: '2026-12-24T10:00:00.000Z',
    validatedSource: 'https://bitpanel.vip/synthetic-preview', validatedSha: SHA, validatedRuntimeDigest: DIGEST,
    tenantId: 'synthetic-tenant-7', owner: 'Gate One Pro Server', packageId: 'synthetic-package-2', tvPackage: 'Pacote sintético',
    connections: 1, maxCreditsPerProvisioning: 20,
    plans: Object.fromEntries(Object.entries(PLANS).map(([key, [durationMonths, priceCents, creditCost]]) => [key,
      { durationMonths, priceCents, creditCost, providerPlan: `synthetic-${key}`, quoteUnit: 'CREDITS', quoteAmount: creditCost }])) };
  const observation = { verified: true, submitted: false, observedAt: '2026-12-23T13:59:40.000Z', sourceUrl: policy.validatedSource,
    subject, runtime: { sha: SHA, digest: DIGEST }, tenant: { id: policy.tenantId, owner: policy.owner },
    package: { id: policy.packageId, label: policy.tvPackage },
    quote: { planCode: code, providerPlan: `synthetic-${code}`, durationMonths: months, connections: 1,
      credits, unit: 'CREDITS', amount: credits, expectedExpiration: expiry },
    balance: { verified: true, availableCredits: 100 },
    binding: { username: 'synthetic.new.42', uniqueReservation: true, providerUsernameAvailable: true, identityReview: false } };
  const input = { now: NOW, policy,
    environment: { globalPause: false, providerMode: 'live', paymentMode: 'live', bitpanelMode: 'live', sha: SHA, runtimeDigest: DIGEST },
    provisioning: { id: id(1), customer_id: id(2), subscription_id: id(3), payment_id: id(4), charge_id: id(5),
      operation: 'provision', charge_stage: 'new_sale', status: 'awaiting_approval', core_status: 'READY', attempts: 0,
      charge_status: 'paid', charge_amount_cents: price, plan_price_cents: price, plan_code: code,
      duration_months: months, requested_extension_months: months, bitpanel_list_id: null, bitpanel_owner: null,
      bitpanel_reference: observation.binding.username, automation_eligible: false, approved_at: null, expected_expiration: expiry },
    customer: { id: id(2), subscription_id: id(3), subscription_customer_id: id(2), status: 'lead', subscription_status: 'pending',
      bitpanel_list_id: null, bitpanel_reference: observation.binding.username, bitpanel_owner: null,
      access_password_encrypted: null, automation_eligible: false, identity_review: false },
    payment: { id: id(4), customer_id: id(2), subscription_id: id(3), charge_id: id(5), provider: 'mercadopago', status: 'CONFIRMED',
      reconciliation_status: 'MATCHED', amount_cents: price, currency: 'BRL', external_payment_id: '778899001',
      confirmed_at: '2026-12-23T11:00:00.000Z', provider_observed_at: '2026-12-23T11:00:01.000Z',
      provider_payload: { date_approved: '2026-12-23T11:00:00.000Z', live_mode: true, status: 'approved' } } };
  const issue = () => createAutomaticProvisioningProofIssuer({ observe: async () => observation, now: () => new Date(input.now) })(subject);
  return { input, observation, issue };
}
async function decide(change = () => {}, code) {
  const f = fixture(code); change(f.input, f.observation);
  f.input.proof = await f.issue();
  return automaticProvisioningDecision(f.input);
}
async function denied(change, code) {
  assert.deepEqual(await decide(change), { allowed: false, requiresApproval: true, code, creditCost: null });
}

test('each paid initial plan needs its own observed cost and returns an exception without human approval timestamps', async () => {
  for (const [code, [, , credits]] of Object.entries(PLANS)) {
    const f = fixture(code); f.input.proof = await f.issue();
    assert.deepEqual(automaticProvisioningDecision(f.input), { allowed: true, requiresApproval: false, code: 'AUTO_PROVISIONING_ALLOWED', creditCost: credits });
    assert.equal(f.input.provisioning.approved_at, null);
  }
  assert.equal((await decide(input => { input.provisioning.status = 'queued'; })).allowed, true);
});

test('a plain declaration, queue/JSON copy or receipt from a different subject cannot authorize creation', async () => {
  const f = fixture();
  for (const proof of [undefined, null, {}, f.observation, { kind: 'AutomaticProvisioningProof.v1' }])
    assert.equal(automaticProvisioningDecision({ ...f.input, proof }).code, 'AUTO_PROVISIONING_PROOF_REQUIRED');
  const proof = await f.issue();
  assert.equal(automaticProvisioningDecision({ ...f.input, proof: JSON.parse(JSON.stringify(proof)) }).code, 'AUTO_PROVISIONING_PROOF_REQUIRED');
  const other = fixture(); other.input.provisioning.id = id(8); other.input.proof = proof;
  assert.equal(automaticProvisioningDecision(other.input).code, 'AUTO_PROVISIONING_BINDING_UNVERIFIED');
});

test('issuing evidence requires a trusted observation callback and a complete read-only result', async () => {
  assert.throws(() => createAutomaticProvisioningProofIssuer(), /AUTO_PROVISIONING_PROOF_ISSUER_REQUIRED/);
  assert.throws(() => createAutomaticProvisioningProofIssuer({ observe: true }), /AUTO_PROVISIONING_PROOF_ISSUER_REQUIRED/);
  for (const patch of [{ verified: false }, { verified: 'true' }, { submitted: true }, { observedAt: NOW.replace('14:00', '14:01') },
    { observedAt: '2026-12-23T13:58:59.999Z' }, { observedAt: '2026-02-30T00:00:00.000Z' },
    { sourceUrl: 'https://bitpanel.vip.attacker.example/preview' }, { sourceUrl: 'https://user:secret@bitpanel.vip/preview' },
    { sourceUrl: 'https://bitpanel.vip/preview?token=secret' }, { sourceUrl: 'http://bitpanel.vip/preview' },
    { runtime: { sha: SHA } }, { subject: {} }, { balance: { verified: false, availableCredits: 100 } },
    { quote: { planCode: 'monthly' } }, { binding: { username: 'synthetic.new.42' } }]) {
    const f = fixture(); Object.assign(f.observation, patch);
    await assert.rejects(f.issue(), { code: 'AUTO_PROVISIONING_PROOF_INVALID' });
  }
  const issue = createAutomaticProvisioningProofIssuer({ observe: async () => { throw Error('private-provider-password'); } });
  await assert.rejects(issue(), error => error.message === 'AUTO_PROVISIONING_PROOF_INVALID' && !error.message.includes('private-provider-password'));
});

test('receipt authority cannot be extended by changing the original provider result', async () => {
  const f = fixture(); f.input.proof = await f.issue();
  f.observation.balance.availableCredits = 0;
  f.observation.binding.providerUsernameAvailable = false;
  f.observation.tenant.owner = 'Outro revendedor';
  assert.equal(automaticProvisioningDecision(f.input).allowed, true);
  assert.throws(() => { f.input.proof.kind = 'changed'; }, TypeError);
});

test('proof expires after 60 seconds and cannot be used before its observation or activation', async () => {
  assert.equal(AUTOMATIC_PROVISIONING_PROOF_MAX_AGE_MS, 60_000);
  const f = fixture(); f.input.proof = await f.issue();
  f.input.now = '2026-12-23T14:00:40.000Z'; assert.equal(automaticProvisioningDecision(f.input).allowed, true);
  f.input.now = '2026-12-23T14:00:40.001Z'; assert.equal(automaticProvisioningDecision(f.input).code, 'AUTO_PROVISIONING_PROOF_STALE');
  f.input.now = '2026-12-23T13:59:39.999Z'; assert.equal(automaticProvisioningDecision(f.input).code, 'AUTO_PROVISIONING_PROOF_STALE');
});

test('a policy must be explicitly enabled, operation-specific, time-bounded and tied to the running code/configuration', async () => {
  assert.equal(automaticProvisioningDecision().code, 'AUTO_PROVISIONING_DISABLED');
  for (const enabled of [false, 'true', 1, undefined]) await denied(input => { input.policy.enabled = enabled; }, 'AUTO_PROVISIONING_DISABLED');
  for (const patch of [{ operation: 'renew' }, { provider: 'fake' }, { validatedSha: '' }, { validatedRuntimeDigest: '' },
    { validUntil: undefined }, { validatedAt: '2026-12-23T10:01:00.000Z' }, { owner: 'Outro revendedor' },
    { connections: 0 }, { connections: 11 }, { maxCreditsPerProvisioning: 0 }, { validatedSource: 'https://attacker.example/' }])
    await denied(input => { Object.assign(input.policy, patch); }, 'AUTO_PROVISIONING_POLICY_INVALID');
  await denied(input => { input.policy.validUntil = NOW; }, 'AUTO_PROVISIONING_POLICY_EXPIRED');
  for (const patch of [{ sha: 'c'.repeat(40) }, { runtimeDigest: 'd'.repeat(64) }])
    await denied(input => { Object.assign(input.environment, patch); }, 'AUTO_PROVISIONING_RUNTIME_CHANGED');
  for (const patch of [{ sha: 'c'.repeat(40) }, { digest: 'd'.repeat(64) }])
    await denied((_input, observation) => { Object.assign(observation.runtime, patch); }, 'AUTO_PROVISIONING_RUNTIME_CHANGED');
});

test('paused, missing or simulated runtime never receives an automatic creation exception', async () => {
  for (const pause of [true, undefined, 'false']) await denied(input => { input.environment.globalPause = pause; }, 'AUTO_PROVISIONING_PAUSED');
  for (const key of ['providerMode', 'paymentMode', 'bitpanelMode'])
    for (const value of [undefined, 'simulation', 'disabled', 'fake-only'])
      await denied(input => { input.environment[key] = value; }, 'AUTO_PROVISIONING_LIVE_MODE_REQUIRED');
});

test('existing access, an old account, identity review or another operation is not initial provisioning', async () => {
  for (const patch of [{ operation: 'renew' }, { charge_stage: 'manual' }, { bitpanel_list_id: '831' }, { bitpanel_list_id: undefined }])
    await denied(input => { Object.assign(input.provisioning, patch); }, 'AUTO_PROVISIONING_NOT_INITIAL_SALE');
  for (const patch of [{ status: 'active' }, { subscription_status: 'active' }, { automation_eligible: true },
    { bitpanel_owner: 'Gate One Pro Server' }, { access_password_encrypted: 'existing-ciphertext' }, { identity_review: true }])
    await denied(input => { Object.assign(input.customer, patch); }, 'AUTO_PROVISIONING_CUSTOMER_INELIGIBLE');
});

test('every local identifier must bind the same customer, pending subscription, charge and payment', async () => {
  for (const key of ['customer_id', 'subscription_id', 'payment_id', 'charge_id'])
    await denied(input => { input.provisioning[key] = id(99); }, 'AUTO_PROVISIONING_SUBJECT_MISMATCH');
  await denied(input => { input.provisioning.id = id(99); }, 'AUTO_PROVISIONING_BINDING_UNVERIFIED');
  for (const key of ['id', 'customer_id', 'subscription_id', 'charge_id'])
    await denied(input => { input.payment[key] = id(99); }, 'AUTO_PROVISIONING_SUBJECT_MISMATCH');
  for (const patch of [{ id: id(99) }, { subscription_id: id(99) }, { subscription_customer_id: id(99) }, { bitpanel_reference: 'someone.else' }])
    await denied(input => { Object.assign(input.customer, patch); }, 'AUTO_PROVISIONING_SUBJECT_MISMATCH');
  for (const key of ['renewalId', 'customerId', 'subscriptionId', 'paymentId', 'chargeId'])
    await denied((_input, observation) => { observation.subject[key] = id(99); }, 'AUTO_PROVISIONING_BINDING_UNVERIFIED');
});

test('an attempted, running, reviewed, completed or manually approved operation is never claimed automatically', async () => {
  for (const patch of [{ attempts: 1 }, { attempts: '0' }, { completed_at: NOW }, { processing_at: NOW },
    { after_expiry: '2027-01-23' }, { duplicate: true }])
    await denied(input => { Object.assign(input.provisioning, patch); }, 'AUTO_PROVISIONING_ALREADY_ATTEMPTED');
  for (const patch of [{ status: 'running' }, { status: 'manual_review' }, { core_status: 'VERIFYING' },
    { core_status: 'WAITING_PAYMENT' }, { charge_status: 'approved' }, { approved_at: ACTIVATED }])
    await denied(input => { Object.assign(input.provisioning, patch); }, 'AUTO_PROVISIONING_STATE_BLOCKED');
});

test('screenshots, administrative marks, unobserved payments, refunds and simulated provider data do not authorize access', async () => {
  for (const patch of [{ provider: 'fake' }, { status: 'PENDING' }, { status: 'REFUNDED' }, { reconciliation_status: 'REQUIRES_REVIEW' },
    { source: 'WHATSAPP' }, { source: 'ADMIN' }, { source: 'CUSTOMER_PROOF' }, { review_reason: 'mismatch' }, { currency: 'USD' },
    { external_payment_id: 'SIM-123' }, { simulated: true }, { live_mode: false }, { provider_verified: false },
    { provider_observed_at: null }, { confirmed_at: null }, { confirmed_at: '2026-12-23T14:00:01.000Z' }])
    await denied(input => { Object.assign(input.payment, patch); }, 'AUTO_PROVISIONING_PAYMENT_UNVERIFIED');
  for (const patch of [{ live_mode: false }, { live_mode: undefined }, { status: 'pending' }, { simulated: true },
    { date_approved: null }, { date_approved: '2026-12-23T11:00:02.000Z' }])
    await denied(input => { Object.assign(input.payment.provider_payload, patch); }, 'AUTO_PROVISIONING_PAYMENT_UNVERIFIED');
});

test('activation excludes historical payments without backdating human approval', async () => {
  for (const key of ['confirmed_at', 'provider_observed_at']) {
    const f = fixture(); f.input.payment[key] = '2026-12-23T09:59:59.999Z';
    f.input.payment.provider_payload.date_approved = '2026-12-23T09:59:59.999Z';
    f.input.proof = await f.issue(); assert.equal(automaticProvisioningDecision(f.input).code, 'AUTO_PROVISIONING_PAYMENT_BEFORE_ACTIVATION');
  }
  await denied(input => { input.payment.provider_payload.date_approved = '2026-12-23T09:59:59.999Z'; }, 'AUTO_PROVISIONING_PAYMENT_BEFORE_ACTIVATION');
  const f = fixture(); f.input.payment.confirmed_at = ACTIVATED; f.input.payment.provider_observed_at = ACTIVATED;
  f.input.payment.provider_payload.date_approved = ACTIVATED; f.input.proof = await f.issue();
  assert.equal(automaticProvisioningDecision(f.input).allowed, true); assert.equal(f.input.provisioning.approved_at, null);
});

test('official ISO provider timestamps accept real timezone offsets and reject invalid calendar/time values', async () => {
  const f = fixture();
  f.input.payment.provider_payload.date_approved = '2026-12-23T07:00:00.000-04:00';
  f.input.payment.confirmed_at = new Date('2026-12-23T11:00:00Z');
  f.input.payment.provider_observed_at = '2026-12-23T08:00:01-03:00';
  f.input.proof = await f.issue(); assert.equal(automaticProvisioningDecision(f.input).allowed, true);
  for (const value of ['2026-02-30T11:00:00.000Z', '2026-12-23T24:00:00.000Z', '2026-12-23T11:60:00.000Z',
    '2026-12-23T11:00:60.000Z', '2026-12-23 11:00:00', '2026-12-23T11:00:00.000+14:01'])
    await denied(input => { input.payment.provider_payload.date_approved = value; }, 'AUTO_PROVISIONING_PAYMENT_UNVERIFIED');
});

test('catalog price, duration and credits must match the proved mapping rather than the plan name', async () => {
  await denied(input => { input.provisioning.plan_code = 'unknown'; }, 'AUTO_PROVISIONING_PLAN_MISMATCH');
  for (const key of ['duration_months', 'requested_extension_months'])
    await denied(input => { input.provisioning[key] = 3; }, 'AUTO_PROVISIONING_PLAN_MISMATCH');
  for (const patch of [{ creditCost: 0 }, { creditCost: '2' }, { providerPlan: '' }, { quoteUnit: 'USD' }, { quoteAmount: 0 }])
    await denied(input => { Object.assign(input.policy.plans.monthly, patch); }, 'AUTO_PROVISIONING_MAPPING_REQUIRED');
  await denied(input => { input.policy.plans.monthly.creditCost = 21; }, 'AUTO_PROVISIONING_CREDIT_LIMIT');
  for (const key of ['charge_amount_cents', 'plan_price_cents'])
    await denied(input => { input.provisioning[key] = 2999; }, 'AUTO_PROVISIONING_PRICE_MISMATCH');
  await denied(input => { input.payment.amount_cents = 2999; }, 'AUTO_PROVISIONING_PRICE_MISMATCH');
});

test('a quote from another tenant, owner, package, screen count or provider plan fails closed', async () => {
  for (const patch of [{ id: 'other-tenant' }, { owner: 'Outro revendedor' }])
    await denied((_input, observation) => { Object.assign(observation.tenant, patch); }, 'AUTO_PROVISIONING_TENANT_MISMATCH');
  for (const patch of [{ id: 'other-package' }, { label: 'Outro pacote' }])
    await denied((_input, observation) => { Object.assign(observation.package, patch); }, 'AUTO_PROVISIONING_PACKAGE_MISMATCH');
  for (const patch of [{ planCode: 'quarterly' }, { providerPlan: 'different-plan' }, { durationMonths: 3 },
    { connections: 2 }, { credits: 3 }, { amount: 3 }, { unit: 'BRL' }])
    await denied((_input, observation) => { Object.assign(observation.quote, patch); }, 'AUTO_PROVISIONING_QUOTE_MISMATCH');
});

test('a previously existing username, ambiguous reservation, identity review or insufficient balance blocks creation', async () => {
  const wrongUsername = fixture(); wrongUsername.observation.binding.username = 'other.name';
  await assert.rejects(wrongUsername.issue(), { code: 'AUTO_PROVISIONING_PROOF_INVALID' });
  for (const patch of [{ uniqueReservation: false }, { providerUsernameAvailable: false }, { identityReview: true }])
    await denied((_input, observation) => { Object.assign(observation.binding, patch); }, 'AUTO_PROVISIONING_BINDING_UNVERIFIED');
  await denied((_input, observation) => { observation.balance.availableCredits = 1; }, 'AUTO_PROVISIONING_INSUFFICIENT_CREDITS');
  assert.equal((await decide((_input, observation) => { observation.balance.availableCredits = 2; })).allowed, true);
});

test('provider BRL quotes are compared in cents and are never inferred from the retail price or duration', async () => {
  const f = fixture(); Object.assign(f.input.policy.plans.monthly, { quoteUnit: 'BRL', quoteAmount: 730 });
  Object.assign(f.observation.quote, { unit: 'BRL', amount: 730 }); f.input.proof = await f.issue();
  assert.equal(automaticProvisioningDecision(f.input).allowed, true);
  f.input.policy.plans.monthly.quoteAmount = 3000;
  assert.equal(automaticProvisioningDecision(f.input).code, 'AUTO_PROVISIONING_QUOTE_MISMATCH');
});

test('the new-access validity must match the business calendar and observed provider preview', async () => {
  await denied(input => { input.provisioning.expected_expiration = '2027-01-22'; }, 'AUTO_PROVISIONING_EXPIRATION_MISMATCH');
  await denied((_input, observation) => { observation.quote.expectedExpiration = '2027-01-22'; }, 'AUTO_PROVISIONING_EXPIRATION_MISMATCH');
  const f = fixture(); f.input.now = '2027-01-01T01:00:00.000Z';
  Object.assign(f.input.policy, { activatedAt: '2026-12-31T10:00:00.000Z', validatedAt: '2026-12-31T09:50:00.000Z', validUntil: '2027-01-02T00:00:00.000Z' });
  f.input.payment.confirmed_at = '2026-12-31T11:00:00.000Z'; f.input.payment.provider_observed_at = '2026-12-31T11:00:01.000Z';
  f.input.payment.provider_payload.date_approved = '2026-12-31T11:00:00.000Z';
  f.observation.observedAt = '2027-01-01T00:59:40.000Z'; f.input.provisioning.expected_expiration = '2027-01-31';
  f.observation.quote.expectedExpiration = '2027-01-31'; f.input.proof = await f.issue();
  assert.equal(automaticProvisioningDecision(f.input).allowed, true, 'UTC New Year is still December31 in São Paulo');
});

test('decisions do not mutate input, perform I/O, expose evidence or return stored credentials', async () => {
  const originalFetch = globalThis.fetch; let calls = 0;
  globalThis.fetch = async () => { calls++; throw Error('NO_EXTERNAL_IO'); };
  try {
    const f = fixture(); f.observation.password = 'private-provider-password'; f.input.payment.provider_payload.token = 'private-payment-token';
    f.input.proof = await f.issue(); const before = JSON.stringify(f.input);
    const result = automaticProvisioningDecision(f.input);
    assert.equal(result.allowed, true); assert.equal(JSON.stringify(f.input), before); assert.equal(calls, 0);
    assert.deepEqual(Object.keys(result), ['allowed', 'requiresApproval', 'code', 'creditCost']);
    assert.doesNotMatch(JSON.stringify(result), /private-|synthetic-tenant|package/);
    assert.deepEqual(JSON.parse(JSON.stringify(f.input.proof)), { kind: 'AutomaticProvisioningProof.v1' });
  } finally { globalThis.fetch = originalFetch; }
});
