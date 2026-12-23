import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { bitPanelWatchTargets, classifyBitPanelWatchProjection, readBitPanelWatch, summarizeBitPanelWatch } from '../src/integrations/bitpanel-watch.js';

const secret = 'synthetic-session-private-value';
const config = {
  BITPANEL_WATCH_ADMIN_REPORT_ID: '11111111-1111-4111-8111-111111111111', BITPANEL_WATCH_ADMIN_PROTOCOL: '100000000000001',
  BITPANEL_WATCH_SELLER_REQUEST_ID: '22222222-2222-4222-8222-222222222222', BITPANEL_WATCH_SELLER_PROTOCOL: '100000000000002',
  BITPANEL_WATCH_SELLER_NAME: 'synthetic.reseller',
  BITPANEL_STORAGE_STATE: JSON.stringify({ cookies: [{ name: 'auth', value: secret, domain: 'bitpanel.vip', path: '/',
    expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }], origins: [] })
};
const checkedAt = '2026-01-02T12:00:00.000Z';
const targets = bitPanelWatchTargets(config);
const projection = (target, overrides = {}) => ({ url: target.url, navigation: ['/dashboard', '/lines', '/finance'],
  loginVisible: false, challengePresent: false, heading: target.heading,
  protocol: target.kind === 'api' ? null : `Protocolo: ${target.protocol}${target.kind === 'administration' ? ' · Outros' : ''}`,
  statusText: target.kind === 'api' ? 'Desativada' : 'Não Respondida', ...overrides });

function fixture({ redirect, goto, collect, dom = false, launchDelay = 0 } = {}) {
  let currentUrl;
  const calls = { urls: [], close: 0, projections: 0, launch: 0, contexts: [] };
  const page = {
    url: () => currentUrl,
    setDefaultTimeout: () => {}, waitForTimeout: ms => new Promise(resolve => setTimeout(resolve, ms)),
    goto: async (url, options) => {
      assert.equal(options.waitUntil, 'commit');calls.urls.push(url);currentUrl = redirect ?? url;
      if (goto) await goto(url);
    },
    evaluate: async (fn, arg) => {
      const target = targets.find(item => item.url === currentUrl);
      const nav = '<a href="/dashboard">Dashboard</a><a href="/lines">Listas</a><a href="/finance">Saldo</a>';
      const badge = 'inline-flex items-center rounded-md border';
      const content = target.kind === 'api'
        ? `<div class="min-w-0 flex-1 space-y-5"><div class="flex flex-wrap items-center gap-2"><div class="inline-flex items-center rounded-md border-transparent border-0">Novo</div><div class="${badge}">Desativada</div></div><div class="max-w-2xl space-y-2"><h1>API Revendedor</h1></div><input type="password" value="token-must-not-be-read"></div>`
        : `<div class="flex items-start border-b p-4"><div><div><h2 class="font-semibold">${target.heading}</h2><p class="text-muted-foreground text-xs">${projection(target).protocol}</p></div></div><div class="ml-auto flex flex-col items-end gap-1"><div></div><div>date</div><div class="${badge}">Não Respondida</div></div></div>`;
      const window = new JSDOM(`${nav}${content}<div data-message-body>API liberada; ${secret}<h2>Administração</h2></div>`,
        { url: currentUrl, runScripts: 'outside-only' }).window;
      window.HTMLElement.prototype.getClientRects = () => [{ width: 10, height: 10 }];
      for (const element of window.document.querySelectorAll('[data-message-body], [data-message-body] *'))
        Object.defineProperty(element, 'textContent', { get() { throw Error('MESSAGE_BODY_MUST_NOT_BE_READ'); } });
      for (const input of window.document.querySelectorAll('input'))
        Object.defineProperty(input, 'value', { get() { throw Error('TOKEN_MUST_NOT_BE_READ'); } });
      try { return window.eval(`(${fn.toString()})`) (arg); } finally { window.close(); }
    }
  };
  const browser = { newContext: async options => { calls.contexts.push(options);return { newPage: async () => page }; },
    close: async () => { calls.close++; } };
  const launch = async options => { calls.launch++;assert.equal(options.headless, true);
    if (launchDelay) await new Promise(resolve => setTimeout(resolve, launchDelay));return browser; };
  const collectProjection = async (_page, target) => { calls.projections++;return collect ? collect(target) : projection(target); };
  return { calls, options: { launch, now: () => checkedAt, ...(dom ? {} : { collectProjection }) } };
}

test('configured targets use only the fixed provider host and validated UUID routes', () => {
  assert.equal(targets[0].url, 'https://bitpanel.vip/api-access');
  assert.equal(new URL(targets[1].url).pathname, '/reports/report');
  assert.equal(new URL(targets[2].url).pathname, '/helps/help');
  for (const change of [
    { BITPANEL_WATCH_ADMIN_REPORT_ID: '../outside' }, { BITPANEL_WATCH_ADMIN_REPORT_ID: 'https://outside.test' },
    { BITPANEL_WATCH_ADMIN_PROTOCOL: 123 }, { BITPANEL_WATCH_SELLER_PROTOCOL: '1\n2' },
    { BITPANEL_WATCH_SELLER_NAME: '<script>' }, { BITPANEL_WATCH_SELLER_NAME: 'https://outside.test' }
  ]) assert.equal(bitPanelWatchTargets({ ...config, ...change }), null);
});

test('API disabled is distinct from a changed badge that remains unverified for financial use', () => {
  assert.deepEqual(classifyBitPanelWatchProjection(targets[0], projection(targets[0])),
    { kind: 'api', session: 'AUTHENTICATED', status: 'DISABLED' });
  for (const statusText of ['Ativada', 'Habilitada', 'Active'])
    assert.equal(classifyBitPanelWatchProjection(targets[0], projection(targets[0], { statusText })).status, 'API_ACCESS_CHANGED_UNVERIFIED');
  for (const statusText of ['', 'Carregando', 'API liberada na mensagem'])
    assert.equal(classifyBitPanelWatchProjection(targets[0], projection(targets[0], { statusText })).status, 'UNAVAILABLE');
});

test('ticket response needs exact header, protocol, route, protected navigation and status', () => {
  const target = targets[1];
  assert.equal(classifyBitPanelWatchProjection(target, projection(target)).status, 'UNANSWERED');
  assert.equal(classifyBitPanelWatchProjection(target, projection(target, { statusText: 'Respondida' })).status, 'REPLIED');
  assert.equal(classifyBitPanelWatchProjection(target, projection(target, { statusText: 'Encerrada' })).status, 'CLOSED');
  for (const change of [
    { protocol: 'Protocolo: 999' }, { heading: 'outro destinatário' }, { navigation: ['/dashboard', '/lines'] },
    { url: target.url + '&token=never-return' }, { url: 'https://outside.test/reports/report' },
    { statusText: 'Não Respondida; API liberada' }, { body: 'API liberada' }, { ownerVerified: true }
  ]) assert.equal(classifyBitPanelWatchProjection(target, projection(target, change)).status, 'UNAVAILABLE');
});

test('root/login redirects and hidden challenge presence require a human without interpreting messages', () => {
  for (const change of [{ url: 'https://bitpanel.vip/' }, { url: 'https://bitpanel.vip/login' },
    { loginVisible: true }, { challengePresent: true }])
    assert.equal(classifyBitPanelWatchProjection(targets[0], projection(targets[0], change)).session, 'REQUIRED');
});

test('aggregate requires all three independent authenticated pages and never treats a reply as API release', () => {
  const observations = targets.map(target => classifyBitPanelWatchProjection(target, projection(target)));
  assert.equal(summarizeBitPanelWatch(observations, checkedAt).status, 'API_DISABLED');
  observations[1] = { ...observations[1], status: 'REPLIED' };
  const replied = summarizeBitPanelWatch(observations, checkedAt);
  assert.equal(replied.status, 'REPLY_RECEIVED');assert.equal(replied.api.status, 'DISABLED');
  assert.equal('protocol' in replied.tickets[0], false);
  assert.equal(summarizeBitPanelWatch([observations[0], observations[1]], checkedAt).status, 'UNAVAILABLE');
  assert.equal(summarizeBitPanelWatch([observations[0], observations[1], observations[1]], checkedAt).status, 'UNAVAILABLE');
  observations[2] = { kind: 'seller', session: 'REQUIRED', status: 'UNAVAILABLE' };
  assert.equal(summarizeBitPanelWatch(observations, checkedAt).status, 'SESSION_REQUIRED');
});

test('real DOM collector reads only observed headers/badges and ignores body and API token inputs', async () => {
  const f = fixture({ dom: true });
  const result = await readBitPanelWatch(config, f.options);
  assert.equal(result.status, 'API_DISABLED');assert.equal(result.session, 'AUTHENTICATED');
  assert.equal(f.calls.close, 1);assert.equal(f.calls.urls.length, 3);
  assert.equal(JSON.stringify(result).includes(secret), false);
});

test('reader uses the stored server session and fixed routes, returns only enums, then closes its browser', async () => {
  const f = fixture();
  const result = await readBitPanelWatch(config, f.options);
  assert.equal(result.checkedAt, checkedAt);assert.equal(result.status, 'API_DISABLED');
  assert.deepEqual(f.calls.urls, targets.map(target => target.url));
  assert.equal(f.calls.close, 1);assert.equal(f.calls.contexts[0].storageState.cookies[0].value, secret);
  for (const value of [secret, config.BITPANEL_WATCH_ADMIN_PROTOCOL, config.BITPANEL_WATCH_SELLER_NAME])
    assert.equal(JSON.stringify(result).includes(value), false);
});

test('absent/invalid session and incomplete configuration do not launch a browser', async () => {
  for (const storage of ['', '{broken}', JSON.stringify({ cookies: [], origins: [] }), JSON.stringify({
    cookies: [{ domain: 'other.test', value: secret }], origins: [{ origin: 'https://other.test', localStorage: [{ value: secret }] }] })]) {
    const f = fixture();const result = await readBitPanelWatch({ ...config, BITPANEL_STORAGE_STATE: storage }, f.options);
    assert.equal(result.status, 'SESSION_REQUIRED');assert.equal(f.calls.launch, 0);
  }
  const f = fixture();assert.equal((await readBitPanelWatch({}, f.options)).status, 'UNAVAILABLE');assert.equal(f.calls.launch, 0);
});

test('auth redirect stops at the first page without a legacy list/login submission or more reads', async () => {
  const f = fixture({ redirect: 'https://bitpanel.vip/' });
  assert.equal((await readBitPanelWatch(config, f.options)).status, 'SESSION_REQUIRED');
  assert.equal(f.calls.urls.length, 1);assert.equal(f.calls.projections, 0);assert.equal(f.calls.close, 1);
});

test('provider errors are sanitized and close the browser without leaking error contents', async () => {
  const f = fixture({ goto: () => { throw Error(secret); } });
  const result = await readBitPanelWatch(config, f.options);
  assert.equal(result.status, 'UNAVAILABLE');assert.equal(f.calls.close, 1);assert.equal(JSON.stringify(result).includes(secret), false);
});

test('overall deadline closes a stalled navigation and returns sanitized unavailability', async () => {
  const f = fixture({ goto: () => new Promise(() => {}) });
  const started = Date.now();const result = await readBitPanelWatch(config, { ...f.options, timeoutMs: 250 });
  assert.equal(result.status, 'UNAVAILABLE');assert.equal(f.calls.close, 1);assert.ok(Date.now() - started < 1000);
});

test('a browser that appears after the deadline is closed without creating a context', async () => {
  const f = fixture({ launchDelay: 350 });
  assert.equal((await readBitPanelWatch(config, { ...f.options, timeoutMs: 250 })).status, 'UNAVAILABLE');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(f.calls.contexts.length, 0);assert.equal(f.calls.close, 1);
});

test('external cancellation closes a known browser and prevents subsequent reads', async () => {
  const controller = new AbortController();
  const f = fixture({ goto: () => { controller.abort();return new Promise(() => {}); } });
  const result = await readBitPanelWatch(config, { ...f.options, signal: controller.signal, timeoutMs: 1000 });
  assert.equal(result.status, 'UNAVAILABLE');assert.equal(f.calls.close, 1);assert.equal(f.calls.projections, 0);
});
