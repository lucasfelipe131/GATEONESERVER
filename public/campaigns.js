const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
})[character]);

const statusNames = {
  DRAFT: 'Rascunho', QUEUED: 'Na fila', COMPLETED: 'Concluída', CANCELLED: 'Cancelada',
  PENDING: 'Pendente', SENDING: 'Envio em verificação', SENT: 'Enviada', SKIPPED: 'Não enviada',
  REVIEW: 'Requer revisão'
};
const reasonNames = {
  OUTSIDE_SEGMENT: 'Fora do público selecionado', CUSTOMER_CANCELLED: 'Cliente cancelado',
  PHONE_INVALID: 'Telefone inválido', GLOBAL_OPT_OUT: 'Cliente pediu saída',
  MARKETING_CONSENT_REQUIRED: 'Sem autorização para marketing', CONSENT_PHONE_CHANGED: 'Telefone alterado',
  DUPLICATE_PHONE: 'Telefone em mais de um cadastro', WHATSAPP_LIVE_REQUIRED: 'WhatsApp ainda não está no modo de envio real',
  WHATSAPP_ACCESS_TOKEN_REQUIRED: 'Conexão oficial do WhatsApp pendente',
  WHATSAPP_PHONE_NUMBER_ID_REQUIRED: 'Número comercial do WhatsApp pendente',
  WHATSAPP_BUSINESS_ACCOUNT_ID_REQUIRED: 'Conta comercial do WhatsApp pendente',
  WHATSAPP_GRAPH_VERSION_REQUIRED: 'Conexão oficial do WhatsApp pendente',
  CAMPAIGN_SENDER_MISMATCH: 'O número de envio não pertence à conta comercial configurada',
  CAMPAIGN_SENDER_UNAVAILABLE: 'Não foi possível conferir o número comercial no WhatsApp',
  CAMPAIGN_TEMPLATE_UNAVAILABLE: 'Não foi possível conferir o modelo no WhatsApp',
  CAMPAIGN_TEMPLATE_NOT_FOUND: 'Modelo não encontrado',
  CAMPAIGN_TEMPLATE_NOT_APPROVED_MARKETING: 'O modelo precisa estar aprovado na categoria Marketing',
  CAMPAIGN_TEMPLATE_UNSUPPORTED: 'Modelo possui campos não suportados',
  CAMPAIGN_TEMPLATE_PARAMETERS_MISMATCH: 'Confira os valores dos campos do modelo',
  CAMPAIGN_NO_ELIGIBLE_RECIPIENTS: 'Nenhum cliente elegível',
  CAMPAIGN_AUDIENCE_LIMIT: 'O público excede o limite da campanha',
  NO_MARKETING_CONSENT: 'Sem autorização para marketing', CONSENT_REQUIRED: 'Sem autorização para marketing',
  CONSENT_REVOKED: 'Autorização revogada', PHONE_CHANGED: 'Telefone alterado',
  OPTED_OUT: 'Cliente pediu saída', INVALID_PHONE: 'Telefone inválido',
  SEGMENT_MISMATCH: 'Fora do público selecionado', CUSTOMER_INACTIVE: 'Cliente inativo',
  CAMPAIGNS_DISABLED: 'Envios de campanhas desativados', GLOBAL_PAUSE: 'Automações pausadas',
  CLOUD_API_REQUIRED: 'Conexão oficial do WhatsApp pendente',
  WHATSAPP_NOT_LIVE: 'WhatsApp ainda não está no modo de envio real',
  MISSING_CREDENTIALS: 'Conexão do WhatsApp pendente', WABA_REQUIRED: 'Conta comercial do WhatsApp pendente',
  TEMPLATE_NOT_APPROVED: 'Modelo ainda não aprovado no WhatsApp',
  TEMPLATE_NOT_MARKETING: 'O modelo precisa ser da categoria Marketing',
  TEMPLATE_NOT_FOUND: 'Modelo não encontrado', TEMPLATE_UNSUPPORTED: 'Modelo possui campos não suportados',
  TEMPLATE_PARAMETERS_MISMATCH: 'Confira os valores dos campos do modelo',
  EMPTY_AUDIENCE: 'Nenhum cliente elegível', AUDIENCE_TOO_LARGE: 'O público excede o limite da campanha',
  PREVIEW_STALE: 'O público ou a campanha mudou. Gere uma nova prévia.',
  CAMPAIGN_PREVIEW_STALE: 'O público ou a campanha mudou. Gere uma nova prévia.'
};

const label = (value) => reasonNames[value] || String(value || 'Confira a conexão e o modelo do WhatsApp.');
const mask = (value) => {
  const digits = String(value || '').replace(/\D/g, '');
  return digits ? `•••• ${digits.slice(-4)}` : 'Telefone indisponível';
};
const timestamp = (value) => {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString('pt-BR') : '—';
};

export function createCampaigns({
  api,
  document = globalThis.document,
  toast = () => {},
  canRead = () => false,
  canManage = () => false,
  confirm = (message) => document.defaultView.confirm(message),
  now = () => Date.now()
}) {
  const find = (id) => document.getElementById(id);
  const panel = document.querySelector('[data-page-panel="campaigns"]');
  const nav = document.querySelector('[data-page="campaigns"]');
  const state = { campaigns: [], readiness: null, preview: null, busy: false, requestVersion: 0 };
  if (!panel) return { load: async () => {}, updateAccess: () => {} };

  function errorMessage(error) {
    return label(error?.code || error?.message || 'Não foi possível concluir. Tente novamente.');
  }

  function updateAccess() {
    if (nav) nav.hidden = !canRead();
    panel.querySelectorAll('[data-campaign-manage]').forEach((element) => { element.hidden = !canManage(); });
    updateControls();
  }

  function approvalReady() {
    const preview = state.preview;
    return Boolean(canManage() && preview && preview.campaign?.status?.toUpperCase() === 'DRAFT' &&
      preview.preview?.hash && Number(preview.preview?.eligible) > 0 &&
      typeof preview.preview?.templateText === 'string' && preview.preview.templateText.trim() &&
      preview.readiness?.enabled === true && preview.readiness?.ready === true &&
      !(preview.readiness?.missing?.length) && find('campaignApprovalConfirmed')?.checked);
  }

  function updateControls() {
    panel.querySelectorAll('button, input, select, textarea').forEach((element) => {
      element.disabled = state.busy;
    });
    panel.querySelectorAll('[data-campaign-manage] button, [data-campaign-manage] input, [data-campaign-manage] select, [data-campaign-manage] textarea').forEach((element) => {
      element.disabled = state.busy || !canManage();
    });
    find('campaignApprove').disabled = state.busy || !approvalReady();
    find('campaignApprovalForm').hidden = !state.preview || !canManage() ||
      state.preview.campaign?.status?.toUpperCase() !== 'DRAFT';
  }

  function clearPreview(message = 'Escolha “Gerar prévia” em uma campanha salva.') {
    state.requestVersion += 1;
    state.preview = null;
    find('campaignPreview').textContent = message;
    find('campaignApprovalConfirmed').checked = false;
    find('campaignSchedule').value = '';
    updateControls();
  }

  function renderReadiness(readiness) {
    state.readiness = readiness || null;
    const target = find('campaignReadiness');
    const missing = Array.isArray(readiness?.missing) ? readiness.missing : [];
    if (readiness?.enabled !== true) {
      target.textContent = 'Envios de campanhas desativados. Você pode preparar rascunhos, registrar autorizações e revisar o público.';
      target.className = 'campaign-notice';
    } else if (readiness.ready !== true || missing.length) {
      target.textContent = missing.length
        ? `Para liberar a aprovação: ${missing.map(label).join('; ')}.`
        : 'Confira a conexão e valide o modelo na prévia antes de aprovar.';
      target.className = 'campaign-notice';
    } else {
      target.textContent = 'Configuração preenchida. Confira o número e o modelo na prévia antes de aprovar a campanha.';
      target.className = 'campaign-notice campaign-notice-ready';
    }
  }

  function renderList() {
    const target = find('campaignList');
    if (!state.campaigns.length) {
      target.innerHTML = '<p class="muted">Nenhuma campanha criada. Salve o primeiro rascunho para começar.</p>';
      return;
    }
    target.innerHTML = state.campaigns.map((campaign) => {
      const status = String(campaign.status || '').toUpperCase();
      const active = ['DRAFT', 'QUEUED'].includes(status);
      const schedule = campaign.scheduledAt || campaign.scheduled_at;
      const stats = campaign.counts || campaign.stats || campaign.deliveryStats;
      const counts = stats && typeof stats === 'object'
        ? Object.entries(stats).map(([key, count]) => `${statusNames[String(key).toUpperCase()] || key}: ${Number(count) || 0}`).join(' · ')
        : '';
      return `<article class="campaign-row">
        <div class="campaign-row-copy"><strong>${escape(campaign.name)}</strong>
          <span>${escape(campaign.templateName || campaign.template_name || '')} · ${escape(campaign.language || 'pt_BR')}</span>
          <small>${escape(statusNames[status] || status)}${schedule ? ` · Agendada: ${escape(timestamp(schedule))}` : ''}</small>
          ${counts ? `<small>${escape(counts)}</small>` : ''}
        </div>
        <div class="campaign-row-actions"><button class="btn btn-secondary btn-small" type="button" data-campaign-preview="${escape(campaign.id)}">Gerar prévia</button>
          ${canManage() && active ? `<button class="btn btn-danger btn-small" type="button" data-campaign-cancel="${escape(campaign.id)}">Cancelar campanha</button>` : ''}
        </div>
      </article>`;
    }).join('');
  }

  async function list() {
    const result = await api('/api/admin/campaigns');
    state.campaigns = Array.isArray(result.campaigns) ? result.campaigns : [];
    renderReadiness(result.readiness);
    renderList();
  }

  async function run(action) {
    if (state.busy) return;
    state.busy = true;
    find('campaignError').textContent = '';
    updateControls();
    try {
      return await action();
    } catch (error) {
      find('campaignError').textContent = errorMessage(error);
      toast(errorMessage(error), 'error');
      return null;
    } finally {
      state.busy = false;
      updateControls();
    }
  }

  async function load() {
    updateAccess();
    if (!canRead()) return;
    clearPreview();
    return run(list);
  }

  async function preview(id) {
    if (!canRead()) return;
    clearPreview('Preparando a prévia…');
    const version = state.requestVersion;
    return run(async () => {
      let result;
      try {
        result = await api(`/api/admin/campaigns/${encodeURIComponent(id)}/preview`);
      } catch (error) {
        if (version === state.requestVersion) find('campaignPreview').textContent = 'Não foi possível gerar a prévia. Tente novamente.';
        throw error;
      }
      if (version !== state.requestVersion) return;
      const data = result.preview || {};
      if (!data.hash || !result.campaign) throw new Error('Prévia indisponível. Atualize as campanhas e tente novamente.');
      state.preview = result;
      renderReadiness(result.readiness);
      const parameters = result.campaign.bodyParameters || result.campaign.body_parameters || [];
      const sampleRows = (data.samples || []).map((sample) =>
        `<li><strong>${escape(sample.name)}</strong><span>${escape(sample.phone || 'Telefone indisponível')}</span>${sample.message ? `<p>${escape(sample.message)}</p>` : ''}</li>`).join('');
      const reasons = Object.entries(data.reasons || {}).filter(([, count]) => Number(count) > 0)
        .map(([reason, count]) => `<li>${escape(label(reason))}: ${Number(count) || 0}</li>`).join('');
      find('campaignPreview').innerHTML = `
        <h4>${escape(result.campaign.name)}</h4>
        <p class="muted">Modelo: ${escape(result.campaign.templateName || result.campaign.template_name)} · ${escape(result.campaign.language || 'pt_BR')}</p>
        <div class="campaign-counts"><div><strong>${Number(data.eligible) || 0}</strong><span>Elegíveis</span></div><div><strong>${Number(data.excluded) || 0}</strong><span>Excluídos</span></div></div>
        ${data.templateText ? `<h4>Texto do modelo</h4><p class="campaign-message">${escape(data.templateText)}</p>` : '<p class="hint">O texto do modelo será conferido quando a conexão oficial estiver disponível.</p>'}
        ${parameters.length ? `<h4>Valores dos campos</h4><ol class="campaign-parameters">${parameters.map((item) => `<li>${escape(item)}</li>`).join('')}</ol>` : ''}
        ${reasons ? `<h4>Motivos de exclusão</h4><ul class="campaign-reasons">${reasons}</ul>` : ''}
        ${sampleRows ? `<h4>Amostra do público</h4><ul class="campaign-samples">${sampleRows}</ul>` : '<p class="muted">Nenhum cliente elegível para esta campanha.</p>'}
        <p class="hint">A aprovação vale para esta campanha e este público. As autorizações serão conferidas novamente antes de cada envio.</p>`;
      updateControls();
      return result;
    });
  }

  async function createDraft(event) {
    event?.preventDefault();
    if (!canManage()) return;
    clearPreview('Salvando o rascunho. Gere uma nova prévia após salvar.');
    const raw = find('campaignParameters').value;
    const bodyParameters = raw.trim() ? raw.split(/\r?\n/).map((item) => item.trim()) : [];
    const body = {
      name: find('campaignName').value.trim(),
      templateName: find('campaignTemplate').value.trim(),
      language: find('campaignLanguage').value.trim(),
      segment: find('campaignSegment').value,
      bodyParameters
    };
    return run(async () => {
      if (!body.name || !body.templateName || !body.language) throw new Error('Preencha nome, modelo e idioma.');
      if (bodyParameters.length > 10 || bodyParameters.some((item) => !item || item.length > 1000)) {
        throw new Error('Use até 10 campos, com valor em todas as linhas e até 1.000 caracteres por campo.');
      }
      const result = await api('/api/admin/campaigns', { method: 'POST', body: JSON.stringify(body) });
      clearPreview('Rascunho salvo. Gere a prévia na lista para revisar o público.');
      await list();
      toast('Rascunho salvo. Nenhuma mensagem foi enviada.');
      return result;
    });
  }

  async function approve(event) {
    event?.preventDefault();
    if (!approvalReady()) return;
    const current = state.preview;
    const scheduled = find('campaignSchedule').value;
    const schedule = scheduled ? new Date(scheduled) : null;
    return run(async () => {
      if (schedule && (!Number.isFinite(schedule.getTime()) || schedule.getTime() <= now())) throw new Error('Escolha um horário futuro para agendar.');
      const plan = schedule ? `para ${timestamp(schedule.toISOString())}` : 'após esta aprovação';
      const accepted = await confirm(`Aprovar a campanha “${current.campaign.name}” para ${current.preview.eligible} cliente(s), ${plan}? As mensagens serão colocadas na fila.`);
      if (!accepted || current !== state.preview) return;
      try {
        await api(`/api/admin/campaigns/${encodeURIComponent(current.campaign.id)}/approve`, {
          method: 'POST', body: JSON.stringify({
            previewHash: current.preview.hash,
            ...(schedule ? { scheduledAt: schedule.toISOString() } : {})
          })
        });
      } catch (error) {
        clearPreview('A aprovação não foi confirmada. Atualize a lista e confira o estado da campanha antes de tentar novamente.');
        throw error;
      }
      clearPreview('Campanha aprovada. Acompanhe os resultados na lista.');
      await list();
      toast('Campanha aprovada e colocada na fila.');
    });
  }

  async function cancel(id) {
    if (!canManage()) return;
    return run(async () => {
      if (!await confirm('Cancelar esta campanha? Os próximos envios serão interrompidos. Mensagens já enviadas não podem ser retiradas.')) return;
      await api(`/api/admin/campaigns/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
      clearPreview('Campanha cancelada. Gere outra prévia para continuar.');
      await list();
      toast('Campanha cancelada.');
    });
  }

  async function searchCustomers(event) {
    event?.preventDefault();
    if (!canManage()) return;
    return run(async () => {
      const search = find('campaignCustomerSearch').value.trim();
      find('campaignCustomer').innerHTML = '<option value="">Buscando clientes…</option>';
      const result = await api(`/api/admin/customers?search=${encodeURIComponent(search)}`);
      const customers = Array.isArray(result.customers) ? result.customers : [];
      find('campaignCustomer').innerHTML = '<option value="">Selecione um cliente</option>' + customers.map((customer) =>
        `<option value="${escape(customer.id)}">${escape(customer.name)} · ${escape(customer.whatsapp_masked || mask(customer.whatsapp_e164))}</option>`).join('');
      find('campaignConsentResult').textContent = customers.length
        ? `${customers.length} cliente(s) encontrados. Refine a busca se necessário.`
        : 'Nenhum cliente encontrado.';
    });
  }

  async function saveConsent(event) {
    event?.preventDefault();
    if (!canManage()) return;
    const id = find('campaignCustomer').value;
    const granted = find('campaignConsentAction').value === 'grant';
    const source = find('campaignConsentSource').value.trim();
    const evidence = find('campaignConsentEvidence').value.trim();
    return run(async () => {
      if (!id) throw new Error('Selecione o cliente.');
      if (granted && (!source || !evidence)) throw new Error('Informe a origem e a evidência da autorização de marketing.');
      const result = await api(`/api/admin/customers/${encodeURIComponent(id)}/marketing-consent`, {
        method: 'POST', body: JSON.stringify({
          granted, source: source || 'Painel administrativo',
          evidence: evidence || 'Revogação manual registrada pelo administrador.'
        })
      });
      clearPreview('A autorização mudou. Gere uma nova prévia antes de aprovar uma campanha.');
      find('campaignConsentResult').textContent = granted
        ? 'Autorização de marketing registrada para o telefone atual deste cliente.'
        : 'Autorização de marketing revogada.';
      toast(granted ? 'Autorização registrada.' : 'Autorização revogada.');
      return result;
    });
  }

  find('campaignRefresh').addEventListener('click', load);
  find('campaignForm').addEventListener('submit', createDraft);
  find('campaignForm').addEventListener('input', () => clearPreview('Os campos mudaram. Salve o rascunho e gere uma nova prévia.'));
  find('campaignApprovalForm').addEventListener('submit', approve);
  find('campaignApprovalConfirmed').addEventListener('change', updateControls);
  find('campaignSchedule').addEventListener('input', () => {
    find('campaignApprovalConfirmed').checked = false;
    updateControls();
  });
  find('campaignList').addEventListener('click', (event) => {
    const button = event.target.closest('[data-campaign-preview], [data-campaign-cancel]');
    if (!button || state.busy) return;
    if (button.dataset.campaignPreview) void preview(button.dataset.campaignPreview);
    if (button.dataset.campaignCancel) void cancel(button.dataset.campaignCancel);
  });
  find('campaignConsentSearchForm').addEventListener('submit', searchCustomers);
  find('campaignConsentForm').addEventListener('submit', saveConsent);
  find('campaignCustomer').addEventListener('change', () => {
    find('campaignConsentSource').value = '';
    find('campaignConsentEvidence').value = '';
    find('campaignConsentResult').textContent = '';
  });
  find('campaignConsentAction').addEventListener('change', () => {
    const granted = find('campaignConsentAction').value === 'grant';
    find('campaignConsentSource').required = granted;
    find('campaignConsentEvidence').required = granted;
    find('campaignConsentSave').textContent = granted ? 'Registrar autorização' : 'Revogar autorização';
  });
  updateAccess();
  return { load, updateAccess, preview, createDraft, approve, cancel, searchCustomers, saveConsent };
}
