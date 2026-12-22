import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { z } from 'zod';
import { audit } from '../audit.js';
import { getSetting } from '../db.js';

const fail = (code, statusCode = 409) => Object.assign(new Error(code), { code, statusCode });
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const hash = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const numericId = value => typeof value === 'string' && /^[1-9]\d{0,30}$/.test(value);
const postId = value => { if (!z.uuid().safeParse(value).success) throw fail('INSTAGRAM_INVALID_ID', 400); return value; };
const actor = value => { if (typeof value !== 'string' || !value.trim() || value.length > 120) throw fail('INSTAGRAM_ACTOR_REQUIRED', 400); return value; };
const definitionSchema = z.object({
  name: z.string().trim().min(1).max(120),
  imageUrl: z.string().trim().min(1).max(2048),
  caption: z.string().trim().min(1).max(2200),
  altText: z.string().trim().max(1000).default(''),
  isAiGenerated: z.boolean().default(false)
}).strict();
const definition = row => ({ name: row.name, imageUrl: row.image_url, caption: row.caption,
  altText: row.alt_text, isAiGenerated: row.is_ai_generated });
const view = row => ({ id: row.id, ...definition(row), status: row.status,
  scheduledAt: row.scheduled_at, approvedAt: row.approved_at, createdAt: row.created_at,
  updatedAt: row.updated_at, publishedAt: row.published_at, containerId: row.container_id,
  providerMediaId: row.provider_media_id, providerPublished: row.provider_published,
  errorCode: row.error_code, statusChecks: row.status_checks });
const sender = config => ({ accountId: String(config.INSTAGRAM_ACCOUNT_ID || ''),
  loginType: config.INSTAGRAM_LOGIN_TYPE || 'instagram', graphVersion: config.INSTAGRAM_GRAPH_VERSION });

function publicHostname(value) {
  return typeof value === 'string' && value.length <= 253 && !isIP(value) &&
    /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(value) && value.includes('.') &&
    !value.includes('..') && !/(?:^|\.)(?:localhost|local|internal|invalid|test|lan|home|onion)$/i.test(value);
}

export function instagramMediaHosts(config) {
  const raw = config.INSTAGRAM_MEDIA_ALLOWED_HOSTS;
  const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  const hosts = values.map(value => String(value).trim().toLowerCase()).filter(Boolean);
  return hosts.length && hosts.length <= 30 && hosts.every(publicHostname) ? [...new Set(hosts)] : [];
}

export function validateInstagramImageUrl(value, config) {
  let url;
  try { url = new URL(value); } catch { throw fail('INSTAGRAM_IMAGE_URL_INVALID', 400); }
  // The app never fetches a supplied media URL. Only Meta downloads it after
  // approval; hosts must be explicitly trusted, public, and serve immutable JPEGs.
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash ||
      !publicHostname(url.hostname) || !instagramMediaHosts(config).includes(url.hostname.toLowerCase()) ||
      !/\.jpe?g$/i.test(url.pathname) || /[^\x21-\x7e]/.test(value)) throw fail('INSTAGRAM_IMAGE_URL_INVALID', 400);
  return url.toString();
}

export class InstagramPublishing {
  constructor({ db, config, fetchImpl = globalThis.fetch, now = () => new Date() }) {
    Object.assign(this, { db, config, fetchImpl, now });
  }

  time() {
    const value = new Date(this.now());
    if (!Number.isFinite(value.getTime())) throw fail('INSTAGRAM_CLOCK_INVALID');
    return value;
  }

  async readiness(client = this.db) {
    const missing = [], configured = sender(this.config), enabled = this.config.INSTAGRAM_PUBLISHING_ENABLED === true;
    if (!enabled) missing.push('INSTAGRAM_PUBLISHING_DISABLED');
    if (await getSetting(client, 'global_pause', this.config.GLOBAL_PAUSE ?? true)) missing.push('GLOBAL_PAUSE');
    if (!numericId(configured.accountId)) missing.push('INSTAGRAM_ACCOUNT_ID_REQUIRED');
    if (!['instagram', 'facebook'].includes(configured.loginType)) missing.push('INSTAGRAM_LOGIN_TYPE_INVALID');
    if (!/^v[1-9]\d{0,2}\.\d{1,2}$/.test(configured.graphVersion || '')) missing.push('INSTAGRAM_GRAPH_VERSION_REQUIRED');
    const token = this.config.INSTAGRAM_ACCESS_TOKEN;
    if (typeof token !== 'string' || !token.trim() || token.length > 8192 || /[\x00-\x20\x7f]/.test(token)) missing.push('INSTAGRAM_ACCESS_TOKEN_REQUIRED');
    if (!instagramMediaHosts(this.config).length) missing.push('INSTAGRAM_MEDIA_HOSTS_REQUIRED');
    return { enabled, ready: !missing.length, missing, supportedMedia: 'FEED_JPEG',
      mediaValidation: 'META_VALIDATES_BEFORE_PUBLISH', requiresImmutableImage: true };
  }

  endpoint(path, fields) {
    const configured = sender(this.config);
    if (!numericId(configured.accountId) || !['instagram', 'facebook'].includes(configured.loginType) ||
        !/^v[1-9]\d{0,2}\.\d{1,2}$/.test(configured.graphVersion || '') || !/^[1-9]\d{0,30}(?:\/[a-z_]+)?$/.test(path)) throw fail('INSTAGRAM_CONFIG_INVALID');
    const host = configured.loginType === 'instagram' ? 'graph.instagram.com' : 'graph.facebook.com';
    const url = new URL(`https://${host}/${configured.graphVersion}/${path}`);
    if (fields) url.search = new URLSearchParams({ fields }).toString();
    return url.toString();
  }

  async get(path, fields) {
    let response, body;
    try {
      response = await this.fetchImpl(this.endpoint(path, fields), { method: 'GET', redirect: 'error',
        signal: AbortSignal.timeout(10_000), headers: { Authorization: `Bearer ${this.config.INSTAGRAM_ACCESS_TOKEN}` } });
      body = await response.json();
    } catch { throw fail('INSTAGRAM_PROVIDER_UNAVAILABLE'); }
    if (!response.ok || !body || typeof body !== 'object' || Array.isArray(body)) throw fail('INSTAGRAM_PROVIDER_UNAVAILABLE');
    return body;
  }

  async verifyAccount({ requireCapacity = true } = {}) {
    const configured = sender(this.config);
    const account = await this.get(configured.accountId, 'id,username');
    if (account.id !== configured.accountId || typeof account.username !== 'string' ||
        !/^[a-z0-9._]{1,30}$/i.test(account.username)) throw fail('INSTAGRAM_ACCOUNT_MISMATCH');
    // This endpoint requires content-publishing permission as well as basic
    // access. Do not assume that a readable profile grants permission to post.
    const limit = await this.get(`${configured.accountId}/content_publishing_limit`, 'quota_usage,config');
    const quota = limit.data?.length === 1 ? limit.data[0] : null;
    if (!quota || !Number.isInteger(quota.quota_usage) || quota.quota_usage < 0 ||
        !Number.isInteger(quota.config?.quota_total) || quota.config.quota_total < 1 || quota.config.quota_total > 1000 ||
        !Number.isInteger(quota.config.quota_duration) || quota.config.quota_duration !== 86400) throw fail('INSTAGRAM_PUBLISH_PERMISSION_UNVERIFIED');
    if (requireCapacity && quota.quota_usage >= quota.config.quota_total) throw fail('INSTAGRAM_PUBLISHING_LIMIT');
    return { id: account.id, username: account.username };
  }

  async testConnection() {
    const readiness = await this.readiness();
    const missing = readiness.missing.filter(code => ![
      'GLOBAL_PAUSE','INSTAGRAM_PUBLISHING_DISABLED','INSTAGRAM_MEDIA_HOSTS_REQUIRED'
    ].includes(code));
    if (missing.length) throw fail(missing[0]);
    const account = await this.verifyAccount({ requireCapacity: false });
    return { ok: true, account: { id: account.id, username: account.username },
      message: 'Conta profissional e permissão de publicação conferidas.' };
  }

  async row(client, id, lock = false) {
    const result = (await client.query(`SELECT * FROM instagram_publications WHERE id=$1${lock ? ' FOR UPDATE' : ''}`, [postId(id)])).rows[0];
    if (!result) throw fail('INSTAGRAM_POST_NOT_FOUND', 404);
    return result;
  }

  async list() {
    const result = await this.db.query(`WITH visible AS (
      SELECT * FROM instagram_publications WHERE status IN ('QUEUED','CREATING','PROCESSING','PUBLISHING','REVIEW')
      UNION ALL (SELECT * FROM instagram_publications WHERE status NOT IN ('QUEUED','CREATING','PROCESSING','PUBLISHING','REVIEW') ORDER BY created_at DESC,id LIMIT 100)
      ) SELECT * FROM visible ORDER BY scheduled_at NULLS LAST,created_at DESC,id`);
    return { items: result.rows.map(view), readiness: await this.readiness() };
  }

  parseDefinition(input) {
    const result = definitionSchema.safeParse(input);
    if (!result.success || (result.data.caption.match(/#[\p{L}\p{N}_]+/gu) || []).length > 30) throw fail('INSTAGRAM_DEFINITION_INVALID', 400);
    return { ...result.data, imageUrl: validateInstagramImageUrl(result.data.imageUrl, this.config) };
  }

  async create(input, actorId) {
    actor(actorId);
    const value = this.parseDefinition(input), now = this.time();
    return this.db.transaction(async client => {
      const post = (await client.query(`INSERT INTO instagram_publications
        (name,image_url,caption,alt_text,is_ai_generated,created_by,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$7) RETURNING *`,
      [value.name,value.imageUrl,value.caption,value.altText,value.isAiGenerated,actorId,now])).rows[0];
      await this.record(client, post, 'created', actorId);
      return { post: view(post) };
    });
  }

  async updateDraft(id, input, actorId) {
    actor(actorId);
    const value = this.parseDefinition(input);
    return this.db.transaction(async client => {
      const before = await this.row(client, id, true);
      if (before.status !== 'DRAFT') throw fail('INSTAGRAM_NOT_DRAFT');
      const post = (await client.query(`UPDATE instagram_publications SET name=$2,image_url=$3,caption=$4,
        alt_text=$5,is_ai_generated=$6,updated_at=$7 WHERE id=$1 RETURNING *`,
      [before.id,value.name,value.imageUrl,value.caption,value.altText,value.isAiGenerated,this.time()])).rows[0];
      await this.record(client, post, 'updated', actorId);
      return { post: view(post) };
    });
  }

  async snapshot(client, post) {
    const readiness = await this.readiness(client);
    try { validateInstagramImageUrl(post.image_url, this.config); }
    catch { readiness.missing.push('INSTAGRAM_IMAGE_URL_INVALID'); }
    let account = null;
    if (!readiness.missing.length) {
      try { account = await this.verifyAccount(); }
      catch (error) { readiness.missing.push(error.code || 'INSTAGRAM_PROVIDER_UNAVAILABLE'); }
    }
    readiness.ready = !readiness.missing.length;
    const value = { definition: definition(post), sender: sender(this.config), account };
    return { value, hash: hash(value), readiness };
  }

  async preview(id) {
    const post = await this.row(this.db, id), snapshot = await this.snapshot(this.db, post);
    return { post: view(post), preview: { hash: snapshot.hash, ...definition(post), account: snapshot.value.account }, readiness: snapshot.readiness };
  }

  async approve(id, input, actorId) {
    actor(actorId);
    const parsed = z.object({ previewHash: z.string().regex(/^[a-f0-9]{64}$/),
      scheduledAt: z.iso.datetime({ offset: true }).optional() }).strict().safeParse(input);
    if (!parsed.success) throw fail('INSTAGRAM_APPROVAL_INVALID', 400);
    const now = this.time(), scheduled = parsed.data.scheduledAt ? new Date(parsed.data.scheduledAt) : now;
    if (scheduled < now || scheduled.getTime() - now.getTime() > 90 * 86400000) throw fail('INSTAGRAM_SCHEDULE_INVALID', 400);
    return this.db.transaction(async client => {
      const before = await this.row(client, id, true);
      if (before.status !== 'DRAFT') throw fail('INSTAGRAM_NOT_DRAFT');
      const snapshot = await this.snapshot(client, before);
      if (!snapshot.readiness.ready) throw fail(snapshot.readiness.missing[0]);
      if (snapshot.hash !== parsed.data.previewHash) throw fail('INSTAGRAM_PREVIEW_STALE');
      const post = (await client.query(`UPDATE instagram_publications SET status='QUEUED',approved_hash=$2,
        approval_snapshot=$3::jsonb,approved_by=$4,approved_at=$5,scheduled_at=$6,updated_at=$5 WHERE id=$1 RETURNING *`,
      [before.id,snapshot.hash,JSON.stringify(snapshot.value),actorId,now,scheduled])).rows[0];
      await this.record(client, post, 'approved', actorId);
      return { post: view(post) };
    });
  }

  async record(client, post, action, actorId = null) {
    await audit(client, { actorType: actorId ? 'user' : 'system', actorId,
      action: `instagram.publication_${action}`, entityType: 'instagram_publication', entityId: post.id,
      after: { status: post.status, code: post.error_code || null, approvedHash: post.approved_hash || null } });
  }

  async transition(client, post, status, code = null, extra = {}) {
    const result = (await client.query(`UPDATE instagram_publications SET status=$2,error_code=$3,updated_at=$4,
      container_id=COALESCE($5,container_id),provider_media_id=COALESCE($6,provider_media_id),
      provider_published=CASE WHEN $2='PUBLISHED' THEN true ELSE provider_published END,
      published_at=CASE WHEN $2='PUBLISHED' THEN $4::timestamptz ELSE published_at END,
      container_created_at=CASE WHEN $5::text IS NOT NULL THEN $4::timestamptz ELSE container_created_at END,
      next_attempt_at=$7,started_at=CASE WHEN $2 IN ('CREATING','PUBLISHING') THEN $4::timestamptz ELSE NULL END,
      publish_attempted_at=CASE WHEN $2='PUBLISHING' THEN $4::timestamptz ELSE publish_attempted_at END,
      status_checks=status_checks+$8 WHERE id=$1 RETURNING *`,
    [post.id,status,code,this.time(),extra.containerId || null,extra.mediaId || null,extra.nextAttemptAt || null,extra.statusChecks || 0])).rows[0];
    await this.record(client, result, status.toLowerCase());
    return { processed: true, postId: post.id, status, ...(code ? { reason: code } : {}), post: view(result) };
  }

  async cancel(id, actorId) {
    actor(actorId);
    return this.db.transaction(async client => {
      const post = await this.row(client, id, true);
      if (post.status === 'PUBLISHED') throw fail('INSTAGRAM_ALREADY_PUBLISHED');
      if (['PUBLISHING','REVIEW'].includes(post.status) && post.publish_attempted_at) throw fail('INSTAGRAM_PUBLISH_UNCERTAIN');
      const result = await this.transition(client, post, 'CANCELLED', 'INSTAGRAM_CANCELLED');
      await this.record(client, await this.row(client, id), 'cancelled_by_admin', actorId);
      return { post: result.post };
    });
  }

  validApproval(post) {
    const snapshot = post.approval_snapshot;
    return snapshot && post.approved_hash === hash(snapshot) &&
      hash(snapshot.definition) === hash(definition(post)) && hash(snapshot.sender) === hash(sender(this.config));
  }

  async defer(client, post, code) {
    return this.transition(client, post, post.container_id ? 'PROCESSING' : 'QUEUED', code,
      { nextAttemptAt: new Date(this.time().getTime() + 60_000) });
  }

  async post(path, payload) {
    try {
      const response = await this.fetchImpl(this.endpoint(path), { method: 'POST', redirect: 'error',
        signal: AbortSignal.timeout(10_000), headers: { Authorization: `Bearer ${this.config.INSTAGRAM_ACCESS_TOKEN}`,
          'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const body = await response.json();
      return { ok: response.ok, status: response.status, id: numericId(body?.id) ? body.id : null };
    } catch { return { ok: false, status: 0, id: null }; }
  }

  async processNext() {
    const ready = await this.readiness();
    if (!ready.ready) return { processed: false, reason: ready.missing[0] };
    const claim = await this.db.transaction(async client => {
      const control = (await client.query('SELECT * FROM instagram_dispatch_control WHERE id=1 FOR UPDATE')).rows[0];
      if (!control) throw fail('INSTAGRAM_DISPATCH_GUARD_MISSING');
      await client.query(`UPDATE instagram_publications SET status='REVIEW',error_code='INSTAGRAM_INTERRUPTED',updated_at=$1
        WHERE status IN ('CREATING','PUBLISHING') AND started_at < $2`, [this.time(),new Date(this.time().getTime()-60_000)]);
      if (control.not_before_at && new Date(control.not_before_at) > this.time()) return { result: { processed: false, reason: 'INSTAGRAM_RATE_LIMIT' } };
      const candidate = (await client.query(`SELECT id FROM instagram_publications
        WHERE status IN ('QUEUED','PROCESSING') AND scheduled_at <= $1
        AND (next_attempt_at IS NULL OR next_attempt_at <= $1)
        ORDER BY scheduled_at,created_at,id LIMIT 1`, [this.time()])).rows[0];
      if (!candidate) return { result: { processed: false, reason: 'INSTAGRAM_IDLE' } };
      const post = await this.row(client, candidate.id, true);
      if (!this.validApproval(post)) return { result: await this.transition(client, post, 'REVIEW', 'INSTAGRAM_APPROVAL_CHANGED') };
      try { validateInstagramImageUrl(post.image_url, this.config); }
      catch { return { result: await this.transition(client, post, 'REVIEW', 'INSTAGRAM_IMAGE_URL_INVALID') }; }
      // One dispatch each minute also bounds load across multiple workers.
      await client.query('UPDATE instagram_dispatch_control SET not_before_at=$1 WHERE id=1', [new Date(this.time().getTime()+60_000)]);
      if (post.status === 'QUEUED') {
        await this.transition(client, post, 'CREATING');
        return { id: post.id, operation: 'CREATE' };
      }
      return { id: post.id, operation: 'CHECK' };
    });
    if (claim.result) return claim.result;
    // The pre-call CREATING/PUBLISHING record is durable. Provider mutations
    // occur under row lock, so a crash can never become an automatic repost.
    const next = await this.db.transaction(async client => {
      await client.query('SELECT id FROM instagram_dispatch_control WHERE id=1 FOR UPDATE');
      const post = await this.row(client, claim.id, true);
      if (post.status !== (claim.operation === 'CREATE' ? 'CREATING' : 'PROCESSING')) return { result: { processed: false, reason: 'INSTAGRAM_STATE_CHANGED' } };
      const readiness = await this.readiness(client);
      if (!readiness.ready) return { result: await this.defer(client, post, readiness.missing[0]) };
      if (!this.validApproval(post)) return { result: await this.transition(client, post, 'REVIEW', 'INSTAGRAM_APPROVAL_CHANGED') };
      if (claim.operation === 'CHECK') {
        if (post.status_checks >= 5 || this.time().getTime() - new Date(post.container_created_at).getTime() > 5*60_000) return { result: await this.transition(client, post, 'FAILED', 'INSTAGRAM_PROCESSING_TIMEOUT') };
        await client.query('UPDATE instagram_publications SET status_checks=status_checks+1 WHERE id=$1', [post.id]);
        post.status_checks++;
        let container;
        try { container = await this.get(post.container_id, 'status_code'); }
        catch { return { result: await this.defer(client, post, 'INSTAGRAM_PROVIDER_UNAVAILABLE') }; }
        if (container.status_code === 'PUBLISHED') return { result: await this.transition(client, post, 'PUBLISHED') };
        if (['ERROR','EXPIRED'].includes(container.status_code)) return { result: await this.transition(client, post, 'FAILED', `INSTAGRAM_CONTAINER_${container.status_code}`) };
        if (container.status_code === 'IN_PROGRESS') {
          if (post.status_checks >= 5) return { result: await this.transition(client, post, 'FAILED', 'INSTAGRAM_PROCESSING_TIMEOUT') };
          return { result: await this.transition(client, post, 'PROCESSING', null,
            { nextAttemptAt: new Date(this.time().getTime()+60_000) }) };
        }
        if (container.status_code !== 'FINISHED') return { result: await this.transition(client, post, 'REVIEW', 'INSTAGRAM_CONTAINER_STATUS_UNKNOWN') };
        await this.transition(client, post, 'PUBLISHING');
        return { publishId: post.id };
      }
      let account;
      try { account = await this.verifyAccount(); }
      catch (error) { return { result: await this.defer(client, post, error.code || 'INSTAGRAM_PROVIDER_UNAVAILABLE') }; }
      if (hash(account) !== hash(post.approval_snapshot.account)) return { result: await this.transition(client, post, 'REVIEW', 'INSTAGRAM_ACCOUNT_CHANGED') };
      const immediate = await this.readiness(client);
      if (!immediate.ready) return { result: await this.defer(client, post, immediate.missing[0]) };
      try { validateInstagramImageUrl(post.image_url, this.config); }
      catch { return { result: await this.transition(client, post, 'REVIEW', 'INSTAGRAM_IMAGE_URL_INVALID') }; }
      if (!this.validApproval(post)) return { result: await this.transition(client, post, 'REVIEW', 'INSTAGRAM_APPROVAL_CHANGED') };
      if (this.time().getTime() - new Date(post.started_at).getTime() >= 45_000) return { result: await this.defer(client, post, 'INSTAGRAM_LEASE_EXPIRED') };
      const response = await this.post(`${sender(this.config).accountId}/media`, {
        image_url: post.image_url, caption: post.caption, ...(post.alt_text ? { alt_text: post.alt_text } : {}), is_ai_generated: post.is_ai_generated });
      if (!response.ok || !response.id) return { result: await this.transition(client, post,
        response.status >= 400 && response.status < 500 ? 'FAILED' : 'REVIEW',
        response.status >= 400 && response.status < 500 ? 'INSTAGRAM_CONTAINER_REJECTED' : 'INSTAGRAM_CONTAINER_UNCERTAIN') };
      return { result: await this.transition(client, post, 'PROCESSING', null,
        { containerId: response.id, nextAttemptAt: new Date(this.time().getTime()+60_000) }) };
    });
    if (next.result) return next.result;
    return this.publishClaim(next.publishId);
  }

  async publishClaim(id) {
    return this.db.transaction(async client => {
      await client.query('SELECT id FROM instagram_dispatch_control WHERE id=1 FOR UPDATE');
      const post = await this.row(client, id, true);
      if (post.status !== 'PUBLISHING') return { processed: false, reason: 'INSTAGRAM_STATE_CHANGED' };
      if (!this.validApproval(post)) return this.transition(client, post, 'REVIEW', 'INSTAGRAM_APPROVAL_CHANGED');
      let account;
      try { account = await this.verifyAccount(); }
      catch (error) { return this.defer(client, post, error.code || 'INSTAGRAM_PROVIDER_UNAVAILABLE'); }
      if (hash(account) !== hash(post.approval_snapshot.account)) return this.transition(client, post, 'REVIEW', 'INSTAGRAM_ACCOUNT_CHANGED');
      const readiness = await this.readiness(client);
      if (!readiness.ready) return this.defer(client, post, readiness.missing[0]);
      try { validateInstagramImageUrl(post.image_url, this.config); }
      catch { return this.transition(client, post, 'REVIEW', 'INSTAGRAM_IMAGE_URL_INVALID'); }
      if (!this.validApproval(post)) return this.transition(client, post, 'REVIEW', 'INSTAGRAM_APPROVAL_CHANGED');
      if (this.time().getTime() - new Date(post.started_at).getTime() >= 45_000) return this.defer(client, post, 'INSTAGRAM_LEASE_EXPIRED');
      const response = await this.post(`${sender(this.config).accountId}/media_publish`, { creation_id: post.container_id });
      if (!response.ok || !response.id) return this.transition(client, post, 'REVIEW', 'INSTAGRAM_PUBLISH_UNCERTAIN');
      return this.transition(client, post, 'PUBLISHED', null, { mediaId: response.id });
    });
  }

  async reconcile(id, actorId) {
    actor(actorId);
    return this.db.transaction(async client => {
      const post = await this.row(client, id, true);
      if (!['REVIEW','PUBLISHING'].includes(post.status) || !post.publish_attempted_at || !numericId(post.container_id)) throw fail('INSTAGRAM_RECONCILE_UNAVAILABLE');
      if (!this.validApproval(post)) throw fail('INSTAGRAM_APPROVAL_CHANGED');
      const readiness = await this.readiness(client);
      // Reconciliation is a read and can run during pause or while dispatch is
      // disabled. It never posts, creates a container or restarts a send.
      if (readiness.missing.some(code => !['GLOBAL_PAUSE','INSTAGRAM_PUBLISHING_DISABLED','INSTAGRAM_MEDIA_HOSTS_REQUIRED'].includes(code))) throw fail('INSTAGRAM_CONFIG_INVALID');
      const account = await this.verifyAccount({ requireCapacity: false });
      if (account.id !== post.approval_snapshot.account?.id) throw fail('INSTAGRAM_ACCOUNT_CHANGED');
      const status = await this.get(post.container_id, 'status_code');
      if (status.status_code !== 'PUBLISHED') return { post: view(post), confirmed: false, providerStatus: ['FINISHED','IN_PROGRESS','ERROR','EXPIRED'].includes(status.status_code) ? status.status_code : 'UNKNOWN' };
      const result = await this.transition(client, post, 'PUBLISHED');
      await this.record(client, await this.row(client, id), 'reconciled', actorId);
      return { post: result.post, confirmed: true, providerStatus: 'PUBLISHED' };
    });
  }
}
