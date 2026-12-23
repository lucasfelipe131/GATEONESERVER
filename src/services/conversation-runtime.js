import { getSetting } from '../db.js';
import { randomUUID } from 'node:crypto';
import { getRuntimeConfig } from '../integrations/runtime-config.js';
import { getMercadoPagoPaymentOptions } from '../integrations/mercadopago.js';
import {
  getCustomerContext, getOpenSupportCases, listActivePlans, openSupportCase,
  paymentOperationStatus, renewalOperationStatus, resolveIdentity
} from './gate-core.js';
import { createCustomerContextSnapshot } from './customer-context.js';
import { ConversationToolRegistry } from './conversation-tools.js';
import { GateConversationAgent } from './conversation-agent.js';
import { PgConversationAgentRepository } from './conversation-operations.js';
import { understandSemantically } from './conversation-understanding.js';
import { SupportAgent } from './support-agent.js';
import { GuidedSupportAgent } from './support-guidance.js';
import { SupportOperations } from './support-operations.js';
import { PgSupportRepository, localSupportEnabled } from './support-repository.js';
import { GrowthAgent, qualifyLeadSemantically } from './growth-agent.js';
import { PgGrowthRepository } from './growth-repository.js';
import { LiveBillingAutomation } from './live-billing.js';
import { WhatsAppSale } from './whatsapp-sale.js';
import { normalizePhone } from '../security.js';

function silentTurn(input, outcome, turn = {}) {
  return {
    contract: 'GateConversationTurn.v1', handled: true, duplicate: turn.duplicate === true,
    decision_id: turn.decision_id || null, customer_id: null, context_snapshot_id: null,
    correlation_id: turn.correlation_id || input.correlationId || randomUUID(), intent: 'UNKNOWN', intents: [], confidence: 0,
    proposed_action: null, policy_result: 'DENY', response_status: 'SAFE_FALLBACK',
    response_facts: {}, conversation_state: null, tool_calls: [],
    response_text: '', suppress_reply: true, outcome
  };
}

async function honorContactOptOut(db, input) {
  if (!['TEXT','AUDIO'].includes(input.contentType || 'TEXT') || typeof input.text !== 'string') return false;
  const text = input.text.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!/^(?:SAIR|PARE|PARAR|STOP|CANCELAR MENSAGENS|REMOVER MEU NUMERO|NAO QUERO (?:MAIS )?(?:MENSAGENS|AVISOS)|NAO QUERO RECEBER (?:MENSAGENS|OFERTAS|PROPAGANDAS)|NAO ME MANDE (?:MENSAGENS|OFERTAS))$/.test(text)) return false;
  const invalid = () => Object.assign(new Error('INVALID_OPT_OUT_REQUEST'), { code: 'INVALID_OPT_OUT_REQUEST', statusCode: 400 });
  const identity = input.identity;
  if (!['WHATSAPP','PHONE'].includes(identity?.type) ||
      !['core','whatsapp'].includes(String(identity.provider || 'core').trim().toLowerCase()) ||
      typeof identity.value !== 'string' || !/^\+?55\d{10,11}$/.test(identity.value.trim()) ||
      typeof input.messageId !== 'string' || !/^[\x21-\x7e]{1,300}$/.test(input.messageId) ||
      typeof input.conversationId !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(input.conversationId)) throw invalid();
  let phone;
  try { phone = normalizePhone(identity.value); } catch { throw invalid(); }
  const aliases = [phone, phone.slice(2)];
  if (phone.length === 13 && phone[4] === '9') {
    const older = phone.slice(0, 4) + phone.slice(5);
    aliases.push(older, older.slice(2));
  }
  await db.transaction(client => client.query(`UPDATE customers
    SET consent_contact=false,opt_out_at=COALESCE(opt_out_at,now()),updated_at=now()
    WHERE regexp_replace(COALESCE(whatsapp_e164,''),'[^0-9]','','g')=ANY($1::text[])`, [aliases]));
  await new PgGrowthRepository(db).optOut(phone, { source: 'whatsapp_inbound',
    messageId: input.messageId, conversationId: input.conversationId });
  return true;
}

export async function resolveConversationIdentity(db, identity) {
  const type = String(identity?.type || '').toUpperCase();
  const provider = String(identity?.provider || 'core').trim().toLowerCase();
  if (!['WHATSAPP', 'PHONE'].includes(type) || !['core', 'whatsapp'].includes(provider))
    return resolveIdentity(db, identity);
  const raw = typeof identity.value === 'string' ? identity.value.trim() : '';
  if (!/^\+?[1-9]\d{9,14}$/.test(raw)) return { status: 'NOT_FOUND', customer_id: null, identity: { type, provider } };
  if (!/^\+?55\d{10,11}$/.test(raw)) return resolveIdentity(db, identity);
  let canonical;
  try { canonical = normalizePhone(raw); }
  catch { return { status: 'NOT_FOUND', customer_id: null, identity: { type, provider } }; }
  const core = await resolveIdentity(db, { ...identity, type, provider, value: canonical });
  if (core.status === 'AMBIGUOUS') return core;
  const aliases = [canonical, canonical.slice(2)];
  if (canonical.length === 13 && canonical[4] === '9') {
    const older = canonical.slice(0, 4) + canonical.slice(5);
    aliases.push(older, older.slice(2));
  }
  const linked = await db.query(`SELECT customer_id FROM customer_identities
    WHERE identity_type IN ('WHATSAPP','PHONE') AND provider IN ('core','whatsapp')
      AND regexp_replace(normalized_value,'[^0-9]','','g')=ANY($1::text[])`, [aliases]);
  const legacy = await db.query(`SELECT id AS customer_id FROM customers
    WHERE regexp_replace(COALESCE(whatsapp_e164,''),'[^0-9]','','g')=ANY($1::text[])`, [aliases]);
  const ids = new Set([core.customer_id, ...linked.rows.map(row => row.customer_id), ...legacy.rows.map(row => row.customer_id)].filter(Boolean));
  if (ids.size > 1) return { status: 'AMBIGUOUS', customer_id: null, candidate_count: ids.size, identity: { type, provider } };
  if (ids.size === 1) return { status: 'MATCHED', customer_id: [...ids][0], identity: { type, provider } };
  return core;
}

// Both Cloud API and the QR/Core integration use the same identity, policy,
// authoritative billing handlers and durable conversation decisions.
export async function processGateConversation({ db, config, billingAutomation, logger, input }) {
  const runtime = await getRuntimeConfig(db, config);
  const growthEnabled = runtime.AI_GROWTH_ENABLED === true;
  const paused = () => getSetting(db, 'global_pause', runtime.GLOBAL_PAUSE ?? true);
  if (growthEnabled) {
    const initiallyPaused = await paused();
    // Withdrawal precedes qualification, customer tools and active handoffs for
    // every valid contact, including existing customers reached through QR.
    const withdrew = await honorContactOptOut(db, input);
    if (initiallyPaused) return silentTurn(input, 'GLOBAL_PAUSE');
    if (withdrew) return silentTurn(input, await paused() ? 'GLOBAL_PAUSE' : 'GROWTH_OPTED_OUT_SILENT');
  }
  const repository = new PgConversationAgentRepository(db);
  const supportOperations = localSupportEnabled()
    ? new SupportOperations({ repository: new PgSupportRepository(db), logger }) : null;
  const registry = new ConversationToolRegistry({
    maxToolCalls: supportOperations ? 12 : 8,
    handlers: {
      resolveCustomer: toolInput => resolveConversationIdentity(db, toolInput),
      getCustomerContext: toolInput => createCustomerContextSnapshot(db, {
        customerId: toolInput.customer_id,
        resolution: { status: 'MATCHED', matched_by: input.identity },
        purpose: toolInput.purpose,
        channel: toolInput.channel,
        requestedScopes: toolInput.requested_scopes,
        correlationId: toolInput.correlation_id,
        recentMessageLimit: 12,
        memoryLimit: 6,
        logger
      }),
      getSubscription: async toolInput => {
        const context = await getCustomerContext(db, toolInput.customer_id);
        if (!context.subscription_id) {
          throw Object.assign(new Error('Assinatura não encontrada.'), { code: 'SUBSCRIPTION_NOT_FOUND' });
        }
        return {
          customer_id: context.customer_id, subscription_id: context.subscription_id,
          plan_id: context.plan_id, plan_code: context.plan_code, plan_name: context.plan_name,
          status: context.subscription_status, expires_at: context.expires_at
        };
      },
      getExpiration: async toolInput => {
        const context = await getCustomerContext(db, toolInput.customer_id);
        if (!context.subscription_id) {
          throw Object.assign(new Error('Assinatura não encontrada.'), { code: 'SUBSCRIPTION_NOT_FOUND' });
        }
        return { subscription_id: context.subscription_id, expires_at: context.expires_at };
      },
      listPlans: () => listActivePlans(db),
      getPaymentOptions: async () => {
        const runtime = await getRuntimeConfig(db, config);
        runtime.PAYMENT_MODE = await getSetting(db, 'payment_mode', config.PAYMENT_MODE);
        try { return await getMercadoPagoPaymentOptions(runtime); }
        catch { throw Object.assign(new Error('PAYMENT_OPTIONS_UNAVAILABLE'), { code: 'PAYMENT_OPTIONS_UNAVAILABLE' }); }
      },
      getPaymentStatus: toolInput => paymentOperationStatus(db, {
        customerId: toolInput.customer_id, subscriptionId: toolInput.subscription_id || null
      }),
      getRenewalStatus: toolInput => renewalOperationStatus(db, {
        customerId: toolInput.customer_id, subscriptionId: toolInput.subscription_id || null
      }),
      requestRenewal: toolInput => renewalOperationStatus(db, {
        customerId: toolInput.customer_id, subscriptionId: toolInput.subscription_id || null
      }),
      createPaymentRequest: async toolInput => {
        if (billingAutomation) return billingAutomation.requestPayment(toolInput);
        throw Object.assign(new Error('O pagamento exige continuidade da equipe.'), { code: 'HUMAN_ACTION_REQUIRED' });
      },
      getOpenSupportCases: toolInput => getOpenSupportCases(db, toolInput.customer_id),
      openSupportCase: toolInput => openSupportCase(db, {
        customerId: toolInput.customer_id,
        category: toolInput.category || 'GENERAL', summary: toolInput.summary,
        message: toolInput.message || null, requestId: toolInput.idempotency_key,
        correlationId: toolInput.correlation_id,
        actor: { type: 'AGENT', id: 'gate-conversation-agent' }
      }),
      requestHumanHandoff: toolInput => repository.requestHandoff({
        ...toolInput, requested_by: { type: 'AGENT', id: 'gate-conversation-agent' }
      }),
      ...(supportOperations?.handlers() || {})
    }
  });
  const aiEnabled = await getSetting(db, 'ai_whatsapp_enabled', config.AI_WHATSAPP_ENABLED);
  const agent = new GateConversationAgent({
    repository, registry,
    saleAgent: growthEnabled && billingAutomation instanceof LiveBillingAutomation
      ? new WhatsAppSale({db,billingAutomation}) : null,
    supportAgent: supportOperations ? new SupportAgent() : new GuidedSupportAgent(),
    growthAgent: new GrowthAgent({
      repository: new PgGrowthRepository(db), publicBaseUrl: runtime.PUBLIC_BASE_URL,
      enabled: runtime.AI_GROWTH_ENABLED === true,
      qualifier: aiEnabled && runtime.OPENAI_API_KEY
        ? message => qualifyLeadSemantically(runtime, message) : null
    }),
    semanticInterpreter: async message => {
      const enabled = await getSetting(db, 'ai_whatsapp_enabled', config.AI_WHATSAPP_ENABLED);
      if (!enabled) return null;
      return understandSemantically(await getRuntimeConfig(db, config), message);
    },
    logger
  });
  const result = await agent.process(input);
  if (growthEnabled && result.suppress_reply && ['GLOBAL_PAUSE','GROWTH_OPTED_OUT_SILENT'].includes(result.outcome))
    return silentTurn(input,result.outcome,result);
  // A tool or optional model call may outlive the initial pause check. Existing
  // financial executors keep their own submit checks; no late reply escapes.
  if (growthEnabled && await paused()) {
    return silentTurn(input, 'GLOBAL_PAUSE', result);
  }
  return result;
}
