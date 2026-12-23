import { expirationForPlan } from '../core/renewal-orchestrator.js';
import { dateOnlyInTimezone } from '../domain/billing.js';

const PLAN_MONTHS = Object.freeze({ monthly: 1, quarterly: 3, semiannual: 6, annual: 12 });
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const receipts = new WeakMap();
const approvedSources = new Set(['PROVIDER_API', 'PROVIDER_RECONCILIATION', 'RECONCILIATION', 'WEBHOOK']);
export const AUTOMATIC_PROVISIONING_PROOF_MAX_AGE_MS = 60_000;
const denied = code => Object.freeze({ allowed: false, requiresApproval: true, code, creditCost: null });
const positive = value => Number.isSafeInteger(value) && value > 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const uuid = value => typeof value === 'string' && UUID.test(value);
const sameId = (left, right) => uuid(left) && uuid(right) && left.toLowerCase() === right.toLowerCase();
const subjectKeys = ['renewalId', 'customerId', 'subscriptionId', 'paymentId', 'chargeId'];
const sha = value => typeof value === 'string' && SHA.test(value);
const digest = value => typeof value === 'string' && DIGEST.test(value);
const clean = (value, max = 200) => typeof value === 'string' && value.trim() === value && value.length > 0 &&
  value.length <= max && !/[\r\n\x00-\x1f<>]|https?:\/\//i.test(value);
const ownerKey = value => typeof value === 'string'
  ? value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '') : '';
const gateOwner = value => ['gateoneproserver', 'gateoneserver'].includes(ownerKey(value));

function instant(value) {
  if (value instanceof Date) return Number.isFinite(+value) ? new Date(+value) : null;
  if (typeof value !== 'string') return null;
  const match = value.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-](\d{2}):(\d{2}))$/);
  if (!match || !dateOnly(match[1]) || Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59 ||
      match[5] !== 'Z' && (Number(match[6]) > 14 || Number(match[7]) > 59 || Number(match[6]) === 14 && Number(match[7]) !== 0)) return null;
  const parsed = new Date(value);
  return Number.isFinite(+parsed) ? parsed : null;
}

function dateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T12:00:00.000Z`);
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === value;
}

function source(value) {
  if (typeof value !== 'string' || value.length > 300 || /[\s\x00-\x1f\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && ['bitpanel.vip', 'www.bitpanel.vip'].includes(url.hostname) &&
      !url.username && !url.password && !url.port && !url.search && !url.hash;
  } catch { return false; }
}

function proofRecord(observation, now) {
  const observed = instant(observation?.observedAt);
  if (!record(observation) || observation.verified !== true || observation.submitted !== false || !observed ||
      !now || +observed > +now || +now - +observed > AUTOMATIC_PROVISIONING_PROOF_MAX_AGE_MS ||
      !source(observation.sourceUrl)) return null;
  const { subject, runtime, tenant, package: selectedPackage, quote, balance, binding } = observation;
  if (![subject, runtime, tenant, selectedPackage, quote, balance, binding].every(record) ||
      !['renewalId', 'customerId', 'subscriptionId', 'paymentId', 'chargeId'].every(key => uuid(subject[key])) ||
      !sha(runtime.sha) || !digest(runtime.digest) ||
      !clean(tenant.id, 120) || !clean(tenant.owner) || !clean(selectedPackage.id, 120) || !clean(selectedPackage.label) ||
      typeof quote.planCode !== 'string' || !Object.hasOwn(PLAN_MONTHS, quote.planCode) || !clean(quote.providerPlan) || !positive(quote.durationMonths) ||
      !positive(quote.connections) || !positive(quote.credits) || !positive(quote.amount) ||
      !['CREDITS', 'BRL'].includes(quote.unit) || !dateOnly(quote.expectedExpiration) ||
      balance.verified !== true || !Number.isSafeInteger(balance.availableCredits) || balance.availableCredits < 0 ||
      !clean(binding.username, 120) || typeof binding.uniqueReservation !== 'boolean' ||
      typeof binding.providerUsernameAvailable !== 'boolean' || typeof binding.identityReview !== 'boolean') return null;
  // Retain only non-secret evidence fields and copy them before issuing the
  // opaque receipt. Later mutations or JSON copies cannot alter its authority.
  return Object.freeze({ observedAt: observed.toISOString(), sourceUrl: observation.sourceUrl,
    subject: Object.freeze(Object.fromEntries(['renewalId', 'customerId', 'subscriptionId', 'paymentId', 'chargeId'].map(key => [key, subject[key]]))),
    runtime: Object.freeze({ sha: runtime.sha, digest: runtime.digest }),
    tenant: Object.freeze({ id: tenant.id, owner: tenant.owner }),
    package: Object.freeze({ id: selectedPackage.id, label: selectedPackage.label }),
    quote: Object.freeze(Object.fromEntries(['planCode', 'providerPlan', 'durationMonths', 'connections', 'credits', 'unit', 'amount', 'expectedExpiration']
      .map(key => [key, quote[key]]))),
    balance: Object.freeze({ verified: true, availableCredits: balance.availableCredits }),
    binding: Object.freeze({ username: binding.username, uniqueReservation: binding.uniqueReservation,
      providerUsernameAvailable: binding.providerUsernameAvailable, identityReview: binding.identityReview }) });
}

/**
 * Server-private adapter/runner boundary. `observe` must perform authoritative
 * local-reservation checks and a read-only provider preview; it must never be
 * supplied by a request, model, conversation, persisted JSON or queue message.
 * This helper does not authenticate BitPanel or invent a quote. The caller must
 * implement and validate the real adapter before issuing any production proof.
 */
export function createAutomaticProvisioningProofIssuer({ observe, now = () => new Date() } = {}) {
  if (typeof observe !== 'function' || typeof now !== 'function') throw new TypeError('AUTO_PROVISIONING_PROOF_ISSUER_REQUIRED');
  return async function issue(subject) {
    let evidence;
    try {
      if (!record(subject) || !subjectKeys.every(key => uuid(subject[key])) || !clean(subject.username, 120))
        throw new Error('AUTO_PROVISIONING_PROOF_INVALID');
      const requested = Object.freeze(Object.fromEntries([...subjectKeys, 'username'].map(key => [key, subject[key]])));
      evidence = proofRecord(await observe(requested), instant(now()));
      if (!evidence || !subjectKeys.every(key => sameId(evidence.subject[key], requested[key])) ||
          evidence.binding.username !== requested.username) throw new Error('AUTO_PROVISIONING_PROOF_INVALID');
    }
    catch { throw Object.assign(new Error('AUTO_PROVISIONING_PROOF_INVALID'), { code: 'AUTO_PROVISIONING_PROOF_INVALID' }); }
    if (!evidence) throw Object.assign(new Error('AUTO_PROVISIONING_PROOF_INVALID'), { code: 'AUTO_PROVISIONING_PROOF_INVALID' });
    const receipt = Object.freeze({ kind: 'AutomaticProvisioningProof.v1' });
    receipts.set(receipt, evidence);
    return receipt;
  };
}

/**
 * Authorize only an unattempted initial-access claim. All inputs except the
 * opaque proof must come from locked settings/current database rows. This pure
 * decision is not an execution lease: existing claim/submit/completion guards
 * must still reserve once, recheck payment and quote, verify the resulting
 * username/list/owner/expiration, and persist credentials only after success.
 */
export function automaticProvisioningDecision({ policy, provisioning, payment, customer, environment, proof, now = new Date() } = {}) {
  if (policy?.enabled !== true) return denied('AUTO_PROVISIONING_DISABLED');
  const current = instant(now), activated = instant(policy.activatedAt), validated = instant(policy.validatedAt), until = instant(policy.validUntil);
  if (!current || !activated || !validated || !until || +validated > +activated || +activated > +current ||
      +until <= +activated || policy.provider !== 'mercadopago' || policy.operation !== 'provision' ||
      !source(policy.validatedSource) || !sha(policy.validatedSha) || !digest(policy.validatedRuntimeDigest) ||
      !clean(policy.tenantId, 120) || !gateOwner(policy.owner) || !clean(policy.packageId, 120) || !clean(policy.tvPackage) ||
      !positive(policy.connections) || policy.connections > 10 || !positive(policy.maxCreditsPerProvisioning))
    return denied('AUTO_PROVISIONING_POLICY_INVALID');
  if (+until <= +current) return denied('AUTO_PROVISIONING_POLICY_EXPIRED');
  if (!record(environment) || environment.globalPause !== false) return denied('AUTO_PROVISIONING_PAUSED');
  if (environment.providerMode !== 'live' || environment.paymentMode !== 'live' || environment.bitpanelMode !== 'live')
    return denied('AUTO_PROVISIONING_LIVE_MODE_REQUIRED');
  if (environment.sha !== policy.validatedSha || environment.runtimeDigest !== policy.validatedRuntimeDigest)
    return denied('AUTO_PROVISIONING_RUNTIME_CHANGED');

  if (!record(provisioning) || !record(payment) || !record(customer)) return denied('AUTO_PROVISIONING_SUBJECT_MISMATCH');
  if (provisioning.operation !== 'provision' || provisioning.charge_stage !== 'new_sale' ||
      provisioning.bitpanel_list_id !== null || customer.bitpanel_list_id !== null)
    return denied('AUTO_PROVISIONING_NOT_INITIAL_SALE');
  if (customer.status !== 'lead' || customer.subscription_status !== 'pending' || customer.automation_eligible !== false ||
      provisioning.automation_eligible !== false || customer.bitpanel_owner !== null || provisioning.bitpanel_owner !== null ||
      customer.access_password_encrypted !== null || customer.identity_review !== false)
    return denied('AUTO_PROVISIONING_CUSTOMER_INELIGIBLE');
  if (!uuid(provisioning.id) || !sameId(provisioning.customer_id, customer.id) || !sameId(payment.customer_id, customer.id) ||
      !sameId(provisioning.subscription_id, customer.subscription_id) || !sameId(payment.subscription_id, provisioning.subscription_id) ||
      !sameId(customer.subscription_customer_id, customer.id) || !sameId(provisioning.payment_id, payment.id) ||
      !sameId(provisioning.charge_id, payment.charge_id) || !clean(provisioning.bitpanel_reference, 120) ||
      customer.bitpanel_reference !== provisioning.bitpanel_reference)
    return denied('AUTO_PROVISIONING_SUBJECT_MISMATCH');
  if (provisioning.attempts !== 0 || provisioning.completed_at || provisioning.processing_at || provisioning.after_expiry || provisioning.duplicate === true)
    return denied('AUTO_PROVISIONING_ALREADY_ATTEMPTED');
  if (!['awaiting_approval', 'queued'].includes(provisioning.status) || provisioning.core_status !== 'READY' ||
      provisioning.charge_status !== 'paid' || provisioning.approved_at != null)
    return denied('AUTO_PROVISIONING_STATE_BLOCKED');

  const confirmed = instant(payment.confirmed_at), observed = instant(payment.provider_observed_at), approved = instant(payment.provider_payload?.date_approved);
  if (payment.provider !== 'mercadopago' || payment.status !== 'CONFIRMED' || payment.currency !== 'BRL' ||
      payment.reconciliation_status !== 'MATCHED' || payment.review_reason || !/^\d{1,32}$/.test(String(payment.external_payment_id || '')) ||
      !confirmed || !observed || !approved || [confirmed, observed, approved].some(value => +value > +current) ||
      +approved > +confirmed || +approved > +observed || payment.simulated === true || payment.live_mode === false ||
      payment.provider_verified === false || payment.provider_payload?.simulated === true || payment.provider_payload?.live_mode !== true ||
      payment.provider_payload?.status !== 'approved' || payment.source !== undefined && !approvedSources.has(payment.source))
    return denied('AUTO_PROVISIONING_PAYMENT_UNVERIFIED');
  if ([confirmed, observed, approved].some(value => +value < +activated)) return denied('AUTO_PROVISIONING_PAYMENT_BEFORE_ACTIVATION');

  const code = provisioning.plan_code;
  if (typeof code !== 'string' || !Object.hasOwn(PLAN_MONTHS, code)) return denied('AUTO_PROVISIONING_PLAN_MISMATCH');
  const mapping = policy.plans?.[code];
  if (!record(mapping) || !positive(mapping.durationMonths) || !positive(mapping.priceCents) || !positive(mapping.creditCost) ||
      !clean(mapping.providerPlan) || !['CREDITS', 'BRL'].includes(mapping.quoteUnit) || !positive(mapping.quoteAmount))
    return denied('AUTO_PROVISIONING_MAPPING_REQUIRED');
  if (mapping.durationMonths !== PLAN_MONTHS[code] || provisioning.duration_months !== mapping.durationMonths ||
      provisioning.requested_extension_months !== mapping.durationMonths) return denied('AUTO_PROVISIONING_PLAN_MISMATCH');
  if (mapping.creditCost > policy.maxCreditsPerProvisioning) return denied('AUTO_PROVISIONING_CREDIT_LIMIT');
  if (!positive(payment.amount_cents) || payment.amount_cents !== mapping.priceCents ||
      provisioning.charge_amount_cents !== mapping.priceCents || provisioning.plan_price_cents !== mapping.priceCents)
    return denied('AUTO_PROVISIONING_PRICE_MISMATCH');
  const expectedExpiration = expirationForPlan(dateOnlyInTimezone(current, 'America/Sao_Paulo'), { durationMonths: mapping.durationMonths });
  if (provisioning.expected_expiration !== expectedExpiration) return denied('AUTO_PROVISIONING_EXPIRATION_MISMATCH');

  const evidence = record(proof) ? receipts.get(proof) : null;
  if (!evidence) return denied('AUTO_PROVISIONING_PROOF_REQUIRED');
  const age = +current - +instant(evidence.observedAt);
  if (age < 0 || age > AUTOMATIC_PROVISIONING_PROOF_MAX_AGE_MS || +instant(evidence.observedAt) < +activated)
    return denied('AUTO_PROVISIONING_PROOF_STALE');
  if (evidence.runtime.sha !== environment.sha || evidence.runtime.digest !== environment.runtimeDigest || evidence.sourceUrl !== policy.validatedSource)
    return denied('AUTO_PROVISIONING_RUNTIME_CHANGED');
  const ids = { renewalId: provisioning.id, customerId: customer.id, subscriptionId: provisioning.subscription_id,
    paymentId: payment.id, chargeId: provisioning.charge_id };
  if (!Object.keys(ids).every(key => sameId(evidence.subject[key], ids[key])) ||
      evidence.binding.username !== provisioning.bitpanel_reference || evidence.binding.uniqueReservation !== true ||
      evidence.binding.providerUsernameAvailable !== true || evidence.binding.identityReview !== false)
    return denied('AUTO_PROVISIONING_BINDING_UNVERIFIED');
  if (evidence.tenant.id !== policy.tenantId || !gateOwner(evidence.tenant.owner) || ownerKey(evidence.tenant.owner) !== ownerKey(policy.owner))
    return denied('AUTO_PROVISIONING_TENANT_MISMATCH');
  if (evidence.package.id !== policy.packageId || evidence.package.label !== policy.tvPackage)
    return denied('AUTO_PROVISIONING_PACKAGE_MISMATCH');
  const quote = evidence.quote;
  if (quote.planCode !== code || quote.providerPlan !== mapping.providerPlan || quote.durationMonths !== mapping.durationMonths ||
      quote.connections !== policy.connections || quote.credits !== mapping.creditCost || quote.unit !== mapping.quoteUnit ||
      quote.amount !== mapping.quoteAmount || quote.unit === 'CREDITS' && quote.amount !== quote.credits)
    return denied('AUTO_PROVISIONING_QUOTE_MISMATCH');
  if (quote.expectedExpiration !== expectedExpiration) return denied('AUTO_PROVISIONING_EXPIRATION_MISMATCH');
  if (evidence.balance.availableCredits < quote.credits) return denied('AUTO_PROVISIONING_INSUFFICIENT_CREDITS');
  return Object.freeze({ allowed: true, requiresApproval: false, code: 'AUTO_PROVISIONING_ALLOWED', creditCost: mapping.creditCost });
}
