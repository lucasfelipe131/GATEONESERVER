import { createCommandCenter } from './command-center.js';
import { createNavigation } from './navigation.js';
import { createCampaigns } from './campaigns.js';
import { createAutomation } from './automation.js';
import { createInstagram } from './instagram.js';
import { createWhatsAppConnection } from './whatsapp-connection.js';
import { createStepUp } from './step-up.js';

const state = {
  user: null,
  summary: null,
  settings: null,
  analytics: null,
  chargeStatus: '',
  customers: [],
  conversations: [],
  identityLinks: [],
  plans: [],
  paymentCustomer: null,
  selectedCustomers: new Set()
};

const $ = (selector, parent = document) => parent.querySelector(selector);
const $$ = (selector, parent = document) => [...parent.querySelectorAll(selector)];
const money = (cents = 0) =>
  new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(cents / 100);
const date = (value) =>
  value ? new Intl.DateTimeFormat('pt-BR', { timeZone: 'UTC' }).format(new Date(`${value.slice(0, 10)}T12:00:00Z`)) : '—';
const dateTime = (value) =>
  value ? new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value)) : '—';
const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' })[character]);

const stepUp = createStepUp({ document });
let stepUpAuthenticationPending = false;
let stepUpSessionVersion = 0;

async function api(path, options = {}) {
  const { stepUpRetry = true, ...fetchOptions } = options;
  const headers = { ...(fetchOptions.headers || {}) };
  if (fetchOptions.body !== undefined && fetchOptions.body !== null && !(fetchOptions.body instanceof FormData) && !('Content-Type' in headers)) {
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...fetchOptions,
    headers
  });
  const body = await response.json().catch(() => ({}));
  if (response.status === 401 && !['/api/auth/login', '/api/auth/step-up'].includes(path)) showLogin();
  if (
    response.status === 403 &&
    body.code === 'STEP_UP_REQUIRED' &&
    stepUpRetry &&
    path !== '/api/auth/step-up'
  ) {
    if (stepUpAuthenticationPending) throw Object.assign(new Error('Já existe uma confirmação de segurança em andamento.'), {
      code: 'STEP_UP_BUSY'
    });
    stepUpAuthenticationPending = true;
    const sessionVersion = stepUpSessionVersion;
    let password;
    try {
      password = await stepUp.requestPassword();
      if (sessionVersion !== stepUpSessionVersion) throw new Error('Operação cancelada: a sessão foi encerrada.');
      try {
        await api('/api/auth/step-up', {
          method: 'POST',
          body: JSON.stringify({ password, capability: body.capability }),
          stepUpRetry: false
        });
      } finally {
        password = undefined;
      }
      if (sessionVersion !== stepUpSessionVersion) throw new Error('Operação cancelada: a sessão foi encerrada.');
      return await api(path, { ...options, stepUpRetry: false });
    } finally {
      password = undefined;
      stepUp.cancel();
      stepUpAuthenticationPending = false;
    }
  }
  if (!response.ok) throw Object.assign(new Error(body.error || body.message || 'Não foi possível concluir.'), {code: body.code});
  return body;
}

function toast(message, type = '') {
  const element = $('#toast');
  element.textContent = message;
  element.className = `toast show ${type}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (element.className = 'toast'), 3400);
}

function showLogin() {
  stepUpSessionVersion += 1;
  stepUp.cancel();
  whatsappConnection.leave();
  $('#loginShell').classList.remove('hidden');
  $('#appShell').classList.add('hidden');
  resetInstagramTokenStatus();
}

function showApp() {
  $('#loginShell').classList.add('hidden');
  $('#appShell').classList.remove('hidden');
  $('#adminName').textContent = state.user.name.split(/\s+/)[0];
  $('#avatar').textContent = state.user.name.slice(0, 1).toUpperCase();
  campaigns.updateAccess();
  automation.updateAccess();
  instagram.updateAccess();
  whatsappConnection.updateAccess();
  updateInstagramTokenStatusAccess();
}

const titles = {
  dashboard: ['OPERAÇÕES AUTÔNOMAS', 'GATE Command Center'],
  exceptions: ['INTERVENÇÃO HUMANA', 'Precisa de Você'],
  customers: ['BASE DE ASSINANTES', 'Clientes'],
  conversations: ['ATENDIMENTO HUMANIZADO', 'Atendimentos'],
  charges: ['APROVAÇÃO E PIX', 'Cobranças'],
  renewals: ['AUTOMAÇÃO BITPANEL', 'Renovações'],
  leads: ['VENDAS AUTOMÁTICAS', 'Captação'],
  campaigns: ['COMUNICAÇÃO COM CLIENTES', 'Campanhas'],
  agents: ['ATENDIMENTO E CRESCIMENTO', 'Agentes'],
  instagram: ['PRESENÇA DO GATE', 'Instagram'],
  assistant: ['INTELIGÊNCIA OPERACIONAL', 'Assistente IA'],
  settings: ['SEGURANÇA E INTEGRAÇÕES', 'Configurações']
};

const commandCenter=createCommandCenter({api,navigate,canManage:()=>state.user?.role==='admin'});
const navigation = createNavigation();
const hasCampaignCapability = (capability) => Array.isArray(state.user?.capabilities)
  ? state.user.capabilities.includes(capability)
  : state.user?.role === 'admin';
const campaigns = createCampaigns({
  api,
  toast,
  canRead: () => hasCampaignCapability('campaign.read'),
  canManage: () => hasCampaignCapability('campaign.manage')
});

const automation = createAutomation({api,toast,navigate,canRead:()=>hasCampaignCapability('automation.read'),canManage:()=>hasCampaignCapability('automation.manage')});
const instagram = createInstagram({api,toast,canRead:()=>hasCampaignCapability('social.read'),canManage:()=>hasCampaignCapability('social.manage')});
const whatsappConnection = createWhatsAppConnection({api,canManage:()=>state.user?.role==='admin' && hasCampaignCapability('integration.manage')});

async function navigate(page) {
  if (page === 'agents' && !hasCampaignCapability('automation.read')) return;
  if (page === 'instagram' && !hasCampaignCapability('social.read')) return;
  if (page === 'campaigns' && !hasCampaignCapability('campaign.read')) return;
  if (page !== 'settings') whatsappConnection.leave();
  $$('.nav-item').forEach((button) => button.classList.toggle('active', button.dataset.page === page));
  $$('.page').forEach((panel) => panel.classList.toggle('active', panel.dataset.pagePanel === page));
  $('#pageEyebrow').textContent = titles[page][0];
  $('#pageTitle').textContent = titles[page][1];
  navigation.close();
  if (page === 'dashboard') await loadDashboard();
  if (page === 'exceptions') await commandCenter.inbox(true);
  if (page === 'customers') await commandCenter.cases();
  if (page === 'conversations') await commandCenter.conversations();
  if (page === 'customers') await loadCustomers();
  if (page === 'conversations') await loadConversations();
  if (page === 'charges') await loadCharges();
  if (page === 'renewals') await loadRenewals();
  if (page === 'leads') await loadLeads();
  if (page === 'campaigns') await campaigns.load();
  if (page === 'agents') await automation.load();
  if (page === 'instagram') await instagram.load();
  if (page === 'assistant') await loadAssistant();
  if (page === 'settings') await loadSettings();
}

function statusTag(status) {
  const map = {
    active: ['Ativo', 'green'],
    paid: ['Pago', 'green'],
    completed: ['Concluída', 'green'],
    converted: ['Convertido', 'green'],
    sent: ['Enviada', 'blue'],
    approved: ['Aprovada', 'blue'],
    queued: ['Na fila', 'blue'],
    running: ['Executando', 'blue'],
    awaiting_approval: ['Aguardando aprovação', 'amber'],
    payment_pending: ['Aguardando Pix', 'amber'],
    new: ['Novo', 'blue'],
    engaged: ['Em conversa', 'blue'],
    simulated: ['Simulação', 'amber'],
    late: ['Atrasado', 'amber'],
    manual_review: ['Revisão manual', 'red'],
    failed: ['Falhou', 'red'],
    rejected: ['Rejeitada', 'red'],
    suspended: ['Suspenso', 'red'],
    cancelled: ['Cancelado', 'red']
  };
  const [label, color] = map[status] || [status || '—', ''];
  return `<span class="tag ${color}">${escapeHtml(label)}</span>`;
}

function stageTag(stage) {
  const map = {
    ready: ['Pronto / ativo', 'green'],
    create_login: ['Criar login', 'amber'],
    awaiting_payment: ['Aguardando pagamento', 'blue'],
    review: ['Revisar cadastro', 'red']
  };
  const [label, color] = map[stage] || map.ready;
  return `<span class="tag ${color}">${escapeHtml(label)}</span>`;
}

async function loadDashboard() {
  await commandCenter.dashboard();
  const [summary, charges, settings, analytics, planData] = await Promise.all([
    api('/api/admin/summary'),
    api('/api/admin/charges?status=awaiting_approval'),
    api('/api/admin/settings'),
    api('/api/admin/analytics'),
    api('/api/admin/plans')
  ]);
  state.summary = summary;
  state.settings = settings;
  state.analytics = analytics;
  state.plans = planData.plans;
  $('#metrics').innerHTML = [
    ['Clientes ativos', summary.customers, '◎', 'base total'],
    ['Para aprovar', summary.charges.awaiting, '◇', 'cobranças pendentes'],
    ['Renovações', summary.renewals, '↻', 'exigem atenção'],
    ['Receita do mês', money(summary.revenueCents), 'R$', 'pagamentos confirmados']
  ]
    .map(
      ([label, value, icon, note]) => `
      <article class="metric">
        <div class="metric-top"><span>${label}</span><span class="metric-icon">${icon}</span></div>
        <strong>${escapeHtml(value)}</strong><small>${note}</small>
      </article>`
    )
    .join('');
  renderOperationPriorities(summary, analytics);
  renderAutomationReadiness('#automationReadinessDashboard', settings);
  renderRevenueChart(analytics.revenueTrend);
  renderChargeChart(analytics.chargeStatus);
  renderExpirationChart(analytics.expirations);
  renderPlanCatalog(state.plans);
  $('#dashboardCharges').innerHTML = charges.charges.length
    ? charges.charges
        .slice(0, 5)
        .map(
          (charge) => `
          <div class="queue-row">
            <div><strong>${escapeHtml(charge.customer_name)}</strong><small>${escapeHtml(charge.plan_name)} · vence ${date(charge.due_on)}</small></div>
            <span class="queue-value">${money(charge.amount_cents)}</span>
          </div>`
        )
        .join('')
    : '<div class="empty">Nenhuma cobrança aguardando aprovação.</div>';
  renderIntegrations('#integrationStatus', settings.integrations);
  updateSafety(summary.settings.globalPause);
}

function renderPlanCatalog(plans) {
  $('#planCatalog').innerHTML = plans
    .filter((plan) => plan.active)
    .map(
      (plan) => `
        <div class="plan-summary-card ${plan.code === 'quarterly' ? 'featured' : ''}">
          <span>${escapeHtml(plan.duration_months)} ${plan.duration_months === 1 ? 'mês' : 'meses'}</span>
          <strong>${escapeHtml(plan.name)}</strong>
          <b>${money(plan.price_cents)}</b>
        </div>`
    )
    .join('');
}

async function ensurePlans() {
  if (state.plans.length) return state.plans;
  const result = await api('/api/admin/plans');
  state.plans = result.plans;
  return state.plans;
}

function fillPlanSelect(select, selectedCode = 'monthly') {
  select.innerHTML = state.plans
    .filter((plan) => plan.active)
    .map(
      (plan) =>
        `<option value="${escapeHtml(plan.code)}">${escapeHtml(plan.name)} — ${money(plan.price_cents)}</option>`
    )
    .join('');
  select.value = selectedCode;
}

function renderRevenueChart(points) {
  const max = Math.max(1, ...points.map((point) => Number(point.cents)));
  $('#revenueChart').innerHTML = points
    .map((point) => {
      const [year, month] = point.month.split('-').map(Number);
      const label = new Intl.DateTimeFormat('pt-BR', { month: 'short' })
        .format(new Date(Date.UTC(year, month - 1, 1)))
        .replace('.', '');
      const height = Math.max(4, Math.round((Number(point.cents) / max) * 100));
      return `
        <div class="bar-column" title="${money(point.cents)}">
          <span class="bar-value">${money(point.cents)}</span>
          <div class="bar-track"><i style="height:${height}%"></i></div>
          <strong>${escapeHtml(label)}</strong>
        </div>`;
    })
    .join('');
}

function renderChargeChart(items) {
  const colors = {
    paid: '#10a36a',
    sent: '#1769ff',
    approved: '#5d8dff',
    awaiting_approval: '#f2a93b',
    expired: '#aeb8c6',
    rejected: '#ef5b68',
    cancelled: '#7c8ba1',
    draft: '#b7c6dc'
  };
  const labels = {
    paid: 'Pagas',
    sent: 'Enviadas',
    approved: 'Aprovadas',
    awaiting_approval: 'Para aprovar',
    expired: 'Expiradas',
    rejected: 'Rejeitadas',
    cancelled: 'Canceladas',
    draft: 'Rascunhos'
  };
  const total = items.reduce((sum, item) => sum + Number(item.total), 0);
  if (!total) {
    $('#chargeChart').innerHTML = '<div class="empty">Ainda não há cobranças.</div>';
    return;
  }
  let angle = 0;
  const slices = items.map((item, index) => {
    const start = angle;
    angle += (Number(item.total) / total) * 360;
    return `${colors[item.status] || `hsl(${index * 47} 70% 55%)`} ${start}deg ${angle}deg`;
  });
  $('#chargeChart').innerHTML = `
    <div class="donut" style="background:conic-gradient(${slices.join(',')})">
      <div><strong>${total}</strong><span>cobranças</span></div>
    </div>
    <div class="chart-legend">
      ${items.map((item, index) => `
        <div><i style="background:${colors[item.status] || `hsl(${index * 47} 70% 55%)`}"></i>
        <span>${escapeHtml(labels[item.status] || item.status)}</span><strong>${item.total}</strong></div>
      `).join('')}
    </div>`;
}

function renderExpirationChart(expirations) {
  const items = [
    ['Atrasados', expirations.overdue, 'danger'],
    ['Até 7 dias', expirations.next7, 'warning'],
    ['8 a 15 dias', expirations.next15, 'primary'],
    ['16 a 30 dias', expirations.next30, 'calm']
  ];
  const max = Math.max(1, ...items.map((item) => Number(item[1])));
  $('#expirationChart').innerHTML = items
    .map(([label, value, color]) => `
      <div class="mini-bar">
        <div><span>${label}</span><strong>${value}</strong></div>
        <i><b class="${color}" style="width:${Math.round((Number(value) / max) * 100)}%"></b></i>
      </div>`)
    .join('');
}

function renderIntegrations(target, integrations) {
  const labels = {
    redis: ['Fila Redis', 'Processamento em segundo plano'],
    mercadoPago: ['Mercado Pago', 'Cobrança Pix e confirmação'],
    whatsapp: ['WhatsApp Gate One', 'QR, atendimento, Pix e notificações'],
    bitpanel: ['BitPanel', 'Renovação por navegador'],
    openai: ['OpenAI', 'Assistente do painel e WhatsApp']
  };
  $(target).innerHTML = Object.entries(labels)
    .map(
      ([key, [title, note]]) => `
      <div class="integration">
        <div><strong>${title}</strong><small>${note}</small></div>
        <span class="status-dot ${integrations[key] ? 'ready' : ''}">${integrations[key] ? 'Configurado' : 'Pendente'}</span>
      </div>`
    )
    .join('');
}

function updateSafety(paused) {
  const badge = $('#safetyBadge');
  badge.className = `safety-badge ${paused ? '' : 'live'}`;
  badge.innerHTML = `<span></span>${paused ? 'Automações pausadas' : 'Automações liberadas'}`;
}

function automationReadiness(settingsResult) {
  const settings = settingsResult?.settings || {};
  const integrations = settingsResult?.integrations || {};
  return [
    {
      ready: !settings.global_pause,
      label: 'Automações liberadas',
      note: settings.global_pause ? 'A pausa global está ligada.' : 'O fluxo pode processar novas tarefas.'
    },
    {
      ready: settings.payment_mode === 'live' && Boolean(settingsResult?.mercadoPago?.ready),
      label: 'Mercado Pago em produção',
      note: settings.payment_mode === 'live' && settingsResult?.mercadoPago?.ready
        ? 'Webhook e credenciais prontos para confirmar pagamentos.'
        : 'Falta ativar ou concluir a configuração de produção.'
    },
    {
      ready: settings.bitpanel_mode === 'live' && Boolean(integrations.bitpanel),
      label: 'BitPanel em modo real',
      note: settings.bitpanel_mode === 'live' && integrations.bitpanel
        ? 'Modo real configurado. Cada operação ainda depende do vínculo e do resultado verificados no BitPanel.'
        : 'Teste a conexão e ative o modo real.'
    },
    {
      ready: settings.renewal_requires_approval === true,
      label: 'Proteção das renovações',
      note: settings.renewal_requires_approval === true
        ? 'Exceções automáticas dependem da política validada. Confira a página Agentes.'
        : 'Confira os controles de revisão e a política na página Agentes.'
    },
    {
      ready: Boolean(integrations.whatsapp),
      label: 'WhatsApp configurado',
      note: integrations.whatsappQr
        ? 'Configuração por QR cadastrada. Confirme a sessão do WhatsApp.'
        : integrations.whatsappCloud
          ? 'Configuração da Cloud API cadastrada. Confirme a conexão na Meta.'
          : 'Conecte o serviço do WhatsApp para mensagens e confirmações.'
    }
  ];
}

function renderAutomationReadiness(target, settingsResult) {
  const element = $(target);
  if (!element) return;
  element.innerHTML = automationReadiness(settingsResult)
    .map(
      (item) => `
        <div class="readiness-step ${item.ready ? 'ready' : 'blocked'}">
          <span class="readiness-check">${item.ready ? '✓' : '!'}</span>
          <div><strong>${escapeHtml(item.label)}</strong><small>${escapeHtml(item.note)}</small></div>
        </div>`
    )
    .join('');
}

function renderOperationPriorities(summary, analytics) {
  const readiness = analytics.customerReadiness || {};
  const items = [
    {
      count: Number(summary.charges.awaiting || 0),
      icon: '◇',
      tone: 'warning',
      title: 'Cobranças aguardando aprovação',
      note: 'Revise antes de enviar o link ao cliente.',
      page: 'charges'
    },
    {
      count: Number(summary.renewals || 0),
      icon: '↻',
      tone: 'danger',
      title: 'Renovações exigindo atenção',
      note: 'Inclui falhas ou itens parados para revisão.',
      page: 'renewals'
    },
    {
      count: Number(analytics.expirations?.overdue || 0),
      icon: '!',
      tone: 'danger',
      title: 'Assinaturas vencidas',
      note: 'Priorize contato e regularização.',
      page: 'customers'
    },
    {
      count: Number(readiness.review_required || 0),
      icon: '◎',
      tone: 'warning',
      title: 'Cadastros para revisar',
      note: 'Complete vínculo, telefone ou classificação.',
      page: 'customers'
    }
  ].filter((item) => item.count > 0);
  const total = items.reduce((sum, item) => sum + item.count, 0);
  const count = $('#priorityCount');
  count.textContent = total ? `${total} ${total === 1 ? 'pendência' : 'pendências'}` : 'Tudo em dia';
  count.classList.toggle('clear', total === 0);
  $('#operationPriorities').innerHTML = items.length
    ? items.map((item) => `
        <div class="priority-item">
          <span class="priority-icon ${item.tone}">${item.icon}</span>
          <div><strong>${item.count} ${escapeHtml(item.title)}</strong><small>${escapeHtml(item.note)}</small></div>
          <button class="priority-link" data-priority-page="${item.page}">Abrir</button>
        </div>`).join('')
    : '<div class="empty">Nenhuma pendência crítica agora. A operação está organizada.</div>';
}

function updateCustomerSelection() {
  const count = state.selectedCustomers.size;
  $('#selectedCustomerCount').textContent = `${count} ${count === 1 ? 'selecionado' : 'selecionados'}`;
  $('#applyBulkStage').disabled = count === 0;
  const allVisible = state.customers.length > 0 && state.customers.every((customer) => state.selectedCustomers.has(customer.id));
  $('#selectAllCustomers').checked = allVisible;
}

async function loadCustomers(search = $('#customerSearch')?.value || '') {
  const params = new URLSearchParams({
    search,
    stage: $('#customerStageFilter')?.value || '',
    status: $('#customerStatusFilter')?.value || ''
  });
  const { customers } = await api(`/api/admin/customers?${params}`);
  state.customers = customers;
  state.selectedCustomers = new Set();
  $('#customersTable').innerHTML = customers.length
    ? customers
        .map(
          (customer) => `
          <tr>
            <td><input type="checkbox" data-select-customer="${escapeHtml(customer.id)}" aria-label="Selecionar ${escapeHtml(customer.name || customer.bitpanel_reference || 'cliente')}" /></td>
            <td><code title="${escapeHtml(customer.id)}">${escapeHtml(customer.id.slice(0, 8))}</code></td>
            <td class="client-cell"><strong>${escapeHtml(customer.name || 'A preencher')}</strong><small>${escapeHtml(customer.bitpanel_reference || 'Login a criar')} · ${customer.has_access_password ? 'Senha cadastrada' : 'Senha a cadastrar'} · ${escapeHtml(customer.whatsapp_masked || 'Telefone a preencher')}</small></td>
            <td>${escapeHtml(customer.plan_name || 'Sem plano')}</td>
            <td>${date(customer.expires_on)}</td>
            <td>${customer.bitpanel_list_id ? `<span class="tag blue">${escapeHtml(customer.bitpanel_list_id)}</span>` : '<span class="tag">Não vinculado</span>'}</td>
            <td>${stageTag(customer.operational_stage)}</td>
            <td>${statusTag(customer.status)}</td>
            <td><div class="table-actions"><button class="btn btn-primary btn-small" data-payment-customer="${escapeHtml(customer.id)}">Cobrar</button><button class="btn btn-secondary btn-small" data-edit-customer="${escapeHtml(customer.id)}">Editar</button><button class="btn btn-secondary btn-small" data-portal="${escapeHtml(customer.id)}">Acesso</button><button class="btn btn-danger btn-small" data-delete-customer="${escapeHtml(customer.id)}">Excluir</button></div></td>
          </tr>`
        )
        .join('')
    : '<tr><td colspan="9"><div class="empty">Nenhum cliente encontrado.</div></td></tr>';
  updateCustomerSelection();
}

function renderConversations(search = '') {
  const query = String(search || '').trim().toLocaleLowerCase('pt-BR');
  const conversations = state.conversations.filter((item) => {
    if (!query) return true;
    return [item.name, item.whatsapp_e164, item.last_message, item.latest_issue]
      .filter(Boolean)
      .some((value) => String(value).toLocaleLowerCase('pt-BR').includes(query));
  });
  const needingHuman = state.conversations.filter(
    (item) => item.conversation_state === 'support'
  ).length;
  const withIssues = state.conversations.filter((item) => Number(item.open_issues) > 0).length;
  $('#conversationSummary').innerHTML = [
    ['Conversas recentes', state.conversations.length],
    ['Com a equipe', needingHuman],
    ['Problemas abertos', withIssues]
  ].map(([label, value]) => `
      <article class="conversation-summary-card"><span>${escapeHtml(label)}</span><strong>${value}</strong></article>`)
    .join('');
  $('#conversationsList').innerHTML = conversations.length
    ? conversations.map((item) => {
        const phone = String(item.whatsapp_e164 || '').replace(/\D/g, '');
        const issue = Number(item.open_issues) > 0
          ? `<span class="issue-badge">${item.open_issues} ${Number(item.open_issues) === 1 ? 'problema aberto' : 'problemas abertos'}${item.latest_issue ? ` · ${escapeHtml(item.latest_issue)}` : ''}</span>`
          : '';
        return `
          <article class="conversation-card">
            <div class="conversation-person">
              <strong>${escapeHtml(item.name || 'Cliente sem nome confirmado')}</strong>
              <small>${escapeHtml(item.whatsapp_masked || 'Telefone não informado')} · ${stageTag(item.operational_stage)}</small>
              ${issue}
            </div>
            <div class="conversation-preview">
              <strong>${item.last_direction === 'inbound' ? 'Cliente escreveu' : 'Gate One respondeu'}</strong>
              <p title="${escapeHtml(item.last_message || '')}">${escapeHtml(item.last_message || 'Sem texto disponível')}</p>
              <small>${dateTime(item.last_message_at)}${item.conversation_state === 'support' ? ' · aguardando equipe' : ''}</small>
            </div>
            <div class="conversation-actions">
              ${phone ? `<a class="btn btn-secondary btn-small" href="https://wa.me/${phone}" target="_blank" rel="noreferrer">Abrir WhatsApp ↗</a>` : ''}
            </div>
          </article>`;
      }).join('')
    : '<div class="empty">Nenhum atendimento corresponde à busca.</div>';
}

const identityLinkReasons = Object.freeze({
  login_already_has_phone: 'Este login já está associado a outro telefone.',
  portal_identity_claim: 'O cliente informou um login na área do cliente; confira o vínculo.',
  self_registration_unverified: 'O cliente informou um login durante o cadastro; a identidade precisa ser conferida.',
  historical_scan_source_binding_unverified: 'Não foi possível confirmar a quem pertence o telefone no histórico.',
  historical_scan_duplicate_login: 'Há mais de um cadastro com este login.',
  historical_scan_target_not_found: 'O login do histórico não foi encontrado entre os cadastros.',
  historical_scan_target_access_unverified: 'Os dados deste acesso precisam ser conferidos.',
  historical_scan_duplicate_provider_list: 'O mesmo acesso do fornecedor aparece em mais de um cadastro.',
  historical_scan_target_has_other_phone: 'O histórico aponta para um login que já possui outro telefone.',
  historical_scan_historical_recipient_unverified: 'O histórico não comprova o telefone que recebeu os dados de acesso.',
  historical_scan_contact_permission_conflict: 'O vínculo pode afetar uma recusa de contato ou uma autorização existente.',
  historical_scan_source_has_protected_history: 'O cadastro de origem possui registros que precisam ser preservados.',
  historical_scan_phone_identity_conflict: 'Há identidades de telefone conflitantes entre os cadastros.',
  historical_scan_confirmed_identity_conflict: 'Este vínculo entra em conflito com uma associação já confirmada.',
  historical_scan_existing_pending_review: 'Já existe uma revisão pendente relacionada a este vínculo.',
  historical_scan_stored_access_unreadable: 'Não foi possível conferir os dados de acesso salvos.',
  historical_scan_stored_password_mismatch: 'Os dados de acesso do histórico não conferem com os dados salvos.',
  historical_scan_provider_access_mismatch: 'A consulta ao fornecedor não confirmou os dados do histórico.',
  historical_scan_multiple_accesses_for_phone: 'O histórico associa este telefone a mais de um login.',
  historical_scan_multiple_phones_for_access: 'O histórico associa este login a mais de um telefone.',
  historical_scan_fresh_verification_required: 'O vínculo encontrado no histórico precisa de uma confirmação atual.'
});

function identityLinkReason(reason) {
  return Object.hasOwn(identityLinkReasons, reason) ? identityLinkReasons[reason] : 'O vínculo precisa ser conferido pela equipe.';
}

function renderIdentityLinks() {
  const links = state.identityLinks || [];
  $('#identityReviewCount').textContent = `${links.length} ${links.length === 1 ? 'pendente' : 'pendentes'}`;
  $('#identityReviewList').innerHTML = links.length
    ? links.map((item) => `
        <div class="identity-review-item">
          <div><strong>${escapeHtml(item.claimed_login)}</strong><small>Telefone: ${escapeHtml(item.whatsapp_masked || 'não informado')}</small></div>
          <div><strong>${escapeHtml(item.candidate_name || 'Cadastro a conferir')}</strong><small>${escapeHtml(identityLinkReason(item.reason))}</small></div>
          <button class="btn btn-secondary btn-small" data-reject-identity="${escapeHtml(item.id)}">Arquivar</button>
        </div>`).join('')
    : '<div class="empty">Nenhum vínculo pendente para revisão.</div>';
}

async function loadConversations() {
  const [{ conversations }, { links }] = await Promise.all([
    api('/api/admin/conversations'),
    api('/api/admin/identity-links')
  ]);
  state.conversations = conversations;
  state.identityLinks = links;
  renderConversations($('#conversationSearch')?.value || '');
  renderIdentityLinks();
}

async function loadCharges(status = state.chargeStatus) {
  state.chargeStatus = status;
  const { charges } = await api(`/api/admin/charges?status=${encodeURIComponent(status)}`);
  $('#chargesList').innerHTML = charges.length
    ? charges
        .map(
          (charge) => `
          <article class="action-card">
            <div class="card-head">
              <div><h3>${escapeHtml(charge.customer_name)}</h3><p>${escapeHtml(charge.whatsapp_masked)} · ${escapeHtml(charge.plan_name)}</p></div>
              ${statusTag(charge.status)}
            </div>
            <div class="card-meta">
              <div><span>Estágio</span><strong>${escapeHtml(charge.stage.toUpperCase())}</strong></div>
              <div><span>Vencimento</span><strong>${date(charge.due_on)}</strong></div>
              <div><span>Valor</span><strong>${money(charge.amount_cents)}</strong></div>
            </div>
            <div class="card-body">${escapeHtml(charge.message_text)}</div>
            <div class="card-actions">
              ${charge.status === 'awaiting_approval' ? `<button class="btn btn-danger" data-reject="${charge.id}">Rejeitar</button><button class="btn btn-success" data-approve="${charge.id}">Aprovar e enviar</button>` : ''}
              ${['approved', 'sent'].includes(charge.status) ? `<button class="btn btn-secondary" data-paid="${charge.id}">Confirmar pagamento manual</button>` : ''}
            </div>
          </article>`
        )
        .join('')
    : '<div class="empty">Nenhuma cobrança neste filtro.</div>';
}

async function loadRenewals() {
  const [{ renewals }, analytics] = await Promise.all([
    api('/api/admin/renewals'),
    api('/api/admin/analytics')
  ]);
  const queued = (analytics.renewalStatus || [])
    .filter((item) => ['queued', 'running'].includes(item.status))
    .reduce((sum, item) => sum + Number(item.total), 0);
  $('#renewalMetrics').innerHTML = [
    ['Automação', analytics.automation.active ? 'Ativa' : 'Pausada', '↻', analytics.automation.active ? 'pagamento → BitPanel' : 'revise as configurações'],
    ['Na fila', queued, '◇', 'aguardando o worker'],
    ['Concluídas (30d)', analytics.automation.completed_30d, '✓', 'renovações confirmadas'],
    ['Taxa de sucesso', analytics.automation.successRate30d == null ? '—' : `${analytics.automation.successRate30d}%`, '%', `${analytics.automation.failed_30d} falha(s) em 30 dias`]
  ].map(([label, value, icon, note]) => `
    <article class="metric">
      <div class="metric-top"><span>${label}</span><span class="metric-icon">${icon}</span></div>
      <strong>${escapeHtml(value)}</strong><small>${escapeHtml(note)}</small>
    </article>`).join('');
  const notice = $('#renewalNotice');
  notice.classList.toggle('success', analytics.automation.active);
  notice.innerHTML = analytics.automation.active
    ? '<span>✓</span><div><strong>Renovação automática ativa</strong><p>Pagamento confirmado pelo Mercado Pago entra na fila do BitPanel sem aprovação manual. Somente clientes elegíveis do Gate One Pro Server.</p></div>'
    : '<span>🛡</span><div><strong>Automação protegida ou pausada</strong><p>Para automatizar: Mercado Pago real, BitPanel real, pausa global desligada e “Renovar automaticamente” ativado.</p></div>';
  $('#renewalsList').innerHTML = renewals.length
    ? renewals
        .map(
          (renewal) => `
          <article class="action-card">
            <div class="card-head">
              <div><h3>${escapeHtml(renewal.customer_name)}</h3><p>${renewal.operation === 'provision' ? 'Novo cadastro' : 'Renovação'} · ${escapeHtml(renewal.plan_name)} · ${renewal.duration_months} ${renewal.duration_months === 1 ? 'mês' : 'meses'}</p></div>
              ${statusTag(renewal.status)}
            </div>
            <div class="card-meta">
              <div><span>Validade atual</span><strong>${date(renewal.expires_on)}</strong></div>
              <div><span>Lista BitPanel</span><strong>${escapeHtml(renewal.bitpanel_list_id || 'Pendente')}</strong></div>
              <div><span>Tentativas</span><strong>${renewal.attempts}</strong></div>
            </div>
            ${renewal.error ? `<div class="card-body">${escapeHtml(renewal.error)}</div>` : ''}
            <div class="card-actions">
              ${['awaiting_approval', 'manual_review', 'simulated'].includes(renewal.status) ? `<button class="btn btn-success" data-renew="${renewal.id}">${renewal.operation === 'provision' ? 'Aprovar cadastro' : 'Aprovar renovação'}</button>` : ''}
            </div>
          </article>`
        )
        .join('')
    : '<div class="empty">Nenhuma renovação aguardando ação.</div>';
}

function renderAssistantMessages(messages) {
  $('#assistantMessages').innerHTML = messages.length
    ? messages.map((message) => `
        <div class="chat-message ${message.role === 'assistant' ? 'assistant' : 'user'}">
          <strong>${message.role === 'assistant' ? 'Assistente Gate One' : 'Você'}</strong>
          <p>${escapeHtml(message.content)}</p>
          ${message.model ? `<small>${escapeHtml(message.model)}</small>` : ''}
        </div>`).join('')
    : '<div class="empty">Faça uma pergunta ou use um dos atalhos ao lado.</div>';
  $('#assistantMessages').scrollTop = $('#assistantMessages').scrollHeight;
}

async function loadAssistant() {
  const [history, settings] = await Promise.all([
    api('/api/admin/ai/history'),
    api('/api/admin/settings')
  ]);
  state.settings = settings;
  const ready = Boolean(settings.integrations.openai && settings.settings.ai_admin_enabled);
  const status = $('#assistantStatus');
  status.className = `status-dot ${ready ? 'ready' : ''}`;
  status.textContent = ready ? 'IA pronta' : 'Configure em Ajustes';
  $('#assistantForm button').disabled = !ready;
  renderAssistantMessages(history.messages);
}

async function loadLeads() {
  const { leads } = await api('/api/admin/leads');
  $('#leadsTable').innerHTML = leads.length
    ? leads
        .map(
          (lead) => `
          <tr>
            <td class="client-cell"><strong>${escapeHtml(lead.name || 'Sem nome')}</strong><small>${escapeHtml(lead.whatsapp_masked || 'Sem WhatsApp')}</small></td>
            <td>${escapeHtml(lead.source)}</td>
            <td>${escapeHtml(lead.desired_plan || 'A definir')}</td>
            <td>${statusTag(lead.status)}</td>
            <td>${dateTime(lead.created_at)}</td>
          </tr>`
        )
        .join('')
    : '<tr><td colspan="5"><div class="empty">Nenhum lead captado ainda.</div></td></tr>';
}

let instagramTokenStatusRequest = 0;
let instagramTokenStatusChecking = false;

function canCheckInstagramTokenStatus() {
  return state.user?.role === 'admin' && hasCampaignCapability('integration.manage') &&
    !$('#appShell').classList.contains('hidden');
}

function updateInstagramTokenStatusAccess() {
  const button = $('#instagramTokenCheck');
  button.hidden = !canCheckInstagramTokenStatus();
  button.disabled = instagramTokenStatusChecking || !canCheckInstagramTokenStatus();
}

function resetInstagramTokenStatus() {
  instagramTokenStatusRequest += 1;
  instagramTokenStatusChecking = false;
  const status = $('#instagramTokenStatus');
  status.dataset.state = 'idle';
  status.textContent = 'Confira a validade do token salvo no GATE. Esta consulta preserva os campos ainda não salvos.';
  updateInstagramTokenStatusAccess();
}

function instagramTokenStatusDateTime(value) {
  if (typeof value !== 'string' || !value) return null;
  const instant = new Date(value);
  if (!Number.isFinite(instant.getTime())) return null;
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short'
  }).format(instant);
}

function renderInstagramTokenStatus(result) {
  const status = $('#instagramTokenStatus');
  const unavailable = {
    NOT_CONFIGURED: 'Salve a conexão do Instagram antes de conferir a validade do token.',
    APP_ID_REQUIRED: 'Configure o app Meta da integração no GATE para conferir a validade.',
    LOGIN_TYPE_UNSUPPORTED: 'A conferência de validade não está disponível para esta modalidade de conexão.',
    CONFIG_INVALID: 'Revise a configuração da integração do Instagram para conferir a validade.',
    PROVIDER_DENIED: 'A Meta recusou a consulta de validade com as credenciais disponíveis. A data não foi confirmada.',
    PROVIDER_RATE_LIMITED: 'A Meta limitou as consultas. Aguarde antes de tentar novamente.',
    PROVIDER_UNAVAILABLE: 'Não foi possível obter a validade na Meta nesta conferência. Tente novamente mais tarde.',
    PROVIDER_RESPONSE_INVALID: 'Não foi possível confirmar os dados de validade retornados pela Meta.',
    APP_MISMATCH: 'O token pertence a outro app da Meta. Revise o token e o app configurados no GATE.',
    ACCOUNT_MISMATCH: 'A conta do token não corresponde à conta do Instagram configurada. Revise a integração.'
  };
  const verified = result?.availability === 'verified' && typeof result.isValid === 'boolean';
  const parts = [];
  status.dataset.state = verified ? result.isValid ? 'verified' : 'invalid' : 'unavailable';
  if (!verified) {
    parts.push(Object.hasOwn(unavailable, result?.reason) ? unavailable[result.reason] :
      'Não foi possível conferir a validade do token agora.');
  } else {
    parts.push(result.isValid ? 'Token válido nesta conferência.' :
      result.reason === 'EXPIRED' ? 'O token expirou. Atualize a conexão do Instagram.' :
      result.reason === 'DATA_ACCESS_EXPIRED' ? 'O acesso aos dados expirou. Atualize a conexão do Instagram.' :
      'O token está inválido. Atualize a conexão do Instagram.');
    const expiresAt = instagramTokenStatusDateTime(result.expiresAt);
    if (result.expiryKind === 'timestamp' && expiresAt) parts.push(`Expira em ${expiresAt}.`);
    else if (result.expiryKind === 'none') parts.push('Sem expiração por tempo informada pela Meta.');
    else parts.push('A Meta não informou uma data de expiração confirmada.');
    const dataAccessExpiresAt = instagramTokenStatusDateTime(result.dataAccessExpiresAt);
    if (dataAccessExpiresAt) parts.push(`Acesso aos dados até ${dataAccessExpiresAt}.`);
    if (typeof result.appId === 'string' && /^[1-9]\d{0,30}$/.test(result.appId)) {
      parts.push(`App Meta: ${result.appId}.`);
    }
  }
  const checkedAt = instagramTokenStatusDateTime(result?.checkedAt);
  if (checkedAt) parts.push(`Conferência em ${checkedAt}. Horários de Brasília (America/Sao_Paulo).`);
  parts.push('O acesso pode terminar antes da data informada se houver revogação.');
  status.textContent = parts.join(' ');
}

async function checkInstagramTokenStatus() {
  if (!canCheckInstagramTokenStatus() || instagramTokenStatusChecking) return;
  const requestId = ++instagramTokenStatusRequest;
  instagramTokenStatusChecking = true;
  updateInstagramTokenStatusAccess();
  const status = $('#instagramTokenStatus');
  status.dataset.state = 'checking';
  status.textContent = 'Conferindo a validade do token salvo no GATE…';
  try {
    const result = await api('/api/admin/integrations/instagram/token-status', {
      method: 'POST', body: JSON.stringify({})
    });
    if (requestId === instagramTokenStatusRequest) renderInstagramTokenStatus(result);
  } catch (error) {
    if (requestId === instagramTokenStatusRequest) {
      status.dataset.state = 'unavailable';
      status.textContent = ['RATE_LIMITED', 'FST_ERR_RATE_LIMIT'].includes(error?.code)
        ? 'O limite de consultas foi atingido. Aguarde antes de conferir novamente.'
        : 'Não foi possível conferir a validade do token agora. A consulta não alterou a integração salva.';
    }
  } finally {
    if (requestId === instagramTokenStatusRequest) {
      instagramTokenStatusChecking = false;
      updateInstagramTokenStatusAccess();
    }
  }
}

$('#instagramTokenCheck').addEventListener('click', checkInstagramTokenStatus);

function bitPanelWatchMessage(watch) {
  const enabled = watch?.enabled === true;
  const observation = watch?.state;
  const messages = {
    SESSION_REQUIRED: 'Atualize a sessão autenticada do BitPanel para permitir as consultas no servidor.',
    UNAVAILABLE: 'O servidor não conseguiu conferir os chamados e a API nesta consulta.',
    API_DISABLED: 'Consulta concluída no servidor. A API do BitPanel continua desativada.',
    REPLY_RECEIVED: 'Há resposta em um dos chamados do BitPanel. A orientação precisa ser analisada para continuar a integração.',
    API_ACCESS_CHANGED_UNVERIFIED: 'O acesso à API mudou. A liberação precisa ser validada antes de continuar a integração.'
  };
  const message = Object.hasOwn(messages, observation?.status)
    ? messages[observation.status] : messages.UNAVAILABLE;
  let text = !enabled
    ? 'Acompanhamento no servidor: desativado.'
    : !observation
      ? 'Acompanhamento no servidor configurado. Aguardando a primeira consulta.'
      : `Acompanhamento no servidor: ${message}`;
  const checkedAt = observation?.checkedAt;
  if (typeof checkedAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(checkedAt) && Number.isFinite(Date.parse(checkedAt))) {
    text += ` Última consulta: ${new Intl.DateTimeFormat('pt-BR', {
      dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo'
    }).format(new Date(checkedAt))} (Brasília).`;
  }
  return `${text} A ativação de cadastros e renovações é validada separadamente.`;
}

function renderBitPanelWatch(watch) {
  const element = $('#bitpanelWatchStatus');
  if (element) element.textContent = bitPanelWatchMessage(watch);
}

async function loadSettings() {
  const result = await api('/api/admin/settings');
  state.settings = result;
  const settings = result.settings;
  const instagramConfig = result.instagramConfig || {};
  for (const [field,key] of Object.entries({INSTAGRAM_ACCOUNT_ID:'accountId',INSTAGRAM_LOGIN_TYPE:'loginType',INSTAGRAM_GRAPH_VERSION:'graphVersion',INSTAGRAM_MEDIA_ALLOWED_HOSTS:'mediaAllowedHosts'})) {
    const input = document.querySelector(`[data-provider="instagram"] [name="${field}"]`);
    if (input && instagramConfig[key] !== undefined) input.value = instagramConfig[key];
  }
  $('#globalPause').checked = Boolean(settings.global_pause);
  $('#salesMode').value = settings.sales_mode || 'approval';
  $('#paymentMode').value = settings.payment_mode || 'simulation';
  $('#whatsappMode').value = settings.whatsapp_mode || 'simulation';
  $('#bitpanelMode').value = settings.bitpanel_mode || 'disabled';
  $('#automaticRenewal').checked = settings.renewal_requires_approval === false;
  $('#aiAdminEnabled').checked = settings.ai_admin_enabled === true;
  $('#aiWhatsappEnabled').checked = settings.ai_whatsapp_enabled === true;
  $('#privacyController').value=settings.privacy_controller_name || '';
  $('#privacyContact').value=settings.privacy_contact || '';
  renderIntegrations('#settingsIntegrations', result.integrations);
  $('#bitpanelSessionStatus').textContent = result.integrations.bitpanelSession
    ? 'Sessão autenticada protegida e pronta para teste.'
    : 'Nenhuma sessão autenticada importada. Gere o arquivo no computador onde você acessa o BitPanel.';
  renderBitPanelWatch(result.bitpanelWatch);
  renderAutomationReadiness('#automationReadinessSettings', result);
  updateSafety(settings.global_pause);
  updateInstagramTokenStatusAccess();
  if ($('[data-page-panel="settings"]').classList.contains('active') && !$('#appShell').classList.contains('hidden')) await whatsappConnection.load();
}

$('#loginForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('button[type="submit"]', event.currentTarget);
  button.disabled = true;
  $('#loginError').textContent = '';
  try {
    const values = Object.fromEntries(new FormData(event.currentTarget));
    const result = await api('/api/auth/login', { method: 'POST', body: JSON.stringify(values) });
    state.user = result.user;
    showApp();
    await navigate('dashboard');
  } catch (error) {
    $('#loginError').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

$('#logoutButton').addEventListener('click', async () => {
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  showLogin();
});

$$('.nav-item').forEach((button) => button.addEventListener('click', () => navigate(button.dataset.page)));
$$('[data-go]').forEach((button) => button.addEventListener('click', () => navigate(button.dataset.go)));
$('#operationPriorities').addEventListener('click', (event) => {
  const button = event.target.closest('[data-priority-page]');
  if (button) navigate(button.dataset.priorityPage);
});
$('#conversationSearch').addEventListener('input', (event) => renderConversations(event.target.value));

$('#scanButton').addEventListener('click', async (event) => {
  event.currentTarget.disabled = true;
  try {
    const stats = await api('/api/admin/billing/scan', { method: 'POST' });
    toast(`${stats.created} cobrança(s) preparada(s); ${stats.checked} assinatura(s) verificadas.`);
    await loadDashboard();
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    event.currentTarget.disabled = false;
  }
});

let searchTimer;
$('#customerSearch').addEventListener('input', (event) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadCustomers(event.target.value), 250);
});
$('#customerStageFilter').addEventListener('change', () => loadCustomers());
$('#customerStatusFilter').addEventListener('change', () => loadCustomers());

$('#selectAllCustomers').addEventListener('change', (event) => {
  state.selectedCustomers = event.target.checked
    ? new Set(state.customers.map((customer) => customer.id))
    : new Set();
  $$('[data-select-customer]', $('#customersTable')).forEach((checkbox) => {
    checkbox.checked = event.target.checked;
  });
  updateCustomerSelection();
});

$('#customersTable').addEventListener('change', (event) => {
  const checkbox = event.target.closest('[data-select-customer]');
  if (!checkbox) return;
  if (checkbox.checked) state.selectedCustomers.add(checkbox.dataset.selectCustomer);
  else state.selectedCustomers.delete(checkbox.dataset.selectCustomer);
  updateCustomerSelection();
});

$('#applyBulkStage').addEventListener('click', async (event) => {
  if (!state.selectedCustomers.size) return;
  event.currentTarget.disabled = true;
  try {
    const result = await api('/api/admin/customers/operational-stage', {
      method: 'PATCH',
      body: JSON.stringify({
        customerIds: [...state.selectedCustomers],
        operationalStage: $('#bulkOperationalStage').value
      })
    });
    toast(`${result.updated} cliente(s) classificado(s).`);
    await loadCustomers();
  } catch (error) {
    toast(error.message, 'error');
    updateCustomerSelection();
  }
});

$('#customersTable').addEventListener('click', async (event) => {
  const paymentButton = event.target.closest('[data-payment-customer]');
  if (paymentButton) {
    const customer = state.customers.find((item) => item.id === paymentButton.dataset.paymentCustomer);
    if (!customer) return;
    paymentButton.disabled = true;
    try {
      await ensurePlans();
      state.paymentCustomer = customer;
      const form = $('#paymentLinkForm');
      form.elements.customerId.value = customer.id;
      fillPlanSelect(form.elements.planCode, customer.plan_code || 'monthly');
      $('#paymentCustomerName').textContent = `${customer.name || customer.bitpanel_reference || 'Cliente'} · plano atual ${customer.plan_name || 'não informado'}`;
      $('#paymentLinkError').textContent = '';
      $('#paymentLinkResult').classList.add('hidden');
      $('#paymentLinkDialog').showModal();
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      paymentButton.disabled = false;
    }
    return;
  }
  const editButton = event.target.closest('[data-edit-customer]');
  if (editButton) {
    const customer = state.customers.find((item) => item.id === editButton.dataset.editCustomer);
    if (!customer) return;
    const form = $('#editCustomerForm');
    form.elements.customerId.value = customer.id;
    form.elements.name.value = customer.name || '';
    form.elements.whatsapp.value = customer.whatsapp_e164 || '';
    form.elements.planCode.value = customer.plan_code || 'monthly';
    form.elements.expiresOn.value = customer.expires_on?.slice(0, 10) || '';
    form.elements.status.value = customer.status || 'active';
    form.elements.bitpanelListId.value = customer.bitpanel_list_id || '';
    form.elements.bitpanelReference.value = customer.bitpanel_reference || '';
    form.elements.accessPassword.value = '';
    form.elements.accessPassword.placeholder = customer.has_access_password
      ? 'Senha cadastrada — deixe vazio para manter'
      : 'Cadastre a senha IPTV';
    form.elements.operationalStage.value = customer.operational_stage || 'ready';
    form.elements.bitpanelOwner.value = customer.bitpanel_owner || 'Gate One Pro Server';
    form.elements.consentContact.checked = Boolean(customer.consent_contact);
    $('#editCustomerError').textContent = '';
    $('#editCustomerDialog').showModal();
    return;
  }
  const deleteButton = event.target.closest('[data-delete-customer]');
  if (deleteButton) {
    const customer = state.customers.find((item) => item.id === deleteButton.dataset.deleteCustomer);
    if (!customer || !window.confirm(`Excluir definitivamente ${customer.name || customer.bitpanel_reference || 'este cliente'}? Cobranças, assinaturas e histórico vinculados também serão removidos.`)) return;
    deleteButton.disabled = true;
    try {
      await api(`/api/admin/customers/${customer.id}`, { method: 'DELETE' });
      toast('Cliente excluído com sucesso.');
      await loadCustomers($('#customerSearch').value);
    } catch (error) {
      toast(error.message, 'error');
      deleteButton.disabled = false;
    }
    return;
  }
  const button = event.target.closest('[data-portal]');
  if (!button) return;
  button.disabled = true;
  try {
    const result = await api(`/api/admin/customers/${button.dataset.portal}/portal-link`, {
      method: 'POST'
    });
    try {
      await navigator.clipboard.writeText(result.portalUrl);
      toast('Link da área do cliente copiado.');
    } catch {
      window.prompt('Copie o link da área do cliente:', result.portalUrl);
    }
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    button.disabled = false;
  }
});

$('#paymentLinkForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = $('#generatePaymentLink');
  const customer = state.paymentCustomer;
  button.disabled = true;
  $('#paymentLinkError').textContent = '';
  try {
    const result = await api(`/api/admin/customers/${form.elements.customerId.value}/payment-link`, {
      method: 'POST',
      body: JSON.stringify({ planCode: form.elements.planCode.value })
    });
    const link = result.checkoutUrl;
    const message = [
      `Olá, ${(customer?.name || 'cliente').split(/\s+/)[0]}!`,
      `Seu link seguro para renovar o plano ${result.planName} (${money(result.amountCents)}) está pronto:`,
      link,
      'Após o pagamento, a confirmação será processada automaticamente pelo Gate One.'
    ].join('\n');
    $('#paymentLinkValue').value = link;
    $('#openPaymentLink').href = link;
    const phone = String(customer?.whatsapp_e164 || '').replace(/\D/g, '');
    $('#sendPaymentWhatsApp').href = phone
      ? `https://wa.me/${phone}?text=${encodeURIComponent(message)}`
      : `https://wa.me/?text=${encodeURIComponent(message)}`;
    $('#paymentLinkResult').classList.remove('hidden');
    toast(result.reused ? 'Link recente reaproveitado.' : 'Link Mercado Pago criado.');
  } catch (error) {
    $('#paymentLinkError').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

$('#copyPaymentLink').addEventListener('click', async () => {
  const link = $('#paymentLinkValue').value;
  if (!link) return;
  try {
    await navigator.clipboard.writeText(link);
    toast('Link de pagamento copiado.');
  } catch {
    $('#paymentLinkValue').select();
    document.execCommand('copy');
    toast('Link de pagamento copiado.');
  }
});

$$('[data-close-payment-dialog]').forEach((button) => {
  button.addEventListener('click', () => $('#paymentLinkDialog').close());
});

$('#newCustomerButton').addEventListener('click', () => $('#customerDialog').showModal());
$('#editCustomerForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form));
  const customerId = data.customerId;
  delete data.customerId;
  data.consentContact = form.elements.consentContact.checked;
  $('#editCustomerError').textContent = '';
  try {
    await api(`/api/admin/customers/${customerId}`, {
      method: 'PATCH',
      body: JSON.stringify(data)
    });
    $('#editCustomerDialog').close();
    toast('Cliente atualizado com sucesso.');
    await loadCustomers($('#customerSearch').value);
  } catch (error) {
    $('#editCustomerError').textContent = error.message;
  }
});
$('#customerForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form));
  data.consentContact = form.elements.consentContact.checked;
  $('#customerError').textContent = '';
  try {
    const result = await api('/api/admin/customers', { method: 'POST', body: JSON.stringify(data) });
    $('#customerDialog').close();
    form.reset();
    toast(`Cliente salvo. Link da área do cliente: ${result.portalUrl}`);
    await loadCustomers();
  } catch (error) {
    $('#customerError').textContent = error.message;
  }
});

$('#importButton').addEventListener('click', () => $('#importDialog').showModal());
$('#importSpreadsheetButton').addEventListener('click', () => $('#spreadsheetDialog').showModal());
$('#spreadsheetForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = $('button[type="submit"]', form);
  $('#spreadsheetError').textContent = '';
  button.disabled = true;
  try {
    const result = await api('/api/admin/customers/import-spreadsheet', {
      method: 'POST',
      body: new FormData(form)
    });
    $('#spreadsheetDialog').close();
    form.reset();
    toast(`${result.imported} cliente(s) processado(s); ${result.errors.length} erro(s).`);
    await loadCustomers();
  } catch (error) {
    $('#spreadsheetError').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
$('#syncBitPanelButton').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const result = await api('/api/admin/customers/sync-bitpanel', {
      method: 'POST',
      body: JSON.stringify({})
    });
    toast(`${result.found} lista(s) encontrada(s): ${result.imported} nova(s), ${result.updated} atualizada(s) e ${result.blocked} bloqueada(s).`);
    await loadCustomers();
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    button.disabled = false;
  }
});
$('#importForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('#importError').textContent = '';
  try {
    const customers = JSON.parse($('#importJson').value);
    const result = await api('/api/admin/customers/import', {
      method: 'POST',
      body: JSON.stringify({ customers })
    });
    $('#importDialog').close();
    toast(`${result.imported} cliente(s) importado(s); ${result.errors.length} erro(s).`);
    await loadCustomers();
  } catch (error) {
    $('#importError').textContent = error.message;
  }
});

$('#chargeFilters').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-status]');
  if (!button) return;
  $$('#chargeFilters .pill').forEach((item) => item.classList.remove('active'));
  button.classList.add('active');
  await loadCharges(button.dataset.status);
});

$('#identityReviewList').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-reject-identity]');
  if (!button) return;
  button.disabled = true;
  try {
    await api(`/api/admin/identity-links/${button.dataset.rejectIdentity}/reject`, { method: 'POST' });
    toast('Conflito arquivado sem alterar os telefones.');
    await loadConversations();
  } catch (error) {
    toast(error.message, 'error');
    button.disabled = false;
  }
});

$('#chargesList').addEventListener('click', async (event) => {
  const approve = event.target.closest('[data-approve]');
  const reject = event.target.closest('[data-reject]');
  const paid = event.target.closest('[data-paid]');
  const button = approve || reject || paid;
  if (!button) return;
  button.disabled = true;
  try {
    if (approve) await api(`/api/admin/charges/${approve.dataset.approve}/approve`, { method: 'POST' });
    if (reject) await api(`/api/admin/charges/${reject.dataset.reject}/reject`, { method: 'POST' });
    if (paid) await api(`/api/admin/charges/${paid.dataset.paid}/mark-paid`, { method: 'POST' });
    toast(approve ? 'Cobrança aprovada e colocada na fila.' : reject ? 'Cobrança rejeitada.' : 'Pagamento confirmado.');
    await loadCharges();
  } catch (error) {
    toast(error.message, 'error');
    button.disabled = false;
  }
});

$('#renewalsList').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-renew]');
  if (!button) return;
  button.disabled = true;
  try {
    await api(`/api/admin/renewals/${button.dataset.renew}/approve`, { method: 'POST' });
    toast('Renovação aprovada e enviada ao worker.');
    await loadRenewals();
  } catch (error) {
    toast(error.message, 'error');
    button.disabled = false;
  }
});

$('#globalPause').addEventListener('change', async (event) => {
  try {
    await api('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({ global_pause: event.target.checked })
    });
    updateSafety(event.target.checked);
    toast(event.target.checked ? 'Todas as automações foram pausadas.' : 'Automações liberadas.');
  } catch (error) {
    event.target.checked = !event.target.checked;
    toast(error.message, 'error');
  }
});

$('#saveSettings').addEventListener('click', async (event) => {
  event.currentTarget.disabled = true;
  try {
    await api('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({
        sales_mode: $('#salesMode').value,
        payment_mode: $('#paymentMode').value,
        whatsapp_mode: $('#whatsappMode').value,
        bitpanel_mode: $('#bitpanelMode').value,
        renewal_requires_approval: !$('#automaticRenewal').checked,
        ai_admin_enabled: $('#aiAdminEnabled').checked,
        ai_whatsapp_enabled: $('#aiWhatsappEnabled').checked,
        privacy_controller_name: $('#privacyController').value.trim(),
        privacy_contact: $('#privacyContact').value.trim()
      })
    });
    toast('Configurações salvas.');
    await loadSettings();
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    event.currentTarget.disabled = false;
  }
});

$$('.integration-form').forEach((form) => {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = $('button[type="submit"]', form);
    button.disabled = true;
    try {
      const values = Object.fromEntries(
        [...new FormData(form)].filter(([, value]) => typeof value === 'string')
      );
      await api(`/api/admin/integrations/${form.dataset.provider}`, {
        method: 'PUT',
        body: JSON.stringify(values)
      });
      $$('input[type="password"]', form).forEach((input) => (input.value = ''));
      if (form.dataset.provider === 'instagram') resetInstagramTokenStatus();
      toast('Credenciais protegidas e salvas.');
      await loadSettings();
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      button.disabled = false;
    }
  });
  $('.test-integration', form).addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const result = await api(`/api/admin/integrations/${form.dataset.provider}/test`, {
        method: 'POST'
      });
      toast(result.message || 'Conexão confirmada.');
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      button.disabled = false;
    }
  });
  const activateMercadoPago = $('.activate-mercadopago', form);
  if (activateMercadoPago) {
    activateMercadoPago.addEventListener('click', async () => {
      activateMercadoPago.disabled = true;
      try {
        const result = await api('/api/admin/integrations/mercadopago/activate', {
          method: 'POST'
        });
        toast(result.message);
        await loadSettings();
      } catch (error) {
        toast(error.message, 'error');
      } finally {
        activateMercadoPago.disabled = false;
      }
    });
  }
});

$('#bitpanelSessionFile').addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  event.target.disabled = true;
  try {
    if (file.size > 2_000_000) throw new Error('O arquivo de sessão é maior que 2 MB.');
    const storageState = JSON.parse(await file.text());
    const result = await api('/api/admin/integrations/bitpanel/session', {
      method: 'POST', body: JSON.stringify({ storageState })
    });
    toast(result.message);
    event.target.value = '';
    await loadSettings();
  } catch (error) {
    toast(error.message || 'Arquivo de sessão inválido.', 'error');
  } finally {
    event.target.disabled = false;
  }
});

$('#assistantForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const question = $('#assistantQuestion').value.trim();
  if (!question) return;
  const button = $('button[type="submit"]', form);
  button.disabled = true;
  $('#assistantQuestion').value = '';
  const current = $$('.chat-message', $('#assistantMessages')).map((node) => ({
    role: node.classList.contains('assistant') ? 'assistant' : 'user',
    content: $('p', node)?.textContent || ''
  }));
  renderAssistantMessages([...current, { role: 'user', content: question }]);
  try {
    const result = await api('/api/admin/ai/chat', {
      method: 'POST',
      body: JSON.stringify({ question })
    });
    renderAssistantMessages([
      ...current,
      { role: 'user', content: question },
      { role: 'assistant', content: result.answer, model: result.model }
    ]);
  } catch (error) {
    toast(error.message, 'error');
    renderAssistantMessages(current);
  } finally {
    button.disabled = false;
    $('#assistantQuestion').focus();
  }
});

$$('[data-ai-prompt]').forEach((button) => {
  button.addEventListener('click', () => {
    $('#assistantQuestion').value = button.dataset.aiPrompt;
    $('#assistantForm').requestSubmit();
  });
});

api('/api/auth/me')
  .then(({ user }) => {
    state.user = user;
    showApp();
    return navigate('dashboard');
  })
  .catch(showLogin);
