import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { createInstagramInsights } from '../public/instagram-insights.js';
import { createInstagram } from '../public/instagram.js';
const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
const settle=async()=>{await new Promise(resolve=>setImmediate(resolve));await new Promise(resolve=>setImmediate(resolve));};
const reportFixture=()=>({
  readiness:{enabled:true,configured:true,ready:true,missing:[],aiConfigured:true,autoDraftsEnabled:true,permissionVerifiedAt:'2031-02-01T10:00:00Z'},
  account:{id:'123',username:'gate.fixture'},period:{days:30,since:'2031-01-02T10:00:00Z',until:'2031-02-01T10:00:00Z',basis:'MEDIA_PUBLISHED_WITHIN_RANGE_METRICS_LIFETIME'},
  lastSync:{status:'SUCCESS',completedAt:'2031-02-01T10:00:00Z',truncated:true},
  items:[{mediaId:'one',caption:'Post fixture',permalink:'https://www.instagram.com/p/FIXTURE/',publishedAt:'2031-01-10T10:00:00Z',collectedAt:'2031-02-01T10:00:00Z',
    metrics:{reach:100,views:null,likes:10,comments:2,saved:1,shares:2,totalInteractions:null},ranking:{eligible:true,interactions:15,interactionRate:.15,interactionsSource:'DERIVED_LIKES_COMMENTS_SAVED_SHARES'}}],
  ranking:[1,2,3].map(id=>({mediaId:String(id),metrics:{reach:100},ranking:{eligible:true}})),
  recommendations:[],evidencePolicy:{minimumMedia:3,minimumReachPerMedia:10,minimumSummedPostReach:100}
});
function fixture({read=true,manage=true,report=reportFixture(),handler,integrated=false}={}){
  const dom=new JSDOM(html,{url:'https://gate.example.com'}),document=dom.window.document,calls=[],drafts=[],notices=[];
  const data={report};
  const api=async(path,options={})=>{
    calls.push({path,...options});
    if(handler){const r=await handler(path,options,data);if(r!==undefined)return r;}
    if(path.startsWith('/api/admin/instagram/insights?'))return data.report;
    if(path.endsWith('/insights/sync'))return {sync:{status:'SUCCESS'},report:data.report};
    if(path.endsWith('/insights/recommendations'))return {recommendation:{id:'recommendation-1',status:'DRAFT',goal:'ACQUISITION',caption:'Legenda de teste baseada nos dados.',visualBrief:'Uma imagem para revisar.',generatedAt:'2031-02-01T10:00:00Z',requiresReview:true}};
    if(path==='/api/admin/instagram/posts')return {items:[],readiness:{ready:false}};
    if(path==='/api/admin/instagram/caption')return {caption:'Texto sugerido.',altText:'Revisar imagem.'};
    throw new Error('UNEXPECTED_LOCAL_REQUEST');
  };
  const ui=integrated?createInstagram({api,document,canRead:()=>read,canManage:()=>manage}):
    createInstagramInsights({api,document,canRead:()=>read,canManage:()=>manage,onDraft:rec=>drafts.push(rec),toast:(...args)=>notices.push(args)});
  const field=id=>document.getElementById(id);
  const click=async id=>{field(id).click();await settle();};
  const submit=async id=>{field(id).dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));await settle();};
  return {dom,document,ui,calls,drafts,notices,data,field,click,submit,close:()=>dom.window.close()};
}
test('insights UI does not query or mutate without read/manage permissions',async()=>{
  const f=fixture({read:false,manage:false});
  try{await f.ui.load();await f.click('instagramInsightsSync');await f.submit('instagramRecommendationForm');assert.equal(f.calls.length,0);}finally{f.close();}
});
test('unconnected insights show explanatory empty state and never invent engagement metrics',async()=>{
  const f=fixture({report:{readiness:{enabled:false,configured:false,ready:false,aiConfigured:false},account:null,lastSync:null,items:[],ranking:[],recommendations:[]}});
  try{
    await f.ui.load();
    assert.match(f.field('instagramInsightsStatus').textContent,/desativada/);
    assert.match(f.field('instagramInsightsMedia').textContent,/Nenhum dado demonstrativo/);
    assert.equal(f.field('instagramInsightsMedia').querySelector('table'),null);
    assert.equal(f.field('instagramInsightsSync').disabled,true);
    assert.equal(f.field('instagramRecommendationGenerate').disabled,true);
    assert.match(f.field('instagramInsightsSource').textContent,/Nenhuma métrica armazenada/);
  }finally{f.close();}
});
test('insights render real zero separately from missing values, lifetime provenance and derived interactions',async()=>{
  const f=fixture();f.data.report.items[0].metrics.shares=0;
  try{
    await f.ui.load();
    const cells=[...f.field('instagramInsightsMedia').querySelectorAll('tbody td')];
    assert.equal(cells[1].textContent,'100');assert.equal(cells[2].textContent,'—');
    assert.match(cells[3].textContent,/15.*Soma de curtidas/s);assert.equal(cells[4].textContent,'15.0%');assert.equal(cells[6].textContent,'0');
    assert.match(f.field('instagramInsightsSource').textContent,/Meta Graph API.*acumuladas desde a publicação/);
    assert.match(f.field('instagramInsightsSource').textContent,/amostra limitada/);
    assert.match(f.field('instagramRecommendationsMode').textContent,/habilitada/);
  }finally{f.close();}
});
test('insights period and sync use only documented endpoints and require management for sync',async()=>{
  const f=fixture();
  try{
    await f.ui.load();f.field('instagramInsightsDays').value='7';await f.submit('instagramInsightsPeriodForm');
    assert.ok(f.calls.some(c=>c.path==='/api/admin/instagram/insights?days=7'));
    await f.click('instagramInsightsSync');
    const write=f.calls.find(c=>c.method==='POST');assert.equal(write.path,'/api/admin/instagram/insights/sync');assert.equal(write.body,'{}');
    assert.equal(f.calls.some(c=>/approve|publish|campaigns/.test(c.path)),false);
  }finally{f.close();}
  const readonly=fixture({manage:false});
  try{await readonly.ui.load();await readonly.click('instagramInsightsSync');assert.equal(readonly.calls.some(c=>c.method==='POST'),false);}finally{readonly.close();}
});
test('evidence-based recommendations remain drafts and never approve or publish',async()=>{
  const f=fixture();
  try{
    await f.ui.load();assert.equal(f.field('instagramRecommendationGenerate').disabled,false);
    f.field('instagramRecommendationGoal').value='RENEWAL';f.field('instagramRecommendationPlan').value='monthly';
    await f.submit('instagramRecommendationForm');
    const write=f.calls.find(c=>c.method==='POST');assert.equal(write.path,'/api/admin/instagram/insights/recommendations');
    assert.deepEqual(JSON.parse(write.body),{goal:'RENEWAL',planCode:'monthly'});
    assert.match(f.field('instagramRecommendations').textContent,/Rascunho da IA/);
    f.document.querySelector('[data-insights-use-draft]').click();
    assert.equal(f.drafts.length,1);assert.equal(f.drafts[0].status,'DRAFT');
    assert.equal(f.calls.some(c=>/approve|publish/.test(c.path)),false);
  }finally{f.close();}
});
test('failed or generating recommendations cannot be transferred as usable drafts',async()=>{
  const f=fixture();f.data.report.recommendations=[
    {id:'failed',status:'FAILED',caption:'Não utilizar',errorCode:'INSTAGRAM_INSIGHTS_GENERATION_FAILED'},
    {id:'pending',status:'GENERATING',caption:null}
  ];
  try{await f.ui.load();assert.equal(f.document.querySelector('[data-insights-use-draft]'),null);
    assert.match(f.field('instagramRecommendations').textContent,/Análise não concluída/);
    assert.match(f.field('instagramRecommendations').textContent,/Análise em andamento/);
    assert.doesNotMatch(f.field('instagramRecommendations').textContent,/Não utilizar/);
  }finally{f.close();}
});
test('insufficient data disables recommendations instead of generating from made-up performance',async()=>{
  const f=fixture();f.data.report.ranking=f.data.report.ranking.slice(0,2);
  try{await f.ui.load();await f.submit('instagramRecommendationForm');assert.equal(f.field('instagramRecommendationGenerate').disabled,true);
    assert.equal(f.calls.some(c=>c.method==='POST'),false);assert.match(f.field('instagramRecommendationHint').textContent,/ao menos 3 posts/);
  }finally{f.close();}
});
test('malicious content and links are rendered safely, and failed calls clear stale figures without exposing raw errors',async()=>{
  let fail=false;const secret='token=PRIVATE_TEST_ONLY';
  const f=fixture({handler:async path=>{if(fail&&path.includes('/insights?'))throw new Error(secret);}});
  const attack='<img src=x onerror=alert(1)>',item=f.data.report.items[0];
  item.caption=attack;item.permalink='javascript:alert(1)';f.data.report.account.username=attack;
  f.data.report.recommendations=[{id:'draft" onclick="bad',status:'DRAFT',caption:attack,visualBrief:attack}];
  try{
    await f.ui.load();assert.equal(f.field('instagramInsightsMedia').querySelector('img,[onerror],a'),null);
    assert.equal(f.field('instagramRecommendations').querySelector('[onclick],img'),null);
    assert.ok(f.field('instagramInsightsMedia').textContent.includes(attack));
    fail=true;await f.ui.load();
    assert.equal(f.field('instagramInsightsMedia').querySelector('table'),null);
    assert.equal(f.field('instagramInsightsMetrics').textContent,'');
    assert.doesNotMatch(f.field('instagramInsightsError').textContent,/PRIVATE_TEST_ONLY/);
    assert.equal(f.field('instagramRecommendationGenerate').disabled,true);
  }finally{f.close();}
});
test('integrated calendar suggestion controls cannot accidentally enable unready insights actions',async()=>{
  const f=fixture({integrated:true,report:{readiness:{enabled:false,configured:false,ready:false,aiConfigured:false},items:[],ranking:[],recommendations:[]}});
  try{
    await f.ui.load();f.field('instagramTopic').value='Tema de teste';await f.click('instagramSuggest');
    assert.equal(f.field('instagramInsightsSync').disabled,true);assert.equal(f.field('instagramRecommendationGenerate').disabled,true);
  }finally{f.close();}
});
test('using a data-backed recommendation fills only editable text and clears stale image and approval',async()=>{
  const f=fixture({integrated:true});
  f.data.report.recommendations=[{id:'draft-1',status:'DRAFT',caption:'Legenda com evidências.',visualBrief:'Imagem para revisar.',goal:'RENEWAL'}];
  try{
    f.field('instagramImage').value='https://example.com/old.jpg';f.field('instagramAlt').value='Imagem antiga';
    await f.ui.load();f.document.querySelector('[data-insights-use-draft]').click();await settle();
    assert.equal(f.field('instagramCaption').value,'Legenda com evidências.');
    assert.equal(f.field('instagramImage').value,'');assert.equal(f.field('instagramAlt').value,'');
    assert.equal(f.field('instagramApprovalForm').hidden,true);
    assert.equal(f.calls.some(c=>c.method==='POST'),false);
  }finally{f.close();}
});

test('sync stays blocked while paused or otherwise unready despite configured credentials',async()=>{
  const f=fixture();f.data.report.readiness.ready=false;f.data.report.readiness.missing=['GLOBAL_PAUSE'];
  try{await f.ui.load();assert.equal(f.field('instagramInsightsSync').disabled,true);
    f.field('instagramInsightsSync').dispatchEvent(new f.dom.window.Event('click',{bubbles:true}));await settle();
    assert.equal(f.calls.some(c=>c.path.endsWith('/insights/sync')),false);
    assert.match(f.field('instagramInsightsStatus').textContent,/pausadas/);
  }finally{f.close();}
});
test('an all-null provider snapshot counts consulted posts without claiming usable data',async()=>{
  const f=fixture();
  f.data.report.items[0].metrics={reach:null,views:null,likes:null,comments:null,saved:null,shares:null,totalInteractions:null};
  f.data.report.items[0].ranking={eligible:false,interactions:null,interactionRate:null};
  f.data.report.ranking=[];
  try{await f.ui.load();
    assert.match(f.field('instagramInsightsMetrics').textContent,/Posts consultados/);
    assert.doesNotMatch(f.field('instagramInsightsMetrics').textContent,/dados disponíveis/);
    assert.deepEqual([...f.field('instagramInsightsMedia').querySelectorAll('tbody td')].slice(1).map(node=>node.textContent),['—','—','—','—','—','—']);
    assert.match(f.field('instagramInsightsMedia').textContent,/Sem posição na comparação/);
  }finally{f.close();}
});
test('HTTP200 failed sync shows the normalized permission issue without a success notification',async()=>{
  const f=fixture({handler:async(path,options,data)=>{
    if(path.endsWith('/insights/sync')){
      data.report.lastSync={status:'FAILED',errorCode:'INSTAGRAM_INSIGHTS_PERMISSION_REQUIRED',completedAt:'2031-02-01T11:00:00Z'};
      return {sync:data.report.lastSync,report:data.report};
    }
  }});
  try{await f.ui.load();await f.click('instagramInsightsSync');
    assert.match(f.field('instagramInsightsStatus').textContent,/ainda não autorizou/);
    assert.match(f.field('instagramInsightsError').textContent,/ainda não autorizou/);
    assert.equal(f.notices.some(([message])=>message.includes('Dados da Meta consultados.')),false);
    assert.equal(f.notices.at(-1)[1],'error');
  }finally{f.close();}
});
test('partial and running sync statuses remain pending rather than announcing a successful collection',async()=>{
  for(const status of ['PARTIAL','RUNNING']){
    const f=fixture({handler:async(path,options,data)=>{
      if(path.endsWith('/insights/sync')){data.report.lastSync={status};return {sync:{status},report:data.report};}
    }});
    try{await f.ui.load();await f.click('instagramInsightsSync');
      assert.equal(f.notices.some(([message])=>message.includes('Dados da Meta consultados.')),false);
      assert.match(f.field('instagramInsightsStatus').textContent,status==='PARTIAL'?/Consulta parcial/:/em andamento/);
    }finally{f.close();}
  }
});
test('comparison order and positions follow the backend ranking without ranking recent or incomplete posts',async()=>{
  const f=fixture(),original=f.data.report.items[0];
  f.data.report.items=[
    {...original,mediaId:'recent',caption:'Post recente',ranking:{eligible:false,interactions:null,interactionRate:null}},
    {...original,mediaId:'second',caption:'Segundo comparável'},
    {...original,mediaId:'first',caption:'Primeiro comparável'}
  ];
  f.data.report.ranking=[{...f.data.report.items[2],rank:1},{...f.data.report.items[1],rank:2}];
  try{await f.ui.load();const rows=[...f.field('instagramInsightsMedia').querySelectorAll('tbody tr')];
    assert.match(rows[0].textContent,/Primeiro comparável.*1º por interações \/ alcance/s);
    assert.match(rows[1].textContent,/Segundo comparável.*2º por interações \/ alcance/s);
    assert.match(rows[2].textContent,/Post recente.*Sem posição na comparação/s);
    assert.doesNotMatch(rows[2].textContent,/3º/);
  }finally{f.close();}
});
