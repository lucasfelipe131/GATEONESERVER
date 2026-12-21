import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { createCampaigns } from '../public/campaigns.js';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const campaign = {
  id: 'c-1', name: 'Novidades Gate', status: 'DRAFT', templateName: 'novidades_gate',
  language: 'pt_BR', bodyParameters: ['{{nome}}', 'Novidade autorizada'], segment: 'active'
};
const ready = { enabled: true, ready: true, missing: [], templateStatus: 'APPROVED', templateCategory: 'MARKETING' };

function fixture({ canRead = true, canManage = true, readiness = ready, override = {}, handle, confirmed = true } = {}) {
  const dom = new JSDOM(html, { url: 'http://localhost' });
  const document = dom.window.document;
  const calls = [], confirmations = [], notices = [];
  const data = {
    campaign: { ...campaign, ...override },
    preview: {
      hash: 'exact-current-preview-hash', eligible: 2, excluded: 3,
      templateText: 'Olá {{1}}, {{2}}',
      samples: [{ name: 'Maria', phone: '•••• 1234', message: 'Olá Maria, Novidade autorizada' }],
      reasons: { NO_MARKETING_CONSENT: 2, PHONE_CHANGED: 1 }
    },
    readiness
  };
  const api = async (path, options = {}) => {
    calls.push({ path, ...options });
    if (handle) {
      const result = await handle(path, options, data);
      if (result !== undefined) return result;
    }
    if (path === '/api/admin/campaigns' && !options.method) return { campaigns: [data.campaign], readiness };
    if (path === '/api/admin/campaigns' && options.method === 'POST') return { campaign: data.campaign };
    if (path.endsWith('/preview')) return data;
    if (path.endsWith('/approve')) return { campaign: { ...data.campaign, status: 'QUEUED' } };
    if (path.endsWith('/cancel')) return { campaign: { ...data.campaign, status: 'CANCELLED' } };
    if (path.includes('/api/admin/customers?')) return { customers: [{ id: 'customer-1', name: 'Maria', whatsapp_e164: '+555599991234', consent_contact: true }] };
    if (path.endsWith('/marketing-consent')) return { consent: { granted: JSON.parse(options.body).granted } };
    throw new Error('UNEXPECTED_LOCAL_REQUEST');
  };
  const ui = createCampaigns({
    document, api, canRead: () => canRead, canManage: () => canManage,
    toast: (...args) => notices.push(args), now: () => Date.parse('2031-01-01T00:00:00Z'),
    confirm: (message) => { confirmations.push(message); return confirmed; }
  });
  const field = (id) => document.getElementById(id);
  const confirmPreview = () => {
    field('campaignApprovalConfirmed').checked = true;
    field('campaignApprovalConfirmed').dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  };
  return { ui, dom, document, calls, data, field, notices, confirmations, confirmPreview, close: () => dom.window.close() };
}

test('campaign UI hides navigation and avoids API calls without read capability', async () => {
  const t = fixture({ canRead: false, canManage: false });
  try {
    await t.ui.load();
    await t.ui.preview('c-1');
    await t.ui.createDraft();
    assert.equal(t.document.querySelector('[data-page="campaigns"]').hidden, true);
    assert.equal(t.calls.length, 0);
    assert.equal(t.field('campaignSave').disabled, true);
    assert.equal(t.field('campaignApprove').disabled, true);
    assert.ok([...t.document.querySelectorAll('[data-campaign-manage]')].every((node) => node.hidden));
  } finally { t.close(); }
});

test('campaign UI lets read-only users review campaigns without approving, cancelling or changing consent', async () => {
  const t = fixture({ canManage: false });
  try {
    await t.ui.load();
    await t.ui.preview('c-1');
    t.confirmPreview();
    await t.ui.approve();
    await t.ui.cancel('c-1');
    await t.ui.saveConsent();
    assert.equal(t.document.querySelector('[data-page="campaigns"]').hidden, false);
    assert.equal(t.field('campaignApprovalForm').hidden, true);
    assert.equal(t.field('campaignApprove').disabled, true);
    assert.equal(t.document.querySelector('[data-campaign-cancel]'), null);
    assert.equal(t.calls.filter((call) => call.method === 'POST').length, 0);
  } finally { t.close(); }
});

test('campaign UI blocks approval when publishing is disabled even with a checked confirmation', async () => {
  const t = fixture({ readiness: { ...ready, enabled: false, ready: false, missing: ['CAMPAIGNS_DISABLED'] } });
  try {
    await t.ui.load();
    await t.ui.preview('c-1');
    t.confirmPreview();
    await t.ui.approve();
    assert.match(t.field('campaignReadiness').textContent, /Envios de campanhas desativados/);
    assert.equal(t.field('campaignApprove').disabled, true);
    assert.equal(t.calls.some((call) => call.path.endsWith('/approve')), false);
    assert.match(t.field('campaignPreview').textContent, /2.*Elegíveis/s);
  } finally { t.close(); }
});

test('campaign UI escapes list, template, parameters, sample and API error content', async () => {
  const payload = '<img src=x onerror="window.attack=1">';
  const t = fixture({ override: { name: payload, id: 'c" onfocus="bad', bodyParameters: [payload] } });
  try {
    t.data.preview.templateText = payload;
    t.data.preview.samples = [{ name: payload, phone: '•••• 1234', message: payload }];
    await t.ui.load();
    assert.equal(t.field('campaignList').querySelector('img, [onerror], [onfocus]'), null);
    await t.ui.preview(t.data.campaign.id);
    assert.equal(t.field('campaignPreview').querySelector('img, [onerror]'), null);
    assert.ok(t.field('campaignPreview').textContent.includes(payload));
    assert.ok(t.calls.some((call) => call.path.includes('c%22%20onfocus%3D%22bad/preview')));
    assert.equal(t.dom.window.attack, undefined);
  } finally { t.close(); }
});

test('saving a campaign creates only a draft and preserves template parameter order', async () => {
  const t = fixture();
  try {
    t.field('campaignName').value = '  Campanha nova  ';
    t.field('campaignTemplate').value = 'novidades_gate';
    t.field('campaignParameters').value = '{{nome}}\nOferta aprovada';
    t.field('campaignSegment').value = 'expired';
    await t.ui.createDraft();
    const writes = t.calls.filter((call) => call.method === 'POST');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].path, '/api/admin/campaigns');
    assert.deepEqual(JSON.parse(writes[0].body), {
      name: 'Campanha nova', templateName: 'novidades_gate', language: 'pt_BR',
      bodyParameters: ['{{nome}}', 'Oferta aprovada'], segment: 'expired'
    });
    assert.equal(t.field('campaignApprove').disabled, true);
    assert.match(t.notices.at(-1)[0], /Nenhuma mensagem foi enviada/);
  } finally { t.close(); }
});

test('campaign UI requires a current content preview and explicit confirmation before queueing', async () => {
  const t = fixture();
  try {
    await t.ui.approve();
    assert.equal(t.calls.length, 0);
    await t.ui.preview('c-1');
    await t.ui.approve();
    assert.equal(t.calls.some((call) => call.path.endsWith('/approve')), false);
    assert.equal(t.field('campaignApprove').disabled, true);
    t.confirmPreview();
    assert.equal(t.field('campaignApprove').disabled, false);
    await t.ui.approve();
    const approval = t.calls.find((call) => call.path.endsWith('/approve'));
    assert.deepEqual(JSON.parse(approval.body), { previewHash: 'exact-current-preview-hash' });
    assert.equal(t.confirmations.length, 1);
    assert.match(t.confirmations[0], /2 cliente/);
    assert.equal(t.field('campaignApprove').disabled, true);
    assert.equal(t.field('campaignApprovalForm').hidden, true);
  } finally { t.close(); }
});

test('campaign UI refuses approval without the provider template text and when a requirement is missing', async () => {
  const t = fixture();
  try {
    t.data.preview.templateText = '';
    await t.ui.preview('c-1');
    t.confirmPreview();
    assert.equal(t.field('campaignApprove').disabled, true);
    t.data.preview.templateText = 'Olá {{1}}';
    t.data.readiness = { ...ready, missing: ['MISSING_CREDENTIALS'] };
    await t.ui.preview('c-1');
    t.confirmPreview();
    assert.equal(t.field('campaignApprove').disabled, true);
    await t.ui.approve();
    assert.equal(t.calls.some((call) => call.path.endsWith('/approve')), false);
  } finally { t.close(); }
});

test('campaign UI sends the chosen local schedule as ISO and asks for renewed confirmation after a schedule change', async () => {
  const t = fixture();
  try {
    await t.ui.preview('c-1');
    t.confirmPreview();
    t.field('campaignSchedule').value = '2031-01-02T12:30';
    t.field('campaignSchedule').dispatchEvent(new t.dom.window.Event('input', { bubbles: true }));
    assert.equal(t.field('campaignApprove').disabled, true);
    t.confirmPreview();
    await t.ui.approve();
    const body = JSON.parse(t.calls.find((call) => call.path.endsWith('/approve')).body);
    assert.equal(body.scheduledAt, new Date('2031-01-02T12:30').toISOString());
    assert.equal(body.previewHash, 'exact-current-preview-hash');
  } finally { t.close(); }
});

test('editing the draft or refreshing campaigns invalidates the previous approval preview', async () => {
  const t = fixture();
  try {
    await t.ui.preview('c-1');
    t.confirmPreview();
    t.field('campaignName').value = 'Outro rascunho';
    t.field('campaignName').dispatchEvent(new t.dom.window.Event('input', { bubbles: true }));
    await t.ui.approve();
    assert.equal(t.calls.some((call) => call.path.endsWith('/approve')), false);
    assert.equal(t.field('campaignApprovalForm').hidden, true);
    await t.ui.preview('c-1');
    t.confirmPreview();
    await t.ui.load();
    assert.equal(t.field('campaignApprove').disabled, true);
  } finally { t.close(); }
});

test('campaign UI clears stale preview on API failure and restores controls without rendering HTML from the error', async () => {
  let fail = false;
  const payload = '<img src=x onerror=bad>';
  const t = fixture({ handle: async (path) => { if (fail && path.endsWith('/preview')) throw new Error(payload); } });
  try {
    await t.ui.preview('c-1');
    t.confirmPreview();
    fail = true;
    await t.ui.preview('c-1');
    assert.equal(t.field('campaignApprove').disabled, true);
    assert.equal(t.field('campaignApprovalForm').hidden, true);
    assert.equal(t.field('campaignError').textContent, payload);
    assert.equal(t.field('campaignError').querySelector('img'), null);
    assert.equal(t.field('campaignRefresh').disabled, false);
    assert.match(t.field('campaignPreview').textContent, /Não foi possível gerar/);
    await t.ui.approve();
    assert.equal(t.calls.some((call) => call.path.endsWith('/approve')), false);
  } finally { t.close(); }
});

test('marketing consent requires a selected customer and explicit evidence instead of billing consent', async () => {
  const t = fixture();
  try {
    await t.ui.searchCustomers();
    t.field('campaignCustomer').value = 'customer-1';
    await t.ui.saveConsent();
    assert.equal(t.calls.some((call) => call.path.endsWith('/marketing-consent')), false);
    assert.match(t.field('campaignError').textContent, /origem e a evidência/);
    await t.ui.preview('c-1');
    t.confirmPreview();
    t.field('campaignConsentSource').value = 'Conversa WhatsApp, mensagem recebida';
    t.field('campaignConsentEvidence').value = 'Cliente pediu para receber ofertas do GATE.';
    await t.ui.saveConsent();
    const call = t.calls.find((item) => item.path.endsWith('/marketing-consent'));
    assert.equal(call.path, '/api/admin/customers/customer-1/marketing-consent');
    assert.deepEqual(JSON.parse(call.body), {
      granted: true, source: 'Conversa WhatsApp, mensagem recebida',
      evidence: 'Cliente pediu para receber ofertas do GATE.'
    });
    assert.equal(t.field('campaignApprove').disabled, true);
    assert.match(t.field('campaignConsentResult').textContent, /telefone atual/);
    assert.match(t.field('campaignCustomer').textContent, /•••• 1234/);
    assert.doesNotMatch(t.field('campaignCustomer').textContent, /555599991234/);
  } finally { t.close(); }
});

test('campaign UI supports revocation and never queues campaigns after a declined confirmation', async () => {
  const t = fixture({ confirmed: false });
  try {
    await t.ui.preview('c-1');
    t.confirmPreview();
    await t.ui.approve();
    await t.ui.cancel('c-1');
    assert.equal(t.calls.some((call) => call.path.endsWith('/approve') || call.path.endsWith('/cancel')), false);
    await t.ui.searchCustomers();
    t.field('campaignCustomer').value = 'customer-1';
    t.field('campaignConsentAction').value = 'revoke';
    t.field('campaignConsentAction').dispatchEvent(new t.dom.window.Event('change', { bubbles: true }));
    assert.equal(t.field('campaignConsentEvidence').required, false);
    assert.match(t.field('campaignConsentSave').textContent, /Revogar/);
    await t.ui.saveConsent();
    const body = JSON.parse(t.calls.find((call) => call.path.endsWith('/marketing-consent')).body);
    assert.equal(body.granted, false);
    assert.ok(body.source && body.evidence);
    assert.match(t.field('campaignConsentResult').textContent, /revogada/);
  } finally { t.close(); }
});

test('campaign UI prevents duplicate approval while a request is pending', async () => {
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  const t = fixture({ handle: async (path) => {
    if (path.endsWith('/approve')) { await waiting; return { campaign: { ...campaign, status: 'QUEUED' } }; }
  } });
  try {
    await t.ui.preview('c-1');
    t.confirmPreview();
    const first = t.ui.approve();
    await new Promise((resolve) => setImmediate(resolve));
    await t.ui.approve();
    assert.equal(t.calls.filter((call) => call.path.endsWith('/approve')).length, 1);
    assert.equal(t.field('campaignApprove').disabled, true);
    release();
    await first;
  } finally { release(); t.close(); }
});

test('an uncertain approval response requires refresh instead of repeating the old approval', async () => {
  const t = fixture({ handle: async (path) => {
    if (path.endsWith('/approve')) throw new Error('Resposta indisponível');
  } });
  try {
    await t.ui.preview('c-1');
    t.confirmPreview();
    await t.ui.approve();
    assert.match(t.field('campaignPreview').textContent, /aprovação não foi confirmada/);
    assert.equal(t.field('campaignApprove').disabled, true);
    await t.ui.approve();
    assert.equal(t.calls.filter((call) => call.path.endsWith('/approve')).length, 1);
  } finally { t.close(); }
});
