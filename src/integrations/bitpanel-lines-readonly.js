const fail = () => Object.assign(new Error('BITPANEL_LINES_OBSERVATION_UNAVAILABLE'), {
  code: 'BITPANEL_LINES_OBSERVATION_UNAVAILABLE'
});
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, required, optional = []) => object(value) &&
  required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
const normalize = value => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase().replace(/\s+/g, ' ');
const plain = (value, max = 200) => typeof value === 'string' && value.trim() === value && value.length > 0 &&
  value.length <= max && !/[\u0000-\u001f<>]|https?:\/\//i.test(value);
const identifier = value => plain(value, 120);
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const positiveInteger = value => {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null;
  const result = Number(value);
  return Number.isSafeInteger(result) ? result : null;
};
const brlCents = value => {
  if (typeof value !== 'string' || value.length > 80 || /[\u0000-\u001f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(value)) return null;
  const match = value.match(/^R\$[ \u00a0]*((?:\d{1,3}(?:\.\d{3})+|\d+)),(\d{2})$/);
  if (!match) return null;
  const result = Number(match[1].replace(/\./g, '')) * 100 + Number(match[2]);
  return Number.isSafeInteger(result) && result > 0 ? result : null;
};

function linesSource(value) {
  if (typeof value !== 'string' || value.length > 200 || /[\s\u0000-\u001f\\]/.test(value)) throw fail();
  let url;
  try { url = new URL(value); } catch { throw fail(); }
  if (url.protocol !== 'https:' || !['bitpanel.vip', 'www.bitpanel.vip'].includes(url.hostname) ||
      url.username || url.password || url.port || url.pathname !== '/lines' || url.search || url.hash) throw fail();
  return url.origin + '/lines';
}

const unverifiedBinding = () => Object.freeze({ verified: false, listId: null, owner: null });

/** Observed /lines vocabulary only. A collector must read individual safe cells,
 * never row.innerText/allInnerTexts: the table contains a password column.
 * No password or action-column index is returned to the collector. */
export function bitPanelLinesReadOnlyColumns(headers) {
  if (!Array.isArray(headers) || headers.length !== 11 || headers.some(value => typeof value !== 'string' || value.length > 80)) throw fail();
  const names = headers.map(normalize);
  const expected = ['', 'estado', 'usuario', 'senha', 'pais', 'telas', 'erros', 'status', 'validade', 'criacao', 'acoes'];
  if (names[0] !== '' || !expected.every(name => names.filter(value => value === name).length === 1) ||
      names.some(name => !expected.includes(name))) throw fail();
  return Object.freeze(Object.fromEntries(Object.entries({
    state: 'estado', username: 'usuario', country: 'pais', screens: 'telas',
    presence: 'status', expiresText: 'validade', createdText: 'criacao'
  }).map(([key, label]) => [key, names.indexOf(label)])));
}

/** Accept only a narrow DOM projection; never accepts raw rows, account state,
 * supplied owner/ID, credentials, or declarations of verification. Expiration
 * and the table's screens display stay text: a ratio does not establish which
 * value is current usage, capacity or a billable connection count. */
export function parseBitPanelLinesRowObservation(input) {
  if (!exactKeys(input, ['sourceUrl', 'username', 'state', 'screens', 'presence', 'expiresText'], ['country', 'createdText'])) throw fail();
  const sourceUrl = linesSource(input.sourceUrl);
  const screensDisplay = plain(input.screens, 40) && /^(?:0|[1-9]\d*)(?: ?\/ ?(?:0|[1-9]\d*))?$/.test(input.screens);
  if (!identifier(input.username) || !plain(input.state, 80) || !plain(input.presence, 80) || !screensDisplay ||
      !plain(input.expiresText) || input.country !== undefined && !plain(input.country, 80) ||
      input.createdText !== undefined && !plain(input.createdText)) throw fail();
  return Object.freeze({ layout: 'bitpanel.lines.v1', readOnly: true, sourceUrl,
    username: input.username, state: input.state, screensText: input.screens, presence: input.presence, expiresText: input.expiresText,
    ...(input.country === undefined ? {} : { country: input.country }),
    ...(input.createdText === undefined ? {} : { createdText: input.createdText }), binding: unverifiedBinding() });
}

/** Only the observed labelled section is parsed. The native selected controls
 * are read separately by the caller and cross-checked by the preview parser. */
export function parseBitPanelLinesRenewalDetails(text) {
  if (typeof text !== 'string' || text.length > 8000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(text)) throw fail();
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const starts = lines.map((line, index) => normalize(line) === 'detalhes' ? index : -1).filter(index => index >= 0);
  if (starts.length !== 1) throw fail();
  const section = lines.slice(starts[0] + 1);
  const labels = ['plano', 'pacote', 'quantidade de telas', 'quantidade de meses', 'total em creditos', 'valor da unidade', 'valor total'];
  if (section.length < labels.length * 2 || labels.some((label, index) =>
    normalize(section[index * 2] || '') !== label || !plain(section[index * 2 + 1]))) throw fail();
  const footer = section.slice(labels.length * 2).map(normalize);
  if (footer.length && !(footer.length >= 2 && footer.length <= 3 && footer[0] === 'cancelar' &&
      footer[1] === 'renovar' && (footer.length === 2 || footer[2] === 'close'))) throw fail();
  return Object.freeze({ planLabel: section[1], packageLabel: section[3], screenCount: section[5],
    periodInMonths: section[7], creditCost: section[9], unitPrice: section[11], totalPrice: section[13] });
}

/** The selected DOM values and labelled quote values are independent observations.
 * The plan label's numbers never establish duration, credits or price. This is
 * read-only evidence, not AutomaticProvisioningProof and not submit permission. */
export function parseBitPanelLinesRenewalObservation(input, { expectedUsername } = {}) {
  if (!exactKeys(input, ['sourceUrl', 'title', 'periodInMonths', 'screenCount', 'selectedPlan', 'details']) ||
      !exactKeys(input.selectedPlan, ['id', 'label']) ||
      !exactKeys(input.details, ['planLabel', 'periodInMonths', 'screenCount', 'creditCost', 'unitPrice', 'totalPrice', 'packageLabel']) ||
      !identifier(expectedUsername)) throw fail();
  const sourceUrl = linesSource(input.sourceUrl);
  if (!plain(input.title)) throw fail();
  const title = input.title.match(/^Renovar #(.+)$/i);
  const durationMonths = positiveInteger(input.periodInMonths), screens = positiveInteger(input.screenCount);
  const creditCost = positiveInteger(input.details.creditCost), unitPriceCents = brlCents(input.details.unitPrice),
    totalPriceCents = brlCents(input.details.totalPrice);
  if (!title || title[1] !== expectedUsername || !identifier(title[1]) || !durationMonths || durationMonths > 12 ||
      !screens || !uuid(input.selectedPlan.id) || !plain(input.selectedPlan.label) || !creditCost ||
      !unitPriceCents || !totalPriceCents || !plain(input.details.packageLabel) ||
      input.details.planLabel !== input.selectedPlan.label || positiveInteger(input.details.periodInMonths) !== durationMonths ||
      positiveInteger(input.details.screenCount) !== screens) throw fail();
  return Object.freeze({ layout: 'bitpanel.lines.v1', readOnly: true, submitted: false, sourceUrl,
    username: title[1], binding: unverifiedBinding(), quote: Object.freeze({
      providerPlanId: input.selectedPlan.id, providerPlanLabel: input.selectedPlan.label, durationMonths,
      screens, creditCost, unitPriceCents, totalPriceCents, packageLabel: input.details.packageLabel,
      expectedExpiration: null
    }) });
}
