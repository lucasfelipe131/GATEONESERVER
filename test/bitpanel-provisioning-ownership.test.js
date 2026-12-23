import test from 'node:test';
import assert from 'node:assert/strict';
import { assertBitPanelProvisioningOwnership, readProvisionedBitPanelResult } from '../src/integrations/bitpanel.js';

const config = { BITPANEL_BASE_URL: 'https://bitpanel.vip' };
const subject = { listId: '831', username: 'synthetic.new', evidencePath: 'synthetic-evidence' };

// Network-free provider fixture with a real list-table/detail boundary. The
// owner row is independently supplied from the successful create redirect.
function fixture(options = {}) {
  let currentUrl;
  const calls = { urls: [], passwordReads: 0 };
  const headers = options.headers ?? ['ID', 'Proprietário', 'Estado', 'Usuário', 'Data de validade'];
  const rows = options.rows ?? [['831', ' GATE ONE  PRO SERVER ', 'Ativa', 'synthetic.new', '23/01/2027 14:00']];
  const one = text => ({ count: async () => 1, first() { return this; }, waitFor: async () => {}, innerText: async () => text });
  const search = { isVisible: async () => true, fill: async value => assert.equal(value, subject.username) };
  const page = {
    url: () => currentUrl,
    goto: async url => { calls.urls.push(url); currentUrl = url.includes('/view/') ? options.detailUrl ?? url : url; },
    waitForTimeout: async () => {}, waitForLoadState: async () => {},
    getByLabel: () => ({ count: async () => 1, nth: () => search }),
    getByRole: () => ({ count: async () => 1, isEnabled: async () => Boolean(options.nextPage) }),
    getByText: pattern => one(pattern.test('Usuário:') ? 'Usuário:' : pattern.test('Senha:') ? 'Senha:' : 'Data de validade:'),
    locator: selector => {
      if (selector === 'table thead th') return { first: () => ({ waitFor: async () => {} }), allInnerTexts: async () => headers };
      if (selector === 'table tbody tr') return { count: async () => rows.length, nth: index => ({ locator: () => ({
        count: async () => rows[index].length, nth: cell => one(rows[index][cell]) }) }) };
      if (selector === 'li') return { filter: ({ hasText }) => {
        if (hasText.test('Usuário:')) return one(`Usuário: ${options.detailUsername ?? subject.username}`);
        if (hasText.test('Senha:')) return { ...one('Senha: synthetic-secret'), innerText: async () => {
          calls.passwordReads++; return 'Senha: synthetic-secret'; } };
        return one(`Data de validade: ${options.detailExpiry ?? '23/01/2027 14:00'}`);
      } };
      throw Error('UNEXPECTED_PROVIDER_CONTROL');
    }
  };
  return { page, calls };
}

test('new provisioning keeps the independently observed owner and only then obtains the exact account credentials', async () => {
  const f = fixture();
  const result = await readProvisionedBitPanelResult(f.page, config, subject);
  assert.equal(result.owner, 'GATE ONE  PRO SERVER');
  assert.equal(result.username, subject.username);
  assert.equal(result.listId, subject.listId);
  assert.equal(result.password, 'synthetic-secret');
  assert.equal(result.afterExpiry, '2027-01-23');
  assert.equal(f.calls.passwordReads, 1);
  assert.deepEqual(f.calls.urls, ['https://bitpanel.vip/list', 'https://bitpanel.vip/list/view/831']);
  assert.deepEqual(assertBitPanelProvisioningOwnership(result, subject.username), { verified: true, owner: result.owner });
  assert.equal(Object.isFrozen(result), true);
});

test('a missing or foreign owner, wrong list, duplicate username or incomplete search never releases credentials', async () => {
  const rows = (owner = 'Gate One Pro Server', id = '831', username = subject.username) => [[id, owner, 'Ativa', username, '23/01/2027']];
  for (const options of [
    { rows: [] }, { rows: rows('') }, { rows: rows('Outro revendedor') }, { rows: rows('Gate One Pro Server', '999') },
    { rows: rows('Gate One Pro Server', '831', 'other.account') }, { rows: [...rows(), ...rows()] },
    { nextPage: true }, { headers: ['ID', 'Estado', 'Usuário', 'Data de validade'] },
    { headers: ['Estado', 'Usuário', 'Senha', 'Telas', 'Status', 'Validade', 'Ações'] }
  ]) {
    const f = fixture(options);
    await assert.rejects(readProvisionedBitPanelResult(f.page, config, subject));
    assert.equal(f.calls.passwordReads, 0);
    assert.deepEqual(f.calls.urls, ['https://bitpanel.vip/list']);
  }
});

test('ownership evidence must still match the exact post-create detail route, account and expiration', async () => {
  for (const options of [
    { detailUrl: 'https://bitpanel.vip/list/view/999' }, { detailUrl: 'https://other.example/list/view/831' },
    { detailUsername: 'other.account' }, { detailExpiry: '24/01/2027 14:00' }
  ]) {
    const f = fixture(options);
    await assert.rejects(readProvisionedBitPanelResult(f.page, config, subject));
    if (!options.detailExpiry) assert.equal(f.calls.passwordReads, 0);
  }
});

test('a reordered hash ID header determines the real list ID instead of the first cell', async () => {
  const headers = ['Other', 'Proprietário', 'Estado', 'Usuário', '#', 'Data de validade'];
  const foreign = fixture({ headers, rows: [['831', 'Gate One Pro Server', 'Ativa', subject.username, '999', '23/01/2027']] });
  await assert.rejects(readProvisionedBitPanelResult(foreign.page, config, subject), { code: 'PROVISIONING_OWNER_UNVERIFIED' });
  assert.equal(foreign.calls.passwordReads, 0);
  const bound = fixture({ headers, rows: [['999', 'Gate One Pro Server', 'Ativa', subject.username, '831', '23/01/2027']] });
  const result = await readProvisionedBitPanelResult(bound.page, config, subject);
  assert.equal(result.listId, '831');
  assert.deepEqual(assertBitPanelProvisioningOwnership(result, subject.username), { verified: true, owner: 'Gate One Pro Server' });
});

test('worker ownership validation rejects declarations, serialized copies, simulations and another customer login', async () => {
  const f = fixture();
  const result = await readProvisionedBitPanelResult(f.page, config, subject);
  for (const candidate of [undefined, {}, { ...result }, JSON.parse(JSON.stringify(result)),
    { ...result, owner: 'Gate One Pro Server', ownerVerified: true }, { ...result, simulated: true }])
    assert.throws(() => assertBitPanelProvisioningOwnership(candidate, subject.username), { code: 'PROVISIONING_OWNER_UNVERIFIED' });
  assert.throws(() => assertBitPanelProvisioningOwnership(result, 'other.customer'), { code: 'PROVISIONING_OWNER_UNVERIFIED' });
  assert.deepEqual(assertBitPanelProvisioningOwnership(result, subject.username), { verified: true, owner: result.owner });
});
