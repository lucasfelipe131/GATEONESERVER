import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { createAutomation } from '../public/automation.js';
const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
const settle=async()=>{await new Promise(resolve=>setImmediate(resolve));await new Promise(resolve=>setImmediate(resolve));};
function fixture({read=true,manage=true,handler}={}){
  const dom=new JSDOM(html,{url:'https://gate.example.com'}),document=dom.window.document,calls=[],navigations=[];
  const data={
    overview:{paused:false,generatedAt:'2031-02-01T10:00:00Z',agents:[{id:'growth',title:'Captação',description:'Contato e qualificação.',enabled:true,ready:true,connectionVerified:false,blockers:[]}],
      metrics:{conversations:10,human_requests:0,renewals:2,registrations:3,registration_pending:1,registration_reviews:2,renewal_reviews:4},funnel:{qualified:5}},
    leads:{items:[{id:'lead-1',name:'Interessado fixture',whatsapp_masked:'••••1234',device:'PHONE',desired_plan:'monthly',stage:'QUALIFIED'}]}
  };
  const api=async(path,options={})=>{
    calls.push({path,...options});
    if(handler){const result=await handler(path,options,data);if(result!==undefined)return result;}
    if(path==='/api/admin/agents')return data.overview;
    if(path.startsWith('/api/admin/agents/leads?'))return data.leads;
    if(path.endsWith('/stage'))return {ok:true};
    throw new Error('UNEXPECTED_LOCAL_REQUEST');
  };
  const ui=createAutomation({api,document,canRead:()=>read,canManage:()=>manage,navigate:target=>navigations.push(target)});
  ui.updateAccess();
  return {dom,document,ui,calls,data,navigations,field:id=>document.getElementById(id),close:()=>dom.window.close()};
}
test('automation UI hides unavailable navigation and performs no calls without capability',async()=>{
  const f=fixture({read:false,manage:false});try{await f.ui.load();assert.equal(f.calls.length,0);assert.equal(f.document.querySelector('[data-page="agents"]').hidden,true);}finally{f.close();}
});
test('automation UI separates configuration readiness from verified connection and contact creation from released access',async()=>{
  const f=fixture();try{await f.ui.load();
    assert.match(f.field('agentsCards').textContent,/Configuração pronta/);assert.doesNotMatch(f.field('agentsCards').textContent,/Conexão verificada/);
    assert.match(f.field('agentsCards').textContent,/não comprova uma execução/);
    assert.match(f.field('agentsOperations').textContent,/3 cadastro.*recebido/s);
    assert.match(f.field('agentsOperations').textContent,/Acessos pagos aguardando preparação: 1/);
    assert.match(f.field('agentsOperations').textContent,/precisam de revisão: 2/);
    assert.match(f.field('agentsOperations').textContent,/pagamento recebido|Pagamento recebido/);
    assert.match(f.field('agentsUpdated').textContent,/registros do GATE/);
  }finally{f.close();}
});
test('automation UI uses em dash for missing data while retaining actual zero',async()=>{
  const f=fixture();delete f.data.overview.metrics.conversations;delete f.data.overview.metrics.registrations;
  try{await f.ui.load();const values=[...f.field('agentsMetrics').querySelectorAll('strong')].map(n=>n.textContent);
    assert.deepEqual(values,['—','0','2','5']);assert.match(f.field('agentsOperations').textContent,/— cadastro/);
  }finally{f.close();}
});
test('operational controls open existing customer, renewal, handoff and configuration views',async()=>{
  const f=fixture();f.data.overview.agents[0].ready=false;
  try{await f.ui.load();for(const route of ['customers','renewals','exceptions','settings'])f.document.querySelector(`[data-agent-go="${route}"]`).click();
    assert.deepEqual(f.navigations,['customers','renewals','exceptions','settings']);assert.equal(f.calls.some(c=>c.method),false);
  }finally{f.close();}
});
test('overview and funnel failures are isolated and stale success metrics do not survive an error',async()=>{
  let fail=false;
  const f=fixture({handler:async path=>{if(fail&&path==='/api/admin/agents')throw new Error('token=DO_NOT_RENDER');}});
  try{await f.ui.load();fail=true;await f.ui.load();
    assert.match(f.field('agentsMetrics').textContent,/indisponíveis/);assert.equal(f.field('agentsMetrics').querySelector('strong'),null);
    assert.match(f.field('agentLeads').textContent,/Interessado fixture/);
    assert.doesNotMatch(f.field('agentsError').textContent,/DO_NOT_RENDER/);
  }finally{f.close();}
  const second=fixture({handler:async path=>{if(path.includes('/leads?'))throw new Error('Unavailable');}});
  try{await second.ui.load();assert.match(second.field('agentsCards').textContent,/Configuração pronta/);
    assert.match(second.field('agentLeads').textContent,/Nenhum resultado foi presumido/);
  }finally{second.close();}
});
test('automation UI escapes hostile lead and overview text and protects opted-out/read-only leads from mutation',async()=>{
  const attack='<img src=x onerror=bad>',f=fixture({manage:false});
  f.data.overview.agents[0].title=attack;f.data.leads.items[0].name=attack;
  try{await f.ui.load();assert.equal(f.field('agentsCards').querySelector('img,[onerror]'),null);
    assert.equal(f.field('agentLeads').querySelector('img,[onerror],select'),null);assert.ok(f.field('agentLeads').textContent.includes(attack));
  }finally{f.close();}
  const opted=fixture();opted.data.leads.items[0].stage='OPTED_OUT';
  try{await opted.ui.load();assert.equal(opted.field('agentLeads').querySelector('select'),null);}finally{opted.close();}
});
test('lead stage control sends only a documented stage and shows failed conversion as unverified',async()=>{
  const f=fixture({handler:async(path)=>{if(path.endsWith('/stage'))throw Object.assign(new Error('DO_NOT_RENDER'),{code:'GROWTH_CONVERSION_NOT_VERIFIED'});}});
  try{await f.ui.load();const control=f.field('agentLeads').querySelector('select');control.value='CONVERTED';control.dispatchEvent(new f.dom.window.Event('change',{bubbles:true}));await settle();
    const mutation=f.calls.find(c=>c.method==='POST');assert.equal(mutation.path,'/api/admin/agents/leads/lead-1/stage');assert.deepEqual(JSON.parse(mutation.body),{stage:'CONVERTED'});
    assert.match(f.field('agentsError').textContent,/assinatura ativa verificada/);assert.equal(control.value,'');assert.equal(control.disabled,false);
  }finally{f.close();}
});
