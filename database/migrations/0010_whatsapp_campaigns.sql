-- Marketing consent is independent of transactional contact consent. Existing
-- customers are never opted in by this additive migration.
CREATE TABLE whatsapp_marketing_consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL UNIQUE REFERENCES customers(id) ON DELETE CASCADE,
  whatsapp_e164 text NOT NULL,
  granted boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  source text NOT NULL,
  evidence text NOT NULL,
  recorded_by text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE whatsapp_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  template_name text NOT NULL,
  language text NOT NULL,
  body_parameters jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(body_parameters) = 'array'),
  segment text NOT NULL CHECK (segment IN ('all','active','expired')),
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','QUEUED','COMPLETED','CANCELLED')),
  approved_hash text,
  approval_snapshot jsonb,
  approved_by text,
  approved_at timestamptz,
  scheduled_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX whatsapp_campaigns_status_schedule_idx ON whatsapp_campaigns (status, scheduled_at);

CREATE TABLE whatsapp_campaign_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES whatsapp_campaigns(id) ON DELETE CASCADE,
  customer_id uuid REFERENCES customers(id) ON DELETE SET NULL,
  whatsapp_e164 text NOT NULL,
  recipient_snapshot jsonb NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENDING','SENT','SKIPPED','REVIEW')),
  started_at timestamptz,
  sent_at timestamptz,
  provider_message_id text,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, whatsapp_e164)
);
CREATE INDEX whatsapp_campaign_deliveries_pending_idx ON whatsapp_campaign_deliveries (created_at, id) WHERE status = 'PENDING';
CREATE INDEX whatsapp_campaign_deliveries_campaign_idx ON whatsapp_campaign_deliveries (campaign_id, status);
CREATE INDEX whatsapp_campaign_deliveries_customer_idx ON whatsapp_campaign_deliveries (customer_id);

-- Shared by every campaign worker on this database: no more than one attempt
-- every five seconds, including failed or uncertain provider calls.
CREATE TABLE whatsapp_campaign_dispatch_control (
  id integer PRIMARY KEY CHECK (id = 1),
  last_attempt_at timestamptz,
  not_before_at timestamptz
);
INSERT INTO whatsapp_campaign_dispatch_control (id) VALUES (1);

-- An inbound greeting may later clear the transactional opt-out in legacy
-- flows. Neither that nor restoring an old phone restores marketing consent.
CREATE FUNCTION withdraw_whatsapp_marketing_on_contact_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE withdrawn_id uuid;
DECLARE changed_phone boolean;
DECLARE withdrawal_source text;
DECLARE withdrawal_evidence text;
BEGIN
  changed_phone := regexp_replace(btrim(coalesce(OLD.whatsapp_e164,'')), '^\+', '')
    IS DISTINCT FROM regexp_replace(btrim(coalesce(NEW.whatsapp_e164,'')), '^\+', '');
  IF NEW.opt_out_at IS NOT NULL OR changed_phone THEN
    withdrawal_source := CASE WHEN NEW.opt_out_at IS NOT NULL THEN 'WHATSAPP_GLOBAL_OPT_OUT' ELSE 'WHATSAPP_PHONE_CHANGED' END;
    withdrawal_evidence := CASE WHEN NEW.opt_out_at IS NOT NULL THEN 'Retirada global de mensagens registrada pelo WhatsApp.'
      ELSE 'Telefone alterado; um novo consentimento de marketing é necessário.' END;
    UPDATE whatsapp_marketing_consents SET granted=false,revision=revision+1,
      source=withdrawal_source,evidence=withdrawal_evidence,
      recorded_by='system',recorded_at=now()
      WHERE customer_id=NEW.id AND granted=true RETURNING id INTO withdrawn_id;
    IF withdrawn_id IS NOT NULL THEN
      INSERT INTO audit_logs(actor_type,action,entity_type,entity_id,after_data)
        VALUES('system','marketing.consent_withdrawn','customer',NEW.id::text,
          jsonb_build_object('consentId',withdrawn_id,'source',withdrawal_source));
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER customers_withdraw_whatsapp_marketing
  AFTER UPDATE OF opt_out_at,whatsapp_e164 ON customers FOR EACH ROW
  EXECUTE FUNCTION withdraw_whatsapp_marketing_on_contact_change();
