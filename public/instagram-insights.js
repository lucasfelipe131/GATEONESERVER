const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'})[c]);
const count=value=>typeof value==='number' && Number.isFinite(value) && value>=0?value.toLocaleString('pt-BR'):'—';
const time=value=>{const d=value?new Date(value):null;return d&&Number.isFinite(d.getTime())?d.toLocaleString('pt-BR'):'Não informado';};
const codes={
  GLOBAL_PAUSE:'As automações estão pausadas. Os dados já coletados continuam disponíveis para revisão.',
  INSTAGRAM_INSIGHTS_EVIDENCE_INSUFFICIENT:'Ainda não há evidências suficientes. Aguarde os posts amadurecerem e atualize os dados.',
  INSTAGRAM_INSIGHTS_PROVIDER_UNAVAILABLE:'A Meta não concluiu a consulta. Os dados anteriores, se houver, mantêm a data original.',
  INSTAGRAM_INSIGHTS_TOKEN_INVALID:'A conexão do Instagram precisa ser renovada nas Configurações.',
  INSTAGRAM_INSIGHTS_PERMISSION_REQUIRED:'A conta ainda não autorizou a leitura do engajamento.',
  INSTAGRAM_INSIGHTS_RATE_LIMITED:'O limite de consultas da Meta foi atingido. Tente novamente mais tarde.',
  INSTAGRAM_INSIGHTS_BUSY:'Uma consulta já está em andamento. Atualize o painel em instantes.',
  INSTAGRAM_INSIGHTS_COOLDOWN:'Aguarde o intervalo entre consultas antes de atualizar novamente.',
  INSTAGRAM_INSIGHTS_CAMPAIGNS_DISABLED:'A geração automática de rascunhos está desativada.',
  INSTAGRAM_INSIGHTS_GENERATION_FAILED:'A IA não concluiu a análise. Nenhum rascunho foi aprovado.',
  INSTAGRAM_INSIGHTS_DRAFT_REQUIRES_REWRITE:'A sugestão precisa de nova redação antes de ser usada.',
  INSTAGRAM_INSIGHTS_DATA_STALE:'Os dados precisam ser atualizados antes de gerar uma sugestão.',
  INSTAGRAM_INSIGHTS_MEDIA_TOO_RECENT:'As métricas dos posts recentes ainda precisam amadurecer.',
  INSTAGRAM_INSIGHTS_DISABLED:'A coleta de engajamento está desativada. Configure a conexão para começar.',
  INSTAGRAM_ACCESS_TOKEN_REQUIRED:'Conecte o Instagram nas Configurações.',
  INSTAGRAM_ACCOUNT_ID_REQUIRED:'Conecte uma conta profissional do Instagram.',
  INSTAGRAM_INSIGHTS_PERMISSION_UNVERIFIED:'A permissão para consultar engajamento ainda não foi confirmada.',
  INSIGHTS_PERMISSION_UNVERIFIED:'A permissão para consultar engajamento ainda não foi confirmada.',
  INSIGHTS_EVIDENCE_INSUFFICIENT:'Ainda não há evidências suficientes. São necessários ao menos 3 posts com 48 horas de publicação, alcance de 10 em cada um e alcance somado de 100.',
  SOCIAL_OPENAI_REQUIRED:'Conecte a OpenAI nas Configurações para gerar sugestões.',
  SOCIAL_PLAN_UNAVAILABLE:'O plano escolhido não está disponível no catálogo atual.',
  INSIGHTS_PROVIDER_UNAVAILABLE:'A Meta não concluiu a consulta. Os dados anteriores, se houver, mantêm a data original.',
  INSTAGRAM_PROVIDER_UNAVAILABLE:'A Meta não concluiu a consulta. Tente novamente mais tarde.',
  INSIGHTS_SYNC_IN_PROGRESS:'Uma atualização já está em andamento. Consulte o painel novamente em instantes.'
};
const safeLink=value=>{
  try{const url=new URL(value);return url.protocol==='https:' && ['instagram.com','www.instagram.com'].includes(url.hostname) &&
    !url.username&&!url.password&&!url.port?url.href:null;}catch{return null;}
};

export function createInstagramInsights({api,document=globalThis.document,canRead=()=>false,canManage=()=>false,toast=()=>{},onDraft=()=>{}}){
  const find=id=>document.getElementById(id);
  let report=null,busy=false,version=0;
  const exists=()=>Boolean(find('instagramInsightsStatus'));
  const period=()=>[7,30].includes(Number(find('instagramInsightsDays')?.value))?Number(find('instagramInsightsDays').value):30;
  const recommendations=()=>Array.isArray(report?.recommendations)?report.recommendations:[];
  function evidenceReady(){
    const ranking=Array.isArray(report?.ranking)?report.ranking:[];
    const reach=ranking.reduce((sum,item)=>sum+(typeof item.metrics?.reach==='number'?item.metrics.reach:0),0);
    return ranking.length>=(report?.evidencePolicy?.minimumMedia||3)&&reach>=(report?.evidencePolicy?.minimumSummedPostReach||100);
  }
  function controls(){
    if(!exists())return;
    find('instagramInsightsSync').disabled=busy||!canManage()||report?.readiness?.enabled!==true||report?.readiness?.configured!==true||report?.readiness?.ready!==true;
    find('instagramRecommendationGenerate').disabled=busy||!canManage()||report?.readiness?.aiConfigured!==true||
      report?.readiness?.enabled!==true||report?.readiness?.ready!==true||report?.readiness?.autoDraftsEnabled!==true||
      !report?.readiness?.permissionVerifiedAt||!evidenceReady();
    find('instagramInsightsDays').disabled=busy;
    find('instagramInsightsPeriodForm')?.querySelectorAll('button').forEach(node=>node.disabled=busy||!canRead());
    find('instagramRecommendationForm')?.querySelectorAll('select').forEach(node=>node.disabled=busy||!canManage());
    find('instagramRecommendations')?.querySelectorAll('button').forEach(node=>node.disabled=busy||!canManage());
  }
  function renderRecommendations(){
    const items=recommendations();
    find('instagramRecommendations').innerHTML=items.length?items.map(item=>`<article class="social-recommendation"><div class="panel-head"><div><span class="status-tag">${item.status==='DRAFT'?'Rascunho da IA · precisa de revisão':item.status==='GENERATING'?'Análise em andamento':'Análise não concluída'}</span>
      <h4>${item.goal==='RENEWAL'?'Relacionamento e renovação':'Aquisição de clientes'}</h4></div><small>${escape(time(item.generatedAt))}</small></div>
      ${item.status==='DRAFT'?`<p class="social-caption">${escape(item.caption)}</p>${item.visualBrief?`<h5>Ideia para a imagem</h5><p>${escape(item.visualBrief)}</p>`:''}`:`<p class="muted">${escape(codes[item.errorCode]||'Esta análise ainda não possui um rascunho utilizável. Consulte os dados e tente novamente quando estiver disponível.')}</p>`}
      <p class="hint">Sugestão baseada no engajamento consultado. Não comprova vendas nem resultado futuro.</p>
      ${canManage()&&item.status==='DRAFT'&&typeof item.caption==='string'?`<button type="button" class="btn btn-secondary" data-insights-use-draft="${escape(item.id)}">Usar no rascunho da publicação</button>`:''}</article>`).join(''):
      '<p class="muted">Nenhuma recomendação gerada para esta consulta. Os rascunhos aparecerão aqui após uma análise com evidências suficientes.</p>';
  }
  function render(){
    const readiness=report?.readiness||{},last=report?.lastSync,items=Array.isArray(report?.items)?report.items:[];
    const missing=Array.isArray(readiness.missing)?readiness.missing:[];
    find('instagramInsightsStatus').textContent=!readiness.enabled?'Coleta de engajamento desativada. Nenhum número foi estimado.':
      !readiness.configured?'Conecte a conta profissional do Instagram nas Configurações para consultar os dados.':
      missing.length?missing.map(code=>codes[code]||'Confira as permissões e a conexão da conta do Instagram.').join(' '):
      !last?'A conta está configurada. Atualize os dados da Meta para iniciar a análise.':
      last.errorCode?(codes[last.errorCode]||'A última consulta teve uma pendência. Confira a data de coleta de cada post antes de usar os dados.'):
      last.status==='RUNNING'?'A consulta à Meta está em andamento. Consulte o painel novamente em instantes.':
      last.status==='FAILED'?'A última coleta não foi concluída. Confira a conexão e a data dos dados anteriores.':
      last.status==='PARTIAL'?'Consulta parcial: alguns dados não foram retornados pela Meta. Confira os campos indisponíveis e a data de coleta.':
      !readiness.permissionVerifiedAt?'Configuração preenchida. A permissão de leitura será confirmada quando a Meta retornar métricas válidas.':
      'Dados coletados da conta conectada. Campos indisponíveis aparecem como “—”, sem estimativas.';
    const source=report?.account?.username?`Conta @${report.account.username}. `:'';
    const range=report?.period;
    find('instagramInsightsSource').textContent=items.length?`${source}Posts publicados entre ${time(range?.since)} e ${time(range?.until)}. Fonte: Meta Graph API, métricas acumuladas desde a publicação. Última consulta registrada: ${time(last?.completedAt)}.${last?.truncated?' A consulta trouxe uma amostra limitada; a comparação considera apenas os posts coletados.':''}`:
      `${source}Nenhuma métrica armazenada para este período.${last?' Última consulta registrada: '+time(last.completedAt||last.startedAt)+'.':''}`;
    const ranking=Array.isArray(report?.ranking)?report.ranking:[];
    const ranks=new Map(ranking.map((item,index)=>[item.mediaId,Number.isSafeInteger(item.rank)&&item.rank>0?item.rank:index+1]));
    const orderedItems=[...items].sort((a,b)=>(ranks.get(a.mediaId)??Number.MAX_SAFE_INTEGER)-(ranks.get(b.mediaId)??Number.MAX_SAFE_INTEGER));
    find('instagramInsightsMetrics').innerHTML=[['Posts consultados',items.length],['Posts comparáveis',ranking.length]]
      .map(([label,value])=>`<div class="agent-metric"><strong>${count(value)}</strong><span>${label}</span></div>`).join('');
    find('instagramInsightsMedia').innerHTML=items.length?`<div class="table-wrap social-insights-table"><table><thead><tr><th>Publicação</th><th>Alcance</th><th>Visualizações</th><th>Interações</th><th>Interações / alcance</th><th>Salvos</th><th>Compartilhamentos</th></tr></thead>
      <tbody>${orderedItems.slice(0,12).map(item=>{
        const metric=item.metrics||{},ranking=item.ranking||{},url=safeLink(item.permalink);
        const rate=typeof ranking.interactionRate==='number'&&Number.isFinite(ranking.interactionRate)&&ranking.interactionRate>=0?`${(ranking.interactionRate*100).toFixed(1)}%`:'—';
        return `<tr><td><strong>${escape(String(item.caption||'Publicação sem legenda').slice(0,120))}</strong><small>${ranks.has(item.mediaId)?`Comparação: ${ranks.get(item.mediaId)}º por interações / alcance`:'Sem posição na comparação'}</small><small>Publicada: ${escape(time(item.publishedAt))}</small>
        <small>Coletada: ${escape(time(item.collectedAt))}</small>${url?`<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">Ver no Instagram ↗</a>`:''}</td>
        <td>${count(metric.reach)}</td><td>${count(metric.views)}</td><td>${count(ranking.interactions??metric.totalInteractions)}${ranking.interactionsSource==='DERIVED_LIKES_COMMENTS_SAVED_SHARES'?'<small>Soma de curtidas, comentários, salvos e compartilhamentos</small>':''}</td><td>${escape(rate)}</td><td>${count(metric.saved)}</td><td>${count(metric.shares)}</td></tr>`;
      }).join('')}</tbody></table></div><p class="hint">${items.length>12?`Mostrando 12 de ${items.length} posts. `:''}A comparação indica engajamento; não comprova conversão em vendas. Métricas sem retorno da Meta ficam em branco (“—”).</p>`:
      '<p class="muted social-insights-empty">Ainda não há dados de publicações para este período. Conecte a conta e atualize os dados da Meta. Nenhum dado demonstrativo é usado neste painel.</p>';
    find('instagramRecommendationHint').textContent=readiness.aiConfigured!==true?'Conecte a OpenAI nas Configurações para gerar sugestões com os dados.':
      readiness.autoDraftsEnabled!==true?'A geração de campanhas com dados está desativada na configuração do servidor.':
      !evidenceReady()?'A análise precisa de ao menos 3 posts com 48 horas de publicação, alcance de 10 em cada um e alcance somado de 100. O alcance somado não representa pessoas únicas.':
      'Há posts comparáveis. A IA propõe um texto com as evidências disponíveis; você revisa a publicação antes de aprovar.';
    if(find('instagramRecommendationsMode'))find('instagramRecommendationsMode').textContent=readiness.autoDraftsEnabled===true
      ?'Geração automática de rascunhos habilitada na configuração. Cada sugestão continua exigindo revisão antes de publicar.'
      :'Geração automática de rascunhos desativada. O recurso precisa ser habilitado na configuração antes de gerar sugestões.';
    renderRecommendations();controls();
  }
  async function load(){
    if(!exists()||!canRead())return;
    const current=++version;find('instagramInsightsError').textContent='';
    try{
      const result=await api(`/api/admin/instagram/insights?days=${period()}`);
      if(current!==version)return;
      report=result;render();
    }catch(error){
      if(current!==version)return;
      report=null;
      find('instagramInsightsError').textContent=codes[error?.code]||'Não foi possível consultar o engajamento. Nenhum resultado foi presumido.';
      find('instagramInsightsStatus').textContent='Engajamento indisponível nesta consulta.';
      find('instagramInsightsSource').textContent='';
      find('instagramInsightsMetrics').textContent='';
      find('instagramInsightsMedia').textContent='Atualize os dados ou confira a conexão da conta nas Configurações.';
      find('instagramRecommendations').textContent='As recomendações não puderam ser conferidas.';
      controls();
    }
  }
  async function act(operation){
    if(busy||!canManage())return;
    busy=true;find('instagramInsightsError').textContent='';controls();
    try{await operation();}
    catch(error){find('instagramInsightsError').textContent=codes[error?.code]||'Não foi possível concluir a análise. Confira a conexão e tente novamente.';}
    finally{busy=false;controls();}
  }
  find('instagramInsightsPeriodForm')?.addEventListener('submit',event=>{event.preventDefault();if(!busy)void load();});
  find('instagramInsightsSync')?.addEventListener('click',()=>{
    if(report?.readiness?.enabled!==true||report?.readiness?.configured!==true||report?.readiness?.ready!==true)return;
    void act(async()=>{
      const result=await api('/api/admin/instagram/insights/sync',{method:'POST',body:'{}'});
      await load();
      const sync=result?.sync||{};
      if(sync.status==='SUCCESS'&&!sync.errorCode)toast('Dados da Meta consultados. Confira o período e a data de coleta.');
      else{
        const message=codes[sync.errorCode]||(sync.status==='PARTIAL'?'Consulta parcial. Confira os campos indisponíveis e a data de coleta.':
          sync.status==='RUNNING'?'A consulta está em andamento. Atualize o painel em instantes.':'A coleta não foi confirmada. Confira a conexão antes de tentar novamente.');
        find('instagramInsightsError').textContent=message;
        toast(message,sync.status==='FAILED'?'error':'');
      }
    });
  });
  find('instagramRecommendationForm')?.addEventListener('submit',event=>{
    event.preventDefault();
    if(find('instagramRecommendationGenerate')?.disabled)return;
    void act(async()=>{
      const result=await api('/api/admin/instagram/insights/recommendations',{method:'POST',body:JSON.stringify({
        goal:find('instagramRecommendationGoal').value,planCode:find('instagramRecommendationPlan').value||null
      })});
      if(!result?.recommendation?.id||result.recommendation.status!=='DRAFT'||typeof result.recommendation.caption!=='string')throw new Error('RECOMMENDATION_UNAVAILABLE');
      report={...report,recommendations:[result.recommendation,...recommendations().filter(item=>item.id!==result.recommendation.id)]};
      renderRecommendations();toast('Rascunho da IA criado. Nenhuma publicação foi aprovada.');
    });
  });
  find('instagramRecommendations')?.addEventListener('click',event=>{
    const button=event.target.closest('[data-insights-use-draft]');if(!button||busy||!canManage())return;
    const item=recommendations().find(candidate=>candidate.id===button.dataset.insightsUseDraft);
    if(item?.status==='DRAFT'&&typeof item.caption==='string'){onDraft(item);toast('Texto transferido para o rascunho. Escolha a imagem e revise antes de salvar.');}
  });
  controls();
  return {load};
}
