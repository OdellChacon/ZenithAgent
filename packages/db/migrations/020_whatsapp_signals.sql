-- 020: reacciones del cliente, calidad y límite del número, y estado de las plantillas.
--
-- - messages.customer_reaction: emoji con el que el cliente reaccionó al mensaje (null: ninguno
--   o la quitó). reacted_at ordena las que llegan desordenadas.
-- - channel_accounts.quality_rating: calidad del número según Meta (GREEN, YELLOW, RED, NA), de
--   la revisión diaria. messaging_limit: conversaciones por día que permite Meta (TIER_250,
--   TIER_2K…), del aviso phone_number_quality_update.
-- - whatsapp_template_status: último estado que avisó Meta de cada plantilla (aprobada,
--   pausada, rechazada…). Las plantillas viven en Meta; esto es solo para avisar a tiempo.

ALTER TABLE messages
  ADD COLUMN customer_reaction text CHECK (char_length(customer_reaction) BETWEEN 1 AND 16),
  ADD COLUMN reacted_at timestamptz;

ALTER TABLE channel_accounts
  ADD COLUMN quality_rating text CHECK (quality_rating IN ('GREEN', 'YELLOW', 'RED', 'NA')),
  ADD COLUMN quality_checked_at timestamptz,
  ADD COLUMN messaging_limit text CHECK (char_length(messaging_limit) BETWEEN 1 AND 40),
  ADD COLUMN messaging_limit_at timestamptz;
GRANT UPDATE (quality_rating, quality_checked_at, messaging_limit, messaging_limit_at) ON channel_accounts TO zenith_app;

CREATE TABLE whatsapp_template_status (
  tenant_id  uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  waba_id    text NOT NULL,
  name       text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 512),
  language   text NOT NULL CHECK (char_length(language) BETWEEN 1 AND 20),
  event      text NOT NULL CHECK (char_length(event) BETWEEN 1 AND 40),
  reason     text CHECK (char_length(reason) <= 200),
  category   text CHECK (char_length(category) <= 40),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, waba_id, name, language)
);
ALTER TABLE whatsapp_template_status ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON whatsapp_template_status USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON whatsapp_template_status TO zenith_app;
