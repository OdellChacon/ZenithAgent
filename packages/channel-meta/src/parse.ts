import { z } from 'zod';
import type { Channel, MediaRef, MediaType, ParsedEvent, Referral } from '@zenith/core';

/**
 * Webhooks de Messenger (object "page") e Instagram (object "instagram"). Documentación de Meta
 * revisada el 27/11/2026: cada entry trae `messaging[]` con sender.id, recipient.id, timestamp
 * (milisegundos) y el evento: `message` (con `is_echo` si lo mandó la página), `message_edit`
 * (Messenger), `delivery`, `read`, `postback`. Instagram marca con `is_deleted` el mensaje que
 * el cliente borró. Los clientes se identifican por PSID (Messenger) o IGSID (Instagram): no
 * hay teléfono.
 *
 * Revisado el 01/12/2026:
 * - Messenger `message_reads`: `read.watermark` (todo lo enviado antes de ese momento se leyó).
 *   Instagram `messaging_seen`: `read.mid` (el último mensaje visto).
 * - `referral` (de dónde llegó): suelto (`messaging_referrals` / `messaging_referral`, cuando
 *   un cliente que ya escribió vuelve por un enlace o un anuncio), dentro de `message` (el
 *   primer mensaje desde un anuncio) o dentro de `postback` (botón Empezar desde un enlace).
 *   source: ADS, SHORTLINK (m.me) o IGME-SOURCE-LINK (ig.me); ads_context_data trae el anuncio.
 * - Comentarios de la página de Facebook: objeto "page", campo `feed` con item "comment" y
 *   verb "add" (from{id,name}, post_id, comment_id, parent_id, message, created_time).
 */
const referralSchema = z
  .object({
    ref: z.string().optional(),
    source: z.string().optional(),
    type: z.string().optional(),
    ad_id: z.union([z.string(), z.number()]).transform(String).optional(),
    ads_context_data: z
      .object({
        ad_title: z.string().optional(),
        photo_url: z.string().optional(),
        video_url: z.string().optional(),
        post_id: z.union([z.string(), z.number()]).transform(String).optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

function toReferral(r: z.infer<typeof referralSchema> | undefined): Referral | undefined {
  if (!r) return undefined;
  const raw = (r.source ?? '').toUpperCase();
  const source: Referral['source'] = raw === 'ADS' || r.ad_id ? 'ad' : raw.includes('SHORT') || raw.includes('IGME') || raw.includes('LINK') ? 'link' : 'other';
  const ad = r.ads_context_data;
  const out: Referral = { source };
  const set = (k: Exclude<keyof Referral, 'source'>, v: string | undefined, max: number) => {
    if (v) out[k] = v.slice(0, max);
  };
  set('ref', r.ref, 300);
  set('adId', r.ad_id, 100);
  set('adTitle', ad?.ad_title, 200);
  set('photoUrl', ad?.photo_url ?? ad?.video_url, 1000);
  set('postId', ad?.post_id, 100);
  set('raw', r.source, 40);
  return out;
}

const attachmentSchema = z
  .object({
    type: z.string(),
    payload: z.object({ url: z.string().optional(), title: z.string().optional() }).passthrough().nullish(),
  })
  .passthrough();

const messagingSchema = z
  .object({
    sender: z.object({ id: z.string().min(1) }),
    recipient: z.object({ id: z.string().min(1) }),
    timestamp: z.number().optional(),
    message: z
      .object({
        mid: z.string().min(1),
        text: z.string().optional(),
        is_echo: z.boolean().optional(),
        is_deleted: z.boolean().optional(),
        app_id: z.union([z.number(), z.string()]).optional(),
        quick_reply: z.object({ payload: z.string().optional() }).passthrough().optional(),
        attachments: z.array(attachmentSchema).optional(),
        // Respuesta citando un mensaje, o (Instagram) respondiendo a una historia del negocio.
        reply_to: z
          .object({ mid: z.string().optional(), story: z.object({ url: z.string().optional(), id: z.string().optional() }).passthrough().optional() })
          .passthrough()
          .optional(),
        referral: referralSchema.optional(),
      })
      .passthrough()
      .optional(),
    message_edit: z.object({ mid: z.string().min(1), text: z.string().optional() }).passthrough().optional(),
    delivery: z.object({ mids: z.array(z.string()).optional(), watermark: z.number().optional() }).passthrough().optional(),
    // Campo message_reactions. Al quitarla (unreact) puede faltar el emoji.
    reaction: z
      .object({ mid: z.string().min(1), action: z.string().optional(), emoji: z.string().optional(), reaction: z.string().optional() })
      .passthrough()
      .optional(),
    postback: z
      .object({ title: z.string().optional(), payload: z.string().optional(), mid: z.string().optional(), referral: referralSchema.optional() })
      .passthrough()
      .optional(),
    read: z.object({ watermark: z.number().optional(), mid: z.string().optional() }).passthrough().optional(),
    referral: referralSchema.optional(),
  })
  .passthrough();

/**
 * Botones propios (carrusel, menú de Messenger): el payload empieza con "msg:" y lleva el texto
 * que cuenta como lo que escribió el cliente ("Me interesa: Porcelanato Roble").
 */
export const POSTBACK_TEXT_PREFIX = 'msg:';
/** Payload del botón "Empezar" de Messenger. */
export const GET_STARTED_PAYLOAD = 'EMPEZAR';

export const metaMessagingWebhookSchema = z.object({
  object: z.enum(['page', 'instagram']),
  entry: z.array(
    z
      .object({
        id: z.string(),
        time: z.number().optional(),
        messaging: z.array(z.unknown()).optional(),
        // Cambios de la cuenta (Instagram: campo "comments" de las publicaciones).
        changes: z.array(z.object({ field: z.string(), value: z.unknown() }).passthrough()).optional(),
      })
      .passthrough(),
  ),
});

/**
 * Comentario en una publicación de Instagram (campo `comments`). La forma exacta no se pudo
 * confirmar en la documentación de Meta (páginas no disponibles): se lee lo conocido —id, texto,
 * autor y publicación— y se tolera que falte lo demás. **[por confirmar con un webhook real]**
 */
const commentValueSchema = z
  .object({
    // Con el inicio de sesión de Facebook llega `comment_id`; con el de Instagram, `id`.
    id: z.union([z.string(), z.number()]).transform(String).optional(),
    comment_id: z.union([z.string(), z.number()]).transform(String).optional(),
    text: z.string().optional(),
    parent_id: z.union([z.string(), z.number()]).transform(String).optional(),
    from: z.object({ id: z.union([z.string(), z.number()]).transform(String).optional(), username: z.string().optional() }).passthrough().optional(),
    media: z
      .object({ id: z.union([z.string(), z.number()]).transform(String).optional(), media_product_type: z.string().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

function toCommentEvent(accountId: string, time: number | undefined, value: unknown): ParsedEvent | null {
  const parsed = commentValueSchema.safeParse(value);
  if (!parsed.success) return null;
  const v = parsed.data;
  const id = v.comment_id ?? v.id;
  if (!id) return null;
  // Los comentarios de la propia cuenta (el negocio contestando en público) no se atienden.
  if (v.from?.id && v.from.id === accountId) return null;
  return {
    channel: 'instagram',
    channelExternalAccountId: accountId,
    externalEventId: `comment:${id}`,
    kind: 'comment',
    occurredAt: toIso(time ? (time > 1e12 ? time : time * 1000) : undefined),
    comment: {
      id: id.slice(0, 100),
      text: (v.text ?? '').slice(0, 2200),
      ...(v.parent_id ? { parentId: v.parent_id.slice(0, 100) } : {}),
      ...(v.media?.id ? { mediaId: v.media.id.slice(0, 100) } : {}),
      ...(v.media?.media_product_type ? { mediaType: v.media.media_product_type.slice(0, 40) } : {}),
      author: { ...(v.from?.id ? { id: v.from.id.slice(0, 100) } : {}), ...(v.from?.username ? { username: v.from.username.slice(0, 100) } : {}) },
    },
  };
}

/** Comentario en una publicación de la página de Facebook (campo `feed`). */
const feedValueSchema = z
  .object({
    item: z.string(),
    verb: z.string(),
    comment_id: z.union([z.string(), z.number()]).transform(String).optional(),
    post_id: z.union([z.string(), z.number()]).transform(String).optional(),
    parent_id: z.union([z.string(), z.number()]).transform(String).optional(),
    message: z.string().optional(),
    created_time: z.union([z.string(), z.number()]).optional(),
    from: z.object({ id: z.union([z.string(), z.number()]).transform(String).optional(), name: z.string().optional() }).passthrough().optional(),
  })
  .passthrough();

function toFeedCommentEvent(pageId: string, value: unknown): ParsedEvent | null {
  const parsed = feedValueSchema.safeParse(value);
  if (!parsed.success) return null;
  const v = parsed.data;
  if (v.item !== 'comment' || v.verb !== 'add' || !v.comment_id) return null;
  // La página contestando en su propia publicación no es un cliente.
  if (v.from?.id && v.from.id === pageId) return null;
  const created =
    typeof v.created_time === 'number' ? (v.created_time > 1e12 ? v.created_time : v.created_time * 1000) : v.created_time ? Date.parse(v.created_time) : NaN;
  return {
    channel: 'messenger',
    channelExternalAccountId: pageId,
    externalEventId: `comment:${v.comment_id}`,
    kind: 'comment',
    occurredAt: toIso(Number.isFinite(created) ? created : undefined),
    comment: {
      id: v.comment_id.slice(0, 100),
      text: (v.message ?? '').slice(0, 2200),
      // En Facebook, un comentario de primer nivel trae la publicación como "padre".
      ...(v.parent_id && v.parent_id !== v.post_id ? { parentId: v.parent_id.slice(0, 100) } : {}),
      ...(v.post_id ? { mediaId: v.post_id.slice(0, 100) } : {}),
      mediaType: 'FB_POST',
      author: { ...(v.from?.id ? { id: v.from.id.slice(0, 100) } : {}), ...(v.from?.name ? { name: v.from.name.slice(0, 100) } : {}) },
    },
  };
}

export class MetaPayloadError extends Error {
  override name = 'MetaPayloadError';
}

/** Tipo de adjunto de Meta → tipo de archivo del sistema. "file" es un documento. */
const ATTACHMENT_TYPES: Record<string, MediaType> = {
  image: 'image',
  audio: 'audio',
  video: 'video',
  file: 'document',
  sticker: 'sticker',
};

/** Nombre de la reacción de Meta → emoji, por si el aviso no trae el emoji. */
const REACTION_EMOJI: Record<string, string> = { smile: '😆', angry: '😡', sad: '😢', wow: '😮', love: '❤️', like: '👍' };

const toIso = (ms: number | undefined) => {
  const d = new Date(ms ?? Date.now());
  return Number.isFinite(d.getTime()) ? d.toISOString() : new Date().toISOString();
};

function toMedia(attachments: z.infer<typeof attachmentSchema>[] | undefined): MediaRef[] {
  const out: MediaRef[] = [];
  for (const a of attachments ?? []) {
    const type = ATTACHMENT_TYPES[a.type];
    const url = a.payload?.url;
    if (!type || !url) continue;
    out.push({ type, externalMediaId: '', url, ...(a.payload?.title ? { filename: a.payload.title.slice(0, 240) } : {}) });
  }
  return out;
}

function toEvents(channel: Channel, accountId: string, raw: unknown): ParsedEvent[] {
  const parsed = messagingSchema.safeParse(raw);
  if (!parsed.success) return [];
  const m = parsed.data;
  const occurredAt = toIso(m.timestamp);
  const base = { channel, channelExternalAccountId: accountId, occurredAt };

  if (m.message_edit) {
    return [
      {
        ...base,
        kind: 'edit',
        externalEventId: `edit:${m.message_edit.mid}:${m.timestamp ?? ''}`,
        edit: {
          originalExternalMessageId: m.message_edit.mid,
          action: 'edit',
          byBusiness: m.sender.id === accountId,
          ...(m.message_edit.text !== undefined ? { text: m.message_edit.text } : {}),
        },
      },
    ];
  }

  if (m.reaction) {
    // Solo las del cliente; la página también puede reaccionar desde la bandeja de Meta.
    if (m.sender.id === accountId) return [];
    const r = m.reaction;
    const emoji = r.action === 'unreact' ? null : r.emoji?.trim().slice(0, 16) || (r.reaction ? REACTION_EMOJI[r.reaction] ?? '👍' : null);
    return [
      {
        ...base,
        kind: 'reaction',
        externalEventId: `reaction:${r.mid}:${m.sender.id}:${m.timestamp ?? ''}:${r.action ?? 'react'}`,
        from: { externalUserId: m.sender.id },
        reaction: { externalMessageId: r.mid, emoji },
      },
    ];
  }

  if (m.delivery) {
    return (m.delivery.mids ?? []).map((mid) => ({
      ...base,
      kind: 'status' as const,
      externalEventId: `status:${mid}:delivered`,
      status: { externalMessageId: mid, state: 'delivered' as const },
    }));
  }

  if (m.read) {
    if (m.sender.id === accountId) return [];
    const upTo = m.read.watermark !== undefined ? toIso(m.read.watermark) : undefined;
    if (!upTo && !m.read.mid) return [];
    return [
      {
        ...base,
        kind: 'read',
        externalEventId: `read:${m.sender.id}:${m.read.mid ?? m.read.watermark}`,
        from: { externalUserId: m.sender.id },
        read: { ...(upTo ? { upTo } : {}), ...(m.read.mid ? { externalMessageId: m.read.mid } : {}) },
      },
    ];
  }

  if (m.referral && !m.message && !m.postback) {
    // Un cliente que ya había escrito volvió por un enlace o un anuncio.
    const referral = toReferral(m.referral);
    if (!referral || m.sender.id === accountId) return [];
    return [{ ...base, kind: 'referral', externalEventId: `referral:${m.sender.id}:${m.timestamp ?? ''}`, from: { externalUserId: m.sender.id }, referral }];
  }

  if (m.postback) {
    // Botón tocado por el cliente: cuenta como lo que dice el botón, o el texto del payload en
    // los botones propios (carrusel, menú).
    const payload = m.postback.payload ?? '';
    const text = payload.startsWith(POSTBACK_TEXT_PREFIX) ? payload.slice(POSTBACK_TEXT_PREFIX.length).trim() : (m.postback.title ?? payload);
    if (!text) return [];
    const id = m.postback.mid ?? `postback:${m.sender.id}:${m.timestamp ?? ''}`;
    const referral = toReferral(m.postback.referral);
    return [
      {
        ...base,
        kind: 'message',
        externalEventId: `msg:${id}`,
        externalMessageId: id,
        from: { externalUserId: m.sender.id },
        text: text.slice(0, 1000),
        ...(referral ? { referral } : {}),
      },
    ];
  }

  const msg = m.message;
  if (!msg) return [];

  if (msg.is_deleted) {
    return [
      {
        ...base,
        kind: 'edit',
        externalEventId: `revoke:${msg.mid}`,
        edit: { originalExternalMessageId: msg.mid, action: 'revoke', byBusiness: m.sender.id === accountId },
      },
    ];
  }

  const media = toMedia(msg.attachments);
  const text = msg.text ?? undefined;

  if (msg.is_echo) {
    // Lo mandó la página o la cuenta. Con app_id lo envió una app por la API (este sistema u
    // otra herramienta conectada): no es un asesor escribiendo a mano.
    if (msg.app_id !== undefined) {
      return [{ ...base, kind: 'unsupported', externalEventId: `echo:${msg.mid}`, unsupportedType: 'echo_api' }];
    }
    return [
      {
        ...base,
        kind: 'echo',
        externalEventId: `echo:${msg.mid}`,
        externalMessageId: msg.mid,
        to: { externalUserId: m.recipient.id },
        ...(text !== undefined ? { text } : {}),
        ...(media.length ? { media } : {}),
      },
    ];
  }

  const referral = toReferral(msg.referral);
  const event: ParsedEvent = {
    ...base,
    kind: 'message',
    externalEventId: `msg:${msg.mid}`,
    externalMessageId: msg.mid,
    from: { externalUserId: m.sender.id },
    ...(referral ? { referral } : {}),
    ...(msg.reply_to?.mid ? { replyTo: { externalMessageId: msg.reply_to.mid } } : {}),
    // Respuesta a una historia del negocio (Instagram).
    ...(msg.reply_to?.story
      ? { story: { kind: 'reply' as const, ...(msg.reply_to.story.url ? { url: msg.reply_to.story.url } : {}), ...(msg.reply_to.story.id ? { id: msg.reply_to.story.id } : {}) } }
      : {}),
  };
  // El cliente mencionó al negocio en su historia (Instagram): llega como adjunto story_mention.
  const mention = msg.attachments?.find((a) => a.type === 'story_mention');
  if (mention) {
    return [{ ...event, story: { kind: 'mention', ...(mention.payload?.url ? { url: mention.payload.url } : {}) }, ...(text ? { text } : {}) }];
  }
  if (text !== undefined && text !== '') return [{ ...event, text, ...(media.length ? { media } : {}) }];
  if (media.length) return [{ ...event, media }];
  // Gifs, stickers de Instagram, compartidos de historias, etc.
  return [{ ...event, kind: 'unsupported', unsupportedType: msg.attachments?.[0]?.type ?? 'desconocido' }];
}

/**
 * Traduce un webhook de Messenger o Instagram a eventos normalizados. Lanza `MetaPayloadError`
 * si el sobre no es de esos canales; los eventos individuales con forma rara se descartan.
 */
export function parseMetaMessagingWebhook(body: unknown): ParsedEvent[] {
  const envelope = metaMessagingWebhookSchema.safeParse(body);
  if (!envelope.success) throw new MetaPayloadError('El cuerpo no es un webhook de Messenger o Instagram válido');
  const channel: Channel = envelope.data.object === 'page' ? 'messenger' : 'instagram';
  const events: ParsedEvent[] = [];
  for (const entry of envelope.data.entry) {
    for (const raw of entry.messaging ?? []) events.push(...toEvents(channel, entry.id, raw));
    // Comentarios: de Instagram (campo comments) y de la página de Facebook (campo feed).
    for (const change of entry.changes ?? []) {
      const event =
        channel === 'instagram' && change.field === 'comments'
          ? toCommentEvent(entry.id, entry.time, change.value)
          : channel === 'messenger' && change.field === 'feed'
            ? toFeedCommentEvent(entry.id, change.value)
            : null;
      if (event) events.push(event);
    }
  }
  return events;
}
