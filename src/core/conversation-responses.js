function valueOf(fact) {
  return fact && Object.hasOwn(fact, 'value') ? fact.value : fact ?? null;
}

function firstName(value) {
  return String(value || '').trim().split(/\s+/)[0] || null;
}

function formatDate(value) {
  if (!value) return null;
  const text = String(value);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(text)
    ? new Date(`${text}T12:00:00.000Z`)
    : new Date(text);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
}

function currency(cents, code = 'BRL') {
  if (!Number.isInteger(cents) || cents < 0) return null;
  return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: code });
}

function subscriptionStatus(value) {
  return ({ACTIVE:'ativo',PAST_DUE:'vencido',EXPIRED:'vencido',BLOCKED:'bloqueado',
    CANCELLED:'cancelado',CANCELED:'cancelado',PENDING:'aguardando confirmação',SUSPENDED:'suspenso'})[
      String(value || '').toUpperCase()] || 'em atualização';
}

function paymentChoices(facts) {
  const allowed=new Set(['Pix','Cartão de crédito','Boleto']);
  const methods=[...new Set((Array.isArray(facts.payment_methods)?facts.payment_methods:[]).filter(method=>allowed.has(method)))];
  return methods.length ? `Formas de pagamento no Mercado Pago:\n${methods.map(method=>`• ${method}`).join('\n')}\nAs condições e a disponibilidade final aparecem no checkout.`
    : 'Consulte as formas de pagamento disponíveis no checkout seguro do Mercado Pago.';
}

// Courtesy is deliberately narrow: a greeting or thanks combined with an
// operational request must still follow the normal intent/tool policy.
export function renderConversationCourtesy(value, recentMessages = []) {
  const text = String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Z0-9 ]/gi, ' ').replace(/\s+/g, ' ').trim().toUpperCase();
  if (text.length > 160) return null;
  let choices;
  if (/^(?:VOCE|VC) E (?:UM |UMA |O |A )?(?:ROBO|BOT|IA|INTELIGENCIA ARTIFICIAL|HUMANO|PESSOA|ASSISTENTE VIRTUAL)$/.test(text) ||
      /^(?:ESTOU|TO) FALANDO COM (?:UM |UMA |O |A )?(?:ROBO|BOT|IA|HUMANO|PESSOA)$/.test(text) ||
      /^(?:QUEM (?:ESTA|TA) (?:FALANDO|ME ATENDENDO)|ESSE ATENDIMENTO E AUTOMATICO)$/.test(text)) {
    choices = ['Sou o assistente virtual da Gate One. Posso ajudar com seu acesso, instalação e pagamentos. Se preferir conversar com a equipe, é só pedir ATENDENTE.'];
  } else if (/^(?:(?:MUITO )?OBRIGAD[OA](?: MESMO)?|VALEU|AGRADECO)(?: PELA AJUDA| PELO ATENDIMENTO)?$/.test(text)) {
    choices = ['Por nada! Se precisar de mais alguma coisa, estou por aqui.', 'Disponha! Pode me chamar quando precisar.'];
  } else if (/^(?:TCHAU|ATE MAIS|ATE LOGO|FALOU)$/.test(text)) {
    choices = ['Até mais! Se precisar, é só chamar por aqui.', 'Até logo! Estou por aqui quando precisar.'];
  } else return null;
  const recent = new Set((Array.isArray(recentMessages) ? recentMessages : []).slice(0, 5)
    .map(message => normalizedText(message?.response_text || message?.content)));
  return choices.find(choice => !recent.has(normalizedText(choice))) || choices[0];
}

export function responseFactsFromContext(customer360 = null) {
  const subscription = customer360?.subscription || null;
  return {
    customer_id: customer360?.customer_id || null,
    customer_name: valueOf(customer360?.identity?.name),
    plan_name: valueOf(subscription?.plan_name),
    subscription_status: valueOf(subscription?.status),
    expiration: valueOf(subscription?.expires_at),
    payment_status: customer360?.financial?.confirmed_payment?.status ||
      customer360?.financial?.pending_payment?.status || null,
    renewal_status: customer360?.renewal?.status || null,
    checkout_url: null,
    amount_cents: null,
    currency: 'BRL',
    support_case_id: null,
    handoff_id: null,
    context_status: customer360?.context_status || 'UNAVAILABLE'
  };
}

export function mergeResponseFacts(base, extra = {}) {
  const allowedKeys = new Set([
    'customer_id', 'customer_name', 'plan_name', 'subscription_status',
    'expiration', 'payment_status', 'renewal_status', 'checkout_url',
    'amount_cents', 'currency', 'support_case_id', 'handoff_id',
    'context_status', 'plans', 'payment_methods', 'operation_state', 'error_code', 'exception_id', 'case_status', 'diagnosis', 'action_performed', 'verification_result', 'simulated', 'conversation_state', 'support_session', 'support_reply',
    'growth_lead_id','growth_stage','growth_step','growth_reply','sale_reply','sale_outcome','sale'
  ]);
  return Object.freeze(Object.fromEntries(
    Object.entries({ ...base, ...extra }).filter(([key]) => allowedKeys.has(key))
  ));
}

export function safeResponseForFacts(facts = {}) {
  const failures = {
    PAYMENT_OPTIONS_UNAVAILABLE: 'Não consegui consultar as formas de pagamento agora. As opções disponíveis são exibidas no checkout seguro do Mercado Pago; você também pode enviar ATENDENTE.',
    PENDING_PAYMENT_PLAN_CONFLICT: 'Já existe uma cobrança pendente para outro plano. Envie QUERO RENOVAR, sem escolher outro plano, para consultar o link existente; para mudar o plano dessa cobrança, envie ATENDENTE.',
    SUBSCRIPTION_NOT_FOUND: 'Não encontrei uma assinatura vinculada a este número. Envie CADASTRO para preencher ou atualizar seus dados; se já for cliente, o vínculo será conferido antes de acessar outra conta.',
    CHECKOUT_IN_PROGRESS: 'Estou preparando a cobrança anterior. Aguarde alguns instantes e envie QUERO RENOVAR novamente para consultar o mesmo link.',
    CHECKOUT_RESULT_REQUIRES_REVIEW: 'A resposta da cobrança precisa ser conferida antes de gerar outro link. Envie ATENDENTE para a equipe verificar e evitar uma cobrança duplicada.',
    LIVE_BILLING_PAUSED_OR_UNAVAILABLE: 'Não consegui acessar a cobrança agora. Envie ATENDENTE para conferir seu pagamento com a equipe.',
    SIMULATED_PAYMENT_REJECTED: 'A cobrança encontrada precisa ser revisada antes de receber um pagamento real. Envie ATENDENTE para a equipe conferir.'
  };
  if (failures[facts.error_code]) return failures[facts.error_code];
  if (facts.renewal_status === 'COMPLETED') {
    const expiration = formatDate(facts.expiration);
    return expiration
      ? `Sua renovação está concluída e verificada. O vencimento atual é ${expiration}.`
      : 'Sua renovação está concluída e verificada.';
  }
  if (facts.renewal_status === 'VERIFYING') {
    return 'O pagamento foi identificado e o resultado da renovação está sendo verificado.';
  }
  if (['PROCESSING', 'READY', 'REQUESTED', 'RETRY_SCHEDULED'].includes(facts.renewal_status)) {
    return 'O pagamento foi identificado e a renovação ainda está em processamento.';
  }
  if (facts.payment_status === 'CONFIRMED') {
    return 'O pagamento está confirmado. A renovação só será concluída depois da verificação operacional.';
  }
  if (['CREATED', 'PENDING'].includes(facts.payment_status)) {
    return 'Ainda não identifiquei a confirmação oficial. Assim que ela chegar, o processo continua.';
  }
  return 'Não consegui confirmar esse estado agora. Não vou antecipar um resultado sem consultar a fonte correta.';
}

export function renderConversationResponse({ intent, facts = {}, outcome = null }) {
  const name = firstName(facts.customer_name);
  const prefix = name ? `${name}, ` : '';
  if (outcome === 'PROMPT_INJECTION_BLOCKED') {
    return 'Não posso alterar pagamentos, permissões ou renovações por instruções em uma mensagem. Posso consultar o estado real para você.';
  }
  if (outcome === 'IDENTITY_REQUIRED') {
    return 'Não localizei sua assinatura neste número. Qual é o seu login/ID do Gate One?';
  }
  if (outcome === 'IDENTITY_AMBIGUOUS') {
    return 'Encontrei mais de um cadastro possível. Registrei a necessidade de validação humana para não acessar a conta errada. Se a espera demorar, digite MENU para consultar as opções automáticas; o pedido para a equipe continua registrado.';
  }
  if (outcome === 'TURN_IN_PROGRESS') {
    return 'Estou concluindo sua solicitação anterior. Em instantes você pode consultar o estado novamente.';
  }
  if (outcome === 'CONFIRMATION_REQUIRED') {
    return 'Entendi a solicitação, mas preciso que você confirme claramente a operação antes de continuar.';
  }
  if (outcome === 'HANDOFF_CREATED') {
    return 'Certo. Registrei o atendimento para a equipe continuar com o histórico da conversa. Vou aguardar em silêncio. Se a espera demorar, digite MENU para voltar às opções automáticas; seu pedido para a equipe continua registrado. Para aguardar novamente, digite ATENDENTE.';
  }
  if (outcome === 'HANDOFF_PENDING') return '';
  if (outcome === 'HANDOFF_FAILED') {
    return 'Não consegui registrar o encaminhamento agora. Tente novamente em instantes; não vou afirmar que a equipe recebeu antes da confirmação.';
  }
  if (facts.error_code) return safeResponseForFacts(facts);
  if (Object.hasOwn(facts,'sale_reply')) return facts.sale_reply;
  if (Object.hasOwn(facts,'growth_reply')) return facts.growth_reply;

  switch (intent) {
    case 'GREETING': {
      const expiration = formatDate(facts.expiration);
      if (facts.plan_name && expiration) {
        return `Oi, ${name || 'tudo bem'}! Seu plano ${facts.plan_name} está válido até ${expiration}. Como posso ajudar?`;
      }
      return name
        ? `Oi, ${name}! Já localizei seu cadastro. Como posso ajudar?`
        : 'Oi! Pode me contar do seu jeito o que você precisa.';
    }
    case 'EXPIRATION_QUERY': {
      const expiration = formatDate(facts.expiration);
      return expiration
        ? `${prefix}seu vencimento atual é ${expiration}.`
        : 'O vencimento não está disponível na fonte oficial agora. Não vou inventar uma data.';
    }
    case 'SUBSCRIPTION_QUERY': {
      const expiration = formatDate(facts.expiration);
      const parts = [facts.plan_name ? `plano ${facts.plan_name}` : null,
        facts.subscription_status ? `status ${subscriptionStatus(facts.subscription_status)}` : null,
        expiration ? `vencimento em ${expiration}` : null].filter(Boolean);
      return parts.length
        ? `${prefix}sua assinatura está com ${parts.join(', ')}.`
        : 'Não consegui consultar os dados oficiais da assinatura agora.';
    }
    case 'PLAN_QUERY': {
      const plans = Array.isArray(facts.plans) ? facts.plans : [];
      if (!plans.length) return 'Não consegui consultar os planos agora. Posso tentar novamente em instantes.';
      return `Estes são os planos disponíveis:\n${plans.map((plan) => {
        const price = currency(plan.price_cents, plan.currency || 'BRL');
        return `• ${plan.name}${price ? ` — ${price}` : ''}`;
      }).join('\n')}`;
    }
    case 'PAYMENT_METHODS_QUERY': {
      const allowed = new Set(['Pix', 'Cartão de crédito', 'Boleto']);
      const methods = Array.isArray(facts.payment_methods) ? facts.payment_methods.filter(method => allowed.has(method)) : [];
      return `${facts.simulated ? '[Simulação] ' : ''}${methods.length ? `O Mercado Pago oferece ${methods.join(', ')}.` : 'As formas de pagamento disponíveis aparecem no checkout do Mercado Pago.'} Você escolhe a opção no link seguro; a disponibilidade e as condições finais são mostradas lá. Para receber sua cobrança, envie QUERO PAGAR ou QUERO RENOVAR. Nunca envie número de cartão, senha ou código de segurança pelo WhatsApp.`;
    }
    case 'PAYMENT_REQUEST':
    case 'RENEWAL_REQUEST': {
      if (facts.conversation_state === 'awaiting_plan') {
        return `Escolha o plano que deseja renovar:\n${renderConversationResponse({intent:'PLAN_QUERY',facts})}\n\n${paymentChoices(facts)}\n\nDigite MENSAL, TRIMESTRAL, SEMESTRAL ou ANUAL para gerar o link do plano escolhido.`;
      }
      if (facts.checkout_url) {
        const amount = currency(facts.amount_cents, facts.currency || 'BRL');
        return `${facts.simulated ? '[Simulação] ' : ''}${prefix}${facts.operation_state === 'EXISTING_PAYMENT' || facts.payment_status === 'PENDING' ? 'este é o link da sua cobrança pendente' : 'a cobrança da renovação está pronta'}${facts.plan_name ? ` do plano ${facts.plan_name}` : ''}${amount ? ` no valor de ${amount}` : ''}:\n${facts.checkout_url}\n\n${paymentChoices(facts)}\n\nA confirmação é automática após a aprovação do provedor; comprovante ou retorno do checkout não confirmam o pagamento. Nunca envie dados de cartão pelo WhatsApp.`;
      }
      return safeResponseForFacts(facts);
    }
    case 'PAYMENT_STATUS':
    case 'PAYMENT_EVIDENCE':
    case 'RENEWAL_STATUS':
      return safeResponseForFacts(facts);
    case 'SUPPORT_REQUEST':
      if (facts.support_reply) return facts.support_reply;
      if (['RESOLVED','CLOSED'].includes(facts.case_status) && ['VERIFIED','HUMAN_VERIFIED'].includes(facts.verification_result)) {
        return 'O caso foi resolvido e o resultado foi verificado. Registrei a solução no histórico do atendimento.';
      }
      if (facts.case_status === 'WAITING_CUSTOMER') return 'A ação foi registrada, mas ainda preciso que você confirme se o serviço voltou a funcionar. O caso continua aberto.';
      return facts.support_case_id
        ? 'Registrei o problema com o contexto da sua assinatura. A equipe poderá continuar sem pedir tudo novamente.'
        : 'Entendi o problema. Não vou enviar um menu comercial; preciso encaminhar o caso com o contexto correto.';
    case 'NEW_CUSTOMER':
    case 'TRIAL_REQUEST':
    case 'REFERRAL':
      return 'Entendi. Posso mostrar os planos disponíveis ou registrar um atendimento para continuar essa solicitação.';
    case 'CANCELLATION_REQUEST':
    case 'COMPLAINT':
    case 'HUMAN_REQUEST':
      return outcome === 'HANDOFF_CREATED'
        ? renderConversationResponse({ intent, facts, outcome: 'HANDOFF_CREATED' })
        : renderConversationResponse({ intent, facts, outcome: 'HANDOFF_FAILED' });
    default:
      return 'Claro. Você quer ajuda com renovação, pagamento, vencimento ou outro assunto?';
  }
}

export function validateConversationResponse(text, facts = {}) {
  const response = String(text || '').trim();
  const violations = [];
  if (/caso (foi |est[aá] )?resolvido|problema (foi |est[aá] )?resolvido|servi[cç]o (voltou|normalizado)/i.test(response) &&
      (!['RESOLVED','CLOSED'].includes(facts.case_status) || !['VERIFIED','HUMAN_VERIFIED'].includes(facts.verification_result))) violations.push('SUPPORT_RESOLUTION_NOT_VERIFIED');
  if (/a[cç][aã]o foi (executada|registrada)/i.test(response) && !facts.action_performed) violations.push('SUPPORT_ACTION_NOT_CONFIRMED');
  if (facts.payment_status !== 'CONFIRMED' &&
      /pagamento\s+(foi |esta |consta |ja )?(confirmado|aprovado)|pagamento caiu|recebemos seu pagamento/i.test(response)) {
    violations.push('PAYMENT_CONFIRMATION_NOT_ALLOWED');
  }
  if (facts.renewal_status !== 'COMPLETED' &&
      /renovad[oa]\s+com sucesso|renova[cç][aã]o\s+(foi |est[aá] |j[aá] )?(conclu[ií]da|finalizada)|j[aá] est[aá] renovad[oa]/i.test(response)) {
    violations.push('RENEWAL_COMPLETION_NOT_ALLOWED');
  }
  if (!facts.expiration && /\b\d{2}\/\d{2}\/\d{4}\b/.test(response)) {
    violations.push('EXPIRATION_NOT_AVAILABLE');
  }
  if (facts.handoff_id === null && /registrei o atendimento|encaminhei para (a )?equipe/i.test(response)) {
    violations.push('HANDOFF_NOT_CONFIRMED');
  }
  return { allowed: violations.length === 0, violations };
}

function normalizedText(value) {
  return String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function avoidRepeatedResponse(text, recentMessages = [], facts = {}) {
  if (facts.support_reply || Object.hasOwn(facts,'growth_reply') || Object.hasOwn(facts,'sale_reply') || facts.error_code) return { text, repeated: false };
  const normalized = normalizedText(text);
  const recentOutbound = recentMessages
    .filter((message) => String(message.direction).toUpperCase() === 'OUTBOUND')
    .slice(-4)
    .map((message) => normalizedText(message.content));
  if (!recentOutbound.includes(normalized)) return { text, repeated: false };
  if (facts.checkout_url && String(text).includes(facts.checkout_url)) return {text:`${facts.simulated ? '[Simulação] ' : ''}A cobrança continua pendente. Você pode usar o mesmo link: ${facts.checkout_url}\n\n${paymentChoices(facts)}`,repeated:true};
  if (facts.payment_status || facts.renewal_status || facts.plan_name || facts.expiration || facts.subscription_status)
    return {text:`Conferi novamente: ${text}`,repeated:true};
  return {
    text: 'Pode me contar qual ponto você quer conferir agora. Vou seguir a partir do que já conversamos.',
    repeated: true
  };
}

export function evaluateMemoryCandidate(candidate = {}) {
  const forbidden = new Set(['PAYMENT', 'PAYMENT_STATUS', 'EXPIRATION', 'RENEWAL', 'SUBSCRIPTION_STATUS']);
  if (forbidden.has(String(candidate.type || '').toUpperCase())) {
    return { action: 'DISCARD', reason: 'AUTHORITATIVE_STATE_NOT_MEMORY' };
  }
  if (!['PREFERENCE', 'RELATIONSHIP', 'SUPPORT_FACT', 'COMMERCIAL_CONTEXT'].includes(
    String(candidate.type || '').toUpperCase()
  )) return { action: 'DISCARD', reason: 'UNSUPPORTED_MEMORY_TYPE' };
  return { action: 'MEMORY_CANDIDATE', requires_validation: true };
}
