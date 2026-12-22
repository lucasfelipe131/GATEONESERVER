import { normalizePhone, maskPhone } from '../security.js';

export const GROWTH_STAGES = Object.freeze([
  'NEW','QUALIFYING','QUALIFIED','HUMAN_REQUESTED','EXISTING_CUSTOMER','CONVERTED','LOST','OPTED_OUT'
]);
const STEPS = new Set(['GOAL','NAME','DEVICE','PLAN','COMPLETE']);
const DEVICES = new Set(['ANDROID_TV','SMART_TV','PHONE','COMPUTER','OTHER']);
const fail = (code, statusCode = 409) => Object.assign(new Error(code), {code,statusCode});

export function growthPhone(identity) {
  if (typeof identity === 'string') return normalizePhone(identity);
  if (!['WHATSAPP','PHONE'].includes(identity?.type)) throw fail('GROWTH_PHONE_REQUIRED',400);
  return normalizePhone(identity.value);
}

function publicProfile(row) {
  if (!row) return null;
  const { whatsapp_e164, conversation_id, ...safe } = row;
  return {...safe,whatsapp_masked:maskPhone(whatsapp_e164)};
}

function phoneAliases(phone) {
  const aliases=[phone,phone.slice(2)];
  if(phone.length===13 && phone[4]==='9') {
    const older=phone.slice(0,4)+phone.slice(5);
    aliases.push(older,older.slice(2));
  }
  return aliases;
}

export class PgGrowthRepository {
  constructor(db) { this.db = db; }

  async find(identity) {
    const phone = growthPhone(identity);
    return (await this.db.query('SELECT * FROM growth_lead_profiles WHERE whatsapp_e164=$1',[phone])).rows[0] || null;
  }

  async eligibleCustomer(customerId) {
    const result = await this.db.query(`SELECT c.id FROM customers c WHERE c.id=$1 AND c.status='lead'
      AND c.opt_out_at IS NULL AND NULLIF(trim(c.bitpanel_reference),'') IS NULL
      AND NOT EXISTS(SELECT 1 FROM subscriptions s WHERE s.customer_id=c.id)
      AND NOT EXISTS(SELECT 1 FROM customer_identity_links l WHERE
        (l.source_customer_id=c.id OR l.candidate_customer_id=c.id) AND l.status IN ('pending','confirmed'))`,[customerId]);
    return result.rows.length === 1;
  }

  async processTurn({phone: rawPhone,messageId,conversationId,source='whatsapp_inbound',expectedRevision}, decide) {
    const phone = growthPhone(rawPhone);
    if (!messageId || String(messageId).length > 300 || !conversationId || String(conversationId).length > 200)
      throw fail('GROWTH_TURN_INVALID',400);
    if (!['whatsapp_inbound','web_inbound'].includes(source)) throw fail('GROWTH_SOURCE_INVALID',400);
    return this.db.transaction(async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('gate-growth-lead'),hashtext($1))",[phone]);
      let profile = (await client.query('SELECT * FROM growth_lead_profiles WHERE whatsapp_e164=$1 FOR UPDATE',[phone])).rows[0];
      if (profile) {
        const previous = (await client.query('SELECT result FROM growth_lead_turns WHERE profile_id=$1 AND message_id=$2',
          [profile.id,String(messageId)])).rows[0];
        if (previous) return {...previous.result,duplicate:true};
      }
      // External catalogue/semantic reads happen before this transaction. Retry
      // their planning if another inbound turn changed the profile meanwhile.
      if (expectedRevision !== undefined && (profile?.revision ?? null) !== expectedRevision)
        throw fail('GROWTH_PROFILE_CHANGED');
      if (!profile) {
        // Reuse a CRM lead, including a web intake for the same normalized phone.
        const existing = (await client.query(`SELECT id,status FROM leads WHERE regexp_replace(COALESCE(whatsapp_e164,''),'[^0-9]','','g')=ANY($1::text[])
          ORDER BY (status='opted_out') DESC,created_at DESC,id LIMIT 1 FOR UPDATE`,[phoneAliases(phone)])).rows[0];
        const lead = existing || (await client.query(`INSERT INTO leads(whatsapp_e164,source,status)
          VALUES($1,$2,'new') RETURNING id`,[phone,source])).rows[0];
        const stage = existing?.status==='opted_out' ? 'OPTED_OUT' : existing?.status==='converted' ? 'CONVERTED' : 'NEW';
        profile = (await client.query(`INSERT INTO growth_lead_profiles(lead_id,whatsapp_e164,source,conversation_id,stage,contact_opt_out)
          VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,[lead.id,phone,source,conversationId,stage,stage==='OPTED_OUT'])).rows[0];
      }
      const decision = await decide({...profile});
      if (!decision?.handled) return decision || {handled:false};
      const patch = decision.profile || {};
      const stage = patch.stage ?? profile.stage, step = patch.step ?? profile.step;
      const device = patch.device === undefined ? profile.device : patch.device;
      const name = patch.name === undefined ? profile.name : patch.name;
      const desiredPlan = patch.desired_plan === undefined ? profile.desired_plan : patch.desired_plan;
      if (!GROWTH_STAGES.includes(stage) || !STEPS.has(step) || (device != null && !DEVICES.has(device)) ||
          (name != null && (typeof name !== 'string' || name.length > 120)) ||
          (desiredPlan != null && (typeof desiredPlan !== 'string' || desiredPlan.length > 60)))
        throw fail('GROWTH_STATE_INVALID',400);
      const optedOut = patch.contact_opt_out ?? profile.contact_opt_out;
      if (typeof optedOut !== 'boolean' || (optedOut && stage !== 'OPTED_OUT')) throw fail('GROWTH_OPT_OUT_INVALID',400);
      await client.query(`UPDATE growth_lead_profiles SET name=$2,device=$3,desired_plan=$4,stage=$5,step=$6,
        contact_opt_out=$7,conversation_id=$8,last_inbound_at=now(),updated_at=now(),revision=revision+1 WHERE id=$1`,
      [profile.id,name,device,desiredPlan,stage,step,optedOut,conversationId]);
      const crmStage = {NEW:'new',QUALIFYING:'engaged',QUALIFIED:'engaged',HUMAN_REQUESTED:'engaged',
        EXISTING_CUSTOMER:'engaged',CONVERTED:'converted',LOST:'lost',OPTED_OUT:'opted_out'}[stage];
      await client.query(`UPDATE leads SET name=COALESCE($2,name),desired_plan=COALESCE($3,desired_plan),
        status=CASE WHEN status='converted' THEN status ELSE $4 END,updated_at=now() WHERE id=$1`,
      [profile.lead_id,name,desiredPlan,crmStage]);
      const result = {handled:true,outcome:decision.outcome,reply:decision.reply || '',
        conversationState:decision.conversationState || `growth_${step.toLowerCase()}`,
        facts:{growth_lead_id:profile.id,growth_stage:stage,growth_step:step,growth_reply:decision.reply || '',
          ...(decision.facts || {})},suppressReply:Boolean(decision.suppressReply),duplicate:false};
      await client.query(`INSERT INTO growth_lead_turns(profile_id,message_id,conversation_id,result)
        VALUES($1,$2,$3,$4::jsonb)`,[profile.id,String(messageId),conversationId,JSON.stringify(result)]);
      if (stage !== profile.stage) await client.query(`INSERT INTO growth_lead_audit(profile_id,action,before_stage,after_stage)
        VALUES($1,'inbound.qualified',$2,$3)`,[profile.id,profile.stage,stage]);
      return result;
    });
  }

  async optOut(phone, {messageId,conversationId,source='whatsapp_inbound'} = {}) {
    phone = growthPhone(phone);
    return this.processTurn({phone,messageId:messageId || `optout:${Date.now()}`,
      conversationId:conversationId || `whatsapp:${phone}`,source}, async () => ({handled:true,
      profile:{stage:'OPTED_OUT',step:'COMPLETE',contact_opt_out:true},outcome:'GROWTH_OPTED_OUT',
      reply:'Certo. O contato comercial automático foi interrompido. Para voltar a este atendimento, envie VOLTAR.'}));
  }

  async captureWebLead(leadId) {
    return this.db.transaction(async client=>{
      const lead=(await client.query('SELECT id,name,whatsapp_e164,desired_plan,status FROM leads WHERE id=$1',[leadId])).rows[0];
      if(!lead)throw fail('GROWTH_LEAD_NOT_FOUND',404);
      const phone=growthPhone(lead.whatsapp_e164);
      await client.query("SELECT pg_advisory_xact_lock(hashtext('gate-growth-lead'),hashtext($1))",[phone]);
      const previous=(await client.query('SELECT * FROM growth_lead_profiles WHERE whatsapp_e164=$1 FOR UPDATE',[phone])).rows[0];
      if(previous?.contact_opt_out)return publicProfile(previous);
      const historicalWithdrawal=!previous && (await client.query(`SELECT 1 FROM leads WHERE status='opted_out'
        AND regexp_replace(COALESCE(whatsapp_e164,''),'[^0-9]','','g')=ANY($1::text[]) LIMIT 1`,[phoneAliases(phone)])).rows.length>0;
      const stage=lead.status==='opted_out'||historicalWithdrawal?'OPTED_OUT':
        ['HUMAN_REQUESTED','CONVERTED'].includes(previous?.stage)?previous.stage:'QUALIFIED';
      const name=String(lead.name||'').replace(/[\r\n\x00-\x1f]/g,' ').trim().slice(0,120) || null;
      const row=previous ? (await client.query(`UPDATE growth_lead_profiles SET name=COALESCE($2,name),
        desired_plan=COALESCE($3,desired_plan),stage=$4,step='COMPLETE',contact_opt_out=$5,
        revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *`,
      [previous.id,name,lead.desired_plan,stage,stage==='OPTED_OUT'])).rows[0] :
        (await client.query(`INSERT INTO growth_lead_profiles(lead_id,whatsapp_e164,source,conversation_id,name,desired_plan,stage,step,contact_opt_out)
          VALUES($1,$2,'web_inbound',$3,$4,$5,$6,'COMPLETE',$7) RETURNING *`,
        [lead.id,phone,`whatsapp:${phone}`,name,lead.desired_plan,stage,stage==='OPTED_OUT'])).rows[0];
      await client.query(`INSERT INTO growth_lead_audit(profile_id,action,before_stage,after_stage)
        VALUES($1,'web.qualified',$2,$3)`,[row.id,previous?.stage || null,stage]);
      return publicProfile(row);
    });
  }

  async list({limit=100,status} = {}) {
    if (status && !GROWTH_STAGES.includes(status)) throw fail('GROWTH_STATUS_INVALID',400);
    const result = await this.db.query(`SELECT id,lead_id,name,whatsapp_e164,source,conversation_id,device,
      desired_plan,stage,step,contact_opt_out,last_inbound_at,updated_at,created_at FROM growth_lead_profiles
      WHERE ($1::text IS NULL OR stage=$1) ORDER BY updated_at DESC,id LIMIT $2`,[status || null,Math.min(500,Math.max(1,Number(limit)||100))]);
    return {items:result.rows.map(publicProfile)};
  }

  async summary() {
    const rows=(await this.db.query('SELECT stage,count(*)::int AS count FROM growth_lead_profiles GROUP BY stage ORDER BY stage')).rows;
    const count = stage => rows.find(row=>row.stage===stage)?.count || 0;
    return {total:rows.reduce((sum,row)=>sum+row.count,0),stages:rows,
      needsHuman:count('HUMAN_REQUESTED'),qualified:count('QUALIFIED'),optedOut:count('OPTED_OUT')};
  }

  async updateStatus({id,stage,actorId}) {
    if (!['HUMAN_REQUESTED','CONVERTED','LOST'].includes(stage)) throw fail('GROWTH_STATUS_INVALID',400);
    return this.db.transaction(async client=>{
      const profile=(await client.query('SELECT * FROM growth_lead_profiles WHERE id=$1 FOR UPDATE',[id])).rows[0];
      if (!profile) throw fail('GROWTH_LEAD_NOT_FOUND',404);
      if (profile.contact_opt_out) throw fail('GROWTH_OPT_OUT_ACTIVE');
      if (stage === 'CONVERTED') {
        const verified = await client.query(`SELECT c.id,EXISTS(SELECT 1 FROM subscriptions s WHERE s.customer_id=c.id
          AND s.status='active' AND s.expires_on>=CURRENT_DATE) AS active FROM customers c
          WHERE regexp_replace(COALESCE(c.whatsapp_e164,''),'[^0-9]','','g')=ANY($1::text[])`,[phoneAliases(profile.whatsapp_e164)]);
        if (verified.rows.length!==1 || verified.rows[0].active!==true) throw fail('GROWTH_CONVERSION_NOT_VERIFIED');
      }
      await client.query('UPDATE growth_lead_profiles SET stage=$2,step=\'COMPLETE\',revision=revision+1,updated_at=now() WHERE id=$1',[id,stage]);
      await client.query('UPDATE leads SET status=$2,updated_at=now() WHERE id=$1',
        [profile.lead_id,{HUMAN_REQUESTED:'engaged',CONVERTED:'converted',LOST:'lost'}[stage]]);
      await client.query(`INSERT INTO growth_lead_audit(profile_id,actor_id,action,before_stage,after_stage)
        VALUES($1,$2,'admin.status_updated',$3,$4)`,[id,actorId || null,profile.stage,stage]);
      return {ok:true,id,stage};
    });
  }
}
