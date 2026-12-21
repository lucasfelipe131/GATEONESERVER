import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { audit } from '../audit.js';
import { getSetting } from '../db.js';

const fail = (code, statusCode = 409) => Object.assign(new Error(code), { code, statusCode });
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])) : value;
const hash = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const phone = value => {
  const clean = String(value || '').trim().replace(/^\+/, '');
  return /^[1-9]\d{7,14}$/.test(clean) ? clean : null;
};
const mask = value => value ? `${value.slice(0, 2)}••••${value.slice(-4)}` : null;
const id = value => { if (!z.uuid().safeParse(value).success) throw fail('CAMPAIGN_INVALID_ID', 400); return value; };
const actor = value => { if (typeof value !== 'string' || !value.trim() || value.length > 120) throw fail('CAMPAIGN_ACTOR_REQUIRED', 400); return value; };
const definitionSchema = z.object({
  name: z.string().trim().min(1).max(120),
  templateName: z.string().regex(/^[a-z0-9_]{1,512}$/),
  language: z.string().regex(/^[a-z]{2,3}(?:_[A-Z]{2})?$/),
  bodyParameters: z.array(z.string().max(1024)).max(10).default([]),
  segment: z.enum(['all', 'active', 'expired']).default('all')
}).strict();
const definition = row => ({ name: row.name, templateName: row.template_name, language: row.language,
  bodyParameters: row.body_parameters, segment: row.segment });
const campaignView = row => ({ id: row.id, ...definition(row), status: row.status,
  scheduledAt: row.scheduled_at, approvedAt: row.approved_at, createdAt: row.created_at,
  updatedAt: row.updated_at, ...(row.counts ? { counts: row.counts } : {}) });
const recipientName = value => String(value || 'cliente').trim().replace(/\s+/g, ' ').slice(0, 120) || 'cliente';
const sender = config => ({phoneNumberId:String(config.WHATSAPP_PHONE_NUMBER_ID || ''),businessAccountId:String(config.WHATSAPP_BUSINESS_ACCOUNT_ID || '')});

export class WhatsAppCampaigns {
  constructor({ db, config, fetchImpl = globalThis.fetch, now = () => new Date() }) {
    Object.assign(this, { db, config, fetchImpl, now });
  }

  time() {
    const date = new Date(this.now());
    if (!Number.isFinite(date.getTime())) throw fail('CAMPAIGN_CLOCK_INVALID');
    return date;
  }

  today() {
    const parts = new Intl.DateTimeFormat('en-CA',{timeZone:this.config.TIMEZONE || 'America/Sao_Paulo',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(this.time());
    const datePart = key => parts.find(part=>part.type===key).value;
    return `${datePart('year')}-${datePart('month')}-${datePart('day')}`;
  }

  async readiness(client = this.db) {
    const missing = [];
    const enabled = this.config.WHATSAPP_CAMPAIGNS_ENABLED === true;
    if (!enabled) missing.push('CAMPAIGNS_DISABLED');
    if (await getSetting(client, 'global_pause', this.config.GLOBAL_PAUSE ?? true)) missing.push('GLOBAL_PAUSE');
    if (await getSetting(client, 'whatsapp_mode', this.config.WHATSAPP_MODE) !== 'live') missing.push('WHATSAPP_LIVE_REQUIRED');
    if (!this.config.WHATSAPP_ACCESS_TOKEN) missing.push('WHATSAPP_ACCESS_TOKEN_REQUIRED');
    if (!/^\d+$/.test(String(this.config.WHATSAPP_PHONE_NUMBER_ID || ''))) missing.push('WHATSAPP_PHONE_NUMBER_ID_REQUIRED');
    if (!/^\d+$/.test(String(this.config.WHATSAPP_BUSINESS_ACCOUNT_ID || ''))) missing.push('WHATSAPP_BUSINESS_ACCOUNT_ID_REQUIRED');
    if (!/^v\d+\.\d+$/.test(String(this.config.WHATSAPP_GRAPH_VERSION || ''))) missing.push('WHATSAPP_GRAPH_VERSION_REQUIRED');
    return { enabled, ready: missing.length === 0, missing };
  }

  async row(client, campaignId, lock = false) {
    const row = (await client.query(`SELECT * FROM whatsapp_campaigns WHERE id=$1${lock ? ' FOR UPDATE' : ''}`, [id(campaignId)])).rows[0];
    if (!row) throw fail('CAMPAIGN_NOT_FOUND', 404);
    return row;
  }

  async list() {
    const rows = (await this.db.query(`WITH visible AS (
      SELECT * FROM whatsapp_campaigns WHERE status='QUEUED'
      UNION ALL (SELECT * FROM whatsapp_campaigns WHERE status<>'QUEUED' ORDER BY created_at DESC,id LIMIT 100)
      ) SELECT c.*,COALESCE((SELECT jsonb_object_agg(s.status,s.n)
      FROM (SELECT status,count(*)::int AS n FROM whatsapp_campaign_deliveries WHERE campaign_id=c.id GROUP BY status) s),'{}'::jsonb) AS counts
      FROM visible c ORDER BY CASE WHEN c.status='QUEUED' THEN 0 ELSE 1 END,c.created_at DESC,c.id`)).rows;
    return { items: rows.map(campaignView), readiness: await this.readiness() };
  }

  async create(input, actorId) {
    const parsed = definitionSchema.safeParse(input);
    if (!parsed.success) throw fail('CAMPAIGN_DEFINITION_INVALID', 400);
    const value = parsed.data;
    if (value.bodyParameters.some(text => /[{}]/.test(text.replaceAll('{{nome}}', '')))) throw fail('CAMPAIGN_PARAMETER_UNSUPPORTED', 400);
    actor(actorId);
    return this.db.transaction(async client => {
      const result = await client.query(`INSERT INTO whatsapp_campaigns
        (name,template_name,language,body_parameters,segment,created_by,created_at,updated_at)
        VALUES($1,$2,$3,$4::jsonb,$5,$6,$7,$7) RETURNING *`,
      [value.name,value.templateName,value.language,JSON.stringify(value.bodyParameters),value.segment,actorId,this.time()]);
      await audit(client,{actorType:'user',actorId,action:'campaign.created',entityType:'whatsapp_campaign',entityId:result.rows[0].id,after:{status:'DRAFT'}});
      return { campaign: campaignView(result.rows[0]) };
    });
  }

  async setConsent(customerId, input, actorId) {
    id(customerId); actor(actorId);
    const withdrawal = input?.granted === false;
    const parsed = z.object({ granted:z.boolean(),source:z.string().trim().min(1).max(120),evidence:z.string().trim().min(1).max(2000) }).strict().safeParse(withdrawal
      ? {source:'Painel administrativo',evidence:'Revogação manual registrada pelo administrador.',...input} : input);
    if (!parsed.success) throw fail('MARKETING_CONSENT_EVIDENCE_REQUIRED', 400);
    return this.db.transaction(async client => {
      const customer = (await client.query('SELECT id,whatsapp_e164 FROM customers WHERE id=$1 FOR UPDATE',[customerId])).rows[0];
      if (!customer) throw fail('CUSTOMER_NOT_FOUND',404);
      const destination = phone(customer.whatsapp_e164);
      if (!destination) throw fail('MARKETING_CONSENT_PHONE_REQUIRED');
      const value = parsed.data;
      const consent = (await client.query(`INSERT INTO whatsapp_marketing_consents
        (customer_id,whatsapp_e164,granted,source,evidence,recorded_by,recorded_at)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(customer_id) DO UPDATE SET
        whatsapp_e164=EXCLUDED.whatsapp_e164,granted=EXCLUDED.granted,source=EXCLUDED.source,evidence=EXCLUDED.evidence,
        recorded_by=EXCLUDED.recorded_by,recorded_at=EXCLUDED.recorded_at,revision=whatsapp_marketing_consents.revision+1 RETURNING *`,
      [customerId,destination,value.granted,value.source,value.evidence,actorId,this.time()])).rows[0];
      await audit(client,{actorType:'user',actorId,action:value.granted?'marketing.consent_granted':'marketing.consent_withdrawn',entityType:'customer',entityId:customerId,
        after:{consentId:consent.id,revision:consent.revision,source:value.source,phone:mask(destination)}});
      return { consent: { id:consent.id,customerId,granted:consent.granted,phone:mask(destination),revision:consent.revision,source:consent.source,recordedAt:consent.recorded_at } };
    });
  }

  async assertSenderMembership() {
    const configured = sender(this.config);
    if (!/^\d+$/.test(configured.phoneNumberId) || !/^\d+$/.test(configured.businessAccountId) ||
        !/^v\d+\.\d+$/.test(String(this.config.WHATSAPP_GRAPH_VERSION || ''))) throw fail('CAMPAIGN_SENDER_UNAVAILABLE');
    const signal = AbortSignal.timeout(10_000), seen = new Set();
    let cursor = null;
    for (let page=0;page<10;page++) {
      // Only an opaque cursor is reused. A provider-supplied next URL never
      // controls the host, path, credentials or other request parameters.
      const url = new URL(`https://graph.facebook.com/${this.config.WHATSAPP_GRAPH_VERSION}/${configured.businessAccountId}/phone_numbers`);
      url.search = new URLSearchParams({fields:'id',limit:'100',...(cursor?{after:cursor}:{})}).toString();
      let response, body;
      try {
        response = await this.fetchImpl(url.toString(),{method:'GET',redirect:'error',signal,headers:{Authorization:`Bearer ${this.config.WHATSAPP_ACCESS_TOKEN}`}});
        body = await response.json();
      } catch { throw fail('CAMPAIGN_SENDER_UNAVAILABLE'); }
      if (!response.ok || !Array.isArray(body?.data) || body.data.length>100 || body.data.some(item=>
        !item || typeof item!=='object' || typeof item.id!=='string' || !/^\d+$/.test(item.id))) throw fail('CAMPAIGN_SENDER_UNAVAILABLE');
      const paging = body.paging;
      if (paging !== undefined && (!paging || typeof paging!=='object' || Array.isArray(paging))) throw fail('CAMPAIGN_SENDER_UNAVAILABLE');
      if (paging?.cursors !== undefined && (!paging.cursors || typeof paging.cursors!=='object' || Array.isArray(paging.cursors))) throw fail('CAMPAIGN_SENDER_UNAVAILABLE');
      const hasNext = paging?.next !== undefined;
      const after = paging?.cursors?.after;
      if (hasNext && (typeof paging.next!=='string' || !paging.next || typeof after!=='string' || !after || after.length>2048 || /[\u0000-\u001f\u007f]/.test(after))) throw fail('CAMPAIGN_SENDER_UNAVAILABLE');
      if (body.data.some(item=>item.id===configured.phoneNumberId)) return;
      if (!hasNext) throw fail('CAMPAIGN_SENDER_MISMATCH');
      if (seen.has(after)) throw fail('CAMPAIGN_SENDER_UNAVAILABLE');
      seen.add(after);cursor=after;
    }
    throw fail('CAMPAIGN_SENDER_UNAVAILABLE');
  }

  async template(campaign) {
    await this.assertSenderMembership();
    const url = new URL(`https://graph.facebook.com/${this.config.WHATSAPP_GRAPH_VERSION}/${this.config.WHATSAPP_BUSINESS_ACCOUNT_ID}/message_templates`);
    url.search = new URLSearchParams({ name:campaign.template_name,fields:'id,name,status,category,language,components,parameter_format',limit:'100' }).toString();
    let response, body;
    try {
      response = await this.fetchImpl(url.toString(),{method:'GET',redirect:'error',signal:AbortSignal.timeout(10_000),headers:{Authorization:`Bearer ${this.config.WHATSAPP_ACCESS_TOKEN}`}});
      body = await response.json();
    } catch { throw fail('CAMPAIGN_TEMPLATE_UNAVAILABLE'); }
    if (!response.ok || !Array.isArray(body?.data)) throw fail('CAMPAIGN_TEMPLATE_UNAVAILABLE');
    const matches = body.data.filter(item => item.name === campaign.template_name && item.language === campaign.language);
    if (matches.length !== 1) throw fail('CAMPAIGN_TEMPLATE_NOT_FOUND');
    const template = matches[0];
    if (!/^\d+$/.test(String(template.id || ''))) throw fail('CAMPAIGN_TEMPLATE_UNSUPPORTED');
    if (template.status !== 'APPROVED' || template.category !== 'MARKETING') throw fail('CAMPAIGN_TEMPLATE_NOT_APPROVED_MARKETING');
    if (template.parameter_format && template.parameter_format !== 'POSITIONAL') throw fail('CAMPAIGN_TEMPLATE_UNSUPPORTED');
    const components = template.components;
    if (!Array.isArray(components) || components.filter(item => item.type === 'BODY').length !== 1 ||
        components.some(item => !['BODY','FOOTER'].includes(item.type) || typeof item.text !== 'string') ||
        components.filter(item => item.type === 'FOOTER').length > 1) throw fail('CAMPAIGN_TEMPLATE_UNSUPPORTED');
    const text = components.find(item => item.type === 'BODY').text;
    const parameters = [...new Set([...text.matchAll(/{{(\d+)}}/g)].map(match => Number(match[1])))].sort((a,b)=>a-b);
    if (/[{}]/.test(text.replace(/{{\d+}}/g,'')) || parameters.some((number,index)=>number !== index+1) ||
        parameters.length !== campaign.body_parameters.length || components.some(item => item.type === 'FOOTER' && /[{}]/.test(item.text))) throw fail('CAMPAIGN_TEMPLATE_PARAMETERS_MISMATCH');
    return { id:String(template.id || ''),name:template.name,language:template.language,status:template.status,category:template.category,
      components:components.map(({type,text})=>({type,text})) };
  }

  async snapshot(client, campaign) {
    const readiness = await this.readiness(client);
    let template = null;
    if (readiness.ready) {
      try { template = await this.template(campaign); }
      catch (error) { readiness.missing.push(error.code || 'CAMPAIGN_TEMPLATE_UNAVAILABLE'); }
    }
    const today = this.today();
    const customers = (await client.query(`SELECT c.id,c.name,c.whatsapp_e164,c.status,c.opt_out_at,
      (SELECT max(s.expires_on)::text FROM subscriptions s WHERE s.customer_id=c.id AND s.status IN ('active','late','suspended')) AS expiration,
      m.id AS consent_id,m.whatsapp_e164 AS consent_phone,m.granted,m.revision,m.source,m.evidence
      FROM customers c LEFT JOIN whatsapp_marketing_consents m ON m.customer_id=c.id ORDER BY c.id`)).rows;
    const recipients = [], excluded = [], reasons = {}, destinations = new Map();
    for (const customer of customers) {
      const destination = phone(customer.whatsapp_e164);
      if (destination) destinations.set(destination,(destinations.get(destination)||0)+1);
    }
    for (const customer of customers) {
      const destination = phone(customer.whatsapp_e164);
      let reason = null;
      if (!destination) reason = 'PHONE_INVALID';
      else if (destinations.get(destination)>1) reason = 'DUPLICATE_PHONE';
      else if (campaign.segment === 'active' && !(customer.status === 'active' && customer.expiration >= today) ||
          campaign.segment === 'expired' && !(customer.expiration && customer.expiration < today)) reason = 'OUTSIDE_SEGMENT';
      else if (customer.status === 'cancelled') reason = 'CUSTOMER_CANCELLED';
      else if (customer.opt_out_at) reason = 'GLOBAL_OPT_OUT';
      else if (!customer.granted) reason = 'MARKETING_CONSENT_REQUIRED';
      else if (customer.consent_phone !== destination) reason = 'CONSENT_PHONE_CHANGED';
      if (reason) { reasons[reason]=(reasons[reason]||0)+1; excluded.push({customerId:customer.id,phone:destination,reason}); continue; }
      recipients.push({customerId:customer.id,phone:destination,name:recipientName(customer.name),consentId:customer.consent_id,
        consentRevision:customer.revision,consentSource:customer.source,consentEvidenceHash:hash(customer.evidence)});
    }
    if (!recipients.length) readiness.missing.push('CAMPAIGN_NO_ELIGIBLE_RECIPIENTS');
    if (recipients.length > 500) readiness.missing.push('CAMPAIGN_AUDIENCE_LIMIT');
    readiness.ready = readiness.missing.length === 0;
    readiness.templateStatus = template?.status || null;
    readiness.templateCategory = template?.category || null;
    const value = { definition:definition(campaign),sender:sender(this.config),template,recipients,excluded };
    return { value,readiness,reasons,hash:hash(value) };
  }

  async preview(campaignId) {
    const campaign = await this.row(this.db,campaignId);
    const result = await this.snapshot(this.db,campaign);
    const templateText = result.value.template?.components.slice().sort((a,b)=>(a.type==='BODY'?0:1)-(b.type==='BODY'?0:1)).map(item=>item.text).join('\n\n') || null;
    const render = person => {
      const parameters = campaign.body_parameters.map(text=>text.replaceAll('{{nome}}',person.name));
      return templateText?.replace(/{{(\d+)}}/g,(_token,number)=>parameters[Number(number)-1]) || null;
    };
    return { campaign:campaignView(campaign),preview:{hash:result.hash,eligible:result.value.recipients.length,excluded:result.value.excluded.length,
      templateText,samples:result.value.recipients.slice(0,5).map(person=>({name:person.name,phone:mask(person.phone),message:render(person)})),reasons:result.reasons},readiness:result.readiness };
  }

  async approve(campaignId, input, actorId) {
    actor(actorId);
    const parsed = z.object({previewHash:z.string().regex(/^[a-f0-9]{64}$/),scheduledAt:z.string().datetime({offset:true}).optional()}).strict().safeParse(input);
    if (!parsed.success) throw fail('CAMPAIGN_APPROVAL_INVALID',400);
    const now = this.time(), scheduled = parsed.data.scheduledAt ? new Date(parsed.data.scheduledAt) : now;
    if (scheduled < now || scheduled.getTime()-now.getTime() > 30*86400000) throw fail('CAMPAIGN_SCHEDULE_INVALID',400);
    return this.db.transaction(async client => {
      const campaign = await this.row(client,campaignId,true);
      if (campaign.status !== 'DRAFT') throw fail('CAMPAIGN_NOT_DRAFT');
      const snapshot = await this.snapshot(client,campaign);
      if (!snapshot.readiness.ready) throw fail(snapshot.readiness.missing[0]);
      if (snapshot.hash !== parsed.data.previewHash) throw fail('CAMPAIGN_PREVIEW_STALE');
      for (const recipient of snapshot.value.recipients) await client.query(`INSERT INTO whatsapp_campaign_deliveries
        (campaign_id,customer_id,whatsapp_e164,recipient_snapshot,created_at,updated_at) VALUES($1,$2,$3,$4::jsonb,$5,$5)`,
      [campaign.id,recipient.customerId,recipient.phone,JSON.stringify(recipient),now]);
      const row = (await client.query(`UPDATE whatsapp_campaigns SET status='QUEUED',approved_hash=$2,approval_snapshot=$3::jsonb,
        approved_by=$4,approved_at=$5,scheduled_at=$6,updated_at=$5 WHERE id=$1 RETURNING *`,
      [campaign.id,snapshot.hash,JSON.stringify(snapshot.value),actorId,now,scheduled])).rows[0];
      await audit(client,{actorType:'user',actorId,action:'campaign.approved',entityType:'whatsapp_campaign',entityId:campaign.id,
        after:{hash:snapshot.hash,recipients:snapshot.value.recipients.length,scheduledAt:scheduled.toISOString()}});
      return { campaign:campaignView(row) };
    });
  }

  async cancel(campaignId, actorId) {
    actor(actorId);
    return this.db.transaction(async client => {
      const campaign = await this.row(client,campaignId,true);
      if (campaign.status === 'COMPLETED') throw fail('CAMPAIGN_ALREADY_COMPLETED');
      const row = (await client.query("UPDATE whatsapp_campaigns SET status='CANCELLED',updated_at=$2 WHERE id=$1 RETURNING *",[campaign.id,this.time()])).rows[0];
      await client.query("UPDATE whatsapp_campaign_deliveries SET status='SKIPPED',error_code='CAMPAIGN_CANCELLED',updated_at=$2 WHERE campaign_id=$1 AND status='PENDING'",[campaign.id,this.time()]);
      await audit(client,{actorType:'user',actorId,action:'campaign.cancelled',entityType:'whatsapp_campaign',entityId:campaign.id,after:{status:'CANCELLED'}});
      return { campaign:campaignView(row) };
    });
  }

  async eligibleDelivery(client, campaign, delivery) {
    if (campaign.status !== 'QUEUED') return 'CAMPAIGN_CANCELLED';
    const snapshot = campaign.approval_snapshot;
    if (!snapshot || hash(snapshot) !== campaign.approved_hash || hash(definition(campaign)) !== hash(snapshot.definition) ||
        !snapshot.recipients.some(person=>hash(person)===hash(delivery.recipient_snapshot))) return 'CAMPAIGN_APPROVAL_INTEGRITY';
    if (hash(sender(this.config)) !== hash(snapshot.sender)) return 'CAMPAIGN_SENDER_CHANGED';
    const customer = (await client.query('SELECT id,name,whatsapp_e164,opt_out_at,status FROM customers WHERE id=$1 FOR UPDATE',[delivery.customer_id])).rows[0];
    if (!customer || customer.status === 'cancelled') return 'CUSTOMER_UNAVAILABLE';
    if (customer.opt_out_at) return 'GLOBAL_OPT_OUT';
    if (phone(customer.whatsapp_e164) !== delivery.whatsapp_e164) return 'CONSENT_PHONE_CHANGED';
    // Raw UNIQUE values can still have +/whitespace aliases. Count every
    // current customer, including cancelled or opted-out aliases, with the
    // same normalization used by preview and the eventual destination.
    const destinations = (await client.query('SELECT id,whatsapp_e164 FROM customers')).rows
      .filter(person=>phone(person.whatsapp_e164)===delivery.whatsapp_e164);
    if (destinations.length!==1 || destinations[0].id!==delivery.customer_id) return 'DUPLICATE_PHONE';
    if (campaign.segment !== 'all') {
      const expiration = (await client.query("SELECT max(expires_on)::text AS expiration FROM subscriptions WHERE customer_id=$1 AND status IN ('active','late','suspended')",[customer.id])).rows[0]?.expiration;
      if (campaign.segment === 'active' && !(customer.status === 'active' && expiration >= this.today()) ||
          campaign.segment === 'expired' && !(expiration && expiration < this.today())) return 'CAMPAIGN_SEGMENT_CHANGED';
    }
    if (recipientName(customer.name) !== delivery.recipient_snapshot.name) return 'CAMPAIGN_RECIPIENT_CHANGED';
    const consent = (await client.query('SELECT * FROM whatsapp_marketing_consents WHERE customer_id=$1 FOR UPDATE',[customer.id])).rows[0];
    const expected = delivery.recipient_snapshot;
    if (!consent?.granted || consent.whatsapp_e164 !== delivery.whatsapp_e164 || consent.id !== expected.consentId ||
        consent.revision !== expected.consentRevision || consent.source !== expected.consentSource || hash(consent.evidence) !== expected.consentEvidenceHash) return 'MARKETING_CONSENT_CHANGED';
    return null;
  }

  async finish(client, delivery, status, errorCode = null, providerId = null) {
    await client.query(`UPDATE whatsapp_campaign_deliveries SET status=$2,error_code=$3,provider_message_id=$4,
      sent_at=CASE WHEN $2='SENT' THEN $5::timestamptz ELSE NULL END,updated_at=$5::timestamptz WHERE id=$1`,[delivery.id,status,errorCode,providerId,this.time()]);
    await client.query(`UPDATE whatsapp_campaigns SET status='COMPLETED',updated_at=$2 WHERE id=$1 AND status='QUEUED'
      AND NOT EXISTS(SELECT 1 FROM whatsapp_campaign_deliveries WHERE campaign_id=$1 AND status IN ('PENDING','SENDING','REVIEW'))`,[delivery.campaign_id,this.time()]);
    await audit(client,{actorType:'system',action:'campaign.delivery_'+status.toLowerCase(),entityType:'whatsapp_campaign',entityId:delivery.campaign_id,
      after:{deliveryId:delivery.id,status,...(errorCode?{code:errorCode}:{})}});
    return {processed:true,deliveryId:delivery.id,status,...(errorCode?{reason:errorCode}:{})};
  }

  async deferRead(client, code, delivery = null) {
    await client.query('UPDATE whatsapp_campaign_dispatch_control SET not_before_at=$1 WHERE id=1',[new Date(this.time().getTime()+60_000)]);
    if (delivery) await client.query("UPDATE whatsapp_campaign_deliveries SET status='PENDING',started_at=NULL,error_code=$2,updated_at=$3 WHERE id=$1 AND status='SENDING'",
      [delivery.id,code,this.time()]);
    return {processed:false,reason:code};
  }

  async processNext() {
    const base = await this.readiness();
    if (!base.ready) return {processed:false,reason:base.missing[0]};
    const claimed = await this.db.transaction(async client => {
      const control = (await client.query('SELECT * FROM whatsapp_campaign_dispatch_control WHERE id=1 FOR UPDATE')).rows[0];
      if (!control) throw fail('CAMPAIGN_DISPATCH_GUARD_MISSING');
      const readiness = await this.readiness(client);
      if (!readiness.ready) return {result:{processed:false,reason:readiness.missing[0]}};
      await client.query("UPDATE whatsapp_campaign_deliveries SET status='REVIEW',error_code='CAMPAIGN_INTERRUPTED',updated_at=$1 WHERE status='SENDING' AND started_at < $2",[this.time(),new Date(this.time().getTime()-60_000)]);
      if (control.not_before_at && this.time()<new Date(control.not_before_at)) return {result:{processed:false,reason:'CAMPAIGN_RATE_LIMIT'}};
      const candidate = (await client.query(`SELECT d.id,d.campaign_id FROM whatsapp_campaign_deliveries d JOIN whatsapp_campaigns c ON c.id=d.campaign_id
        WHERE d.status='PENDING' AND c.status='QUEUED' AND c.scheduled_at <= $1 ORDER BY c.scheduled_at,d.created_at,d.id LIMIT 1`,[this.time()])).rows[0];
      if (!candidate) return {result:{processed:false,reason:'CAMPAIGN_IDLE'}};
      const campaign = await this.row(client,candidate.campaign_id,true);
      const delivery = (await client.query('SELECT * FROM whatsapp_campaign_deliveries WHERE id=$1 FOR UPDATE',[candidate.id])).rows[0];
      if (delivery.status !== 'PENDING') return {result:{processed:false,reason:'CAMPAIGN_IDLE'}};
      const invalid = await this.eligibleDelivery(client,campaign,delivery);
      if (invalid) return {result:await this.finish(client,delivery,'SKIPPED',invalid)};
      let template;
      try { template = await this.template(campaign); }
      catch (error) {
        if (['CAMPAIGN_TEMPLATE_UNAVAILABLE','CAMPAIGN_SENDER_UNAVAILABLE'].includes(error.code)) return {result:await this.deferRead(client,error.code)};
        return {result:await this.finish(client,delivery,'SKIPPED',error.code || 'CAMPAIGN_TEMPLATE_UNAVAILABLE')};
      }
      if (hash(template)!==hash(campaign.approval_snapshot.template)) return {result:await this.finish(client,delivery,'SKIPPED','CAMPAIGN_TEMPLATE_CHANGED')};
      const lastReadiness = await this.readiness(client);
      if (!lastReadiness.ready) return {result:{processed:false,reason:lastReadiness.missing[0]}};
      await client.query("UPDATE whatsapp_campaign_deliveries SET status='SENDING',started_at=$2,updated_at=$2 WHERE id=$1",[delivery.id,this.time()]);
      // A durable 15s lease protects the 10s pre-send deadline plus a 5s
      // interval even if this process dies before persisting the outcome.
      await client.query('UPDATE whatsapp_campaign_dispatch_control SET last_attempt_at=$1,not_before_at=$2 WHERE id=1',
        [this.time(),new Date(this.time().getTime()+15_000)]);
      return {deliveryId:delivery.id,campaignId:campaign.id};
    });
    if (claimed.result) return claimed.result;
    // SENDING is committed before the provider call. The second transaction
    // serializes cancellation/consent changes with the bounded call; a crash
    // leaves SENDING for human review and never resumes an ambiguous send.
    return this.db.transaction(async client => {
      await client.query('SELECT id FROM whatsapp_campaign_dispatch_control WHERE id=1 FOR UPDATE');
      const campaign = await this.row(client,claimed.campaignId,true);
      const delivery = (await client.query('SELECT * FROM whatsapp_campaign_deliveries WHERE id=$1 FOR UPDATE',[claimed.deliveryId])).rows[0];
      if (delivery.status !== 'SENDING') return {processed:false,reason:'CAMPAIGN_DELIVERY_STATE_CHANGED'};
      const readiness = await this.readiness(client);
      const invalid = await this.eligibleDelivery(client,campaign,delivery);
      if (!readiness.ready || invalid) return this.finish(client,delivery,'SKIPPED',invalid || readiness.missing[0]);
      try { await this.assertSenderMembership(); }
      catch (error) {
        if (error.code==='CAMPAIGN_SENDER_UNAVAILABLE') return this.deferRead(client,error.code,delivery);
        return this.finish(client,delivery,'SKIPPED',error.code || 'CAMPAIGN_SENDER_UNAVAILABLE');
      }
      const parameters = campaign.body_parameters.map(text=>({type:'text',text:text.replaceAll('{{nome}}',delivery.recipient_snapshot.name)}));
      const payload = {messaging_product:'whatsapp',recipient_type:'individual',to:delivery.whatsapp_e164,type:'template',
        template:{name:campaign.template_name,language:{code:campaign.language},...(parameters.length?{components:[{type:'body',parameters}]}:{})}};
      const immediateEligibility = await this.eligibleDelivery(client,campaign,delivery);
      const immediateReadiness = await this.readiness(client);
      if (!immediateReadiness.ready || immediateEligibility || hash(sender(this.config)) !== hash(campaign.approval_snapshot.sender)) {
        return this.finish(client,delivery,'SKIPPED',immediateEligibility || immediateReadiness.missing[0] || 'CAMPAIGN_SENDER_CHANGED');
      }
      if (this.time().getTime()-new Date(delivery.started_at).getTime()>=10_000) return this.finish(client,delivery,'SKIPPED','CAMPAIGN_SEND_LEASE_EXPIRED');
      let response, result;
      try {
        response = await this.fetchImpl(`https://graph.facebook.com/${this.config.WHATSAPP_GRAPH_VERSION}/${this.config.WHATSAPP_PHONE_NUMBER_ID}/messages`,
          {method:'POST',redirect:'error',signal:AbortSignal.timeout(10_000),headers:{Authorization:`Bearer ${this.config.WHATSAPP_ACCESS_TOKEN}`,'Content-Type':'application/json'},body:JSON.stringify(payload)});
        result = await response.json();
      } catch {
        await client.query('UPDATE whatsapp_campaign_dispatch_control SET not_before_at=$1 WHERE id=1',[new Date(this.time().getTime()+5000)]);
        return this.finish(client,delivery,'REVIEW','CAMPAIGN_DELIVERY_UNCERTAIN');
      }
      await client.query('UPDATE whatsapp_campaign_dispatch_control SET not_before_at=$1 WHERE id=1',[new Date(this.time().getTime()+5000)]);
      const providerId = result?.messages?.[0]?.id;
      if (!response.ok) return this.finish(client,delivery,response.status>=500?'REVIEW':'SKIPPED',response.status>=500?'CAMPAIGN_DELIVERY_UNCERTAIN':'CAMPAIGN_PROVIDER_REJECTED');
      if (typeof providerId !== 'string' || !providerId.trim() || providerId.length>300 || /^SIM-/i.test(providerId)) return this.finish(client,delivery,'REVIEW','CAMPAIGN_DELIVERY_UNCONFIRMED');
      await client.query(`INSERT INTO message_logs(customer_id,direction,channel,content,provider_id,status,simulated)
        VALUES($1,'outbound','whatsapp_campaign',$2,$3,'sent',false)`,[delivery.customer_id,`Template de marketing: ${campaign.template_name}`,providerId]);
      return this.finish(client,delivery,'SENT',null,providerId);
    });
  }
}
