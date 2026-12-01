import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AccountNotice, DeliveryState, HistoryMessage, MediaRef, MediaType, ParsedEvent } from '@zenith/core';
import { WHATSAPP_USER_ID_RE } from './send.js';
import { formResponseText } from './flows.js';

/** Botón propio (carrusel): su id es este prefijo más el texto que le llega al bot. */
export const BUTTON_TEXT_PREFIX = 'msg:';

/**
 * Esquema mínimo del webhook de WhatsApp Cloud API. Solo se exige lo que se usa; el resto
 * pasa sin validar para tolerar campos nuevos de Meta.
 */
const mediaSchema = z.object({
  id: z.string().min(1),
  mime_type: z.string().optional(),
  caption: z.string().optional(),
  filename: z.string().optional(),
});

/**
 * Edición o borrado de un mensaje ya enviado (tipos "edit" y "revoke"). Según Meta, el
 * cliente puede editar dentro de 15 minutos y borrar dentro de 2 días; el negocio también
 * desde la app (coexistencia). `message` trae el contenido nuevo con la forma de su tipo.
 */
const editSchema = z
  .object({
    original_message_id: z.string().min(1),
    message: z
      .object({
        text: z.object({ body: z.string() }).partial().optional(),
        image: z.object({ caption: z.string() }).partial().passthrough().optional(),
        video: z.object({ caption: z.string() }).partial().passthrough().optional(),
        document: z.object({ caption: z.string() }).partial().passthrough().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
const revokeSchema = z.object({ original_message_id: z.string().min(1) }).passthrough();

const messageSchema = z
  .object({
    id: z.string().min(1),
    // El teléfono puede faltar si el cliente usa nombre de usuario y no comparte su número;
    // from_user_id (id de usuario de WhatsApp) viene siempre (Meta, 2026).
    from: z.string().min(1).optional(),
    from_user_id: z.string().min(1).optional(),
    // Cambio de número o de id de usuario del cliente (type "system").
    system: z
      .object({
        type: z.string().optional(),
        wa_id: z.string().optional(),
        new_wa_id: z.string().optional(),
        user_id: z.string().optional(),
        previous_user_id: z.string().optional(),
      })
      .passthrough()
      .optional(),
    timestamp: z.string().regex(/^\d+$/),
    type: z.string(),
    text: z.object({ body: z.string() }).optional(),
    image: mediaSchema.optional(),
    audio: mediaSchema.optional(),
    video: mediaSchema.optional(),
    document: mediaSchema.optional(),
    sticker: mediaSchema.optional(),
    button: z.object({ text: z.string() }).optional(),
    location: z
      // Todo opcional: una ubicación rara no debe invalidar el resto del webhook.
      .object({ latitude: z.number().optional(), longitude: z.number().optional(), name: z.string().optional(), address: z.string().optional() })
      .passthrough()
      .optional(),
    contacts: z
      .array(
        z
          .object({
            name: z.object({ formatted_name: z.string().optional(), first_name: z.string().optional() }).passthrough().optional(),
            phones: z.array(z.object({ phone: z.string().optional(), wa_id: z.string().optional() }).passthrough()).optional(),
          })
          .passthrough(),
      )
      .optional(),
    interactive: z
      .object({
        type: z.string().optional(),
        button_reply: z.object({ id: z.string(), title: z.string() }).optional(),
        list_reply: z.object({ id: z.string(), title: z.string() }).optional(),
        // Formulario (Flow) que llenó el cliente: sus respuestas como texto JSON.
        nfm_reply: z.object({ name: z.string().optional(), body: z.string().optional(), response_json: z.string() }).passthrough().optional(),
        // Producto del catálogo que el cliente mandó al chat.
        product: z.object({ retailer_id: z.string().optional(), title: z.string().optional() }).passthrough().optional(),
      })
      .passthrough()
      .optional(),
    // Pedido desde el carrito del catálogo de Meta.
    order: z
      .object({
        catalog_id: z.string().optional(),
        text: z.string().optional(),
        product_items: z.array(z.object({ product_retailer_id: z.string().optional(), quantity: z.union([z.number(), z.string()]).optional() }).passthrough()).optional(),
      })
      .passthrough()
      .optional(),
    edit: editSchema.optional(),
    revoke: revokeSchema.optional(),
    // Reacción a un mensaje. Sin emoji: el cliente la quitó.
    reaction: z.object({ message_id: z.string().min(1), emoji: z.string().optional() }).passthrough().optional(),
    // Respuesta citando un mensaje (id del citado). También llega en reenvíos, sin id.
    // Si el cliente escribe desde un producto del catálogo, trae cuál (referred_product).
    context: z
      .object({
        id: z.string().optional(),
        from: z.string().optional(),
        referred_product: z.object({ catalog_id: z.string().optional(), product_retailer_id: z.string().optional() }).passthrough().optional(),
      })
      .passthrough()
      .optional(),
    // Mensaje desde un anuncio "clic para WhatsApp" o una publicación: de dónde llegó el cliente.
    referral: z
      .object({
        source_url: z.string().optional(),
        source_id: z.string().optional(),
        source_type: z.string().optional(),
        headline: z.string().optional(),
        image_url: z.string().optional(),
        thumbnail_url: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const statusSchema = z
  .object({
    id: z.string().min(1),
    status: z.string(),
    timestamp: z.string().regex(/^\d+$/),
    recipient_id: z.string().optional(),
    errors: z.array(z.object({ code: z.number() }).passthrough()).optional(),
  })
  .passthrough();

const valueSchema = z
  .object({
    metadata: z.object({ phone_number_id: z.string().min(1) }).passthrough(),
    contacts: z
      .array(
        z
          .object({
            wa_id: z.string().optional(),
            user_id: z.string().optional(),
            profile: z.object({ name: z.string(), username: z.string() }).partial().optional(),
          })
          .passthrough(),
      )
      .optional(),
    messages: z.array(messageSchema).optional(),
    statuses: z.array(statusSchema).optional(),
  })
  .passthrough();

/**
 * Copia de un mensaje que alguien del negocio mandó desde la app de WhatsApp Business o un
 * dispositivo vinculado (coexistencia). `to` puede faltar si el cliente solo tiene usuario.
 */
const echoSchema = z
  .object({
    id: z.string().min(1),
    to: z.string().min(1).optional(),
    to_user_id: z.string().min(1).optional(),
    timestamp: z.union([z.string().regex(/^\d+$/), z.number().int()]),
    type: z.string(),
    text: z.object({ body: z.string() }).optional(),
    image: mediaSchema.optional(),
    audio: mediaSchema.optional(),
    video: mediaSchema.optional(),
    document: mediaSchema.optional(),
    sticker: mediaSchema.optional(),
    edit: editSchema.optional(),
    revoke: revokeSchema.optional(),
  })
  .passthrough();

const echoValueSchema = z
  .object({
    metadata: z.object({ phone_number_id: z.string().min(1) }).passthrough(),
    message_echoes: z.array(echoSchema).optional(),
  })
  .passthrough();

/**
 * Historial de chats (campo `history`). Llega por tramos (phase 0: último día, 1: hasta 90
 * días, 2: hasta 180) y en trozos que pueden venir desordenados. Si el negocio no quiso
 * compartirlo, llega un solo aviso con el error 2593109.
 */
const historyMessageSchema = z
  .object({
    id: z.string().min(1),
    from: z.string().optional(),
    from_user_id: z.string().optional(),
    timestamp: z.union([z.string().regex(/^\d+$/), z.number().int()]),
    type: z.string(),
    text: z.object({ body: z.string() }).optional(),
    image: mediaSchema.optional(),
    audio: mediaSchema.optional(),
    video: mediaSchema.optional(),
    document: mediaSchema.optional(),
    sticker: mediaSchema.optional(),
  })
  .passthrough();

const historyValueSchema = z
  .object({
    metadata: z.object({ phone_number_id: z.string().min(1), display_phone_number: z.string().optional() }).passthrough(),
    history: z.array(
      z
        .object({
          metadata: z.object({ phase: z.number().int(), chunk_order: z.number().int(), progress: z.number() }).partial().optional(),
          threads: z
            .array(
              z
                .object({
                  id: z.string().optional(),
                  context: z.object({ wa_id: z.string().optional(), user_id: z.string().optional() }).passthrough().optional(),
                  messages: z.array(historyMessageSchema).default([]),
                })
                .passthrough(),
            )
            .optional(),
          errors: z.array(z.object({ code: z.number() }).passthrough()).optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

/** Código de Meta cuando el negocio no compartió su historial desde la app. */
export const HISTORY_DECLINED_CODE = 2593109;

/**
 * Avisos de la cuenta (campo `account_update`). No traen phone_number_id: se identifican por
 * la cuenta de WhatsApp Business (WABA), que va en waba_info o, si falta, en entry.id.
 */
const accountValueSchema = z
  .object({
    event: z.string(),
    waba_info: z.object({ waba_id: z.string().optional() }).passthrough().optional(),
    disconnection_info: z.object({ reason: z.string().optional(), initiated_by: z.string().optional() }).passthrough().optional(),
  })
  .passthrough();

/**
 * Agenda de la app WhatsApp Business (campo `smb_app_state_sync`): llega al conectar el número
 * si se pide, y después cada vez que alguien agrega, edita o borra un contacto en la app.
 */
const stateSyncValueSchema = z
  .object({
    metadata: z.object({ phone_number_id: z.string().min(1) }).passthrough(),
    state_sync: z.array(
      z
        .object({
          type: z.string(),
          action: z.string().optional(),
          contact: z.object({ full_name: z.string().optional(), first_name: z.string().optional(), phone_number: z.string().optional() }).passthrough().optional(),
          metadata: z.object({ timestamp: z.union([z.string(), z.number()]).optional() }).passthrough().optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

/** Cambio de estado de una plantilla (campo `message_template_status_update`). Viene por WABA. */
const templateStatusSchema = z
  .object({
    event: z.string().min(1),
    message_template_id: z.union([z.number(), z.string()]).optional(),
    message_template_name: z.string().min(1),
    message_template_language: z.string().min(1),
    reason: z.string().nullable().optional(),
    message_template_category: z.string().optional(),
  })
  .passthrough();

/**
 * Límite de conversaciones por día del número (campo `phone_number_quality_update`). Viene por
 * WABA y trae el número visible. `current_limit` deja de existir en 2026: se prefiere
 * `max_daily_conversations_per_business`.
 */
const qualityUpdateSchema = z
  .object({
    display_phone_number: z.string().optional(),
    event: z.string().min(1),
    current_limit: z.string().optional(),
    max_daily_conversations_per_business: z.string().optional(),
  })
  .passthrough();

const DISCONNECT_EVENTS = ['PARTNER_REMOVED', 'ACCOUNT_OFFBOARDED', 'ACCOUNT_DELETED'];
const RECONNECT_EVENTS = ['ACCOUNT_RECONNECTED', 'PARTNER_ADDED'];

export const whatsappWebhookSchema = z.object({
  object: z.literal('whatsapp_business_account'),
  entry: z.array(
    z.object({
      id: z.string(),
      time: z.number().int().optional(),
      changes: z.array(z.object({ field: z.string(), value: z.unknown() })),
    }),
  ),
});

export class WhatsAppPayloadError extends Error {
  override name = 'WhatsAppPayloadError';
}

const MEDIA_TYPES: readonly MediaType[] = ['image', 'audio', 'video', 'document', 'sticker'];
const DELIVERY_STATES: readonly DeliveryState[] = ['sent', 'delivered', 'read', 'failed'];

/** Hora de Meta (segundos Unix) a ISO. Si viene inválida, la de llegada: un dato raro no tumba el webhook. */
const toIso = (unixSeconds: string | number) => {
  const d = new Date(Number(unixSeconds) * 1000);
  return Number.isFinite(d.getTime()) ? d.toISOString() : new Date().toISOString();
};

type WaMessage = z.infer<typeof messageSchema>;

/** Perfil del cliente que trae `contacts[]` (nombre, usuario e id de usuario de WhatsApp). */
type ContactInfo = { name?: string; username?: string; userId?: string };

/**
 * Quién escribió. Se identifica por el teléfono si viene (como hasta ahora) y, si no, por el
 * id de usuario de WhatsApp: con nombres de usuario, Meta puede no mandar el número.
 */
function customerFrom(phone: string | undefined, userId: string | undefined, info: ContactInfo | undefined): ParsedEvent['from'] | null {
  const id = userId ?? info?.userId;
  const externalUserId = phone ?? id;
  if (!externalUserId) return null;
  return {
    externalUserId,
    ...(phone ? { phone } : {}),
    ...(id ? { userId: id } : {}),
    ...(info?.name ? { displayName: info.name } : {}),
    ...(info?.username ? { username: info.username } : {}),
  };
}

/** source_type: "ad" (anuncio) o "post" (publicación); source_id: id del anuncio o publicación. */
function toWaReferral(r: NonNullable<WaMessage['referral']>): NonNullable<ParsedEvent['referral']> {
  const type = (r.source_type ?? '').toLowerCase();
  const out: NonNullable<ParsedEvent['referral']> = { source: type === 'ad' ? 'ad' : type === 'post' ? 'post' : 'other' };
  if (r.source_id) out[type === 'ad' ? 'adId' : 'postId'] = r.source_id.slice(0, 100);
  if (r.headline) out.adTitle = r.headline.slice(0, 200);
  const photo = r.image_url ?? r.thumbnail_url;
  if (photo) out.photoUrl = photo.slice(0, 1000);
  if (r.source_url) out.ref = r.source_url.slice(0, 300);
  if (r.source_type) out.raw = r.source_type.slice(0, 40);
  return out;
}

function toMessageEvent(msg: WaMessage, phoneNumberId: string, info: ContactInfo | undefined): ParsedEvent {
  const from = customerFrom(msg.from, msg.from_user_id, info);
  const base: ParsedEvent = {
    channel: 'whatsapp',
    channelExternalAccountId: phoneNumberId,
    externalEventId: `msg:${msg.id}`,
    externalMessageId: msg.id,
    kind: 'message',
    occurredAt: toIso(msg.timestamp),
    ...(from ? { from } : {}),
    ...(msg.context?.id ? { replyTo: { externalMessageId: msg.context.id } } : {}),
    ...(msg.referral ? { referral: toWaReferral(msg.referral) } : {}),
  };
  if (!from) return { ...base, kind: 'unsupported', unsupportedType: 'sin_remitente' };

  // El cliente cambió de número o de id de usuario: se actualiza su identidad, no es un mensaje.
  if (msg.type === 'system' && msg.system) {
    const s = msg.system;
    const newPhone = digits(s.wa_id ?? s.new_wa_id) || undefined;
    if ((s.type === 'user_changed_number' || s.type === 'customer_changed_number') && (newPhone || s.user_id)) {
      return { ...base, kind: 'identity', identity: { ...(newPhone ? { newPhone } : {}), ...(s.user_id ? { newUserId: s.user_id } : {}), ...(s.previous_user_id ? { previousUserId: s.previous_user_id } : {}) } };
    }
    if (s.type === 'user_changed_user_id' && s.user_id && s.previous_user_id) {
      return { ...base, kind: 'identity', identity: { newUserId: s.user_id, previousUserId: s.previous_user_id } };
    }
    return { ...base, kind: 'unsupported', unsupportedType: `system:${s.type ?? 'desconocido'}` };
  }

  if (msg.type === 'text' && msg.text) {
    const ref = msg.context?.referred_product;
    if (ref?.product_retailer_id) {
      const { replyTo: _, ...rest } = base;
      return { ...rest, text: msg.text.body, product: { retailerId: ref.product_retailer_id.slice(0, 100), ...(ref.catalog_id ? { catalogId: ref.catalog_id.slice(0, 40) } : {}) } };
    }
    return { ...base, text: msg.text.body };
  }

  if (msg.type === 'reaction' && msg.reaction) {
    const { replyTo: _, ...rest } = base;
    return { ...rest, kind: 'reaction', reaction: { externalMessageId: msg.reaction.message_id, emoji: msg.reaction.emoji?.trim().slice(0, 16) || null } };
  }

  const edit = toEdit(msg, `msg:${msg.id}`, false);
  if (edit) return { ...base, ...edit };

  const media = toMediaRefs(msg);
  if (media) return { ...base, media, ...(media[0]!.caption ? { text: media[0]!.caption } : {}) };

  // Respuestas a botones de plantillas y mensajes interactivos: se tratan como texto.
  if (msg.type === 'button' && msg.button) return { ...base, text: msg.button.text };
  if (msg.type === 'interactive' && msg.interactive) {
    const reply = msg.interactive.button_reply ?? msg.interactive.list_reply;
    // Botones propios (carrusel): el id lleva el texto que le llega al bot.
    if (reply) return { ...base, text: reply.id.startsWith(BUTTON_TEXT_PREFIX) && reply.id.length > BUTTON_TEXT_PREFIX.length ? reply.id.slice(BUTTON_TEXT_PREFIX.length) : reply.title };
    const nfm = msg.interactive.nfm_reply;
    if (nfm) {
      const form = formResponseText(nfm.response_json);
      if (form) return { ...base, text: form.text, form: { token: form.token, fields: form.fields } };
    }
    const shared = msg.interactive.product;
    if (shared?.retailer_id) {
      const title = shared.title?.trim().slice(0, 200);
      return { ...base, text: title ? `Producto: ${title}` : 'Producto del catálogo', product: { retailerId: shared.retailer_id.slice(0, 100), ...(title ? { title } : {}) } };
    }
  }

  if (msg.type === 'order' && msg.order) {
    const items = (msg.order.product_items ?? []).flatMap((i) => {
      const quantity = Number(i.quantity ?? 1);
      const retailerId = i.product_retailer_id?.trim().slice(0, 100);
      return retailerId && Number.isInteger(quantity) && quantity > 0 ? [{ retailerId, quantity: Math.min(quantity, 100_000) }] : [];
    });
    if (items.length) {
      const note = msg.order.text?.trim().slice(0, 1000);
      const lines = items.slice(0, 30).map((i) => `- ${i.quantity} × ${i.retailerId}`);
      return {
        ...base,
        text: ['🛒 Pedido desde el catálogo', ...lines, ...(note ? [`Nota: ${note}`] : [])].join('\n'),
        order: { catalogId: (msg.order.catalog_id ?? '').slice(0, 40), items: items.slice(0, 30), ...(note ? { note } : {}) },
      };
    }
  }

  // Ubicación: el cliente suele mandarla para un envío o para ver qué tan lejos está la tienda.
  const loc = msg.location;
  if (msg.type === 'location' && loc && isCoordinate(loc.latitude, 90) && isCoordinate(loc.longitude, 180)) {
    const l = { ...loc, latitude: loc.latitude!, longitude: loc.longitude! };
    const name = l.name?.trim().slice(0, 200);
    const address = l.address?.trim().slice(0, 300);
    return { ...base, location: { latitude: l.latitude, longitude: l.longitude, ...(name ? { name } : {}), ...(address ? { address } : {}) } };
  }

  // Tarjetas de contacto (por ejemplo, la del arquitecto o el maestro de obra).
  if (msg.type === 'contacts' && msg.contacts?.length) {
    const shared = msg.contacts.slice(0, 5).map((c) => ({
      name: (c.name?.formatted_name ?? c.name?.first_name ?? '').trim().slice(0, 120) || 'Sin nombre',
      phones: (c.phones ?? [])
        .map((p) => (p.wa_id ?? p.phone ?? '').trim().slice(0, 30))
        .filter(Boolean)
        .slice(0, 3),
    }));
    return { ...base, sharedContacts: shared };
  }

  return { ...base, kind: 'unsupported', unsupportedType: msg.type };
}

const isCoordinate = (v: number | undefined, max: number) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= max;

/** Si el mensaje es una edición o un borrado, los campos del evento `edit`; si no, null. */
function toEdit(
  msg: { type: string; edit?: z.infer<typeof editSchema>; revoke?: z.infer<typeof revokeSchema> },
  eventId: string,
  byBusiness: boolean,
): Pick<ParsedEvent, 'kind' | 'edit' | 'externalEventId'> | null {
  if (msg.type === 'revoke' && msg.revoke) {
    return {
      kind: 'edit',
      externalEventId: `${eventId}:revoke`,
      edit: { originalExternalMessageId: msg.revoke.original_message_id, action: 'revoke', byBusiness },
    };
  }
  if (msg.type === 'edit' && msg.edit) {
    const m = msg.edit.message;
    const text = m?.text?.body ?? m?.image?.caption ?? m?.video?.caption ?? m?.document?.caption;
    return {
      kind: 'edit',
      externalEventId: `${eventId}:edit`,
      edit: { originalExternalMessageId: msg.edit.original_message_id, action: 'edit', byBusiness, ...(text !== undefined ? { text } : {}) },
    };
  }
  return null;
}

type WaEcho = z.infer<typeof echoSchema>;

function toEchoEvent(echo: WaEcho, phoneNumberId: string): ParsedEvent {
  const base: ParsedEvent = {
    channel: 'whatsapp',
    channelExternalAccountId: phoneNumberId,
    externalEventId: `echo:${echo.id}`,
    externalMessageId: echo.id,
    kind: 'echo',
    occurredAt: toIso(echo.timestamp),
  };
  // Editar o borrar desde la app: se aplica al mensaje original (que ya ubica al cliente).
  const edit = toEdit(echo, `echo:${echo.id}`, true);
  if (edit) return { ...base, ...edit };
  // Sin teléfono ni id de usuario no se puede ubicar al cliente.
  const to = customerFrom(echo.to, echo.to_user_id, undefined);
  if (!to) return { ...base, kind: 'unsupported', unsupportedType: 'echo_sin_destinatario' };

  const withTo: ParsedEvent = { ...base, to };
  if (echo.type === 'text' && echo.text) return { ...withTo, text: echo.text.body };
  const media = toMediaRefs(echo);
  if (media) return { ...withTo, media, ...(media[0]!.caption ? { text: media[0]!.caption } : {}) };
  // Otros tipos (ubicación, contacto…): igual cuentan como que el asesor está atendiendo.
  return { ...withTo, unsupportedType: echo.type };
}


const digits = (phone: string | undefined) => (phone ?? '').replace(/\D/g, '');

function toMediaRefs(msg: { type: string } & Partial<Record<MediaType, z.infer<typeof mediaSchema>>>): MediaRef[] | undefined {
  if (!(MEDIA_TYPES as readonly string[]).includes(msg.type)) return undefined;
  const media = msg[msg.type as MediaType];
  if (!media) return undefined;
  const ref: MediaRef = { type: msg.type as MediaType, externalMediaId: media.id };
  if (media.mime_type) ref.mimeType = media.mime_type;
  if (media.caption) ref.caption = media.caption;
  const filename = media.filename?.trim().slice(0, 240);
  if (filename) ref.filename = filename;
  return [ref];
}

function toHistoryEvents(value: z.infer<typeof historyValueSchema>): ParsedEvent[] {
  const phoneNumberId = value.metadata.phone_number_id;
  const businessPhone = digits(value.metadata.display_phone_number);
  const events: ParsedEvent[] = [];
  for (const chunk of value.history) {
    if (chunk.errors?.some((e) => e.code === HISTORY_DECLINED_CODE)) {
      events.push({
        channel: 'whatsapp',
        channelExternalAccountId: phoneNumberId,
        externalEventId: `history-declined:${phoneNumberId}`,
        kind: 'account',
        occurredAt: new Date().toISOString(),
        account: { type: 'history_declined', scope: 'phone' },
      });
      continue;
    }
    const progress = chunk.metadata?.progress ?? 0;
    for (const thread of chunk.threads ?? []) {
      // El chat se identifica por el teléfono del cliente o, si no lo comparte (nombre de
      // usuario), por su id de usuario de WhatsApp.
      const rawId = thread.id ?? thread.context?.wa_id;
      const threadUserId = rawId && WHATSAPP_USER_ID_RE.test(rawId) ? rawId : thread.context?.user_id;
      const phoneDigits = rawId && !WHATSAPP_USER_ID_RE.test(rawId) ? digits(rawId) : digits(thread.context?.wa_id);
      const customer = phoneDigits || threadUserId || '';
      if (!customer || customer === businessPhone) continue;
      const messages: HistoryMessage[] = thread.messages.map((m) => {
        // El cliente trae from_user_id; si no, se compara el remitente con su teléfono.
        const fromBusiness = m.from_user_id
          ? Boolean(threadUserId) && m.from_user_id !== threadUserId
          : m.from
            ? digits(m.from) !== phoneDigits
            : true;
        const media = toMediaRefs(m);
        const text = m.type === 'text' ? m.text?.body : media?.[0]?.caption;
        return {
          externalMessageId: m.id,
          fromBusiness,
          occurredAt: toIso(m.timestamp),
          type: m.type,
          ...(text !== undefined ? { text } : {}),
          ...(media ? { media } : {}),
        };
      });
      if (!messages.length) continue;
      // Meta puede reenviar un trozo y luego mandar los archivos de los mismos mensajes: la
      // clave sale del contenido, no del orden del trozo.
      const digest = createHash('sha256')
        .update(messages.map((m) => `${m.externalMessageId}:${m.type}:${m.media?.[0]?.externalMediaId ?? ''}`).join('|'))
        .digest('hex')
        .slice(0, 24);
      const last = messages.reduce((a, b) => (a.occurredAt > b.occurredAt ? a : b));
      events.push({
        channel: 'whatsapp',
        channelExternalAccountId: phoneNumberId,
        externalEventId: `history:${customer}:${digest}`,
        kind: 'history',
        occurredAt: last.occurredAt,
        from: { externalUserId: customer, ...(phoneDigits ? { phone: phoneDigits } : {}), ...(threadUserId ? { userId: threadUserId } : {}) },
        history: { progress, messages },
      });
    }
  }
  return events;
}

function toContactEvents(value: z.infer<typeof stateSyncValueSchema>): ParsedEvent[] {
  const events: ParsedEvent[] = [];
  for (const item of value.state_sync) {
    const action = item.action === 'remove' ? 'remove' : item.action === 'add' ? 'add' : null;
    const phone = digits(item.contact?.phone_number);
    // Sin teléfono (solo usuario) no se puede ubicar al cliente.
    if (item.type !== 'contact' || !action || !phone) continue;
    const ts = item.metadata?.timestamp;
    // Una hora inválida no debe tumbar el aviso completo: se usa la de llegada.
    const seconds = ts !== undefined && /^\d{1,11}$/.test(String(ts)) ? Number(ts) : NaN;
    const occurredAt = Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : new Date().toISOString();
    const fullName = item.contact?.full_name?.trim() || item.contact?.first_name?.trim();
    events.push({
      channel: 'whatsapp',
      channelExternalAccountId: value.metadata.phone_number_id,
      externalEventId: `contact:${phone}:${action}:${ts ?? occurredAt}`,
      kind: 'contact',
      occurredAt,
      contact: { phone, action, ...(action === 'add' && fullName ? { fullName: fullName.slice(0, 120) } : {}) },
    });
  }
  return events;
}

function toAccountEvent(entryId: string, time: number | undefined, value: z.infer<typeof accountValueSchema>): ParsedEvent | null {
  const type: AccountNotice['type'] | null = DISCONNECT_EVENTS.includes(value.event)
    ? 'disconnected'
    : RECONNECT_EVENTS.includes(value.event)
      ? 'reconnected'
      : null;
  if (!type) return null;
  const wabaId = value.waba_info?.waba_id ?? entryId;
  const occurredAt = time ? new Date(time * 1000).toISOString() : new Date().toISOString();
  const reason = value.disconnection_info?.reason;
  return {
    channel: 'whatsapp',
    channelExternalAccountId: wabaId,
    externalEventId: `account:${wabaId}:${value.event}:${time ?? occurredAt}`,
    kind: 'account',
    occurredAt,
    account: { type, scope: 'waba', event: value.event, ...(reason ? { reason } : {}) },
  };
}

/**
 * Traduce un webhook de WhatsApp a eventos normalizados. Un mismo webhook puede traer varios
 * mensajes y estados. Lanza `WhatsAppPayloadError` si el sobre no es de WhatsApp; los cambios
 * individuales con forma inesperada se descartan sin romper el resto.
 */
export function parseWhatsAppWebhook(body: unknown): ParsedEvent[] {
  const envelope = whatsappWebhookSchema.safeParse(body);
  if (!envelope.success) throw new WhatsAppPayloadError('El cuerpo no es un webhook de WhatsApp válido');

  const events: ParsedEvent[] = [];
  for (const entry of envelope.data.entry) {
    for (const change of entry.changes) {
      if (change.field === 'smb_message_echoes') {
        const value = echoValueSchema.safeParse(change.value);
        if (!value.success) continue;
        for (const echo of value.data.message_echoes ?? []) events.push(toEchoEvent(echo, value.data.metadata.phone_number_id));
        continue;
      }
      if (change.field === 'history') {
        const value = historyValueSchema.safeParse(change.value);
        if (value.success) events.push(...toHistoryEvents(value.data));
        continue;
      }
      if (change.field === 'smb_app_state_sync') {
        const value = stateSyncValueSchema.safeParse(change.value);
        if (value.success) events.push(...toContactEvents(value.data));
        continue;
      }
      if (change.field === 'account_update') {
        const value = accountValueSchema.safeParse(change.value);
        const event = value.success ? toAccountEvent(entry.id, entry.time, value.data) : null;
        if (event) events.push(event);
        continue;
      }
      if (change.field === 'message_template_status_update') {
        const value = templateStatusSchema.safeParse(change.value);
        if (!value.success) continue;
        const t = value.data;
        const occurredAt = entry.time ? new Date(entry.time * 1000).toISOString() : new Date().toISOString();
        events.push({
          channel: 'whatsapp',
          channelExternalAccountId: entry.id,
          externalEventId: `template:${entry.id}:${t.message_template_id ?? t.message_template_name}:${t.message_template_language}:${t.event}:${entry.time ?? occurredAt}`,
          kind: 'template',
          occurredAt,
          template: {
            name: t.message_template_name.slice(0, 512),
            language: t.message_template_language.slice(0, 20),
            event: t.event.slice(0, 40),
            ...(t.reason ? { reason: t.reason.slice(0, 200) } : {}),
            ...(t.message_template_category ? { category: t.message_template_category.slice(0, 40) } : {}),
          },
        });
        continue;
      }
      if (change.field === 'phone_number_quality_update') {
        const value = qualityUpdateSchema.safeParse(change.value);
        if (!value.success) continue;
        const q = value.data;
        const limit = q.max_daily_conversations_per_business ?? q.current_limit;
        if (!limit) continue;
        const occurredAt = entry.time ? new Date(entry.time * 1000).toISOString() : new Date().toISOString();
        const phone = digits(q.display_phone_number);
        events.push({
          channel: 'whatsapp',
          channelExternalAccountId: entry.id,
          externalEventId: `limit:${entry.id}:${phone}:${q.event}:${limit}:${entry.time ?? occurredAt}`,
          kind: 'account',
          occurredAt,
          account: { type: 'limit', scope: 'waba', event: q.event, limit: limit.slice(0, 40), ...(phone ? { displayPhone: phone } : {}) },
        });
        continue;
      }
      if (change.field !== 'messages') continue;
      const value = valueSchema.safeParse(change.value);
      if (!value.success) continue;

      const phoneNumberId = value.data.metadata.phone_number_id;
      // Perfil de cada remitente, por teléfono y por id de usuario (el teléfono puede faltar).
      const names = new Map<string, ContactInfo>();
      for (const c of value.data.contacts ?? []) {
        const info: ContactInfo = {
          ...(c.profile?.name ? { name: c.profile.name } : {}),
          ...(c.profile?.username ? { username: c.profile.username } : {}),
          ...(c.user_id ? { userId: c.user_id } : {}),
        };
        if (c.wa_id) names.set(c.wa_id, info);
        if (c.user_id) names.set(c.user_id, info);
      }

      for (const msg of value.data.messages ?? []) {
        events.push(toMessageEvent(msg, phoneNumberId, (msg.from && names.get(msg.from)) || (msg.from_user_id ? names.get(msg.from_user_id) : undefined)));
      }

      for (const st of value.data.statuses ?? []) {
        if (!(DELIVERY_STATES as readonly string[]).includes(st.status)) continue;
        const errorCode = st.errors?.[0]?.code;
        events.push({
          channel: 'whatsapp',
          channelExternalAccountId: phoneNumberId,
          // Un mismo mensaje pasa por sent → delivered → read: cada estado es un evento.
          externalEventId: `status:${st.id}:${st.status}`,
          kind: 'status',
          occurredAt: toIso(st.timestamp),
          status: {
            externalMessageId: st.id,
            state: st.status as DeliveryState,
            ...(errorCode !== undefined ? { errorCode: String(errorCode) } : {}),
          },
        });
      }
    }
  }
  return events;
}
