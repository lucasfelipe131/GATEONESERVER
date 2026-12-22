import { z } from 'zod';
import { CAPABILITIES } from './authorization.js';

export function registerAutomationRoutes(app, { protect, overview, growth }) {
  const safe = operation => async (request, reply) => {
    try { return await operation(request); }
    catch (error) {
      if (error instanceof z.ZodError) return reply.code(400).send({code:'INVALID_AGENT_REQUEST',error:'Confira os campos informados.'});
      const code = /^[A-Z][A-Z0-9_]{1,80}$/.test(error?.code || '') ? error.code : 'AGENTS_UNAVAILABLE';
      const messages = { GROWTH_LEAD_NOT_FOUND:'Interessado não encontrado.',GROWTH_OPT_OUT_ACTIVE:'O interessado pediu saída. A autorização de contato permanece revogada.',
        GROWTH_CONVERSION_NOT_VERIFIED:'A conversão só pode ser registrada após uma assinatura ativa verificada.' };
      return reply.code(Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode <= 599 ? error.statusCode : 503)
        .send({code,error:messages[code] || 'Não foi possível consultar ou atualizar os agentes.'});
    }
  };
  app.get('/api/admin/agents', { preHandler: protect(CAPABILITIES.AUTOMATION_READ) }, safe(() => overview()));
  app.get('/api/admin/agents/leads', { preHandler: protect(CAPABILITIES.AUTOMATION_READ) }, safe(async request => {
    const input = z.object({ limit: z.coerce.number().int().min(1).max(100).default(100) }).strict().parse(request.query || {});
    return growth.list(input);
  }));
  app.post('/api/admin/agents/leads/:id/stage', { preHandler: protect(CAPABILITIES.AUTOMATION_MANAGE, { mutation: true }) }, safe(async request => {
    const id = z.uuid().parse(request.params.id);
    const { stage } = z.object({ stage: z.enum(['HUMAN_REQUESTED','CONVERTED','LOST']) }).strict().parse(request.body);
    return growth.updateStatus({ id, stage, actorId: request.user.id });
  }));
}
