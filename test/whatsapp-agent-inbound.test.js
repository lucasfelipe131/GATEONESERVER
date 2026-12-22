import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { migrateDatabase } from '../src/migrations.js';
import { handleAgentInboundMessage } from '../src/services/whatsapp-agent-inbound.js';
import { agentDeliveryEligibility } from '../src/services/whatsapp-agent-delivery.js';
import { PgConversationAgentRepository } from '../src/services/conversation-operations.js';

const adapter = pg => {
  const client = handle => ({ query: async (sql, params) => {
    const r = !params && /;\s*\S/.test(sql.trim().replace(/;$/, '')) ? (await handle.exec(sql)).at(-1) : await handle.query(sql, params);
    return { ...r, rowCount: r.rowCount ?? r.affectedRows ?? r.rows.length };
  } });
  return { ...client(pg), transaction: fn => pg.transaction(tx => fn(client(tx))) };
};

test('Cloud agent intake and delivery use durable receipts and mocked queues only', async t => {
  const pg = new PGlite({ extensions: { pgcrypto } }), db = adapter(pg);
  const config = { GLOBAL_PAUSE: false, AI_GROWTH_ENABLED: true };
  let sequence = 0, queued = new Map(), queueFailure = null;
  const queues = { messages: { add: async (name, data, options) => {
    const job = { id: options.jobId, name, data: structuredClone(data), opts: options };
    if (queueFailure === 'before') { queueFailure = null; throw new Error('Synthetic enqueue unavailable'); }
    if (!queued.has(job.id)) queued.set(job.id, job);
    if (queueFailure === 'after') { queueFailure = null; throw new Error('Synthetic enqueue response lost'); }
    return queued.get(job.id);
  } } };
  const inbound = patch => ({ id: `wamid.synthetic-${++sequence}`, from: `551198888${String(sequence).padStart(4, '0')}`,
    text: 'Quero conhecer os planos', type: 'text', timestamp: String(Math.floor(Date.now() / 1000)), ...patch });
  const turn = async () => ({ handled: true, customer_id: null, response_text: 'Olá! Em qual aparelho você quer usar?', outcome: 'GROWTH_QUALIFICATION' });
  const run = (message, processConversation = turn, other = {}) => handleAgentInboundMessage({ db, queues, config, inbound: message, processConversation, ...other });
  const receipt = async id => (await db.query("SELECT * FROM webhook_events WHERE provider='whatsapp_agent' AND provider_event_id=$1", [id])).rows[0];
  const jobFor = message => [...queued.values()].find(job => job.data.inboundMessageId === message.id);
  const customer = async phone => {
    const id = randomUUID();
    await db.query("INSERT INTO customers(id,name,whatsapp_e164,status,consent_contact) VALUES($1,'Synthetic contact',$2,'lead',true)", [id, phone]);
    return id;
  };
  try {
    await migrateDatabase(db);
    await t.test('unmatched contact does not create customer or payment; response is bound and enqueued once', async () => {
      const message = inbound(); let calls = 0;
      const process = async input => {
        calls++;
        assert.equal(input.conversationId, `whatsapp:${message.from}`);
        assert.deepEqual(input.identity, { type: 'WHATSAPP', value: message.from, provider: 'whatsapp' });
        return turn();
      };
      assert.equal((await run(message, process)).queued, true);
      assert.equal((await run(message, process)).duplicate, true);
      assert.equal(calls, 1);
      assert.equal((await db.query('SELECT count(*)::int n FROM customers')).rows[0].n, 0);
      assert.equal((await db.query('SELECT count(*)::int n FROM charges')).rows[0].n, 0);
      const logs = (await db.query('SELECT * FROM message_logs WHERE provider_id=$1', [message.id])).rows;
      assert.equal(logs.length, 1); assert.equal(logs[0].customer_id, null);
      const job = jobFor(message);
      assert.match(job.id, /^agent-reply-[a-f0-9]{64}$/); assert.equal(job.opts.attempts, 1);
      assert.ok(job.opts.removeOnComplete.age > 86400); assert.equal(job.opts.removeOnFail, false);
      assert.deepEqual(await agentDeliveryEligibility({ db, job }), { allowed: true, reason: null });
    });
    await t.test('enqueue failure leaves receipt pending and retry keeps one inbound log and stable job ID', async () => {
      for (const mode of ['before', 'after']) {
        const message = inbound(); queueFailure = mode;
        await assert.rejects(run(message), { code: 'AGENT_INBOUND_UNAVAILABLE', statusCode: 503 });
        assert.equal((await receipt(message.id)).processed_at, null);
        assert.equal((await run(message)).queued, true);
        assert.equal([...queued.values()].filter(job => job.data.inboundMessageId === message.id).length, 1);
        assert.equal((await db.query('SELECT count(*)::int n FROM message_logs WHERE provider_id=$1', [message.id])).rows[0].n, 1);
      }
    });
    await t.test('concurrent delivery and busy conversation are retried, never marked processed prematurely', async () => {
      const message = inbound(); let enter, finish;
      const entered = new Promise(resolve => { enter = resolve; });
      const pending = new Promise(resolve => { finish = resolve; });
      const first = run(message, async () => { enter(); await pending; return turn(); });
      await entered;
      await assert.rejects(run(message), { code: 'TURN_IN_PROGRESS' });
      assert.equal((await receipt(message.id)).processed_at, null);
      finish(); await first;
      const busy = inbound();
      await assert.rejects(run(busy, async () => ({ outcome: 'TURN_IN_PROGRESS' })), { code: 'TURN_IN_PROGRESS' });
      assert.equal((await receipt(busy.id)).processed_at, null);
      assert.equal((await run(busy)).queued, true);
    });
    await t.test('DB acknowledgement lost after enqueue cannot create another delivery', async () => {
      const message = inbound(), transaction = db.transaction; let armed = true;
      db.transaction = fn => transaction(client => fn({ query: async (sql, params) => {
        if (armed && sql.includes('processed_at=now()')) { armed = false; throw new Error('Synthetic DB acknowledgement lost'); }
        return client.query(sql, params);
      } }));
      try {
        await assert.rejects(run(message), { code: 'AGENT_INBOUND_UNAVAILABLE' });
        assert.equal((await receipt(message.id)).processed_at, null);
        assert.equal([...queued.values()].filter(job => job.data.inboundMessageId === message.id).length, 1);
        await run(message);
        assert.equal([...queued.values()].filter(job => job.data.inboundMessageId === message.id).length, 1);
        assert.ok((await receipt(message.id)).processed_at);
      } finally { db.transaction = transaction; }
    });
    await t.test('old, future and missing timestamps never run the agent; malformed identities do not enter the ledger', async () => {
      for (const timestamp of [String(Math.floor(Date.now() / 1000) - 86401), String(Math.floor(Date.now() / 1000) + 600), undefined, 'not-a-time']) {
        const message = inbound({ timestamp });
        const result = await run(message, async () => { throw new Error('OLD_MESSAGES_MUST_NOT_ACTUATE'); });
        assert.equal(result.queued, false); assert.equal(result.suppressed, true); assert.ok((await receipt(message.id)).processed_at);
      }
      const malformed = inbound({ from: 'not-a-phone' });
      assert.equal((await run(malformed)).reason, 'INVALID_INBOUND_MESSAGE'); assert.equal(await receipt(malformed.id), undefined);
    });
    await t.test('PDF/document and audio content cannot be interpreted as text requesting payment', async () => {
      for (const type of ['document', 'audio', 'image']) {
        const message = inbound({ type, text: 'Quero pagar o plano anual' });
        await run(message, async input => {
          assert.equal(input.text, ''); assert.notEqual(input.contentType, 'TEXT'); return turn();
        });
      }
      const message = inbound({ type: 'reaction' });
      assert.equal((await run(message, async () => { throw new Error('NO_REACTION_ACTION'); })).reason, 'UNSUPPORTED_CONTENT_TYPE');
    });
    await t.test('receipt ID cannot be replayed for another recipient or altered text', async () => {
      const message = inbound(); await run(message);
      await assert.rejects(run({ ...message, text: 'Quero renovar anual' }), { code: 'INBOUND_RECEIPT_CONFLICT' });
      await assert.rejects(run({ ...message, from: '5511988889999' }), { code: 'INBOUND_RECEIPT_CONFLICT' });
    });
    await t.test('withdrawal revokes every phone alias and the growth profile; only its bound acknowledgement is permitted', async () => {
      const message = inbound({ text: 'SAIR' }), older = message.from.slice(0, 4) + message.from.slice(5);
      const ids = [await customer(message.from), await customer(`+${message.from}`), await customer(older)];
      await run(message, async () => { throw new Error('OPT_OUT_MUST_PRECEDE_AGENT'); });
      const rows = (await db.query('SELECT id,opt_out_at,consent_contact FROM customers WHERE id=ANY($1::uuid[])', [ids])).rows;
      assert.equal(rows.length, 3); assert.ok(rows.every(row => row.opt_out_at && !row.consent_contact));
      const profile = (await db.query('SELECT * FROM growth_lead_profiles WHERE whatsapp_e164=$1', [message.from])).rows[0];
      assert.equal(profile.stage, 'OPTED_OUT'); assert.equal(profile.contact_opt_out, true);
      assert.equal((await agentDeliveryEligibility({ db, job: jobFor(message) })).allowed, true);
      const tampered = structuredClone(jobFor(message)); tampered.data.text = 'Plano renovado.';
      assert.equal((await agentDeliveryEligibility({ db, job: tampered })).allowed, false);
      const next = inbound({ from: message.from, text: 'Oi' }); await run(next);
      assert.equal((await agentDeliveryEligibility({ db, job: jobFor(next) })).allowed, false);
      assert.ok((await db.query('SELECT opt_out_at FROM customers WHERE id=$1', [ids[0]])).rows[0].opt_out_at);
    });
    await t.test('an opt-out arriving after enqueue blocks the earlier response', async () => {
      const message = inbound(); await run(message); const first = jobFor(message);
      await run(inbound({ from: message.from, text: 'PARAR' }));
      assert.equal((await agentDeliveryEligibility({ db, job: first })).reason, 'CONTACT_OPTED_OUT');
    });
    await t.test('new aliases or changed customer binding block queued private responses', async () => {
      const message = inbound(), id = await customer(message.from);
      await run(message, async () => ({ ...(await turn()), customer_id: id }));
      assert.equal((await agentDeliveryEligibility({ db, job: jobFor(message) })).allowed, true);
      await customer(`+${message.from}`);
      assert.equal((await agentDeliveryEligibility({ db, job: jobFor(message) })).reason, 'AMBIGUOUS_AGENT_RECIPIENT');
    });
    await t.test('jobs cannot extend the window, replace their content or forge acknowledgement permission', async () => {
      const message = inbound(); await run(message); const job = jobFor(message);
      const expired = new Date(new Date(job.data.conversationWindowExpiresAt).getTime() + 1);
      assert.equal((await agentDeliveryEligibility({ db, job, now: expired })).reason, 'MESSAGE_OUTSIDE_REPLY_WINDOW');
      for (const patch of [{ text: 'Texto alterado' }, { isOptOutAcknowledgement: true }, { to: '5511988889998' },
        { conversationWindowExpiresAt: new Date(Date.now() + 3 * 86400000).toISOString() }]) {
        const altered = structuredClone(job); Object.assign(altered.data, patch);
        assert.equal((await agentDeliveryEligibility({ db, job: altered })).allowed, false);
      }
    });
    await t.test('human handoff suppresses an earlier queued reply and preserves one generic initial acknowledgement', async () => {
      const message = inbound(); await run(message); const first = jobFor(message);
      const repository = new PgConversationAgentRepository(db);
      const handoff = await repository.requestHandoff({ conversation_id: `whatsapp:${message.from}`,
        customer_id: null, correlation_id: randomUUID(), reason: 'HUMAN_REQUEST', idempotency_key: `human:${message.id}` });
      assert.equal((await agentDeliveryEligibility({ db, job: first })).reason, 'HUMAN_HANDOFF_ACTIVE');
      const request = inbound({ from: message.from, text: 'ATENDENTE' });
      const ack = () => ({ handled: true, outcome: 'HANDOFF_CREATED', response_facts: { handoff_id: handoff.handoff_id }, response_text: 'Do not forward this operational context.' });
      await run(request, ack);
      const acknowledgement = jobFor(request);
      assert.equal(acknowledgement.data.text, 'Certo. Encaminhei seu pedido para a equipe. Vou aguardar o atendimento por aqui.');
      assert.equal((await agentDeliveryEligibility({ db, job: acknowledgement })).allowed, true);
      const retried = inbound({ from: message.from, text: 'ATENDENTE' }); queueFailure = 'before';
      await assert.rejects(run(retried, ack), { code: 'AGENT_INBOUND_UNAVAILABLE' });
      await run(retried, async () => ({ outcome: 'HANDOFF_CREATED', handled: true, duplicate: true,
        suppress_reply: true, response_text: '', response_facts: { handoff_id: handoff.handoff_id } }));
      assert.equal(jobFor(retried).data.text, acknowledgement.data.text);
      await db.query(`UPDATE conversation_handoffs SET intent=jsonb_build_object('last_human_activity_at',now()) WHERE handoff_id=$1`, [handoff.handoff_id]);
      assert.equal((await agentDeliveryEligibility({ db, job: acknowledgement })).reason, 'HUMAN_ALREADY_REPLIED');
      const silent = inbound({ from: message.from });
      assert.equal((await run(silent, async () => ({ handled: true, outcome: 'HANDOFF_PENDING', suppress_reply: true, response_text: '' }))).suppressed, true);
      assert.equal(jobFor(silent), undefined);
    });
    await t.test('pause stops actions but withdrawal is still persisted without sending', async () => {
      await db.query("INSERT INTO system_settings(key,value) VALUES('global_pause','true') ON CONFLICT(key) DO UPDATE SET value='true'");
      const message = inbound(); assert.equal((await run(message, async () => { throw new Error('PAUSED'); })).reason, 'GLOBAL_PAUSE');
      const stop = inbound({ text: 'SAIR' }); await run(stop);
      assert.equal((await db.query('SELECT contact_opt_out FROM growth_lead_profiles WHERE whatsapp_e164=$1', [stop.from])).rows[0].contact_opt_out, true);
      assert.equal(jobFor(stop), undefined);
      await db.query("UPDATE system_settings SET value='false' WHERE key='global_pause'");
    });
    await t.test('long processing cannot enqueue a reply after its window closes', async () => {
      const current = new Date(), message = inbound({ timestamp: String(Math.floor(current.getTime() / 1000) - 86390) });
      let clock = current;
      const result = await run(message, async () => { clock = new Date(current.getTime() + 20000); return turn(); }, { now: () => clock });
      assert.equal(result.reason, 'MESSAGE_OUTSIDE_REPLY_WINDOW'); assert.equal(jobFor(message), undefined);
    });
  } finally { await pg.close(); }
});
