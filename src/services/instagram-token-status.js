const ALLOWED_SCOPES = ['instagram_basic', 'instagram_content_publish', 'instagram_manage_insights'];
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_EPOCH_SECONDS = 253402300799;
const numericId = value => typeof value === 'string' && /^[1-9]\d{0,30}$/.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function discard(response) {
  try { void response.body?.cancel().catch(() => {}); } catch { /* Never reflect provider errors. */ }
}

function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('INSTAGRAM_TOKEN_STATUS_TIMEOUT'));
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(value => {
      signal.removeEventListener('abort', abort); resolve(value);
    }, () => {
      signal.removeEventListener('abort', abort); reject(new Error('INSTAGRAM_TOKEN_STATUS_UNAVAILABLE'));
    });
  });
}

async function readBoundedJson(response, signal) {
  if (Number(response.headers?.get('content-length')) > MAX_RESPONSE_BYTES || !response.body?.getReader) {
    discard(response);
    throw new Error('INSTAGRAM_TOKEN_STATUS_RESPONSE_INVALID');
  }
  const reader = response.body.getReader(), chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await abortable(reader.read(), signal);
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error('INSTAGRAM_TOKEN_STATUS_RESPONSE_INVALID');
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } finally {
    // No provider body, URL, token, or exception is logged or returned.
    void reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch { /* A timed-out read may still be pending. */ }
  }
}

function providerFailure(status, code) {
  if (status >= 500) return 'PROVIDER_UNAVAILABLE';
  if (status === 429 || [4, 17, 32, 613].includes(code)) return 'PROVIDER_RATE_LIMITED';
  if ([400, 401, 403].includes(status)) return 'PROVIDER_DENIED';
  return [10, 190, 200].includes(code) ? 'PROVIDER_DENIED' : 'PROVIDER_UNAVAILABLE';
}

async function getMeta(url, token, signal, fetchImpl) {
  let response;
  try {
    response = await abortable(fetchImpl(url.toString(), { method: 'GET', redirect: 'error', signal,
      headers: { Authorization: `Bearer ${token}` } }), signal);
  } catch { return { failure: 'PROVIDER_UNAVAILABLE' }; }
  if (!response || !Number.isInteger(response.status)) { discard(response || {}); return { failure: 'PROVIDER_UNAVAILABLE' }; }
  let body;
  try { body = await readBoundedJson(response, signal); }
  catch {
    return { failure: !response.ok ? providerFailure(response.status)
      : signal.aborted ? 'PROVIDER_UNAVAILABLE' : 'PROVIDER_RESPONSE_INVALID' };
  }
  // An error response may contain private details. Only its integer code is
  // classified; its message, type, URL and other fields never leave this call.
  const errorCode = object(body?.error) && Number.isInteger(body.error.code) ? body.error.code : undefined;
  if (!response.ok) return { failure: providerFailure(response.status, errorCode) };
  if (!object(body)) return { failure: 'PROVIDER_RESPONSE_INVALID' };
  if (body.error) return { failure: providerFailure(response.status, errorCode) };
  return { body };
}

function expiry(value) {
  if (value === undefined || value === null) return { kind: 'unknown', at: null };
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_EPOCH_SECONDS) return null;
  return value === 0 ? { kind: 'none', at: null }
    : { kind: 'timestamp', at: new Date(value * 1000).toISOString() };
}

// A fresh inspection of the currently stored token. Nothing is persisted: a
// later token rotation cannot inherit an expiry inferred for an earlier token.
export async function inspectInstagramTokenStatus({ config, fetchImpl = globalThis.fetch, now = () => new Date() }) {
  const checkedAt = new Date(now()).toISOString();
  const unavailable = reason => ({ availability: 'unavailable', isValid: null, expiryKind: 'unknown',
    expiresAt: null, dataAccessExpiresAt: null, appId: null, scopes: [], checkedAt, reason });
  if (config.INSTAGRAM_LOGIN_TYPE !== 'facebook') return unavailable('LOGIN_TYPE_UNSUPPORTED');
  const token = config.INSTAGRAM_ACCESS_TOKEN, accountId = config.INSTAGRAM_ACCOUNT_ID, appId = config.INSTAGRAM_APP_ID;
  if (!token || !accountId) return unavailable('NOT_CONFIGURED');
  if (!appId) return unavailable('APP_ID_REQUIRED');
  if (typeof token !== 'string' || token.length > 8192 || /[\x00-\x20\x7f]/.test(token) ||
      !numericId(appId) || !numericId(accountId) || !/^v[1-9]\d{0,2}\.\d{1,2}$/.test(config.INSTAGRAM_GRAPH_VERSION || '')) {
    return unavailable('CONFIG_INVALID');
  }
  const signal = AbortSignal.timeout(10_000);
  const base = `https://graph.facebook.com/${config.INSTAGRAM_GRAPH_VERSION}`;
  const url = new URL(`${base}/debug_token`);
  // Meta requires input_token in this request. Keep this URL only in server
  // memory; callers receive only the whitelist below, never a fetch error.
  url.searchParams.set('input_token', token);
  const secret = config.META_APP_SECRET;
  const appAuthentication = typeof secret === 'string' && /^[a-f0-9]{32}$/i.test(secret) ? `${appId}|${secret}` : token;
  // Reuse an existing standard Meta app secret only for introspection. The
  // Instagram token still authenticates the account read, and no secret is
  // created, saved, refreshed, placed in a URL, or returned by this operation.
  const metadata = await getMeta(url, appAuthentication, signal, fetchImpl);
  if (metadata.failure) return unavailable(metadata.failure);
  const data = metadata.body.data;
  if (!object(data) || typeof data.is_valid !== 'boolean' || !numericId(data.app_id)) return unavailable('PROVIDER_RESPONSE_INVALID');
  if (data.app_id !== appId) return unavailable('APP_MISMATCH');
  const tokenExpiry = expiry(data.expires_at), dataExpiry = expiry(data.data_access_expires_at);
  if (!tokenExpiry || !dataExpiry) return unavailable('PROVIDER_RESPONSE_INVALID');
  const expired = tokenExpiry.at !== null && tokenExpiry.at <= checkedAt;
  const dataExpired = dataExpiry.at !== null && dataExpiry.at <= checkedAt;
  const isValid = data.is_valid && !expired && !dataExpired;
  if (isValid) {
    const accountUrl = new URL(`${base}/${accountId}`);
    accountUrl.searchParams.set('fields', 'id');
    const account = await getMeta(accountUrl, token, signal, fetchImpl);
    if (account.failure) return unavailable(account.failure);
    if (account.body.id !== accountId) return unavailable('ACCOUNT_MISMATCH');
  }
  const scopes = Array.isArray(data.scopes) ? ALLOWED_SCOPES.filter(scope => data.scopes.includes(scope)) : [];
  const reason = expired ? 'EXPIRED' : dataExpired ? 'DATA_ACCESS_EXPIRED' : !isValid ? 'INVALID'
    : tokenExpiry.kind === 'none' ? 'NO_EXPIRY_REPORTED'
    : tokenExpiry.kind === 'unknown' ? 'EXPIRY_UNAVAILABLE' : 'VALID';
  return { availability: 'verified', isValid, expiryKind: tokenExpiry.kind, expiresAt: tokenExpiry.at,
    dataAccessExpiresAt: dataExpiry.at, appId, scopes, checkedAt, reason };
}
