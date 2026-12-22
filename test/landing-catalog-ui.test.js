import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { createLanding } from '../public/landing.js';

const html=await readFile(new URL('../public/landing.html',import.meta.url),'utf8');
const defaultPlans=[{code:'monthly',name:'Mensal atual',priceCents:7360,durationMonths:1},
  {code:'annual',name:'Anual atual',priceCents:99900,durationMonths:12}];
function fixture({search='',plans=defaultPlans,getCatalogue,checkoutUrl='https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=synthetic'}={}) {
  const dom=new JSDOM(html,{url:`https://gate.synthetic.example/captacao${search}`}),document=dom.window.document;
  const calls=[],navigations=[];let gets=0;
  const state={plans,postResponse:null};
  const fetchImpl=async(path,options={})=>{
    calls.push({path,options});
    if(path==='/api/public/plans') {
      gets++;return getCatalogue ? getCatalogue(gets,state) : {ok:true,json:async()=>({plans:state.plans})};
    }
    assert.equal(path,'/api/public/leads');assert.equal(options.method,'POST');
    if(state.postResponse)return typeof state.postResponse==='function'?state.postResponse():state.postResponse;
    return {ok:true,json:async()=>({checkoutUrl})};
  };
  const ui=createLanding({document,fetchImpl,navigate:url=>navigations.push(url)});
  const form=document.getElementById('leadForm'),select=form.elements.desiredPlan,button=form.querySelector('[type="submit"]');
  const fill=()=>{Object.assign(form.elements.name,{value:'Pessoa sintética'});form.elements.email.value='synthetic@example.test';
    form.elements.whatsapp.value='5511988887001';form.elements.desiredLogin.value='Synthetic.Login';form.elements.consent.checked=true;};
  return {dom,document,form,select,button,ui,state,calls,navigations,fill,close:()=>dom.window.close()};
}

test('landing has no stale prices or catalogue claims before the public API loads',()=>{
  const f=fixture();try {
    assert.doesNotMatch(html,/R\$\s*\d|canais de esportes|on-demand|principais plataformas|mais vantajoso|melhor valor/i);
    assert.equal(f.document.querySelectorAll('.plan-card').length,0);assert.equal(f.button.disabled,true);assert.equal(f.select.disabled,true);
  } finally{f.close();}
});
test('landing renders authoritative values, selects the annual CTA and submits the same active plan',async()=>{
  const f=fixture({search:'?plan=annual'});try {
    await f.ui.load();assert.equal(f.select.value,'annual');assert.equal(f.document.querySelectorAll('.plan-card').length,2);
    assert.match(f.document.getElementById('publicPlans').textContent,/73,60/);assert.match(f.document.getElementById('publicPlans').textContent,/999,00/);
    assert.match(f.document.getElementById('publicPlans').textContent,/12 meses/);f.fill();
    assert.equal(await f.ui.submit(),true);
    const post=f.calls.find(call=>call.path==='/api/public/leads'),body=JSON.parse(post.options.body);
    assert.equal(body.desiredPlan,'annual');assert.equal(body.desiredLogin,'synthetic.login');assert.equal(body.consent,true);
    assert.equal(body.expectedPriceCents,99900);assert.equal(body.expectedDurationMonths,12);
    assert.equal(f.navigations.length,1);assert.equal(f.button.disabled,true);
    assert.equal(await f.ui.submit(),false);assert.equal(f.calls.filter(call=>call.path==='/api/public/leads').length,1);
  } finally{f.close();}
});
test('unsupported and inactive plans cannot be selected through a query string',async()=>{
  const f=fixture({search:'?plan=quarterly',plans:[...defaultPlans,
    {code:'quarterly',name:'Inativo',priceCents:10000,durationMonths:3,active:false},
    {code:'private',name:'Interno',priceCents:100,durationMonths:1}]});
  try {
    await f.ui.load();assert.equal(f.select.value,'monthly');assert.equal(f.select.options.length,2);
    assert.doesNotMatch(f.document.getElementById('publicPlans').textContent,/Inativo|Interno/);
    f.document.querySelector('[data-plan="annual"]').click();assert.equal(f.select.value,'annual');
  } finally{f.close();}
});
test('catalogue names are rendered as text rather than executable HTML',async()=>{
  const name='<img src=x onerror="window.pwned=true">';
  const f=fixture({plans:[{code:'monthly',name,priceCents:7360,durationMonths:1}]});
  try {
    await f.ui.load();const cards=f.document.getElementById('publicPlans');assert.ok(cards.textContent.includes(name));
    assert.equal(cards.querySelectorAll('img,script,[onerror]').length,0);assert.equal(f.dom.window.pwned,undefined);
  } finally{f.close();}
});
test('an unavailable or empty catalogue prevents checkout even through programmatic submission',async()=>{
  for(const getCatalogue of [async()=>({ok:false}),async()=>({ok:true,json:async()=>({plans:[]})}),async()=>{throw new Error('offline');}]) {
    const f=fixture({getCatalogue});try {
      await f.ui.load();f.fill();assert.equal(await f.ui.submit(),false);assert.equal(f.button.disabled,true);
      assert.equal(f.calls.filter(call=>call.path==='/api/public/leads').length,0);assert.equal(f.navigations.length,0);
      assert.equal(f.document.getElementById('catalogRetry').hidden,false);
    } finally{f.close();}
  }
});
test('changed price is shown again and requires another submission before checkout',async()=>{
  const f=fixture();try {
    await f.ui.load();f.fill();f.state.plans=[{...defaultPlans[0],priceCents:8100},defaultPlans[1]];
    assert.equal(await f.ui.submit(),false);assert.equal(f.calls.filter(call=>call.path==='/api/public/leads').length,0);
    assert.match(f.document.getElementById('publicPlans').textContent,/81,00/);
    assert.doesNotMatch(f.document.getElementById('publicPlans').textContent,/73,60/);
    assert.match(f.document.getElementById('leadMessage').textContent,/foram atualizados/);
    assert.equal(await f.ui.submit(),true);assert.equal(f.calls.filter(call=>call.path==='/api/public/leads').length,1);
  } finally{f.close();}
});
test('a removed plan or failed recheck blocks the previously reviewed checkout',async()=>{
  for(const next of [async()=>({ok:true,json:async()=>({plans:[defaultPlans[0]]})}),async()=>({ok:false})]) {
    const f=fixture({search:'?plan=annual',getCatalogue:async n=>n===1?{ok:true,json:async()=>({plans:defaultPlans})}:next()});
    try {
      await f.ui.load();f.fill();assert.equal(await f.ui.submit(),false);
      assert.equal(f.calls.filter(call=>call.path==='/api/public/leads').length,0);assert.equal(f.navigations.length,0);
    }finally{f.close();}
  }
});
test('unsafe checkout destinations are refused and the customer receives a recovery instruction',async()=>{
  const f=fixture({checkoutUrl:'javascript:window.pwned=true'});try {
    await f.ui.load();f.fill();assert.equal(await f.ui.submit(),false);assert.equal(f.navigations.length,0);
    assert.match(f.document.getElementById('leadMessage').textContent,/área do cliente/);
  }finally{f.close();}
});
test('a server-side catalogue conflict reloads the offer and never automatically repeats the request',async()=>{
  const f=fixture();try {
    await f.ui.load();f.fill();f.state.postResponse=()=>{
      f.state.plans=[{...defaultPlans[0],priceCents:8123},defaultPlans[1]];
      return {ok:false,status:409,json:async()=>({code:'PUBLIC_CATALOG_CHANGED',error:'Confira o catálogo atualizado.'})};
    };
    assert.equal(await f.ui.submit(),false);assert.equal(f.calls.filter(call=>call.path==='/api/public/leads').length,1);
    assert.match(f.document.getElementById('publicPlans').textContent,/81,23/);
    assert.match(f.document.getElementById('leadMessage').textContent,/envie novamente/);assert.equal(f.navigations.length,0);
    f.state.postResponse=null;assert.equal(await f.ui.submit(),true);
    const posts=f.calls.filter(call=>call.path==='/api/public/leads');assert.equal(posts.length,2);
    assert.equal(JSON.parse(posts[1].options.body).expectedPriceCents,8123);
  }finally{f.close();}
});
