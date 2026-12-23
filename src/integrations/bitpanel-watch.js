import { chromium } from 'playwright';

const ORIGIN = 'https://bitpanel.vip';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PROTOCOL = /^\d{1,30}$/;
const KINDS = ['api', 'administration', 'seller'];
const CHALLENGES = "input[name='cf-turnstile-response'],input[name='g-recaptcha-response'],iframe[src*='challenges.cloudflare.com'],iframe[src*='recaptcha'],[data-sitekey]";
const normalize = value => typeof value === 'string'
  ? value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase() : '';
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const plain = (value, max = 150) => typeof value === 'string' && value.length > 0 && value.trim() === value &&
  value.length <= max && !/[\x00-\x1f<>]|https?:\/\//i.test(value);
const unavailable = kind => ({ kind, session: 'UNAVAILABLE', status: 'UNAVAILABLE' });

/** Target identifiers come from server configuration, never from a request or model. */
export function bitPanelWatchTargets(config = {}) {
  const adminId = config.BITPANEL_WATCH_ADMIN_REPORT_ID, sellerId = config.BITPANEL_WATCH_SELLER_REQUEST_ID;
  const adminProtocol = config.BITPANEL_WATCH_ADMIN_PROTOCOL, sellerProtocol = config.BITPANEL_WATCH_SELLER_PROTOCOL;
  const sellerName = config.BITPANEL_WATCH_SELLER_NAME;
  if (typeof adminId !== 'string' || typeof sellerId !== 'string' ||
      typeof adminProtocol !== 'string' || typeof sellerProtocol !== 'string' ||
      !UUID.test(adminId) || !UUID.test(sellerId) || !PROTOCOL.test(adminProtocol) ||
      !PROTOCOL.test(sellerProtocol) || !plain(sellerName, 120)) return null;
  return Object.freeze([
    Object.freeze({ kind: 'api', url: `${ORIGIN}/api-access`, heading: 'API Revendedor', protocol: null }),
    Object.freeze({ kind: 'administration', url: `${ORIGIN}/reports/report?id=${adminId.toLowerCase()}`,
      heading: 'Administração', protocol: adminProtocol }),
    Object.freeze({ kind: 'seller', url: `${ORIGIN}/helps/help?id=${sellerId.toLowerCase()}`,
      heading: sellerName, protocol: sellerProtocol })
  ]);
}

function sourceState(url, target) {
  let current;
  try { current = new URL(url); } catch { return 'UNAVAILABLE'; }
  if (current.origin !== ORIGIN || current.username || current.password) return 'UNAVAILABLE';
  if (current.pathname === '/' || /^\/login(?:\/|$)/i.test(current.pathname)) return 'REQUIRED';
  return current.href === target.url ? 'EXPECTED' : 'UNAVAILABLE';
}

/** This projection deliberately has no message body, credential or arbitrary URL fields. */
export function classifyBitPanelWatchProjection(target, projection) {
  const empty = unavailable(target?.kind);
  if (!target || !KINDS.includes(target.kind) || !record(projection)) return empty;
  const keys = ['url', 'navigation', 'loginVisible', 'challengePresent', 'heading', 'protocol', 'statusText'];
  if (Object.keys(projection).some(key => !keys.includes(key)) || keys.some(key => !Object.hasOwn(projection, key))) return empty;
  const route = sourceState(projection.url, target);
  if (route === 'UNAVAILABLE') return empty;
  if (route === 'REQUIRED' || projection.loginVisible === true || projection.challengePresent === true)
    return { kind: target.kind, session: 'REQUIRED', status: 'UNAVAILABLE' };
  if (projection.loginVisible !== false || projection.challengePresent !== false ||
      !Array.isArray(projection.navigation) || projection.navigation.length > 3 ||
      !['/dashboard', '/lines', '/finance'].every(path => projection.navigation.includes(path)) ||
      projection.navigation.some(path => !['/dashboard', '/lines', '/finance'].includes(path)) ||
      normalize(projection.heading) !== normalize(target.heading) || !plain(projection.statusText, 80)) return empty;
  const status = normalize(projection.statusText);
  if (target.kind === 'api') {
    if (projection.protocol !== null) return empty;
    if (status === 'desativada') return { kind: target.kind, session: 'AUTHENTICATED', status: 'DISABLED' };
    // A changed badge is a signal to inspect the official page/docs, never proof
    // of operational API access and never permission to provision or renew.
    if (['ativada', 'ativa', 'habilitada', 'enabled', 'active'].includes(status))
      return { kind: target.kind, session: 'AUTHENTICATED', status: 'API_ACCESS_CHANGED_UNVERIFIED' };
    return empty;
  }
  if (typeof projection.protocol !== 'string') return empty;
  const expected = `protocolo: ${target.protocol}`;
  const protocol = normalize(projection.protocol);
  if (protocol !== expected && !(target.kind === 'administration' && protocol === `${expected} · outros`)) return empty;
  const ticket = { 'nao respondida': 'UNANSWERED', respondida: 'REPLIED', finalizada: 'CLOSED', encerrada: 'CLOSED' }[status];
  return ticket ? { kind: target.kind, session: 'AUTHENTICATED', status: ticket } : empty;
}

export function summarizeBitPanelWatch(observations = [], checkedAt = new Date().toISOString()) {
  const defaults = { checkedAt, status: 'UNAVAILABLE', session: 'UNAVAILABLE', api: { status: 'UNAVAILABLE' },
    tickets: [{ kind: 'administration', status: 'UNAVAILABLE' }, { kind: 'seller', status: 'UNAVAILABLE' }] };
  if (!Array.isArray(observations) || observations.length !== 3 ||
      !KINDS.every(kind => observations.filter(item => item?.kind === kind).length === 1)) return defaults;
  if (observations.some(item => item.session === 'REQUIRED')) return { ...defaults, status: 'SESSION_REQUIRED', session: 'REQUIRED' };
  if (!observations.every(item => item.session === 'AUTHENTICATED')) return defaults;
  const api = observations.find(item => item.kind === 'api');
  const tickets = ['administration', 'seller'].map(kind => ({ kind, status: observations.find(item => item.kind === kind).status }));
  if (!['DISABLED', 'API_ACCESS_CHANGED_UNVERIFIED'].includes(api.status) ||
      tickets.some(item => !['UNANSWERED', 'REPLIED', 'CLOSED'].includes(item.status))) return defaults;
  const status = api.status === 'API_ACCESS_CHANGED_UNVERIFIED' ? api.status
    : tickets.some(item => item.status === 'REPLIED') ? 'REPLY_RECEIVED' : 'API_DISABLED';
  return { checkedAt, status, session: 'AUTHENTICATED', api: { status: api.status }, tickets };
}

function ownStorageState(serialized) {
  if (typeof serialized !== 'string' || serialized.length < 10 || serialized.length > 2_000_000) return null;
  try {
    const state = JSON.parse(serialized);
    if (!record(state) || !Array.isArray(state.cookies) || !Array.isArray(state.origins)) return null;
    const cookies = state.cookies.filter(cookie => record(cookie) &&
      ['bitpanel.vip', '.bitpanel.vip', 'www.bitpanel.vip', '.www.bitpanel.vip'].includes(cookie.domain));
    const origins = state.origins.filter(origin => record(origin) && origin.origin === ORIGIN);
    if (!cookies.some(cookie => typeof cookie.value === 'string' && cookie.value.length) &&
        !origins.some(origin => Array.isArray(origin.localStorage) && origin.localStorage.some(entry =>
          typeof entry.value === 'string' && entry.value.length))) return null;
    return { cookies, origins };
  } catch { return null; }
}

/** Inspect only the observed header/sidebar metadata. No message content,
 * customer table, token input, screenshot or storage value is read here. */
async function collectDOMProjection(page, target) {
  return page.evaluate(({ kind, expectedHeading, challenges }) => {
    const visible = element => !!element && element.getClientRects().length > 0 &&
      getComputedStyle(element).visibility !== 'hidden' && getComputedStyle(element).display !== 'none';
    const anyVisible = selector => [...document.querySelectorAll(selector)].some(visible);
    const navigation = ['/dashboard', '/lines', '/finance'].filter(path =>
      [...document.querySelectorAll(`a[href="${path}"],a[href="${location.origin}${path}"]`)].some(visible));
    const loginVisible = anyVisible("input[name='username'],input[name='email'],input[autocomplete='username']") &&
      anyVisible("input[type='password'],input[autocomplete='current-password']");
    const result = { url: location.href, navigation, loginVisible, challengePresent: !!document.querySelector(challenges),
      heading: null, protocol: null, statusText: null };
    const headings = [...document.querySelectorAll(kind === 'api'
      ? 'div.min-w-0.flex-1.space-y-5 > div.max-w-2xl.space-y-2 > h1'
      : 'div.flex.items-start.border-b.p-4 > div h2.font-semibold')]
      .filter(element => visible(element) && element.textContent.trim() === expectedHeading);
    if (headings.length !== 1) return result;
    const heading = headings[0];result.heading = heading.textContent.trim();
    if (kind === 'api') {
      const section = heading.parentElement?.parentElement, badges = section?.children[0];
      if (!section?.matches('div.min-w-0.flex-1.space-y-5') || !badges?.matches('div.flex.flex-wrap.items-center.gap-2')) return result;
      const labels = [...badges.querySelectorAll(':scope > div.inline-flex.items-center.rounded-md')].filter(visible);
      if (labels.length === 2 && labels[0].textContent.trim().toLowerCase() === 'novo' && labels[1].matches('div.border'))
        result.statusText = labels[1].textContent.trim();
      return result;
    }
    const title = heading.parentElement, header = title?.parentElement?.parentElement;
    if (!header?.matches('div.flex.items-start.border-b.p-4') || header.children.length !== 2) return result;
    const protocol = [...title.querySelectorAll(':scope > p.text-muted-foreground.text-xs')].filter(visible);
    const right = header.children[1];
    if (!right?.matches('div.ml-auto.flex.flex-col.items-end.gap-1')) return result;
    const badges = [...right.querySelectorAll('div.inline-flex.items-center.rounded-md.border')].filter(visible);
    if (protocol.length === 1 && badges.length === 1) {
      result.protocol = protocol[0].textContent.trim();result.statusText = badges[0].textContent.trim();
    }
    return result;
  }, { kind: target.kind, expectedHeading: target.heading, challenges: CHALLENGES });
}

/** Dedicated read-only browser: deliberately does not call the legacy /list
 * opener and never fills/submits credentials or interacts with a CAPTCHA. */
export async function readBitPanelWatch(config = {}, { timeoutMs = 30_000, launch = options => chromium.launch(options),
  now = () => new Date(), collectProjection = collectDOMProjection, signal } = {}) {
  let instant;
  try { instant = new Date(now()).toISOString(); } catch { instant = new Date().toISOString(); }
  const defaults = summarizeBitPanelWatch([], instant), targets = bitPanelWatchTargets(config);
  if (!targets) return defaults;
  const storageState = ownStorageState(config.BITPANEL_STORAGE_STATE);
  if (!storageState) return { ...defaults, status: 'SESSION_REQUIRED', session: 'REQUIRED' };
  const total = Number.isFinite(timeoutMs) ? Math.max(250, Math.min(60_000, timeoutMs)) : 30_000;
  const cleanupBudget = Math.min(2_000, Math.floor(total / 5));
  const deadline = Date.now() + total - cleanupBudget;
  let browser, closing, stopped = false, timer, cancel;
  const canceled = new Promise(resolve => { cancel = resolve; });
  const stop = () => {
    stopped = true;cancel(defaults);
    if (browser && !closing) closing = Promise.resolve().then(() => browser.close()).catch(() => {});
  };
  const budget = maximum => {
    if (stopped || signal?.aborted || Date.now() >= deadline) throw Error('BITPANEL_WATCH_STOPPED');
    return Math.max(1, Math.min(maximum, deadline - Date.now()));
  };
  signal?.addEventListener('abort', stop, { once: true });
  const task = async () => {
    const created = await launch({ headless: true, timeout: budget(10_000), args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    browser = created;
    if (stopped || signal?.aborted) { stop();throw Error('BITPANEL_WATCH_STOPPED'); }
    const context = await browser.newContext({ locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', storageState });
    budget(1);const page = await context.newPage();
    const observations = [];
    for (const target of targets) {
      budget(1);
      await page.goto(target.url, { waitUntil: 'commit', timeout: budget(10_000) });
      let observation = unavailable(target.kind);
      const pageDeadline = Math.min(deadline, Date.now() + 7_000);
      do {
        budget(1);const route = sourceState(page.url(), target);
        if (route === 'REQUIRED') { observation = { kind: target.kind, session: 'REQUIRED', status: 'UNAVAILABLE' };break; }
        if (route === 'UNAVAILABLE') break;
        page.setDefaultTimeout?.(budget(2_000));
        observation = classifyBitPanelWatchProjection(target, await collectProjection(page, target));
        budget(1);
        if (observation.session !== 'UNAVAILABLE' || Date.now() >= pageDeadline) break;
        await page.waitForTimeout(Math.min(200, pageDeadline - Date.now(), budget(200)));
      } while (Date.now() < pageDeadline);
      observations.push(observation);
      if (observation.session === 'REQUIRED') return { ...defaults, status: 'SESSION_REQUIRED', session: 'REQUIRED' };
    }
    return summarizeBitPanelWatch(observations, instant);
  };
  try {
    return await Promise.race([task(), canceled, new Promise(resolve => {
      timer = setTimeout(() => { stop();resolve(defaults); }, Math.max(1, deadline - Date.now()));
    })]);
  } catch { return defaults; }
  finally {
    clearTimeout(timer);signal?.removeEventListener('abort', stop);stop();
    if (closing) { let closeTimer;await Promise.race([closing, new Promise(resolve => { closeTimer = setTimeout(resolve, cleanupBudget); })]);clearTimeout(closeTimer); }
  }
}
