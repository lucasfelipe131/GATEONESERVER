import { createInstagramInsights } from './instagram-insights.js';

const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'})[c]);
const statuses = {DRAFT:'Rascunho',QUEUED:'Agendada',CREATING:'Preparando imagem',PROCESSING:'Imagem em processamento',PUBLISHING:'Publicação em verificação',
  PUBLISHED:'Publicada',CANCELLED:'Cancelada',FAILED:'Não publicada',REVIEW:'Requer conferência'};
const date = value => value ? new Date(value).toLocaleString('pt-BR') : 'Após a aprovação';
const safeImage = value => {try {const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.password ? url.href:null;}catch{return null;}};

export function createInstagram({ api, document = globalThis.document, canRead, canManage, toast = () => {} }) {
  const find = id => document.getElementById(id);
  let currentPreview = null, busy = false, version = 0;
  const insights = createInstagramInsights({api,document,canRead,canManage,toast,onDraft: recommendation => {
    resetPreview();
    find('instagramName').value = recommendation.goal === 'RENEWAL' ? 'Relacionamento e renovação · rascunho da IA' : 'Aquisição de clientes · rascunho da IA';
    find('instagramCaption').value = recommendation.caption;
    find('instagramImage').value = '';
    find('instagramAlt').value = '';
    find('instagramAiImage').checked = false;
    find('instagramAiNotice').textContent = 'Sugestão baseada nos dados consultados. Escolha uma imagem, confira a oferta e escreva a descrição acessível antes de salvar o rascunho.';
    find('instagramForm').scrollIntoView?.({behavior:'smooth',block:'start'});
  }});
  function updateAccess() {
    const nav = document.querySelector('[data-page="instagram"]');
    if (nav) nav.hidden = !canRead();
    document.querySelectorAll('[data-social-manage]').forEach(node => node.hidden = !canManage());
  }
  function resetPreview() {
    currentPreview = null; find('instagramApprovalForm').hidden = true;
    find('instagramApproved').checked = false; find('instagramApprove').disabled = true;
  }
  function renderList(items) {
    find('instagramList').innerHTML = items.length ? items.map(post=>`<article class="social-post"><div><span class="status-tag">${escape(statuses[post.status] || 'Em análise')}</span>
      <h3>${escape(post.name)}</h3><p>${escape(date(post.scheduledAt))}</p><p class="social-caption">${escape(post.caption)}</p></div><div class="social-actions">
      ${canManage()&&post.status==='DRAFT'?`<button type="button" class="btn btn-secondary" data-social-preview="${escape(post.id)}">Gerar prévia</button>`:''}
      ${canManage()&&['DRAFT','QUEUED','PROCESSING'].includes(post.status)?`<button type="button" class="btn btn-secondary" data-social-cancel="${escape(post.id)}">Cancelar</button>`:''}
      ${canManage()&&post.status==='REVIEW'?`<button type="button" class="btn btn-secondary" data-social-reconcile="${escape(post.id)}">Conferir na Meta</button>`:''}
      </div></article>`).join('') : '<p class="muted">Nenhuma publicação preparada. Crie o primeiro rascunho.</p>';
  }
  async function load() {
    if (!canRead()) return;
    const insightsLoad = insights.load();
    const current = ++version;
    find('instagramError').textContent = '';
    try {
      const data = await api('/api/admin/instagram/posts');
      if (current !== version) return;
      const ready = data.readiness || {};
      find('instagramStatus').textContent = ready.ready ? 'Configuração preenchida. A conta e a permissão de publicação serão conferidas na prévia e antes de publicar.'
        : 'Publicação aguardando configuração ou liberação. Para salvar rascunhos, cadastre também o domínio público das imagens nas Configurações.';
      renderList(data.items || data.posts || []);
    } catch (error) { if(current===version) {find('instagramError').textContent=error.message;find('instagramStatus').textContent='Não foi possível consultar o calendário.';} }
    await insightsLoad;
  }
  async function act(operation) {
    if (busy || !canManage()) return;
    busy = true; find('instagramError').textContent = '';
    document.querySelectorAll('[data-page-panel="instagram"] button').forEach(node=>{if(!node.closest('.social-insights-panel'))node.disabled=true;});
    try { await operation(); }
    catch (error) { find('instagramError').textContent = error.message; }
    finally { busy=false;document.querySelectorAll('[data-page-panel="instagram"] button').forEach(node=>{if(!node.closest('.social-insights-panel'))node.disabled=false;});find('instagramApprove').disabled=!currentPreview?.ready||!find('instagramApproved').checked; }
  }
  find('instagramRefresh')?.addEventListener('click', () => { void load(); });
  find('instagramForm')?.addEventListener('submit', event => {
    event.preventDefault();
    void act(async()=>{
      const input={name:find('instagramName').value.trim(),imageUrl:find('instagramImage').value.trim(),caption:find('instagramCaption').value.trim(),
        altText:find('instagramAlt').value.trim(),isAiGenerated:find('instagramAiImage').checked};
      await api('/api/admin/instagram/posts',{method:'POST',body:JSON.stringify(input)});
      resetPreview();toast('Rascunho salvo. Gere a prévia antes de aprovar.');await load();
    });
  });
  find('instagramSuggest')?.addEventListener('click',()=>{
    void act(async()=>{
      const result=await api('/api/admin/instagram/caption',{method:'POST',body:JSON.stringify({topic:find('instagramTopic').value.trim(),planCode:find('instagramPlan').value||null})});
      find('instagramCaption').value=result.caption;find('instagramAlt').value=result.altText;
      find('instagramAiNotice').textContent='Sugestão da IA. Revise a legenda e confira se a descrição corresponde à imagem escolhida. Salve um novo rascunho para usar o texto.';
    });
  });
  find('instagramList')?.addEventListener('click',event=>{
    const button=event.target.closest('[data-social-preview],[data-social-cancel],[data-social-reconcile]');
    if(!button)return;
    void act(async()=>{
      if(button.dataset.socialPreview){
        resetPreview();
        const result=await api(`/api/admin/instagram/posts/${encodeURIComponent(button.dataset.socialPreview)}/preview`);
        const preview=result.preview;currentPreview={id:result.post.id,hash:preview.hash,ready:result.readiness?.ready===true};
        const src=safeImage(preview.imageUrl);
        find('instagramPreview').innerHTML=`<p>Conta: <strong>${escape(preview.account?.username || preview.account?.id || '')}</strong></p>
          ${src?`<img class="social-preview-image" src="${escape(src)}" alt="${escape(preview.altText || 'Imagem da publicação')}" referrerpolicy="no-referrer" />`:''}
          <p class="social-caption">${escape(preview.caption)}</p><p class="hint">${preview.isAiGenerated?'Imagem marcada como gerada por IA.':'Confira imagem e legenda antes de autorizar.'}</p>`;
        find('instagramApprovalForm').hidden=false;
      } else if(button.dataset.socialCancel){
        await api(`/api/admin/instagram/posts/${encodeURIComponent(button.dataset.socialCancel)}/cancel`,{method:'POST',body:'{}'});resetPreview();await load();
      } else {
        await api(`/api/admin/instagram/posts/${encodeURIComponent(button.dataset.socialReconcile)}/reconcile`,{method:'POST',body:'{}'});await load();
      }
    });
  });
  find('instagramApproved')?.addEventListener('change',()=>find('instagramApprove').disabled=busy||!currentPreview?.ready||!find('instagramApproved').checked);
  find('instagramApprovalForm')?.addEventListener('submit',event=>{
    event.preventDefault();if(!currentPreview?.ready||!find('instagramApproved').checked)return;
    void act(async()=>{
      const value=find('instagramSchedule').value;const approval={previewHash:currentPreview.hash,...(value?{scheduledAt:new Date(value).toISOString()}:{})};
      await api(`/api/admin/instagram/posts/${encodeURIComponent(currentPreview.id)}/approve`,{method:'POST',body:JSON.stringify(approval)});
      resetPreview();find('instagramPreview').textContent='Publicação aprovada. Acompanhe o calendário abaixo.';toast('Publicação aprovada.');await load();
    });
  });
  return {load,updateAccess};
}
