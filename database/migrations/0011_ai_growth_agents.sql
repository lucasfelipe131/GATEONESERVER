-- Inbound acquisition is distinct from customer identity and marketing consent.
CREATE TABLE IF NOT EXISTS growth_lead_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id uuid NOT NULL UNIQUE REFERENCES leads(id) ON DELETE RESTRICT,
  whatsapp_e164 text NOT NULL UNIQUE CHECK (whatsapp_e164 ~ '^[1-9][0-9]{9,14}$'),
  source text NOT NULL DEFAULT 'whatsapp_inbound',
  conversation_id text NOT NULL,
  name text,
  device text CHECK (device IN ('ANDROID_TV','SMART_TV','PHONE','COMPUTER','OTHER')),
  desired_plan text,
  stage text NOT NULL DEFAULT 'NEW' CHECK (stage IN
    ('NEW','QUALIFYING','QUALIFIED','HUMAN_REQUESTED','EXISTING_CUSTOMER','CONVERTED','LOST','OPTED_OUT')),
  step text NOT NULL DEFAULT 'GOAL' CHECK (step IN ('GOAL','NAME','DEVICE','PLAN','COMPLETE')),
  contact_opt_out boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  last_inbound_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS growth_lead_profiles_stage_idx ON growth_lead_profiles(stage,updated_at DESC);

CREATE TABLE IF NOT EXISTS growth_lead_turns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id uuid NOT NULL REFERENCES growth_lead_profiles(id) ON DELETE CASCADE,
  message_id text NOT NULL CHECK (length(message_id) BETWEEN 1 AND 300),
  conversation_id text NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(profile_id,message_id)
);
CREATE INDEX IF NOT EXISTS growth_lead_turns_created_idx ON growth_lead_turns(created_at DESC);

CREATE TABLE IF NOT EXISTS growth_lead_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id uuid NOT NULL REFERENCES growth_lead_profiles(id) ON DELETE CASCADE,
  actor_id uuid REFERENCES users(id) ON DELETE SET NULL,
  action text NOT NULL,
  before_stage text,
  after_stage text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- An inbound prospect can receive a scoped reply without creating an account.
ALTER TABLE message_logs ALTER COLUMN customer_id DROP NOT NULL;
