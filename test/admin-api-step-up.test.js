import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import { createStepUp } from '../public/step-up.js';

const [html, source] = await Promise.all([
  readFile(new URL('../public/index.html', import.meta.url), 'utf8'),
  readFile(new URL('../public/app.js', import.meta.url), 'utf8')
]);
const clientSource = source.slice(source.indexOf('async function api('), source.indexOf('\nfunction toast('));
const settle = () => new Promise(resolve => setImmediate(resolve));
const response = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

function fixture() {
  const dom = new JSDOM(html, { url: 'https://gate.example.test', pretendToBeVisual: true });
  const document = dom.window.document;
  const dialog = document.getElementById('stepUpDialog');
  dialog.showModal = () => dialog.setAttribute('open', '');
  dialog.close = () => { dialog.removeAttribute('open'); dialog.dispatchEvent(new dom.window.Event('close')); };
  const trigger = document.createElement('button');
  trigger.textContent = 'Operação sintética'; document.body.append(trigger); trigger.focus();
  const ui = createStepUp({ document });
  const field = id => document.getElementById(id);
  const submit = () => field('stepUpForm').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  return { dom, document, dialog, trigger, ui, field, submit, close: () => { ui.destroy(); dom.window.close(); } };
}

function clientFixture(handler) {
  const f = fixture(), calls = [];
  let module;
  const fetch = async (path, options) => { calls.push({ path, ...options }); return handler(path, options, calls); };
  module = runInNewContext(`let stepUpAuthenticationPending = false; let stepUpSessionVersion = 0;\n${clientSource}\n({api,endSession(){stepUpSessionVersion += 1;stepUp.cancel();}})`, {
    fetch, stepUp: f.ui, FormData: f.dom.window.FormData, showLogin: () => module.endSession()
  });
  return { ...f, calls, api: module.api, endSession: module.endSession };
}

test('the API sends no authentication request before confirmation, then posts the exact capability and retries once', async () => {
  let attempts = 0;
  const f = clientFixture(async path => path === '/api/auth/step-up' ? response(200, { ok: true }) :
    ++attempts === 1 ? response(403, { code: 'STEP_UP_REQUIRED', capability: 'social.manage' }) : response(200, { queued: true }));
  try {
    const pending = f.api('/synthetic/approve', { method: 'POST', body: '{"scheduledAt":"2030-01-01T12:00:00Z"}' });
    await settle();
    assert.equal(f.dialog.open, true);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls.some(call => call.path === '/api/auth/step-up'), false);
    f.field('stepUpPassword').value = 'SYNTHETIC_CONFIRMED_PASSWORD'; f.submit();
    assert.equal(f.field('stepUpPassword').value, '');
    assert.equal((await pending).queued, true);
    assert.deepEqual(f.calls.map(call => call.path), ['/synthetic/approve', '/api/auth/step-up', '/synthetic/approve']);
    assert.deepEqual(JSON.parse(f.calls[1].body), { password: 'SYNTHETIC_CONFIRMED_PASSWORD', capability: 'social.manage' });
    assert.equal(f.calls[2].body, f.calls[0].body);
    assert.equal(f.calls[1].credentials, 'same-origin');
    assert.equal(f.field('stepUpPassword').value, '');
    assert.equal(f.dialog.open, false);
  } finally { f.close(); }
});

test('different capabilities cannot share a pending confirmation or password', async () => {
  let socialAttempts = 0;
  const f = clientFixture(async path => {
    if (path === '/api/auth/step-up') return response(200, { ok: true });
    if (path === '/synthetic/social' && ++socialAttempts > 1) return response(200, { ok: true });
    return response(403, { code: 'STEP_UP_REQUIRED', capability: path.endsWith('social') ? 'social.manage' : 'integration.manage' });
  });
  try {
    const first = f.api('/synthetic/social', { method: 'POST' }); await settle();
    await assert.rejects(f.api('/synthetic/integration', { method: 'PUT' }), { code: 'STEP_UP_BUSY' });
    assert.equal(f.calls.some(call => call.path === '/api/auth/step-up'), false);
    f.field('stepUpPassword').value = 'SYNTHETIC_SOCIAL_PASSWORD'; f.submit(); await first;
    const authentication = f.calls.filter(call => call.path === '/api/auth/step-up');
    assert.equal(authentication.length, 1);
    assert.equal(JSON.parse(authentication[0].body).capability, 'social.manage');
  } finally { f.close(); }
});

test('cancelling, an authentication error, or a second STEP_UP_REQUIRED never repeats the protected operation indefinitely', async () => {
  const cancelled = clientFixture(async () => response(403, { code: 'STEP_UP_REQUIRED', capability: 'social.manage' }));
  try {
    const pending = cancelled.api('/synthetic/approve', { method: 'POST' });
    const rejected = assert.rejects(pending, { code: 'STEP_UP_CANCELLED' }); await settle();
    cancelled.ui.cancel(); await rejected;
    assert.equal(cancelled.calls.length, 1);
  } finally { cancelled.close(); }
  for (const authStatus of [401, 200]) {
    const f = clientFixture(async path => path === '/api/auth/step-up' ? response(authStatus, { error: 'Synthetic authentication rejection' }) :
      response(403, { code: 'STEP_UP_REQUIRED', capability: 'social.manage', error: 'Synthetic protected operation' }));
    try {
      const pending = f.api('/synthetic/approve', { method: 'POST' });
      const rejected = assert.rejects(pending); await settle();
      f.field('stepUpPassword').value = 'SYNTHETIC_PASSWORD'; f.submit(); await rejected;
      assert.equal(f.calls.filter(call => call.path === '/api/auth/step-up').length, 1);
      assert.equal(f.calls.filter(call => call.path === '/synthetic/approve').length, authStatus === 200 ? 2 : 1);
      assert.equal(f.field('stepUpPassword').value, ''); assert.equal(f.dialog.open, false);
    } finally { f.close(); }
  }
});

test('logout during authentication clears the form and prevents a late response from resuming the protected operation', async () => {
  let authenticate;
  const f = clientFixture(async path => path === '/api/auth/step-up' ? new Promise(resolve => { authenticate = resolve; }) :
    response(403, { code: 'STEP_UP_REQUIRED', capability: 'social.manage' }));
  try {
    const pending = f.api('/synthetic/approve', { method: 'POST' });
    const rejected = assert.rejects(pending, /sessão foi encerrada/); await settle();
    f.field('stepUpPassword').value = 'SYNTHETIC_PASSWORD'; f.submit(); await settle();
    assert.equal(f.field('stepUpPassword').value, '');
    f.endSession(); authenticate(response(200, { ok: true })); await rejected;
    assert.equal(f.calls.filter(call => call.path === '/synthetic/approve').length, 1);
    assert.equal(f.field('stepUpPassword').value, ''); assert.equal(f.dialog.open, false);
  } finally { f.close(); }
});
