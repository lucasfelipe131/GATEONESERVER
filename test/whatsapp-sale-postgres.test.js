import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { migrateDatabase } from '../src/migrations.js';
import { registerQrInbound } from '../src/services/customer-memory.js';
import { LiveBillingAutomation } from '../src/services/live-billing.js';
import { WhatsAppSale } from '../src/services/whatsapp-sale.js';
import { assertPublicLeadIsNew } from '../src/public-catalog-routes.js';
import { markPaymentApproved } from '../src/services/billing.js';
import { claimRenewalExecution } from '../src/services/renewal-execution.js';

const plans = [ ['monthly','Mensal',1,3000], ['quarterly','Trimestral',3,8500],
  ['semiannual','Semestral',6,15000], ['annual','Anual',12,27000] ];

test('an authenticated WhatsApp lead can review and confirm one initial order without weakening public intake or provisioning approval', async t => {
  const pg = new PGlite({ extensions: { pgcrypto } });
  const adapter = handle => ({ query: async (sql, params) => {
    const result = !params && /;\s*\S/.test(sql.trim().replace(/;$/, '')) ? (await handle.exec(sql)).at(-1) : await handle.query(sql, params);
    return { ...result, rowCount: result.rowCount ?? result.affectedRows ?? result.rows.length };
  } });
  const db = { ...adapter(pg), transaction: fn => pg.transaction(tx => fn(adapter(tx))) };
  let number = 1, posts = 0, recoveries = 0, network = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { network++; throw Error('NO_NETWORK_IN_WHATSAPP_SALE_TEST'); };
  const setting = (key, value) => db.query("INSERT INTO system_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, JSON.stringify(value)]);
  let clock = new Date();
  const billingAutomation = new LiveBillingAutomation({ db, assertEnabled: async () => {
    const settings = Object.fromEntries((await db.query("SELECT key,value FROM system_settings WHERE key IN ('global_pause','payment_mode')")).rows.map(row => [row.key,row.value]));
    if (settings.global_pause || settings.payment_mode !== 'live') throw Error('LIVE_BILLING_PAUSED_OR_UNAVAILABLE');
  }, createCheckout: async charge => {
    posts++;
    const pending = (await db.query('SELECT status FROM payments WHERE charge_id=$1', [charge.id])).rows[0];
    assert.equal(pending.status, 'PENDING', 'ledger commits before the provider mutation');
    return { id: `synthetic-pref-${charge.id}`, checkoutUrl: `https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=${charge.id}`, simulated: false };
  }, recoverCheckout: async charge => {
    recoveries++;
    return { id: `synthetic-pref-${charge.id}`, checkoutUrl: `https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=${charge.id}`, simulated: false };
  } });
  const sales = new WhatsAppSale({ db, billingAutomation, now: () => clock });
  const fresh = async () => {
    const phone = `551199999${String(number++).padStart(4,'0')}`;
    await registerQrInbound(db, { phone, text: 'Oi', providerId: randomUUID() });
    const customer = (await db.query('SELECT * FROM customers WHERE whatsapp_e164=$1', [phone])).rows[0];
    return { phone, customer, turn: (text, messageId = randomUUID(), extra = {}) => sales.handle({ phone, text, messageId, ...extra }) };
  };
  const counts = customerId => db.query(`SELECT
    (SELECT count(*)::int FROM subscriptions WHERE customer_id=$1) subscriptions,
    (SELECT count(*)::int FROM payments WHERE customer_id=$1) payments,
    (SELECT count(*)::int FROM charges ch JOIN subscriptions s ON s.id=ch.subscription_id WHERE s.customer_id=$1) charges`, [customerId]);
  try {
    await migrateDatabase(db);
    for (const [code,name,months,cents] of plans) await db.query('INSERT INTO plans(code,name,duration_months,price_cents) VALUES($1,$2,$3,$4)', [code,name,months,cents]);
    await setting('global_pause', false); await setting('payment_mode', 'live');
    await setting('bitpanel_mode', 'live'); await setting('renewal_requires_approval', true);
    await setting('automatic_renewal_policy', { enabled: false });

    for (const [code,name,months,cents] of plans) await t.test(`${code}: explicit review and confirmation create one pending initial sale, never access`, async () => {
      const c = await fresh(), offerId = randomUUID(), beforePosts = posts;
      await assert.rejects(db.transaction(client => assertPublicLeadIsNew(client,c.phone)), { code: 'PUBLIC_CUSTOMER_EXISTS' });
      assert.equal((await c.turn('CONFIRMAR CONTRATACAO')).outcome, 'SALE_OFFER_REQUIRED');
      const offer = await c.turn(`CONTRATAR ${name}`, offerId);
      assert.equal(offer.outcome, 'SALE_OFFERED'); assert.equal(offer.response_facts.amount_cents, cents);
      assert.equal(offer.response_facts.duration_months, months);
      assert.equal((await c.turn(`CONTRATAR ${name}`, offerId)).duplicate, true);
      assert.deepEqual((await counts(c.customer.id)).rows[0], { subscriptions: 0, payments: 0, charges: 0 });
      assert.equal((await c.turn('SIM')).handled, false);
      const confirmationId = randomUUID(), checkout = await c.turn('CONFIRMAR CONTRATAÇÃO', confirmationId);
      assert.equal(checkout.outcome, 'SALE_CHECKOUT_READY'); assert.equal(posts, beforePosts + 1);
      assert.equal(checkout.response_facts.plan_code, code); assert.equal(checkout.response_facts.amount_cents, cents);
      assert.equal(checkout.response_facts.duration_months, months);
      assert.match(checkout.response_text, /primeiro acesso após essa confirmação/);
      assert.equal((await c.turn('CONFIRMAR CONTRATAÇÃO', confirmationId)).duplicate, true);
      assert.equal((await c.turn('CONSULTAR CONTRATACAO')).response_facts.charge_id, checkout.response_facts.charge_id);
      assert.equal(posts, beforePosts + 1); assert.deepEqual((await counts(c.customer.id)).rows[0], { subscriptions: 1, payments: 1, charges: 1 });
      const reservation = (await db.query(`SELECT s.status,s.bitpanel_list_id,ch.stage,pay.status payment_status,r.approved_at,r.attempts,r.core_status
        FROM subscriptions s JOIN charges ch ON ch.subscription_id=s.id JOIN payments pay ON pay.charge_id=ch.id
        JOIN renewal_jobs r ON r.charge_id=ch.id WHERE s.customer_id=$1`, [c.customer.id])).rows[0];
      assert.deepEqual(reservation, { status: 'pending', bitpanel_list_id: null, stage: 'new_sale', payment_status: 'PENDING', approved_at: null, attempts: 0, core_status: 'WAITING_PAYMENT' });
      await assert.rejects(db.transaction(client => assertPublicLeadIsNew(client,c.phone)), { code: 'PUBLIC_CUSTOMER_EXISTS' });
      const time = new Date(Date.now()-1000).toISOString();
      const marked = await markPaymentApproved(db, checkout.response_facts.charge_id,
        { id: `${700000000 + number}`, provider: 'mercadopago', status: 'approved', live_mode: true, currency_id: 'BRL', date_approved: time },
        { source: 'PROVIDER_RECONCILIATION', providerVerified: true, observedAt: new Date().toISOString() });
      await assert.rejects(claimRenewalExecution(db,{renewalId:marked.renewalId,correlationId:randomUUID(),requiresApproval:true}), { code: 'RENEWAL_APPROVAL_REQUIRED' });
      assert.equal((await db.query('SELECT status FROM subscriptions WHERE customer_id=$1',[c.customer.id])).rows[0].status,'pending');
    });

    await t.test('simultaneous confirmations and repeated messages never reserve or create a second checkout', async () => {
      const c = await fresh(), before = posts;
      await c.turn('ASSINAR MENSAL');
      const results = await Promise.all([c.turn('CONFIRMAR CONTRATACAO'),c.turn('CONFIRMAR CONTRATACAO')]);
      assert.ok(results.some(r => r.outcome === 'SALE_CHECKOUT_READY')); assert.equal(posts,before+1);
      assert.deepEqual((await counts(c.customer.id)).rows[0],{subscriptions:1,payments:1,charges:1});
      assert.equal((await c.turn('CONTRATAR ANUAL')).outcome,'SALE_PENDING_PLAN_CONFLICT'); assert.equal(posts,before+1);
      assert.equal((await c.turn('CANCELAR CONTRATACAO')).outcome,'SALE_REVIEW_REQUIRED');
    });

    await t.test('a lost provider response recovers by reference without creating another preference', async () => {
      const c = await fresh(); await c.turn('CONTRATAR MENSAL');
      const working = billingAutomation.createCheckout;
      const before = posts, beforeRecoveries = recoveries;
      billingAutomation.createCheckout = async () => { posts++; throw Error('LOST_PROVIDER_RESPONSE'); };
      try { assert.equal((await c.turn('CONFIRMAR CONTRATACAO')).outcome,'SALE_REVIEW_REQUIRED'); }
      finally { billingAutomation.createCheckout = working; }
      assert.equal((await c.turn('CONSULTAR CONTRATACAO')).outcome,'SALE_CHECKOUT_READY');
      assert.equal(posts,before+1); assert.equal(recoveries,beforeRecoveries+1);
      assert.deepEqual((await counts(c.customer.id)).rows[0],{subscriptions:1,payments:1,charges:1});
    });

    await t.test('expired or changed catalogue offers cannot charge; cancellation discards only the proposal', async () => {
      const c = await fresh(); await c.turn('CONTRATAR MENSAL');
      clock = new Date(clock.getTime()+1_800_001);
      assert.equal((await c.turn('CONFIRMAR CONTRATACAO')).outcome,'SALE_OFFER_REQUIRED');
      clock = new Date(); await c.turn('CONTRATAR MENSAL');
      await db.query("UPDATE conversation_sessions SET data=jsonb_set(data,'{whatsapp_sale,expiresAt}','\"invalid\"'::jsonb) WHERE whatsapp_e164=$1",[c.phone]);
      assert.equal((await c.turn('CONFIRMAR CONTRATACAO')).outcome,'SALE_OFFER_REQUIRED');
      await c.turn('CONTRATAR MENSAL');
      await db.query("UPDATE plans SET price_cents=3100 WHERE code='monthly'");
      assert.equal((await c.turn('CONFIRMAR CONTRATACAO')).outcome,'SALE_OFFER_REQUIRED');
      await db.query("UPDATE plans SET price_cents=3000 WHERE code='monthly'");
      assert.equal((await c.turn('CANCELAR CONTRATACAO')).outcome,'SALE_CANCELLED');
      assert.equal((await c.turn('CONFIRMAR CONTRATACAO')).outcome,'SALE_OFFER_REQUIRED');
      assert.deepEqual((await counts(c.customer.id)).rows[0],{subscriptions:0,payments:0,charges:0});
    });

    await t.test('pause, opt-out, human hold, identity review and documents never authorize new orders', async () => {
      const c = await fresh(); await c.turn('CONTRATAR MENSAL');
      for (const contentType of ['DOCUMENT','IMAGE','AUDIO']) assert.equal((await c.turn('CONFIRMAR CONTRATACAO',randomUUID(),{contentType})).handled,false);
      await setting('global_pause',true); assert.equal((await c.turn('CONFIRMAR CONTRATACAO')).reason,'SALE_PAUSED'); await setting('global_pause',false);
      await db.query('UPDATE customers SET opt_out_at=now() WHERE id=$1',[c.customer.id]);
      assert.equal((await c.turn('CONFIRMAR CONTRATACAO')).reason,'SALE_OPTED_OUT');
      await db.query('UPDATE customers SET opt_out_at=NULL WHERE id=$1',[c.customer.id]);
      await db.query("UPDATE conversation_sessions SET state='support',expires_at=now()+interval '1 hour' WHERE whatsapp_e164=$1",[c.phone]);
      assert.equal((await c.turn('CONFIRMAR CONTRATACAO')).reason,'SALE_HUMAN_HOLD');
      await db.query("UPDATE conversation_sessions SET state='menu' WHERE whatsapp_e164=$1",[c.phone]);
      await db.query("INSERT INTO customer_identity_links(whatsapp_e164,source_customer_id,claimed_login,status,reason) VALUES($1,$2,'unverified','pending','synthetic')",[c.phone,c.customer.id]);
      assert.equal((await c.turn('CONFIRMAR CONTRATACAO')).reason,'SALE_IDENTITY_REVIEW');
      assert.deepEqual((await counts(c.customer.id)).rows[0],{subscriptions:0,payments:0,charges:0});
    });

    await t.test('existing subscriptions and ambiguous phone aliases preserve every prior account field', async () => {
      const c = await fresh(), plan = (await db.query("SELECT id FROM plans WHERE code='monthly'")).rows[0];
      await db.query("INSERT INTO subscriptions(customer_id,plan_id,expires_on,status) VALUES($1,$2,'2027-01-01','active')",[c.customer.id,plan.id]);
      const before = (await db.query('SELECT * FROM customers WHERE id=$1',[c.customer.id])).rows[0];
      assert.equal((await c.turn('CONTRATAR ANUAL')).handled,false);
      assert.deepEqual((await db.query('SELECT * FROM customers WHERE id=$1',[c.customer.id])).rows[0],before);
      const other = await fresh();
      await db.query("INSERT INTO customers(name,whatsapp_e164,status) VALUES('Outra pessoa sintética',$1,'lead')",[`+${other.phone}`]);
      assert.equal((await other.turn('CONTRATAR MENSAL')).handled,false);
      assert.deepEqual((await counts(other.customer.id)).rows[0],{subscriptions:0,payments:0,charges:0});
    });
    await t.test('an unavailable live billing engine cannot create a simulated or unauthenticated initial order', async () => {
      const c = await fresh();
      const unavailable = new WhatsAppSale({db,billingAutomation:{requestPayment:()=>{throw Error('MUST_NOT_CALL_UNGUARDED_BILLING');}}});
      const turn = text => unavailable.handle({phone:c.phone,text,messageId:randomUUID()});
      assert.equal((await turn('CONTRATAR MENSAL')).outcome,'SALE_OFFERED');
      assert.equal((await turn('CONFIRMAR CONTRATACAO')).outcome,'SALE_UNAVAILABLE');
      assert.deepEqual((await counts(c.customer.id)).rows[0],{subscriptions:0,payments:0,charges:0});
    });
    assert.equal(network,0);
  } finally { globalThis.fetch = originalFetch; await pg.close(); }
});
