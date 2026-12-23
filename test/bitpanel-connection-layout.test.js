import test from 'node:test';
import assert from 'node:assert/strict';
import { openBitPanelSession, testBitPanelConnection } from '../src/integrations/bitpanel.js';

const origin = 'https://bitpanel.vip';
const config = { BITPANEL_BASE_URL: origin, BITPANEL_LOGIN_URL: `${origin}/login`,
  BITPANEL_STORAGE_STATE: 'synthetic-session-only' };

function fixture({ redirect, headers = ['ID', 'Proprietário', 'Usuário'], delayedRedirect } = {}) {
  let url = `${origin}/list`;
  const calls = { navigations: [], networkWaits: 0, headerWaits: 0, headerReads: 0, fieldReads: 0, rowReads: 0 };
  const page = {
    url: () => url,
    goto: async target => { calls.navigations.push(target); url = redirect || target; },
    waitForLoadState: async () => { calls.networkWaits++; throw Error('synthetic ongoing background traffic'); },
    locator: selector => {
      if (selector === 'table thead th') return {
        first: () => ({ waitFor: async () => { calls.headerWaits++; } }),
        allInnerTexts: async () => { calls.headerReads++; return headers; }
      };
      if (selector === 'table tbody') return { waitFor: async () => {
        if (delayedRedirect) { url = delayedRedirect; throw Error('synthetic delayed route'); }
      } };
      if (selector.includes('input') || selector.includes('button')) {
        calls.fieldReads++;
        return { count: async () => 0 };
      }
      calls.rowReads++;
      assert.fail(`Unexpected private data selector: ${selector}`);
    }
  };
  return { page, calls };
}

test('legacy connection checks real structural headers without waiting on unrelated network activity or reading customers', async () => {
  const { page, calls } = fixture();
  const result = await testBitPanelConnection(config, { withSession: async (_config, task) => task(page) });
  assert.equal(result.ok, true);
  assert.equal(calls.headerWaits, 1);
  assert.equal(calls.headerReads, 1);
  assert.equal(calls.networkWaits, 0);
  assert.equal(calls.fieldReads, 0);
  assert.equal(calls.rowReads, 0);
});

test('connection diagnostics keep incomplete or ambiguous headers closed despite an available table', async () => {
  for (const headers of [[], ['ID', 'Usuário'], ['ID', 'Proprietário', 'Usuário', 'Usuário']]) {
    const { page, calls } = fixture({ headers });
    await assert.rejects(testBitPanelConnection(config, { withSession: async (_config, task) => task(page) }),
      { code: 'BITPANEL_READ_UNAVAILABLE' });
    assert.equal(calls.rowReads, 0);
  }
});

test('the canonical lines route returns an unsupported-layout diagnostic before headers, customers or credentials are inspected', async () => {
  for (const storedSession of [true, false]) {
    const { page, calls } = fixture({ redirect: `${origin}/lines` });
    await assert.rejects(openBitPanelSession(page, config, { storedSession }), { code: 'BITPANEL_LAYOUT_UNSUPPORTED' });
    assert.equal(calls.headerReads, 0);
    assert.equal(calls.fieldReads, 0);
    assert.equal(calls.rowReads, 0);
    assert.equal(calls.navigations.length, 1);
  }
  const { page, calls } = fixture({ redirect: `${origin}/lines` });
  await assert.rejects(testBitPanelConnection(config, { withSession: async (_config, task) => task(page) }),
    { code: 'BITPANEL_LAYOUT_UNSUPPORTED' });
  assert.equal(calls.headerReads, 0);
  assert.equal(calls.networkWaits, 0);
  assert.equal(calls.rowReads, 0);
});

test('a delayed redirect to lines also stays blocked without a credential fallback', async () => {
  const { page, calls } = fixture({ delayedRedirect: `${origin}/lines` });
  await assert.rejects(openBitPanelSession(page, config), { code: 'BITPANEL_LAYOUT_UNSUPPORTED' });
  assert.equal(calls.navigations.length, 1);
  assert.equal(calls.headerReads, 0);
  assert.equal(calls.rowReads, 0);
});

test('foreign redirects and malformed legacy locations remain unverified rather than being accepted as a new layout', async () => {
  for (const redirect of ['https://outside.invalid/lines', `${origin}/list?filter=all`, `${origin}/list#other`]) {
    const { page, calls } = fixture({ redirect });
    await assert.rejects(testBitPanelConnection(config, { withSession: async (_config, task) => task(page) }),
      { code: 'BITPANEL_READ_LINK_UNVERIFIED' });
    assert.equal(calls.headerReads, 0);
    assert.equal(calls.rowReads, 0);
  }
});
