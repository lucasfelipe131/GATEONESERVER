import { normalizePhone } from './security.js';

const SUPPORTED_PLANS = Object.freeze(['monthly','quarterly','semiannual','annual']);

export function assertReviewedPublicPlan(plan,input) {
  if(!plan || plan.active!==true || !Number.isSafeInteger(plan.price_cents) || plan.price_cents<=0 ||
      !Number.isSafeInteger(plan.duration_months) || plan.duration_months<=0 ||
      !Number.isSafeInteger(input?.expectedPriceCents) || !Number.isSafeInteger(input?.expectedDurationMonths) ||
      plan.price_cents!==input.expectedPriceCents || plan.duration_months!==input.expectedDurationMonths) {
    throw Object.assign(new Error('Os planos foram atualizados. Confira o plano, o valor e a duração antes de continuar.'),
      {code:'PUBLIC_CATALOG_CHANGED',statusCode:409});
  }
  return plan;
}

export function registerPublicCatalogRoutes(app,{db}) {
  app.get('/api/public/plans',{config:{rateLimit:{max:60,timeWindow:'1 minute'}}},async(_request,reply)=>{
    reply.header('Cache-Control','no-store');
    try {
      const result=await db.query(`SELECT code,name,price_cents,duration_months FROM plans
        WHERE active=true AND code=ANY($1::text[]) ORDER BY sort_order,code`,[SUPPORTED_PLANS]);
      return {plans:result.rows.filter(row=>SUPPORTED_PLANS.includes(row.code) &&
        typeof row.name==='string' && row.name.trim() && row.name.length<=120 &&
        Number.isSafeInteger(row.price_cents) && row.price_cents>0 &&
        Number.isSafeInteger(row.duration_months) && row.duration_months>0).map(row=>({
          code:row.code,name:row.name,priceCents:row.price_cents,durationMonths:row.duration_months,
          // Preserve safe aliases for clients already consuming this public API.
          price_cents:row.price_cents,duration_months:row.duration_months
        }))};
    } catch {
      return reply.code(503).send({error:'Não foi possível consultar os planos agora. Tente novamente em instantes.'});
    }
  });
}

export async function assertPublicLeadIsNew(client,rawPhone) {
  let phone;
  try {phone=normalizePhone(rawPhone);} catch {
    throw Object.assign(new Error('Confira o WhatsApp com DDD antes de continuar.'),{code:'PUBLIC_PHONE_INVALID',statusCode:400});
  }
  await client.query("SELECT pg_advisory_xact_lock(hashtext('gate-public-lead-phone'),hashtext($1))",[phone]);
  const aliases=[phone,phone.slice(2)];
  if(phone.length===13 && phone[4]==='9') {
    const older=phone.slice(0,4)+phone.slice(5);aliases.push(older,older.slice(2));
  }
  const existing=await client.query(`SELECT 1 FROM customers
    WHERE regexp_replace(COALESCE(whatsapp_e164,''),'[^0-9]','','g')=ANY($1::text[]) LIMIT 1`,[aliases]);
  if(existing.rows.length)throw Object.assign(new Error('Para continuar com segurança, acesse sua área do cliente ou fale pelo WhatsApp.'),
    {code:'PUBLIC_CUSTOMER_EXISTS',statusCode:409});
  return phone;
}
