import { randomUUID } from 'node:crypto';
import { getSetting } from '../db.js';
import { normalizePhone, sha256 } from '../security.js';
import { PgGrowthRepository } from './growth-repository.js';

const PROVIDER = 'whatsapp_agent';
const WINDOW_MS = 24 * 60 * 60 * 1000;
const LEASE_MS = 60_000;
const TYPES = { text: 'TEXT', interactive: 'TEXT', button: 'TEXT', audio: 'AUDIO', image: 'IMAGE', document: 'DOCUMENT' };
const fail = (code, statusCode = 503) => Object.assign(new Error(code), { code, statusCode });
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const HANDOFF_ACK = 'Certo. Encaminhei seu pedido para a equipe. Vou aguardar o atendimento por aqui.';

function phoneAliases(phone) {
  const variants = [phone, phone.slice(2)];
  if (phone.length === 13 && phone[4] === '9') {
    const older = phone.slice(0, 4) + phone.slice(5);
    variants.push(older, older.slice(2));
  }
  return variants;
}

function inputMessage(inbound, now) {
  if (!inbound || typeof inbound.id !== 'string' || !/^[\x21-\x7e]{1,300}$/.test(inbound.id) ||
      typeof inbound.from !== 'string' || !/^\+?55\d{10,11}$/.test(inbound.from.trim())) return null;
  let phone;
  try { phone = normalizePhone(inbound.from); } catch { return null; }
  const providerType = String(inbound.type || '').toLowerCase();
  const contentType = TYPES[providerType] || 'UNKNOWN';
  // A document caption, filename or PDF payload must never become a text
  // instruction capable of selecting a plan or requesting a payment.
  const text = contentType === 'TEXT' ? inbound.text : '';
  if (typeof text !== 'string' || text.length > 8000 || text.includes('\0')) return null;
  const timestamp = String(inbound.timestamp ?? '');
  const occurredAt = /^\d{9,11}$/.test(timestamp) ? Number(timestamp) * 1000 : NaN;
  const age = now.getTime() - occurredAt;
  const windowReason = !Number.isFinite(age) || age < -60_000 ? 'INVALID_MESSAGE_TIMESTAMP'
    : age >= WINDOW_MS ? 'MESSAGE_OUTSIDE_REPLY_WINDOW' : null;
  const normalized = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toUpperCase().replace(/[.!?]+$/, '');
  return {
    id: inbound.id, phone, text, contentType, providerType,
    conversationId: `whatsapp:${phone}`,
    occurredAt: Number.isFinite(occurredAt) ? new Date(occurredAt).toISOString() : null,
    windowReason,
    optOut: /^(SAIR|PARAR|STOP|CANCELAR MENSAGENS|NAO QUERO (MAIS )?(MENSAGENS|AVISOS))$/.test(normalized),
    fingerprint: sha256(JSON.stringify([phone, text, providerType, timestamp]))
  };
}

async function reserve(db, message, now) {
  return db.transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`whatsapp-agent-inbound:${message.id}`]);
    await client.query(`INSERT INTO webhook_events(provider,provider_event_id,event_type,payload)
      VALUES($1,$2,'inbound',$3::jsonb) ON CONFLICT(provider,provider_event_id) DO NOTHING`,
    [PROVIDER, message.id, JSON.stringify({ fingerprint: message.fingerprint, phone: message.phone,
      occurred_at: message.occurredAt, content_type: message.contentType })]);
    const row = (await client.query(`SELECT * FROM webhook_events
      WHERE provider=$1 AND provider_event_id=$2 FOR UPDATE`, [PROVIDER, message.id])).rows[0];
    if (!row || row.payload?.fingerprint !== message.fingerprint) throw fail('INBOUND_RECEIPT_CONFLICT', 409);
    if (row.processed_at) return { duplicate: true };
    const control = row.payload.control || {};
    if (new Date(control.lease_until || 0).getTime() > now.getTime()) throw fail('TURN_IN_PROGRESS');
    const token = randomUUID(), correlationId = control.correlation_id || randomUUID();
    const customers = (await client.query(`SELECT id FROM customers WHERE
      regexp_replace(COALESCE(whatsapp_e164,''),'[^0-9]','','g')=ANY($1::text[])`, [phoneAliases(message.phone)])).rows;
    const customerId = customers.length === 1 ? customers[0].id : null;
    let logId = control.inbound_log_id;
    if (!logId) {
      const conversation = (await client.query(`INSERT INTO conversation_sessions
        (whatsapp_e164,state,data,expires_at,conversation_id,customer_id,channel,context_state,
         started_at,last_activity_at,handoff_status,correlation_id)
        VALUES($1,'conversation','{}'::jsonb,now()+interval '24 hours',$2,$3,'whatsapp','GENERAL',now(),now(),'NONE',$4)
        ON CONFLICT(whatsapp_e164) DO UPDATE SET
          conversation_id=COALESCE(conversation_sessions.conversation_id,EXCLUDED.conversation_id),
          last_activity_at=now(),correlation_id=EXCLUDED.correlation_id,
          revision=conversation_sessions.revision+1,updated_at=now()
        RETURNING conversation_id`, [message.phone, randomUUID(), customerId, correlationId])).rows[0];
      logId = (await client.query(`INSERT INTO message_logs
        (customer_id,direction,channel,content,provider_id,status,conversation_id,content_type,processing_status,correlation_id)
        VALUES($1,'inbound','whatsapp',$2,$3,'received',$4,$5,'RECEIVED',$6) RETURNING id`,
      [customerId, message.text, message.id, conversation.conversation_id, message.contentType, correlationId])).rows[0].id;
    }
    const payload = { ...row.payload, control: { ...control, token,
      lease_until: new Date(now.getTime() + LEASE_MS).toISOString(),
      inbound_log_id: logId, correlation_id: correlationId } };
    await client.query('UPDATE webhook_events SET payload=$2::jsonb,error=NULL WHERE id=$1', [row.id, JSON.stringify(payload)]);
    return { receiptId: row.id, token, logId, customerId, correlationId };
  });
}

async function complete(db, reservation, { customerId = null, reason = null } = {}) {
  return db.transaction(async client => {
    const row = (await client.query('SELECT payload FROM webhook_events WHERE id=$1 FOR UPDATE', [reservation.receiptId])).rows[0];
    if (row?.payload?.control?.token !== reservation.token) throw fail('INBOUND_LEASE_LOST');
    const payload = { ...row.payload, control: { ...row.payload.control, token: null, lease_until: null, result: reason } };
    await client.query('UPDATE webhook_events SET payload=$2::jsonb,processed_at=now(),error=NULL WHERE id=$1',
      [reservation.receiptId, JSON.stringify(payload)]);
    await client.query(`UPDATE message_logs SET customer_id=COALESCE(customer_id,$2::uuid),processing_status=$3 WHERE id=$1`,
      [reservation.logId, customerId, reason || 'PROCESSED']);
  });
}

async function release(db, reservation, code) {
  await db.transaction(async client => {
    const row = (await client.query('SELECT payload FROM webhook_events WHERE id=$1 FOR UPDATE', [reservation.receiptId])).rows[0];
    if (row?.payload?.control?.token !== reservation.token) return;
    const payload = { ...row.payload, control: { ...row.payload.control, token: null, lease_until: null } };
    await client.query('UPDATE webhook_events SET payload=$2::jsonb,error=$3 WHERE id=$1 AND processed_at IS NULL',
      [reservation.receiptId, JSON.stringify(payload), code]);
  });
}

export async function handleAgentInboundMessage({ db, queues, config, inbound, processConversation, now = () => new Date() }) {
  const message = inputMessage(inbound, now());
  if (!message) return { handled: false, ignored: true, queued: false, reason: 'INVALID_INBOUND_MESSAGE' };
  const reservation = await reserve(db, message, now());
  if (reservation.duplicate) return { handled: true, duplicate: true, queued: false };
  try {
    let result;
    if (message.optOut) {
      // Honor the withdrawal even for a delayed webhook, but never reply outside
      // the customer-initiated window. A later greeting cannot restore consent.
      await db.transaction(async client => {
        await client.query(`UPDATE customers SET consent_contact=false,opt_out_at=COALESCE(opt_out_at,now()),updated_at=now()
          WHERE regexp_replace(COALESCE(whatsapp_e164,''),'[^0-9]','','g')=ANY($1::text[])`, [phoneAliases(message.phone)]);
      });
      await new PgGrowthRepository(db).optOut(message.phone, {
        source: 'whatsapp_inbound', messageId: message.id, conversationId: message.conversationId
      });
      result = { handled: true, customer_id: reservation.customerId,
        response_text: 'Tudo certo. Registrei sua saída e os avisos automáticos foram interrompidos.', outcome: 'OPTED_OUT' };
    }
    const paused = await getSetting(db, 'global_pause', config.GLOBAL_PAUSE);
    const reason = message.windowReason || (message.contentType === 'UNKNOWN' ? 'UNSUPPORTED_CONTENT_TYPE' : null) ||
      (paused ? 'GLOBAL_PAUSE' : null);
    if (reason) {
      await complete(db, reservation, { reason });
      return { handled: true, queued: false, suppressed: true, reason };
    }
    if (!result) {
      if (typeof processConversation !== 'function') throw fail('CONVERSATION_RUNTIME_REQUIRED');
      result = await processConversation({
        conversationId: message.conversationId, messageId: message.id, text: message.text,
        contentType: message.contentType,
        identity: { type: 'WHATSAPP', value: message.phone, provider: 'whatsapp' },
        correlationId: reservation.correlationId
      });
    }
    if (!result || ['TURN_IN_PROGRESS', 'INBOUND_LEASE_LOST'].includes(result.outcome)) throw fail('TURN_IN_PROGRESS');
    if (result.response_status === 'FAILED') throw fail('CONVERSATION_RESULT_UNAVAILABLE');
    const handoffId = ['HANDOFF_CREATED', 'IDENTITY_AMBIGUOUS'].includes(result.outcome) &&
      UUID.test(result.response_facts?.handoff_id || '') ? result.response_facts.handoff_id : null;
    // Only the first receipt for a newly created handoff may acknowledge it.
    // A retried, unacknowledged enqueue uses the same generic text and job ID;
    // later human replies are checked again by the delivery boundary.
    if (handoffId) result = { ...result, response_text: HANDOFF_ACK };
    const suppress = (result.suppress_reply === true && !handoffId) || result.outcome === 'HANDOFF_PENDING' || result.handled === false;
    if (suppress || !result.response_text) {
      await complete(db, reservation, { customerId: result.customer_id, reason: 'REPLY_SUPPRESSED' });
      return { handled: true, queued: false, suppressed: true };
    }
    if (typeof result.response_text !== 'string' || result.response_text.length > 4096) throw fail('CONVERSATION_RESPONSE_INVALID');
    // The turn may include a model call. Recheck the window and pause before
    // reserving delivery, rather than replying to an old request after a wait.
    const late = new Date(now()).getTime() - new Date(message.occurredAt).getTime() >= WINDOW_MS;
    if (late || await getSetting(db, 'global_pause', config.GLOBAL_PAUSE)) {
      const stopped = late ? 'MESSAGE_OUTSIDE_REPLY_WINDOW' : 'GLOBAL_PAUSE';
      await complete(db, reservation, { customerId: result.customer_id, reason: stopped });
      return { handled: true, queued: false, suppressed: true, reason: stopped };
    }
    if (!queues?.messages?.add) throw fail('MESSAGE_QUEUE_UNAVAILABLE');
    const jobId = `agent-reply-${sha256(`${PROVIDER}:${message.id}`)}`;
    const delivery = {
      customerId: result.customer_id || reservation.customerId || null,
      to: message.phone, text: result.response_text,
      source: 'whatsapp_agent', inboundMessageId: message.id,
      isOptOutAcknowledgement: message.optOut,
      isHumanHandoffAcknowledgement: Boolean(handoffId), handoffId,
      conversationWindowExpiresAt: new Date(new Date(message.occurredAt).getTime() + WINDOW_MS).toISOString()
    };
    await db.transaction(async client => {
      const row = (await client.query('SELECT payload FROM webhook_events WHERE id=$1 FOR UPDATE', [reservation.receiptId])).rows[0];
      if (row?.payload?.control?.token !== reservation.token) throw fail('INBOUND_LEASE_LOST');
      const payload = { ...row.payload, control: { ...row.payload.control, delivery: {
        job_id: jobId, to: message.phone, text_sha256: sha256(delivery.text),
        customer_id: delivery.customerId, is_opt_out_acknowledgement: message.optOut,
        is_human_handoff_acknowledgement: Boolean(handoffId), handoff_id: handoffId,
        window_expires_at: delivery.conversationWindowExpiresAt
      } } };
      await client.query('UPDATE webhook_events SET payload=$2::jsonb WHERE id=$1', [reservation.receiptId, JSON.stringify(payload)]);
    });
    await queues.messages.add('send-free-text', delivery,
      { jobId, attempts: 1, removeOnComplete: { age: 172800 }, removeOnFail: false });
    // An uncertain enqueue or a failed DB acknowledgement retries this same
    // stable job ID. Retain successful jobs longer than the reply window.
    await complete(db, reservation, { customerId: result.customer_id });
    return { handled: true, queued: true, duplicate: false };
  } catch (error) {
    const code = /^[A-Z][A-Z0-9_]{1,80}$/.test(error?.code || '') ? error.code : 'AGENT_INBOUND_UNAVAILABLE';
    await release(db, reservation, code).catch(() => {});
    throw fail(code);
  }
}
