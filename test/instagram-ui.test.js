import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { createInstagram } from '../public/instagram.js';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const basePost = { id: 'post-1', name: 'Postagem revisada', status: 'DRAFT', imageUrl: 'https://media.example.com/immutable.jpg',
  caption: 'Atendimento próximo, com informações conferidas.', altText: 'Marca GATE.', isAiGenerated: false };
const hash = 'a'.repeat(64);
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture({ read = true, manage = true, ready = true, handler } = {}) {
  const dom = new JSDOM(html, { url: 'https://gate.example.com' }), document = dom.window.document, calls = [], notices = [];
  const state = { posts: [{ ...basePost }], preview: { ...basePost, hash, account: { id: '111', username: 'gate.synthetic' } }, ready };
  const api = async (path, options = {}) => {
    calls.push({ path, ...options });
    if (handler) { const override = await handler(path, options, state); if (override !== undefined) return override; }
    if (path === '/api/admin/instagram/posts' && !options.method) return { items: state.posts, readiness: { enabled: state.ready, ready: state.ready, missing: state.ready ? [] : ['INSTAGRAM_PUBLISHING_DISABLED'] } };
    if (path === '/api/admin/instagram/posts' && options.method === 'POST') { state.posts = [{ id: basePost.id, ...JSON.parse(options.body), status: 'DRAFT' }]; return { post: state.posts[0] }; }
    if (path.endsWith('/preview')) return { post: state.posts[0], preview: state.preview, readiness: { ready: state.ready, missing: state.ready ? [] : ['INSTAGRAM_PUBLISHING_DISABLED'] } };
    if (path.endsWith('/approve')) { state.posts[0].status = 'QUEUED'; return { post: state.posts[0] }; }
    if (path.endsWith('/cancel')) { state.posts[0].status = 'CANCELLED'; return { post: state.posts[0] }; }
    if (path.endsWith('/reconcile')) return { post: state.posts[0], confirmed: false, providerStatus: 'FINISHED' };
    if (path === '/api/admin/instagram/caption') return { caption: 'Texto sugerido sem oferta inventada.', altText: 'Descrição para revisar.' };
    throw new Error('UNEXPECTED_LOCAL_REQUEST');
  };
  const ui = createInstagram({ api, document, canRead: () => read, canManage: () => manage, toast: message => notices.push(message) });
  ui.updateAccess();
  const field = id => document.getElementById(id);
  const click = async selector => { document.querySelector(selector).click(); await settle(); };
  const submit = async id => { field(id).dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); await settle(); };
  const confirm = () => { field('instagramApproved').checked = true; field('instagramApproved').dispatchEvent(new dom.window.Event('change', { bubbles: true })); };
  return { dom, document, ui, field, calls, notices, state, click, submit, confirm, close: () => dom.window.close() };
}

test('Instagram UI hides unauthorized navigation and prevents read or write calls', async () => {
  const f = fixture({ read: false, manage: false });
  try {
    await f.ui.load(); await f.submit('instagramForm'); await f.click('#instagramSuggest');
    assert.equal(f.document.querySelector('[data-page="instagram"]').hidden, true);
    assert.ok([...f.document.querySelectorAll('[data-social-manage]')].every(node => node.hidden));
    assert.equal(f.calls.length, 0);
  } finally { f.close(); }
});

test('read-only Instagram UI lists content without approval or cancellation controls', async () => {
  const f = fixture({ manage: false });
  try {
    await f.ui.load(); assert.match(f.field('instagramList').textContent, /Postagem revisada/);
    assert.equal(f.document.querySelector('[data-social-preview],[data-social-cancel]'), null);
    await f.submit('instagramForm'); assert.equal(f.calls.filter(call => call.method).length, 0);
  } finally { f.close(); }
});

test('Instagram draft to exact preview, explicit review and scheduled approval uses the service contract', async () => {
  const f = fixture();
  try {
    f.field('instagramName').value = '  Calendário GATE  '; f.field('instagramImage').value = basePost.imageUrl;
    f.field('instagramCaption').value = '  Legenda conferida.  '; f.field('instagramAlt').value = 'Imagem azul.'; f.field('instagramAiImage').checked = true;
    await f.submit('instagramForm');
    assert.deepEqual(JSON.parse(f.calls.find(call => call.method === 'POST').body), { name: 'Calendário GATE', imageUrl: basePost.imageUrl,
      caption: 'Legenda conferida.', altText: 'Imagem azul.', isAiGenerated: true });
    assert.equal(f.calls.some(call => call.path.endsWith('/approve')), false);
    await f.click('[data-social-preview]'); assert.equal(f.field('instagramApprovalForm').hidden, false);
    assert.match(f.field('instagramPreview').textContent, /gate.synthetic/); assert.equal(f.field('instagramApprove').disabled, true);
    await f.submit('instagramApprovalForm'); assert.equal(f.calls.some(call => call.path.endsWith('/approve')), false);
    f.confirm(); f.field('instagramSchedule').value = '2030-01-01T12:30';
    await f.submit('instagramApprovalForm');
    const approval = f.calls.find(call => call.path.endsWith('/approve'));
    assert.deepEqual(JSON.parse(approval.body), { previewHash: hash, scheduledAt: new Date('2030-01-01T12:30').toISOString() });
    assert.equal(f.field('instagramApprovalForm').hidden, true); assert.match(f.field('instagramList').textContent, /Agendada/);
  } finally { f.close(); }
});

test('Instagram UI never enables approval of an unready preview, even with a checked box', async () => {
  const f = fixture({ ready: false });
  try {
    await f.ui.load(); await f.click('[data-social-preview]'); f.confirm();
    assert.equal(f.field('instagramApprove').disabled, true);
    await f.submit('instagramApprovalForm'); assert.equal(f.calls.some(call => call.path.endsWith('/approve')), false);
  } finally { f.close(); }
});

test('Instagram UI escapes hostile list, account and caption text and rejects executable image URLs', async () => {
  const f = fixture(), attack = '<img src=x onerror="window.bad=1">';
  try {
    f.state.posts[0].name = attack; f.state.posts[0].caption = attack; f.state.posts[0].id = 'post" onclick="bad';
    f.state.preview.caption = attack; f.state.preview.account.username = attack; f.state.preview.imageUrl = 'javascript:alert(1)';
    await f.ui.load(); assert.equal(f.field('instagramList').querySelector('img,[onerror],[onclick]'), null);
    await f.click('[data-social-preview]'); assert.equal(f.field('instagramPreview').querySelector('img,[onerror],[onclick]'), null);
    assert.ok(f.field('instagramPreview').textContent.includes(attack));
    assert.ok(f.calls.some(call => call.path.includes('post%22%20onclick%3D%22bad/preview'))); assert.equal(f.dom.window.bad, undefined);
  } finally { f.close(); }
});

test('Instagram suggestions stay editable drafts; cancellation and uncertain status never resend', async () => {
  const f = fixture();
  try {
    f.field('instagramTopic').value = 'Atendimento humano'; await f.click('#instagramSuggest');
    assert.equal(f.field('instagramCaption').value, 'Texto sugerido sem oferta inventada.');
    assert.equal(f.calls.some(call => call.path.endsWith('/approve') || call.path === '/api/admin/instagram/posts'), false);
    await f.ui.load(); await f.click('[data-social-cancel]'); assert.match(f.field('instagramList').textContent, /Cancelada/);
    f.state.posts[0].status = 'REVIEW'; await f.ui.load(); await f.click('[data-social-reconcile]');
    assert.equal(f.calls.filter(call => call.path.endsWith('/reconcile')).length, 1);
    assert.equal(f.calls.some(call => call.path.endsWith('/approve')), false);
    assert.equal(f.document.querySelector('[data-social-preview],[data-social-cancel]'), null);
  } finally { f.close(); }
});

test('Instagram API failures render as text and restore controls for an intentional retry', async () => {
  const attack = '<script>window.bad=1</script>';
  const f = fixture({ handler: async path => { if (path.endsWith('/preview')) throw new Error(attack); } });
  try {
    await f.ui.load(); await f.click('[data-social-preview]');
    assert.equal(f.field('instagramError').textContent, attack); assert.equal(f.field('instagramError').querySelector('script'), null);
    assert.equal(f.document.querySelector('[data-social-preview]').disabled, false);
    assert.equal(f.field('instagramApprove').disabled, true);
  } finally { f.close(); }
});
