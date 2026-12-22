import { CAPABILITIES } from './authorization.js';

const ORIGINS = new Set([
  'https://gate-one-whatsapp-production-a763.up.railway.app',
  'http://gate-one-whatsapp.railway.internal'
]);
const STATUSES = new Set(['disconnected','connecting','awaiting_qr','connected','error','qr_expired']);
const RECONNECTABLE = new Set(['disconnected','error','qr_expired']);
const MAX_QR_LENGTH = 300 * 1024;
const MAX_RESPONSE_BYTES = 400 * 1024;
const MESSAGES = {
  unconfigured: 'A conexão do WhatsApp aguarda configuração.',
  disconnected: 'O WhatsApp está desconectado. Você pode iniciar a conexão.',
  connecting: 'O WhatsApp está iniciando a conexão. Aguarde.',
  awaiting_qr: 'Leia o QR Code no WhatsApp do celular.',
  connected: 'WhatsApp conectado.',
  error: 'Não foi possível consultar a conexão do WhatsApp. Tente novamente.',
  qr_expired: 'O QR Code expirou. Inicie a conexão novamente.'
};
const dto = (configured, status, qr = null) => ({ configured, status, qr, message: MESSAGES[status] });

function connectionConfig(config) {
  const raw = config?.GATE_ONE_WHATSAPP_QR_URL;
  const token = config?.GATE_ONE_WHATSAPP_ADMIN_TOKEN;
  if (typeof raw !== 'string' || typeof token !== 'string' || !/^[\x21-\x7e]{24,4096}$/.test(token)) return null;
  // Accept the exact deployed origins, with an optional trailing slash only.
  // A request can never select a host, path, port or credential destination.
  const origin = raw.endsWith('/') ? raw.slice(0, -1) : raw;
  return ORIGINS.has(origin) ? { origin, token } : null;
}

function safeQr(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length > MAX_QR_LENGTH || !value.startsWith('data:image/png;base64,')) throw new Error('UPSTREAM_INVALID');
  const encoded = value.slice('data:image/png;base64,'.length);
  if (!encoded || encoded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('UPSTREAM_INVALID');
  const png = Buffer.from(encoded, 'base64');
  if (png.toString('base64') !== encoded || png.length < 33 ||
      !png.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ||
      png.readUInt32BE(8) !== 13 || png.toString('ascii',12,16) !== 'IHDR' ||
      png.readUInt32BE(16) < 1 || png.readUInt32BE(16) > 1024 ||
      png.readUInt32BE(20) < 1 || png.readUInt32BE(20) > 1024 ||
      !png.subarray(-12).equals(Buffer.from([0,0,0,0,73,69,78,68,174,66,96,130]))) throw new Error('UPSTREAM_INVALID');
  return value;
}

async function boundedJson(response) {
  if (Number(response.headers?.get('content-length')) > MAX_RESPONSE_BYTES) throw new Error('UPSTREAM_INVALID');
  if (!response.body?.getReader) throw new Error('UPSTREAM_INVALID');
  const reader = response.body.getReader();
  let size = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error('UPSTREAM_INVALID');
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    throw new Error('UPSTREAM_INVALID');
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function registerWhatsAppConnectionRoutes(app, { protect, getConfig, fetchImpl = globalThis.fetch }) {
  const noStore = async (_request, reply, payload) => {
    reply.header('Cache-Control', 'no-store');
    return payload;
  };
  const call = async (connection, path, method) => {
    const response = await fetchImpl(`${connection.origin}${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'x-admin-token': connection.token, Accept: 'application/json' }
    });
    if (!response.ok || response.redirected) throw new Error('UPSTREAM_UNAVAILABLE');
    const snapshot = await boundedJson(response);
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || !STATUSES.has(snapshot.status) ||
        typeof snapshot.connected !== 'boolean' || snapshot.connected !== (snapshot.status === 'connected')) throw new Error('UPSTREAM_INVALID');
    const qr = safeQr(snapshot.qr);
    const result = dto(true, snapshot.status, snapshot.status === 'awaiting_qr' ? qr : null);
    if (snapshot.status === 'awaiting_qr' && !qr) result.message = 'Aguardando o QR Code do WhatsApp.';
    return result;
  };
  const handler = connect => async (request, reply) => {
    let configured = false;
    try {
      const connection = connectionConfig(await getConfig());
      configured = Boolean(connection);
      if (!connection) return reply.code(connect ? 409 : 200).send(dto(false, 'unconfigured'));
      if (Object.keys(request.query || {}).length || (connect && request.body !== undefined &&
          (!request.body || typeof request.body !== 'object' || Array.isArray(request.body) || Object.keys(request.body).length))) {
        return reply.code(400).send({ ...dto(true, 'error'), message: 'Solicitação de conexão inválida.' });
      }
      const current = await call(connection, '/api/status', 'GET');
      if (!connect || !RECONNECTABLE.has(current.status)) return current;
      return await call(connection, '/api/connect', 'POST');
    } catch {
      return reply.code(503).send(dto(configured, 'error'));
    }
  };
  // settings.write is the existing administrator-only settings capability.
  app.get('/api/admin/whatsapp/connection', {
    preHandler: protect(CAPABILITIES.SETTINGS_WRITE), onSend: noStore,
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } }
  }, handler(false));
  app.post('/api/admin/whatsapp/connection/connect', {
    preHandler: protect(CAPABILITIES.SETTINGS_WRITE, { mutation: true }), onSend: noStore,
    config: { rateLimit: { max: 3, timeWindow: '1 minute' } }
  }, handler(true));
}
