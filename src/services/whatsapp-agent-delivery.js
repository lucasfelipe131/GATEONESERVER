import { normalizePhone, sha256 } from '../security.js';

const deny = reason => ({ allowed: false, reason });
const DAY = 86_400_000;
const HANDOFF_ACK = 'Certo. Encaminhei seu pedido para a equipe. Vou aguardar o atendimento por aqui.';
function aliases(phone) {
  const values = [phone, phone.slice(2)];
  if (phone.length === 13 && phone[4] === '9') {
    const older = phone.slice(0, 4) + phone.slice(5);
    values.push(older, older.slice(2));
  }
  return values;
}

// Read-only final boundary, called immediately before the Cloud API POST.
// A queue payload cannot authorize itself or restore a withdrawn contact.
export async function agentDeliveryEligibility({ db, job, now = new Date() }) {
  const data = job?.data;
  const clock = new Date(now).getTime();
  if (!data || data.source !== 'whatsapp_agent' || typeof data.inboundMessageId !== 'string' ||
      typeof data.to !== 'string' || !/^55\d{10,11}$/.test(data.to) ||
      typeof data.text !== 'string' || !data.text || data.text.length > 4096 ||
      typeof data.isOptOutAcknowledgement !== 'boolean' ||
      typeof data.isHumanHandoffAcknowledgement !== 'boolean' || !Number.isFinite(clock)) return deny('INVALID_AGENT_DELIVERY');
  try { if (normalizePhone(data.to) !== data.to) return deny('INVALID_AGENT_DELIVERY'); }
  catch { return deny('INVALID_AGENT_DELIVERY'); }
  const row = (await db.query(`SELECT payload FROM webhook_events
    WHERE provider='whatsapp_agent' AND provider_event_id=$1`, [data.inboundMessageId])).rows[0];
  const payload = row?.payload, delivery = payload?.control?.delivery;
  const occurred = new Date(payload?.occurred_at).getTime();
  const expires = new Date(data.conversationWindowExpiresAt).getTime();
  if (!delivery || payload.phone !== data.to || delivery.to !== data.to || delivery.job_id !== String(job.id) ||
      delivery.text_sha256 !== sha256(data.text) ||
      (delivery.customer_id || null) !== (data.customerId || null) ||
      delivery.is_opt_out_acknowledgement !== data.isOptOutAcknowledgement ||
      delivery.is_human_handoff_acknowledgement !== data.isHumanHandoffAcknowledgement ||
      (delivery.handoff_id || null) !== (data.handoffId || null) ||
      delivery.window_expires_at !== data.conversationWindowExpiresAt ||
      !Number.isFinite(occurred) || !Number.isFinite(expires) || expires !== occurred + DAY || occurred > clock + 60_000)
    return deny('UNBOUND_AGENT_DELIVERY');
  if (expires <= clock) return deny('MESSAGE_OUTSIDE_REPLY_WINDOW');
  const customerRows = (await db.query(`SELECT id,opt_out_at FROM customers WHERE
    regexp_replace(COALESCE(whatsapp_e164,''),'[^0-9]','','g')=ANY($1::text[])`, [aliases(data.to)])).rows;
  // The only exception is the generic withdrawal acknowledgement, already
  // bound to the signed inbound opt-out receipt; it discloses no account facts.
  if (data.isOptOutAcknowledgement) return { allowed: true, reason: null };
  if (customerRows.length > 1) return deny('AMBIGUOUS_AGENT_RECIPIENT');
  if (data.customerId && (customerRows.length !== 1 || customerRows[0].id !== data.customerId))
    return deny('AGENT_RECIPIENT_CHANGED');
  if (customerRows.some(customer => customer.opt_out_at)) return deny('CONTACT_OPTED_OUT');
  const profile = (await db.query(`SELECT contact_opt_out FROM growth_lead_profiles WHERE whatsapp_e164=$1`, [data.to])).rows[0];
  if (profile?.contact_opt_out) return deny('CONTACT_OPTED_OUT');
  const conversationId = `whatsapp:${data.to}`;
  const handoffs = (await db.query(`SELECT handoff_id,requested_at,intent FROM conversation_handoffs
    WHERE conversation_id=$1 AND ($2::uuid IS NULL OR customer_id=$2 OR customer_id IS NULL)
      AND status IN ('REQUESTED','ASSIGNED')`, [conversationId, data.customerId || null])).rows;
  if (data.isHumanHandoffAcknowledgement) {
    const handoff = handoffs.length === 1 ? handoffs[0] : null;
    if (!handoff || handoff.handoff_id !== data.handoffId || data.text !== HANDOFF_ACK ||
        handoff.intent?.automation_resumed === true) return deny('HUMAN_HANDOFF_CHANGED');
    if (new Date(handoff.intent?.last_human_activity_at || 0).getTime() > occurred)
      return deny('HUMAN_ALREADY_REPLIED');
    return { allowed: true, reason: null };
  }
  for (const handoff of handoffs) {
    const intent = handoff.intent && typeof handoff.intent === 'object' ? handoff.intent : {};
    if (intent.automation_resumed === true) continue;
    const activity = [intent.human_wait_started_at || handoff.requested_at, intent.last_human_activity_at]
      .filter(Boolean).map(value => new Date(value).getTime()).filter(Number.isFinite);
    if (!activity.length || clock - Math.max(...activity) < 3_600_000) return deny('HUMAN_HANDOFF_ACTIVE');
  }
  if (!handoffs.length) {
    const legacy = (await db.query(`SELECT 1 FROM conversation_sessions
      WHERE regexp_replace(whatsapp_e164,'[^0-9]','','g')=ANY($1::text[])
        AND state='support' AND expires_at>$2::timestamptz LIMIT 1`, [aliases(data.to), new Date(clock).toISOString()])).rows;
    if (legacy.length) return deny('HUMAN_HANDOFF_ACTIVE');
  }
  return { allowed: true, reason: null };
}
