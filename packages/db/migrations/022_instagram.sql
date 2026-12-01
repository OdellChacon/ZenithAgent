-- 022: Instagram (y Messenger): comentarios con respuesta privada e ids de cada parte de un envío.
--
-- - messages.alt_external_ids: en Messenger e Instagram una foto con texto sale como dos
--   mensajes (la foto y el texto aparte); external_message_id guarda el último. Aquí quedan
--   los de las otras partes, para enlazar una cita o una reacción a la foto.
-- - social_comments: comentarios de clientes en las publicaciones de Instagram del negocio.
--   Meta permite contestarlos con un solo mensaje privado, dentro de 7 días.
-- - comment_settings: si el bot contesta solo por privado cada comentario nuevo, y con qué texto.

ALTER TABLE messages ADD COLUMN alt_external_ids text[] NOT NULL DEFAULT '{}';
CREATE INDEX messages_alt_external_idx ON messages USING gin (alt_external_ids) WHERE alt_external_ids <> '{}';

CREATE TABLE social_comments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  channel_account_id uuid NOT NULL REFERENCES channel_accounts (id) ON DELETE CASCADE,
  external_comment_id text NOT NULL CHECK (char_length(external_comment_id) BETWEEN 1 AND 100),
  parent_comment_id  text CHECK (char_length(parent_comment_id) <= 100),
  media_id           text CHECK (char_length(media_id) <= 100),
  media_type         text CHECK (char_length(media_type) <= 40),
  author_id          text CHECK (char_length(author_id) <= 100),
  author_username    text CHECK (char_length(author_username) <= 100),
  text               text CHECK (char_length(text) <= 2200),
  commented_at       timestamptz NOT NULL,
  -- new: sin contestar · replied: se le escribió por privado · failed: Meta no lo aceptó · ignored: no hace falta
  status             text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'replied', 'failed', 'ignored')),
  reply_text         text CHECK (char_length(reply_text) <= 1000),
  replied_by         uuid,
  replied_at         timestamptz,
  reply_error        text CHECK (char_length(reply_error) <= 500),
  conversation_id    uuid REFERENCES conversations (id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel_account_id, external_comment_id)
);
CREATE INDEX social_comments_tenant_idx ON social_comments (tenant_id, commented_at DESC);

CREATE TABLE comment_settings (
  tenant_id    uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  auto_reply   boolean NOT NULL DEFAULT false,
  reply_text   text NOT NULL DEFAULT '¡Hola! Vimos tu comentario y te escribimos por aquí para ayudarte mejor. ¿Qué estás buscando?'
                 CHECK (char_length(reply_text) BETWEEN 1 AND 1000),
  updated_by   uuid,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['social_comments', 'comment_settings'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END
$$;
GRANT SELECT, INSERT, UPDATE ON social_comments, comment_settings TO zenith_app;
