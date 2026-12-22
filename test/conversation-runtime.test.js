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

test('growth runtime honors effective pause on Core/QR and preserves withdrawal', async t => {
  const pg = new PGlite({ extensions: { pgcrypto } }), db = adapter(pg);
  const config = { AI_GROWTH_ENABLED: true, AI_WHATSAPP_ENABLED: false, GLOBAL_PAUSE: false,
    PUBLIC_BASE_URL: 'https://gate.example', COOKIE_SECRET: 'synthetic-cookie-secret-with-32-characters' };
  let billingCalls = 0;
  const billingAutomation = { requestPayment: async () => { billingCalls++; throw new Error('FINANCIAL_TOOL_FORBIDDEN'); } };
  const request = (phone, text, extra = {}) => ({ conversationId: `whatsapp:${phone}`, messageId: randomUUID(),
    text, contentType: 'TEXT', identity: { type: 'WHATSAPP', value: phone, provider: 'whatsapp' },
    correlationId: randomUUID(), ...extra });
  const execute = (input, overrides = {}) => processGateConversation({ db, config: { ...config, ...overrides }, billingAutomation, input });
  const pause = value => db.query(`INSERT INTO system_settings(key,value) VALUES('global_pause',$1::jsonb)
    ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`, [JSON.stringify(value)]);
  const count = async table => Number((await db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n);
  const assertPaused = (turn, input, outcome = 'GLOBAL_PAUSE') => {
    assert.equal(turn.contract, 'GateConversationTurn.v1'); assert.equal(turn.handled, true);
    assert.equal(turn.outcome, outcome); assert.equal(turn.suppress_reply, true);
    assert.equal(turn.response_text, ''); assert.equal(turn.correlation_id, input.correlationId);
    assert.deepEqual(turn.response_facts, {}); assert.deepEqual(turn.tool_calls, []);
    assert.equal(turn.customer_id, null); assert.equal(turn.proposed_action, null);
    assert.equal(turn.policy_result, 'DENY'); assert.equal(turn.response_status, 'SAFE_FALLBACK');
  };
  try {
    await migrateDatabase(db);
    const planId = randomUUID();
    await db.query(`INSERT INTO plans(id,code,name,duration_months,price_cents) VALUES($1,'monthly','Mensal atual',1,4321)`, [planId]);
    await pause(true);
    await t.test('database pause prevents acquisition state, agent decisions and financial tools', async () => {
      const input = request('5511988861001', 'Quero conhecer os planos');
      const result = await execute(input); assertPaused(result, input);
      assert.deepEqual(result.tool_calls, []); assert.equal(result.customer_id, null);
      assert.equal(await count('growth_lead_profiles'), 0); assert.equal(await count('leads'), 0);
      assert.equal(await count('agent_decisions'), 0); assert.equal(await count('customers'), 0);
      assert.equal(await count('charges'), 0); assert.equal(billingCalls, 0);
    });
    await t.test('existing customer renewal is also silent before any tool while the new feature is paused', async () => {
      const phone = '5511988861002', customerId = randomUUID();
      await db.query("INSERT INTO customers(id,name,whatsapp_e164,status,consent_contact) VALUES($1,'Synthetic paused',$2,'active',true)", [customerId, phone]);
      await db.query(`INSERT INTO subscriptions(customer_id,plan_id,starts_on,expires_on,status)
        VALUES($1,$2,CURRENT_DATE,CURRENT_DATE+10,'active')`, [customerId, planId]);
      const input = request(phone, 'Quero renovar mensal');
      const result = await execute(input); assertPaused(result, input);
      assert.deepEqual(result.tool_calls, []); assert.equal(await count('agent_decisions'), 0);
      assert.equal(await count('charges'), 0); assert.equal(billingCalls, 0);
    });
    await t.test('SAIR persists every customer phone alias and the lead opt-out without replying or resetting consent', async () => {
      const phone = '5511988861003', older = phone.slice(0,4) + phone.slice(5);
      for (const alias of [`+${phone}`, older]) await db.query(`INSERT INTO customers(name,whatsapp_e164,status,consent_contact)
        VALUES('Synthetic withdrawal',$1,'active',true)`, [alias]);
      const input = request(phone, 'Saír!');
      assertPaused(await execute(input), input);
      const contacts = (await db.query('SELECT consent_contact,opt_out_at FROM customers WHERE whatsapp_e164=ANY($1::text[])', [[`+${phone}`, older]])).rows;
      assert.equal(contacts.length, 2); assert.ok(contacts.every(row => row.consent_contact === false && row.opt_out_at));
      const profile = (await db.query('SELECT * FROM growth_lead_profiles WHERE whatsapp_e164=$1', [phone])).rows[0];
      assert.equal(profile.contact_opt_out, true); assert.equal(profile.stage, 'OPTED_OUT');
      assertPaused(await execute(input), input);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM growth_lead_profiles WHERE whatsapp_e164=$1', [phone])).rows[0].n, 1);
      const greeting = request(phone, 'Oi'); assertPaused(await execute(greeting), greeting);
      assert.equal((await db.query('SELECT contact_opt_out FROM growth_lead_profiles WHERE whatsapp_e164=$1', [phone])).rows[0].contact_opt_out, true);
    });
    await t.test('malformed identity and a document caption cannot withdraw contact from a valid customer', async () => {
      const phone = '5511988861004';
      await db.query("INSERT INTO customers(name,whatsapp_e164,status,consent_contact) VALUES('Synthetic untouched',$1,'active',true)", [phone]);
      const malformed = request(phone, 'SAIR', { identity: { type: 'WHATSAPP', provider: 'whatsapp', value: `number=${phone}` } });
      await assert.rejects(execute(malformed), { code: 'INVALID_OPT_OUT_REQUEST' });
      const document = request(phone, 'SAIR', { contentType: 'DOCUMENT' });
      assertPaused(await execute(document), document);
      const contact = (await db.query('SELECT consent_contact,opt_out_at FROM customers WHERE whatsapp_e164=$1', [phone])).rows[0];
      assert.equal(contact.consent_contact, true); assert.equal(contact.opt_out_at, null);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM growth_lead_profiles WHERE whatsapp_e164=$1', [phone])).rows[0].n, 0);
    });
    await t.test('feature false keeps the legacy Core plan response even with the pause setting present', async () => {
      const response = await execute(request('5511988861005', 'Quais os valores dos planos?'), { AI_GROWTH_ENABLED: false });
      assert.notEqual(response.outcome, 'GLOBAL_PAUSE'); assert.match(response.response_text, /Mensal atual/);
      assert.match(response.response_text, /43,21/);
    });
    await t.test('pause arriving during catalogue lookup suppresses the late reply after processing', async () => {
      await pause(false);
      const phone = '5511988861006';
      const first = await execute(request(phone, 'Quero conhecer os planos'), { GLOBAL_PAUSE: true });
      assert.equal(first.outcome, 'GROWTH_QUALIFYING', 'effective database false overrides environment pause');
      await execute(request(phone, 'Ana Sintetica'));
      const originalQuery = db.query;
      let changed = false;
      db.query = async (sql, params) => {
        const result = await originalQuery(sql, params);
        if (!changed && sql.includes('FROM plans WHERE active = true ORDER BY sort_order')) {
          changed = true;
          await originalQuery("UPDATE system_settings SET value='true'::jsonb WHERE key='global_pause'");
        }
        return result;
      };
      try {
        const input = request(phone, 'Smart TV Samsung'), result = await execute(input);
        assert.equal(changed, true); assertPaused(result, input);
        assert.equal(await count('charges'), 0); assert.equal(billingCalls, 0);
      } finally { db.query = originalQuery; }
    });
    await t.test('unpaused active customer withdrawal is durable, strictly silent and idempotent before any agent tool', async () => {
      await pause(false);
      const phone = '5511988861007', older = phone.slice(0,4) + phone.slice(5), customerId = randomUUID();
      await db.query("INSERT INTO customers(id,name,whatsapp_e164,status,consent_contact) VALUES($1,'Synthetic active withdrawal',$2,'active',true)", [customerId, phone]);
      await db.query("INSERT INTO customers(name,whatsapp_e164,status,consent_contact) VALUES('Synthetic alias withdrawal',$1,'active',true)", [older]);
      await db.query(`INSERT INTO subscriptions(customer_id,plan_id,starts_on,expires_on,status)
        VALUES($1,$2,CURRENT_DATE,CURRENT_DATE+10,'active')`, [customerId, planId]);
      const before = { decisions: await count('agent_decisions'), customers: await count('customers'),
        subscriptions: await count('subscriptions'), charges: await count('charges') };
      const input = request(phone, 'SAIR'), first = await execute(input);
      assertPaused(first, input, 'GROWTH_OPTED_OUT_SILENT'); assert.equal(first.decision_id, null);
      const optedOutAt = (await db.query('SELECT opt_out_at FROM customers WHERE id=$1', [customerId])).rows[0].opt_out_at;
      const contacts = (await db.query('SELECT consent_contact,opt_out_at FROM customers WHERE whatsapp_e164=ANY($1::text[])', [[phone, older]])).rows;
      assert.equal(contacts.length, 2); assert.ok(contacts.every(row => row.consent_contact === false && row.opt_out_at));
      assertPaused(await execute(input), input, 'GROWTH_OPTED_OUT_SILENT');
      assert.equal(+new Date((await db.query('SELECT opt_out_at FROM customers WHERE id=$1', [customerId])).rows[0].opt_out_at), +new Date(optedOutAt));
      const profile = (await db.query('SELECT stage,step,contact_opt_out FROM growth_lead_profiles WHERE whatsapp_e164=$1', [phone])).rows;
      assert.deepEqual(profile, [{ stage: 'OPTED_OUT', step: 'COMPLETE', contact_opt_out: true }]);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM growth_lead_turns t JOIN growth_lead_profiles p ON p.id=t.profile_id WHERE p.whatsapp_e164=$1', [phone])).rows[0].n, 1);
      assert.equal((await db.query('SELECT status FROM leads WHERE id=(SELECT lead_id FROM growth_lead_profiles WHERE whatsapp_e164=$1)', [phone])).rows[0].status, 'opted_out');
      assert.equal(await count('agent_decisions'), before.decisions); assert.equal(await count('customers'), before.customers);
      assert.equal(await count('subscriptions'), before.subscriptions); assert.equal(await count('charges'), before.charges);
      assert.equal(billingCalls, 0);
    });
    await t.test('unpaused missing or malformed identity cannot withdraw another valid contact', async () => {
      await pause(false);
      const phone = '5511988861008';
      await db.query("INSERT INTO customers(name,whatsapp_e164,status,consent_contact) VALUES('Synthetic protected',$1,'active',true)", [phone]);
      for (const identity of [undefined, { type: 'WHATSAPP', provider: 'whatsapp', value: `number=${phone}` },
        { type: 'EMAIL', provider: 'core', value: phone }]) {
        await assert.rejects(execute(request(phone, 'SAIR', { identity })), { code: 'INVALID_OPT_OUT_REQUEST' });
      }
      const before = (await db.query('SELECT consent_contact,opt_out_at FROM customers WHERE whatsapp_e164=$1', [phone])).rows[0];
      assert.equal(before.consent_contact, true); assert.equal(before.opt_out_at, null);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM growth_lead_profiles WHERE whatsapp_e164=$1', [phone])).rows[0].n, 0);
      assert.equal(billingCalls, 0);
      // The shared runtime must not add a new withdrawal path when the feature
      // is disabled; the existing gateway keeps ownership of that behavior.
      await execute(request(phone, 'SAIR'), { AI_GROWTH_ENABLED: false });
      assert.equal((await db.query('SELECT consent_contact FROM customers WHERE whatsapp_e164=$1', [phone])).rows[0].consent_contact, true);
    });
    await t.test('missing or malformed turn identifiers cannot partially revoke contact', async () => {
      await pause(true);
      const phone = '5511988861009';
      await db.query("INSERT INTO customers(name,whatsapp_e164,status,consent_contact) VALUES('Synthetic invalid nonce',$1,'active',true)", [phone]);
      for (const patch of [{ messageId: '' }, { messageId: undefined }, { messageId: 'invalid\nmessage' }, { conversationId: '' }]) {
        await assert.rejects(execute(request(phone, 'SAIR', patch)), { code: 'INVALID_OPT_OUT_REQUEST' });
      }
      const contact = (await db.query('SELECT consent_contact,opt_out_at FROM customers WHERE whatsapp_e164=$1', [phone])).rows[0];
      assert.equal(contact.consent_contact, true); assert.equal(contact.opt_out_at, null);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM growth_lead_profiles WHERE whatsapp_e164=$1', [phone])).rows[0].n, 0);
      assert.equal(billingCalls, 0);
    });
  } finally { await pg.close(); }
});
