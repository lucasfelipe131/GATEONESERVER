const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'})[c]);
const reasons = {
  GLOBAL_PAUSE:'Automações pausadas',OPENAI_REQUIRED:'Conectar a IA nas Configurações',WHATSAPP_CONNECTION_REQUIRED:'Conectar o WhatsApp',
  CATALOG_REQUIRED:'Cadastrar planos ativos',BILLING_DISABLED:'Conferir o motor de cobrança',BILLING_ENVIRONMENT_UNVERIFIED:'Conferir o ambiente financeiro',
  PAYMENT_CONNECTION_REQUIRED:'Conferir o pagamento real',BITPANEL_CONNECTION_REQUIRED:'Conferir a conexão do BitPanel',RENEWAL_POLICY_REVIEW_REQUIRED:'Validar a política de renovação',
  CAMPAIGNS_DISABLED:'Envios de campanhas desativados',WHATSAPP_LIVE_REQUIRED:'Conectar o canal oficial',WHATSAPP_ACCESS_TOKEN_REQUIRED:'Conexão oficial do WhatsApp pendente',
  WHATSAPP_PHONE_NUMBER_ID_REQUIRED:'Configurar o número comercial',WHATSAPP_BUSINESS_ACCOUNT_ID_REQUIRED:'Configurar a conta comercial',
  INSTAGRAM_DISABLED:'Publicação do Instagram desativada',INSTAGRAM_PUBLISHING_DISABLED:'Publicação do Instagram desativada',
  INSTAGRAM_ACCESS_TOKEN_REQUIRED:'Conexão do Instagram pendente',INSTAGRAM_ACCOUNT_ID_REQUIRED:'Conectar a conta profissional',
  INSTAGRAM_MEDIA_HOST_REQUIRED:'Cadastrar o domínio das imagens',INSTAGRAM_MEDIA_HOSTS_REQUIRED:'Cadastrar o domínio das imagens'
};
const stages={NEW:'Novo',QUALIFYING:'Em conversa',QUALIFIED:'Qualificado',HUMAN_REQUESTED:'Com a equipe',EXISTING_CUSTOMER:'Cliente identificado',CONVERTED:'Convertido',LOST:'Encerrado',OPTED_OUT:'Pediu saída'};
const devices={ANDROID_TV:'Android TV',SMART_TV:'Smart TV',PHONE:'Celular',COMPUTER:'Computador',OTHER:'Outro aparelho'};
const plans={monthly:'Mensal',quarterly:'Trimestral',semiannual:'Semestral',annual:'Anual'};
const destinations={service:['conversations','Ver atendimentos'],growth:['customers','Ver cadastros'],renewal:['renewals','Ver renovações'],campaigns:['campaigns','Ver campanhas'],instagram:['instagram','Ver Instagram']};
const count=value=>(typeof value==='number' && Number.isSafeInteger(value) && value>=0 ||
  typeof value==='string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)))?Number(value).toLocaleString('pt-BR'):'—';
const time=value=>{const d=value?new Date(value):null;return d&&Number.isFinite(d.getTime())?d.toLocaleString('pt-BR'):null;};

export function createAutomation({api,document=globalThis.document,canRead=()=>false,canManage=()=>false,toast=()=>{},navigate=()=>{}}){
  const find=id=>document.getElementById(id);
  let version=0,busy=false;
  function updateAccess(){const nav=document.querySelector('[data-page="agents"]');if(nav)nav.hidden=!canRead();}
  function renderOverview(data){
    find('agentsStatus').textContent=data.paused?'As automações estão pausadas. Você pode revisar os resultados, o fluxo e os rascunhos.':
      'A configuração é conferida abaixo. Cada operação também verifica identidade, consentimento, pagamento e regras do cliente.';
    find('agentsCards').innerHTML=(data.agents||[]).map(item=>{
      const destination=destinations[item.id],ready=item.ready===true;
      const status=ready?(item.connectionVerified===true?'Conexão verificada':'Configuração pronta'):item.enabled?'Configuração pendente':'Desativado';
      return `<article class="panel agent-card"><span class="status-tag ${ready?'green':'yellow'}">${escape(status)}</span><h3>${escape(item.title)}</h3><p>${escape(item.description)}</p>
        ${item.connectionVerified!==true?'<p class="hint">A configuração não comprova uma execução bem-sucedida. Confira os resultados de cada operação.</p>':''}
        <ul>${(item.blockers||[]).map(code=>`<li>${escape(reasons[code]||'Conferir a configuração da integração')}</li>`).join('')}</ul>
        <div class="agent-card-actions">${destination?`<button type="button" class="btn btn-secondary btn-small" data-agent-go="${destination[0]}">${destination[1]}</button>`:''}
        ${canManage()&&!ready?'<button type="button" class="text-button" data-agent-go="settings">Revisar configurações</button>':''}</div></article>`;
    }).join('')||'<p class="muted">Nenhuma automação informada pelo servidor.</p>';
    const metrics=data.metrics||{};
    find('agentsMetrics').innerHTML=[['Conversas nas últimas 24h',metrics.conversations],['Aguardando equipe',metrics.human_requests],
      ['Renovações concluídas em 24h',metrics.renewals],['Leads qualificados',data.funnel?.qualified]]
      .map(([name,value])=>`<div class="agent-metric"><strong>${escape(count(value))}</strong><span>${escape(name)}</span></div>`).join('');
    if(find('agentsUpdated')){
      const updated=time(data.generatedAt);
      find('agentsUpdated').textContent=updated?`Fonte: registros do GATE. Consulta em ${updated}. “—” indica dado não informado.`:
        'Fonte: registros do GATE. Horário da consulta não informado; “—” indica dado indisponível.';
    }
    if(find('agentsOperations'))find('agentsOperations').innerHTML=`
      <div class="agent-operation"><div><h4>Cadastro de clientes</h4><p>${escape(count(metrics.registrations))} cadastro(s) recebido(s) pelo portal ou WhatsApp nas últimas 24h.</p>
      <p class="hint">Acessos pagos aguardando preparação: ${escape(count(metrics.registration_pending))}. Acessos pagos que precisam de revisão: ${escape(count(metrics.registration_reviews))}.</p>
      <small>A coleta de dados na conversa e a confirmação do cliente são etapas separadas da liberação do acesso.</small></div><button type="button" class="btn btn-secondary" data-agent-go="customers">Conferir clientes</button></div>
      <div class="agent-operation"><div><h4>Renovações e pendências</h4><p>${escape(count(metrics.renewal_reviews))} operação(ões) aguardando aprovação ou revisão.</p>
      <small>Pagamento recebido e renovação concluída são resultados diferentes. Confira o resultado verificado no BitPanel.</small></div><button type="button" class="btn btn-secondary" data-agent-go="renewals">Conferir renovações</button></div>
      <div class="agent-operation"><div><h4>Atendimento da equipe</h4><p>${escape(count(metrics.human_requests))} solicitação(ões) aguardando equipe.</p>
      <small>Pedidos de atendimento humano e falhas permanecem visíveis até o encaminhamento ou a resolução.</small></div><button type="button" class="btn btn-secondary" data-agent-go="exceptions">Abrir Precisa de Você</button></div>`;
  }
  function renderLeads(leads){
    find('agentLeads').innerHTML=leads.items?.length?`<div class="table-wrap"><table><thead><tr><th>Interessado</th><th>Dispositivo</th><th>Plano</th><th>Etapa</th><th>Acompanhamento</th></tr></thead><tbody>${leads.items.map(item=>`<tr><td>${escape(item.name||'Interessado')}<small>${escape(item.whatsapp_masked)}</small></td>
      <td>${escape(devices[item.device]||'Em conversa')}</td><td>${escape(plans[item.desired_plan]||'A escolher')}</td><td>${escape(stages[item.stage]||'Em análise')}</td>
      <td>${canManage()&&item.stage!=='OPTED_OUT'?`<select data-agent-stage="${escape(item.id)}" aria-label="Etapa de ${escape(item.name||'interessado')}"><option value="">Atualizar etapa</option><option value="HUMAN_REQUESTED">Encaminhar à equipe</option><option value="CONVERTED">Marcar convertido</option><option value="LOST">Encerrar acompanhamento</option></select>`:'—'}</td></tr>`).join('')}</tbody></table></div>`:
      '<p class="muted">Os interessados aparecerão aqui conforme conversarem com o GATE. Não há leads registrados nesta consulta.</p>';
  }
  async function load(){
    if(!canRead())return;
    const current=++version;find('agentsError').textContent='';
    const [overview,leads]=await Promise.allSettled([api('/api/admin/agents'),api('/api/admin/agents/leads?limit=100')]);
    if(current!==version)return;
    const errors=[];
    if(overview.status==='fulfilled')renderOverview(overview.value);
    else{
      errors.push('Não foi possível consultar os resultados das automações.');
      find('agentsCards').innerHTML='';find('agentsMetrics').textContent='Resultados indisponíveis. Atualize para consultar novamente.';
      find('agentsStatus').textContent='Não foi possível consultar o estado dos agentes.';
      if(find('agentsUpdated'))find('agentsUpdated').textContent='';
      if(find('agentsOperations'))find('agentsOperations').textContent='As pendências não puderam ser conferidas.';
    }
    if(leads.status==='fulfilled')renderLeads(leads.value);
    else{errors.push('Não foi possível consultar o funil de interessados.');find('agentLeads').textContent='Funil indisponível. Nenhum resultado foi presumido.';}
    find('agentsError').textContent=errors.join(' ');
  }
  find('agentsRefresh')?.addEventListener('click',()=>{void load();});
  document.querySelector('[data-page-panel="agents"]')?.addEventListener('click',event=>{
    const control=event.target.closest('[data-agent-go]');if(!control||!canRead())return;
    const target=control.dataset.agentGo;
    if(['conversations','customers','renewals','campaigns','instagram','settings','exceptions'].includes(target))navigate(target);
  });
  find('agentLeads')?.addEventListener('change',async event=>{
    const control=event.target.closest('[data-agent-stage]');if(!control||!control.value||busy||!canManage())return;
    busy=true;control.disabled=true;
    try{await api(`/api/admin/agents/leads/${encodeURIComponent(control.dataset.agentStage)}/stage`,{method:'POST',body:JSON.stringify({stage:control.value})});toast('Etapa registrada.');await load();}
    catch(error){find('agentsError').textContent=({GROWTH_CONVERSION_NOT_VERIFIED:'A conversão exige uma assinatura ativa verificada. O cadastro do contato, sozinho, não confirma uma venda.',GROWTH_OPT_OUT_ACTIVE:'O interessado pediu saída. A autorização de contato permanece revogada.',GROWTH_LEAD_NOT_FOUND:'O interessado não foi encontrado. Atualize o funil.'})[error?.code]||'Não foi possível atualizar a etapa. Atualize o funil e tente novamente.';}
    finally{busy=false;control.disabled=false;control.value='';}
  });
  return {load,updateAccess};
}
