-- 023: de dónde llega el cliente, comentarios de Facebook con respuesta pública, y TikTok.
--
-- - conversations.referral: de dónde llegó el cliente en esta conversación (anuncio, enlace con
--   referencia, publicación). contacts.last_referral(_at): el último origen conocido, para la
--   conversación que se abra después (Meta avisa "volvió por un enlace" antes del mensaje).
-- - social_comments: ahora también de la página de Facebook y de TikTok (el canal es el de la
--   cuenta). author_name: Facebook da el nombre, no el usuario. Respuesta pública debajo del
--   comentario (además de la privada) y comentario oculto.
-- - comment_settings: el bot también puede contestar en público (con otro texto).
-- - Mensajes "leído" de Messenger, Instagram y TikTok: usan outbound_messages.status = 'read'
--   (ya existe).

ALTER TABLE conversations ADD COLUMN referral jsonb;
ALTER TABLE contacts
  ADD COLUMN last_referral    jsonb,
  ADD COLUMN last_referral_at timestamptz;
CREATE INDEX conversations_referral_idx ON conversations (tenant_id, created_at DESC) WHERE referral IS NOT NULL;

ALTER TABLE social_comments
  ADD COLUMN author_name         text CHECK (char_length(author_name) <= 100),
  ADD COLUMN public_reply_text   text CHECK (char_length(public_reply_text) <= 2200),
  ADD COLUMN public_reply_id     text CHECK (char_length(public_reply_id) <= 100),
  ADD COLUMN public_replied_by   uuid,
  ADD COLUMN public_replied_at   timestamptz,
  ADD COLUMN public_reply_error  text CHECK (char_length(public_reply_error) <= 500),
  ADD COLUMN hidden              boolean NOT NULL DEFAULT false;

ALTER TABLE comment_settings
  ADD COLUMN public_reply      boolean NOT NULL DEFAULT false,
  ADD COLUMN public_reply_text text NOT NULL DEFAULT '¡Gracias por tu comentario! Te escribimos por mensaje privado 😊'
    CHECK (char_length(public_reply_text) BETWEEN 1 AND 1000);

GRANT DELETE ON social_comments TO zenith_app;
