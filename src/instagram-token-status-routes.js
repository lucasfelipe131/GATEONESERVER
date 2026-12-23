import { z } from 'zod';
import { CAPABILITIES } from './authorization.js';
import { inspectInstagramTokenStatus } from './services/instagram-token-status.js';

export function registerInstagramTokenStatusRoute(app, { protect, getConfig, inspect = inspectInstagramTokenStatus }) {
  app.post('/api/admin/integrations/instagram/token-status', {
    preHandler: protect(CAPABILITIES.INTEGRATION_MANAGE, { mutation: true }),
    config: { rateLimit: { max: 6, timeWindow: '1 hour' } }
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!z.object({}).strict().safeParse(request.body ?? {}).success) {
      return reply.code(400).send({ code: 'INVALID_INSTAGRAM_TOKEN_STATUS_REQUEST', error: 'Confira a solicitação de validade do token.' });
    }
    try { return await inspect({ config: await getConfig() }); }
    catch {
      return reply.code(503).send({ code: 'INSTAGRAM_TOKEN_STATUS_UNAVAILABLE', error: 'Não foi possível consultar a validade do token.' });
    }
  });
}
