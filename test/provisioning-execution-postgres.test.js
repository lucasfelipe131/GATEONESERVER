import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { migrateDatabase } from '../src/migrations.js';
import { markPaymentApproved } from '../src/services/billing.js';
import { claimRenewalExecution, verifyProvisioningExecutionBinding } from '../src/services/renewal-execution.js';
import { automationOverview } from '../src/services/automation-overview.js';
import { provisionInBitPanel } from '../src/integrations/bitpanel.js';

async function fixture() {
  const pg=new PGlite({extensions:{pgcrypto}});
  const adapter=handle=>({query:async(sql,params)=>{
    const result=!params&&/;\s*\S/.test(sql.trim().replace(/;$/,''))?(await handle.exec(sql)).at(-1):await handle.query(sql,params);
    return{...result,rowCount:result.rowCount??result.affectedRows??result.rows.length};
  }});
  const db={...adapter(pg),transaction:fn=>pg.transaction(tx=>fn(adapter(tx)))};
  await migrateDatabase(db);
  const customer=randomUUID(),subscription=randomUUID(),plan=randomUUID(),charge=randomUUID(),correlationId=randomUUID();
  await db.query("INSERT INTO plans(id,code,name,duration_months,price_cents) VALUES($1,'monthly','Mensal',1,3000)",[plan]);
  await db.query("INSERT INTO customers(id,name,whatsapp_e164,bitpanel_reference,source,status) VALUES($1,'Pessoa sintética','5511999999708','synthetic.new','landing_page','lead')",[customer]);
  await db.query("INSERT INTO subscriptions(id,customer_id,plan_id,expires_on,status) VALUES($1,$2,$3,'2026-12-31','pending')",[subscription,customer,plan]);
  await db.query("INSERT INTO charges(id,subscription_id,plan_id,stage,status,amount_cents,due_on,idempotency_key,message_text) VALUES($1,$2,$3,'new_sale','approved',3000,'2026-12-31',$4,'Pedido sintético')",[charge,subscription,plan,randomUUID()]);
  const setting=(key,value)=>db.query("INSERT INTO system_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[key,JSON.stringify(value)]);
  for(const [key,value] of Object.entries({global_pause:false,payment_mode:'live',bitpanel_mode:'live',renewal_requires_approval:true}))await setting(key,value);
  const approvedAt=new Date(Date.now()-10000).toISOString(),observedAt=new Date(Date.now()-5000).toISOString();
  const provider={id:'777001122',provider:'mercadopago',status:'approved',live_mode:true,currency_id:'BRL',date_approved:approvedAt};
  const proof={source:'PROVIDER_RECONCILIATION',providerVerified:true,observedAt};
  const marked=await markPaymentApproved(db,charge,provider,proof);
  await db.query('UPDATE renewal_jobs SET approved_at=now() WHERE id=$1',[marked.renewalId]);
  const claim=await claimRenewalExecution(db,{renewalId:marked.renewalId,correlationId,requiresApproval:true});
  assert.equal(claim.claimed,true);assert.equal(claim.automatic,false);
  const input={renewalId:marked.renewalId,correlationId,customerId:customer,subscriptionId:subscription,username:'synthetic.new',currentExpiry:'2026-12-31',
    paymentId:marked.paymentId,chargeId:charge,planCode:'monthly',amountCents:3000,durationMonths:1};
  return{pg,db,customer,subscription,plan,charge,provider,proof,marked,input,setting};
}

test('paid initial registration is idempotent and revalidated before creation and credential persistence',async t=>{
  const f=await fixture();let network=0;
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async()=>{network++;throw Error('NO_NETWORK_IN_PROVISIONING_TEST');};
  try{
    await t.test('a provider-confirmed payment keeps one customer, subscription and execution reservation',async()=>{
      assert.deepEqual(await verifyProvisioningExecutionBinding(f.db,f.input),{verified:true});
      assert.deepEqual(await verifyProvisioningExecutionBinding(f.db,{...f.input,providerListId:'831'}),{verified:true});
      assert.equal((await markPaymentApproved(f.db,f.charge,f.provider,f.proof)).duplicate,true);
      for(const table of ['customers','subscriptions','renewal_jobs','payments'])assert.equal((await f.db.query(`SELECT count(*)::int n FROM ${table}`)).rows[0].n,1);
      await assert.rejects(claimRenewalExecution(f.db,{renewalId:f.marked.renewalId,correlationId:f.input.correlationId}),/RENEWAL_RESULT_REQUIRES_REVIEW/);
    });
    await t.test('a payment refund between reservation and submit blocks creation',async()=>{
      await f.db.query("UPDATE payments SET status='REFUNDED' WHERE id=$1",[f.marked.paymentId]);
      await assert.rejects(verifyProvisioningExecutionBinding(f.db,f.input),/VERIFIED_PAYMENT_REQUIRED/);
      await f.db.query("UPDATE payments SET status='CONFIRMED' WHERE id=$1",[f.marked.paymentId]);
    });
    await t.test('an administrative confirmation without an observed live provider payment cannot create access',async()=>{
      await f.db.query('UPDATE payments SET provider_observed_at=NULL WHERE id=$1',[f.marked.paymentId]);
      await assert.rejects(verifyProvisioningExecutionBinding(f.db,f.input),/PROVISIONING_PROVIDER_PAYMENT_REQUIRED/);
      await f.db.query('UPDATE payments SET provider_observed_at=$2 WHERE id=$1',[f.marked.paymentId,f.proof.observedAt]);
      await f.db.query("UPDATE payments SET provider_payload=provider_payload||'{\"live_mode\":false}'::jsonb WHERE id=$1",[f.marked.paymentId]);
      await assert.rejects(verifyProvisioningExecutionBinding(f.db,f.input),/PROVISIONING_PROVIDER_PAYMENT_REQUIRED/);
      await f.db.query("UPDATE payments SET provider_payload=provider_payload||'{\"live_mode\":true}'::jsonb WHERE id=$1",[f.marked.paymentId]);
    });
    await t.test('pause, price changes and a changed username cancel submit without writing access',async()=>{
      await f.setting('global_pause',true);await assert.rejects(verifyProvisioningExecutionBinding(f.db,f.input),/AUTOMATIONS_PAUSED/);
      await f.setting('global_pause',false);
      await f.db.query('UPDATE plans SET price_cents=4000 WHERE id=$1',[f.plan]);
      await assert.rejects(verifyProvisioningExecutionBinding(f.db,f.input),/PROVISIONING_PLAN_CHANGED/);
      await f.db.query('UPDATE plans SET price_cents=3000 WHERE id=$1',[f.plan]);
      await f.db.query("UPDATE customers SET bitpanel_reference='other.login' WHERE id=$1",[f.customer]);
      await assert.rejects(verifyProvisioningExecutionBinding(f.db,f.input),/PROVISIONING_BINDING_CHANGED/);
      await f.db.query("UPDATE customers SET bitpanel_reference='synthetic.new' WHERE id=$1",[f.customer]);
      assert.equal((await f.db.query('SELECT access_password_encrypted FROM customers WHERE id=$1',[f.customer])).rows[0].access_password_encrypted,null);
    });
    await t.test('an account discovered on another subscription prevents attaching its credentials',async()=>{
      const other=randomUUID();
      await f.db.query("INSERT INTO customers(id,name,whatsapp_e164,bitpanel_reference) VALUES($1,'Outro sintético','5511999999709','reserved.other')",[other]);
      await f.db.query("INSERT INTO subscriptions(customer_id,plan_id,expires_on,bitpanel_list_id) VALUES($1,$2,'2026-12-31','000831')",[other,f.plan]);
      await assert.rejects(verifyProvisioningExecutionBinding(f.db,{...f.input,providerListId:'831'}),/PROVISIONING_BINDING_CONFLICT/);
    });
    await t.test('the completion check uses the caller transaction and revalidates a concurrent refund',async()=>{
      await assert.rejects(f.db.transaction(async client=>{
        await client.query("UPDATE payments SET status='REFUNDED' WHERE id=$1",[f.marked.paymentId]);
        await verifyProvisioningExecutionBinding(f.db,f.input,{client});
      }),/VERIFIED_PAYMENT_REQUIRED/);
      assert.equal((await f.db.query('SELECT status FROM payments WHERE id=$1',[f.marked.paymentId])).rows[0].status,'CONFIRMED');
    });
    await t.test('registration and review indicators count durable work rather than invented activity',async()=>{
      const overview=()=>automationOverview({db:f.db,config:{},env:{},growth:{summary:async()=>({})},
        instagram:{readiness:async()=>({enabled:false,missing:[]})},campaigns:{readiness:async()=>({enabled:false,missing:[]})}});
      await f.db.query("UPDATE renewal_jobs SET status='awaiting_approval',core_status='READY',attempts=0 WHERE id=$1",[f.marked.renewalId]);
      const pending=await overview();assert.equal(pending.metrics.registrations,1);assert.equal(pending.metrics.registration_pending,1);
      assert.equal(pending.metrics.registration_reviews,0);
      await f.db.query("UPDATE renewal_jobs SET status='manual_review',core_status='HUMAN_ACTION_REQUIRED' WHERE id=$1",[f.marked.renewalId]);
      const review=await overview();assert.equal(review.metrics.registration_pending,0);assert.equal(review.metrics.registration_reviews,1);
      assert.equal(review.metrics.renewal_reviews,1);
    });
    assert.equal(network,0);assert.equal((await f.db.query('SELECT count(*)::int n FROM message_logs')).rows[0].n,0);
  }finally{globalThis.fetch=originalFetch;await f.pg.close();}
});

test('live provisioning requires an up-to-date binding callback before opening a provider browser',async()=>{
  let sessions=0;
  const withSession=async()=>{sessions++;throw Error('MUST_NOT_OPEN_PROVIDER');};
  const config={BITPANEL_MODE:'live'};
  const subject={customer_name:'Pessoa sintética',customer_id:randomUUID(),bitpanel_reference:'synthetic.new'};
  await assert.rejects(provisionInBitPanel(config,subject,{withSession}),/PROVISIONING_BINDING_UNVERIFIED/);
  await assert.rejects(provisionInBitPanel({...config,BITPANEL_BEFORE_PROVISIONING_SUBMIT:async()=>({verified:false})},subject,{withSession}),/PROVISIONING_BINDING_UNVERIFIED/);
  assert.equal(sessions,0);
  assert.equal((await provisionInBitPanel({BITPANEL_MODE:'simulation'},subject,{withSession})).simulated,true);
  assert.equal(sessions,0);
});

test('a matching provider username does not disclose credentials or adopt another account',async()=>{
  let currentUrl,detailReads=0,createLookups=0;
  const values=['831','Outra conta','Ativa','synthetic.new','31/12/2026'];
  const headers=['ID','Proprietário','Estado','Usuário','Data de validade'];
  const search={isVisible:async()=>true,fill:async value=>assert.equal(value,'synthetic.new')};
  const page={goto:async url=>{currentUrl=url;},url:()=>currentUrl,waitForTimeout:async()=>{},waitForLoadState:async()=>{},
    getByLabel:()=>({count:async()=>1,nth:()=>search}),getByRole:()=>({count:async()=>0}),locator:selector=>{
      if(selector==='table thead th')return{first:()=>({waitFor:async()=>{}}),allInnerTexts:async()=>headers};
      if(selector==='table tbody tr')return{count:async()=>1,nth:()=>({locator:()=>({count:async()=>values.length,nth:i=>({innerText:async()=>values[i]})})})};
      if(selector.includes('main'))createLookups++;else detailReads++;
      throw Error('UNEXPECTED_PROVIDER_LOOKUP');
    }};
  await assert.rejects(provisionInBitPanel({BITPANEL_MODE:'live',BITPANEL_BASE_URL:'https://bitpanel.vip',
    BITPANEL_BEFORE_PROVISIONING_SUBMIT:async()=>({verified:true})},{bitpanel_reference:'synthetic.new'},
    {withSession:async(_config,task)=>task(page)}),/PROVISIONING_EXISTING_USERNAME_REQUIRES_REVIEW/);
  assert.equal(detailReads,0);assert.equal(createLookups,0);
});
