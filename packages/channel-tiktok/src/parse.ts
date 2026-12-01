import { z } from 'zod';
import type { MediaRef, ParsedEvent, Referral } from '@zenith/core';

/**
 * Webhooks de TikTok Business Messaging API (documentación oficial v1.3, revisada el 01/12/2026).
 * Sobre: { client_key, event, create_time (s), user_openid (la cuenta del negocio = business_id),
 * content } donde `content` es JSON en texto. Eventos:
 * - im_receive_msg: el cliente escribió (text, image, video, share_post, emoji, sticker…).
 * - im_receive_msg_eu: cliente del EEE, Suiza o Reino Unido: no trae el contenido.
 * - im_send_msg: lo mandó el negocio; message_tag.source dice desde dónde (APP, WEB, API,
 *   OTHERS = mensajes automáticos de TikTok).
 * - im_mark_read_msg: el cliente leyó todo hasta read.last_read_timestamp (ms).
 * - im_referral_msg: el cliente entró desde un anuncio o un enlace TikTok.me.
 * - im_receive_high_intent_comment: comentario con intención de compra (solo EE. UU., Vietnam,
 *   Indonesia y Tailandia).
 * Para contestar se usa conversation_id: ese es el id del cliente aquí (externalUserId); el
 * unique_identifier (igual en todas las APIs) queda como userId.
 */
export class TikTokPayloadError extends Error {
  override name = 'TikTokPayloadError';
}

const envelopeSchema = z.object({
  client_key: z.string().optional(),
  event: z.string().min(1),
  create_time: z.number().optional(),
  user_openid: z.string().min(1),
  content: z.string(),
});

const userSchema = z.object({ id: z.string().optional(), role: z.string().optional() }).passthrough();

const contentSchema = z
  .object({
    from: z.string().optional(),
    to: z.string().optional(),
    unique_identifier: z.string().optional(),
    from_user: userSchema.optional(),
    to_user: userSchema.optional(),
    conversation_id: z.string().optional(),
    message_id: z.string().optional(),
    timestamp: z.number().optional(),
    type: z.string().optional(),
    text: z.object({ body: z.string().optional() }).passthrough().optional(),
    image: z.object({ media_id: z.string().optional() }).passthrough().optional(),
    video: z.object({ media_id: z.string().optional() }).passthrough().optional(),
    share_post: z.object({ embed_url: z.string().optional(), video_id: z.string().optional() }).passthrough().optional(),
    referenced_message_info: z.object({ referenced_message_id: z.string().optional() }).passthrough().optional(),
    reaction: z
      .array(
        z
          .object({ operation: z.string().optional(), type: z.string().optional(), emoji: z.string().optional(), original_msg_id: z.string().optional() })
          .passthrough(),
      )
      .optional(),
    message_tag: z.object({ source: z.string().optional() }).passthrough().optional(),
    auto_message_type: z.string().optional(),
    read: z.object({ last_read_timestamp: z.number().optional() }).passthrough().optional(),
    referral: z
      .object({
        source: z.string().optional(),
        ad: z
          .object({ ad_id: z.string().optional(), ad_name: z.string().optional(), embed_url: z.string().optional() })
          .passthrough()
          .optional(),
        short_link: z.object({ ref: z.string().optional(), prefilled_message: z.string().optional() }).passthrough().optional(),
      })
      .passthrough()
      .optional(),
    comment_id: z.string().optional(),
    comment_text: z.string().optional(),
  })
  .passthrough();

const toIso = (ms: number | undefined) => {
  const d = new Date(ms ?? Date.now());
  return Number.isFinite(d.getTime()) ? d.toISOString() : new Date().toISOString();
};

/** Datos del cliente: su username, su id estable y la conversación (para contestarle). */
function customer(c: z.infer<typeof contentSchema>, side: 'from' | 'to') {
  const username = side === 'from' ? c.from : c.to;
  const user = side === 'from' ? c.from_user : c.to_user;
  const userId = c.unique_identifier ?? (user?.role === 'personal_account' ? user.id : undefined);
  return {
    externalUserId: c.conversation_id ?? '',
    ...(userId ? { userId: userId.slice(0, 200) } : {}),
    ...(username ? { username: username.slice(0, 100), displayName: `@${username.slice(0, 100)}` } : {}),
  };
}

function toReferral(r: NonNullable<z.infer<typeof contentSchema>['referral']>): Referral {
  const src = (r.source ?? '').toLowerCase();
  const out: Referral = { source: src === 'ad' ? 'ad' : src === 'short_link' ? 'link' : 'other', ...(r.source ? { raw: r.source.slice(0, 40) } : {}) };
  if (r.ad?.ad_id) out.adId = r.ad.ad_id.slice(0, 100);
  if (r.ad?.ad_name) out.adTitle = r.ad.ad_name.slice(0, 200);
  if (r.ad?.embed_url) out.postId = r.ad.embed_url.slice(0, 300);
  if (r.short_link?.ref) out.ref = r.short_link.ref.slice(0, 300);
  if (r.short_link?.prefilled_message) out.prefilled = r.short_link.prefilled_message.slice(0, 300);
  return out;
}

function toMedia(c: z.infer<typeof contentSchema>): MediaRef[] {
  if (c.type === 'image' && c.image?.media_id) return [{ type: 'image', externalMediaId: c.image.media_id }];
  if (c.type === 'video' && c.video?.media_id) return [{ type: 'video', externalMediaId: c.video.media_id }];
  return [];
}

export function parseTikTokWebhook(body: unknown): ParsedEvent[] {
  const env = envelopeSchema.safeParse(body);
  if (!env.success) throw new TikTokPayloadError('El cuerpo no es un webhook de TikTok válido');
  const { event, user_openid: businessId } = env.data;
  let raw: unknown;
  try {
    raw = JSON.parse(env.data.content);
  } catch {
    throw new TikTokPayloadError('El contenido del webhook de TikTok no es JSON');
  }
  const parsed = contentSchema.safeParse(raw);
  if (!parsed.success) return [];
  const c = parsed.data;
  const occurredAt = toIso(c.timestamp ?? (env.data.create_time ? env.data.create_time * 1000 : undefined));
  const base = { channel: 'tiktok' as const, channelExternalAccountId: businessId, occurredAt };

  switch (event) {
    case 'im_receive_msg': {
      if (!c.conversation_id || !c.message_id) return [];
      const from = customer(c, 'from');
      // Reacción del cliente a un mensaje del negocio.
      if (c.type === 'reaction' && c.reaction?.length) {
        return c.reaction
          .filter((r) => r.original_msg_id)
          .map((r, i) => ({
            ...base,
            kind: 'reaction' as const,
            externalEventId: `reaction:${c.message_id}:${i}`,
            from,
            reaction: { externalMessageId: r.original_msg_id!, emoji: r.operation === 'REMOVE' ? null : (r.emoji?.slice(0, 16) ?? '👍') },
          }));
      }
      const media = toMedia(c);
      const text = c.text?.body ?? (c.type === 'share_post' ? (c.share_post?.embed_url ? `Compartió una publicación: ${c.share_post.embed_url}` : 'Compartió una publicación') : undefined);
      const common = {
        ...base,
        externalEventId: `msg:${c.message_id}`,
        externalMessageId: c.message_id,
        from,
        ...(c.referenced_message_info?.referenced_message_id ? { replyTo: { externalMessageId: c.referenced_message_info.referenced_message_id } } : {}),
      };
      if (text) return [{ ...common, kind: 'message', text: text.slice(0, 6000), ...(media.length ? { media } : {}) }];
      if (media.length) return [{ ...common, kind: 'message', media }];
      return [{ ...common, kind: 'unsupported', unsupportedType: c.type ?? 'desconocido' }];
    }
    case 'im_receive_msg_eu':
      // TikTok no manda el contenido de clientes del EEE, Suiza o el Reino Unido.
      return [{ ...base, kind: 'unsupported', externalEventId: `eu:${businessId}:${c.timestamp ?? env.data.create_time}`, unsupportedType: 'mensaje_eu_sin_contenido' }];
    case 'im_send_msg': {
      if (!c.message_id || !c.conversation_id) return [];
      const source = (c.message_tag?.source ?? '').toUpperCase();
      // Lo mandó este sistema por la API, o TikTok (mensajes automáticos): no es una persona.
      if (source === 'API' || source === 'OTHERS' || c.auto_message_type) {
        return [{ ...base, kind: 'unsupported', externalEventId: `echo:${c.message_id}`, unsupportedType: 'echo_api' }];
      }
      const media = toMedia(c);
      return [
        {
          ...base,
          kind: 'echo',
          externalEventId: `echo:${c.message_id}`,
          externalMessageId: c.message_id,
          to: customer(c, 'to'),
          ...(c.text?.body !== undefined ? { text: c.text.body } : {}),
          ...(media.length ? { media } : {}),
        },
      ];
    }
    case 'im_mark_read_msg': {
      if (!c.conversation_id || c.read?.last_read_timestamp === undefined) return [];
      return [
        {
          ...base,
          kind: 'read',
          externalEventId: `read:${c.conversation_id}:${c.read.last_read_timestamp}`,
          from: customer(c, 'from'),
          read: { upTo: toIso(c.read.last_read_timestamp) },
        },
      ];
    }
    case 'im_referral_msg': {
      if (!c.conversation_id || !c.referral) return [];
      return [
        {
          ...base,
          kind: 'referral',
          externalEventId: `referral:${c.conversation_id}:${c.timestamp ?? ''}`,
          from: customer(c, 'from'),
          referral: toReferral(c.referral),
        },
      ];
    }
    case 'im_receive_high_intent_comment': {
      if (!c.comment_id) return [];
      const authorId = c.unique_identifier ?? c.from_user?.id;
      return [
        {
          ...base,
          kind: 'comment',
          externalEventId: `comment:${c.comment_id}`,
          comment: {
            id: c.comment_id.slice(0, 100),
            text: (c.comment_text ?? '').slice(0, 2200),
            mediaType: 'TIKTOK_VIDEO',
            author: { ...(authorId ? { id: authorId.slice(0, 100) } : {}), ...(c.from ? { username: c.from.slice(0, 100) } : {}) },
          },
        },
      ];
    }
    default:
      // im_auto_message_config_update, im_auto_message_audit_update y otros: no se atienden.
      return [];
  }
}
