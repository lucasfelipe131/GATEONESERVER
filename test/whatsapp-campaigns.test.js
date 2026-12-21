import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { migrateDatabase } from '../src/migrations.js';
import { WhatsAppCampaigns } from '../src/services/whatsapp-campaigns.js';

function adapter(pg) {
  const client = handle => ({query:async(sql,params)=>{
    const result=!params&&/;\s*\S/.test(sql.trim().replace(/;$/,''))?(await handle.exec(sql)).at(-1):await handle.query(sql,params);
    return {...result,rowCount:result.rowCount??result.affectedRows??result.rows.length};
  }});
  return {...client(pg),transaction:fn=>pg.transaction(tx=>fn(client(tx)))};
}

test('marketing campaigns use only a mocked Meta provider and preserve financial operations',async t=>{
  const pg = new PGlite({extensions:{pgcrypto}}),db=adapter(pg),actorId=randomUUID();
  let clock = new Date('2026-10-24T15:00:00Z'), posts=[],gets=0,template,postResult,postError,onGet,sendingCommitted=false,claimDelay=0;
  const transaction = db.transaction;
  db.transaction = async fn => {
    let reserved=false;
    const result=await transaction(client=>fn({query:async(sql,params)=>{
      if (sql.includes("SET status='SENDING'")) reserved=true;
      return client.query(sql,params);
    }}));
    if (reserved) {sendingCommitted=true;clock=new Date(clock.getTime()+claimDelay);}
    return result;
  };
  const config={WHATSAPP_CAMPAIGNS_ENABLED:true,GLOBAL_PAUSE:false,WHATSAPP_MODE:'live',WHATSAPP_ACCESS_TOKEN:'synthetic-only',
    WHATSAPP_BUSINESS_ACCOUNT_ID:'111',WHATSAPP_PHONE_NUMBER_ID:'222',WHATSAPP_GRAPH_VERSION:'v23.0',TIMEZONE:'America/Sao_Paulo'};
  const fetchImpl=async(url,options)=>{
    assert.match(url,/^https:\/\/graph\.facebook\.com\/v23\.0\/(?:111\/message_templates\?|222\/messages$)/);
    if(options.method==='GET') {gets++;if(onGet)await onGet();return {ok:true,status:200,json:async()=>({data:[template]})};}
    assert.equal(options.method,'POST');posts.push(JSON.parse(options.body));
    assert.equal(sendingCommitted,true,'SENDING must commit before a provider POST');
    if(postError)throw postError;
    return postResult || {ok:true,status:200,json:async()=>({messages:[{id:'wamid.synthetic-only'}]})};
  };
  const campaigns=new WhatsAppCampaigns({db,config,fetchImpl,now:()=>clock});
  let one,two;
  async function reset() {
    await db.query('DELETE FROM whatsapp_campaigns');await db.query('DELETE FROM whatsapp_marketing_consents');
    await db.query('DELETE FROM customers');await db.query('DELETE FROM plans');await db.query('DELETE FROM system_settings');
    await db.query('UPDATE whatsapp_campaign_dispatch_control SET last_attempt_at=NULL,not_before_at=NULL');
    posts=[];gets=0;postResult=null;postError=null;onGet=null;sendingCommitted=false;claimDelay=0;
    clock=new Date('2026-10-24T15:00:00Z');config.WHATSAPP_CAMPAIGNS_ENABLED=true;config.WHATSAPP_MODE='live';
    config.WHATSAPP_PHONE_NUMBER_ID='222';config.WHATSAPP_BUSINESS_ACCOUNT_ID='111';
    template={id:'333',name:'gate_offer',language:'pt_BR',status:'APPROVED',category:'MARKETING',components:[{type:'BODY',text:'Olá {{1}}, veja as novidades.'}]};
    one=randomUUID();two=randomUUID();
    await db.query(`INSERT INTO customers(id,name,whatsapp_e164,status,consent_contact)
      VALUES($1,'Cliente Um','5511999999101','active',true),($2,'Cliente Dois','5511999999102','active',true)`,[one,two]);
  }
  const consent = (customer=one,granted=true) => campaigns.setConsent(customer,{granted,source:'synthetic-explicit-form',evidence:'synthetic affirmative marketing opt-in'},actorId);
  async function draft() {return (await campaigns.create({name:'Campanha sintética',templateName:'gate_offer',language:'pt_BR',bodyParameters:['{{nome}}'],segment:'all'},actorId)).campaign;}
  async function queued() {const campaign=await draft(),preview=await campaigns.preview(campaign.id);await campaigns.approve(campaign.id,{previewHash:preview.preview.hash},actorId);return campaign;}
  const statuses=async campaignId=>(await db.query('SELECT status,error_code FROM whatsapp_campaign_deliveries WHERE campaign_id=$1 ORDER BY whatsapp_e164',[campaignId])).rows;
  const financial=async()=>(await db.query(`SELECT (SELECT count(*) FROM charges)::int AS charges,(SELECT count(*) FROM payments)::int AS payments,
    (SELECT count(*) FROM renewal_jobs)::int AS renewals,(SELECT count(*) FROM provisioning_operations)::int AS provisions`)).rows[0];
  try {
    await migrateDatabase(db);
    const before=await financial();

    await t.test('general contact consent alone is excluded and preview masks phones without sending',async()=>{
      await reset();const campaign=await draft();const preview=await campaigns.preview(campaign.id);
      assert.equal(preview.preview.eligible,0);assert.equal(preview.preview.excluded,2);
      assert.equal(preview.preview.reasons.MARKETING_CONSENT_REQUIRED,2);assert.equal(preview.readiness.ready,false);
      assert.equal(posts.length,0);assert.equal((await statuses(campaign.id)).length,0);
      await consent();const eligible=await campaigns.preview(campaign.id);
      assert.equal(eligible.preview.eligible,1);assert.equal(eligible.preview.templateText,template.components[0].text);
      assert.equal(eligible.preview.samples[0].message,'Olá Cliente Um, veja as novidades.');
      assert.equal(JSON.stringify(eligible).includes('5511999999101'),false);
      assert.equal(eligible.readiness.ready,true);
    });

    await t.test('disabled or simulation mode prevents approval and performs no provider request',async()=>{
      await reset();await consent();const campaign=await draft();config.WHATSAPP_CAMPAIGNS_ENABLED=false;
      const preview=await campaigns.preview(campaign.id);assert.equal(preview.readiness.enabled,false);assert.equal(gets,0);
      await assert.rejects(campaigns.approve(campaign.id,{previewHash:preview.preview.hash},actorId),{code:'CAMPAIGNS_DISABLED'});
      assert.deepEqual(await campaigns.processNext(),{processed:false,reason:'CAMPAIGNS_DISABLED'});assert.equal(posts.length,0);assert.equal(gets,0);
      config.WHATSAPP_CAMPAIGNS_ENABLED=true;config.WHATSAPP_MODE='simulation';
      assert.equal((await campaigns.processNext()).reason,'WHATSAPP_LIVE_REQUIRED');
      assert.equal((await campaigns.preview(campaign.id)).readiness.ready,false);assert.equal(gets,0);
    });

    await t.test('approval binds the current consent, content and exact audience hash',async()=>{
      await reset();await consent();const campaign=await draft();const preview=await campaigns.preview(campaign.id);
      await consent(two);
      await assert.rejects(campaigns.approve(campaign.id,{previewHash:preview.preview.hash},actorId),{code:'CAMPAIGN_PREVIEW_STALE'});
      const fresh=await campaigns.preview(campaign.id);assert.equal(fresh.preview.eligible,2);
      await db.query("UPDATE whatsapp_campaigns SET body_parameters='[\"Outro texto\"]'::jsonb WHERE id=$1",[campaign.id]);
      await assert.rejects(campaigns.approve(campaign.id,{previewHash:fresh.preview.hash},actorId),{code:'CAMPAIGN_PREVIEW_STALE'});
      assert.equal((await statuses(campaign.id)).length,0);assert.equal(posts.length,0);
    });

    await t.test('unapproved, wrong category, media and incompatible template parameters are refused',async()=>{
      await reset();await consent();const campaign=await draft();
      const patches=[{status:'PENDING'},{category:'UTILITY'},{components:[{type:'HEADER',format:'IMAGE'},{type:'BODY',text:'Olá {{1}}'}]},
        {components:[{type:'BODY',text:'Olá {{2}}'}]},{components:[{type:'BODY',text:'Sem parâmetros'}]},{parameter_format:'NAMED'}];
      const original=structuredClone(template);
      for(const patch of patches){template={...original,...patch};const preview=await campaigns.preview(campaign.id);assert.equal(preview.readiness.ready,false);
        await assert.rejects(campaigns.approve(campaign.id,{previewHash:preview.preview.hash},actorId));}
      assert.equal(posts.length,0);
    });

    await t.test('preview exposes every supported template component including the footer',async()=>{
      await reset();await consent();template.components.push({type:'FOOTER',text:'Para sair, responda SAIR.'});
      const campaign=await draft(),preview=await campaigns.preview(campaign.id);
      assert.equal(preview.preview.templateText,'Olá {{1}}, veja as novidades.\n\nPara sair, responda SAIR.');
      assert.equal(preview.preview.samples[0].message,'Olá Cliente Um, veja as novidades.\n\nPara sair, responda SAIR.');
      await campaigns.approve(campaign.id,{previewHash:preview.preview.hash},actorId);
      const approved=(await db.query('SELECT approval_snapshot FROM whatsapp_campaigns WHERE id=$1',[campaign.id])).rows[0].approval_snapshot;
      assert.deepEqual(approved.template.components,template.components);
      assert.equal(posts.length,0);
    });

    await t.test('approval schedules within thirty days and cancellation suppresses the durable queue',async()=>{
      await reset();await consent();const campaign=await draft();const preview=await campaigns.preview(campaign.id);
      await assert.rejects(campaigns.approve(campaign.id,{previewHash:preview.preview.hash,scheduledAt:'2026-11-25T15:00:00Z'},actorId),{code:'CAMPAIGN_SCHEDULE_INVALID'});
      await campaigns.approve(campaign.id,{previewHash:preview.preview.hash,scheduledAt:'2026-10-25T15:00:00Z'},actorId);
      assert.equal((await campaigns.processNext()).reason,'CAMPAIGN_IDLE');
      await campaigns.cancel(campaign.id,actorId);clock=new Date('2026-10-25T15:00:01Z');
      assert.equal((await campaigns.processNext()).processed,false);assert.equal((await statuses(campaign.id))[0].status,'SKIPPED');assert.equal(posts.length,0);
    });

    await t.test('withdrawal, global opt-out and phone replacement after approval block the POST',async()=>{
      for(const mutation of ['withdraw','optout','phone']) {
        await reset();await consent();const campaign=await queued();
        if(mutation==='withdraw')await consent(one,false);
        if(mutation==='optout')await db.query('UPDATE customers SET opt_out_at=$2 WHERE id=$1',[one,clock]);
        if(mutation==='phone')await db.query("UPDATE customers SET whatsapp_e164='5511999999199' WHERE id=$1",[one]);
        const result=await campaigns.processNext();assert.equal(result.status,'SKIPPED');assert.equal(posts.length,0);
        assert.equal((await statuses(campaign.id))[0].status,'SKIPPED');
      }
      const revoked=await campaigns.setConsent(one,{granted:false},actorId);assert.equal(revoked.consent.granted,false);
    });

    await t.test('sender phone and WABA changes invalidate the approved sender snapshot',async()=>{
      for(const key of ['WHATSAPP_PHONE_NUMBER_ID','WHATSAPP_BUSINESS_ACCOUNT_ID']) {
        await reset();await consent();await queued();config[key]='444';
        assert.equal((await campaigns.processNext()).reason,'CAMPAIGN_SENDER_CHANGED');assert.equal(posts.length,0);
      }
    });

    await t.test('a greeting clearing legacy opt-out never restores withdrawn marketing consent',async()=>{
      await reset();const grant=await consent();await queued();
      await db.query('UPDATE customers SET opt_out_at=$2 WHERE id=$1',[one,clock]);
      await db.query('UPDATE customers SET opt_out_at=NULL,consent_contact=true WHERE id=$1',[one]);
      const current=(await db.query('SELECT granted,revision,source FROM whatsapp_marketing_consents WHERE customer_id=$1',[one])).rows[0];
      assert.equal(current.granted,false);assert.ok(current.revision>grant.consent.revision);assert.equal(current.source,'WHATSAPP_GLOBAL_OPT_OUT');
      assert.equal((await campaigns.processNext()).reason,'MARKETING_CONSENT_CHANGED');assert.equal(posts.length,0);
      assert.equal((await db.query("SELECT count(*)::int AS n FROM audit_logs WHERE action='marketing.consent_withdrawn' AND after_data->>'source'='WHATSAPP_GLOBAL_OPT_OUT'")).rows[0].n>0,true);
    });

    await t.test('a real phone change withdraws consent permanently but equivalent normalization does not',async()=>{
      await reset();const grant=await consent();await queued();
      await db.query("UPDATE customers SET whatsapp_e164=' +5511999999101 ' WHERE id=$1",[one]);
      const equivalent=(await db.query('SELECT granted,revision FROM whatsapp_marketing_consents WHERE customer_id=$1',[one])).rows[0];
      assert.equal(equivalent.granted,true);assert.equal(equivalent.revision,grant.consent.revision);
      assert.equal((await campaigns.processNext()).status,'SENT');assert.equal(posts.length,1);
      await reset();const original=await consent();await queued();
      await db.query("UPDATE customers SET whatsapp_e164='5511999999199' WHERE id=$1",[one]);
      await db.query("UPDATE customers SET whatsapp_e164='5511999999101' WHERE id=$1",[one]);
      const returned=(await db.query('SELECT granted,revision,source FROM whatsapp_marketing_consents WHERE customer_id=$1',[one])).rows[0];
      assert.equal(returned.granted,false);assert.ok(returned.revision>original.consent.revision);assert.equal(returned.source,'WHATSAPP_PHONE_CHANGED');
      assert.equal((await campaigns.processNext()).reason,'MARKETING_CONSENT_CHANGED');assert.equal(posts.length,0);
    });

    await t.test('segments exclude cancelled subscriptions and are checked again after scheduling',async()=>{
      await reset();await consent();const plan=randomUUID(),subscription=randomUUID();
      await db.query("INSERT INTO plans(id,code,name,duration_months,price_cents) VALUES($1,'monthly','Sintético',1,3000)",[plan]);
      await db.query("INSERT INTO subscriptions(id,customer_id,plan_id,expires_on,status) VALUES($1,$2,$3,'2026-11-01','cancelled')",[subscription,one,plan]);
      const campaign=(await campaigns.create({name:'Ativos',templateName:'gate_offer',language:'pt_BR',bodyParameters:['{{nome}}'],segment:'active'},actorId)).campaign;
      assert.equal((await campaigns.preview(campaign.id)).preview.eligible,0);
      await db.query("UPDATE subscriptions SET status='active' WHERE id=$1",[subscription]);
      const current=await campaigns.preview(campaign.id);assert.equal(current.preview.eligible,1);
      await campaigns.approve(campaign.id,{previewHash:current.preview.hash},actorId);
      await db.query("UPDATE subscriptions SET expires_on='2026-10-23' WHERE id=$1",[subscription]);
      assert.equal((await campaigns.processNext()).reason,'CAMPAIGN_SEGMENT_CHANGED');assert.equal(posts.length,0);
      const expired=(await campaigns.create({name:'Expirados',templateName:'gate_offer',language:'pt_BR',bodyParameters:['{{nome}}'],segment:'expired'},actorId)).campaign;
      const expiredPreview=await campaigns.preview(expired.id);assert.equal(expiredPreview.preview.eligible,1);
      await campaigns.approve(expired.id,{previewHash:expiredPreview.preview.hash},actorId);
      await db.query("UPDATE subscriptions SET expires_on='2026-11-01' WHERE id=$1",[subscription]);
      assert.equal((await campaigns.processNext()).reason,'CAMPAIGN_SEGMENT_CHANGED');assert.equal(posts.length,0);
    });

    await t.test('more than five hundred eligible customers cannot be approved',async()=>{
      await reset();await db.query(`INSERT INTO customers(name,whatsapp_e164,status) SELECT 'Sintético '||n,'55'||lpad(n::text,11,'0'),'active' FROM generate_series(1,501) n`);
      await db.query(`INSERT INTO whatsapp_marketing_consents(customer_id,whatsapp_e164,granted,source,evidence,recorded_by)
        SELECT id,whatsapp_e164,true,'synthetic-form','synthetic opt-in',$1 FROM customers WHERE name LIKE 'Sintético %'`,[actorId]);
      const campaign=await draft(),preview=await campaigns.preview(campaign.id);assert.equal(preview.preview.eligible,501);
      assert.equal(preview.readiness.ready,false);assert.ok(preview.readiness.missing.includes('CAMPAIGN_AUDIENCE_LIMIT'));
      await assert.rejects(campaigns.approve(campaign.id,{previewHash:preview.preview.hash},actorId),{code:'CAMPAIGN_AUDIENCE_LIMIT'});
      assert.equal(posts.length,0);
    });

    await t.test('paused campaigns remain pending and pause is checked again after template lookup',async()=>{
      await reset();await consent();const campaign=await queued();
      await db.query("INSERT INTO system_settings(key,value) VALUES('global_pause','true'::jsonb)");
      assert.equal((await campaigns.processNext()).reason,'GLOBAL_PAUSE');assert.equal((await statuses(campaign.id))[0].status,'PENDING');assert.equal(posts.length,0);
      await db.query("UPDATE system_settings SET value='false'::jsonb WHERE key='global_pause'");
      const originalTemplate=campaigns.template.bind(campaigns);
      campaigns.template=async c=>{const result=await originalTemplate(c);config.GLOBAL_PAUSE=true;return result;};
      await db.query("DELETE FROM system_settings WHERE key='global_pause'");
      assert.equal((await campaigns.processNext()).reason,'GLOBAL_PAUSE');assert.equal(posts.length,0);
      campaigns.template=originalTemplate;config.GLOBAL_PAUSE=false;
    });

    await t.test('successful sends use only the approved template and are never repeated',async()=>{
      await reset();await consent();const campaign=await queued();
      assert.equal((await campaigns.processNext()).status,'SENT');assert.equal(posts.length,1);
      assert.deepEqual(posts[0],{messaging_product:'whatsapp',recipient_type:'individual',to:'5511999999101',type:'template',
        template:{name:'gate_offer',language:{code:'pt_BR'},components:[{type:'body',parameters:[{type:'text',text:'Cliente Um'}]}]}});
      assert.equal((await statuses(campaign.id))[0].status,'SENT');
      assert.equal((await campaigns.list()).items.find(item=>item.id===campaign.id).status,'COMPLETED');
      assert.equal((await campaigns.processNext()).processed,false);assert.equal(posts.length,1);
      await assert.rejects(campaigns.approve(campaign.id,{previewHash:(await campaigns.preview(campaign.id)).preview.hash},actorId),{code:'CAMPAIGN_NOT_DRAFT'});
    });

    await t.test('the database gate spaces attempts globally across campaign instances',async()=>{
      await reset();await consent();await consent(two);await queued();
      assert.equal((await campaigns.processNext()).status,'SENT');
      const second=new WhatsAppCampaigns({db,config,fetchImpl,now:()=>clock});
      assert.equal((await second.processNext()).reason,'CAMPAIGN_RATE_LIMIT');
      clock=new Date(clock.getTime()+5000);assert.equal((await second.processNext()).status,'SENT');assert.equal(posts.length,2);
    });

    await t.test('delayed pre-send reservations expire without a POST and retain the durable cooldown',async()=>{
      await reset();await consent();await consent(two);await queued();claimDelay=10_000;
      assert.equal((await campaigns.processNext()).reason,'CAMPAIGN_SEND_LEASE_EXPIRED');assert.equal(posts.length,0);
      claimDelay=0;assert.equal((await campaigns.processNext()).reason,'CAMPAIGN_RATE_LIMIT');
      clock=new Date(clock.getTime()+5000);assert.equal((await campaigns.processNext()).status,'SENT');assert.equal(posts.length,1);
    });

    await t.test('ambiguous provider results require review, without an automatic second POST',async()=>{
      for(const response of ['timeout','no-id','server']) {
        await reset();await consent();const campaign=await queued();
        if(response==='timeout')postError=new Error('synthetic timeout after acceptance');
        if(response==='no-id')postResult={ok:true,status:200,json:async()=>({messages:[]})};
        if(response==='server')postResult={ok:false,status:503,json:async()=>({error:{message:'synthetic'}})};
        assert.equal((await campaigns.processNext()).status,'REVIEW');clock=new Date(clock.getTime()+61000);
        assert.equal((await campaigns.processNext()).processed,false);assert.equal(posts.length,1);
        assert.equal((await statuses(campaign.id))[0].status,'REVIEW');
      }
    });

    await t.test('an interrupted SENDING row is quarantined after restart, never replayed',async()=>{
      await reset();await consent();const campaign=await queued();
      await db.query("UPDATE whatsapp_campaign_deliveries SET status='SENDING',started_at=$2 WHERE campaign_id=$1",[campaign.id,new Date(clock.getTime()-61000)]);
      assert.equal((await campaigns.processNext()).processed,false);assert.equal((await statuses(campaign.id))[0].status,'REVIEW');assert.equal(posts.length,0);
    });

    await t.test('tampering with the stored approved definition or template stops delivery',async()=>{
      await reset();await consent();await queued();
      await db.query("UPDATE whatsapp_campaigns SET body_parameters='[\"Texto alterado\"]'::jsonb");
      assert.equal((await campaigns.processNext()).reason,'CAMPAIGN_APPROVAL_INTEGRITY');assert.equal(posts.length,0);
      await reset();await consent();await queued();template.components[0].text='Outro conteúdo {{1}}';
      assert.equal((await campaigns.processNext()).reason,'CAMPAIGN_TEMPLATE_CHANGED');assert.equal(posts.length,0);
    });

    assert.deepEqual(await financial(),before);
  } finally {await pg.close();}
});
