import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';

const [html, script] = await Promise.all([
  readFile(new URL('../public/index.html', import.meta.url), 'utf8'),
  readFile(new URL('../public/app.js', import.meta.url), 'utf8')
]);
const start = script.indexOf('let instagramTokenStatusRequest = 0;');
const end = script.indexOf('\nasync function loadSettings()', start);
assert.ok(start >= 0 && end > start);
const source = script.slice(start, end);
const result = { availability: 'verified', isValid: true, expiryKind: 'timestamp',
  expiresAt: '2030-01-31T12:00:00.000Z', dataAccessExpiresAt: '2030-02-28T12:00:00.000Z',
  checkedAt: '2030-01-01T12:00:00.000Z', appId: '2643107896115685', scopes: ['instagram_basic'], reason: 'VALID' };

function fixture({ allowed = true, handler = async () => result } = {}) {
  const dom = new JSDOM(html, { url: 'https://gate.example.test' }), document = dom.window.document, calls = [];
  document.getElementById('appShell').classList.remove('hidden');
  const state = { user: { id: 'synthetic-admin', role: allowed ? 'admin' : 'operator', capabilities: ['integration.manage'] } };
  const api = async (path, options) => { calls.push({ path, ...options }); return handler(path, options); };
  const ui = runInNewContext(`${source}\n({checkInstagramTokenStatus,renderInstagramTokenStatus,resetInstagramTokenStatus,updateInstagramTokenStatusAccess})`, {
    state, api, Intl, Date, document, $: selector => document.querySelector(selector),
    hasCampaignCapability: capability => state.user.capabilities.includes(capability)
  });
  ui.updateInstagramTokenStatusAccess();
  const field = id => document.getElementById(id);
  return { ui, dom, document, state, calls, field, close: () => dom.window.close() };
}

test('token diagnosis checks saved credentials with an empty body and preserves unsaved integration fields', async () => {
  const f = fixture();
  try {
    const form = f.document.querySelector('[data-provider="instagram"]');
    form.elements.INSTAGRAM_ACCOUNT_ID.value = '987654';
    form.elements.INSTAGRAM_ACCESS_TOKEN.value = 'SYNTHETIC_UNSAVED_VALUE';
    form.elements.INSTAGRAM_MEDIA_ALLOWED_HOSTS.value = 'media.example.test';
    assert.equal(f.calls.length, 0);
    assert.equal(f.field('instagramTokenCheck').type, 'button');
    assert.equal(f.field('instagramTokenStatus').getAttribute('role'), 'status');
    assert.equal(f.field('instagramTokenStatus').getAttribute('aria-live'), 'polite');
    await f.ui.checkInstagramTokenStatus();
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].path, '/api/admin/integrations/instagram/token-status');
    assert.equal(f.calls[0].method, 'POST');
    assert.equal(f.calls[0].body, '{}');
    assert.equal(f.calls[0].headers, undefined);
    assert.equal(form.elements.INSTAGRAM_ACCOUNT_ID.value, '987654');
    assert.equal(form.elements.INSTAGRAM_ACCESS_TOKEN.value, 'SYNTHETIC_UNSAVED_VALUE');
    assert.equal(form.elements.INSTAGRAM_MEDIA_ALLOWED_HOSTS.value, 'media.example.test');
    assert.equal(f.field('instagramTokenStatus').dataset.state, 'verified');
    const text = f.field('instagramTokenStatus').textContent;
    assert.match(text, /Token válido/);
    assert.match(text, /31\/01\/2030,? 09:00/);
    assert.match(text, /28\/02\/2030,? 09:00/);
    assert.match(text, /01\/01\/2030,? 09:00/);
    assert.match(text, /America\/Sao_Paulo/);
    assert.match(text, /revogação/);
    assert.doesNotMatch(text, /SYNTHETIC_UNSAVED_VALUE|60 dias/);
  } finally { f.close(); }
});

test('zero expiry is described without a fake 1970 deadline and unknown expiry stays unknown', () => {
  const f = fixture();
  try {
    f.ui.renderInstagramTokenStatus({ ...result, expiryKind: 'none', expiresAt: '1970-01-01T00:00:00.000Z',
      dataAccessExpiresAt: null, reason: 'NO_EXPIRY_REPORTED' });
    assert.match(f.field('instagramTokenStatus').textContent, /Sem expiração por tempo informada pela Meta/);
    assert.doesNotMatch(f.field('instagramTokenStatus').textContent, /1970|60 dias|Expira em/);
    f.ui.renderInstagramTokenStatus({ ...result, expiryKind: 'unknown', expiresAt: null, reason: 'EXPIRY_UNAVAILABLE' });
    assert.match(f.field('instagramTokenStatus').textContent, /não informou uma data de expiração confirmada/);
    assert.doesNotMatch(f.field('instagramTokenStatus').textContent, /Expira em|60 dias/);
  } finally { f.close(); }
});

test('invalid token, expired data access and mismatched apps are explicit without displaying provider content', () => {
  const f = fixture();
  try {
    f.ui.renderInstagramTokenStatus({ ...result, isValid: false, reason: 'EXPIRED' });
    assert.equal(f.field('instagramTokenStatus').dataset.state, 'invalid');
    assert.match(f.field('instagramTokenStatus').textContent, /token expirou/);
    f.ui.renderInstagramTokenStatus({ ...result, isValid: false, reason: 'DATA_ACCESS_EXPIRED' });
    assert.match(f.field('instagramTokenStatus').textContent, /acesso aos dados expirou/);
    f.ui.renderInstagramTokenStatus({ ...result, availability: 'unavailable', isValid: null, reason: 'APP_MISMATCH',
      providerMessage: 'SYNTHETIC_PRIVATE_PROVIDER_DETAILS', access_token: 'SYNTHETIC_TOKEN' });
    assert.equal(f.field('instagramTokenStatus').dataset.state, 'unavailable');
    assert.match(f.field('instagramTokenStatus').textContent, /pertence a outro app/);
    assert.doesNotMatch(f.field('instagramTokenStatus').textContent, /Token válido|SYNTHETIC|Expira em/);
    f.ui.renderInstagramTokenStatus({ ...result, appId: '<img src=x onerror="bad()">', expiresAt: 'not-a-date' });
    assert.equal(f.field('instagramTokenStatus').querySelector('img'), null);
    assert.doesNotMatch(f.field('instagramTokenStatus').textContent, /onerror|not-a-date|App Meta/);
    f.ui.renderInstagramTokenStatus({ availability: 'unavailable', reason: 'constructor' });
    assert.match(f.field('instagramTokenStatus').textContent, /Não foi possível conferir/);
    assert.doesNotMatch(f.field('instagramTokenStatus').textContent, /function Object/);
  } finally { f.close(); }
});

test('diagnosis never renders an exception message or raw provider response', async () => {
  const f = fixture({ handler: async () => { throw new Error('SYNTHETIC_TOKEN https://provider.invalid/debug?secret=SYNTHETIC'); } });
  try {
    await f.ui.checkInstagramTokenStatus();
    assert.equal(f.field('instagramTokenStatus').dataset.state, 'unavailable');
    assert.match(f.field('instagramTokenStatus').textContent, /Não foi possível conferir/);
    assert.doesNotMatch(f.field('instagramTokenStatus').textContent, /SYNTHETIC|provider.invalid|secret=/);
    assert.equal(f.field('instagramTokenCheck').disabled, false);
  } finally { f.close(); }
});

test('access checks prevent diagnosis without integration permission or an authenticated admin view', async () => {
  const f = fixture({ allowed: false });
  try {
    assert.equal(f.field('instagramTokenCheck').hidden, true);
    assert.equal(f.field('instagramTokenCheck').disabled, true);
    await f.ui.checkInstagramTokenStatus();
    f.state.user.role = 'admin'; f.state.user.capabilities = [];
    f.ui.updateInstagramTokenStatusAccess(); await f.ui.checkInstagramTokenStatus();
    f.state.user.capabilities = ['integration.manage'];
    f.field('appShell').classList.add('hidden');
    f.ui.updateInstagramTokenStatusAccess(); await f.ui.checkInstagramTokenStatus();
    assert.equal(f.calls.length, 0);
  } finally { f.close(); }
});

test('a pending diagnosis cannot duplicate requests or restore old metadata after credentials change', async () => {
  let complete;
  const f = fixture({ handler: () => new Promise(resolve => { complete = resolve; }) });
  try {
    const pending = f.ui.checkInstagramTokenStatus();
    assert.equal(f.field('instagramTokenStatus').dataset.state, 'checking');
    assert.equal(f.field('instagramTokenCheck').disabled, true);
    await f.ui.checkInstagramTokenStatus(); assert.equal(f.calls.length, 1);
    f.ui.resetInstagramTokenStatus();
    complete(result); await pending;
    assert.equal(f.field('instagramTokenStatus').dataset.state, 'idle');
    assert.doesNotMatch(f.field('instagramTokenStatus').textContent, /Token válido|2030/);
    assert.equal(f.field('instagramTokenCheck').disabled, false);
  } finally { f.close(); }
});
