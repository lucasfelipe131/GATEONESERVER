import test from 'node:test';
import assert from 'node:assert/strict';
import { BITPANEL_WATCH_STATE_KEY, createBitPanelWatchRunner, readBitPanelWatchState } from '../src/services/bitpanel-watch.js';

const privateValue = 'synthetic-private-token-never-in-watch-state';
const enabled = { BITPANEL_WATCH_ENABLED: true, BITPANEL_MODE: 'disabled', PAYMENT_MODE: 'live' };
const at = '2026-01-15T12:00:00.000Z';
const auth = (overrides = {}) => ({ session: 'AUTHENTICATED', status: 'API_DISABLED', api: { status: 'DISABLED' },
  tickets: [{ kind: 'administration', status: 'UNANSWERED' }, { kind: 'seller', status: 'UNANSWERED' }], ...overrides });

function database(options = {}) {
  let lockedBy = null, nextClient = 1;
  const values = new Map(options.values ?? []);
  const transactions = new Map();
  const calls = { connects: 0, reads: 0, writes: [], locks: 0, unlocks: 0, released: [], sql: [] };
  const query = async (text, params = [], id = null) => {
    calls.sql.push(text);
    if (text.includes('pg_try_advisory_lock')) {
      calls.locks++;
      if (options.lockFailure) throw Error(privateValue);
      if (options.lockWait) return options.lockWait;
      if (lockedBy !== null && lockedBy !== id) return { rows: [{ acquired: false }] };
      lockedBy = id;
      return { rows: [{ acquired: true }] };
    }
    if (text.includes('pg_advisory_unlock')) {
      calls.unlocks++;
      if (options.unlockFailure) throw Error(privateValue);
      if (options.unlockWait) return options.unlockWait;
      const released = lockedBy === id;
      if (released) lockedBy = null;
      return { rows: [{ released }] };
    }
    if (text.startsWith('SELECT value FROM system_settings')) {
      calls.reads++;
      if (options.readWait) return options.readWait;
      return { rows: values.has(params[0]) ? [{ value: values.get(params[0]) }] : [] };
    }
    if (text === 'BEGIN') { transactions.set(id, new Map()); return { rows: [] }; }
    if (text === 'COMMIT') {
      for (const [key, value] of transactions.get(id) ?? []) values.set(key, value);
      transactions.delete(id);return { rows: [] };
    }
    if (text.includes('INSERT INTO system_settings')) {
      if (options.writeFailure) throw Error(privateValue);
      const value = JSON.parse(params[1]);
      calls.writes.push({ key: params[0], value });
      if (transactions.has(id)) transactions.get(id).set(params[0], value);
      else values.set(params[0], value);
      if (options.writeWait) return options.writeWait;
      return { rows: [] };
    }
    throw Error('UNEXPECTED_SQL');
  };
  const db = { query: (text, params) => query(text, params), pool: { connect: async () => {
    calls.connects++;const id = nextClient++;
    return { query: (text, params) => query(text, params, id), release: destroy => {
      calls.released.push(Boolean(destroy));
      if (destroy) { transactions.delete(id);if (lockedBy === id) lockedBy = null; }
    } };
  } } };
  return { db, values, calls };
}

function runner(f, extras = {}) {
  const logs = [], calls = { reads: 0, configs: 0 };
  const instance = createBitPanelWatchRunner({ db: f.db, config: enabled, now: () => new Date(at),
    getConfig: async () => { calls.configs++;return enabled; },
    read: async () => { calls.reads++;return auth(); }, log: value => logs.push(value), ...extras });
  return { ...instance, logs, calls };
}

test('watcher is disabled by default and never touches storage or a provider', async () => {
  const f = database(), r = runner(f, { config: {} });
  assert.deepEqual(await r.run(), { enabled: false, skipped: 'disabled' });
  assert.equal(f.calls.connects, 0);assert.equal(r.calls.reads, 0);assert.equal(f.calls.writes.length, 0);
});

test('readonly watch runs while financial BitPanel mode is disabled and persists only enum metadata', async () => {
  const f = database({ values: [['bitpanel_mode', 'disabled'], ['global_pause', true]] });
  const r = runner(f, { read: async () => {
    assert.equal(f.calls.sql.includes('BEGIN'), false, 'no database transaction surrounds provider I/O');
    return auth({ password: privateValue, body: privateValue,
    api: { status: 'DISABLED', accessToken: privateValue },
    tickets: [{ kind: 'seller', status: 'UNANSWERED', protocol: privateValue },
      { kind: 'administration', status: 'UNANSWERED', message: privateValue }], checkedAt: '2099-01-01T00:00:00.000Z' }); } });
  const result = await r.run();
  assert.equal(result.state.status, 'API_DISABLED');assert.equal(result.changed, true);
  assert.equal(result.state.checkedAt, at);assert.equal(result.state.lastChangedAt, at);
  assert.deepEqual(result.state.tickets, [{ kind: 'administration', status: 'UNANSWERED' }, { kind: 'seller', status: 'UNANSWERED' }]);
  assert.equal(JSON.stringify([f.calls.writes, r.logs, result]).includes(privateValue), false);
  assert.deepEqual(f.calls.writes.map(row => row.key), [BITPANEL_WATCH_STATE_KEY]);
  assert.equal(f.values.get('bitpanel_mode'), 'disabled');assert.equal(f.values.get('global_pause'), true);
  assert.deepEqual(f.calls.sql.filter(sql => /^(BEGIN|COMMIT)$/.test(sql)), ['BEGIN', 'COMMIT']);
  assert.deepEqual(f.calls.released, [false]);assert.equal(f.calls.unlocks, 1);
});

test('authentication and incomplete observations cannot be mistaken for an API release or a reply', async () => {
  for (const raw of [auth({ session: 'REQUIRED', status: 'REPLY_RECEIVED' }), auth({ api: { status: 'ACTIVE' } }),
    auth({ tickets: [{ kind: 'administration', status: 'REPLIED' }, { kind: 'administration', status: 'REPLIED' }] }),
    auth({ tickets: [{ kind: 'administration', status: `REPLIED ${privateValue}` }, { kind: 'seller', status: 'UNANSWERED' }] }), null]) {
    const f = database(), r = runner(f, { read: async () => raw });
    const result = await r.run();
    assert.equal(result.state.status, raw?.session === 'REQUIRED' ? 'SESSION_REQUIRED' : 'UNAVAILABLE');
    assert.equal(result.state.api.status, 'UNAVAILABLE');
    assert.equal(result.state.tickets.every(ticket => ticket.status === 'UNAVAILABLE'), true);
    assert.equal(JSON.stringify(result).includes(privateValue), false);
  }
});

test('the persisted change time and changed log only move when observed business metadata changes', async () => {
  const f = database();let tick = 0, replied = false;
  const r = runner(f, { now: () => new Date(+new Date(at) + tick++ * 1_000),
    read: async () => auth(replied ? { status: 'API_DISABLED', tickets: [{ kind: 'administration', status: 'REPLIED' }, { kind: 'seller', status: 'UNANSWERED' }] } : {}) });
  const first = await r.run(), same = await r.run();replied = true;const changed = await r.run();
  assert.equal(first.changed, true);assert.equal(same.changed, false);
  assert.equal(same.state.lastChangedAt, first.state.lastChangedAt);
  assert.notEqual(same.state.checkedAt, first.state.checkedAt);
  assert.equal(changed.changed, true);assert.equal(changed.state.status, 'REPLY_RECEIVED');
  assert.equal(changed.state.lastChangedAt, changed.state.checkedAt);
  assert.deepEqual(r.logs.map(row => row.changed), [true, false, true]);
  const access = runner(f, { read: async () => auth({ api: { status: 'API_ACCESS_CHANGED_UNVERIFIED' } }) });
  assert.equal((await access.run()).state.status, 'API_ACCESS_CHANGED_UNVERIFIED');
  assert.equal(f.calls.writes.every(row => row.key === BITPANEL_WATCH_STATE_KEY), true);
});

test('two runner instances cannot overlap on the provider and the pinned connection is released afterward', async () => {
  const f = database();let entered, finish;
  const enteredRead = new Promise(resolve => { entered = resolve; }), response = new Promise(resolve => { finish = resolve; });
  const first = runner(f, { read: async () => { entered();return response; } }), second = runner(f);
  const pending = first.run();await enteredRead;
  assert.deepEqual(await first.run(), { enabled: true, busy: true });
  assert.deepEqual(await second.run(), { enabled: true, busy: true });
  assert.equal(second.calls.reads, 0);assert.equal(f.calls.writes.length, 0);
  finish(auth());await pending;assert.equal((await second.run()).stored, true);
  assert.equal(second.calls.reads, 1);assert.equal(f.calls.unlocks, 2);assert.deepEqual(f.calls.released, [false, false, false]);
});

test('provider failure saves UNAVAILABLE, while a hard deadline aborts without a late state write or raw errors', async () => {
  const f = database(), failing = runner(f, { read: async () => { throw Error(privateValue); } });
  assert.equal((await failing.run()).state.status, 'UNAVAILABLE');
  let signal;
  const deadline = runner(f, { timeoutMs: 20, read: async (_config, options) => { signal = options.signal;return new Promise(() => {}); } });
  const timedOut = await deadline.run();
  assert.equal(timedOut.status, 'UNAVAILABLE');assert.equal(timedOut.stored, false);assert.equal(signal.aborted, true);
  assert.equal(f.calls.writes.length, 1);
  assert.equal(JSON.stringify([f.calls.writes, failing.logs, deadline.logs]).includes(privateValue), false);
  assert.equal(f.calls.unlocks, 1);assert.deepEqual(f.calls.released, [false, true]);
});

test('failed writes and uncertain unlocks discard their pinned session instead of leaking an advisory lock', async () => {
  const broken = database({ writeFailure: true }), r = runner(broken);
  assert.equal((await r.run()).code, 'STATE_UNAVAILABLE');assert.deepEqual(broken.calls.released, [true]);
  assert.equal(JSON.stringify(r.logs).includes(privateValue), false);
  const uncertain = database({ unlockFailure: true });await runner(uncertain).run();
  assert.deepEqual(uncertain.calls.released, [true]);
});

test('shutdown prevents later reads and does not persist a shutdown cancellation as a provider result', async () => {
  const f = database();let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const r = runner(f, { read: async (_config, { signal }) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve(null), { once: true });entered();
  }) });
  const pending = r.run();await started;await r.stop();
  assert.deepEqual(await pending, { enabled: true, skipped: 'stopped' });
  assert.deepEqual(await r.run(), { enabled: true, skipped: 'stopped' });
  assert.equal(f.calls.writes.length, 0);assert.equal(f.calls.unlocks, 0);assert.deepEqual(f.calls.released, [true]);
});

test('protected state reads drop extra fields and reject malformed timestamps', async () => {
  const f = database();assert.equal(await readBitPanelWatchState(f.db), null);
  f.values.set(BITPANEL_WATCH_STATE_KEY, { version: 1, checkedAt: at, lastChangedAt: at, ...auth(), password: privateValue });
  const safe = await readBitPanelWatchState(f.db);
  assert.equal(safe.status, 'API_DISABLED');assert.equal(JSON.stringify(safe).includes(privateValue), false);
  f.values.get(BITPANEL_WATCH_STATE_KEY).checkedAt = '2099-02-31T12:00:00.000Z';
  assert.equal(await readBitPanelWatchState(f.db), null);
});

function settleBefore(promise, limit = 200) {
  let timer;
  return Promise.race([promise, new Promise(resolve => { timer = setTimeout(() => resolve('HUNG'), limit); })])
    .finally(() => clearTimeout(timer));
}

test('pool acquisition and shutdown are bounded even when connect never resolves', async () => {
  let reads = 0, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const db = { pool: { connect: () => { entered();return new Promise(() => {}); } } };
  const r = createBitPanelWatchRunner({ db, config: enabled, timeoutMs: 10,
    read: async () => { reads++;return auth(); }, log: () => {} });
  const pending = r.run();
  await started;
  const stopping = r.stop();
  assert.notEqual(await settleBefore(stopping), 'HUNG');
  assert.deepEqual(await pending, { enabled: true, skipped: 'stopped' });
  assert.equal(reads, 0);
});

test('a pool client arriving after the deadline is discarded once before any query or provider read', async () => {
  let connect, released = [], queries = 0, reads = 0;
  const db = { pool: { connect: () => new Promise(resolve => { connect = resolve; }) } };
  const r = createBitPanelWatchRunner({ db, config: enabled, timeoutMs: 10,
    read: async () => { reads++;return auth(); }, log: () => {} });
  const result = await settleBefore(r.run());
  assert.notEqual(result, 'HUNG');assert.equal(result.stored, false);
  connect({ query: async () => { queries++;return { rows: [] }; }, release: value => released.push(value) });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(released, [true]);assert.equal(queries, 0);assert.equal(reads, 0);
  assert.notEqual(await settleBefore(r.stop()), 'HUNG');
});

test('a stalled advisory claim destroys the pinned connection and ignores a late acquired result', async () => {
  let finish;
  const wait = new Promise(resolve => { finish = resolve; });
  const f = database({ lockWait: wait }), r = runner(f, { timeoutMs: 10 });
  const result = await settleBefore(r.run());
  assert.notEqual(result, 'HUNG');assert.equal(result.stored, false);
  assert.deepEqual(f.calls.released, [true]);assert.equal(r.calls.configs, 0);assert.equal(r.calls.reads, 0);
  finish({ rows: [{ acquired: true }] });await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.writes.length, 0);assert.equal(f.calls.sql.length, 1);
  assert.notEqual(await settleBefore(r.stop()), 'HUNG');
});

test('stalled state writes roll back on destruction, and stalled unlocks cannot block shutdown', async () => {
  let finish;
  const writeWait = new Promise(resolve => { finish = resolve; });
  const f = database({ writeWait }), r = runner(f, { timeoutMs: 20 });
  const result = await settleBefore(r.run());
  assert.notEqual(result, 'HUNG');assert.equal(result.stored, false);
  assert.deepEqual(f.calls.released, [true]);assert.equal(f.values.has(BITPANEL_WATCH_STATE_KEY), false);
  finish({ rows: [] });await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.sql.includes('COMMIT'), false);assert.equal(f.values.has(BITPANEL_WATCH_STATE_KEY), false);
  assert.equal(r.logs.some(event => event.event === 'bitpanel_watch.observed'), false);
  const unlocking = database({ unlockWait: new Promise(() => {}) }), cleanup = runner(unlocking, { timeoutMs: 20 });
  const complete = await settleBefore(cleanup.run());
  assert.notEqual(complete, 'HUNG');assert.equal(complete.stored, true);
  assert.deepEqual(unlocking.calls.released, [true]);
  assert.notEqual(await settleBefore(cleanup.stop()), 'HUNG');
});
