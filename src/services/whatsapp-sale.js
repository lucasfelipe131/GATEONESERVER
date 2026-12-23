import { createHash, randomUUID } from 'node:crypto';
import { normalizePhone } from '../security.js';
import { getSetting } from '../db.js';
import { createBusinessEvent } from '../core/events.js';
import { appendOutboxEvent } from '../core/outbox.js';
import { LiveBillingAutomation } from './live-billing.js';

const MONTHS = Object.freeze({ monthly: 1, quarterly: 3, semiannual: 6, annual: 12 });
const CODES = Object.freeze({ MENSAL: 'monthly', TRIMESTRAL: 'quarterly', SEMESTRAL: 'semiannual', ANUAL: 'annual' });
const normalize = text => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toUpperCase().replace(/[.!?]+$/, '').replace(/\s+/g, ' ');
const fail = code => Object.assign(new Error(code), { code });
const amount = cents => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const receiptKey = (customerId, messageId) => `whatsapp-sale:${customerId}:${createHash('sha256').update(messageId).digest('hex')}`;
const aliases = phone => phone.length === 13 && phone[4] === '9'
  ? [phone, phone.slice(2), phone.slice(0, 4) + phone.slice(5), (phone.slice(0, 4) + phone.slice(5)).slice(2)]
  : [phone, phone.slice(2)];
const planValid = plan => plan && Object.hasOwn(MONTHS, plan.code) && plan.duration_months === MONTHS[plan.code] &&
  Number.isSafeInteger(plan.price_cents) && plan.price_cents > 0;
const samePlan = (offer, plan) => planValid(plan) && plan.id === offer.planId && plan.code === offer.planCode &&
  plan.name === offer.planName && plan.price_cents === offer.priceCents && plan.duration_months === offer.durationMonths;
const offerFresh = (offer, now) => Number.isFinite(new Date(offer?.expiresAt).getTime()) && new Date(offer.expiresAt) > now;
const reply = (customerId, outcome, text, facts = {}) => ({ handled: true, customer_id: customerId,
  outcome, response_text: text, response_facts: { ...facts, sale_outcome: outcome } });

async function context(client, phone) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('gate-whatsapp-sale'),hashtext($1))", [phone]);
  const customers = (await client.query(`SELECT * FROM customers
    WHERE regexp_replace(COALESCE(whatsapp_e164,''),'[^0-9]','','g')=ANY($1::text[]) FOR UPDATE`, [aliases(phone)])).rows;
  if (customers.length !== 1) return null;
  const customer = customers[0];
  const session = (await client.query('SELECT * FROM conversation_sessions WHERE whatsapp_e164=$1 FOR UPDATE', [phone])).rows[0];
  if (!session) return null;
  if (await getSetting(client, 'global_pause', true)) throw fail('SALE_PAUSED');
  const profile = (await client.query('SELECT contact_opt_out FROM growth_lead_profiles WHERE whatsapp_e164=$1', [phone])).rows[0];
  if (customer.opt_out_at || profile?.contact_opt_out) throw fail('SALE_OPTED_OUT');
  const held = (await client.query(`SELECT 1 FROM conversation_handoffs
    WHERE (conversation_id=$1 OR customer_id=$2) AND status IN ('REQUESTED','ASSIGNED')
      AND COALESCE(intent->>'automation_resumed','false')<>'true' LIMIT 1`, [`whatsapp:${phone}`, customer.id])).rows.length;
  if (held || session.state === 'support' && new Date(session.expires_at) > new Date()) throw fail('SALE_HUMAN_HOLD');
  const linked = (await client.query(`SELECT 1 FROM customer_identity_links
    WHERE (source_customer_id=$1 OR candidate_customer_id=$1) AND status IN ('pending','confirmed') LIMIT 1`, [customer.id])).rows.length;
  if (linked) throw fail('SALE_IDENTITY_REVIEW');
  return { customer, session, offer: session.data?.whatsapp_sale || null };
}

async function saveOffer(client, phone, offer) {
  await client.query(`UPDATE conversation_sessions SET data=jsonb_set(COALESCE(data,'{}'::jsonb),'{whatsapp_sale}',$2::jsonb),
    revision=revision+1,updated_at=now() WHERE whatsapp_e164=$1`, [phone, JSON.stringify(offer)]);
}

async function storeDecision(client, { phone, customerId, messageId, correlationId }, result) {
  const key = receiptKey(customerId, messageId);
  await client.query(`INSERT INTO agent_decisions(decision_id,conversation_id,customer_id,message_id,correlation_id,intents,confidence,
    policy_result,response_status,response_facts,response_text,outcome,prompt_version,autonomous,eligible_for_automation,idempotency_key)
    VALUES($1,$2,$3,$4,$5,'[{"name":"NEW_SALE","confidence":"HIGH"}]'::jsonb,'HIGH','ALLOW','VALIDATED',$6::jsonb,$7,$8,
      'whatsapp-sale.v1',false,false,$9) ON CONFLICT(idempotency_key) DO NOTHING`,
  [randomUUID(), `whatsapp:${phone}`, customerId, messageId, correlationId, JSON.stringify(result.response_facts),
    result.response_text, result.outcome, key]);
}

// Uses the existing durable live-checkout protocol. Only reservation differs:
// an authenticated WhatsApp lead may confirm its own reviewed initial order.
// It never approves provisioning or marks a payment as confirmed.
class InitialSaleBilling extends LiveBillingAutomation {
  constructor({ db, billingAutomation, clock }) {
    super({ db, assertEnabled: () => billingAutomation.assertEnabled(),
      createCheckout: charge => billingAutomation.createCheckout(charge),
      recoverCheckout: charge => billingAutomation.recoverCheckout(charge) });
    this.clock = clock;
  }

  result(reservation, checkout) {
    return { ...super.result(reservation, checkout), duration_months: reservation.plan.duration_months };
  }

  async reserve({ phone, customer_id: customerId, offerId, correlation_id: correlationId }) {
    return this.db.transaction(async client => {
      const c = await context(client, phone);
      if (!c || c.customer.id !== customerId || c.customer.status !== 'lead' || c.offer?.id !== offerId ||
          c.offer.customerId !== customerId) throw fail('SALE_BINDING_CHANGED');
      const offer = c.offer;
      const plan = (await client.query('SELECT * FROM plans WHERE id=$1 AND active=true FOR SHARE', [offer.planId])).rows[0];
      if (!samePlan(offer, plan)) throw fail('SALE_OFFER_CHANGED');
      let subscription, charge;
      const existing = Boolean(offer.chargeId);
      if (existing) {
        subscription = (await client.query(`SELECT id AS subscription_id,customer_id,expires_on::text,plan_id,status,bitpanel_list_id
          FROM subscriptions WHERE id=$1 AND customer_id=$2 FOR UPDATE`, [offer.subscriptionId, customerId])).rows[0];
        charge = (await client.query('SELECT * FROM charges WHERE id=$1 AND subscription_id=$2 FOR UPDATE',
          [offer.chargeId, offer.subscriptionId])).rows[0];
        if (!subscription || subscription.status !== 'pending' || subscription.bitpanel_list_id || subscription.plan_id !== plan.id ||
            !charge || charge.stage !== 'new_sale' || charge.plan_id !== plan.id || charge.amount_cents !== offer.priceCents ||
            !['approved','sent'].includes(charge.status) || c.customer.bitpanel_reference !== offer.username)
          throw fail('SALE_BINDING_CHANGED');
      } else {
        if (!offerFresh(offer, this.clock()) || c.customer.bitpanel_reference?.trim()) throw fail('SALE_OFFER_EXPIRED');
        const subscriptions = (await client.query('SELECT 1 FROM subscriptions WHERE customer_id=$1 LIMIT 1', [customerId])).rows;
        if (subscriptions.length) throw fail('SALE_EXISTING_SUBSCRIPTION');
        const username = `gate${customerId.replace(/-/g, '').slice(0, 20)}`;
        if ((await client.query('SELECT 1 FROM customers WHERE lower(trim(bitpanel_reference))=lower($1) LIMIT 1', [username])).rows.length)
          throw fail('SALE_LOGIN_CONFLICT');
        await client.query('UPDATE customers SET bitpanel_reference=$2,automation_eligible=false,operational_stage=\'awaiting_payment\',updated_at=now() WHERE id=$1',
          [customerId, username]);
        subscription = (await client.query(`INSERT INTO subscriptions(customer_id,plan_id,starts_on,expires_on,status)
          VALUES($1,$2,CURRENT_DATE,CURRENT_DATE,'pending') RETURNING id AS subscription_id,customer_id,expires_on::text`,
        [customerId, plan.id])).rows[0];
        charge = (await client.query(`INSERT INTO charges(subscription_id,plan_id,stage,status,amount_cents,due_on,idempotency_key,message_text,correlation_id)
          VALUES($1,$2,'new_sale','approved',$3,CURRENT_DATE,$4,$5,$6) RETURNING *`,
        [subscription.subscription_id, plan.id, plan.price_cents, `whatsapp-initial-sale:${offer.id}`,
          `Plano ${plan.name}: ${amount(plan.price_cents)} pelo ciclo de ${plan.duration_months} ${plan.duration_months === 1 ? 'mês' : 'meses'}.`, correlationId])).rows[0];
        await saveOffer(client, phone, { ...offer, username, subscriptionId: subscription.subscription_id, chargeId: charge.id,
          confirmedAt: this.clock().toISOString() });
      }
      const other = (await client.query('SELECT 1 FROM subscriptions WHERE customer_id=$1 AND id<>$2 LIMIT 1',
        [customerId, subscription.subscription_id])).rows;
      if (other.length) throw fail('SALE_EXISTING_SUBSCRIPTION');
      const payment = (await client.query(`INSERT INTO payments(customer_id,subscription_id,charge_id,provider,amount_cents,status,idempotency_key,correlation_id)
        VALUES($1,$2,$3,'mercadopago',$4,'PENDING',$5,$6)
        ON CONFLICT(idempotency_key) DO UPDATE SET updated_at=payments.updated_at RETURNING *, (xmax=0) AS inserted`,
      [customerId, subscription.subscription_id, charge.id, charge.amount_cents, `live-checkout:${charge.id}`, correlationId])).rows[0];
      if (!['CREATED','PENDING'].includes(payment.status)) throw fail('SALE_PAYMENT_CLOSED');
      if (payment.inserted) await appendOutboxEvent(client, createBusinessEvent({ eventType: 'payment.created', correlationId,
        actor: { type: 'SERVICE', id: 'whatsapp-initial-sale' }, subject: { type: 'payment', id: payment.id },
        payload: { customer_id: customerId, subscription_id: subscription.subscription_id, charge_id: charge.id, simulated: false } }));
      await client.query(`INSERT INTO renewal_jobs(charge_id,payment_id,core_status,previous_expiration,requested_extension_months,idempotency_key,correlation_id)
        VALUES($1,$2,'WAITING_PAYMENT',$3,$4,$5,$6) ON CONFLICT(charge_id) DO NOTHING`,
      [charge.id, payment.id, subscription.expires_on, plan.duration_months, `renewal:${payment.id}`, correlationId]);
      await client.query(`INSERT INTO live_checkout_operations(charge_id,state,correlation_id,preference_id,checkout_url)
        VALUES($1,'RESERVED',$2,$3,$4) ON CONFLICT(charge_id) DO NOTHING`,
      [charge.id, correlationId, charge.mercado_pago_preference_id, charge.checkout_url]);
      const operation = (await client.query('SELECT * FROM live_checkout_operations WHERE charge_id=$1 FOR UPDATE', [charge.id])).rows[0];
      const claimed = operation.state === 'RESERVED';
      if (claimed) await client.query("UPDATE live_checkout_operations SET state='CREATING',updated_at=now() WHERE charge_id=$1", [charge.id]);
      return { subscription: { ...subscription, name: c.customer.name || 'Cliente GATE' }, plan, charge, payment,
        operation, claimed, existing, correlationId };
    });
  }
}

/** Called only after the transport has authenticated the WhatsApp sender.
 * A plain public form, model suggestion, claimed login or customer ID is not
 * proof of that identity. Do not expose this handler on a public endpoint.
 */
export class WhatsAppSale {
  constructor({ db, billingAutomation, now = () => new Date() }) {
    this.db = db;
    this.now = now;
    this.billing = billingAutomation instanceof LiveBillingAutomation
      ? new InitialSaleBilling({ db, billingAutomation, clock: now }) : null;
  }

  async handle({ phone: rawPhone, text, messageId, contentType = 'TEXT' }) {
    if (contentType !== 'TEXT' || typeof text !== 'string' || text.length > 8000 ||
        typeof messageId !== 'string' || !/^[\x21-\x7e]{1,300}$/.test(messageId)) return { handled: false };
    let phone;
    try { phone = normalizePhone(rawPhone); } catch { return { handled: false }; }
    const command = normalize(text);
    const start = /^(?:(?:QUERO )?(?:CONTRATAR|ASSINAR))(?: (?:O )?(?:PLANO )?(MENSAL|TRIMESTRAL|SEMESTRAL|ANUAL))?$/.exec(command);
    const confirm = command === 'CONFIRMAR CONTRATACAO';
    const consult = command === 'CONSULTAR CONTRATACAO';
    const cancel = command === 'CANCELAR CONTRATACAO';
    if (!start && !confirm && !consult && !cancel) return { handled: false };
    const correlationId = randomUUID();
    let action;
    try {
      action = await this.db.transaction(async client => {
        const c = await context(client, phone);
        if (!c) return { handled: false };
        const { customer, offer } = c;
        const previous = (await client.query('SELECT response_text,response_facts,outcome FROM agent_decisions WHERE idempotency_key=$1',
          [receiptKey(customer.id, messageId)])).rows[0];
        if (previous) return { ...reply(customer.id, previous.outcome, previous.response_text, previous.response_facts), duplicate: true };
        let result;
        const subscriptions = (await client.query('SELECT id FROM subscriptions WHERE customer_id=$1', [customer.id])).rows;
        const ownPending = offer?.customerId === customer.id && offer.chargeId && subscriptions.length === 1 && subscriptions[0].id === offer.subscriptionId;
        if (customer.status !== 'lead' || subscriptions.length && !ownPending || customer.bitpanel_reference?.trim() && !ownPending)
          return { handled: false };
        if (cancel) {
          if (offer?.chargeId) result = reply(customer.id, 'SALE_REVIEW_REQUIRED',
            'Seu pedido já tem um pagamento preparado. Para conferir o cancelamento com a equipe, envie ATENDENTE. Não criei outra cobrança.');
          else { await saveOffer(client, phone, null); result = reply(customer.id, 'SALE_CANCELLED', 'Tudo certo. Descartei a proposta de contratação. Nenhuma cobrança ou assinatura foi criada.'); }
        } else if (ownPending) {
          if (start?.[1] && CODES[start[1]] !== offer.planCode) result = reply(customer.id, 'SALE_PENDING_PLAN_CONFLICT',
            `Você já tem um pedido do plano ${offer.planName}. Para mudar de plano sem duplicar o pagamento, envie ATENDENTE. Não criei outra cobrança.`);
          else if (!this.billing) result = reply(customer.id, 'SALE_UNAVAILABLE', 'Não consegui consultar seu pagamento agora. Envie ATENDENTE para a equipe acompanhar o mesmo pedido.');
          else return { checkout: true, customerId: customer.id, offerId: offer.id };
        } else if (start) {
          const plan = CODES[start[1]] && (await client.query('SELECT * FROM plans WHERE code=$1 AND active=true FOR SHARE', [CODES[start[1]]])).rows[0];
          if (!planValid(plan)) result = reply(customer.id, 'SALE_PLAN_REQUIRED',
            'Qual plano você quer contratar? Envie CONTRATAR MENSAL, CONTRATAR TRIMESTRAL, CONTRATAR SEMESTRAL ou CONTRATAR ANUAL para conferir o valor antes de continuar.');
          else {
            const snapshot = { id: randomUUID(), customerId: customer.id, planId: plan.id, planCode: plan.code, planName: plan.name,
              priceCents: plan.price_cents, durationMonths: plan.duration_months, expiresAt: new Date(this.now().getTime() + 1_800_000).toISOString() };
            await saveOffer(client, phone, snapshot);
            result = reply(customer.id, 'SALE_OFFERED',
              `Vamos conferir sua escolha: *${plan.name}*, por *${amount(plan.price_cents)} pelo ciclo completo de ${plan.duration_months} ${plan.duration_months === 1 ? 'mês' : 'meses'}*.\n\nSe estiver tudo certo, envie *CONFIRMAR CONTRATAÇÃO* para preparar um link seguro do Mercado Pago. A assinatura só será liberada após a confirmação do pagamento e a preparação do primeiro acesso pela equipe. Para desistir desta proposta, envie CANCELAR CONTRATAÇÃO.`,
              { plan_code: plan.code, amount_cents: plan.price_cents, duration_months: plan.duration_months });
          }
        } else if (!confirm || !offer || offer.customerId !== customer.id || !offerFresh(offer, this.now())) {
          result = reply(customer.id, 'SALE_OFFER_REQUIRED', 'Vamos conferir o plano e o valor antes de continuar. Envie CONTRATAR seguido de MENSAL, TRIMESTRAL, SEMESTRAL ou ANUAL.');
        } else if (!this.billing) result = reply(customer.id, 'SALE_UNAVAILABLE', 'Não consegui preparar o pagamento agora. Envie ATENDENTE para continuar com a equipe.');
        else return { checkout: true, customerId: customer.id, offerId: offer.id };
        await storeDecision(client, { phone, customerId: customer.id, messageId, correlationId }, result);
        return result;
      });
      if (!action.checkout) return action;
      const payment = await this.billing.requestPayment({ phone, customer_id: action.customerId,
        offerId: action.offerId, correlation_id: correlationId });
      const result = reply(action.customerId, 'SALE_CHECKOUT_READY',
        `Seu link seguro do plano *${payment.plan_name}*, por *${amount(payment.amount_cents)} pelo ciclo completo de ${payment.duration_months} ${payment.duration_months === 1 ? 'mês' : 'meses'}*, está pronto:\n${payment.checkout_url}\n\nO Mercado Pago confirma o pagamento automaticamente. A equipe prepara o primeiro acesso após essa confirmação; este link ainda não significa assinatura liberada.`,
        { charge_id: payment.charge_id, payment_id: payment.payment_id, checkout_url: payment.checkout_url, plan_code: payment.plan_code, amount_cents: payment.amount_cents, duration_months: payment.duration_months });
      await this.db.transaction(client => storeDecision(client, { phone, customerId: action.customerId, messageId, correlationId }, result));
      return result;
    } catch (error) {
      if (['SALE_PAUSED','SALE_OPTED_OUT','SALE_HUMAN_HOLD','SALE_IDENTITY_REVIEW'].includes(error.code)) return { handled: false, reason: error.code };
      if (error.code === 'SALE_OFFER_CHANGED' || error.code === 'SALE_OFFER_EXPIRED') return reply(action?.customerId || null, 'SALE_OFFER_REQUIRED',
        'O valor ou a validade da proposta mudou. Envie CONTRATAR seguido do plano desejado para conferir uma nova proposta antes do pagamento.');
      return reply(action?.customerId || null, 'SALE_REVIEW_REQUIRED',
        'Não consegui confirmar a preparação do pagamento. Não vou criar outro pedido. Envie CONSULTAR CONTRATAÇÃO para conferir o mesmo pedido ou ATENDENTE para falar com a equipe.');
    }
  }
}
