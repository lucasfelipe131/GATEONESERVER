import { z } from 'zod';
import { CAPABILITIES } from './authorization.js';

const idSchema = z.uuid();
const campaignSchema = z.object({
  name: z.string().trim().min(1).max(120),
  templateName: z.string().regex(/^[a-z0-9_]{1,512}$/),
  language: z.string().regex(/^[a-z]{2,3}(?:_[A-Z]{2})?$/).default('pt_BR'),
  bodyParameters: z.array(z.string().min(1).max(1024)).max(10).default([]),
  segment: z.enum(['all', 'active', 'expired']).default('all')
}).strict();
const approvalSchema = z.object({
  previewHash: z.string().regex(/^[a-f0-9]{64}$/),
  scheduledAt: z.iso.datetime({ offset: true }).optional()
}).strict();
const consentSchema = z.object({
  granted: z.boolean(),
  source: z.string().trim().min(3).max(120).optional(),
  evidence: z.string().trim().min(3).max(1000).optional()
}).strict().superRefine((value, ctx) => {
  if (value.granted && (!value.source || !value.evidence)) {
    ctx.addIssue({ code: 'custom', message: 'Registre a origem e a evidência da autorização.' });
  }
});

const messages = {
  CAMPAIGNS_DISABLED: 'O envio de campanhas ainda não foi habilitado.',
  CAMPAIGN_NOT_FOUND: 'Campanha não encontrada.',
  CUSTOMER_NOT_FOUND: 'Cliente não encontrado.',
  PREVIEW_CHANGED: 'O público ou o conteúdo mudou. Gere uma nova prévia.',
  CAMPAIGN_PREVIEW_CHANGED: 'O público ou o conteúdo mudou. Gere uma nova prévia.',
  CAMPAIGN_PREVIEW_STALE: 'O público ou o conteúdo mudou. Gere uma nova prévia.',
  GLOBAL_PAUSE: 'As automações estão pausadas.',
  TEMPLATE_NOT_APPROVED: 'O modelo precisa estar aprovado para marketing no WhatsApp.',
  CAMPAIGN_TEMPLATE_NOT_APPROVED_MARKETING: 'O modelo precisa estar aprovado para marketing no WhatsApp.',
  CAMPAIGN_TEMPLATE_NOT_FOUND: 'O modelo não foi encontrado para o idioma escolhido.',
  CAMPAIGN_TEMPLATE_UNAVAILABLE: 'Não foi possível conferir o modelo no WhatsApp. Tente novamente.',
  CAMPAIGN_SENDER_MISMATCH: 'O número de envio não pertence à conta comercial configurada. Confira a conexão.',
  CAMPAIGN_SENDER_UNAVAILABLE: 'Não foi possível conferir o número comercial no WhatsApp. Tente novamente.',
  CAMPAIGN_TEMPLATE_UNSUPPORTED: 'Use um modelo de texto com campos apenas no corpo da mensagem.',
  CAMPAIGN_TEMPLATE_PARAMETERS_MISMATCH: 'Os valores informados não correspondem aos campos do modelo.',
  CAMPAIGN_NOT_DRAFT: 'Esta campanha já saiu de rascunho. Atualize a lista para conferir o estado.',
  CAMPAIGN_SCHEDULE_INVALID: 'Escolha um horário futuro, em até 30 dias.',
  CAMPAIGN_AUDIENCE_LIMIT: 'Esta campanha excede o limite de 500 clientes. Refine o público.',
  CAMPAIGN_NO_ELIGIBLE_RECIPIENTS: 'Não há clientes autorizados para esta campanha.',
  MARKETING_CONSENT_PHONE_REQUIRED: 'Confira o telefone do cliente antes de registrar a autorização.',
  MARKETING_CONSENT_EVIDENCE_REQUIRED: 'Registre a origem e a evidência da autorização de marketing.',
  WHATSAPP_LIVE_REQUIRED: 'A conexão oficial do WhatsApp precisa estar configurada para envio.',
  WHATSAPP_ACCESS_TOKEN_REQUIRED: 'Configure a conexão oficial do WhatsApp antes de aprovar.',
  WHATSAPP_PHONE_NUMBER_ID_REQUIRED: 'Configure o número comercial do WhatsApp antes de aprovar.',
  WHATSAPP_BUSINESS_ACCOUNT_ID_REQUIRED: 'Configure a conta comercial do WhatsApp antes de aprovar.',
  CAMPAIGN_EMPTY: 'Não há clientes autorizados para esta campanha.'
};

export function registerWhatsAppCampaignRoutes(app, { campaigns, protect }) {
  const wrap = (operation) => async (request, reply) => {
    try {
      return await operation(request);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.code(400).send({ code: 'INVALID_CAMPAIGN_REQUEST', error: 'Confira os campos informados.' });
      }
      const safeCode = /^[A-Z][A-Z0-9_]{1,80}$/.test(error.code || '')
        ? error.code : 'CAMPAIGN_UNAVAILABLE';
      const statusCode = Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode <= 599
        ? error.statusCode : 503;
      return reply.code(statusCode).send({
        code: safeCode,
        error: messages[safeCode] || 'Não foi possível concluir a operação da campanha. Tente novamente.'
      });
    }
  };

  app.get('/api/admin/campaigns', {
    preHandler: protect(CAPABILITIES.CAMPAIGN_READ)
  }, wrap(async () => {
    const result = await campaigns.list();
    return { campaigns: result.items || result.campaigns || [], readiness: result.readiness };
  }));
  app.post('/api/admin/campaigns', {
    preHandler: protect(CAPABILITIES.CAMPAIGN_MANAGE, { mutation: true })
  }, wrap((request) => campaigns.create(campaignSchema.parse(request.body), request.user.id)));
  app.get('/api/admin/campaigns/:id/preview', {
    preHandler: protect(CAPABILITIES.CAMPAIGN_READ)
  }, wrap((request) => campaigns.preview(idSchema.parse(request.params.id))));
  app.post('/api/admin/campaigns/:id/approve', {
    preHandler: protect(CAPABILITIES.CAMPAIGN_MANAGE, { mutation: true, stepUp: true })
  }, wrap((request) => campaigns.approve(
    idSchema.parse(request.params.id), approvalSchema.parse(request.body), request.user.id
  )));
  app.post('/api/admin/campaigns/:id/cancel', {
    preHandler: protect(CAPABILITIES.CAMPAIGN_MANAGE, { mutation: true })
  }, wrap((request) => {
    z.object({}).strict().parse(request.body ?? {});
    return campaigns.cancel(idSchema.parse(request.params.id), request.user.id);
  }));
  app.post('/api/admin/customers/:id/marketing-consent', {
    preHandler: protect(CAPABILITIES.CAMPAIGN_MANAGE, { mutation: true, stepUp: true })
  }, wrap((request) => campaigns.setConsent(
    idSchema.parse(request.params.id), consentSchema.parse(request.body), request.user.id
  )));
}
