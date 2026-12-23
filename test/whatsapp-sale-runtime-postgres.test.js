import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { migrateDatabase } from '../src/migrations.js';
import { registerQrInbound } from '../src/services/customer-memory.js';
import { LiveBillingAutomation } from '../src/services/live-billing.js';
import { processGateConversation } from '../src/services/conversation-runtime.js';
import { handleAgentInboundMessage } from '../src/services/whatsapp-agent-inbound.js';

test('authenticated QR and Cloud intake share the sale runtime without activating access or fabricating registration',async t=>{
  const pg=new PGlite({extensions:{pgcrypto}});
  const adapter=handle=>({query:async(sql,params)=>{
    const result=!params && /;\s*\S/.test(sql.trim().replace(/;$/,'')) ? (await handle.exec(sql)).at(-1) : await handle.query(sql,params);
    return {...result,rowCount:result.rowCount ?? result.affectedRows ?? result.rows.length};
  }});
  const db={...adapter(pg),transaction:fn=>pg.transaction(tx=>fn(adapter(tx)))};
  const config={AI_GROWTH_ENABLED:true,AI_WHATSAPP_ENABLED:false,GLOBAL_PAUSE:false,PUBLIC_BASE_URL:'https://gate.synthetic.example'};
  let providerCreates=0,number=1,blockAfterCheckout=false;
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async()=>{throw Error('NO_NETWORK_IN_SALE_RUNTIME_TEST');};
  const setting=(key,value)=>db.query('INSERT INTO system_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value',[key,JSON.stringify(value)]);
  const billingAutomation=new LiveBillingAutomation({db,assertEnabled:async()=>{
    if ((await db.query("SELECT value FROM system_settings WHERE key='global_pause'")).rows[0]?.value)
      throw Object.assign(new Error('LIVE_BILLING_PAUSED_OR_UNAVAILABLE'),{code:'LIVE_BILLING_PAUSED_OR_UNAVAILABLE'});
  },createCheckout:async charge=>{
    providerCreates++;
    assert.equal((await db.query('SELECT status FROM payments WHERE charge_id=$1',[charge.id])).rows[0].status,'PENDING');
    if(blockAfterCheckout)await setting('global_pause',true);
    return {id:'synthetic-pref-'+charge.id,checkoutUrl:'https://www.mercadopago.com.br/checkout/v1/redirect?pref_id='+charge.id,simulated:false};
  },recoverCheckout:async charge=>({id:'synthetic-pref-'+charge.id,checkoutUrl:'https://www.mercadopago.com.br/checkout/v1/redirect?pref_id='+charge.id,simulated:false})});
  const process=(phone,text,messageId=randomUUID(),overrides={})=>processGateConversation({db,config,billingAutomation,
    input:{conversationId:'whatsapp:'+phone,messageId,text,contentType:'TEXT',identity:{type:'WHATSAPP',provider:'whatsapp',value:phone}},...overrides});
  const fresh=async()=>{
    const phone='551188888'+String(number++).padStart(4,'0');
    await registerQrInbound(db,{phone,text:'Oi',providerId:randomUUID()});
    return {phone,customer:(await db.query('SELECT * FROM customers WHERE whatsapp_e164=$1',[phone])).rows[0]};
  };
  const counts=async customerId=>(await db.query(`SELECT
    (SELECT count(*)::int FROM subscriptions WHERE customer_id=$1) subscriptions,
    (SELECT count(*)::int FROM payments WHERE customer_id=$1) payments,
    (SELECT count(*)::int FROM charges ch JOIN subscriptions s ON s.id=ch.subscription_id WHERE s.customer_id=$1) charges`,[customerId])).rows[0];
  try {
    await migrateDatabase(db);await setting('global_pause',false);await setting('payment_mode','live');
    await db.query("INSERT INTO plans(code,name,duration_months,price_cents) VALUES('monthly','Mensal',1,3000)");

    await t.test('a QR-registered lead qualifies, receives an in-chat command, cancels a proposal and confirms one initial payment exactly once',async()=>{
      const c=await fresh(),before=providerCreates;
      await process(c.phone,'Quero conhecer os planos');await process(c.phone,'PULAR');await process(c.phone,'Samsung');
      const selected=await process(c.phone,'Mensal');
      assert.equal(selected.outcome,'GROWTH_QUALIFIED');assert.match(selected.response_text,/CONTRATAR MENSAL/);
      assert.doesNotMatch(selected.response_text,/\/captacao|https?:/);assert.deepEqual(await counts(c.customer.id),{subscriptions:0,payments:0,charges:0});
      assert.equal((await process(c.phone,'CONTRATAR MENSAL')).outcome,'SALE_OFFERED');
      assert.equal((await process(c.phone,'CANCELAR CONTRATAÇÃO')).outcome,'SALE_CANCELLED');
      assert.equal((await db.query('SELECT data->\'whatsapp_sale\' AS offer FROM conversation_sessions WHERE whatsapp_e164=$1',[c.phone])).rows[0].offer,null);
      assert.deepEqual(await counts(c.customer.id),{subscriptions:0,payments:0,charges:0});
      assert.equal((await process(c.phone,'CONTRATAR MENSAL')).outcome,'SALE_OFFERED');
      await process(c.phone,'SIM');assert.deepEqual(await counts(c.customer.id),{subscriptions:0,payments:0,charges:0});
      const confirmationId=randomUUID(),checkout=await process(c.phone,'CONFIRMAR CONTRATAÇÃO',confirmationId);
      assert.equal(checkout.outcome,'SALE_CHECKOUT_READY');assert.equal(providerCreates,before+1);
      assert.equal(checkout.response_facts.sale.plan_code,'monthly');assert.equal(checkout.response_facts.sale.duration_months,1);
      assert.match(checkout.response_text,/primeiro acesso após essa confirmação/);
      const replay=await process(c.phone,'CONFIRMAR CONTRATAÇÃO',confirmationId);
      assert.equal(replay.duplicate,true);assert.equal(replay.response_text,checkout.response_text);
      const consulted=await process(c.phone,'CONSULTAR CONTRATAÇÃO');
      assert.equal(consulted.response_facts.sale.charge_id,checkout.response_facts.sale.charge_id);
      assert.equal(providerCreates,before+1);assert.deepEqual(await counts(c.customer.id),{subscriptions:1,payments:1,charges:1});
      assert.equal((await process(c.phone,'CANCELAR CONTRATAÇÃO')).outcome,'SALE_REVIEW_REQUIRED');
      const ledger=(await db.query(`SELECT s.status,s.bitpanel_list_id,p.status AS payment_status,ch.stage
        FROM subscriptions s JOIN payments p ON p.subscription_id=s.id JOIN charges ch ON ch.id=p.charge_id WHERE s.customer_id=$1`,[c.customer.id])).rows[0];
      assert.deepEqual(ledger,{status:'pending',bitpanel_list_id:null,payment_status:'PENDING',stage:'new_sale'});
    });

    await t.test('Cloud intake without a customer creates a precise registration response and no account or payment',async()=>{
      const phone='5511777774321',queued=[],id='cloud-unregistered-'+randomUUID();
      const result=await handleAgentInboundMessage({db,config,queues:{messages:{add:async(name,data)=>queued.push({name,data})}},
        inbound:{id,from:phone,type:'text',text:'CONTRATAR MENSAL',timestamp:String(Math.floor(Date.now()/1000))},
        processConversation:input=>processGateConversation({db,config,billingAutomation,input})});
      assert.equal(result.queued,true);assert.equal(queued.length,1);
      assert.match(queued[0].data.text,/cadastro conferido neste número/);assert.match(queued[0].data.text,/ATENDENTE/);
      assert.doesNotMatch(queued[0].data.text,/https?:|CONFIRMAR CONTRATA/);
      assert.equal((await db.query('SELECT 1 FROM customers WHERE whatsapp_e164=$1',[phone])).rows.length,0);
      assert.equal((await db.query("SELECT outcome FROM agent_decisions WHERE idempotency_key=$1",['conversation:whatsapp:'+phone+':'+id])).rows[0].outcome,'SALE_REGISTRATION_REQUIRED');
    });

    await t.test('initial sales are not instantiated when growth is disabled or billing is not the live executor',async()=>{
      for(const overrides of [{config:{...config,AI_GROWTH_ENABLED:false}},{billingAutomation:{}}]) {
        const c=await fresh(),before=providerCreates;
        const result=await process(c.phone,'CONTRATAR MENSAL',randomUUID(),overrides);
        assert.notEqual(result.outcome,'SALE_OFFERED');assert.equal(providerCreates,before);
        assert.deepEqual(await counts(c.customer.id),{subscriptions:0,payments:0,charges:0});
      }
    });

    await t.test('a pause during checkout yields a protected silent result without a late link reply',async()=>{
      const c=await fresh();await process(c.phone,'CONTRATAR MENSAL');
      blockAfterCheckout=true;
      try {
        const result=await process(c.phone,'CONFIRMAR CONTRATAÇÃO');
        assert.equal(result.outcome,'GLOBAL_PAUSE');assert.equal(result.suppress_reply,true);assert.equal(result.response_text,'');
        assert.deepEqual(result.response_facts,{});assert.equal(result.customer_id,null);assert.equal(result.proposed_action,null);
        assert.deepEqual(result.tool_calls,[]);assert.equal(result.policy_result,'DENY');
      } finally {blockAfterCheckout=false;await setting('global_pause',false);}
    });
  } finally {globalThis.fetch=originalFetch;await pg.close();}
});
