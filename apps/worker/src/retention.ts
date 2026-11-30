import { withTenant, type Pool } from '@zenith/db';

/**
 * Plazo para guardar conversaciones (privacy_settings): si el negocio lo configuró, se borran
 * las conversaciones sin actividad desde hace más de esos días (con sus mensajes, archivos,
 * pases y seguimientos, en cascada) y los contactos que quedan sin ninguna conversación y sin
 * cambios en ese tiempo. Sin plazo configurado no se borra nada.
 */
export async function purgeExpiredConversations(
  pool: Pool,
  opts: { now?: Date; batch?: number } = {},
): Promise<{ tenantId: string; conversations: number; contacts: number }[]> {
  const now = opts.now ?? new Date();
  const batch = opts.batch ?? 200;
  const { rows: tenants } = await pool.query<{ id: string }>('SELECT active_tenant_ids() AS id');
  const results: { tenantId: string; conversations: number; contacts: number }[] = [];
  for (const { id: tenantId } of tenants) {
    const result = await withTenant(pool, tenantId, async (c) => {
      const setting = await c.query<{ days: number | null }>('SELECT conversation_retention_days AS days FROM privacy_settings WHERE tenant_id = $1', [tenantId]);
      const days = setting.rows[0]?.days;
      if (!days) return null;
      const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
      // Una conversación cuenta como activa por su último mensaje o su último cambio.
      const conv = await c.query(
        `DELETE FROM conversations WHERE id IN (
           SELECT cv.id FROM conversations cv
            WHERE cv.updated_at < $1
              AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = cv.id AND m.created_at >= $1)
            LIMIT $2)`,
        [cutoff, batch],
      );
      const contacts = await c.query(
        `DELETE FROM contacts WHERE id IN (
           SELECT ct.id FROM contacts ct
            WHERE ct.updated_at < $1 AND ct.created_at < $1
              AND NOT EXISTS (SELECT 1 FROM conversations cv WHERE cv.contact_id = ct.id)
            LIMIT $2)`,
        [cutoff, batch],
      );
      return { conversations: conv.rowCount ?? 0, contacts: contacts.rowCount ?? 0 };
    });
    if (result && (result.conversations || result.contacts)) results.push({ tenantId, ...result });
  }
  return results;
}
