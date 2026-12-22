import test from 'node:test';
import assert from 'node:assert/strict';
import { automationOverview } from '../src/services/automation-overview.js';
import { SocialContentAgent } from '../src/services/social-content-agent.js';

const now = new Date('2026-12-22T12:00:00Z');
function fixture(settings = {}, config = {}) {
  const base = { AI_GROWTH_ENABLED:true,GLOBAL_PAUSE:false,AI_WHATSAPP_ENABLED:true,WHATSAPP_MODE:'live',PAYMENT_MODE:'live',BITPANEL_MODE:'live',
    BILLING_AUTOMATION_ENABLED:false,GATE_LIVE_BILLING_ENABLED:true,OPENAI_API_KEY:'synthetic-key',WHATSAPP_ACCESS_TOKEN:'synthetic-meta',
    WHATSAPP_PHONE_NUMBER_ID:'123',WHATSAPP_VERIFY_TOKEN:'synthetic-verify',META_APP_SECRET:'synthetic-secret',
    MERCADOPAGO_ACCESS_TOKEN:'synthetic-mp',MERCADOPAGO_WEBHOOK_SECRET:'synthetic-mp-secret',BITPANEL_STORAGE_STATE:'synthetic-state',...config };
  const db = {async query(sql,args) {
    if(sql.startsWith('SELECT value')) return {rows:Object.hasOwn(settings,args[0])?[{value:settings[args[0]]}]:[]};
    if(sql.startsWith('SELECT code')) return {rows:[{code:'monthly',duration_months:1,price_cents:3000}]};
    return {rows:[{conversations:2,human_requests:1,renewals:3,renewal_reviews:0,active_plans:4}]};
  }};
  return {db,config:base,now,env:{NODE_ENV:'production',GATE_TEST_MODE:'false',PROVIDER_MODE:'live',
    RAILWAY_PROJECT_ID:'a0f107fe-acaf-459f-a640-38ef6010d1e5',RAILWAY_ENVIRONMENT_ID:'697f58fb-5084-4cb3-bd9a-ecdbc921b7bc'},growth:{summary:async()=>({total:1,qualified:1})},
    instagram:{readiness:async()=>({enabled:false,ready:false,missing:['INSTAGRAM_PUBLISHING_DISABLED','INSTAGRAM_ACCESS_TOKEN_REQUIRED']})},
    campaigns:{readiness:async()=>({enabled:false,ready:false,missing:['CAMPAIGNS_DISABLED']})}};
}
const validPolicy = {enabled:true,provider:'mercadopago',operation:'renew',maxCreditsPerRenewal:12,
  activatedAt:'2026-12-01T00:00:00Z',validatedAt:'2026-12-22T10:00:00Z',validUntil:'2026-12-23T10:00:00Z',
  plans:{monthly:{durationMonths:1,priceCents:3000,creditCost:1}}};

test('readiness preserves the approval guard while recognizing a validated automatic renewal policy',async()=>{
  const data=await automationOverview(fixture({automatic_renewal_policy:validPolicy,renewal_requires_approval:true}));
  assert.equal(data.agents.find(a=>a.id==='renewal').ready,true);
  assert.equal(data.agents.find(a=>a.id==='service').connectionVerified,false);
  assert.equal(data.agents.find(a=>a.id==='instagram').ready,false);
  const serialized=JSON.stringify(data);
  for(const secret of ['synthetic-key','synthetic-meta','synthetic-state','synthetic-mp-secret']) assert.ok(!serialized.includes(secret));
});
test('effective database pause and expired policy prevent readiness without changing configuration',async()=>{
  const input=fixture({global_pause:true,automatic_renewal_policy:{...validPolicy,validUntil:'2026-12-21T10:00:00Z'}});
  const before=JSON.stringify(input.config);const data=await automationOverview(input);
  assert.equal(data.paused,true);assert.ok(data.agents.every(a=>!a.ready));
  assert.ok(data.agents.find(a=>a.id==='renewal').blockers.includes('RENEWAL_POLICY_REVIEW_REQUIRED'));
  assert.equal(JSON.stringify(input.config),before);
});
test('AI unavailable does not claim an active support agent, while deterministic qualification can remain ready',async()=>{
  const data=await automationOverview(fixture({}, {OPENAI_API_KEY:undefined}));
  assert.equal(data.agents.find(a=>a.id==='service').ready,false);
  assert.equal(data.agents.find(a=>a.id==='growth').ready,true);
});
test('a changed catalog price invalidates the automatic policy readiness',async()=>{
  const data=await automationOverview(fixture({automatic_renewal_policy:{...validPolicy,plans:{monthly:{durationMonths:1,priceCents:1,creditCost:1}}}}));
  assert.equal(data.agents.find(a=>a.id==='renewal').ready,false);
  assert.ok(data.agents.find(a=>a.id==='renewal').blockers.includes('RENEWAL_POLICY_REVIEW_REQUIRED'));
});
test('simulation billing cannot be combined with the live engine and a foreign environment cannot claim readiness',async()=>{
  const conflict=await automationOverview(fixture({automatic_renewal_policy:validPolicy},{BILLING_AUTOMATION_ENABLED:true}));
  assert.ok(conflict.agents.find(a=>a.id==='renewal').blockers.includes('BILLING_DISABLED'));
  const foreign=fixture({automatic_renewal_policy:validPolicy});foreign.env.RAILWAY_ENVIRONMENT_ID='staging';
  const result=await automationOverview(foreign);
  assert.ok(result.agents.find(a=>a.id==='renewal').blockers.includes('BILLING_ENVIRONMENT_UNVERIFIED'));
});
test('null expiry and whitespace source are not presented as valid policies',async()=>{
  for (const changes of [{validUntil:null},{validUntil:''},{validatedSource:' https://bitpanel.vip'}]) {
    const result=await automationOverview(fixture({automatic_renewal_policy:{...validPolicy,...changes}}));
    assert.equal(result.agents.find(a=>a.id==='renewal').ready,false);
  }
});

test('editorial suggestions contain only public material and append an authoritative current catalog offer',async()=>{
  let request;
  const db={query:async()=>({rows:[{code:'monthly',name:'Plano atual',duration_months:1,price_cents:3490}]})};
  const service=new SocialContentAgent({db,config:{OPENAI_API_KEY:'never-in-input'},generate:async(_config,input)=>{
    request=input;return {text:JSON.stringify({hook:'Conte com o GATE',body:'Converse com nosso atendimento para conhecer os planos.',callToAction:'Saiba mais pelo perfil.',altText:'Composição sugerida com o nome GATE em destaque.'})};
  }});
  const result=await service.suggest({topic:'Atendimento token=privado email@exemplo.com https://exemplo.com 55999999999',planCode:'monthly'});
  assert.match(result.caption,/34,90/);assert.equal(result.requiresReview,true);
  assert.ok(!request.input.includes('privado'));assert.ok(!request.input.includes('email@exemplo.com'));assert.ok(!request.input.includes('never-in-input'));
  assert.ok(!request.input.includes('55999999999'));
  assert.equal(request.responseSchema.schema.additionalProperties,false);
});
test('editorial agent rejects unsupported prices, invalid model output and inactive plan choices',async()=>{
  const db={query:async()=>({rows:[]})};let called=0;
  const service=new SocialContentAgent({db,config:{OPENAI_API_KEY:'synthetic'},generate:async()=>{called++;return {text:JSON.stringify({hook:'Pague R$ 9',body:'Oferta',callToAction:'Veja',altText:'Imagem'})};}});
  await assert.rejects(service.suggest({topic:'Tema',planCode:'monthly'}),{code:'SOCIAL_PLAN_UNAVAILABLE'});assert.equal(called,0);
  await assert.rejects(service.suggest({topic:'Tema'}),{code:'SOCIAL_DRAFT_REQUIRES_REWRITE'});
  service.generate=async()=>({text:'{"hook":'});
  await assert.rejects(service.suggest({topic:'Tema'}),{code:'SOCIAL_DRAFT_UNAVAILABLE'});
});
