const endpoint = '/api/admin/whatsapp/connection';
const pollInterval = 3000;
const pollDuration = 120000;
const messages = {
  disconnected: ['Desconectado', 'Clique em Gerar QR Code para conectar seu WhatsApp.'],
  connecting: ['Conectando', 'Preparando a conexão. Aguarde o QR Code aparecer.'],
  awaiting_qr: ['Aguardando leitura do QR', 'Escaneie este QR Code pelo WhatsApp do celular.'],
  connected: ['Conectado', 'O WhatsApp está conectado.'],
  qr_expired: ['QR expirado', 'O QR Code expirou. Clique em Gerar QR Code para tentar novamente.'],
  error: ['Conexão indisponível', 'Não foi possível atualizar a conexão. Clique em Atualizar para tentar novamente.'],
  unconfigured: ['Configuração pendente', 'A conexão do WhatsApp ainda precisa ser configurada no servidor.']
};

export function isWhatsAppQrImage(value) {
  if (typeof value !== 'string' || value.length > 1048576 ||
      !/^data:image\/png;base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return false;
  try {
    const bytes = globalThis.atob(value.slice('data:image/png;base64,'.length));
    return bytes.length >= 24 && [137,80,78,71,13,10,26,10].every((byte, index) => bytes.charCodeAt(index) === byte);
  } catch { return false; }
}

export function createWhatsAppConnection({ api, canManage, document = globalThis.document,
  setTimeoutImpl = globalThis.setTimeout, clearTimeoutImpl = globalThis.clearTimeout, now = Date.now }) {
  const find = id => document.getElementById(id);
  let active = false, busy = false, configured = false, status = 'unconfigured';
  let timer = null, deadline = 0, version = 0, controller = null;

  function clearImage() {
    find('whatsappConnectionQr').hidden = true;
    find('whatsappConnectionQr').removeAttribute('src');
  }
  function stopTimer() {
    if (timer !== null) clearTimeoutImpl(timer);
    timer = null;
  }
  function controls() {
    find('whatsappConnectionConnect').disabled = busy || !configured || !active || status === 'connected';
    find('whatsappConnectionRefresh').disabled = busy || !active;
    find('whatsappConnectionCard').setAttribute('aria-busy', String(busy));
  }
  function render(result) {
    configured = result?.configured === true;
    status = configured && Object.hasOwn(messages, result.status) ? result.status : configured ? 'error' : 'unconfigured';
    clearImage();
    if (status === 'awaiting_qr') {
      if (isWhatsAppQrImage(result.qr)) {
        find('whatsappConnectionQr').src = result.qr;
        find('whatsappConnectionQr').hidden = false;
      } else status = result.qr == null ? 'qr_expired' : 'error';
    }
    find('whatsappConnectionStatus').textContent = messages[status][0];
    find('whatsappConnectionStatus').className = `status-tag${status === 'connected' ? ' green' : ''}`;
    find('whatsappConnectionMessage').textContent = messages[status][1];
  }
  function invalidate() {
    stopTimer(); version++; controller?.abort(); controller = null; busy = false; clearImage();
  }
  function leave() {
    active = false; deadline = 0; invalidate(); controls();
  }
  function updateAccess() {
    const allowed = canManage() === true;
    find('whatsappConnectionCard').hidden = !allowed;
    if (!allowed) leave();
    return allowed;
  }
  function schedule() {
    if (!active || document.hidden || !canManage() || !['connecting','awaiting_qr'].includes(status)) return;
    if (now() + pollInterval > deadline) {
      clearImage();
      find('whatsappConnectionMessage').textContent = 'A atualização automática terminou. Clique em Atualizar para conferir a conexão.';
      return;
    }
    timer = setTimeoutImpl(() => { timer = null; request(false, false); }, pollInterval);
  }
  async function request(connect = false, resetDeadline = true) {
    if (!active || busy || document.hidden || !updateAccess()) return;
    stopTimer();
    if (resetDeadline) deadline = now() + pollDuration;
    const requestVersion = ++version;
    controller = new AbortController(); busy = true; controls();
    if (connect) clearImage();
    try {
      const result = await api(connect ? `${endpoint}/connect` : endpoint,
        connect ? { method: 'POST', body: '{}', signal: controller.signal } : { signal: controller.signal });
      if (requestVersion !== version || !active || document.hidden || !canManage()) return;
      render(result); schedule();
    } catch {
      if (requestVersion === version && active) {
        clearImage(); status = 'error';
        find('whatsappConnectionStatus').textContent = messages.error[0];
        find('whatsappConnectionMessage').textContent = messages.error[1];
      }
    } finally {
      if (requestVersion === version) { controller = null; busy = false; controls(); }
    }
  }
  async function load() {
    if (!updateAccess()) return;
    invalidate(); active = true; controls();
    await request();
  }
  find('whatsappConnectionConnect').addEventListener('click', () => {
    if (configured && status !== 'connected') request(true);
  });
  find('whatsappConnectionRefresh').addEventListener('click', () => request());
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden || !active) return;
    deadline = 0; invalidate(); controls();
    find('whatsappConnectionMessage').textContent = 'A atualização foi pausada. Clique em Atualizar para conferir a conexão.';
  });
  updateAccess(); controls();
  return { load, leave, updateAccess };
}
