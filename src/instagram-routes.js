import { z } from 'zod';
import { CAPABILITIES } from './authorization.js';

const draftSchema = z.object({ name: z.string().trim().min(1).max(120), imageUrl: z.string().url().max(2048),
  caption: z.string().trim().min(1).max(2200), altText: z.string().trim().max(1000).default(''),
  isAiGenerated: z.boolean().default(false) }).strict();
const messages = {
  INSTAGRAM_INSIGHTS_DISABLED: 'A coleta de métricas está desativada.',
  INSTAGRAM_INSIGHTS_CAMPAIGNS_DISABLED: 'A geração de campanhas com base nas métricas está desativada.',
  INSTAGRAM_INSIGHTS_PERMISSION_REQUIRED: 'Autorize o acesso às métricas do Instagram na Meta e renove a conexão.',
  INSTAGRAM_INSIGHTS_TOKEN_INVALID: 'O token do Instagram expirou ou foi recusado. Renove a conexão na Meta.',
  INSTAGRAM_INSIGHTS_EVIDENCE_INSUFFICIENT: 'Ainda faltam dados: são necessários três posts com pelo menos 48 horas e alcance suficiente.',
  INSTAGRAM_INSIGHTS_BUSY: 'Uma coleta já está em andamento. Aguarde sua conclusão.',
  INSTAGRAM_INSIGHTS_COOLDOWN: 'As métricas já foram consultadas recentemente. Confira o horário da próxima coleta.',
  INSTAGRAM_INSIGHTS_RATE_LIMITED: 'A Meta limitou as consultas. Aguarde para atualizar as métricas.',
  INSTAGRAM_INSIGHTS_GENERATION_FAILED: 'A IA não concluiu a campanha. Tente novamente mais tarde.',
  INSTAGRAM_INSIGHTS_DRAFT_REQUIRES_REWRITE: 'A campanha precisa de nova redação. Gere outra sugestão.',
  INSTAGRAM_PUBLISHING_DISABLED: 'A publicação automática está desativada.',
  INSTAGRAM_POST_NOT_FOUND: 'Publicação não encontrada.',
  INSTAGRAM_PREVIEW_STALE: 'A prévia mudou. Confira novamente a conta, a imagem e a legenda.',
  INSTAGRAM_MEDIA_HOSTS_REQUIRED: 'Cadastre o domínio público das imagens em Configurações.',
  INSTAGRAM_IMAGE_URL_INVALID: 'Use uma imagem JPEG pública, em HTTPS, no domínio autorizado e sem parâmetros no endereço.',
  INSTAGRAM_ACCOUNT_MISMATCH: 'A Meta não confirmou esta conta profissional. Confira a conexão.',
  INSTAGRAM_PUBLISH_PERMISSION_UNVERIFIED: 'A Meta não confirmou a permissão para publicar. Confira as permissões da conta.',
  INSTAGRAM_PUBLISHING_LIMIT: 'O limite de publicação da conta foi atingido. Escolha outro horário.',
  INSTAGRAM_PROVIDER_UNAVAILABLE: 'Não foi possível consultar a Meta. Tente novamente mais tarde.',
  INSTAGRAM_SCHEDULE_INVALID: 'Escolha uma data futura dentro do período permitido.',
  INSTAGRAM_NOT_DRAFT: 'Esta publicação já saiu de rascunho. Atualize o calendário.',
  INSTAGRAM_CANCEL_NOT_ALLOWED: 'Esta publicação já está em verificação. Confira seu estado na Meta.',
  INSTAGRAM_DISABLED: 'A publicação automática está desativada.', GLOBAL_PAUSE: 'As automações estão pausadas.',
  INSTAGRAM_NOT_FOUND: 'Publicação não encontrada.', INSTAGRAM_PREVIEW_CHANGED: 'O texto, a imagem ou a conta mudou. Gere uma nova prévia.',
  INSTAGRAM_ACCESS_TOKEN_REQUIRED: 'Configure o token protegido do Instagram.',
  INSTAGRAM_ACCOUNT_ID_REQUIRED: 'Configure a conta profissional do Instagram.',
  INSTAGRAM_MEDIA_HOST_REQUIRED: 'Cadastre o domínio público das imagens em Configurações.',
  SOCIAL_OPENAI_REQUIRED: 'Configure a OpenAI antes de pedir uma sugestão.',
  SOCIAL_PLAN_UNAVAILABLE: 'O plano não está disponível no catálogo atual.',
  SOCIAL_DRAFT_UNAVAILABLE: 'A IA não concluiu a sugestão. Tente novamente ou escreva a legenda.',
  SOCIAL_DRAFT_REQUIRES_REWRITE: 'A sugestão precisa de nova redação. Tente outro tema ou escreva a legenda.'
};
export function registerInstagramRoutes(app, { protect, instagram, contentAgent, insights }) {
  const wrap = operation => async (request, reply) => {
    try { return await operation(request); }
    catch (error) {
      if (error instanceof z.ZodError) return reply.code(400).send({ code: 'INVALID_INSTAGRAM_REQUEST', error: 'Confira os campos da publicação.' });
      const code = /^[A-Z][A-Z0-9_]{1,80}$/.test(error?.code || '') ? error.code : 'INSTAGRAM_UNAVAILABLE';
      return reply.code(Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode <= 599 ? error.statusCode : 503)
        .send({ code, error: messages[code] || 'Não foi possível concluir. Confira a conexão do Instagram e gere uma nova prévia.' });
    }
  };
  const read = { preHandler: protect(CAPABILITIES.SOCIAL_READ) };
  const write = { preHandler: protect(CAPABILITIES.SOCIAL_MANAGE, { mutation: true }) };
  const approve = { preHandler: protect(CAPABILITIES.SOCIAL_MANAGE, { mutation: true, stepUp: true }) };
  if (insights) {
    app.get('/api/admin/instagram/insights', read, wrap(request => insights.list(
      z.object({ days: z.coerce.number().int().min(1).max(90).default(30) }).strict().parse(request.query))));
    app.post('/api/admin/instagram/insights/sync', { ...write, config: { rateLimit: { max: 6, timeWindow: '1 hour' } } }, wrap(request => {
      z.object({}).strict().parse(request.body ?? {});
      return insights.sync({ actorId: request.user.id });
    }));
    app.post('/api/admin/instagram/insights/recommendations', { ...write, config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, wrap(request => insights.recommend(
      z.object({ goal: z.enum(['ACQUISITION','RENEWAL']).default('ACQUISITION'),
        planCode: z.enum(['monthly','quarterly','semiannual','annual']).nullable().default(null) }).strict().parse(request.body ?? {}), request.user.id)));
  }
  app.get('/api/admin/instagram/posts', read, wrap(() => instagram.list()));
  app.post('/api/admin/instagram/posts', write, wrap(request => instagram.create(draftSchema.parse(request.body), request.user.id)));
  app.put('/api/admin/instagram/posts/:id', write, wrap(request => instagram.updateDraft(z.uuid().parse(request.params.id), draftSchema.parse(request.body), request.user.id)));
  app.get('/api/admin/instagram/posts/:id/preview', read, wrap(request => instagram.preview(z.uuid().parse(request.params.id))));
  app.post('/api/admin/instagram/posts/:id/approve', approve, wrap(request => instagram.approve(z.uuid().parse(request.params.id),
    z.object({ previewHash: z.string().regex(/^[a-f0-9]{64}$/), scheduledAt: z.iso.datetime({ offset: true }).optional() }).strict().parse(request.body), request.user.id)));
  app.post('/api/admin/instagram/posts/:id/cancel', write, wrap(request => {
    z.object({}).strict().parse(request.body ?? {});
    return instagram.cancel(z.uuid().parse(request.params.id), request.user.id);
  }));
  app.post('/api/admin/instagram/posts/:id/reconcile', write, wrap(request => {
    z.object({}).strict().parse(request.body ?? {});
    return instagram.reconcile(z.uuid().parse(request.params.id), request.user.id);
  }));
  app.post('/api/admin/instagram/caption', { ...write, config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, wrap(request => contentAgent.suggest(
    z.object({ topic: z.string().trim().min(3).max(400), planCode: z.enum(['monthly','quarterly','semiannual','annual']).nullable().default(null) }).strict().parse(request.body))));
}
