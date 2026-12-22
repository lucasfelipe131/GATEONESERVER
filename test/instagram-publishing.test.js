import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { migrateDatabase } from '../src/migrations.js';
import { InstagramPublishing, validateInstagramImageUrl } from '../src/services/instagram-publishing.js';

function adapter(pg) {
  const client = handle => ({ query: async (sql, params) => {
    const result = !params && /;\s*\S/.test(sql.trim().replace(/;$/, '')) ? (await handle.exec(sql)).at(-1) : await handle.query(sql, params);
    return { ...result, rowCount: result.rowCount ?? result.affectedRows ?? result.rows.length };
  } });
  return { ...client(pg), transaction: fn => pg.transaction(tx => fn(client(tx))) };
}

test('Instagram feed publishing uses a synthetic provider, durable approvals and no financial changes', async t => {
  const pg = new PGlite({ extensions: { pgcrypto } }), db = adapter(pg), actor = randomUUID();
  let clock, config, posts, account, quota, containerStatus, onGet, reply, throwPost, committed, crashCommit;
  const transaction = db.transaction;
  db.transaction = async fn => {
    let preparing = false;
    const result = await transaction(client => fn({ query: async (sql, params) => {
      if (sql.includes("status=$2") && ['CREATING','PUBLISHING'].includes(params?.[1])) preparing = true;
      return client.query(sql, params);
    } }));
    if (preparing) {
      committed = true;
      if (crashCommit) { crashCommit = false; throw new Error('Synthetic interruption after claim commit'); }
    }
    return result;
  };
  const fetchImpl = async (url, options) => {
    const parsed = new URL(url);
    assert.ok(['graph.instagram.com','graph.facebook.com'].includes(parsed.hostname));
    assert.equal(parsed.protocol, 'https:');
    assert.equal(parsed.searchParams.has('access_token'), false);
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.headers.Authorization, 'Bearer synthetic-token');
    if (options.method === 'GET') {
      if (onGet) await onGet(parsed);
      let body;
      if (parsed.pathname.endsWith('/content_publishing_limit')) body = quota;
      else if (parsed.searchParams.get('fields') === 'status_code') body = { status_code: containerStatus };
      else { assert.equal(parsed.searchParams.get('fields'), 'id,username'); body = account; }
      return { ok: true, status: 200, json: async () => body };
    }
    assert.equal(options.method, 'POST');
    assert.equal(committed, true, 'provider POST only after a durable pre-call record');
    posts.push({ host: parsed.hostname, path: parsed.pathname, payload: JSON.parse(options.body) });
    if (throwPost) throw new Error('Synthetic timeout containing a private token');
    return reply || { ok: true, status: 200, json: async () => ({ id: parsed.pathname.endsWith('/media_publish') ? '333' : '222' }) };
  };
  const reset = async () => {
    await db.query('DELETE FROM instagram_publications');
    await db.query('DELETE FROM system_settings');
    await db.query('UPDATE instagram_dispatch_control SET not_before_at=NULL');
    clock = new Date('2026-12-22T15:00:00Z');
    config = { INSTAGRAM_PUBLISHING_ENABLED: true, GLOBAL_PAUSE: false,
      INSTAGRAM_ACCOUNT_ID: '111', INSTAGRAM_ACCESS_TOKEN: 'synthetic-token', INSTAGRAM_GRAPH_VERSION: 'v27.0',
      INSTAGRAM_LOGIN_TYPE: 'instagram', INSTAGRAM_MEDIA_ALLOWED_HOSTS: 'media.example.com' };
    posts = []; account = { id: '111', username: 'gate.synthetic', account_type: 'BUSINESS' };
    quota = { data: [{ quota_usage: 0, config: { quota_total: 50, quota_duration: 86400 } }] };
    containerStatus = 'FINISHED'; onGet = null; reply = null; throwPost = false; committed = false; crashCommit = false;
  };
  const service = () => new InstagramPublishing({ db, config, fetchImpl, now: () => clock });
  const input = () => ({ name: 'Publicação sintética', imageUrl: 'https://media.example.com/reviewed/immutable-abc123.jpg',
    caption: 'Conheça o atendimento GATE. Consulte os planos no canal oficial.', altText: 'Marca GATE em fundo azul.', isAiGenerated: true });
  const draft = async () => (await service().create(input(), actor)).post;
  const queued = async (scheduledAt) => {
    const post = await draft(), preview = await service().preview(post.id);
    await service().approve(post.id, { previewHash: preview.preview.hash, ...(scheduledAt ? { scheduledAt } : {}) }, actor);
    return post;
  };
  const row = async id => (await db.query('SELECT * FROM instagram_publications WHERE id=$1', [id])).rows[0];
  const tick = () => { clock = new Date(clock.getTime() + 60_000); };
  const finances = async () => (await db.query(`SELECT (SELECT count(*) FROM charges)::int AS charges,
    (SELECT count(*) FROM payments)::int AS payments,(SELECT count(*) FROM renewal_jobs)::int AS renewals`)).rows[0];
  try {
    await migrateDatabase(db);
    const baseline = await finances();
    await t.test('the additive migration accepts encrypted Instagram credentials and keeps previous providers', async () => {
      for (const provider of ['instagram','whatsapp','mercadopago','openai','bitpanel']) {
        await db.query('INSERT INTO integration_credentials(provider,encrypted_value) VALUES($1,$2)', [provider,'synthetic-ciphertext']);
      }
      assert.equal((await db.query('SELECT count(*)::int AS n FROM integration_credentials')).rows[0].n, 5);
      await db.query('DELETE FROM integration_credentials');
    });
    await t.test('connection test reads identity and publishing permission while disabled, paused or quota full', async () => {
      await reset(); config.INSTAGRAM_PUBLISHING_ENABLED = false; config.GLOBAL_PAUSE = true;
      config.INSTAGRAM_MEDIA_ALLOWED_HOSTS = ''; quota.data[0].quota_usage = 50;
      const result = await service().testConnection();
      assert.deepEqual(result, { ok: true, account: { id: '111', username: 'gate.synthetic' },
        message: 'Conta profissional e permissão de publicação conferidas.' });
      assert.equal(posts.length, 0);
      config.INSTAGRAM_ACCOUNT_ID = '111/attacker';
      await assert.rejects(service().testConnection(), { code: 'INSTAGRAM_ACCOUNT_ID_REQUIRED' });
    });
    await t.test('only explicit HTTPS JPEG media hosts are accepted; no arbitrary media fetch', async () => {
      await reset();
      for (const url of ['http://media.example.com/a.jpg','https://media.example.com/a.png','https://media.example.com/a.jpg?token=private',
        'https://media.example.com/a.jpg#fragment','https://user:pass@media.example.com/a.jpg','https://127.0.0.1/a.jpg',
        'https://[::1]/a.jpg','https://2130706433/a.jpg','https://media.example.com.attacker.net/a.jpg',
        'https://media.example.com:8443/a.jpg','https://private.internal/a.jpg']) {
        assert.throws(() => validateInstagramImageUrl(url, config), { code: 'INSTAGRAM_IMAGE_URL_INVALID' });
      }
      assert.equal(validateInstagramImageUrl(input().imageUrl, config), input().imageUrl);
      assert.equal(posts.length, 0);
      config.INSTAGRAM_MEDIA_ALLOWED_HOSTS = '*';
      assert.equal((await service().readiness()).missing.includes('INSTAGRAM_MEDIA_HOSTS_REQUIRED'), true);
    });
    await t.test('disabled publishing permits drafts, but approval and provider calls stay blocked', async () => {
      await reset(); config.INSTAGRAM_PUBLISHING_ENABLED = false;
      const post = await draft(), preview = await service().preview(post.id);
      assert.equal(preview.readiness.ready, false);
      assert.equal(preview.preview.account, null);
      await assert.rejects(service().approve(post.id, { previewHash: preview.preview.hash }, actor), { code: 'INSTAGRAM_PUBLISHING_DISABLED' });
      assert.equal((await service().processNext()).reason, 'INSTAGRAM_PUBLISHING_DISABLED');
      assert.equal(posts.length, 0);
    });
    await t.test('preview verifies professional identity and publishing permission without posting', async () => {
      await reset(); const post = await draft();
      let preview = await service().preview(post.id);
      assert.equal(preview.readiness.ready, true);
      assert.equal(preview.preview.account.id, '111');
      assert.equal(preview.preview.caption, input().caption);
      assert.equal(preview.preview.isAiGenerated, true);
      assert.equal(preview.readiness.requiresImmutableImage, true);
      account.id = '999'; preview = await service().preview(post.id);
      assert.ok(preview.readiness.missing.includes('INSTAGRAM_ACCOUNT_MISMATCH'));
      account.id = '111'; quota = { data: [] };
      assert.equal((await service().preview(post.id)).readiness.ready, false);
      quota = { data: [{ quota_usage: 0 }] };
      assert.ok((await service().preview(post.id)).readiness.missing.includes('INSTAGRAM_PUBLISH_PERMISSION_UNVERIFIED'));
      assert.equal(posts.length, 0);
    });
    await t.test('approval binds exact caption, image, AI disclosure and account', async () => {
      await reset(); const post = await draft(), before = await service().preview(post.id);
      await service().updateDraft(post.id, { ...input(), caption: 'Legenda alterada.' }, actor);
      await assert.rejects(service().approve(post.id, { previewHash: before.preview.hash }, actor), { code: 'INSTAGRAM_PREVIEW_STALE' });
      const latest = await service().preview(post.id); config.INSTAGRAM_ACCOUNT_ID = '999'; account.id = '999';
      await assert.rejects(service().approve(post.id, { previewHash: latest.preview.hash }, actor), { code: 'INSTAGRAM_PREVIEW_STALE' });
      assert.equal(posts.length, 0);
    });
    await t.test('future scheduling creates no container until due, then publishes exactly one reviewed image', async () => {
      await reset(); const post = await queued(new Date(clock.getTime() + 86400000).toISOString());
      assert.equal((await service().processNext()).reason, 'INSTAGRAM_IDLE'); assert.equal(posts.length, 0);
      clock = new Date(clock.getTime() + 86400000);
      assert.equal((await service().processNext()).status, 'PROCESSING');
      assert.equal(posts.length, 1); assert.equal(posts[0].path, '/v27.0/111/media');
      assert.deepEqual(posts[0].payload, { image_url: input().imageUrl, caption: input().caption, alt_text: input().altText, is_ai_generated: true });
      assert.equal((await service().processNext()).reason, 'INSTAGRAM_RATE_LIMIT');
      tick(); assert.equal((await service().processNext()).status, 'PUBLISHED');
      assert.equal(posts.length, 2); assert.deepEqual(posts[1].payload, { creation_id: '222' });
      assert.equal((await row(post.id)).provider_media_id, '333');
      tick(); assert.equal((await service().processNext()).reason, 'INSTAGRAM_IDLE'); assert.equal(posts.length, 2);
      await assert.rejects(service().cancel(post.id, actor), { code: 'INSTAGRAM_ALREADY_PUBLISHED' });
    });
    await t.test('Facebook Login uses only the fixed Facebook host with the same API flow', async () => {
      await reset(); config.INSTAGRAM_LOGIN_TYPE = 'facebook'; await queued();
      await service().processNext(); tick(); await service().processNext();
      assert.equal(posts.length, 2); assert.ok(posts.every(post => post.host === 'graph.facebook.com'));
    });
    await t.test('cancellation and global pause prevent pending publication', async () => {
      await reset(); let post = await queued(); await service().cancel(post.id, actor);
      assert.equal((await service().processNext()).reason, 'INSTAGRAM_IDLE'); assert.equal(posts.length, 0);
      await reset(); post = await queued(); await service().processNext();
      await db.query("INSERT INTO system_settings(key,value) VALUES('global_pause','true'::jsonb)"); tick();
      assert.equal((await service().processNext()).reason, 'GLOBAL_PAUSE'); assert.equal(posts.length, 1);
      await service().cancel(post.id, actor); assert.equal((await row(post.id)).status, 'CANCELLED');
    });
    await t.test('content or account changed after approval never reaches the provider', async () => {
      await reset(); let post = await queued();
      await db.query("UPDATE instagram_publications SET caption='Outra legenda' WHERE id=$1", [post.id]);
      assert.equal((await service().processNext()).reason, 'INSTAGRAM_APPROVAL_CHANGED'); assert.equal(posts.length, 0);
      await reset(); post = await queued(); config.INSTAGRAM_ACCOUNT_ID = '999'; account.id = '999';
      assert.equal((await service().processNext()).reason, 'INSTAGRAM_APPROVAL_CHANGED'); assert.equal(posts.length, 0);
    });
    await t.test('capacity is read from provider instead of assuming a fixed publishing quota', async () => {
      await reset(); await queued(); quota.data[0].quota_usage = 50;
      assert.equal((await service().processNext()).reason, 'INSTAGRAM_PUBLISHING_LIMIT'); assert.equal(posts.length, 0);
    });
    await t.test('pause arriving during the account GET is checked immediately before POST', async () => {
      await reset(); await queued();
      onGet = async url => { if (url.pathname.endsWith('/content_publishing_limit')) config.GLOBAL_PAUSE = true; };
      assert.equal((await service().processNext()).reason, 'GLOBAL_PAUSE'); assert.equal(posts.length, 0);
    });
    await t.test('a sender change during provider reads cannot redirect an approved publication', async () => {
      await reset(); await queued();
      onGet = async url => { if (url.pathname.endsWith('/content_publishing_limit')) config.INSTAGRAM_ACCOUNT_ID = '999'; };
      assert.equal((await service().processNext()).reason, 'INSTAGRAM_APPROVAL_CHANGED'); assert.equal(posts.length, 0);
    });
    await t.test('unknown create outcome enters review and never creates another container', async () => {
      await reset(); const post = await queued(); throwPost = true;
      assert.equal((await service().processNext()).status, 'REVIEW'); assert.equal(posts.length, 1);
      throwPost = false; tick(); assert.equal((await service().processNext()).reason, 'INSTAGRAM_IDLE');
      assert.equal((await row(post.id)).container_id, null); assert.equal(posts.length, 1);
    });
    await t.test('ambiguous publish uses read-only reconciliation, even when paused or quota exhausted', async () => {
      await reset(); const post = await queued(); await service().processNext(); tick(); throwPost = true;
      assert.equal((await service().processNext()).status, 'REVIEW'); assert.equal(posts.length, 2);
      throwPost = false; tick(); assert.equal((await service().processNext()).reason, 'INSTAGRAM_IDLE');
      await assert.rejects(service().cancel(post.id, actor), { code: 'INSTAGRAM_PUBLISH_UNCERTAIN' });
      let result = await service().reconcile(post.id, actor);
      assert.equal(result.confirmed, false); assert.equal(result.providerStatus, 'FINISHED'); assert.equal(posts.length, 2);
      containerStatus = 'PUBLISHED'; quota.data[0].quota_usage = 50; config.GLOBAL_PAUSE = true; config.INSTAGRAM_PUBLISHING_ENABLED = false;
      result = await service().reconcile(post.id, actor);
      assert.equal(result.confirmed, true); assert.equal(result.post.status, 'PUBLISHED');
      assert.equal(result.post.providerPublished, true); assert.equal(result.post.providerMediaId, null); assert.equal(posts.length, 2);
    });
    await t.test('interruption after claim commit becomes review without any repeated POST', async () => {
      await reset(); const post = await queued(); crashCommit = true;
      await assert.rejects(service().processNext(), /Synthetic interruption/); assert.equal((await row(post.id)).status, 'CREATING');
      clock = new Date(clock.getTime() + 61_000); await service().processNext();
      assert.equal((await row(post.id)).status, 'REVIEW'); assert.equal(posts.length, 0);
    });
    await t.test('containers still processing are checked once per minute for at most five checks', async () => {
      await reset(); const post = await queued(); await service().processNext(); containerStatus = 'IN_PROGRESS';
      for (let i = 0; i < 5; i++) { tick(); await service().processNext(); }
      assert.equal((await row(post.id)).status, 'FAILED'); assert.equal((await row(post.id)).error_code, 'INSTAGRAM_PROCESSING_TIMEOUT');
      assert.equal((await row(post.id)).status_checks, 5); assert.equal(posts.length, 1);
    });
    await t.test('provider rejection and unsupported container status never publish', async () => {
      await reset(); await queued(); reply = { ok: false, status: 400, json: async () => ({ error: { message: 'synthetic-private-token' } }) };
      let result = await service().processNext(); assert.equal(result.status, 'FAILED'); assert.equal(result.reason, 'INSTAGRAM_CONTAINER_REJECTED');
      assert.equal(JSON.stringify(result).includes('synthetic-private-token'), false);
      await reset(); await queued(); await service().processNext(); tick(); containerStatus = 'UNKNOWN_NEW_PROVIDER_STATUS';
      result = await service().processNext(); assert.equal(result.status, 'REVIEW'); assert.equal(posts.length, 1);
    });
    await t.test('queued posts remain visible after more than one hundred drafts', async () => {
      await reset(); const post = await queued();
      for (let i = 0; i < 102; i++) await draft();
      const listing = await service().list(); assert.ok(listing.items.some(item => item.id === post.id));
      await service().cancel(post.id, actor); assert.equal((await row(post.id)).status, 'CANCELLED');
    });
    assert.deepEqual(await finances(), baseline);
  } finally { await pg.close(); }
});
