import { INBOUND_MAX_ATTEMPTS, windowExpiresAt, type ParsedEvent } from '@zenith/core';
import {
  claimWebhookEvent,
  finishWebhookEvent,
  releaseWebhookEvent,
  resolveChannelAccount,
  resolveWhatsAppWaba,
  withTenant,
  type Pool,
  type PoolClient,
} from '@zenith/db';
import { parseTakeoverSettings } from '@zenith/brain';

/** Resta a la hora (en ms) del historial para que su seq quede negativo. */
const HISTORY_SEQ_OFFSET = 10_000_000_000_000;
/** Si el negocio desactivó la retoma automática, igual se mira solo lo de las últimas 12 h. */
const DEFAULT_RECENT_MINUTES = 12 * 60;

export type InboundOutcome =
  | {
      result: 'message';
      tenantId: string;
      conversationId: string;
      messageId: string;
      duplicate: boolean;
      /** Modo de la conversación: solo en 'bot' responde la IA. */
      mode: 'bot' | 'human';
      /** El bot retomó la conversación porque el asesor dejó de escribir desde la app. */
      resumed: boolean;
    }
  | {
      /** Un asesor escribió desde la app de WhatsApp Business: el bot se calla en ese chat. */
      result: 'agent_echo';
      tenantId: string;
      conversationId: string;
      messageId: string;
      duplicate: boolean;
    }
  | {
      /** Chat del historial importado al conectar el número (no despierta al bot). */
      result: 'history';
      tenantId: string;
      conversationId: string;
      imported: number;
    }
  | {
      /** Aviso de conexión (desconexión, reconexión, historial rechazado) aplicado a estos negocios. */
      result: 'account';
      tenantIds: string[];
      notice: NonNullable<ParsedEvent['account']>;
    }
  | {
      /** Comentario nuevo en Instagram (commentId null: ya estaba guardado). */
      result: 'comment';
      tenantId: string;
      commentId: string | null;
    }
  | {
      /** Meta cambió el estado de una plantilla; `tenantIds`: negocios donde quedó guardado. */
      result: 'template';
      tenantIds: string[];
      template: NonNullable<ParsedEvent['template']>;
    }
  | {
      /** Contacto de la agenda de la app: nombre guardado por el negocio. */
      result: 'contact';
      tenantId: string;
      contactId: string | null;
    }
  | { result: 'status'; tenantId: string; updated: number; conversationId?: string }
  /** De dónde llegó un cliente que ya había escrito (anuncio o enlace). */
  | { result: 'referral'; tenantId: string; conversationId: string | null }
  /** Se editó o borró un mensaje ya guardado (por el cliente o por el negocio desde la app). */
  | { result: 'edited'; tenantId: string; conversationId: string | null }
  | { result: 'ignored'; reason: string }
  | { result: 'failed'; reason: string }
  | { result: 'skipped' };

/**
 * Procesa un evento guardado por el gateway: resuelve el tenant, registra contacto,
 * conversación y mensaje (o actualiza el estado de un envío) y marca el evento.
 * Todo lo del tenant ocurre en una transacción con RLS activa.
 *
 * Aún no responde: el cerebro (IA) se conecta en el siguiente paso de F1.
 */
export async function processInboundEvent(pool: Pool, webhookEventId: string): Promise<InboundOutcome> {
  const row = await claimWebhookEvent(pool, webhookEventId);
  if (!row) return { result: 'skipped' }; // ya lo procesó otro worker, o no existe

  const event = row.normalized;
  try {
    if (event.kind === 'unsupported') {
      await finishWebhookEvent(pool, row.id, 'ignored', `tipo no soportado: ${event.unsupportedType ?? 'desconocido'}`);
      return { result: 'ignored', reason: 'unsupported' };
    }

    if (event.kind === 'comment' && event.comment) {
      const account = await resolveChannelAccount(pool, event.channel, event.channelExternalAccountId);
      if (!account) {
        await finishWebhookEvent(pool, row.id, 'failed', 'cuenta de canal desconocida o inactiva');
        return { result: 'failed', reason: 'unknown_channel_account' };
      }
      const cm = event.comment;
      const inserted = await withTenant(pool, account.tenantId, (c) =>
        c.query<{ id: string }>(
          `INSERT INTO social_comments (tenant_id, channel_account_id, external_comment_id, parent_comment_id, media_id, media_type, author_id, author_username, author_name, text, commented_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (channel_account_id, external_comment_id) DO NOTHING
           RETURNING id`,
          [
            account.tenantId,
            account.channelAccountId,
            cm.id,
            cm.parentId ?? null,
            cm.mediaId ?? null,
            cm.mediaType ?? null,
            cm.author.id ?? null,
            cm.author.username ?? null,
            cm.author.name ?? null,
            cm.text,
            event.occurredAt,
          ],
        ),
      );
      await finishWebhookEvent(pool, row.id, 'processed');
      return { result: 'comment', tenantId: account.tenantId, commentId: inserted.rows[0]?.id ?? null };
    }

    if (event.kind === 'template' && event.template) {
      const t = event.template;
      const accounts = await resolveWhatsAppWaba(pool, event.channelExternalAccountId);
      const tenantIds = [...new Set(accounts.map((a) => a.tenantId))];
      if (!tenantIds.length) {
        await finishWebhookEvent(pool, row.id, 'ignored', 'cuenta de WhatsApp Business (WABA) sin números registrados');
        return { result: 'ignored', reason: 'unknown_waba' };
      }
      const changed: string[] = [];
      for (const tenantId of tenantIds) {
        // Los avisos pueden llegar desordenados: uno más viejo no pisa el estado guardado.
        const { rowCount } = await withTenant(pool, tenantId, (c) =>
          c.query(
            `INSERT INTO whatsapp_template_status (tenant_id, waba_id, name, language, event, reason, category, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (tenant_id, waba_id, name, language) DO UPDATE
               SET event = EXCLUDED.event, reason = EXCLUDED.reason, category = COALESCE(EXCLUDED.category, whatsapp_template_status.category),
                   updated_at = EXCLUDED.updated_at
             WHERE whatsapp_template_status.updated_at <= EXCLUDED.updated_at`,
            [tenantId, event.channelExternalAccountId, t.name, t.language, t.event, t.reason ?? null, t.category ?? null, event.occurredAt],
          ),
        );
        if (rowCount) changed.push(tenantId);
      }
      await finishWebhookEvent(pool, row.id, 'processed');
      return { result: 'template', tenantIds: changed, template: t };
    }

    if (event.kind === 'account' && event.account?.scope === 'waba') {
      const accounts = await resolveWhatsAppWaba(pool, event.channelExternalAccountId);
      if (!accounts.length) {
        await finishWebhookEvent(pool, row.id, 'ignored', 'cuenta de WhatsApp Business (WABA) sin números registrados');
        return { result: 'ignored', reason: 'unknown_waba' };
      }
      for (const a of accounts) await withTenant(pool, a.tenantId, (client) => applyAccountNotice(client, a.channelAccountId, event));
      await finishWebhookEvent(pool, row.id, 'processed');
      return { result: 'account', tenantIds: [...new Set(accounts.map((a) => a.tenantId))], notice: event.account };
    }

    const account = await resolveChannelAccount(pool, event.channel, event.channelExternalAccountId);
    if (!account) {
      // Error permanente: reintentar no lo arregla. Queda visible para soporte.
      await finishWebhookEvent(pool, row.id, 'failed', 'cuenta de canal desconocida o inactiva');
      return { result: 'failed', reason: 'unknown_channel_account' };
    }

    return await withTenant(pool, account.tenantId, async (client) => {
      if (event.kind === 'account') {
        await applyAccountNotice(client, account.channelAccountId, event);
        await finishWebhookEvent(client, row.id, 'processed');
        return { result: 'account', tenantIds: [account.tenantId], notice: event.account! } satisfies InboundOutcome;
      }
      const outcome =
        event.kind === 'status'
          ? await applyStatus(client, account.tenantId, event)
          : event.kind === 'read'
            ? await applyRead(client, account.tenantId, account.channelAccountId, event)
            : event.kind === 'referral'
              ? await applyReferral(client, account.tenantId, account.channelAccountId, event)
              : event.kind === 'echo'
            ? await storeAgentEcho(client, account.tenantId, account.channelAccountId, event)
            : event.kind === 'history'
              ? await storeHistory(client, account.tenantId, account.channelAccountId, event)
              : event.kind === 'contact'
                ? await storeAgendaContact(client, account.tenantId, event)
                : event.kind === 'edit'
                  ? await applyEdit(client, account.tenantId, event)
                  : event.kind === 'reaction'
                    ? await applyReaction(client, account.tenantId, event)
                    : event.kind === 'identity'
                      ? await applyIdentityChange(client, account.tenantId, event)
                      : await storeMessage(client, account.tenantId, account.channelAccountId, event);
      if (outcome.result === 'ignored') {
        await finishWebhookEvent(client, row.id, 'ignored', outcome.reason);
        return outcome;
      }
      await finishWebhookEvent(client, row.id, 'processed');
      return outcome;
    });
  } catch (err) {
    const message = (err as Error).message;
    const state = await releaseWebhookEvent(pool, row.id, message, INBOUND_MAX_ATTEMPTS);
    if (state === 'failed') return { result: 'failed', reason: message };
    throw err; // BullMQ reintenta con backoff
  }
}

async function applyStatus(client: PoolClient, tenantId: string, event: ParsedEvent): Promise<InboundOutcome> {
  const st = event.status;
  if (!st) return { result: 'status', tenantId, updated: 0 };
  // Los estados pueden llegar desordenados: no se retrocede de 'read' a 'delivered'.
  const { rowCount } = await client.query(
    `UPDATE outbound_messages
        SET status = $2,
            last_error = CASE WHEN $2 = 'failed' THEN $3 ELSE last_error END,
            updated_at = now()
      WHERE tenant_id = $1 AND external_message_id = $4
        AND CASE status WHEN 'read' THEN 3 WHEN 'delivered' THEN 2 WHEN 'sent' THEN 1 ELSE 0 END
          < CASE $2 WHEN 'read' THEN 3 WHEN 'delivered' THEN 2 WHEN 'sent' THEN 1 ELSE 4 END`,
    [tenantId, st.state, st.errorCode ? `código ${st.errorCode}` : null, st.externalMessageId],
  );
  return { result: 'status', tenantId, updated: rowCount ?? 0 };
}

/** Conversaciones abiertas de este cliente en esta cuenta (para el "leído" y el origen). */
async function customerConversation(client: PoolClient, tenantId: string, channelAccountId: string, event: ParsedEvent): Promise<{ contactId: string; conversationId: string | null } | null> {
  const userId = event.from?.externalUserId;
  if (!userId) return null;
  const row = (
    await client.query<{ contact_id: string; conversation_id: string | null }>(
      `SELECT ci.contact_id,
              (SELECT c.id FROM conversations c WHERE c.channel_account_id = $3 AND c.contact_id = ci.contact_id AND c.status <> 'closed'
                ORDER BY c.updated_at DESC LIMIT 1) AS conversation_id
         FROM contact_identities ci
        WHERE ci.tenant_id = $1 AND ci.channel = $2 AND (ci.external_user_id = $4 OR ($5::text IS NOT NULL AND ci.platform_user_id = $5))
        LIMIT 1`,
      [tenantId, event.channel, channelAccountId, userId, event.from?.userId ?? null],
    )
  ).rows[0];
  return row ? { contactId: row.contact_id, conversationId: row.conversation_id } : null;
}

/**
 * El cliente leyó los mensajes: todo lo enviado hasta ese momento (o hasta el mensaje visto)
 * queda "leído". Messenger y TikTok dicen hasta cuándo; Instagram, el último mensaje visto.
 */
async function applyRead(client: PoolClient, tenantId: string, channelAccountId: string, event: ParsedEvent): Promise<InboundOutcome> {
  const found = await customerConversation(client, tenantId, channelAccountId, event);
  if (!found?.conversationId || !event.read) return { result: 'status', tenantId, updated: 0 };
  let upTo = event.read.upTo ? new Date(event.read.upTo) : null;
  if (event.read.externalMessageId) {
    const seen = (
      await client.query<{ at: Date }>(
        `SELECT o.updated_at AS at FROM outbound_messages o LEFT JOIN messages m ON m.id = o.message_id
          WHERE o.conversation_id = $1 AND (o.external_message_id = $2 OR m.alt_external_ids @> ARRAY[$2::text])
          LIMIT 1`,
        [found.conversationId, event.read.externalMessageId],
      )
    ).rows[0];
    if (seen) upTo = seen.at;
  }
  if (!upTo) return { result: 'status', tenantId, updated: 0 };
  // Un segundo de margen: el momento que manda la plataforma y el nuestro no coinciden exacto.
  const { rowCount } = await client.query(
    `UPDATE outbound_messages SET status = 'read', updated_at = now()
      WHERE conversation_id = $1 AND status IN ('sent', 'delivered') AND updated_at <= $2::timestamptz + interval '1 second'`,
    [found.conversationId, upTo],
  );
  return { result: 'status', tenantId, updated: rowCount ?? 0, conversationId: found.conversationId };
}

/**
 * Un cliente que ya había escrito volvió por un anuncio o un enlace. Se guarda en el contacto (la
 * próxima conversación lo toma) y, si tiene una abierta, en ella. No despierta al bot.
 */
async function applyReferral(client: PoolClient, tenantId: string, channelAccountId: string, event: ParsedEvent): Promise<InboundOutcome> {
  if (!event.referral || !event.from) return { result: 'ignored', reason: 'referral_sin_datos' };
  const contactId = (await customerConversation(client, tenantId, channelAccountId, event))?.contactId ?? (await upsertContact(client, tenantId, event.channel, event.from));
  await client.query('UPDATE contacts SET last_referral = $2, last_referral_at = $3 WHERE id = $1', [contactId, JSON.stringify(event.referral), event.occurredAt]);
  const open = await client.query<{ id: string }>(
    `UPDATE conversations SET referral = $3 WHERE channel_account_id = $1 AND contact_id = $2 AND status <> 'closed' RETURNING id`,
    [channelAccountId, contactId, JSON.stringify(event.referral)],
  );
  return { result: 'referral', tenantId, conversationId: open.rows[0]?.id ?? null };
}

async function storeMessage(
  client: PoolClient,
  tenantId: string,
  channelAccountId: string,
  event: ParsedEvent,
): Promise<InboundOutcome> {
  const from = event.from;
  if (!from) throw new Error('Mensaje sin remitente');

  const contactId = await upsertContact(client, tenantId, event.channel, from);
  const conversationId = await openConversation(client, tenantId, channelAccountId, contactId);
  // De dónde llegó: el del mensaje (anuncio) o, si no trae, el último aviso del contacto en las
  // últimas 24 h. Solo se fija una vez por conversación.
  if (event.referral) {
    await client.query('UPDATE contacts SET last_referral = $2, last_referral_at = $3 WHERE id = $1', [contactId, JSON.stringify(event.referral), event.occurredAt]);
  }
  await client.query(
    `UPDATE conversations c SET referral = COALESCE($2::jsonb, (SELECT ct.last_referral FROM contacts ct WHERE ct.id = c.contact_id AND ct.last_referral_at > now() - interval '24 hours'))
      WHERE c.id = $1 AND c.referral IS NULL`,
    [conversationId, event.referral ? JSON.stringify(event.referral) : null],
  );

  const type =
    event.story?.kind === 'mention'
      ? 'story_mention'
      : (event.media?.[0]?.type ?? (event.location ? 'location' : event.sharedContacts ? 'contacts' : 'text'));
  let body = event.location ? locationText(event.location) : event.sharedContacts ? contactsText(event.sharedContacts) : (event.text ?? null);
  // Historias de Instagram: la respuesta a una historia del negocio o la mención en la del cliente.
  const story = event.story ? [{ story: event.story }] : [];
  let attachments: unknown[] = event.location
    ? [{ location: event.location }]
    : event.sharedContacts
      ? [{ contacts: event.sharedContacts }]
      : event.media?.length
        ? [...event.media, ...story]
        : story;
  // Catálogo de Meta (WhatsApp): el pedido del carrito o el producto del que habla, con el nombre
  // del producto (el catálogo de Meta usa como id el código del producto o su id en la tienda).
  if (event.order || event.product) {
    const codes = event.order ? event.order.items.map((i) => i.retailerId) : [event.product!.retailerId];
    const names = new Map(
      (
        await client.query<{ sku: string; name: string; id: string }>(
          `SELECT DISTINCT ON (code) code AS sku, name, id FROM (
             SELECT COALESCE(nullif(btrim(sku), ''), external_id) AS code, name, id, synced_at FROM products WHERE active) p
            WHERE code = ANY($1::text[]) ORDER BY code, synced_at DESC`,
          [codes],
        )
      ).rows.map((r) => [r.sku, r]),
    );
    if (event.order) {
      const items = event.order.items.map((i) => ({ ...i, name: names.get(i.retailerId)?.name ?? null, productId: names.get(i.retailerId)?.id ?? null }));
      body = [
        '🛒 Pedido desde el catálogo',
        ...items.map((i) => `- ${i.quantity} × ${i.name ?? `producto ${i.retailerId}`}`),
        ...(event.order.note ? [`Nota: ${event.order.note}`] : []),
      ].join('\n');
      attachments = [{ order: { catalogId: event.order.catalogId, items, ...(event.order.note ? { note: event.order.note } : {}) } }];
    } else {
      const p = event.product!;
      const known = names.get(p.retailerId);
      const name = known?.name ?? p.title ?? `producto ${p.retailerId}`;
      // Lo que escribió el cliente, con el producto al que se refiere para el bot y el asesor.
      body = event.text && !event.text.startsWith('Producto') ? `[Sobre el producto «${name}»] ${event.text}` : `Me interesa este producto: ${name}`;
      attachments = [{ product: { retailerId: p.retailerId, name, productId: known?.id ?? null } }];
    }
  }
  if (event.form) attachments = [{ form: event.form }];
  // Si cita un mensaje, se guarda cuál, siempre que sea de una conversación de este mismo cliente.
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO messages (tenant_id, conversation_id, direction, author, type, body, attachments, external_message_id, created_at, reply_to_message_id)
     VALUES ($1, $2, 'in', 'customer', $3, $4, $5, $6, $7,
             (SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conversation_id
               WHERE $8::text IS NOT NULL AND m.tenant_id = $1 AND (m.external_message_id = $8 OR m.alt_external_ids @> ARRAY[$8::text]) AND c.contact_id = $9
               LIMIT 1))
     ON CONFLICT (tenant_id, external_message_id) WHERE external_message_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [tenantId, conversationId, type, body, JSON.stringify(attachments), event.externalMessageId ?? null, event.occurredAt, event.replyTo?.externalMessageId ?? null, contactId],
  );

  let messageId = inserted.rows[0]?.id;
  const duplicate = !messageId;
  if (!messageId) {
    const existing = await client.query<{ id: string }>(
      'SELECT id FROM messages WHERE tenant_id = $1 AND external_message_id = $2',
      [tenantId, event.externalMessageId],
    );
    messageId = existing.rows[0]?.id;
    if (!messageId) throw new Error('No se encontró el mensaje duplicado');
  }

  const resumed = await resumeBotIfAgentLeft(client, tenantId, conversationId);

  // La ventana se mide desde el último mensaje del usuario, aunque lleguen desordenados.
  const occurredAt = new Date(event.occurredAt);
  const updated = await client.query<{ mode: 'bot' | 'human' }>(
    `UPDATE conversations
        SET last_inbound_at = GREATEST(COALESCE(last_inbound_at, $2), $2),
            window_expires_at = GREATEST(COALESCE(window_expires_at, $3), $3),
            updated_at = now()
      WHERE id = $1
      RETURNING mode`,
    [conversationId, occurredAt, windowExpiresAt(occurredAt, event.channel)],
  );

  return { result: 'message', tenantId, conversationId, messageId, duplicate, mode: updated.rows[0]!.mode, resumed };
}

/**
 * Edición o borrado de un mensaje ya guardado. Al borrar se quita el contenido (el cliente o el
 * asesor decidió retirarlo) y queda la marca para el panel. No despierta al bot: el cliente que
 * corrige algo suele mandar después otro mensaje.
 */
async function applyEdit(client: PoolClient, tenantId: string, event: ParsedEvent): Promise<InboundOutcome> {
  const e = event.edit;
  if (!e) throw new Error('Edición sin datos');
  const { rows } =
    e.action === 'revoke'
      ? await client.query<{ conversation_id: string }>(
          `UPDATE messages SET body = NULL, attachments = '[]'::jsonb, deleted_at = COALESCE(deleted_at, $3)
            WHERE tenant_id = $1 AND external_message_id = $2 RETURNING conversation_id`,
          [tenantId, e.originalExternalMessageId, event.occurredAt],
        )
      : // Las ediciones pueden llegar desordenadas: una más vieja que la guardada no pisa el texto.
        await client.query<{ conversation_id: string }>(
          `UPDATE messages
              SET body = CASE WHEN edited_at IS NULL OR edited_at <= $4 THEN COALESCE($3, body) ELSE body END,
                  edited_at = GREATEST(edited_at, $4)
            WHERE tenant_id = $1 AND external_message_id = $2 AND deleted_at IS NULL RETURNING conversation_id`,
          [tenantId, e.originalExternalMessageId, e.text ?? null, event.occurredAt],
        );
  if (!rows[0]) return { result: 'ignored', reason: 'edición de un mensaje que no está guardado' };
  return { result: 'edited', tenantId, conversationId: rows[0].conversation_id };
}

/**
 * El cliente reaccionó (o quitó la reacción) a un mensaje de su conversación. Queda en el
 * mensaje; no despierta al bot. Si llegan desordenadas, gana la más reciente.
 */
async function applyReaction(client: PoolClient, tenantId: string, event: ParsedEvent): Promise<InboundOutcome> {
  const r = event.reaction;
  if (!r || !event.from) throw new Error('Reacción sin datos');
  const { rows } = await client.query<{ conversation_id: string }>(
    `UPDATE messages m SET customer_reaction = $3, reacted_at = $4
      WHERE m.tenant_id = $1 AND (m.external_message_id = $2 OR m.alt_external_ids @> ARRAY[$2::text]) AND m.deleted_at IS NULL
        AND (m.reacted_at IS NULL OR m.reacted_at <= $4)
        AND m.conversation_id IN (
          SELECT c.id FROM conversations c JOIN contact_identities ci ON ci.contact_id = c.contact_id
           WHERE ci.tenant_id = $1 AND ci.channel = $5 AND (ci.external_user_id = $6 OR ($7::text IS NOT NULL AND ci.platform_user_id = $7)))
      RETURNING m.conversation_id`,
    [tenantId, r.externalMessageId, r.emoji, event.occurredAt, event.channel, event.from.externalUserId, event.from.userId ?? null],
  );
  if (!rows[0]) return { result: 'ignored', reason: 'reacción a un mensaje que no está guardado' };
  return { result: 'edited', tenantId, conversationId: rows[0].conversation_id };
}

/**
 * El cliente cambió de número o de id de usuario de WhatsApp. Se actualiza la misma identidad
 * para que siga siendo la misma conversación y se le pueda seguir escribiendo.
 */
async function applyIdentityChange(client: PoolClient, tenantId: string, event: ParsedEvent): Promise<InboundOutcome> {
  const change = event.identity;
  const from = event.from;
  if (!change || !from) throw new Error('Cambio de identidad sin datos');
  const keys = [from.externalUserId, from.userId, change.previousUserId].filter((k): k is string => Boolean(k));
  const { rows } = await client.query<{ id: string; contact_id: string; external_user_id: string }>(
    `SELECT id, contact_id, external_user_id FROM contact_identities
      WHERE tenant_id = $1 AND channel = $2 AND (external_user_id = ANY($3::text[]) OR platform_user_id = ANY($3::text[]))
      LIMIT 1`,
    [tenantId, event.channel, keys],
  );
  const identity = rows[0];
  if (!identity) return { result: 'ignored', reason: 'cambio de identidad de un cliente que no está guardado' };
  // Si se le escribía por su id de usuario, el nuevo id pasa a ser a quien se le escribe; si
  // cambió de número, el número nuevo. Sin pisar la identidad de otro cliente.
  const usedUserId = !/^\d+$/.test(identity.external_user_id);
  const newExternal = change.newPhone ?? (usedUserId ? change.newUserId : undefined);
  await client.query(
    `UPDATE contact_identities SET platform_user_id = COALESCE($2, platform_user_id),
            external_user_id = CASE WHEN $3::text IS NOT NULL AND NOT EXISTS (
                 SELECT 1 FROM contact_identities o WHERE o.tenant_id = $4 AND o.channel = $5 AND o.external_user_id = $3 AND o.id <> $1)
               THEN $3 ELSE external_user_id END
      WHERE id = $1`,
    [identity.id, change.newUserId ?? null, newExternal ?? null, tenantId, event.channel],
  );
  if (change.newPhone) await client.query('UPDATE contacts SET phone = $2, updated_at = now() WHERE id = $1', [identity.contact_id, change.newPhone]);
  return { result: 'contact', tenantId, contactId: identity.contact_id };
}

/** "Casa de Pedro, Av. Libertador (7.7669, -72.2250)" — lo que ve el asesor y el bot. */
function locationText(l: NonNullable<ParsedEvent['location']>): string {
  const label = [l.name, l.address].filter(Boolean).join(', ');
  const coords = `${l.latitude.toFixed(5)}, ${l.longitude.toFixed(5)}`;
  return label ? `${label} (${coords})` : coords;
}

/** "Arq. Luis Pérez: 584141112233" — una línea por contacto. */
function contactsText(list: NonNullable<ParsedEvent['sharedContacts']>): string {
  return list.map((c) => (c.phones.length ? `${c.name}: ${c.phones.join(', ')}` : c.name)).join('\n');
}

/**
 * Si un asesor atendió desde la app y lleva más de `resumeBotAfterMinutes` sin escribir, el
 * bot vuelve a atender. No toca chats tomados desde el panel (esos se devuelven a mano).
 */
async function resumeBotIfAgentLeft(client: PoolClient, tenantId: string, conversationId: string): Promise<boolean> {
  const tenant = await client.query<{ settings: unknown }>('SELECT settings FROM tenants WHERE id = $1', [tenantId]);
  const { resumeBotAfterMinutes } = parseTakeoverSettings(tenant.rows[0]?.settings);
  if (resumeBotAfterMinutes <= 0) return false;
  const { rowCount } = await client.query(
    `UPDATE conversations SET mode = 'bot', agent_active_at = NULL, updated_at = now()
      WHERE id = $1 AND mode = 'human' AND assigned_user_id IS NULL
        AND agent_active_at < now() - make_interval(mins => $2)`,
    [conversationId, resumeBotAfterMinutes],
  );
  if (!rowCount) return false;
  await client.query('UPDATE handoffs SET returned_at = now() WHERE conversation_id = $1 AND returned_at IS NULL', [conversationId]);
  return true;
}

/**
 * Guarda lo que un asesor mandó desde la app de WhatsApp Business y calla al bot en ese chat.
 * Si había un pase a asesor esperando, queda como atendido. No mueve la ventana de 24 h:
 * según Meta, los mensajes de la app no la abren ni la extienden.
 */
async function storeAgentEcho(
  client: PoolClient,
  tenantId: string,
  channelAccountId: string,
  event: ParsedEvent,
): Promise<InboundOutcome> {
  const to = event.to;
  if (!to) throw new Error('Copia de mensaje sin destinatario');

  // Lo que manda la API no debería volver como copia; si vuelve, es del bot y no cuenta.
  const own = await client.query('SELECT 1 FROM outbound_messages WHERE tenant_id = $1 AND external_message_id = $2', [
    tenantId,
    event.externalMessageId,
  ]);
  if (own.rowCount) return { result: 'ignored', reason: 'copia de un mensaje enviado por la API' };

  const contactId = await upsertContact(client, tenantId, event.channel, to);
  const conversationId = await openConversation(client, tenantId, channelAccountId, contactId);

  // La copia puede llegar antes de que el worker de salida guarde el id que devolvió Meta: si
  // este sistema está mandando ese mismo texto en el chat y todavía no tiene el id, es nuestra.
  // Un envío que ya guardó su id no absorbe copias: si un asesor escribe lo mismo que el bot
  // (un "ok", un "gracias") desde el teléfono, se registra como suyo.
  if (event.text) {
    const recent = await client.query(
      `SELECT 1 FROM outbound_messages
        WHERE conversation_id = $1 AND status IN ('sending', 'sent') AND external_message_id IS NULL
          AND updated_at > now() - interval '2 minutes' AND btrim(payload->>'text') = btrim($2)
        LIMIT 1`,
      [conversationId, event.text],
    );
    if (recent.rowCount) return { result: 'ignored', reason: 'copia de un mensaje enviado por la API' };
  }

  const type = event.media?.[0]?.type ?? (event.unsupportedType ? event.unsupportedType : 'text');
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO messages (tenant_id, conversation_id, direction, author, type, body, attachments, external_message_id, created_at)
     VALUES ($1, $2, 'out', 'agent', $3, $4, $5, $6, $7)
     ON CONFLICT (tenant_id, external_message_id) WHERE external_message_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [tenantId, conversationId, type, event.text ?? null, JSON.stringify(event.media ?? []), event.externalMessageId ?? null, event.occurredAt],
  );
  let messageId = inserted.rows[0]?.id;
  const duplicate = !messageId;
  if (!messageId) {
    const existing = await client.query<{ id: string }>('SELECT id FROM messages WHERE tenant_id = $1 AND external_message_id = $2', [
      tenantId,
      event.externalMessageId,
    ]);
    messageId = existing.rows[0]?.id;
    if (!messageId) throw new Error('No se encontró el mensaje duplicado');
  }

  const occurredAt = new Date(event.occurredAt);
  await client.query(
    `UPDATE conversations
        SET mode = 'human',
            agent_active_at = GREATEST(COALESCE(agent_active_at, $2), $2),
            last_outbound_at = GREATEST(COALESCE(last_outbound_at, $2), $2),
            updated_at = now()
      WHERE id = $1`,
    [conversationId, occurredAt],
  );
  await client.query('UPDATE handoffs SET taken_at = now() WHERE conversation_id = $1 AND returned_at IS NULL AND taken_at IS NULL', [
    conversationId,
  ]);
  return { result: 'agent_echo', tenantId, conversationId, messageId, duplicate };
}

/**
 * Guarda un chat del historial que Meta manda al conectar un número que ya usaba la app.
 * No despierta al bot, no mueve la ventana de 24 h ni dispara seguimientos: solo deja el
 * contexto a la vista del asesor y del bot. Si el asesor escribió hace poco (dentro del plazo
 * de takeover), el chat queda en sus manos igual que con una copia de la app.
 */
async function storeHistory(client: PoolClient, tenantId: string, channelAccountId: string, event: ParsedEvent): Promise<InboundOutcome> {
  const from = event.from;
  const history = event.history;
  if (!from || !history) throw new Error('Historial sin cliente');

  const contactId = await upsertContact(client, tenantId, event.channel, from);
  const conversationId = await openConversation(client, tenantId, channelAccountId, contactId);

  let imported = 0;
  let latest: Date | null = null;
  let latestBusiness: Date | null = null;
  for (const [i, m] of history.messages.entries()) {
    const at = new Date(m.occurredAt);
    if (!latest || at > latest) latest = at;
    if (m.fromBusiness && (!latestBusiness || at > latestBusiness)) latestBusiness = at;
    // seq negativo y creciente con la hora: lo importado queda antes que lo recibido en vivo,
    // que siempre es posterior a la conexión.
    const seq = Math.floor(at.getTime() / 1000) * 1000 + (i % 1000) - HISTORY_SEQ_OFFSET;
    const type = m.media?.[0]?.type ?? m.type;
    const res = await client.query<{ inserted: boolean }>(
      `INSERT INTO messages (tenant_id, conversation_id, direction, author, type, body, attachments, external_message_id, created_at, seq)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (tenant_id, external_message_id) WHERE external_message_id IS NOT NULL
       DO UPDATE SET type = EXCLUDED.type, attachments = EXCLUDED.attachments, body = COALESCE(EXCLUDED.body, messages.body)
        -- Meta manda primero un aviso sin archivo y después el archivo del mismo mensaje.
        WHERE messages.type = 'media_placeholder' AND EXCLUDED.type <> 'media_placeholder'
       RETURNING (xmax = 0) AS inserted`,
      [
        tenantId,
        conversationId,
        m.fromBusiness ? 'out' : 'in',
        m.fromBusiness ? 'agent' : 'customer',
        type,
        m.text ?? null,
        JSON.stringify(m.media ?? []),
        m.externalMessageId,
        at,
        seq,
      ],
    );
    if (res.rows[0]?.inserted) imported++;
  }

  const tenant = await client.query<{ settings: unknown }>('SELECT settings FROM tenants WHERE id = $1', [tenantId]);
  const { resumeBotAfterMinutes } = parseTakeoverSettings(tenant.rows[0]?.settings);
  const recentMinutes = resumeBotAfterMinutes > 0 ? resumeBotAfterMinutes : DEFAULT_RECENT_MINUTES;
  await client.query(
    `UPDATE conversations
        SET -- Un chat creado por la importación se ordena por su último mensaje, no por hoy.
            updated_at = CASE WHEN last_inbound_at IS NULL AND last_outbound_at IS NULL THEN $2 ELSE updated_at END,
            mode = CASE WHEN $3::timestamptz > now() - make_interval(mins => $4) AND assigned_user_id IS NULL THEN 'human' ELSE mode END,
            agent_active_at = CASE WHEN $3::timestamptz > now() - make_interval(mins => $4) AND assigned_user_id IS NULL
                                   THEN GREATEST(agent_active_at, $3) ELSE agent_active_at END
      WHERE id = $1`,
    [conversationId, latest, latestBusiness, recentMinutes],
  );

  await client.query(
    `UPDATE channel_accounts
        SET history_progress = GREATEST(COALESCE(history_progress, 0), $2),
            history_status = CASE WHEN GREATEST(COALESCE(history_progress, 0), $2) >= 100 THEN 'done' ELSE 'importing' END
      WHERE id = $1 AND history_status IS DISTINCT FROM 'declined'`,
    [channelAccountId, Math.max(0, Math.min(100, Math.round(history.progress)))],
  );
  return { result: 'history', tenantId, conversationId, imported };
}

/**
 * Nombre con el que el negocio guardó al cliente en la agenda del teléfono. Queda en el perfil
 * de su identidad (agendaName) y pasa a ser el nombre del contacto si este no tenía nombre o
 * seguía con el de su perfil de WhatsApp; no pisa un nombre que alguien cambió en el panel.
 * Al borrarlo de la agenda solo se quita agendaName.
 */
async function storeAgendaContact(client: PoolClient, tenantId: string, event: ParsedEvent): Promise<InboundOutcome> {
  const c = event.contact;
  if (!c) throw new Error('Contacto sin datos');
  if (c.action === 'remove') {
    const { rows } = await client.query<{ contact_id: string }>(
      `UPDATE contact_identities SET profile = profile - 'agendaName'
        WHERE tenant_id = $1 AND channel = 'whatsapp' AND external_user_id = $2 RETURNING contact_id`,
      [tenantId, c.phone],
    );
    return { result: 'contact', tenantId, contactId: rows[0]?.contact_id ?? null };
  }
  if (!c.fullName) return { result: 'ignored', reason: 'contacto sin nombre' };
  const contactId = await upsertContact(client, tenantId, 'whatsapp', { externalUserId: c.phone, phone: c.phone });
  await client.query(
    `UPDATE contacts ct
        SET name = $3, updated_at = now()
       FROM contact_identities ci
      WHERE ct.id = $2 AND ci.contact_id = ct.id AND ci.tenant_id = $1 AND ci.channel = 'whatsapp' AND ci.external_user_id = $4
        AND (ct.name IS NULL OR ct.name = ci.profile->>'name' OR ct.name = ci.profile->>'agendaName')`,
    [tenantId, contactId, c.fullName, c.phone],
  );
  await client.query(
    `UPDATE contact_identities SET profile = profile || jsonb_build_object('agendaName', $3::text)
      WHERE tenant_id = $1 AND channel = 'whatsapp' AND external_user_id = $2`,
    [tenantId, c.phone, c.fullName],
  );
  return { result: 'contact', tenantId, contactId };
}

/** Desconexión, reconexión o historial rechazado: queda en la cuenta del canal y el panel avisa. */
async function applyAccountNotice(client: PoolClient, channelAccountId: string, event: ParsedEvent): Promise<void> {
  const notice = event.account;
  if (!notice) return;
  if (notice.type === 'disconnected') {
    await client.query(
      `UPDATE channel_accounts SET disconnected_at = COALESCE(disconnected_at, $2), disconnect_reason = $3 WHERE id = $1`,
      [channelAccountId, event.occurredAt, notice.reason ?? notice.event ?? null],
    );
  } else if (notice.type === 'limit') {
    // El aviso es de la WABA: se aplica al número que nombra (si el nombre guardado trae sus dígitos).
    await client.query(
      `UPDATE channel_accounts SET messaging_limit = $2, messaging_limit_at = $3
        WHERE id = $1 AND (messaging_limit_at IS NULL OR messaging_limit_at <= $3)
          AND ($4::text IS NULL OR regexp_replace(coalesce(display_name, ''), '\\D', '', 'g') = ''
               OR position($4 in regexp_replace(coalesce(display_name, ''), '\\D', '', 'g')) > 0)`,
      [channelAccountId, notice.limit ?? null, event.occurredAt, notice.displayPhone ?? null],
    );
  } else if (notice.type === 'reconnected') {
    // Un aviso viejo de reconexión no borra una desconexión posterior.
    await client.query(
      `UPDATE channel_accounts SET disconnected_at = NULL, disconnect_reason = NULL
        WHERE id = $1 AND (disconnected_at IS NULL OR disconnected_at <= $2)`,
      [channelAccountId, event.occurredAt],
    );
  } else {
    await client.query(`UPDATE channel_accounts SET history_status = 'declined' WHERE id = $1`, [channelAccountId]);
  }
}

async function upsertContact(
  client: PoolClient,
  tenantId: string,
  channel: ParsedEvent['channel'],
  from: NonNullable<ParsedEvent['from']>,
): Promise<string> {
  const profile = JSON.stringify({ ...(from.displayName ? { name: from.displayName } : {}), ...(from.username ? { username: from.username } : {}) });
  const userId = from.userId ?? null;
  // El cliente puede llegar con teléfono o solo con su id de usuario de WhatsApp (nombre de
  // usuario): se busca por cualquiera de los dos y se guarda el id para la próxima vez.
  const existing = await client.query<{ contact_id: string }>(
    `UPDATE contact_identities SET profile = profile || $4::jsonb, platform_user_id = COALESCE(platform_user_id, $5)
      WHERE id = (SELECT id FROM contact_identities
                   WHERE tenant_id = $1 AND channel = $2 AND (external_user_id = $3 OR ($5::text IS NOT NULL AND platform_user_id = $5))
                   ORDER BY (external_user_id = $3) DESC LIMIT 1)
      RETURNING contact_id`,
    [tenantId, channel, from.externalUserId, profile, userId],
  );
  if (existing.rows[0]) {
    // Si el cliente vuelve a mostrar su número, queda en el contacto.
    if (from.phone) {
      await client.query('UPDATE contacts SET phone = $2 WHERE id = $1 AND phone IS NULL', [existing.rows[0].contact_id, from.phone]);
    }
    return existing.rows[0].contact_id;
  }

  const contact = await client.query<{ id: string }>(
    'INSERT INTO contacts (tenant_id, name, phone) VALUES ($1, $2, $3) RETURNING id',
    [tenantId, from.displayName ?? from.username ?? null, from.phone ?? null],
  );
  const newContactId = contact.rows[0]!.id;

  const identity = await client.query<{ contact_id: string }>(
    `INSERT INTO contact_identities (tenant_id, contact_id, channel, external_user_id, profile, platform_user_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id, channel, external_user_id) DO UPDATE SET profile = contact_identities.profile
     RETURNING contact_id`,
    [tenantId, newContactId, channel, from.externalUserId, profile, userId],
  );
  const contactId = identity.rows[0]!.contact_id;
  if (contactId !== newContactId) {
    // Otro worker creó la identidad a la vez: se descarta el contacto sobrante.
    await client.query('DELETE FROM contacts WHERE id = $1', [newContactId]);
  }
  return contactId;
}

async function openConversation(client: PoolClient, tenantId: string, channelAccountId: string, contactId: string): Promise<string> {
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO conversations (tenant_id, contact_id, channel_account_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (channel_account_id, contact_id) WHERE status <> 'closed' DO NOTHING
     RETURNING id`,
    [tenantId, contactId, channelAccountId],
  );
  if (inserted.rows[0]) return inserted.rows[0].id;
  const open = await client.query<{ id: string }>(
    `SELECT id FROM conversations
      WHERE channel_account_id = $1 AND contact_id = $2 AND status <> 'closed'
      FOR UPDATE`,
    [channelAccountId, contactId],
  );
  if (!open.rows[0]) throw new Error('No se pudo abrir la conversación');
  return open.rows[0].id;
}
