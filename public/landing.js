const SUPPORTED = new Set(['monthly','quarterly','semiannual','annual']);
const money = cents => (cents/100).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});

function plansFrom(body) {
  if(!Array.isArray(body?.plans))throw new Error('O catálogo de planos está indisponível.');
  const seen=new Set();
  return body.plans.map(plan=>({code:plan.code,name:plan.name,
    priceCents:plan.priceCents ?? plan.price_cents,durationMonths:plan.durationMonths ?? plan.duration_months,
    active:plan.active!==false})).filter(plan=>{
      if(!SUPPORTED.has(plan.code) || !plan.active || typeof plan.name!=='string' || !plan.name.trim() ||
        plan.name.length>120 || !Number.isSafeInteger(plan.priceCents) || plan.priceCents<=0 ||
        !Number.isSafeInteger(plan.durationMonths) || plan.durationMonths<=0 || seen.has(plan.code))return false;
      seen.add(plan.code);return true;
    });
}

function checkoutDestination(value,origin) {
  try {
    const url=new URL(value,origin);
    if(url.username||url.password)return null;
    if(url.origin===origin && url.pathname==='/pagamento')return url.href;
    const host=url.hostname.toLowerCase();
    return url.protocol==='https:' && (host==='mercadopago.com.br'||host.endsWith('.mercadopago.com.br')||
      host==='mercadopago.com'||host.endsWith('.mercadopago.com')) ? url.href : null;
  } catch {return null;}
}

export function createLanding({document=globalThis.document,fetchImpl=globalThis.fetch,
  navigate=url=>document.defaultView.location.assign(url)}={}) {
  const form=document.getElementById('leadForm'),select=form.elements.desiredPlan;
  const submit=form.querySelector('button[type="submit"]'),cards=document.getElementById('publicPlans');
  const status=document.getElementById('catalogStatus'),message=document.getElementById('leadMessage');
  const retry=document.getElementById('catalogRetry');
  const state={plans:[],loaded:false,loading:false,busy:false,completed:false};
  const node=(tag,text,className)=>{const result=document.createElement(tag);if(text!=null)result.textContent=text;if(className)result.className=className;return result;};
  const tell=(text,error=false)=>{message.textContent=text;message.style.color=error?'#df4b55':'#10a36a';};
  const sync=()=>{
    const disabled=!state.loaded||state.loading||state.busy||state.completed;
    submit.disabled=disabled;select.disabled=disabled;retry.disabled=state.loading||state.busy;
    for(const button of cards.querySelectorAll('.choose-plan')) {
      button.disabled=disabled;button.setAttribute('aria-pressed',String(button.dataset.plan===select.value));
      button.closest('.plan-card').classList.toggle('featured',button.dataset.plan===select.value);
    }
  };
  function render(preferred) {
    cards.replaceChildren();select.replaceChildren();
    for(const plan of state.plans) {
      const option=node('option',`${plan.name} — ${money(plan.priceCents)}`);option.value=plan.code;select.append(option);
      const article=node('article',null,'plan-card');article.append(node('span','PLANO DISPONÍVEL','eyebrow'),node('h2',plan.name));
      article.append(node('div',money(plan.priceCents),'price'));
      article.append(node('p',`${plan.durationMonths} ${plan.durationMonths===1?'mês':'meses'} por ciclo.`,'muted'));
      const button=node('button',`Escolher ${plan.name}`,'btn btn-secondary btn-block choose-plan');
      button.type='button';button.dataset.plan=plan.code;
      button.addEventListener('click',()=>{
        if(!state.loaded||state.busy||state.completed)return;
        select.value=plan.code;sync();document.getElementById('quero').scrollIntoView?.({behavior:'smooth'});
      });
      article.append(button);cards.append(article);
    }
    select.value=state.plans.some(plan=>plan.code===preferred)?preferred:(state.plans[0]?.code||'');
    status.textContent=state.plans.length?'Confira o plano e o valor antes de continuar.':'Não há planos disponíveis agora. Fale com a equipe pelo WhatsApp.';
    retry.hidden=state.plans.length>0;cards.setAttribute('aria-busy','false');sync();
  }
  async function load(preferred) {
    const selected=preferred ?? select.value ?? '';
    state.loading=true;state.loaded=false;cards.setAttribute('aria-busy','true');sync();
    try {
      const response=await fetchImpl('/api/public/plans',{cache:'no-store',credentials:'omit'});
      if(!response.ok)throw new Error('Não foi possível consultar os planos.');
      state.plans=plansFrom(await response.json());state.loaded=state.plans.length>0;render(selected);
      return state.plans;
    } catch {
      state.plans=[];state.loaded=false;cards.replaceChildren();select.replaceChildren(node('option','Planos indisponíveis'));
      status.textContent='Não foi possível consultar os planos agora. Tente novamente ou fale com a equipe pelo WhatsApp.';
      retry.hidden=false;cards.setAttribute('aria-busy','false');return [];
    } finally {state.loading=false;sync();}
  }
  async function send(event) {
    event?.preventDefault();
    if(state.busy||state.completed)return false;
    const reviewed=state.plans.find(plan=>plan.code===select.value);
    if(!state.loaded||!reviewed) {tell('Consulte os planos disponíveis antes de continuar.',true);return false;}
    if(!form.checkValidity()) {form.reportValidity?.();return false;}
    state.busy=true;tell('');sync();
    try {
      // A price shown earlier never silently becomes approval for a changed offer.
      const refreshed=await load(reviewed.code),selected=refreshed.find(plan=>plan.code===reviewed.code);
      if(!state.loaded) {tell('O catálogo está indisponível. Nenhum pedido foi enviado.',true);return false;}
      if(!selected||selected.priceCents!==reviewed.priceCents||selected.durationMonths!==reviewed.durationMonths||selected.name!==reviewed.name) {
        tell('Os planos foram atualizados. Confira o plano, o valor e a duração e envie novamente para continuar.',true);return false;
      }
      const data=Object.fromEntries(new document.defaultView.FormData(form));
      data.desiredPlan=selected.code;data.consent=form.elements.consent.checked;
      data.expectedPriceCents=selected.priceCents;data.expectedDurationMonths=selected.durationMonths;
      data.desiredLogin=String(data.desiredLogin||'').trim().toLowerCase();
      const response=await fetchImpl('/api/public/leads',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
      const body=await response.json();
      if(!response.ok&&body?.code==='PUBLIC_CATALOG_CHANGED') {
        await load(selected.code);
        tell(state.loaded?'Os planos foram atualizados. Confira o valor e a duração e envie novamente para continuar.':
          'Não foi possível conferir o catálogo atualizado. Nenhum novo pedido será enviado até a consulta ficar disponível.',true);
        return false;
      }
      if(!response.ok)throw new Error(typeof body?.error==='string'?body.error:'Não foi possível enviar o pedido.');
      const destination=typeof body.checkoutUrl==='string'&&checkoutDestination(body.checkoutUrl,document.defaultView.location.origin);
      if(!destination)throw new Error('O checkout não ficou disponível. Para continuar com segurança, acesse sua área do cliente ou fale pelo WhatsApp.');
      state.completed=true;tell('Abrindo o checkout seguro…');navigate(destination);return true;
    } catch(error) {
      tell(String(error.message||'Não foi possível enviar. Tente novamente em instantes.').slice(0,350),true);return false;
    } finally {state.busy=false;sync();}
  }
  form.addEventListener('submit',event=>{void send(event);});
  select.addEventListener('change',sync);retry.addEventListener('click',()=>{void load();});
  sync();
  const requested=new URLSearchParams(document.defaultView.location.search).get('plan');
  return {load:()=>load(requested),submit:send};
}

if(typeof document!=='undefined' && document.getElementById('leadForm'))void createLanding().load();
