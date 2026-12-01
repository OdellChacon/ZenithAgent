import type { PoolClient } from './pool.js';

/**
 * Deja registrada la respuesta privada a un comentario (Instagram, Facebook o TikTok): el comentario queda
 * contestado y, si Meta devolvió el id del cliente para mensajes, se abre (o se usa) su
 * conversación con el mensaje enviado, así el panel la muestra y, si el cliente contesta, sigue
 * ahí. El bot no le escribe hasta que el cliente responda (no hay ventana abierta todavía).
 */
export async function recordCommentReply(
  c: PoolClient,
  tenantId: string,
  commentRowId: string,
  channelAccountId: string,
  sent: { recipientId: string | null; messageId: string | null },
  text: string,
  userId: string | null,
  channel: 'instagram' | 'messenger' | 'tiktok' = 'instagram',
): Promise<string | null> {
  let conversationId: string | null = null;
  if (sent.recipientId) {
    const comment = (
      await c.query<{ author_username: string | null; author_name: string | null; text: string | null }>(
        'SELECT author_username, author_name, text FROM social_comments WHERE id = $1',
        [commentRowId],
      )
    ).rows[0];
    let contactId = (
      await c.query<{ contact_id: string }>(
        `SELECT contact_id FROM contact_identities WHERE tenant_id = $1 AND channel = $3 AND external_user_id = $2`,
        [tenantId, sent.recipientId, channel],
      )
    ).rows[0]?.contact_id;
    if (!contactId) {
      const name = comment?.author_name ?? (comment?.author_username ? `@${comment.author_username}` : null);
      contactId = (await c.query<{ id: string }>('INSERT INTO contacts (tenant_id, name) VALUES ($1, $2) RETURNING id', [tenantId, name])).rows[0]!.id;
      await c.query(
        `INSERT INTO contact_identities (tenant_id, contact_id, channel, external_user_id, profile) VALUES ($1, $2, $5, $3, $4)
         ON CONFLICT (tenant_id, channel, external_user_id) DO NOTHING`,
        [
          tenantId,
          contactId,
          sent.recipientId,
          JSON.stringify({ ...(comment?.author_username ? { username: comment.author_username } : {}), ...(comment?.author_name ? { name: comment.author_name } : {}) }),
          channel,
        ],
      );
    }
    conversationId =
      (
        await c.query<{ id: string }>(
          `SELECT id FROM conversations WHERE channel_account_id = $1 AND contact_id = $2 AND status <> 'closed' ORDER BY updated_at DESC LIMIT 1`,
          [channelAccountId, contactId],
        )
      ).rows[0]?.id ?? null;
    if (!conversationId) {
      conversationId = (
        await c.query<{ id: string }>(`INSERT INTO conversations (tenant_id, contact_id, channel_account_id) VALUES ($1, $2, $3) RETURNING id`, [
          tenantId,
          contactId,
          channelAccountId,
        ])
      ).rows[0]!.id;
    }
    await c.query(
      `INSERT INTO messages (tenant_id, conversation_id, direction, author, type, body, attachments, external_message_id, sent_by_user_id)
       VALUES ($1, $2, 'out', $3, 'text', $4, $5, $6, $7)
       ON CONFLICT (tenant_id, external_message_id) WHERE external_message_id IS NOT NULL DO NOTHING`,
      [
        tenantId,
        conversationId,
        userId ? 'agent' : 'bot',
        text,
        JSON.stringify([{ commentReply: true, commentText: (comment?.text ?? '').slice(0, 300) }]),
        sent.messageId,
        userId,
      ],
    );
    await c.query('UPDATE conversations SET last_outbound_at = now(), updated_at = now() WHERE id = $1', [conversationId]);
  }
  await c.query(
    `UPDATE social_comments SET status = 'replied', reply_text = $2, replied_by = $3, replied_at = now(), reply_error = NULL, conversation_id = $4 WHERE id = $1`,
    [commentRowId, text, userId, conversationId],
  );
  return conversationId;
}
