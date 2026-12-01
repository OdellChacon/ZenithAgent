import { z } from 'zod';
import type { Channel, MediaRef, MediaType, ParsedEvent } from '@zenith/core';

/**
 * Webhooks de Messenger (object "page") e Instagram (object "instagram"). Documentación de Meta
 * revisada el 27/11/2026: cada entry trae `messaging[]` con sender.id, recipient.id, timestamp
 * (milisegundos) y el evento: `message` (con `is_echo` si lo mandó la página), `message_edit`
 * (Messenger), `delivery`, `read`, `postback`. Instagram marca con `is_deleted` el mensaje que
 * el cliente borró. Los clientes se identifican por PSID (Messenger) o IGSID (Instagram): no
 * hay teléfono.
 */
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
    postback: z.object({ title: z.string().optional(), payload: z.string().optional(), mid: z.string().optional() }).passthrough().optional(),
  })
  .passthrough();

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
    id: z.union([z.string(), z.number()]).transform(String),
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
  // Los comentarios de la propia cuenta (el negocio contestando en público) no se atienden.
  if (v.from?.id && v.from.id === accountId) return null;
  return {
    channel: 'instagram',
    channelExternalAccountId: accountId,
    externalEventId: `comment:${v.id}`,
    kind: 'comment',
    occurredAt: toIso(time ? (time > 1e12 ? time : time * 1000) : undefined),
    comment: {
      id: v.id.slice(0, 100),
      text: (v.text ?? '').slice(0, 2200),
      ...(v.parent_id ? { parentId: v.parent_id.slice(0, 100) } : {}),
      ...(v.media?.id ? { mediaId: v.media.id.slice(0, 100) } : {}),
      ...(v.media?.media_product_type ? { mediaType: v.media.media_product_type.slice(0, 40) } : {}),
      author: { ...(v.from?.id ? { id: v.from.id.slice(0, 100) } : {}), ...(v.from?.username ? { username: v.from.username.slice(0, 100) } : {}) },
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

  if (m.postback) {
    // Botón tocado por el cliente: cuenta como lo que dice el botón.
    const text = m.postback.title ?? m.postback.payload;
    if (!text) return [];
    const id = m.postback.mid ?? `postback:${m.sender.id}:${m.timestamp ?? ''}`;
    return [{ ...base, kind: 'message', externalEventId: `msg:${id}`, externalMessageId: id, from: { externalUserId: m.sender.id }, text }];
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

  const event: ParsedEvent = {
    ...base,
    kind: 'message',
    externalEventId: `msg:${msg.mid}`,
    externalMessageId: msg.mid,
    from: { externalUserId: m.sender.id },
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
    // Comentarios de Instagram (Messenger no: los de la página de Facebook no se atienden aún).
    if (channel === 'instagram') {
      for (const change of entry.changes ?? []) {
        if (change.field !== 'comments') continue;
        const event = toCommentEvent(entry.id, entry.time, change.value);
        if (event) events.push(event);
      }
    }
  }
  return events;
}
