import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { migrateDatabase } from '../src/migrations.js';
import { processGateConversation, resolveConversationIdentity } from '../src/services/conversation-runtime.js';
import { handleAgentInboundMessage } from '../src/services/whatsapp-agent-inbound.js';
import { agentDeliveryEligibility } from '../src/services/whatsapp-agent-delivery.js';

function adapter(pg) {
  const client = handle => ({ query: async (sql, params) => {
    const r = !params && /;\s*\S/.test(sql.trim().replace(/;$/, '')) ? (await handle.exec(sql)).at(-1) : await handle.query(sql, params);
    return { ...r, rowCount: r.rowCount ?? r.affectedRows ?? r.rows.length };
  } });
  return { ...client(pg), transaction: fn => pg.transaction(tx => fn(client(tx))) };
}

test('shared runtime connects inbound acquisition and existing renewal without a provider call', async t => {
  const pg = new PGlite({ extensions: { pgcrypto } }), db = adapter(pg);
  const config = { AI_GROWTH_ENABLED: true, AI_WHATSAPP_ENABLED: false, GLOBAL_PAUSE: false,
    PAYMENT_MODE: 'simulation', PUBLIC_BASE_URL: 'https://gate.example', COOKIE_SECRET: 'synthetic-cookie-secret-with-32-characters' };
  let billingCalls = 0, networkCalls = 0;
  const fetchBefore = globalThis.fetch;
  const billingAutomation = { requestPayment: async input => {
    billingCalls++;
    return { customer_id: input.customer_id, charge_id: randomUUID(), status: 'PENDING',
      checkout_url: 'https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=synthetic-only',
      amount_cents: 1234, plan_name: 'Mensal cadastrado', currency: 'BRL', simulated: true };
  } };
  const execute = input => processGateConversation({ db, config, billingAutomation, input });
  const request = (phone, text, id = randomUUID(), patch = {}) => ({ conversationId: `whatsapp:${phone}`,
    messageId: id, text, identity: { type: 'WHATSAPP', value: phone, provider: 'whatsapp' },
    contentType: 'TEXT', correlationId: randomUUID(), ...patch });
  try {
    globalThis.fetch = async () => { networkCalls++; throw new Error('NETWORK_FORBIDDEN'); };
    await migrateDatabase(db);
    const planId = randomUUID();
    await db.query(`INSERT INTO plans(id,code,name,duration_months,price_cents) VALUES($1,'monthly','Mensal cadastrado',1,1234)`, [planId]);
    await t.test('Core/QR and Cloud share the same persistent lead and preserve duplicate decisions', async () => {
      const phone = '5511988871001';
      const firstInput = request(phone, 'Quero conhecer os planos');
      const first = await execute(firstInput);
      assert.equal(first.outcome, 'GROWTH_QUALIFYING');
      const duplicate = await execute(firstInput);
      assert.equal(duplicate.duplicate, true); assert.equal(duplicate.response_text, first.response_text);
      await execute(request(phone, 'Ana de Teste'));
      const jobs = [];
      const queues = { messages: { add: async (name, data, opts) => { const job = { id: opts.jobId, data, name, opts }; jobs.push(job); return job; } } };
      const message = { id: 'wamid.runtime-device', from: phone, type: 'text', text: 'Smart TV Samsung', timestamp: String(Math.floor(Date.now() / 1000)) };
      const cloud = await handleAgentInboundMessage({ db, queues, config, inbound: message, processConversation: execute });
      assert.equal(cloud.queued, true); assert.equal(jobs.length, 1);
      assert.match(jobs[0].data.text, /Mensal cadastrado/); assert.match(jobs[0].data.text, /12,34/);
      assert.doesNotMatch(jobs[0].data.text, /30,00/);
      assert.equal((await agentDeliveryEligibility({ db, job: jobs[0] })).allowed, true);
      const profile = (await db.query('SELECT * FROM growth_lead_profiles WHERE whatsapp_e164=$1', [phone])).rows;
      assert.equal(profile.length, 1); assert.equal(profile[0].name, 'Ana de Teste'); assert.equal(profile[0].device, 'SMART_TV');
      const selected = await execute(request(phone, 'Quero mensal'));
      assert.equal(selected.outcome, 'GROWTH_QUALIFIED'); assert.match(selected.response_text, /https:\/\/gate.example\/captacao/);
      assert.equal((await db.query('SELECT count(*)::int n FROM customers')).rows[0].n, 0);
      assert.equal((await db.query('SELECT count(*)::int n FROM charges')).rows[0].n, 0); assert.equal(billingCalls, 0);
    });
    await t.test('feature disabled preserves the legacy authoritative plan response and creates no growth profile', async () => {
      const phone = '5511988871002';
      const reply = await processGateConversation({ db, config: { ...config, AI_GROWTH_ENABLED: false }, billingAutomation,
        input: request(phone, 'Quais os valores dos planos?') });
      assert.match(reply.response_text, /Mensal cadastrado/); assert.match(reply.response_text, /12,34/);
      assert.equal((await db.query('SELECT count(*)::int n FROM growth_lead_profiles WHERE whatsapp_e164=$1', [phone])).rows[0].n, 0);
    });
    await t.test('existing customer renewal delegates to the current billing engine and does not act twice', async () => {
      const phone = '5511988871003', customerId = randomUUID(), subscriptionId = randomUUID();
      await db.query("INSERT INTO customers(id,name,whatsapp_e164,status,consent_contact) VALUES($1,'Cliente existente',$2,'active',true)", [customerId, phone]);
      await db.query("INSERT INTO subscriptions(id,customer_id,plan_id,starts_on,expires_on,status) VALUES($1,$2,$3,CURRENT_DATE,CURRENT_DATE+10,'active')", [subscriptionId, customerId, planId]);
      const input = request(phone, 'Quero renovar mensal', 'same-renewal', { planCode: 'monthly' });
      const before = billingCalls;
      const reply = await execute(input);
      assert.equal(reply.customer_id, customerId); assert.equal(reply.proposed_action, 'createPaymentRequest');
      assert.match(reply.response_text, /synthetic-only/); assert.equal(billingCalls, before + 1);
      assert.equal((await execute(input)).duplicate, true); assert.equal(billingCalls, before + 1);
      assert.equal((await db.query('SELECT count(*)::int n FROM growth_lead_profiles WHERE whatsapp_e164=$1', [phone])).rows[0].n, 0);
      assert.equal((await db.query('SELECT count(*)::int n FROM renewal_jobs')).rows[0].n, 0, 'mocked billing never actuates renewal');
    });
    await t.test('a request for a human preserves silence on the next turn', async () => {
      const phone = '5511988871004';
      const reply = await execute(request(phone, 'Quero falar com atendente'));
      assert.equal(reply.outcome, 'HANDOFF_CREATED'); assert.ok(reply.response_facts.handoff_id);
      const next = await execute(request(phone, 'Oi'));
      assert.equal(next.outcome, 'HANDOFF_PENDING'); assert.equal(next.suppress_reply, true);
    });
    await t.test('canonical Brazilian aliases resolve one legacy identity, while conflicts and malformed input disclose no account', async () => {
      const canonical = '5511988871005', older = canonical.slice(0, 4) + canonical.slice(5), first = randomUUID(), second = randomUUID();
      await db.query("INSERT INTO customers(id,name,whatsapp_e164,status) VALUES($1,'Synthetic legacy',$2,'active')", [first, older]);
      const identity = { type: 'WHATSAPP', value: canonical, provider: 'whatsapp' };
      assert.equal((await resolveConversationIdentity(db, identity)).customer_id, first);
      assert.equal((await resolveConversationIdentity(db, { ...identity, value: `+${older}` })).customer_id, first);
      await db.query("INSERT INTO customers(id,name,whatsapp_e164,status) VALUES($1,'Synthetic conflicting alias',$2,'active')", [second, `+${canonical}`]);
      const ambiguous = await resolveConversationIdentity(db, identity);
      assert.equal(ambiguous.status, 'AMBIGUOUS'); assert.equal(ambiguous.customer_id, null);
      assert.equal(ambiguous.candidate_count, 2); assert.equal(ambiguous.name, undefined);
      const third = randomUUID();
      await db.query("INSERT INTO customers(id,name,status) VALUES($1,'Synthetic linked','active')", [third]);
      await db.query(`INSERT INTO customer_identities(customer_id,identity_type,provider,external_id,normalized_value,verified_at)
        VALUES($1,'WHATSAPP','whatsapp',$2,$2,now())`, [third, canonical]);
      assert.equal((await resolveConversationIdentity(db, identity)).status, 'AMBIGUOUS', 'a verified Core link cannot hide another local owner');
      assert.equal((await resolveConversationIdentity(db, { ...identity, value: `number=${canonical}` })).status, 'NOT_FOUND');
      assert.equal((await resolveConversationIdentity(db, { type: 'EMAIL', provider: 'core', value: 'nobody@example.com' })).status, 'NOT_FOUND');
    });
    assert.equal(networkCalls, 0);
  } finally { globalThis.fetch = fetchBefore; await pg.close(); }
});
