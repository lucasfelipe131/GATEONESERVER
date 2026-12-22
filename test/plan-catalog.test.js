import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import Fastify from 'fastify';
import { JSDOM } from 'jsdom';
import { registerPublicCatalogRoutes } from '../src/public-catalog-routes.js';
import { createLanding } from '../public/landing.js';

test('preserva os valores iniciais do catálogo e mostra os valores atuais da API pública', async () => {
  const [seed, landing] = await Promise.all([
    readFile(new URL('../src/seed.js', import.meta.url), 'utf8'),
    readFile(new URL('../public/landing.html', import.meta.url), 'utf8')
  ]);
  const expected = [
    ['monthly', 'Mensal', 1, 3000],
    ['quarterly', 'Trimestral', 3, 8500],
    ['semiannual', 'Semestral', 6, 15000],
    ['annual', 'Anual', 12, 27000]
  ];
  for (const [code, name, , cents] of expected) {
    assert.match(seed, new RegExp(`'${code}', '${name}', \\d+, ${cents}`));
  }
  const rows=expected.map(([code,name,duration_months,cents])=>({code,name,duration_months,price_cents:cents+623}));
  const app=Fastify(),dom=new JSDOM(landing,{url:'https://gate.synthetic.example/captacao?plan=annual'});
  registerPublicCatalogRoutes(app,{db:{query:async()=>({rows})}});
  const document=dom.window.document;
  const ui=createLanding({document,fetchImpl:async path=>{
    assert.equal(path,'/api/public/plans');
    const response=await app.inject({method:'GET',url:path});
    return {ok:response.statusCode===200,json:async()=>response.json()};
  }});
  const prices=()=>[...document.querySelectorAll('.plan-card .price')].map(node=>node.textContent);
  const money=cents=>(cents/100).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
  try {
    assert.equal(document.querySelectorAll('.plan-card').length,0);
    assert.equal(document.querySelector('#leadForm button[type="submit"]').disabled,true);
    await ui.load();
    assert.deepEqual(prices(),rows.map(row=>money(row.price_cents)));
    assert.deepEqual([...document.querySelector('[name="desiredPlan"]').options].map(option=>option.value),expected.map(([code])=>code));
    assert.equal(document.querySelector('[name="desiredPlan"]').value,'annual');
    const previous=rows[0].price_cents;rows[0].price_cents+=1000;
    await ui.load();
    assert.equal(prices()[0],money(rows[0].price_cents));
    assert.notEqual(prices()[0],money(previous));
  } finally {dom.window.close();await app.close();}
});

test('painel oferece link Mercado Pago diretamente na lista de clientes', async () => {
  const [html, script] = await Promise.all([
    readFile(new URL('../public/index.html', import.meta.url), 'utf8'),
    readFile(new URL('../public/app.js', import.meta.url), 'utf8')
  ]);
  assert.match(html, /id="paymentLinkDialog"/);
  assert.match(script, /data-payment-customer/);
  assert.match(script, /\/payment-link/);
});
