import { decryptCredentials } from '@zenith/core';
import { sendInstagramPrivateReply } from '@zenith/channel-meta';
import { recordCommentReply, withTenant, type Pool } from '@zenith/db';

export interface CommentReplyDeps {
  pool: Pool;
  masterKey: Buffer;
  graphApiVersion: string;
  graphBaseUrl?: string;
  fetch?: typeof fetch;
}

export type AutoReplyOutcome =
  | { result: 'replied'; conversationId: string | null }
  | { result: 'skipped'; reason: 'disabled' | 'not_pending' }
  | { result: 'failed'; error: string };

/**
 * Si el negocio lo activó, el bot contesta por privado cada comentario nuevo de Instagram con el
 * texto configurado. Meta deja una sola respuesta privada por comentario, dentro de 7 días: el
 * comentario se toma antes de enviar para no contestarlo dos veces.
 */
export async function autoReplyComment(deps: CommentReplyDeps, tenantId: string, commentId: string): Promise<AutoReplyOutcome> {
  const claimed = await withTenant(deps.pool, tenantId, async (c) => {
    const settings = (await c.query<{ auto_reply: boolean; reply_text: string }>('SELECT auto_reply, reply_text FROM comment_settings WHERE tenant_id = $1', [tenantId]))
      .rows[0];
    if (!settings?.auto_reply) return { skip: 'disabled' as const };
    const row = (
      await c.query<{ id: string; channel_account_id: string; external_comment_id: string; credentials_enc: Buffer | null; page_id: string | null; account_id: string }>(
        `UPDATE social_comments sc SET status = 'replied', reply_text = $2, replied_at = now()
           FROM channel_accounts ca
          WHERE sc.id = $1 AND sc.status = 'new' AND sc.commented_at > now() - interval '7 days' AND ca.id = sc.channel_account_id
          RETURNING sc.id, sc.channel_account_id, sc.external_comment_id, ca.credentials_enc, NULL::text AS page_id, ca.id AS account_id`,
        [commentId, settings.reply_text],
      )
    ).rows[0];
    if (!row) return { skip: 'not_pending' as const };
    return { row, text: settings.reply_text };
  });
  if ('skip' in claimed) return { result: 'skipped', reason: claimed.skip! };

  const fail = async (error: string): Promise<AutoReplyOutcome> => {
    await withTenant(deps.pool, tenantId, (c) => c.query(`UPDATE social_comments SET status = 'failed', reply_error = $2 WHERE id = $1`, [commentId, error.slice(0, 500)]));
    return { result: 'failed', error };
  };
  const { row, text } = claimed;
  if (!row.credentials_enc) return fail('la cuenta de Instagram no tiene credenciales');
  let creds: { accessToken?: string; pageId?: string };
  try {
    creds = JSON.parse(decryptCredentials(row.credentials_enc, deps.masterKey, row.account_id)) as typeof creds;
  } catch {
    return fail('no se pudieron leer las credenciales de la cuenta');
  }
  if (!creds.accessToken || !creds.pageId) return fail('la cuenta de Instagram no tiene la página vinculada');
  try {
    const sent = await sendInstagramPrivateReply(
      { graphApiVersion: deps.graphApiVersion, ...(deps.graphBaseUrl ? { graphBaseUrl: deps.graphBaseUrl } : {}), ...(deps.fetch ? { fetch: deps.fetch } : {}) },
      creds.accessToken,
      creds.pageId,
      row.external_comment_id,
      text,
    );
    const conversationId = await withTenant(deps.pool, tenantId, (c) => recordCommentReply(c, tenantId, row.id, row.channel_account_id, sent, text, null));
    return { result: 'replied', conversationId };
  } catch (e) {
    return fail((e as Error).message);
  }
}
