import { randomUUID } from 'node:crypto';
import { understandRequest, detectRequestedPlan } from '../core/conversation-intents.js';
import { GATE_CONVERSATION_AGENT_PROMPT_VERSION } from '../core/conversation-prompt.js';
import {
  avoidRepeatedResponse,
  mergeResponseFacts,
  renderConversationCourtesy,
  renderConversationResponse,
  responseFactsFromContext,
  safeResponseForFacts,
  validateConversationResponse
} from '../core/conversation-responses.js';
import { RenewalAgent } from './renewal-agent.js';
import { validatedSemanticIntent } from './conversation-understanding.js';

const AUTOMATION_ELIGIBLE = new Set([
  'GREETING', 'RENEWAL_REQUEST', 'PAYMENT_REQUEST', 'PAYMENT_METHODS_QUERY', 'PAYMENT_STATUS',
  'PAYMENT_EVIDENCE', 'EXPIRATION_QUERY', 'RENEWAL_STATUS',
  'SUBSCRIPTION_QUERY', 'SUPPORT_REQUEST', 'PLAN_QUERY'
]);

function contextPurpose(intent) {
  if (['RENEWAL_REQUEST', 'RENEWAL_STATUS'].includes(intent)) return 'RENEWAL';
  if (['PAYMENT_REQUEST', 'PAYMENT_METHODS_QUERY', 'PAYMENT_STATUS', 'PAYMENT_EVIDENCE', 'EXPIRATION_QUERY'].includes(intent)) return 'PAYMENT';
  if (['SUPPORT_REQUEST', 'COMPLAINT', 'HUMAN_REQUEST', 'CANCELLATION_REQUEST'].includes(intent)) return 'SUPPORT';
  if (['PLAN_QUERY', 'NEW_CUSTOMER', 'TRIAL_REQUEST', 'REFERRAL'].includes(intent)) return 'SALES';
  return 'CONVERSATION';
}

function requestedScopes(intent) {
  const common = ['IDENTITY', 'LIFECYCLE', 'SUBSCRIPTION', 'CONVERSATION', 'PENDING_ACTIONS'];
  if (['RENEWAL_REQUEST', 'RENEWAL_STATUS', 'PAYMENT_REQUEST', 'PAYMENT_STATUS', 'PAYMENT_EVIDENCE'].includes(intent)) {
    return [...common, 'PAYMENT', 'RENEWAL'];
  }
  if (['SUPPORT_REQUEST', 'COMPLAINT', 'HUMAN_REQUEST', 'CANCELLATION_REQUEST'].includes(intent)) {
    return [...common, 'PAYMENT', 'RENEWAL', 'SUPPORT', 'MEMORY'];
  }
  return common;
}

function statusFromToolError(error) {
  if (error?.policy_result === 'REQUIRE_CONFIRMATION') return 'CONFIRMATION_REQUIRED';
  if (error?.policy_result === 'REQUIRE_HUMAN') return 'HUMAN_REQUIRED';
  if (error?.policy_result === 'DENY') return 'POLICY_DENIED';
  return 'TOOL_FAILED';
}

function salePhone(identity) {
  const value=typeof identity?.value==='string' ? identity.value.trim() : '';
  return ['WHATSAPP','PHONE'].includes(String(identity?.type || '').toUpperCase()) &&
    ['core','whatsapp'].includes(String(identity?.provider || 'core').trim().toLowerCase()) && /^\+?55\d{10,11}$/.test(value)
    ? value : null;
}

function normalizedSaleCommand(text) {
  return String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim().toUpperCase()
    .replace(/[.!?]+$/,'').replace(/\s+/g,' ');
}

function saleCommand(text) {
  return /^(?:(?:QUERO )?(?:CONTRATAR|ASSINAR)(?: (?:O )?(?:PLANO )?(?:MENSAL|TRIMESTRAL|SEMESTRAL|ANUAL))?|(?:CONFIRMAR|CONSULTAR|CANCELAR) CONTRATACAO)$/.test(normalizedSaleCommand(text));
}

function saleFacts(result,customerId) {
  const facts=result.response_facts || {};
  return {customer_id:customerId,sale_reply:result.response_text,sale_outcome:result.outcome,
    checkout_url:typeof facts.checkout_url==='string' ? facts.checkout_url : null,
    amount_cents:Number.isSafeInteger(facts.amount_cents)&&facts.amount_cents>0 ? facts.amount_cents : null,
    sale:Object.fromEntries(Object.entries(facts).filter(([key])=>[
      'charge_id','payment_id','plan_code','duration_months','sale_outcome'
    ].includes(key)))};
}

function courtesyContinuation(previous, customerId) {
  const states = new Set(['awaiting_login','awaiting_name','awaiting_plan','waiting_payment','renewal',
    'support_device','support_application','support_scope','support_result']);
  if (!previous || previous.customer_id !== customerId || !states.has(previous.conversation_state))
    return {customer_id:customerId};
  const continuation = {customer_id:customerId,conversation_state:previous.conversation_state};
  const session = previous.support_session;
  if (customerId && previous.conversation_state.startsWith('support_') && session &&
      typeof session === 'object' && !Array.isArray(session)) {
    const field = value => typeof value === 'string' && !/https?:\/\/|\b(?:senha|password|token)\s*[:=]|\bBearer\s/i.test(value)
      ? value.replace(/[\r\n\x00-\x1f]/g,' ').trim().slice(0,100) || null : null;
    continuation.support_session = {
      problem:field(session.problem),
      category:new Set(['buffering','audio_video','login','installation','connection','payment']).has(session.category) ? session.category : 'connection',
      device:field(session.device),application:field(session.application),
      scope:['ALL','ONE'].includes(session.scope) ? session.scope : null
    };
  }
  // Retain the conversational step only. Operational facts are read afresh on
  // the next query and never become authoritative through a courtesy reply.
  return continuation;
}

function resultFromStored(stored) {
  const suppressReply = ['HANDOFF_PENDING','GROWTH_OPTED_OUT_SILENT','GLOBAL_PAUSE'].includes(stored.outcome) || Boolean(stored.response_facts?.handoff_id);
  return {
    contract: 'GateConversationTurn.v1',
    handled: true,
    duplicate: true,
    decision_id: stored.decision_id,
    customer_id: stored.customer_id || null,
    context_snapshot_id: stored.context_snapshot_id || null,
    correlation_id: stored.correlation_id,
    response_text: suppressReply ? '' : stored.response_text,
    suppress_reply: suppressReply,
    response_facts: stored.response_facts || {},
    response_status: stored.response_status,
    outcome: stored.outcome,
    conversation_state: stored.response_facts?.conversation_state || null
  };
}

export class GateConversationAgent {
  constructor({ repository, registry, renewalAgent = new RenewalAgent(), supportAgent = null, growthAgent = null, saleAgent = null, semanticInterpreter = null, logger = null } = {}) {
    if (!repository || !registry) throw new Error('GateConversationAgent requer repository e tool registry.');
    this.repository = repository;
    this.registry = registry;
    this.renewalAgent = renewalAgent;
    this.supportAgent = supportAgent;
    this.growthAgent = growthAgent;
    this.saleAgent = saleAgent;
    this.semanticInterpreter = semanticInterpreter;
    this.logger = logger;
  }

  async process({
    conversationId,
    messageId,
    text,
    contentType = 'TEXT',
    identity,
    correlationId = randomUUID(),
    planCode = null
  }) {
    const idempotencyKey = `conversation:${conversationId}:${messageId}`;
    const existing = await this.repository.findDecision(idempotencyKey);
    if (existing) return resultFromStored(existing);

    const lease = await this.repository.claimTurn({
      conversationKey: conversationId,
      messageId
    });
    if (!lease.acquired) {
      return {
        contract: 'GateConversationTurn.v1', handled: true, duplicate: false,
        correlation_id: correlationId, outcome: 'TURN_IN_PROGRESS',
        response_status: 'SAFE_FALLBACK', response_facts: {},
        response_text: renderConversationResponse({ intent: 'UNKNOWN', outcome: 'TURN_IN_PROGRESS' })
      };
    }
    // A competing turn may have committed between the first read and the claim.
    const completed = await this.repository.findDecision(idempotencyKey);
    if (completed) {
      await this.repository.releaseTurn(conversationId,lease.token);
      return resultFromStored(completed);
    }

    let customerId = null;
    let contextSnapshot = null;
    let intentResult = understandRequest(text, { contentType });
    planCode = detectRequestedPlan(text) || planCode;
    let turns = [];
    let responseFacts = responseFactsFromContext(null);
    let proposedAction = null;
    let outcome = 'RESOLVED';
    let responseStatus = 'VALIDATED';
    let autonomous = true;
    let conversationState = null;
    let supportEligible = null;
    let recentDecisions = [];
    let courtesyReply = null;
    let protectedSaleOutcome = null;

    try {
      if (intentResult.security_flags.includes('PROMPT_INJECTION')) {
        outcome = 'PROMPT_INJECTION_BLOCKED';
        responseStatus = 'SAFE_FALLBACK';
      } else {
        const discoveryTurn = this.registry.beginTurn({ intentResult });
        turns.push(discoveryTurn);
        const resolution = await discoveryTurn.execute('resolveCustomer', identity);
        if (resolution.status === 'MATCHED') customerId = resolution.customer_id;
        recentDecisions = await this.repository.recentDecisions(conversationId,customerId);
        courtesyReply = renderConversationCourtesy(text,recentDecisions);
        let activeHandoff = await this.repository.activeHandoff(conversationId,customerId);
        if (activeHandoff && /^MENU$/i.test(String(text || '').trim())) {
          await this.repository.resumeHandoffAutomation(conversationId,customerId);
          activeHandoff = null;
        } else if (activeHandoff?.automation_resumed) activeHandoff = null;
        if (intentResult.primary_intent === 'UNKNOWN' || /^\s*[12]\s*$/.test(text)) {
          const contextual = understandRequest(text,{contentType,conversationState:recentDecisions[0]?.response_facts?.conversation_state});
          if (contextual.primary_intent !== 'UNKNOWN') intentResult = contextual;
        }

        if (!courtesyReply && intentResult.primary_intent === 'UNKNOWN' && this.semanticInterpreter &&
            !activeHandoff && resolution.status !== 'AMBIGUOUS') {
          try {
            const semantic = await this.semanticInterpreter({
              text, contentType,
              conversationState: recentDecisions[0]?.response_facts?.conversation_state,
              recentIntents: recentDecisions.slice(0,3).map(row => row.intents?.[0]?.name)
            });
            // Validate even injected interpreters; tool policy remains authoritative.
            const validated = validatedSemanticIntent(semantic && {
              intent: semantic.primary_intent, confidence: semantic.confidence
            }, contentType);
            if (validated) intentResult = validated;
          } catch {
            this.logger?.warn?.({ code: 'SEMANTIC_INTERPRETATION_UNAVAILABLE' }, 'Interpretação semântica indisponível; mantendo o fluxo seguro');
          }
        }

        let growth = null, sale = null;
        const phone=salePhone(identity);
        const exactSaleCancel=this.saleAgent && phone && customerId && contentType==='TEXT' && normalizedSaleCommand(text)==='CANCELAR CONTRATACAO';
        const humanPriority = ['HUMAN_REQUEST','COMPLAINT','CANCELLATION_REQUEST'].includes(intentResult.primary_intent) && !exactSaleCancel;
        if (this.saleAgent && phone && contentType==='TEXT' && saleCommand(text) && resolution.status!=='AMBIGUOUS' &&
            !activeHandoff && !courtesyReply && !humanPriority) {
          const result=await this.saleAgent.handle({phone,text,messageId,contentType});
          if (result?.handled) {
            if (typeof result.response_text!=='string' || !result.response_text.trim() || result.response_text.length>4096 ||
                !/^SALE_[A-Z_]+$/.test(result.outcome || '') ||
                (result.response_facts!=null && (typeof result.response_facts!=='object' || Array.isArray(result.response_facts))) ||
                (result.customer_id && customerId && result.customer_id!==customerId))
              throw Object.assign(new Error('SALE_RESPONSE_INVALID'),{code:'SALE_RESPONSE_INVALID'});
            sale=result;
          } else if (['SALE_PAUSED','SALE_OPTED_OUT'].includes(result?.reason)) {
            protectedSaleOutcome=result.reason==='SALE_PAUSED' ? 'GLOBAL_PAUSE' : 'GROWTH_OPTED_OUT_SILENT';
          } else if (['SALE_HUMAN_HOLD','SALE_IDENTITY_REVIEW'].includes(result?.reason)) {
            activeHandoff=await discoveryTurn.execute('requestHumanHandoff',{
              conversation_id:conversationId,customer_id:customerId,correlation_id:correlationId,
              reason:result.reason,intent:intentResult,summary:'A contratação aguarda conferência da equipe.',
              idempotency_key:`${idempotencyKey}:handoff`
            });
          } else if (!customerId && saleCommand(text)) {
            sale={handled:true,customer_id:null,outcome:'SALE_REGISTRATION_REQUIRED',
              response_text:'Não encontrei um cadastro conferido neste número para preparar uma contratação. Envie ATENDENTE para a equipe orientar seu cadastro. Nenhuma cobrança ou assinatura foi criada.',response_facts:{}};
          }
        }
        if (!sale && !protectedSaleOutcome && this.growthAgent && resolution.status !== 'AMBIGUOUS' &&
            ((!activeHandoff && !courtesyReply && !humanPriority) || this.growthAgent.isOptOut(text)) &&
            (!customerId || await this.growthAgent.isEligibleCustomer(customerId))) {
          growth = await this.growthAgent.handle({identity,conversationId,messageId,text,contentType,
            intentResult,planCode,turn:discoveryTurn,directSale:Boolean(this.saleAgent && phone && customerId)});
        }
        if (protectedSaleOutcome) {
          outcome=protectedSaleOutcome;responseStatus='SAFE_FALLBACK';autonomous=false;
          proposedAction=null;responseFacts=Object.freeze({});supportEligible=false;
        } else if (sale) {
          customerId=sale.customer_id || customerId;
          responseFacts=mergeResponseFacts(responseFacts,saleFacts(sale,customerId));
          outcome=sale.outcome;proposedAction='WhatsAppSale';autonomous=false;supportEligible=false;
          conversationState=sale.outcome==='SALE_CHECKOUT_READY' ? 'waiting_payment' : sale.outcome==='SALE_CANCELLED' ? null : 'sale_offer';
        } else if (growth?.handled) {
          responseFacts = mergeResponseFacts(responseFacts,{customer_id:customerId,...growth.facts});
          outcome = growth.outcome;
          conversationState = growth.conversationState;
          proposedAction = 'GrowthAgent';
          supportEligible = true;
        } else if (activeHandoff) {
          responseFacts = mergeResponseFacts(responseFacts,{handoff_id:activeHandoff.handoff_id});
          outcome = 'HANDOFF_PENDING';
          autonomous = false;
          conversationState = 'human_handoff';
        } else if (courtesyReply) {
          // Never interpret courtesy as payment approval or a support result.
          // The active handoff above always retains priority, including silence.
          outcome = 'CONVERSATION_ACKNOWLEDGED';
          const continuation=courtesyContinuation(recentDecisions[0]?.response_facts,customerId);
          conversationState=continuation.conversation_state || null;
          responseFacts=mergeResponseFacts(responseFacts,continuation);
        } else if (resolution.status === 'AMBIGUOUS') {
          const handoff = await discoveryTurn.execute('requestHumanHandoff', {
            conversation_id: conversationId,
            customer_id: null,
            correlation_id: correlationId,
            reason: 'IDENTITY_AMBIGUOUS',
            intent: intentResult,
            summary: 'Identidade ambígua; validar customer antes de qualquer consulta.',
            idempotency_key: `${idempotencyKey}:handoff`
          });
          responseFacts = mergeResponseFacts(responseFacts, { handoff_id: handoff.handoff_id });
          outcome = 'IDENTITY_AMBIGUOUS';
          autonomous = false;
          conversationState = 'human_handoff';
        } else if (!customerId) {
          if (['HUMAN_REQUEST', 'COMPLAINT', 'CANCELLATION_REQUEST'].includes(intentResult.primary_intent)) {
            const handoff = await discoveryTurn.execute('requestHumanHandoff', {
              conversation_id: conversationId,
              customer_id: null,
              correlation_id: correlationId,
              reason: intentResult.primary_intent,
              intent: intentResult,
              summary: 'Contato não identificado solicitou atendimento humano.',
              idempotency_key: `${idempotencyKey}:handoff`
            });
            responseFacts = mergeResponseFacts(responseFacts, { handoff_id: handoff.handoff_id });
            await this.growthAgent?.noteHandoff({identity,conversationId,messageId}).catch(() => null);
            outcome = 'HANDOFF_CREATED';
            autonomous = false;
            conversationState = 'human_handoff';
          } else if (intentResult.primary_intent === 'PAYMENT_METHODS_QUERY') {
            const options = await discoveryTurn.execute('getPaymentOptions', {});
            responseFacts = mergeResponseFacts(responseFacts, { payment_methods: options.methods, simulated: options.simulated === true });
            proposedAction = 'getPaymentOptions';
          } else if (['PLAN_QUERY', 'NEW_CUSTOMER', 'TRIAL_REQUEST', 'REFERRAL'].includes(intentResult.primary_intent)) {
            const plans = await discoveryTurn.execute('listPlans', {});
            responseFacts = mergeResponseFacts(responseFacts, { plans });
            proposedAction = 'listPlans';
          } else if (intentResult.primary_intent === 'GREETING') {
            // A casual hello does not require disclosing a login or full name.
            proposedAction = null;
          } else {
            outcome = 'IDENTITY_REQUIRED';
            autonomous = false;
            conversationState = 'awaiting_login';
          }
        } else {
          contextSnapshot = await discoveryTurn.execute('getCustomerContext', {
            customer_id: customerId,
            purpose: contextPurpose(intentResult.primary_intent),
            requested_scopes: requestedScopes(intentResult.primary_intent),
            correlation_id: correlationId,
            channel: 'WHATSAPP'
          });
          const customer360 = contextSnapshot.customer360;
          responseFacts = responseFactsFromContext(customer360);
          const statefulIntent = understandRequest(text, {
            contentType,
            conversationState: customer360?.conversation?.state
          });
          if (intentResult.primary_intent === 'UNKNOWN' && statefulIntent.primary_intent !== 'UNKNOWN') {
            intentResult = statefulIntent;
          }
          const actionTurn = this.registry.beginTurn({ intentResult, customerId });
          turns.push(actionTurn);

          const renewalResult = await this.renewalAgent.handle({
            intentResult,
            customerId,
            customer360,
            turn: actionTurn,
            facts: responseFacts,
            context: {
              correlation_id: correlationId,
              idempotency_key: idempotencyKey,
              plan_code: planCode
            }
          });
          if (renewalResult.handled) {
            proposedAction = renewalResult.proposed_action;
            responseFacts = renewalResult.facts;
          } else if (intentResult.primary_intent === 'GREETING') {
            proposedAction = 'getCustomerContext';
          } else if (this.supportAgent && ['SUPPORT_REQUEST','HUMAN_REQUEST','COMPLAINT','CANCELLATION_REQUEST'].includes(intentResult.primary_intent)) {
            const support = await this.supportAgent.handle({turn:actionTurn,customerId,customer360,intentResult,text,
              conversationId,contextSnapshotId:contextSnapshot.context_snapshot_id,correlationId,idempotencyKey,facts:responseFacts,recentDecisions});
            responseFacts=support.facts; outcome=support.outcome; autonomous=support.autonomous;
            conversationState=support.conversationState; supportEligible=support.eligible; proposedAction='SupportAgent';
          } else if (intentResult.primary_intent === 'SUPPORT_REQUEST') {
            const subscription = await actionTurn.execute('getSubscription', { customer_id: customerId });
            const renewal = await actionTurn.execute('getRenewalStatus', {
              customer_id: customerId,
              subscription_id: subscription.subscription_id
            });
            responseFacts = mergeResponseFacts(responseFacts, {
              subscription_status: subscription.status || responseFacts.subscription_status,
              expiration: subscription.expires_at || responseFacts.expiration,
              payment_status: renewal.payment_status || responseFacts.payment_status,
              renewal_status: renewal.renewal_status || responseFacts.renewal_status,
              operation_state: renewal.decision || null
            });
            const openCases = await actionTurn.execute('getOpenSupportCases', { customer_id: customerId });
            const support = openCases[0] || await actionTurn.execute('openSupportCase', {
              customer_id: customerId,
              category: 'TECHNICAL_SUPPORT',
              summary: 'Cliente relata falha de funcionamento pelo WhatsApp.',
              message: null,
              correlation_id: correlationId,
              idempotency_key: `${idempotencyKey}:support`
            });
            responseFacts = mergeResponseFacts(responseFacts, {
              support_case_id: support.support_case_id || support.id
            });
            proposedAction = openCases.length ? 'getOpenSupportCases' : 'openSupportCase';
          } else if (['HUMAN_REQUEST', 'COMPLAINT', 'CANCELLATION_REQUEST', 'REFERRAL'].includes(intentResult.primary_intent)) {
            const handoff = await actionTurn.execute('requestHumanHandoff', {
              conversation_id: conversationId,
              customer_id: customerId,
              context_snapshot_id: contextSnapshot.context_snapshot_id,
              correlation_id: correlationId,
              reason: intentResult.primary_intent,
              intent: intentResult,
              tools_used: actionTurn.calls,
              summary: `Handoff solicitado para ${intentResult.primary_intent}.`,
              idempotency_key: `${idempotencyKey}:handoff`
            });
            responseFacts = mergeResponseFacts(responseFacts, { handoff_id: handoff.handoff_id });
            proposedAction = 'requestHumanHandoff';
            outcome = 'HANDOFF_CREATED';
            autonomous = false;
            conversationState = 'human_handoff';
          } else if (intentResult.primary_intent === 'UNKNOWN') {
            const unresolved = recentDecisions.slice(0,2).filter(row => row.intents?.[0]?.name === 'UNKNOWN' &&
              ['CLARIFICATION_REQUIRED','ANTI_REPETITION_FALLBACK'].includes(row.outcome));
            if (unresolved.length === 2) {
              const handoff = await actionTurn.execute('requestHumanHandoff',{
                conversation_id:conversationId,customer_id:customerId,context_snapshot_id:contextSnapshot.context_snapshot_id,
                correlation_id:correlationId,reason:'CONVERSATION_NOT_UNDERSTOOD',intent:intentResult,
                summary:'Três mensagens sem intenção identificada; continuar com o histórico da conversa.',
                idempotency_key:`${idempotencyKey}:handoff`
              });
              responseFacts = mergeResponseFacts(responseFacts,{handoff_id:handoff.handoff_id});
              proposedAction = 'requestHumanHandoff';
              outcome = 'HANDOFF_CREATED';
              conversationState = 'human_handoff';
            } else outcome = 'CLARIFICATION_REQUIRED';
            autonomous = false;
          }
        }
      }
    } catch (error) {
      outcome = statusFromToolError(error);
      autonomous = false;
      if (outcome === 'CONFIRMATION_REQUIRED') {
        conversationState = 'confirmation_required';
      } else if (outcome === 'HUMAN_REQUIRED') {
        conversationState = 'human_handoff';
      }
      responseFacts = mergeResponseFacts(responseFacts, { error_code: error.code || 'AGENT_FAILURE' });
      if (['HUMAN_ACTION_REQUIRED', 'TOOL_TIMEOUT', 'PROVIDER_UNAVAILABLE'].includes(error.code)) {
        try {
          const handoffTurn = this.registry.beginTurn({ intentResult, customerId });
          turns.push(handoffTurn);
          const handoff = await handoffTurn.execute('requestHumanHandoff', {
            conversation_id: conversationId,
            customer_id: customerId,
            context_snapshot_id: contextSnapshot?.context_snapshot_id || null,
            correlation_id: correlationId,
            reason: error.code,
            intent: intentResult,
            tools_used: turns.flatMap((turn) => turn.calls),
            summary: 'Falha operacional requer continuidade humana com contexto preservado.',
            idempotency_key: `${idempotencyKey}:handoff`
          });
          responseFacts = mergeResponseFacts(responseFacts, { handoff_id: handoff.handoff_id });
          outcome = 'HANDOFF_CREATED';
          conversationState = 'human_handoff';
        } catch {
          outcome = 'HANDOFF_FAILED';
        }
      }
      this.logger?.warn?.({
        conversation_id: conversationId,
        customer_id: customerId,
        correlation_id: correlationId,
        intent: intentResult.primary_intent,
        error_code: error.code || 'AGENT_FAILURE'
      }, 'GateConversationAgent aplicou fallback seguro');
    }

    try {
      if (!conversationState && responseFacts.conversation_state === 'awaiting_plan') conversationState = 'awaiting_plan';
      if (!conversationState && ['CREATED','PENDING'].includes(responseFacts.payment_status)) conversationState = 'waiting_payment';
      if (!conversationState && ['READY','PROCESSING','VERIFYING','REQUESTED','RETRY_SCHEDULED'].includes(responseFacts.renewal_status)) conversationState = 'renewal';
      responseFacts = mergeResponseFacts(responseFacts,{conversation_state:conversationState});
      let responseText = protectedSaleOutcome ? '' : outcome === 'CONVERSATION_ACKNOWLEDGED' ? courtesyReply : renderConversationResponse({
        intent: intentResult.primary_intent,
        facts: responseFacts,
        outcome
      });
      let validation = validateConversationResponse(responseText, responseFacts);
      if (!validation.allowed) {
        responseText = safeResponseForFacts(responseFacts);
        validation = validateConversationResponse(responseText, responseFacts);
        responseStatus = 'SAFE_FALLBACK';
        outcome = 'RESPONSE_VALIDATION_FALLBACK';
      }
      const repeated = protectedSaleOutcome || ['HANDOFF_CREATED','HANDOFF_PENDING','IDENTITY_AMBIGUOUS','IDENTITY_REQUIRED','CONVERSATION_ACKNOWLEDGED'].includes(outcome)
        ? {text:responseText,repeated:false} : avoidRepeatedResponse(
        responseText,
        [...(contextSnapshot?.customer360?.conversation?.recent_messages || []),
          ...recentDecisions.map(row => ({direction:'OUTBOUND',content:row.response_text}))],responseFacts
      );
      responseText = repeated.text;
      if (repeated.repeated) outcome = 'ANTI_REPETITION_FALLBACK';
      if (!validateConversationResponse(responseText,responseFacts).allowed) {
        responseText = safeResponseForFacts(responseFacts);
        responseStatus = 'SAFE_FALLBACK';
      }

      const toolCalls = turns.flatMap((turn) => turn.calls);
      const policyResult = protectedSaleOutcome || toolCalls.some((call) => call.policy === 'DENY')
        ? 'DENY'
        : toolCalls.some((call) => call.policy === 'REQUIRE_HUMAN')
          ? 'REQUIRE_HUMAN'
          : toolCalls.some((call) => call.policy === 'REQUIRE_CONFIRMATION')
            ? 'REQUIRE_CONFIRMATION'
            : 'ALLOW';
      const recorded = await this.repository.recordDecision({
        conversation_id: conversationId,
        customer_id: customerId,
        context_snapshot_id: contextSnapshot?.context_snapshot_id || null,
        message_id: messageId,
        correlation_id: correlationId,
        intents: intentResult.intents,
        confidence: intentResult.confidence,
        proposed_action: proposedAction,
        policy_result: policyResult,
        response_status: responseStatus,
        response_facts: responseFacts,
        response_text: responseText,
        outcome,
        prompt_version: GATE_CONVERSATION_AGENT_PROMPT_VERSION,
        autonomous,
        eligible_for_automation: supportEligible ?? AUTOMATION_ELIGIBLE.has(intentResult.primary_intent),
        idempotency_key: idempotencyKey,
        tool_calls: toolCalls
      });
      this.logger?.info?.({
        decision_id: recorded.decision_id,
        conversation_id: conversationId,
        customer_id: customerId,
        context_snapshot_id: contextSnapshot?.context_snapshot_id || null,
        correlation_id: correlationId,
        intent: intentResult.primary_intent,
        confidence: intentResult.confidence,
        policy: policyResult,
        tool: proposedAction,
        result: outcome,
        response_status: responseStatus
      }, 'Turno processado pelo GateConversationAgent');
      return {
        contract: 'GateConversationTurn.v1',
        handled: true,
        duplicate: false,
        decision_id: recorded.decision_id,
        customer_id: customerId,
        context_snapshot_id: contextSnapshot?.context_snapshot_id || null,
        correlation_id: correlationId,
        intent: intentResult.primary_intent,
        intents: intentResult.intents,
        confidence: intentResult.confidence,
        proposed_action: proposedAction,
        policy_result: policyResult,
        response_status: responseStatus,
        response_facts: responseFacts,
        response_text: responseText,
        outcome,
        conversation_state: conversationState,
        suppress_reply: Boolean(protectedSaleOutcome) || outcome === 'HANDOFF_PENDING' || outcome === 'GROWTH_OPTED_OUT_SILENT',
        tool_calls: toolCalls.map((call) => ({
          tool: call.tool,
          status: call.status,
          policy: call.policy,
          error_code: call.error_code || null
        }))
      };
    } finally {
      await this.repository.releaseTurn(conversationId, lease.token).catch(() => false);
    }
  }
}
