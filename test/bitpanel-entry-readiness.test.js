import test from 'node:test';
import assert from 'node:assert/strict';
import { BITPANEL_LOGIN_SELECTORS, openBitPanelSession, testBitPanelConnection } from '../src/integrations/bitpanel.js';

const origin = 'https://bitpanel.vip';
const config = { BITPANEL_BASE_URL: origin, BITPANEL_LOGIN_URL: `${origin}/login`,
  BITPANEL_STORAGE_STATE: 'synthetic-session-only', BITPANEL_USERNAME: 'synthetic-user', BITPANEL_PASSWORD: 'synthetic-password' };

function fixture({ route = '/', challenge = true, disabled = true, hydrationFails = false, delayedRoot = false } = {}) {
  let current = `${origin}${route}`;
  const calls = { navigation: [], fieldActions: 0, valueReads: 0, readiness: 0, challengePresence: 0 };
  const loginVisible = () => ['/', '/login'].includes(new URL(current).pathname);
  const field = selector => ({
    isVisible: async () => loginVisible(),
    isEnabled: async () => !disabled,
    fill: async () => { calls.fieldActions++;assert.fail('human authentication must precede any credential entry'); },
    click: async () => { calls.fieldActions++;assert.fail('human authentication must precede submit'); },
    inputValue: async () => { calls.valueReads++;assert.fail('no challenge or credential value may be inspected'); },
    waitFor: async ({ timeout }) => {
      calls.readiness++;assert.ok(timeout <= 5_000);
      if (hydrationFails) throw Error('synthetic DOM readiness timeout');
    }
  });
  const page = {
    url: () => current,
    goto: async (url, options) => {
      calls.navigation.push({ url, ...options });
      if (options.waitUntil === 'domcontentloaded') throw Object.assign(Error('synthetic stalled DOMContentLoaded'), { name: 'TimeoutError' });
      assert.equal(options.waitUntil, 'commit');assert.ok(options.timeout <= 10_000);
      current = `${origin}${route}`;
    },
    locator: selector => {
      if (selector.includes("input[name='cf-turnstile-response']")) return { count: async () => {
        calls.challengePresence++;return challenge ? 1 : 0;
      } };
      if (Object.values(BITPANEL_LOGIN_SELECTORS).includes(selector)) return {
        count: async () => loginVisible() ? 1 : 0,
        nth: () => field(selector), first: () => field(selector)
      };
      if (selector === 'table tbody') return { waitFor: async () => {
        if (delayedRoot) { current = `${origin}/`;throw Error('synthetic delayed root login'); }
        if (new URL(current).pathname !== '/list') throw Error('synthetic table absent');
      } };
      if (selector === 'table thead th') return {
        first: () => ({ waitFor: async () => {} }),
        allInnerTexts: async () => ['ID', 'Proprietário', 'Usuário']
      };
      assert.fail(`unexpected selector ${selector}`);
    },
    waitForLoadState: async () => assert.fail('usable DOM must not depend on full load or network-idle')
  };
  return { page, calls };
}

test('saved-session entry detects the real root login without waiting for stalled DOMContentLoaded or entering credentials', async () => {
  const { page, calls } = fixture();
  await assert.rejects(openBitPanelSession(page, config), { code: 'BITPANEL_READ_REAUTH_REQUIRED' });
  assert.equal(calls.navigation.length, 1);
  assert.equal(calls.navigation[0].url, `${origin}/list`);
  assert.equal(calls.navigation[0].waitUntil, 'commit');
  assert.equal(calls.readiness, 1);
  assert.equal(calls.fieldActions, 0);assert.equal(calls.valueReads, 0);
});

test('credential-only entry also leaves the root login and Turnstile with the human', async () => {
  const { page, calls } = fixture();
  await assert.rejects(openBitPanelSession(page, config, { storedSession: false }), { code: 'BITPANEL_READ_REAUTH_REQUIRED' });
  assert.equal(calls.navigation[0].url, `${origin}/login`);
  assert.equal(calls.fieldActions, 0);assert.equal(calls.valueReads, 0);
});

test('an invisible challenge control prevents any fill or click on the legacy login route', async () => {
  const { page, calls } = fixture({ route: '/login', challenge: true, disabled: false });
  await assert.rejects(openBitPanelSession(page, config, { storedSession: false }), { code: 'BITPANEL_READ_REAUTH_REQUIRED' });
  assert.equal(calls.challengePresence, 1);
  assert.equal(calls.fieldActions, 0);assert.equal(calls.valueReads, 0);
});

test('a disabled login submit without a challenge control still requires human authentication before credential entry', async () => {
  const { page, calls } = fixture({ route: '/login', challenge: false, disabled: true });
  await assert.rejects(openBitPanelSession(page, config, { storedSession: false }), { code: 'BITPANEL_READ_REAUTH_REQUIRED' });
  assert.equal(calls.fieldActions, 0);assert.equal(calls.valueReads, 0);
});

test('a protected legacy session is checked by table readiness after commit and never falls back to login', async () => {
  const { page, calls } = fixture({ route: '/list', challenge: false, disabled: false });
  await openBitPanelSession(page, config);
  assert.equal(calls.navigation.length, 1);assert.equal(calls.navigation[0].waitUntil, 'commit');
  assert.equal(calls.fieldActions, 0);assert.equal(calls.valueReads, 0);
  assert.equal(calls.challengePresence, 0);
});

test('a root readiness timeout becomes a specific reauthentication result without leaking raw errors', async () => {
  const { page, calls } = fixture({ hydrationFails: true });
  await assert.rejects(openBitPanelSession(page, config), error => {
    assert.equal(error.code, 'BITPANEL_READ_REAUTH_REQUIRED');
    assert.doesNotMatch(error.message, /synthetic|timeout/i);return true;
  });
  assert.equal(calls.fieldActions, 0);
});

test('a root login that appears during table readiness cannot trigger a second navigation or credential fallback', async () => {
  const { page, calls } = fixture({ route: '/list', delayedRoot: true });
  await assert.rejects(openBitPanelSession(page, config), { code: 'BITPANEL_READ_REAUTH_REQUIRED' });
  assert.equal(calls.navigation.length, 1);assert.equal(calls.readiness, 1);
  assert.equal(calls.fieldActions, 0);assert.equal(calls.valueReads, 0);
});

test('connection checks distinguish the root login from a usable protected table without reading customer content', async () => {
  const denied = fixture();
  await assert.rejects(testBitPanelConnection(config, { withSession: async (_config, task) => task(denied.page) }),
    { code: 'BITPANEL_READ_REAUTH_REQUIRED' });
  const protectedPage = fixture({ route: '/list', challenge: false, disabled: false });
  assert.equal((await testBitPanelConnection(config, { withSession: async (_config, task) => task(protectedPage.page) })).ok, true);
  assert.equal(protectedPage.calls.fieldActions, 0);assert.equal(protectedPage.calls.valueReads, 0);
});
