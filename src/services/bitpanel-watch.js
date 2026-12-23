import { getSetting, setSetting } from '../db.js';
import { readBitPanelWatch } from '../integrations/bitpanel-watch.js';

export const BITPANEL_WATCH_STATE_KEY = 'bitpanel_watch_state';
const LOCK_NAMESPACE = 714208;
const LOCK_KEY = 1;
const kinds = Object.freeze(['administration', 'seller']);
const sessions = new Set(['AUTHENTICATED', 'REQUIRED', 'UNAVAILABLE']);
const apiStates = new Set(['DISABLED', 'API_ACCESS_CHANGED_UNVERIFIED', 'UNAVAILABLE']);
const ticketStates = new Set(['UNANSWERED', 'REPLIED', 'CLOSED', 'UNAVAILABLE']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function instant(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return null;
  const date = new Date(value);
  return Number.isFinite(+date) && date.toISOString() === value ? value : null;
}

function emptyObservation(checkedAt, session = 'UNAVAILABLE') {
  return { checkedAt, status: session === 'REQUIRED' ? 'SESSION_REQUIRED' : 'UNAVAILABLE', session,
    api: { status: 'UNAVAILABLE' }, tickets: kinds.map(kind => ({ kind, status: 'UNAVAILABLE' })) };
}

// A reader result is deliberately projected, never spread or logged directly.
// Messages, credentials, source URLs, provider IDs and arbitrary fields cannot
// enter the persisted monitoring state through this boundary.
function observation(input, checkedAt) {
  if (!record(input) || !sessions.has(input.session)) return emptyObservation(checkedAt);
  if (input.session !== 'AUTHENTICATED') return emptyObservation(checkedAt, input.session);
  if (!record(input.api) || !apiStates.has(input.api.status) || !Array.isArray(input.tickets) || input.tickets.length !== kinds.length)
    return emptyObservation(checkedAt);
  const tickets = [];
  for (const kind of kinds) {
    const matches = input.tickets.filter(ticket => record(ticket) && ticket.kind === kind);
    if (matches.length !== 1 || !ticketStates.has(matches[0].status)) return emptyObservation(checkedAt);
    tickets.push({ kind, status: matches[0].status });
  }
  const api = { status: input.api.status };
  const status = api.status === 'UNAVAILABLE' || tickets.some(ticket => ticket.status === 'UNAVAILABLE') ? 'UNAVAILABLE'
    : api.status === 'API_ACCESS_CHANGED_UNVERIFIED' ? 'API_ACCESS_CHANGED_UNVERIFIED'
      : tickets.some(ticket => ticket.status === 'REPLIED') ? 'REPLY_RECEIVED' : 'API_DISABLED';
  return { checkedAt, status, session: 'AUTHENTICATED', api, tickets };
}

function signature(value) {
  return JSON.stringify({ status: value.status, session: value.session, api: value.api, tickets: value.tickets });
}

/** Read-only, safe projection for the protected administrator status route. */
export async function readBitPanelWatchState(db) {
  const stored = await getSetting(db, BITPANEL_WATCH_STATE_KEY, null);
  if (!record(stored) || stored.version !== 1 || !instant(stored.checkedAt) || !instant(stored.lastChangedAt) ||
      stored.lastChangedAt > stored.checkedAt) return null;
  return { version: 1, ...observation(stored, stored.checkedAt), lastChangedAt: stored.lastChangedAt };
}

/**
 * Runs independently of payment/BitPanel financial modes. A pinned PostgreSQL
 * connection owns the session advisory lock while the bounded provider read is
 * in flight. There is no open database transaction around network/browser I/O.
 */
export function createBitPanelWatchRunner({ db, config, getConfig = async () => config,
  read = readBitPanelWatch, now = () => new Date(), log = entry => console.log(JSON.stringify(entry)),
  timeoutMs = 30_000 } = {}) {
  if (!db?.pool?.connect || typeof getConfig !== 'function' || typeof read !== 'function' || typeof now !== 'function' || typeof log !== 'function')
    throw new TypeError('BITPANEL_WATCH_RUNNER_INVALID');
  const duration = Number.isFinite(timeoutMs) ? Math.max(10, Math.min(30_000, timeoutMs)) : 30_000;
  let stopped = false, inFlight = null, activeAbort = null;
  const emit = entry => { try { log(entry); } catch { /* Logging must not repeat a provider read. */ } };

  async function perform() {
    let client, locked = false, discard = false, released = false, timer;
    const controller = new AbortController();
    const endsAt = Date.now() + duration;
    const releaseClient = destroy => {
      if (!client || released) return;
      released = true;
      try { client.release(destroy); } catch { /* Never reuse an uncertain session. */ }
    };
    let rejectDeadline;
    const deadline = new Promise((_resolve, reject) => { rejectDeadline = reject; });
    const cancelled = () => {
      discard = true;
      // Destroying a pinned client also cancels a pending query and rolls back
      // the short persistence transaction, if one had already begun.
      releaseClient(true);
      rejectDeadline(new Error('BITPANEL_WATCH_DEADLINE'));
    };
    controller.signal.addEventListener('abort', cancelled, { once: true });
    const alive = () => {
      if (stopped || controller.signal.aborted || Date.now() >= endsAt) {
        controller.abort();
        throw new Error('BITPANEL_WATCH_DEADLINE');
      }
    };
    const bounded = async operation => {
      alive();
      const value = await Promise.race([Promise.resolve().then(() => { alive(); return operation(); }), deadline]);
      alive();
      return value;
    };
    activeAbort = controller;
    // The deadline includes acquiring a pool connection and the advisory lock,
    // not only the provider read. stop() can therefore end a queued connection.
    timer = setTimeout(() => controller.abort(), duration);
    try {
      const connecting = Promise.resolve().then(() => { alive(); return db.pool.connect(); }).then(acquired => {
        if (controller.signal.aborted || stopped || Date.now() >= endsAt) {
          // Pool acquisition itself has no AbortSignal API. Dispose of a late
          // connection before it can issue a query or retain a session lock.
          try { acquired.release(true); } catch { /* No provider or storage work follows. */ }
          throw new Error('BITPANEL_WATCH_DEADLINE');
        }
        client = acquired;
        return acquired;
      });
      await Promise.race([connecting, deadline]);
      alive();
      const claim = await bounded(() => client.query('SELECT pg_try_advisory_lock($1, $2) AS acquired', [LOCK_NAMESPACE, LOCK_KEY]));
      locked = claim.rows[0]?.acquired === true;
      if (!locked) return { enabled: true, busy: true };
      let raw = null;
      try {
        const runtime = await bounded(getConfig);
        // Reserve cleanup and persistence time inside the single run deadline.
        raw = await bounded(() => read(runtime, { timeoutMs: Math.max(1, endsAt - Date.now() - 2_000), now,
          signal: controller.signal }));
      } catch { alive(); }
      alive();
      const observedAt = new Date(now()).toISOString();
      const projected = observation(raw, observedAt);
      const previous = await bounded(() => readBitPanelWatchState(client));
      const changed = !previous || signature(previous) !== signature(projected);
      const state = { version: 1, ...projected, lastChangedAt: changed ? observedAt : previous.lastChangedAt };
      // This transaction starts only after browser/network I/O has finished.
      // A timed-out write cannot later commit when its connection is destroyed.
      await bounded(() => client.query('BEGIN'));
      await bounded(() => setSetting(client, BITPANEL_WATCH_STATE_KEY, state));
      await bounded(() => client.query('COMMIT'));
      emit({ event: 'bitpanel_watch.observed', checkedAt: state.checkedAt, status: state.status,
        session: state.session, apiStatus: state.api.status,
        tickets: state.tickets.map(({ kind, status }) => ({ kind, status })), changed });
      return { enabled: true, checked: true, stored: true, changed, state };
    } catch {
      discard = true;
      if (stopped) return { enabled: true, skipped: 'stopped' };
      emit({ event: 'bitpanel_watch.failed', code: 'STATE_UNAVAILABLE' });
      return { enabled: true, checked: false, stored: false, status: 'UNAVAILABLE', code: 'STATE_UNAVAILABLE' };
    } finally {
      if (client && !released) {
        if (locked && !discard && !controller.signal.aborted) {
          try {
            const result = await bounded(() => client.query('SELECT pg_advisory_unlock($1, $2) AS released', [LOCK_NAMESPACE, LOCK_KEY]));
            discard = result.rows[0]?.released !== true;
          } catch { discard = true; }
        }
        // A session lock survives returning a connection to the pool. If its
        // release is uncertain, destroy that connection rather than leak it.
        releaseClient(discard || controller.signal.aborted);
      }
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', cancelled);
      activeAbort = null;
    }
  }

  return {
    run() {
      if (config?.BITPANEL_WATCH_ENABLED !== true) return Promise.resolve({ enabled: false, skipped: 'disabled' });
      if (stopped) return Promise.resolve({ enabled: true, skipped: 'stopped' });
      if (inFlight) return Promise.resolve({ enabled: true, busy: true });
      inFlight = perform().finally(() => { inFlight = null; });
      return inFlight;
    },
    async stop() {
      stopped = true;
      activeAbort?.abort();
      await inFlight;
    }
  };
}
