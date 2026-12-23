import test from 'node:test';
import assert from 'node:assert/strict';
import { bitPanelLinesReadOnlyColumns, parseBitPanelLinesRowObservation,
  parseBitPanelLinesRenewalDetails, parseBitPanelLinesRenewalObservation } from '../src/integrations/bitpanel-lines-readonly.js';

const sourceUrl = 'https://bitpanel.vip/lines';
const headers = ['', 'Estado', 'Usuário', 'Senha', 'País', 'Telas', 'Erros', 'Status', 'Validade', 'Criação', 'Ações'];
const privatePassword = 'synthetic-private-password-must-never-appear';
const unavailable = { code: 'BITPANEL_LINES_OBSERVATION_UNAVAILABLE' };
const row = () => ({ sourceUrl, username: 'synthetic.client', state: 'Ativa', screens: '1', presence: 'Offline',
  expiresText: '31/12/2026', country: 'Brasil', createdText: '01/12/2026' });
const preview = () => ({ sourceUrl, title: 'Renovar #synthetic.client', periodInMonths: '1', screenCount: '1',
  selectedPlan: { id: '00000000-0000-4000-8000-000000000001', label: '30 - R$30,00' },
  details: { planLabel: '30 - R$30,00', periodInMonths: '1', screenCount: '1', creditCost: '1',
    unitPrice: 'R$30,00', totalPrice: 'R$30,00', packageLabel: 'Pacote sintético' } });
const parsePreview = input => parseBitPanelLinesRenewalObservation(input, { expectedUsername: 'synthetic.client' });
const dialogText = 'Renovar #synthetic.client\nAo renovar uma lista ativa, o tempo será somado com o já existente. A quantidade de telas só pode ser alterada em listas expiradas.\nValidade *\n1 Mês - Um mês\nQuantidade de Telas *\n1\nPlano *\n30 - R$ 30,00\nDetalhes\nPlano\n30 - R$ 30,00\nPacote\nPacote sintético\nQuantidade de Telas\n1\nQuantidade de Meses\n1\nTotal em créditos\n1\nValor da unidade\nR$ 30,00\nValor total\nR$ 30,00\nCancelar\nRenovar\nClose';

test('the observed lines headers expose safe semantic columns and exclude passwords and action controls', () => {
  const columns = bitPanelLinesReadOnlyColumns(headers);
  assert.equal(columns.username, 2); assert.equal(columns.screens, 5); assert.equal(columns.expiresText, 8);
  assert.equal(Object.values(columns).includes(3), false); assert.equal(Object.values(columns).includes(10), false);
  assert.equal(Object.hasOwn(columns, 'password'), false); assert.equal(Object.hasOwn(columns, 'actions'), false);
  const cells = ['checkbox', 'Ativa', 'synthetic.client', privatePassword, 'Brasil', '1', '0', 'Offline', '31/12/2026', '01/12/2026', 'buttons'];
  const projection = Object.fromEntries(Object.entries(columns).map(([key, index]) => [key, cells[index]]));
  const result = parseBitPanelLinesRowObservation({ sourceUrl, ...projection });
  assert.equal(JSON.stringify(result).includes(privatePassword), false);
  assert.deepEqual(result.binding, { verified: false, listId: null, owner: null });
});

test('reordered columns keep semantic identity without positional fallbacks or password reads', () => {
  const changed = ['', 'Senha', 'Status', 'Validade', 'Criação', 'Ações', 'Usuário', 'Estado', 'Telas', 'País', 'Erros'];
  const columns = bitPanelLinesReadOnlyColumns(changed);
  assert.equal(columns.username, 6); assert.equal(columns.state, 7); assert.equal(columns.screens, 8);
  assert.equal(Object.values(columns).includes(1), false);
});

test('missing, duplicate, foreign or ambiguous header groups do not become a supported layout', () => {
  for (const changed of [[], headers.slice(1), headers.map(value => value === 'Senha' ? 'Other' : value),
    headers.map(value => value === 'Status' ? 'Estado' : value), [...headers, 'Proprietário'],
    headers.map(value => value === 'Usuário' ? 'ID' : value)]) assert.throws(() => bitPanelLinesReadOnlyColumns(changed), unavailable);
});

test('raw row contents, passwords, supplied ownership and declarations of verification are rejected without echoing data', () => {
  for (const extra of [{ password: privatePassword }, { raw: privatePassword }, { owner: 'Gate One Pro Server' }, { listId: '123' }, { verified: true }]) {
    assert.throws(() => parseBitPanelLinesRowObservation({ ...row(), ...extra }), error =>
      error.code === unavailable.code && !error.message.includes(privatePassword));
  }
  assert.throws(() => parseBitPanelLinesRowObservation(headers), unavailable);
});

test('a read-only row preserves displayed expiration rather than deriving a verified date or account binding', () => {
  const result = parseBitPanelLinesRowObservation(row());
  assert.equal(result.expiresText, '31/12/2026'); assert.equal(result.presence, 'Offline'); assert.equal(result.state, 'Ativa');
  assert.equal(result.readOnly, true); assert.equal(Object.hasOwn(result, 'expiresOn'), false);
  assert.equal(result.binding.listId, null); assert.equal(result.binding.owner, null);
  assert.equal(result.screensText, '1'); assert.equal(Object.hasOwn(result, 'screens'), false);
  for (const screens of ['1 / 1', '1/1', '0 / 1']) {
    const observed = parseBitPanelLinesRowObservation({ ...row(), screens, presence: 'Online' });
    assert.equal(observed.screensText, screens); assert.equal(Object.hasOwn(observed, 'screens'), false);
    assert.equal(Object.hasOwn(observed, 'connections'), false); assert.equal(Object.hasOwn(observed, 'maxScreens'), false);
  }
  assert.throws(() => parseBitPanelLinesRowObservation({ ...row(), screens: '1 active' }), unavailable);
});

test('observations remain on the canonical authenticated lines origin without credentials, query or fragment', () => {
  for (const changed of ['http://bitpanel.vip/lines', 'https://outside.invalid/lines', 'https://bitpanel.vip.attacker.example/lines',
    'https://user:secret@bitpanel.vip/lines', sourceUrl + '?scope=other', sourceUrl + '#tab', sourceUrl + '/',
    'https://bitpanel.vip/list', 'https://bitpanel.vip:8443/lines']) {
    assert.throws(() => parseBitPanelLinesRowObservation({ ...row(), sourceUrl: changed }), unavailable);
    assert.throws(() => parsePreview({ ...preview(), sourceUrl: changed }), unavailable);
  }
});

test('the actual renewal shape parses explicit duration, screen count, selected plan and quote without granting submit authority', () => {
  const result = parsePreview(preview());
  assert.equal(result.submitted, false); assert.equal(result.readOnly, true);
  assert.equal(result.quote.durationMonths, 1); assert.equal(result.quote.screens, 1); assert.equal(result.quote.creditCost, 1);
  assert.equal(result.quote.unitPriceCents, 3000); assert.equal(result.quote.totalPriceCents, 3000);
  assert.equal(result.quote.providerPlanId, preview().selectedPlan.id); assert.equal(result.quote.providerPlanLabel, '30 - R$30,00');
  assert.equal(result.quote.expectedExpiration, null); assert.equal(result.binding.verified, false);
  assert.equal(Object.hasOwn(result, 'proof'), false); assert.equal(Object.hasOwn(result, 'allowed'), false);
});

test('duration and costs are independent observations rather than inferences from the plan label or retail catalog', () => {
  const input = preview(); input.periodInMonths = '3'; input.screenCount = '2';
  input.details.periodInMonths = '3'; input.details.screenCount = '2';
  input.details.creditCost = '7'; input.details.unitPrice = 'R$31,50'; input.details.totalPrice = 'R$85,00';
  const result = parsePreview(input);
  assert.equal(result.quote.durationMonths, 3); assert.equal(result.quote.screens, 2); assert.equal(result.quote.creditCost, 7);
  assert.equal(result.quote.unitPriceCents, 3150); assert.equal(result.quote.totalPriceCents, 8500);
  assert.equal(result.quote.providerPlanLabel, '30 - R$30,00');
});

test('the observed labelled Details section is parsed and compared with the actual selected controls', () => {
  const input = preview(); input.selectedPlan.label = '30 - R$ 30,00';
  input.details = parseBitPanelLinesRenewalDetails(dialogText);
  assert.equal(input.details.planLabel, input.selectedPlan.label);
  assert.equal(parsePreview(input).quote.totalPriceCents, 3000);
  for (const patch of [{ planLabel: '130 - R$ 30,00' }, { periodInMonths: '3' }, { screenCount: '2' }]) {
    assert.throws(() => parsePreview({ ...input, details: { ...input.details, ...patch } }), unavailable);
  }
});

test('an incomplete, duplicate or changed Details section never silently substitutes values or echoes unexpected content', () => {
  for (const changed of [dialogText.replace('Detalhes\n', ''), dialogText + '\nDetalhes',
    dialogText.replace('Quantidade de Meses\n1', 'Quantidade de Meses\n'),
    dialogText.replace('Total em créditos\n1', 'Total em créditos\n1\nTotal em créditos\n9'),
    dialogText + '\n' + privatePassword]) {
    assert.throws(() => parseBitPanelLinesRenewalDetails(changed), error =>
      error.code === unavailable.code && !error.message.includes(privatePassword));
  }
});

test('a preview for another username, unknown plan ID or missing selection cannot bind a requested customer', () => {
  for (const patch of [{ title: 'Renovar #other.client' }, { title: 'Renovar lista #123' }, { periodInMonths: '13' },
    { periodInMonths: '03' }, { screenCount: '0' }, { screenCount: '1 / 1' }, { selectedPlan: { id: '30', label: '30 - R$30,00' } },
    { selectedPlan: { id: preview().selectedPlan.id, label: '' } }]) assert.throws(() => parsePreview({ ...preview(), ...patch }), unavailable);
  assert.throws(() => parseBitPanelLinesRenewalObservation(preview()), unavailable);
});

test('malformed or ambiguous quote amounts fail closed without accepting floating values or duplicate detail fields', () => {
  for (const value of ['30', '30.00', 'R$30', 'R$30,0', 'R$30,00 extra', 'R$30,00\nSenha: ' + privatePassword, 'R$1.000,001', 'R$9007199254740992,00']) {
    const input = preview(); input.details.totalPrice = value; assert.throws(() => parsePreview(input), unavailable);
  }
  for (const value of ['0', '1.0', '1/1', '01', '1 crédito']) {
    const input = preview(); input.details.creditCost = value; assert.throws(() => parsePreview(input), unavailable);
  }
  const input = preview(); input.details.password = privatePassword; assert.throws(() => parsePreview(input), unavailable);
});

test('read-only parsing performs no I/O, does not mutate source fields and keeps returned observations immutable', () => {
  const originalFetch = globalThis.fetch; globalThis.fetch = () => { throw Error('NO_NETWORK_IN_READONLY_PARSER'); };
  try {
    const input = preview(), before = JSON.stringify(input), result = parsePreview(input);
    assert.equal(JSON.stringify(input), before);
    assert.throws(() => { result.quote.creditCost = 999; }, TypeError);
    assert.throws(() => { result.binding.verified = true; }, TypeError);
    input.details.creditCost = '999'; assert.equal(result.quote.creditCost, 1);
  } finally { globalThis.fetch = originalFetch; }
});
