-- Read-only Meta observations and editorial drafts. These tables never enqueue delivery.
CREATE TABLE instagram_insight_runs (
  id uuid PRIMARY KEY,
  account_id text NOT NULL,
  login_type text NOT NULL CHECK (login_type IN ('facebook','instagram')),
  graph_version text NOT NULL,
  account_username text,
  status text NOT NULL CHECK (status IN ('RUNNING','SUCCESS','PARTIAL','FAILED')),
  trigger_type text NOT NULL CHECK (trigger_type IN ('MANUAL','AUTOMATIC')),
  actor_id text,
  started_at timestamptz NOT NULL,
  completed_at timestamptz,
  media_count integer NOT NULL DEFAULT 0 CHECK (media_count >= 0),
  snapshot_count integer NOT NULL DEFAULT 0 CHECK (snapshot_count >= 0),
  truncated boolean NOT NULL DEFAULT false,
  error_code text
);
CREATE INDEX instagram_insight_runs_account_idx ON instagram_insight_runs(account_id,login_type,started_at DESC);

CREATE TABLE instagram_insight_media (
  account_id text NOT NULL,
  login_type text NOT NULL,
  media_id text NOT NULL,
  media_type text NOT NULL,
  media_product_type text NOT NULL CHECK (media_product_type = 'FEED'),
  caption text,
  permalink text,
  published_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  PRIMARY KEY(account_id,login_type,media_id)
);

CREATE TABLE instagram_insight_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES instagram_insight_runs(id),
  account_id text NOT NULL,
  login_type text NOT NULL,
  media_id text NOT NULL,
  collected_at timestamptz NOT NULL,
  metrics jsonb NOT NULL,
  missing_metrics jsonb NOT NULL,
  provider_metrics jsonb NOT NULL,
  error_code text,
  UNIQUE(run_id,media_id),
  FOREIGN KEY(account_id,login_type,media_id) REFERENCES instagram_insight_media(account_id,login_type,media_id)
);
CREATE INDEX instagram_insight_snapshots_latest_idx
  ON instagram_insight_snapshots(account_id,login_type,media_id,collected_at DESC);

CREATE TABLE instagram_insight_control (
  account_id text NOT NULL,
  login_type text NOT NULL,
  run_id uuid,
  lease_until timestamptz,
  next_sync_at timestamptz,
  permission_verified_at timestamptz,
  next_recommendation_at timestamptz,
  PRIMARY KEY(account_id,login_type)
);

CREATE TABLE instagram_campaign_recommendations (
  id uuid PRIMARY KEY,
  account_id text NOT NULL,
  login_type text NOT NULL,
  evidence_key text NOT NULL,
  status text NOT NULL CHECK (status IN ('GENERATING','DRAFT','FAILED')),
  goal text NOT NULL CHECK (goal IN ('ACQUISITION','RENEWAL')),
  plan_code text,
  caption text,
  visual_brief text,
  evidence jsonb NOT NULL,
  catalog_snapshot jsonb,
  generated_by_ai boolean NOT NULL DEFAULT true,
  requires_review boolean NOT NULL DEFAULT true CHECK (requires_review = true),
  actor_id text,
  created_at timestamptz NOT NULL,
  generated_at timestamptz,
  error_code text,
  UNIQUE(account_id,login_type,evidence_key)
);
