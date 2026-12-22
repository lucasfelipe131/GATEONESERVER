-- Reviewed Instagram feed images. No existing content is approved or published.
ALTER TABLE integration_credentials DROP CONSTRAINT integration_credentials_provider_check;
ALTER TABLE integration_credentials ADD CONSTRAINT integration_credentials_provider_check
  CHECK (provider IN ('mercadopago','whatsapp','bitpanel','openai','instagram'));

CREATE TABLE instagram_publications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  image_url text NOT NULL,
  caption text NOT NULL,
  alt_text text NOT NULL DEFAULT '',
  is_ai_generated boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN
    ('DRAFT','QUEUED','CREATING','PROCESSING','PUBLISHING','PUBLISHED','CANCELLED','FAILED','REVIEW')),
  approved_hash text,
  approval_snapshot jsonb,
  approved_by text,
  approved_at timestamptz,
  scheduled_at timestamptz,
  container_id text,
  provider_media_id text,
  provider_published boolean NOT NULL DEFAULT false,
  publish_attempted_at timestamptz,
  published_at timestamptz,
  started_at timestamptz,
  next_attempt_at timestamptz,
  container_created_at timestamptz,
  status_checks integer NOT NULL DEFAULT 0 CHECK (status_checks >= 0),
  error_code text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'PUBLISHED' OR provider_published = true)
);
CREATE INDEX instagram_publications_queue_idx
  ON instagram_publications (status, scheduled_at, next_attempt_at);
CREATE UNIQUE INDEX instagram_publications_provider_media_unique
  ON instagram_publications (provider_media_id) WHERE provider_media_id IS NOT NULL;

-- Serializes dispatch on every worker sharing this database, including restarts.
CREATE TABLE instagram_dispatch_control (
  id integer PRIMARY KEY CHECK (id = 1),
  not_before_at timestamptz
);
INSERT INTO instagram_dispatch_control (id) VALUES (1);
