-- 021: clientes de WhatsApp con nombre de usuario y plazo para guardar conversaciones.
--
-- - contact_identities.platform_user_id: id de usuario de WhatsApp del cliente (ej.
--   "US.13491208655302741918"). Con nombres de usuario, Meta puede no mandar el teléfono: el
--   cliente se reconoce por este id. external_user_id sigue siendo el teléfono cuando se conoce
--   (o este id si nunca se conoció el número), y es a quien se le envía.
-- - privacy_settings: cuántos días se guardan las conversaciones sin actividad (null: sin
--   límite). La cambia el dueño o un administrador desde el panel; el worker borra lo vencido.

ALTER TABLE contact_identities ADD COLUMN platform_user_id text CHECK (char_length(platform_user_id) BETWEEN 3 AND 160);
CREATE UNIQUE INDEX contact_identities_platform_user_idx ON contact_identities (tenant_id, channel, platform_user_id)
  WHERE platform_user_id IS NOT NULL;

CREATE TABLE privacy_settings (
  tenant_id                 uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  conversation_retention_days integer CHECK (conversation_retention_days BETWEEN 30 AND 3650),
  updated_by                uuid,
  updated_at                timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE privacy_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON privacy_settings USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON privacy_settings TO zenith_app;
