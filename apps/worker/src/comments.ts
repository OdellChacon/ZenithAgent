import { decryptCredentials } from '@zenith/core';
import { replyToCommentPublicly, sendPrivateReply } from '@zenith/channel-meta';
import { sendTikTokCommentReply } from '@zenith/channel-tiktok';
import { recordCommentReply, withTenant, type Pool } from '@zenith/db';

export interface CommentReplyDeps {
  pool: Pool;
  masterKey: Buffer;
  graphApiVersion: string;
  graphBaseUrl?: string;
  tiktokApiBaseUrl?: string;
  fetch?: typeof fetch;
}

export type AutoReplyOutcome =
  | { result: 'replied'; conversationId: string | null; publicReply?: 'sent' | 'failed' }
  | { result: 'skipped'; reason: 'disabled' | 'not_pending' }
  | { result: 'failed'; error: string };

type Social = 'instagram' | 'messenger' | 'tiktok';

/**
 * Si el negocio lo activó, el bot contesta cada comentario nuevo (Instagram, la página de
 * Facebook o TikTok) con un mensaje privado y, si también lo activó, con una respuesta pública
 * debajo del comentario (solo Instagram y Facebook). Meta deja una sola respuesta privada por
 * comentario, dentro de 7 días; TikTok, una dentro de 48 h. El comentario se toma antes de
 * enviar para no contestarlo dos veces.
 */
export async function autoReplyComment(deps: CommentReplyDeps, tenantId: string, commentId: string): Promise<AutoReplyOutcome> {
  const claimed = await withTenant(deps.pool, tenantId, async (c) => {
    const settings = (
      await c.query<{ auto_reply: boolean; reply_text: string; public_reply: boolean; public_reply_text: string }>(
        'SELECT auto_reply, reply_text, public_reply, public_reply_text FROM comment_settings WHERE tenant_id = $1',
        [tenantId],
      )
    ).rows[0];
    if (!settings?.auto_reply) return { skip: 'disabled' as const };
    const row = (
      await c.query<{ id: string; channel_account_id: string; external_comment_id: string; credentials_enc: Buffer | null; channel: Social; external_account_id: string }>(
        `UPDATE social_comments sc SET status = 'replied', reply_text = $2, replied_at = now()
           FROM channel_accounts ca
          WHERE sc.id = $1 AND sc.status = 'new' AND ca.id = sc.channel_account_id
            AND sc.commented_at > now() - CASE WHEN ca.channel = 'tiktok' THEN interval '48 hours' ELSE interval '7 days' END
          RETURNING sc.id, sc.channel_account_id, sc.external_comment_id, ca.credentials_enc, ca.channel, ca.external_account_id`,
        [commentId, settings.reply_text],
      )
    ).rows[0];
    if (!row) return { skip: 'not_pending' as const };
    return { row, settings };
  });
  if ('skip' in claimed) return { result: 'skipped', reason: claimed.skip! };

  const fail = async (error: string): Promise<AutoReplyOutcome> => {
    await withTenant(deps.pool, tenantId, (c) => c.query(`UPDATE social_comments SET status = 'failed', reply_error = $2 WHERE id = $1`, [commentId, error.slice(0, 500)]));
    return { result: 'failed', error };
  };
  const { row, settings } = claimed;
  if (!row.credentials_enc) return fail('la cuenta no tiene credenciales');
  let creds: { accessToken?: string; pageId?: string };
  try {
    creds = JSON.parse(decryptCredentials(row.credentials_enc, deps.masterKey, row.channel_account_id)) as typeof creds;
  } catch {
    return fail('no se pudieron leer las credenciales de la cuenta');
  }
  if (!creds.accessToken) return fail('la cuenta no tiene credenciales');
  const graph = { graphApiVersion: deps.graphApiVersion, ...(deps.graphBaseUrl ? { graphBaseUrl: deps.graphBaseUrl } : {}), ...(deps.fetch ? { fetch: deps.fetch } : {}) };

  let sent: { recipientId: string | null; messageId: string | null };
  try {
    if (row.channel === 'tiktok') {
      const r = await sendTikTokCommentReply(
        { businessId: row.external_account_id, accessToken: creds.accessToken, ...(deps.tiktokApiBaseUrl ? { apiBaseUrl: deps.tiktokApiBaseUrl } : {}), ...(deps.fetch ? { fetch: deps.fetch } : {}) },
        row.external_comment_id,
        settings.reply_text,
      );
      if (!r.ok) return fail(r.message);
      // TikTok no devuelve la conversación: queda enlazada cuando el cliente responda.
      sent = { recipientId: null, messageId: r.externalMessageId };
    } else {
      const pageId = row.channel === 'messenger' ? row.external_account_id : creds.pageId;
      if (!pageId) return fail('la cuenta de Instagram no tiene la página vinculada');
      sent = await sendPrivateReply(graph, creds.accessToken, pageId, row.external_comment_id, settings.reply_text);
    }
  } catch (e) {
    return fail((e as Error).message);
  }
  const conversationId = await withTenant(deps.pool, tenantId, (c) => recordCommentReply(c, tenantId, row.id, row.channel_account_id, sent, settings.reply_text, null, row.channel));

  // Respuesta pública debajo del comentario (Instagram y Facebook). Si falla, la privada ya salió.
  let publicReply: 'sent' | 'failed' | undefined;
  if (settings.public_reply && row.channel !== 'tiktok') {
    try {
      const id = await replyToCommentPublicly(graph, creds.accessToken, row.channel, row.external_comment_id, settings.public_reply_text);
      await withTenant(deps.pool, tenantId, (c) =>
        c.query(`UPDATE social_comments SET public_reply_text = $2, public_reply_id = $3, public_replied_at = now(), public_reply_error = NULL WHERE id = $1`, [
          row.id,
          settings.public_reply_text,
          id,
        ]),
      );
      publicReply = 'sent';
    } catch (e) {
      await withTenant(deps.pool, tenantId, (c) => c.query(`UPDATE social_comments SET public_reply_error = $2 WHERE id = $1`, [row.id, (e as Error).message.slice(0, 500)]));
      publicReply = 'failed';
    }
  }
  return { result: 'replied', conversationId, ...(publicReply ? { publicReply } : {}) };
}
