export const CHANNELS = ['whatsapp', 'instagram', 'messenger', 'tiktok'] as const;
export type Channel = (typeof CHANNELS)[number];

/**
 * message: lo escribió el cliente. echo: lo escribió alguien del negocio desde la app de
 * WhatsApp Business o un dispositivo vinculado (no la API), así que el bot no lo envió.
 * history: chats anteriores que Meta manda una sola vez al conectar un número que ya usaba
 * la app (coexistencia). account: aviso sobre la conexión del número (desconexión, etc.).
 */
export type EventKind =
  | 'message'
  | 'echo'
  | 'history'
  | 'account'
  | 'contact'
  | 'status'
  | 'read'
  | 'referral'
  | 'edit'
  | 'reaction'
  | 'template'
  | 'identity'
  | 'comment'
  | 'unsupported';

/**
 * De dónde llegó el cliente: un anuncio (clic para enviar mensaje), un enlace con referencia
 * (m.me, ig.me, wa.me con texto, TikTok.me) u otra fuente. Se guarda en la conversación para
 * saber qué anuncios y enlaces traen clientes.
 */
export interface Referral {
  source: 'ad' | 'link' | 'post' | 'other';
  /** Parámetro `ref` del enlace o del anuncio. */
  ref?: string;
  adId?: string;
  /** Título o nombre del anuncio. */
  adTitle?: string;
  /** Foto o miniatura del anuncio (url del CDN de la plataforma). */
  photoUrl?: string;
  /** Publicación de origen (id o url). */
  postId?: string;
  /** Texto prellenado del enlace (TikTok.me). */
  prefilled?: string;
  /** Valor original de la plataforma (ADS, SHORTLINK, IGME, short_link…). */
  raw?: string;
}

/** Un mensaje del historial importado. `fromBusiness`: lo mandó el negocio, no el cliente. */
export interface HistoryMessage {
  externalMessageId: string;
  fromBusiness: boolean;
  occurredAt: string;
  /** text, image, … o media_placeholder (el archivo llega después en otro aviso). */
  type: string;
  text?: string;
  media?: MediaRef[];
}

/**
 * Aviso sobre la conexión de un número.
 * - disconnected: Meta desconectó el número de la API (reason: PRIMARY_INACTIVITY, …).
 * - reconnected: se volvió a conectar.
 * - history_declined: el negocio no quiso compartir su historial.
 * `scope` dice qué trae `channelExternalAccountId`: el phone_number_id o el id de la cuenta
 * de WhatsApp Business (WABA), que puede tener varios números.
 */
export interface AccountNotice {
  /** limit: Meta cambió el límite de conversaciones por día del número (`limit`). */
  type: 'disconnected' | 'reconnected' | 'history_declined' | 'limit';
  scope: 'phone' | 'waba';
  /** Evento original de Meta (PARTNER_REMOVED, ACCOUNT_OFFBOARDED…). */
  event?: string;
  reason?: string;
  /** `type = 'limit'`: TIER_250, TIER_2K, TIER_10K, TIER_100K, TIER_UNLIMITED… */
  limit?: string;
  /** `type = 'limit'`: número al que se refiere (dígitos), porque el aviso viene por WABA. */
  displayPhone?: string;
}

export type MediaType = 'image' | 'audio' | 'video' | 'document' | 'sticker';

export interface MediaRef {
  type: MediaType;
  /** Id del archivo en WhatsApp (se baja por Graph API con el token). En Messenger e Instagram, vacío. */
  externalMediaId: string;
  /** Messenger e Instagram mandan la url del archivo en el CDN de Meta, no un id. */
  url?: string;
  mimeType?: string;
  caption?: string;
  /** Nombre del documento, si lo trae. */
  filename?: string;
}

export type DeliveryState = 'sent' | 'delivered' | 'read' | 'failed';

/**
 * Evento entrante ya traducido desde el formato de una plataforma.
 * Todavía no conoce el tenant: el worker lo resuelve a partir de `channelExternalAccountId`
 * (phone_number_id en WhatsApp, page_id / ig_user_id en Meta, etc.).
 * Es serializable a JSON: las fechas van en ISO 8601.
 */
export interface ParsedEvent {
  channel: Channel;
  channelExternalAccountId: string;
  /** Único por canal; es la clave de idempotencia de entrada. */
  externalEventId: string;
  kind: EventKind;
  occurredAt: string;
  /**
   * Cliente que escribió. En WhatsApp `externalUserId` es el teléfono, o el id de usuario de
   * WhatsApp (`userId`, ej. "US.1349…") si el cliente usa nombre de usuario y no comparte su
   * número. `userId` viene siempre que Meta lo manda, para reconocer al cliente aunque cambie.
   */
  from?: { externalUserId: string; displayName?: string; phone?: string; userId?: string; username?: string };
  /** Cliente que recibió el mensaje (solo `kind = 'echo'`). */
  to?: { externalUserId: string; displayName?: string; phone?: string; userId?: string; username?: string };
  /**
   * `kind = 'identity'`: el cliente cambió de número o de id de usuario. Se actualiza su
   * identidad para no partir la conversación en dos.
   */
  identity?: { newPhone?: string; newUserId?: string; previousUserId?: string };
  /** Id del mensaje en la plataforma (`kind = 'message'` o `'echo'`). */
  externalMessageId?: string;
  /** El cliente respondió citando este mensaje (id en la plataforma), p. ej. una foto del bot. */
  replyTo?: { externalMessageId: string };
  text?: string;
  media?: MediaRef[];
  status?: { externalMessageId: string; state: DeliveryState; errorCode?: string };
  /**
   * `kind = 'read'`: el cliente (`from`) leyó los mensajes del negocio. Messenger y TikTok
   * mandan hasta qué momento leyó (`upTo`, todo lo enviado antes); Instagram, el último mensaje
   * visto (`externalMessageId`, y todo lo anterior).
   */
  read?: { upTo?: string; externalMessageId?: string };
  /**
   * De dónde llegó el cliente. En `kind = 'message'` acompaña al primer mensaje (anuncio); en
   * `kind = 'referral'` llega solo, cuando un cliente que ya escribió antes vuelve por un enlace.
   */
  referral?: Referral;
  /** Chat del historial (`kind = 'history'`): cliente y sus mensajes de este tramo. */
  history?: { progress: number; messages: HistoryMessage[] };
  /** `kind = 'account'`. */
  account?: AccountNotice;
  /** Ubicación que compartió el cliente (`kind = 'message'`). */
  location?: { latitude: number; longitude: number; name?: string; address?: string };
  /** Tarjetas de contacto que compartió el cliente (`kind = 'message'`). */
  sharedContacts?: { name: string; phones: string[] }[];
  /**
   * WhatsApp: pedido que el cliente mandó desde el carrito del catálogo de Meta. `retailerId`
   * es el código del producto en ese catálogo.
   */
  order?: { catalogId: string; items: { retailerId: string; quantity: number }[]; note?: string };
  /**
   * WhatsApp: producto del catálogo de Meta del que habla el cliente (tocó "Enviar mensaje" en
   * un producto o mandó el producto al chat).
   */
  product?: { retailerId: string; catalogId?: string; title?: string };
  /** WhatsApp: respuestas de un formulario (Flow) que llenó el cliente. */
  form?: { token: string | null; fields: Record<string, string> };
  /**
   * `kind = 'contact'`: un contacto de la agenda de la app WhatsApp Business (coexistencia).
   * add = se agregó o se editó; remove = se borró (no trae nombre).
   */
  contact?: { phone: string; fullName?: string; action: 'add' | 'remove' };
  /**
   * `kind = 'edit'`: alguien editó o borró un mensaje ya enviado. `byBusiness`: lo hizo el
   * negocio desde la app (coexistencia); si no, el cliente. `text` es el texto nuevo.
   */
  edit?: { originalExternalMessageId: string; action: 'edit' | 'revoke'; byBusiness: boolean; text?: string };
  /**
   * `kind = 'reaction'`: el cliente reaccionó a un mensaje (👍 a una foto). `emoji` null: quitó
   * la reacción. No despierta al bot: queda en el mensaje para el panel y el historial.
   */
  reaction?: { externalMessageId: string; emoji: string | null };
  /**
   * `kind = 'template'`: Meta cambió el estado de una plantilla (aprobada, pausada, rechazada…).
   * `channelExternalAccountId` es la WABA.
   */
  template?: { name: string; language: string; event: string; reason?: string; category?: string };
  /**
   * Instagram: el mensaje responde a una historia del negocio (`reply`) o es una mención del
   * negocio en la historia del cliente (`mention`). `url` es el archivo de la historia en Meta.
   */
  story?: { kind: 'reply' | 'mention'; url?: string; id?: string };
  /**
   * `kind = 'comment'`: comentario de un cliente en una publicación del negocio (Instagram, la
   * página de Facebook o un video de TikTok). `mediaId` es la publicación.
   */
  comment?: {
    id: string;
    text: string;
    parentId?: string;
    mediaId?: string;
    mediaType?: string;
    author: { id?: string; username?: string; name?: string };
  };
  /** Tipo original cuando `kind = 'unsupported'` (ej. "location", "reaction"). */
  unsupportedType?: string;
}

export type MessageAuthor = 'customer' | 'bot' | 'agent' | 'system';
