import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { createWhatsAppConnection, isWhatsAppQrImage } from '../public/whatsapp-connection.js';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXZkAAAAASUVORK5CYII=';
const endpoint = '/api/admin/whatsapp/connection';
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture({ allowed = true, initial = { configured: true, status: 'disconnected', qr: null }, handler } = {}) {
  const dom = new JSDOM(html, { url: 'https://gate.example.test', pretendToBeVisual: true });
  const document = dom.window.document, calls = [], timers = new Map();
  let clock = 0, timerId = 0, hidden = false;
  Object.defineProperty(document, 'hidden', { get: () => hidden, configurable: true });
  const state = { result: initial, allowed };
  const api = async (path, options = {}) => {
    calls.push({ path, ...options });
    if (handler) {
      const result = await handler(path, options, state);
      if (result !== undefined) return result;
    }
    return state.result;
  };
  const ui = createWhatsAppConnection({ api, document, canManage: () => state.allowed,
    now: () => clock, setTimeoutImpl: (callback, duration) => {
      const id = ++timerId; timers.set(id, { callback, time: clock + duration }); return id;
    }, clearTimeoutImpl: id => timers.delete(id) });
  const field = id => document.getElementById(id);
  async function advance(duration) {
    const end = clock + duration;
    while (timers.size) {
      const [id, timer] = [...timers.entries()].sort((a, b) => a[1].time - b[1].time)[0];
      if (timer.time > end) break;
      clock = timer.time; timers.delete(id); timer.callback(); await settle();
    }
    clock = end;
  }
  const click = async id => { field(id).click(); await settle(); };
  const visibility = value => { hidden = value; document.dispatchEvent(new dom.window.Event('visibilitychange')); };
  return { ui, dom, document, state, calls, timers, field, click, advance, visibility,
    close: () => { ui.leave(); dom.window.close(); } };
}

test('the settings card only connects after a click, displays the real QR and polls until connected without reloading forms', async () => {
  const f = fixture({ handler: async (path, options, state) => {
    if (options.method === 'POST') {
      state.result = { configured: true, status: 'awaiting_qr', qr: png }; return state.result;
    }
  } });
  try {
    f.field('privacyController').value = 'Alteração ainda não salva';
    await f.ui.load();
    assert.equal(f.calls.length, 1); assert.equal(f.calls[0].path, endpoint);
    assert.equal(f.calls[0].method, undefined); assert.equal(f.timers.size, 0);
    assert.equal(f.field('whatsappConnectionCard').hidden, false);
    assert.equal(f.field('whatsappConnectionQr').hasAttribute('src'), false);
    await f.click('whatsappConnectionConnect');
    const post = f.calls.find(call => call.method === 'POST');
    assert.equal(post.path, `${endpoint}/connect`); assert.deepEqual(JSON.parse(post.body), {});
    assert.equal(post.headers, undefined);
    assert.equal(f.field('whatsappConnectionQr').getAttribute('src'), png);
    assert.equal(f.field('whatsappConnectionQr').hidden, false);
    assert.match(f.field('whatsappConnectionStatus').textContent, /Aguardando/);
    assert.equal(f.timers.size, 1);
    f.state.result = { configured: true, status: 'connected', qr: png };
    await f.advance(3000);
    assert.equal(f.calls.length, 3); assert.equal(f.timers.size, 0);
    assert.match(f.field('whatsappConnectionStatus').textContent, /^Conectado$/);
    assert.equal(f.field('whatsappConnectionQr').hasAttribute('src'), false);
    assert.equal(f.field('whatsappConnectionConnect').disabled, true);
    assert.equal(f.field('privacyController').value, 'Alteração ainda não salva');
    assert.equal(f.calls.some(call => /disconnect|reset|settings/.test(call.path)), false);
  } finally { f.close(); }
});

test('leaving settings cancels polling and discards a late QR response', async () => {
  let resolve;
  const f = fixture({ initial: { configured: true, status: 'awaiting_qr', qr: png } });
  try {
    await f.ui.load(); assert.equal(f.timers.size, 1);
    // Hold the next status fetch while the page is left.
    const originalCalls = f.calls.length;
    f.state.result = new Promise(done => { resolve = done; });
    await f.advance(3000);
    assert.equal(f.calls.length, originalCalls + 1);
    const signal = f.calls.at(-1).signal;
    f.ui.leave();
    assert.equal(signal.aborted, true);
    resolve({ configured: true, status: 'awaiting_qr', qr: png }); await settle();
    assert.equal(f.timers.size, 0);
    assert.equal(f.field('whatsappConnectionQr').hasAttribute('src'), false);
    await f.advance(60000); assert.equal(f.calls.length, originalCalls + 1);
  } finally { f.close(); }
});

test('a hidden tab clears the QR and stops polling until an intentional refresh', async () => {
  const f = fixture({ initial: { configured: true, status: 'awaiting_qr', qr: png } });
  try {
    await f.ui.load(); f.visibility(true);
    assert.equal(f.timers.size, 0); assert.equal(f.field('whatsappConnectionQr').hasAttribute('src'), false);
    await f.advance(6000); assert.equal(f.calls.length, 1);
    f.visibility(false); await settle(); assert.equal(f.calls.length, 1);
    await f.click('whatsappConnectionRefresh');
    assert.equal(f.calls.length, 2); assert.equal(f.timers.size, 1);
    assert.equal(f.field('whatsappConnectionQr').getAttribute('src'), png);
  } finally { f.close(); }
});

test('automatic QR updates stop after two minutes and remove the expired image', async () => {
  const f = fixture({ initial: { configured: true, status: 'awaiting_qr', qr: png } });
  try {
    await f.ui.load(); await f.advance(123000);
    assert.equal(f.calls.length, 41); assert.equal(f.timers.size, 0);
    assert.equal(f.field('whatsappConnectionQr').hasAttribute('src'), false);
    assert.match(f.field('whatsappConnectionMessage').textContent, /terminou.*Atualizar/);
    await f.advance(120000); assert.equal(f.calls.length, 41);
    await f.click('whatsappConnectionRefresh'); assert.equal(f.calls.length, 42);
    assert.equal(f.timers.size, 1);
  } finally { f.close(); }
});

test('the card rejects arbitrary URLs, non-PNG data and provider secrets instead of rendering them', async () => {
  const unsafe = ['https://example.test/qr.png', 'javascript:alert(1)', 'data:image/svg+xml;base64,PHN2Zy8+',
    'data:image/png;base64,PHN2Zy8+', `${png}\n`, `data:image/png;base64,${'A'.repeat(1048576)}`];
  assert.equal(isWhatsAppQrImage(png), true);
  const f = fixture();
  try {
    for (const qr of unsafe) {
      assert.equal(isWhatsAppQrImage(qr), false);
      f.state.result = { configured: true, status: 'awaiting_qr', qr,
        message: '<img src=x onerror=alert(1)> ADMIN_TOKEN=synthetic-secret',
        account: 'synthetic-account', lastError: 'synthetic-secret' };
      await f.ui.load();
      assert.equal(f.field('whatsappConnectionQr').hasAttribute('src'), false);
      assert.equal(f.timers.size, 0);
      assert.doesNotMatch(f.field('whatsappConnectionCard').textContent, /synthetic-secret|synthetic-account|ADMIN_TOKEN/);
      assert.equal(f.field('whatsappConnectionCard').querySelector('[onerror]'), null);
    }
  } finally { f.close(); }
});

test('operators have no connection controls or API access, including a synthetic click', async () => {
  const f = fixture({ allowed: false });
  try {
    await f.ui.load(); await f.click('whatsappConnectionConnect'); await f.click('whatsappConnectionRefresh');
    assert.equal(f.field('whatsappConnectionCard').hidden, true);
    assert.equal(f.field('whatsappConnectionConnect').disabled, true);
    assert.equal(f.calls.length, 0);
    assert.equal(f.timers.size, 0);
  } finally { f.close(); }
});

test('missing configuration and request failures never retain a QR or start a connection automatically', async () => {
  let fail = false;
  const f = fixture({ initial: { configured: false, status: 'unconfigured', qr: png }, handler: async () => {
    if (fail) throw new Error('ADMIN_TOKEN=synthetic-secret');
  } });
  try {
    await f.ui.load();
    assert.equal(f.field('whatsappConnectionConnect').disabled, true);
    assert.equal(f.field('whatsappConnectionQr').hasAttribute('src'), false);
    assert.match(f.field('whatsappConnectionStatus').textContent, /Configuração pendente/);
    f.state.result = { configured: true, status: 'awaiting_qr', qr: png };
    await f.click('whatsappConnectionRefresh'); assert.equal(f.field('whatsappConnectionQr').hidden, false);
    fail = true; await f.advance(3000);
    assert.equal(f.field('whatsappConnectionQr').hasAttribute('src'), false);
    assert.equal(f.timers.size, 0); assert.equal(f.field('whatsappConnectionRefresh').disabled, false);
    assert.doesNotMatch(f.field('whatsappConnectionMessage').textContent, /synthetic-secret/);
    assert.match(f.field('whatsappConnectionStatus').textContent, /indisponível/);
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 0);
  } finally { f.close(); }
});
