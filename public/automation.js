const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;' })[c]);
const reasons = {
  GLOBAL_PAUSE:'Automações pausadas', OPENAI_REQUIRED:'Configurar a OpenAI', WHATSAPP_CONNECTION_REQUIRED:'Conectar o WhatsApp',
  CATALOG_REQUIRED:'Cadastrar planos ativos', BILLING_DISABLED:'Conferir a configuração do motor de cobrança', BILLING_ENVIRONMENT_UNVERIFIED:'Conferir o ambiente da automação financeira', PAYMENT_CONNECTION_REQUIRED:'Conferir o pagamento real',
  BITPANEL_CONNECTION_REQUIRED:'Conferir a conexão do BitPanel', RENEWAL_POLICY_REVIEW_REQUIRED:'Validar a política de renovação',
  CAMPAIGNS_DISABLED:'Habilitar campanhas após conectar a Meta', WHATSAPP_LIVE_REQUIRED:'Ativar o canal oficial',
  WHATSAPP_ACCESS_TOKEN_REQUIRED:'Configurar token da Meta', WHATSAPP_PHONE_NUMBER_ID_REQUIRED:'Configurar número da Meta',
  WHATSAPP_BUSINESS_ACCOUNT_ID_REQUIRED:'Configurar conta comercial', INSTAGRAM_DISABLED:'Habilitar publicação após conectar a conta',
  INSTAGRAM_PUBLISHING_DISABLED:'Habilitar publicação após conectar a conta', INSTAGRAM_ACCESS_TOKEN_REQUIRED:'Configurar token do Instagram',
  INSTAGRAM_ACCOUNT_ID_REQUIRED:'Configurar conta profissional', INSTAGRAM_MEDIA_HOST_REQUIRED:'Cadastrar domínio das imagens',
  INSTAGRAM_MEDIA_HOSTS_REQUIRED:'Cadastrar domínio das imagens'
};
const stages = { NEW:'Novo',QUALIFYING:'Em conversa',QUALIFIED:'Qualificado',HUMAN_REQUESTED:'Com a equipe',EXISTING_CUSTOMER:'Cliente identificado',
  CONVERTED:'Convertido',LOST:'Encerrado',OPTED_OUT:'Pediu saída' };
const devices = {ANDROID_TV:'Android TV',SMART_TV:'Smart TV',PHONE:'Celular',COMPUTER:'Computador',OTHER:'Outro aparelho'};
const plans = {monthly:'Mensal',quarterly:'Trimestral',semiannual:'Semestral',annual:'Anual'};

export function createAutomation({ api, document = globalThis.document, canRead, canManage, toast = () => {} }) {
  const find = id => document.getElementById(id);
  let version = 0, busy = false;
  const updateAccess = () => {
    const nav = document.querySelector('[data-page="agents"]');
    if (nav) nav.hidden = !canRead();
  };
  async function load() {
    if (!canRead()) return;
    const current = ++version;
    find('agentsError').textContent = '';
    try {
      const [data, leads] = await Promise.all([api('/api/admin/agents'), api('/api/admin/agents/leads?limit=100')]);
      if (current !== version) return;
      find('agentsStatus').textContent = data.paused ? 'As automações estão pausadas. Você pode revisar o fluxo e os rascunhos.'
        : 'Prontidão de configuração. Cada operação ainda verifica identidade, consentimento e regras do cliente.';
      find('agentsCards').innerHTML = data.agents.map(item => `<article class="panel agent-card"><span class="status-tag ${item.ready?'green':'yellow'}">${item.ready?'Pronto para elegíveis':item.enabled?'Configuração pendente':'Desativado'}</span>
        <h3>${escape(item.title)}</h3><p>${escape(item.description)}</p><ul>${(item.blockers || []).map(code=>`<li>${escape(reasons[code] || 'Conferir a configuração da integração')}</li>`).join('')}</ul></article>`).join('');
      const metrics = data.metrics || {};
      find('agentsMetrics').innerHTML = [['Conversas nas últimas 24h',metrics.conversations],['Aguardando equipe',metrics.human_requests],
        ['Renovações concluídas em 24h',metrics.renewals],['Leads qualificados',data.funnel?.qualified]].map(([name,value])=>`<div class="agent-metric"><strong>${escape(value ?? 0)}</strong><span>${escape(name)}</span></div>`).join('');
      find('agentLeads').innerHTML = leads.items?.length ? `<div class="table-wrap"><table><thead><tr><th>Interessado</th><th>Dispositivo</th><th>Plano</th><th>Etapa</th><th>Acompanhamento</th></tr></thead><tbody>${leads.items.map(item=>`<tr><td>${escape(item.name || 'Interessado')}<small>${escape(item.whatsapp_masked)}</small></td>
        <td>${escape(devices[item.device] || 'Em conversa')}</td><td>${escape(plans[item.desired_plan] || 'A escolher')}</td><td>${escape(stages[item.stage] || 'Em análise')}</td>
        <td>${canManage() && item.stage !== 'OPTED_OUT' ? `<select data-agent-stage="${escape(item.id)}" aria-label="Etapa de ${escape(item.name || 'interessado')}"><option value="">Atualizar etapa</option><option value="HUMAN_REQUESTED">Encaminhar à equipe</option><option value="CONVERTED">Marcar convertido</option><option value="LOST">Encerrar acompanhamento</option></select>`:'—'}</td></tr>`).join('')}</tbody></table></div>`
        : '<p class="muted">Os interessados aparecerão aqui conforme conversarem com o GATE.</p>';
    } catch (error) {
      if (current !== version) return;
      find('agentsError').textContent = error.message;
      find('agentsCards').innerHTML = '';
      find('agentsStatus').textContent = 'Não foi possível consultar o estado dos agentes.';
    }
  }
  find('agentsRefresh')?.addEventListener('click', () => { void load(); });
  find('agentLeads')?.addEventListener('change', async event => {
    const control = event.target.closest('[data-agent-stage]');
    if (!control || !control.value || busy || !canManage()) return;
    busy = true; control.disabled = true;
    try { await api(`/api/admin/agents/leads/${encodeURIComponent(control.dataset.agentStage)}/stage`, {method:'POST',body:JSON.stringify({stage:control.value})}); toast('Etapa registrada.'); await load(); }
    catch (error) { find('agentsError').textContent = error.message; }
    finally { busy = false; control.disabled = false; control.value = ''; }
  });
  return { load, updateAccess };
}
