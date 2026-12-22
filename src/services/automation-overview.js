import { getSetting } from '../db.js';
import { liveBillingContext } from './live-billing.js';

const flag = value => value === true;
const configuredBitPanel = c => Boolean(c.BITPANEL_STORAGE_STATE || c.BITPANEL_USERNAME && c.BITPANEL_PASSWORD);
function validRenewalPolicy(policy, plans, now) {
  const positive = value => Number.isSafeInteger(value) && value > 0;
  if (policy?.enabled !== true || policy.provider !== 'mercadopago' || policy.operation !== 'renew' ||
      !Number.isFinite(Date.parse(policy.activatedAt)) || !Number.isFinite(Date.parse(policy.validatedAt)) ||
      Date.parse(policy.activatedAt) > +new Date(now) || Date.parse(policy.validatedAt) > +new Date(now) ||
      !positive(policy.maxCreditsPerRenewal) || policy.validUntil !== undefined &&
      !(typeof policy.validUntil === 'string' && Date.parse(policy.validUntil) > +new Date(now))) return false;
  if (policy.validatedSource !== undefined) {
    try {
      if (typeof policy.validatedSource !== 'string' || /[\s\\\u0000-\u001f]/.test(policy.validatedSource)) return false;
      const url = new URL(policy.validatedSource);
      if (url.protocol !== 'https:' || !['bitpanel.vip','www.bitpanel.vip'].includes(url.hostname) || url.username || url.password || url.port || url.search || url.hash) return false;
    } catch { return false; }
  }
  const durations = {monthly:1,quarterly:3,semiannual:6,annual:12};
  const mappings = Object.entries(policy.plans || {});
  return mappings.length > 0 && mappings.every(([code,mapping]) => {
    const current = plans.find(plan => plan.code === code);
    return current && Object.hasOwn(durations,code) && mapping?.durationMonths === durations[code] &&
      current.duration_months === mapping.durationMonths && current.price_cents === mapping.priceCents &&
      positive(mapping.priceCents) && positive(mapping.creditCost) && mapping.creditCost <= policy.maxCreditsPerRenewal;
  });
}
const agent = (id, title, enabled, configured, blockers, description) => ({
  id, title, enabled, configured, ready: enabled && configured && blockers.length === 0,
  blockers: [...new Set(blockers)], description, connectionVerified: false
});

// Configuration readiness is deliberately separate from a provider connection test.
// Customer-level payment, identity and credit checks remain in the existing executor.
export async function automationOverview({ db, config, growth, instagram, campaigns, now = new Date(), env = process.env }) {
  const keys = ['global_pause', 'ai_whatsapp_enabled', 'whatsapp_mode', 'payment_mode', 'bitpanel_mode', 'automatic_renewal_policy'];
  const fallbacks = [config.GLOBAL_PAUSE ?? true, config.AI_WHATSAPP_ENABLED ?? false, config.WHATSAPP_MODE,
    config.PAYMENT_MODE, config.BITPANEL_MODE, null];
  const values = await Promise.all(keys.map((key, index) => getSetting(db, key, fallbacks[index])));
  const [paused, aiEnabled, whatsappMode, paymentMode, bitpanelMode, policy] = values;
  const cloud = Boolean(config.WHATSAPP_ACCESS_TOKEN && config.WHATSAPP_PHONE_NUMBER_ID && config.META_APP_SECRET && config.WHATSAPP_VERIFY_TOKEN);
  const qr = Boolean(config.GATE_ONE_BOT_SECRET && config.GATE_ONE_WHATSAPP_QR_URL && config.GATE_ONE_WHATSAPP_NOTIFY_SECRET);
  const transport = qr || cloud && whatsappMode === 'live';
  const ai = Boolean(config.OPENAI_API_KEY);
  const payment = Boolean(config.MERCADOPAGO_ACCESS_TOKEN && config.MERCADOPAGO_WEBHOOK_SECRET);
  const bitpanel = configuredBitPanel(config);
  const common = paused ? ['GLOBAL_PAUSE'] : [];
  const [funnel, posts, marketing, metrics, currentPlans] = await Promise.all([
    growth.summary(), instagram.readiness(), campaigns.readiness(),
    db.query(`SELECT
      (SELECT count(*)::int FROM agent_decisions WHERE created_at > now() - interval '24 hours') AS conversations,
      (SELECT count(*)::int FROM conversation_handoffs WHERE status IN ('REQUESTED','ASSIGNED')
        AND COALESCE(intent->>'automation_resumed','false') <> 'true') AS human_requests,
      (SELECT count(*)::int FROM renewal_jobs WHERE status = 'completed' AND completed_at > now() - interval '24 hours') AS renewals,
      (SELECT count(*)::int FROM renewal_jobs WHERE status IN ('awaiting_approval','failed','manual_review')) AS renewal_reviews,
      (SELECT count(*)::int FROM customers WHERE source IN ('landing_page','whatsapp_qr')
        AND created_at > now() - interval '24 hours') AS registrations,
      (SELECT count(*)::int FROM renewal_jobs r JOIN charges ch ON ch.id=r.charge_id
        WHERE ch.stage='new_sale' AND ch.status='paid' AND r.status IN ('awaiting_approval','queued')
        AND r.attempts=0 AND r.core_status='READY') AS registration_pending,
      (SELECT count(*)::int FROM renewal_jobs r JOIN charges ch ON ch.id=r.charge_id
        WHERE ch.stage='new_sale' AND ch.status='paid' AND
          (r.status IN ('manual_review','failed') OR r.core_status IN ('FAILED','HUMAN_ACTION_REQUIRED'))) AS registration_reviews,
      (SELECT count(*)::int FROM plans WHERE active = true) AS active_plans`),
    db.query('SELECT code,duration_months,price_cents FROM plans WHERE active=true')
  ]);
  const counts = metrics.rows[0] || {};
  const policyValid = validRenewalPolicy(policy, currentPlans.rows, now);
  const renewalBlockers = [...common,
    ...(!config.GATE_LIVE_BILLING_ENABLED || config.BILLING_AUTOMATION_ENABLED ? ['BILLING_DISABLED'] : []),
    ...(!liveBillingContext(env) ? ['BILLING_ENVIRONMENT_UNVERIFIED'] : []),
    ...(!payment || paymentMode !== 'live' ? ['PAYMENT_CONNECTION_REQUIRED'] : []),
    ...(!bitpanel || bitpanelMode !== 'live' ? ['BITPANEL_CONNECTION_REQUIRED'] : []),
    ...(!policyValid ? ['RENEWAL_POLICY_REVIEW_REQUIRED'] : [])];
  const agents = [
    agent('service', 'Atendimento e suporte', flag(aiEnabled), ai && transport,
      [...common, ...(!ai ? ['OPENAI_REQUIRED'] : []), ...(!transport ? ['WHATSAPP_CONNECTION_REQUIRED'] : [])],
      'Responde com contexto, uma pergunta por vez, e encaminha solicitações à equipe.'),
    agent('growth', 'Captação e qualificação', flag(config.AI_GROWTH_ENABLED), transport && Number(counts.active_plans) > 0,
      [...common, ...(!transport ? ['WHATSAPP_CONNECTION_REQUIRED'] : []), ...(!counts.active_plans ? ['CATALOG_REQUIRED'] : [])],
      'Recebe interessados, identifica o dispositivo e o plano e acompanha o funil.'),
    agent('renewal', 'Renovação após pagamento', flag(policy?.enabled) && flag(config.GATE_LIVE_BILLING_ENABLED), payment && bitpanel,
      renewalBlockers, 'Usa pagamento conciliado e política validada; cada cliente passa pelas verificações do executor.'),
    agent('campaigns', 'Relacionamento no WhatsApp', marketing.enabled, !marketing.missing?.some(code => /REQUIRED/.test(code)),
      marketing.missing || [], 'Envia campanhas aprovadas apenas para números com consentimento específico.'),
    agent('instagram', 'Instagram e calendário', posts.enabled, posts.configured ?? !posts.missing?.some(code => /REQUIRED/.test(code)),
      posts.missing || posts.blockers || [], 'Publica imagens e legendas revisadas no horário aprovado.')
  ];
  return { agents, funnel, metrics: counts, paused: Boolean(paused),
    channels: { whatsappCloudConfigured: cloud, whatsappQrConfigured: qr, openaiConfigured: ai },
    generatedAt: new Date(now).toISOString() };
}
