-- 019: borrado de clientes, limpieza de eventos de Meta y mensajes citados.
--
-- - reply_to_message_id: mensaje al que responde el cliente cuando cita uno ("¿y este en
--   60x60?" sobre una foto). Si el citado se borra, la cita queda vacía.
-- - webhook_events: la app puede borrar. Lo usa la limpieza diaria (los eventos guardan el
--   mensaje tal como llegó y solo sirven unos días, por si algo falla al procesarlo) y el
--   borrado de un cliente a pedido suyo.

ALTER TABLE messages ADD COLUMN reply_to_message_id uuid REFERENCES messages (id) ON DELETE SET NULL;
CREATE INDEX messages_reply_to_idx ON messages (reply_to_message_id) WHERE reply_to_message_id IS NOT NULL;

CREATE INDEX webhook_events_received_idx ON webhook_events (received_at);
GRANT DELETE ON webhook_events TO zenith_app;
