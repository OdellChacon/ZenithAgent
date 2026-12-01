import { decryptCredentials, TIKTOK_MAX_MESSAGES_PER_WINDOW, windowState, type Channel, type OutboundJobData } from '@zenith/core';
import {
  BUTTON_TEXT_PREFIX,
  QUOTE_FLOW,
  sendWhatsAppCarousel,
  sendWhatsAppFlow,
  sendWhatsAppImage,
  sendWhatsAppInteractive,
  sendWhatsAppLink,
  sendWhatsAppProducts,
  sendWhatsAppMedia,
  sendWhatsAppTemplate,
  sendWhatsAppText,
  uploadWhatsAppMedia,
  type SendFailure,
  type SendResult,
  type WhatsAppSendConfig,
} from '@zenith/channel-whatsapp';
import {
  sendMetaAttachment,
  sendMetaCarousel,
  sendMetaQuickReplies,
  sendMetaText,
  uploadMetaAttachment,
  type MetaAttachmentType,
  type MetaSendConfig,
  type MetaSendProgress,
  type CarouselCard,
} from '@zenith/channel-meta';
import { sendTikTokImage, sendTikTokOptions, sendTikTokText, TIKTOK_CARD, uploadTikTokImage, type TikTokSendConfig } from '@zenith/channel-tiktok';
import { withTenant, type Pool } from '@zenith/db';

export interface OutboundDeps {
  pool: Pool;
  masterKey: Buffer;
  graphApiVersion: string;
  graphBaseUrl?: string;
  /** API de TikTok (por defecto la real; en local, el simulador). */
  tiktokApiBaseUrl?: string;
  /**
   * Url pública y firmada de una foto del catálogo (la sirve el gateway). Sin ella no hay
   * carrusel: Messenger e Instagram piden la foto por url.
   */
  productImageUrl?: (tenantId: string, productImageId: string) => string;
  fetch?: typeof fetch;
  now?: () => Date;
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

export type OutboundOutcome =
  | { result: 'sent'; externalMessageId: string }
  | { result: 'skipped' }
  | { result: 'blocked_window' }
  /** `auth_failed`: Meta rechazó el token de la cuenta; hay que avisar y volver a conectarla. */
  | { result: 'failed'; reason: string; channelAccountId?: string };

type Author = 'bot' | 'agent';
export type OutboundPayload =
  | { kind: 'text'; text: string; to: string; author: Author }
  | { kind: 'image'; productImageId: string; caption?: string; to: string; author: Author }
  /** headerFileId: foto del encabezado (message_files) si la plantilla la lleva. */
  | { kind: 'template'; name: string; language: string; bodyParams: string[]; headerFileId?: string; to: string; author: Author }
  /** Texto con opciones para tocar (botones o lista en WhatsApp; respuestas rápidas en Meta). */
  | { kind: 'options'; text: string; options: string[]; to: string; author: Author }
  /** Archivo que subió un asesor desde el panel (message_files). */
  | { kind: 'file'; fileId: string; caption?: string; to: string; author: Author }
  /** Catálogo de productos que el asesor arrastró al chat (catalogs). */
  | { kind: 'catalog'; catalogId: string; caption?: string; to: string; author: Author }
  /**
   * Carrusel de productos (Messenger e Instagram): una tarjeta por producto con su foto, nombre,
   * detalle y botones. Al tocar un botón, al bot le llega el texto del botón.
   */
  | { kind: 'carousel'; items: CarouselItem[]; to: string; author: Author }
  /**
   * Texto con un botón que abre un enlace (WhatsApp). En los otros canales sale como texto con
   * el enlace al final.
   */
  | { kind: 'link'; text: string; url: string; button: string; to: string; author: Author }
  /**
   * Productos del catálogo de Meta con carrito (WhatsApp). Si Meta no encuentra ninguno en el
   * catálogo, sale `fallback` (el carrusel con las fotos) para que el cliente igual los vea.
   */
  | { kind: 'products'; catalogId: string; header: string; text: string; retailerIds: string[]; fallback?: CarouselItem[]; to: string; author: Author }
  /** Formulario de WhatsApp (Flow) ya publicado: hoy, el de cotización. */
  | { kind: 'form'; flowId: string; text: string; to: string; author: Author };

export interface CarouselItem {
  productImageId: string;
  title: string;
  subtitle?: string;
  /** Botones (hasta 3): el texto que ve el cliente y el que le llega al bot al tocarlo. */
  buttons?: { title: string; text: string }[];
}

interface Claimed {
  id: string;
  message_id: string | null;
  conversation_id: string;
  attempts: number;
  payload: OutboundPayload;
  channel: Channel;
  last_inbound_at: Date | null;
  channel_account_id: string;
  external_account_id: string;
  credentials_enc: Buffer | null;
  credentials_invalid_at: Date | null;
  parts_sent: number;
  external_message_id: string | null;
}

/** El bot deja de usar texto libre un minuto antes de que cierre la ventana de 24 h. */
const BOT_SAFETY_MARGIN_MS = 60_000;

export class RetryableSendError extends Error {
  override name = 'RetryableSendError';
}

/** WhatsApp guarda los archivos subidos 30 días; se reutilizan hasta 25 para tener margen. */
const MEDIA_REUSE_DAYS = 25;

interface Creds {
  accessToken: string;
  /** Messenger e Instagram: página que envía. */
  pageId?: string;
}

/** Un canal ya listo para enviar: cada uno sabe subir un archivo y mandar cada tipo de mensaje. */
interface ChannelSender {
  upload(data: Buffer, mimeType: string, mediaType: 'image' | 'video' | 'document', filename: string): Promise<{ ok: true; id: string } | SendFailure>;
  text(to: string, text: string): Promise<SendResult>;
  media(to: string, m: { mediaType: 'image' | 'video' | 'document'; id: string; caption?: string; filename?: string }): Promise<SendResult>;
  template(to: string, t: { name: string; language: string; bodyParams: string[]; headerImageId?: string }): Promise<SendResult>;
  options(to: string, text: string, options: string[]): Promise<SendResult>;
  carousel?(to: string, cards: CarouselCard[]): Promise<SendResult>;
  link?(to: string, text: string, url: string, button: string): Promise<SendResult>;
  products?(to: string, p: { catalogId: string; header: string; text: string; retailerIds: string[] }): Promise<SendResult>;
  form?(to: string, flowId: string, text: string): Promise<SendResult>;
}

/** Errores de Meta por productos que no están en el catálogo (no se arreglan reintentando). */
const isCatalogMiss = (r: SendFailure) => !r.retryable && !r.authError;

function whatsappSender(config: WhatsAppSendConfig): ChannelSender {
  return {
    async upload(data, mimeType, _type, filename) {
      const r = await uploadWhatsAppMedia(config, data, mimeType, filename);
      return r.ok ? { ok: true, id: r.mediaId } : r;
    },
    text: (to, text) => sendWhatsAppText(config, to, text),
    media: (to, m) =>
      m.mediaType === 'image'
        ? sendWhatsAppImage(config, to, m.id, m.caption)
        : sendWhatsAppMedia(config, to, { type: m.mediaType, mediaId: m.id, ...(m.caption ? { caption: m.caption } : {}), ...(m.filename ? { filename: m.filename } : {}) }),
    template: (to, t) => sendWhatsAppTemplate(config, to, t),
    options: (to, text, options) =>
      sendWhatsAppInteractive(config, to, { body: text, options: options.map((title, i) => ({ id: `opcion:${i + 1}`, title })) }),
    // Las tarjetas traen botones "postback" con el texto para el bot en el payload (msg:…).
    carousel: (to, cards) =>
      sendWhatsAppCarousel(config, to, {
        body: cards.length > 1 ? 'Desliza para ver las opciones 👉' : 'Mira esta opción',
        cards: cards.map((c) => ({
          imageUrl: c.imageUrl ?? '',
          body: [`*${c.title}*`, c.subtitle].filter(Boolean).join('\n'),
          buttons: (c.buttons ?? []).flatMap((b) =>
            b.type === 'postback' ? [{ id: b.payload.startsWith(BUTTON_TEXT_PREFIX) ? b.payload : `${BUTTON_TEXT_PREFIX}${b.title}`, title: b.title }] : [],
          ),
        })),
      }),
    link: (to, text, url, button) => sendWhatsAppLink(config, to, { body: text, url, button }),
    products: (to, p) =>
      sendWhatsAppProducts(config, to, { catalogId: p.catalogId, header: p.header, body: p.text, sections: [{ title: 'Productos', retailerIds: p.retailerIds }] }),
    form: (to, flowId, text) => sendWhatsAppFlow(config, to, { flowId, body: text, cta: QUOTE_FLOW.cta, flowToken: QUOTE_FLOW.token, screen: QUOTE_FLOW.screen }),
  };
}

const META_ATTACHMENT: Record<'image' | 'video' | 'document', MetaAttachmentType> = { image: 'image', video: 'video', document: 'file' };

function metaSender(config: MetaSendConfig, humanAgent: boolean, progress: MetaSendProgress): ChannelSender {
  return {
    async upload(data, mimeType, type, filename) {
      const r = await uploadMetaAttachment(config, data, mimeType, META_ATTACHMENT[type], filename);
      return r.ok ? { ok: true, id: r.attachmentId } : r;
    },
    text: (to, text) => sendMetaText(config, to, text, { humanAgent, progress }),
    media: (to, m) =>
      sendMetaAttachment(config, to, { type: META_ATTACHMENT[m.mediaType], attachmentId: m.id, ...(m.caption ? { caption: m.caption } : {}) }, { humanAgent, progress }),
    template: async () => ({ ok: false, retryable: false, httpStatus: null, message: 'Las plantillas solo existen en WhatsApp' }),
    options: (to, text, options) => sendMetaQuickReplies(config, to, text, options, { humanAgent, progress }),
    carousel: (to, cards) => sendMetaCarousel(config, to, cards, { humanAgent, progress }),
  };
}

const unsupported = (message: string): Promise<SendResult> => Promise.resolve({ ok: false, retryable: false, httpStatus: null, message });
const TIKTOK_ONLY_PHOTOS = 'TikTok solo permite mandar fotos (no videos ni documentos)';

/**
 * TikTok: solo texto, fotos (JPG o PNG) y preguntas con hasta 3 botones. Una foto no lleva pie:
 * el texto va aparte. Las partes se guardan como en Meta para no repetirlas en un reintento.
 */
function tiktokSender(config: TikTokSendConfig, progress: MetaSendProgress): ChannelSender {
  const parts = async (steps: (() => Promise<SendResult>)[]): Promise<SendResult> => {
    let last: SendResult | null = null;
    for (let i = progress.skip; i < steps.length; i++) {
      last = await steps[i]!();
      if (!last.ok) return last;
      await progress.onPart(i, last.externalMessageId);
    }
    if (last) return last;
    return progress.lastExternalId
      ? { ok: true, externalMessageId: progress.lastExternalId }
      : { ok: false, retryable: false, httpStatus: null, message: 'No quedaba nada por enviar y no hay id del último mensaje' };
  };
  return {
    async upload(data, mimeType, type, filename) {
      if (type !== 'image') return { ok: false, retryable: false, httpStatus: null, message: TIKTOK_ONLY_PHOTOS };
      const r = await uploadTikTokImage(config, data, mimeType, filename);
      return r.ok ? { ok: true, id: r.mediaId } : r;
    },
    text: (to, text) => sendTikTokText(config, to, text),
    media: (to, m) => {
      if (m.mediaType !== 'image') return unsupported(TIKTOK_ONLY_PHOTOS);
      const steps = [() => sendTikTokImage(config, to, m.id)];
      const caption = m.caption?.trim();
      if (caption) steps.push(() => sendTikTokText(config, to, caption));
      return parts(steps);
    },
    template: () => unsupported('Las plantillas solo existen en WhatsApp'),
    // La pregunta va en la tarjeta si entra (40 caracteres); si no, el texto va antes.
    options: (to, text, options) => {
      if (text.trim().length <= TIKTOK_CARD.title) return sendTikTokOptions(config, to, text, options);
      return parts([() => sendTikTokText(config, to, text), () => sendTikTokOptions(config, to, 'Elige una opción', options)]);
    },
  };
}

type MediaLookup = { ok: true; mediaId: string; cached: boolean } | { ok: false; retryable: boolean; authError?: true; message: string };

/** Devuelve el id de una foto del catálogo en el canal: el guardado si sigue vigente, o la sube. */
async function resolveProductImage(
  deps: OutboundDeps,
  tenantId: string,
  channelAccountId: string,
  productImageId: string,
  sender: ChannelSender,
): Promise<MediaLookup> {
  const found = await withTenant(deps.pool, tenantId, async (client) => {
    const image = await client.query<{ data: Buffer; mime_type: 'image/jpeg' | 'image/png'; sha256: string }>(
      'SELECT data, mime_type, sha256 FROM product_images WHERE id = $1',
      [productImageId],
    );
    const cached = await client.query<{ external_media_id: string; image_sha256: string }>(
      `SELECT external_media_id, image_sha256 FROM channel_media
        WHERE channel_account_id = $1 AND product_image_id = $2 AND uploaded_at > now() - make_interval(days => $3)`,
      [channelAccountId, productImageId, MEDIA_REUSE_DAYS],
    );
    return { image: image.rows[0], cached: cached.rows[0] };
  });
  if (!found.image) return { ok: false, retryable: false, message: 'la foto del producto ya no existe' };
  if (found.cached && found.cached.image_sha256 === found.image.sha256) {
    return { ok: true, mediaId: found.cached.external_media_id, cached: true };
  }

  const ext = found.image.mime_type === 'image/png' ? 'png' : 'jpg';
  const upload = await sender.upload(found.image.data, found.image.mime_type, 'image', `producto-${productImageId}.${ext}`);
  if (!upload.ok) return { ok: false, retryable: upload.retryable, ...(upload.authError ? { authError: true as const } : {}), message: `subida de foto: ${upload.message}` };

  await withTenant(deps.pool, tenantId, (client) =>
    client.query(
      `INSERT INTO channel_media (tenant_id, channel_account_id, product_image_id, image_sha256, external_media_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (channel_account_id, product_image_id) DO UPDATE SET
         image_sha256 = EXCLUDED.image_sha256, external_media_id = EXCLUDED.external_media_id, uploaded_at = now()`,
      [tenantId, channelAccountId, productImageId, found.image!.sha256, upload.id],
    ),
  );
  return { ok: true, mediaId: upload.id, cached: false };
}

/**
 * Id del catálogo en el canal: el guardado si sigue vigente y el archivo no cambió, o lo sube.
 * Un catálogo se manda muchas veces; subir el PDF una sola vez ahorra tiempo y datos.
 */
async function resolveCatalog(
  deps: OutboundDeps,
  tenantId: string,
  channelAccountId: string,
  catalogId: string,
  sender: ChannelSender,
): Promise<(MediaLookup & { ok: true; mediaType: 'image' | 'video' | 'document'; filename: string }) | Exclude<MediaLookup, { ok: true }>> {
  const found = await withTenant(deps.pool, tenantId, async (client) => {
    const catalog = await client.query<{ data: Buffer; mime_type: string; media_type: 'image' | 'video' | 'document'; filename: string; sha256: string }>(
      'SELECT data, mime_type, media_type, filename, sha256 FROM catalogs WHERE id = $1',
      [catalogId],
    );
    const cached = await client.query<{ external_media_id: string; sha256: string }>(
      `SELECT external_media_id, sha256 FROM catalog_media
        WHERE channel_account_id = $1 AND catalog_id = $2 AND uploaded_at > now() - make_interval(days => $3)`,
      [channelAccountId, catalogId, MEDIA_REUSE_DAYS],
    );
    return { catalog: catalog.rows[0], cached: cached.rows[0] };
  });
  const c = found.catalog;
  if (!c) return { ok: false, retryable: false, message: 'el catálogo ya no existe' };
  if (found.cached && found.cached.sha256 === c.sha256) {
    return { ok: true, mediaId: found.cached.external_media_id, cached: true, mediaType: c.media_type, filename: c.filename };
  }
  const upload = await sender.upload(c.data, c.mime_type, c.media_type, c.filename);
  if (!upload.ok) return { ok: false, retryable: upload.retryable, ...(upload.authError ? { authError: true as const } : {}), message: `subida del catálogo: ${upload.message}` };
  await withTenant(deps.pool, tenantId, (client) =>
    client.query(
      `INSERT INTO catalog_media (tenant_id, channel_account_id, catalog_id, sha256, external_media_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (channel_account_id, catalog_id) DO UPDATE SET
         sha256 = EXCLUDED.sha256, external_media_id = EXCLUDED.external_media_id, uploaded_at = now()`,
      [tenantId, channelAccountId, catalogId, c.sha256, upload.id],
    ),
  );
  return { ok: true, mediaId: upload.id, cached: false, mediaType: c.media_type, filename: c.filename };
}

async function forgetMedia(deps: OutboundDeps, tenantId: string, channelAccountId: string, productImageId: string) {
  await withTenant(deps.pool, tenantId, (client) =>
    client.query('DELETE FROM channel_media WHERE channel_account_id = $1 AND product_image_id = $2', [channelAccountId, productImageId]),
  );
}

/**
 * Meta rechazó el token: la cuenta queda marcada para que el panel y el correo avisen. Solo si
 * sigue guardado el mismo token con que se intentó: si alguien volvió a conectar la cuenta
 * mientras este envío estaba en curso, el error es del token viejo y no hay que marcar el nuevo.
 * Devuelve si la marcó.
 */
async function markCredentialsInvalid(
  deps: OutboundDeps,
  tenantId: string,
  channelAccountId: string,
  usedCredentials: Buffer,
  message: string,
): Promise<boolean> {
  const { rowCount } = await withTenant(deps.pool, tenantId, (client) =>
    client.query(
      `UPDATE channel_accounts SET credentials_invalid_at = COALESCE(credentials_invalid_at, now()), credentials_error = $2
        WHERE id = $1 AND credentials_enc = $3`,
      [channelAccountId, message.slice(0, 500), usedCredentials],
    ),
  );
  return Boolean(rowCount);
}

/**
 * Envía varios mensajes en orden (fotos y luego texto). Si uno falla por algo pasajero, se
 * reintenta el lote completo: los que ya salieron se saltan solos.
 */
export async function processOutbound(deps: OutboundDeps, job: OutboundJobData): Promise<OutboundOutcome[]> {
  const results: OutboundOutcome[] = [];
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (const [i, outboundMessageId] of job.outboundMessageIds.entries()) {
    // Pausa de "escribiendo" entre mensajes; en un reintento, lo que ya salió no espera.
    const pause = job.pausesMs?.[i] ?? 0;
    if (pause > 0 && results.at(-1)?.result === 'sent') await sleep(Math.min(pause, 5000));
    results.push(await processOutboundMessage(deps, { tenantId: job.tenantId, outboundMessageId }));
  }
  return results;
}

/**
 * Envía un mensaje pendiente. Lo toma primero ('sending') para que dos workers no lo manden
 * dos veces, revisa la ventana de mensajería, envía y guarda el resultado.
 */
export async function processOutboundMessage(
  deps: OutboundDeps,
  job: { tenantId: string; outboundMessageId: string },
): Promise<OutboundOutcome> {
  const now = deps.now?.() ?? new Date();
  const maxAttempts = deps.maxAttempts ?? 5;

  const claimed = await withTenant(deps.pool, job.tenantId, async (client) => {
    const { rows } = await client.query<Claimed>(
      `UPDATE outbound_messages o
          SET status = 'sending', attempts = o.attempts + 1, updated_at = now()
         FROM conversations c JOIN channel_accounts ca ON ca.id = c.channel_account_id
        WHERE o.id = $1 AND o.status = 'queued' AND c.id = o.conversation_id
        RETURNING o.id, o.message_id, o.conversation_id, o.attempts, o.payload, o.parts_sent, o.external_message_id, ca.channel, c.last_inbound_at,
                  ca.id AS channel_account_id, ca.external_account_id, ca.credentials_enc, ca.credentials_invalid_at`,
      [job.outboundMessageId],
    );
    return rows[0] ?? null;
  });
  if (!claimed) return { result: 'skipped' };

  const finish = (status: 'sent' | 'failed' | 'blocked_window' | 'queued', fields: { error?: string; externalId?: string } = {}) =>
    withTenant(deps.pool, job.tenantId, async (client) => {
      await client.query(
        `UPDATE outbound_messages SET status = $2, last_error = $3, external_message_id = COALESCE($4, external_message_id),
                updated_at = now()
          WHERE id = $1`,
        [claimed.id, status, fields.error ?? null, fields.externalId ?? null],
      );
      if (status === 'sent') {
        await client.query('UPDATE conversations SET last_outbound_at = now(), updated_at = now() WHERE id = $1', [
          claimed.conversation_id,
        ]);
        if (claimed.message_id) {
          await client.query('UPDATE messages SET external_message_id = $2 WHERE id = $1', [claimed.message_id, fields.externalId]);
        }
      }
    });

  const payload = claimed.payload;
  const window = windowState({
    channel: claimed.channel,
    lastInboundAt: claimed.last_inbound_at ? new Date(claimed.last_inbound_at) : null,
    now,
    author: payload.author,
    botSafetyMarginMs: BOT_SAFETY_MARGIN_MS,
  });
  // Fuera de las 24 h: en WhatsApp solo plantillas aprobadas; en Messenger e Instagram solo una
  // persona, hasta 7 días, con la etiqueta Human Agent.
  const humanAgent = window === 'HUMAN_AGENT_ONLY' && payload.author === 'agent' && payload.kind !== 'template';
  const allowed = window === 'FREE' ? payload.kind !== 'template' || claimed.channel === 'whatsapp' : (window === 'TEMPLATE_ONLY' && payload.kind === 'template') || humanAgent;
  if (!allowed) {
    // Fuera de ventana el texto libre no se puede mandar; queda visible para el equipo.
    await finish('blocked_window', { error: `ventana: ${window}` });
    return { result: 'blocked_window' };
  }

  if (claimed.channel === 'tiktok') {
    // TikTok deja mandar hasta 10 mensajes después de cada mensaje del cliente.
    const used = await withTenant(deps.pool, job.tenantId, async (client) => {
      const r = await client.query<{ n: string }>(
        `SELECT count(*) AS n FROM outbound_messages
          WHERE conversation_id = $1 AND id <> $2 AND status IN ('sent', 'delivered', 'read') AND updated_at >= $3`,
        [claimed.conversation_id, claimed.id, claimed.last_inbound_at],
      );
      return Number(r.rows[0]?.n ?? 0);
    });
    if (used >= TIKTOK_MAX_MESSAGES_PER_WINDOW) {
      await finish('blocked_window', { error: `TikTok permite ${TIKTOK_MAX_MESSAGES_PER_WINDOW} mensajes por cada mensaje del cliente` });
      return { result: 'blocked_window' };
    }
  }
  if (!claimed.credentials_enc) {
    await finish('failed', { error: 'la cuenta de canal no tiene credenciales' });
    return { result: 'failed', reason: 'missing_credentials' };
  }
  if (claimed.credentials_invalid_at) {
    // Meta ya rechazó este token: no se insiste hasta que alguien vuelva a conectar la cuenta.
    await finish('failed', { error: 'Meta rechazó el token de la cuenta: hay que volver a conectarla desde el panel' });
    return { result: 'failed', reason: 'auth_failed', channelAccountId: claimed.channel_account_id };
  }

  let creds: Creds;
  try {
    const parsed = JSON.parse(decryptCredentials(claimed.credentials_enc, deps.masterKey, claimed.channel_account_id)) as Partial<Creds>;
    if (!parsed.accessToken) throw new Error('sin accessToken');
    creds = { accessToken: parsed.accessToken, ...(parsed.pageId ? { pageId: parsed.pageId } : {}) };
  } catch {
    await finish('failed', { error: 'no se pudieron leer las credenciales de la cuenta' });
    return { result: 'failed', reason: 'bad_credentials' };
  }

  const common = {
    graphApiVersion: deps.graphApiVersion,
    accessToken: creds.accessToken,
    ...(deps.graphBaseUrl ? { graphBaseUrl: deps.graphBaseUrl } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  };
  // Messenger e Instagram mandan algunos mensajes en varias partes: cada parte confirmada se
  // guarda, y un reintento sigue desde la que falló en vez de repetir las que ya llegaron.
  let partsSentNow = 0;
  const progress: MetaSendProgress = {
    skip: claimed.parts_sent,
    lastExternalId: claimed.external_message_id,
    onPart: async (index, externalMessageId) => {
      partsSentNow++;
      await withTenant(deps.pool, job.tenantId, async (client) => {
        await client.query('UPDATE outbound_messages SET parts_sent = $2, external_message_id = $3, updated_at = now() WHERE id = $1', [
          claimed.id,
          index + 1,
          externalMessageId,
        ]);
        // Cada parte (la foto y su texto aparte) queda en el mensaje: una cita o una reacción a
        // cualquiera de ellas se enlaza a este mensaje.
        if (claimed.message_id) {
          await client.query(
            `UPDATE messages SET alt_external_ids = array_append(alt_external_ids, $2) WHERE id = $1 AND NOT (alt_external_ids @> ARRAY[$2::text])`,
            [claimed.message_id, externalMessageId],
          );
        }
      });
    },
  };
  /** Ya llegó algo al cliente (en este intento o en uno anterior): el id guardado del archivo sirvió. */
  const somethingDelivered = () => partsSentNow > 0 || claimed.parts_sent > 0;
  let sender: ChannelSender;
  if (claimed.channel === 'whatsapp') {
    sender = whatsappSender({ ...common, phoneNumberId: claimed.external_account_id });
  } else if (claimed.channel === 'tiktok') {
    const tiktok: TikTokSendConfig = { businessId: claimed.external_account_id, accessToken: creds.accessToken };
    if (deps.tiktokApiBaseUrl) tiktok.apiBaseUrl = deps.tiktokApiBaseUrl;
    if (deps.fetch) tiktok.fetch = deps.fetch;
    sender = tiktokSender(tiktok, progress);
  } else {
    // Messenger: la cuenta es la página. Instagram: se envía por la página vinculada.
    const pageId = claimed.channel === 'messenger' ? claimed.external_account_id : creds.pageId;
    if (!pageId) {
      await finish('failed', { error: 'la cuenta de Instagram no tiene la página vinculada' });
      return { result: 'failed', reason: 'missing_credentials' };
    }
    sender = metaSender({ ...common, pageId, channel: claimed.channel }, humanAgent, progress);
  }

  const authFailed = async (message: string): Promise<OutboundOutcome> => {
    const marked = await markCredentialsInvalid(deps, job.tenantId, claimed.channel_account_id, claimed.credentials_enc!, message);
    if (!marked) {
      // La cuenta se volvió a conectar mientras tanto: se reintenta con el token nuevo.
      if (claimed.attempts < maxAttempts) {
        await finish('queued', { error: `token reemplazado durante el envío: ${message}` });
        throw new RetryableSendError(message);
      }
      await finish('failed', { error: `token rechazado por Meta: ${message}` });
      return { result: 'failed', reason: 'send_failed' };
    }
    await finish('failed', { error: `token rechazado por Meta: ${message}` });
    return { result: 'failed', reason: 'auth_failed', channelAccountId: claimed.channel_account_id };
  };

  /** No se pudo conseguir el id del archivo en el canal: aviso de token, reintento o fallo. */
  const mediaFailed = async (media: { retryable: boolean; authError?: true; message: string }): Promise<OutboundOutcome> => {
    if (media.authError) return authFailed(media.message);
    if (media.retryable && claimed.attempts < maxAttempts) {
      await finish('queued', { error: media.message });
      throw new RetryableSendError(media.message);
    }
    await finish('failed', { error: media.message });
    return { result: 'failed', reason: 'media_upload_failed' };
  };

  let res: SendResult;
  try {
    if (payload.kind === 'image') {
      const resolve = () => resolveProductImage(deps, job.tenantId, claimed.channel_account_id, payload.productImageId, sender);
      const send = (id: string) => sender.media(payload.to, { mediaType: 'image', id, ...(payload.caption ? { caption: payload.caption } : {}) });
      let media = await resolve();
      if (!media.ok) return await mediaFailed(media);
      res = await send(media.mediaId);
      // Meta ya no reconoce el id guardado (venció o se borró): se olvida, la foto se sube de
      // nuevo y se reenvía en este mismo intento, sin gastar un reintento por cada foto.
      if (!res.ok && !res.authError && media.cached && !somethingDelivered()) {
        await forgetMedia(deps, job.tenantId, claimed.channel_account_id, payload.productImageId);
        media = await resolve();
        if (!media.ok) return await mediaFailed(media);
        res = await send(media.mediaId);
      }
    } else if (payload.kind === 'catalog') {
      const resolve = () => resolveCatalog(deps, job.tenantId, claimed.channel_account_id, payload.catalogId, sender);
      const send = (m: { mediaId: string; mediaType: 'image' | 'video' | 'document'; filename: string }) =>
        sender.media(payload.to, {
          mediaType: m.mediaType,
          id: m.mediaId,
          filename: m.filename,
          ...(payload.caption ? { caption: payload.caption } : {}),
        });
      let media = await resolve();
      if (!media.ok) return await mediaFailed(media);
      res = await send(media);
      // Igual que con las fotos: el id vencido se olvida y el catálogo se sube y reenvía ya.
      if (!res.ok && !res.authError && media.cached && !somethingDelivered()) {
        await withTenant(deps.pool, job.tenantId, (client) =>
          client.query('DELETE FROM catalog_media WHERE channel_account_id = $1 AND catalog_id = $2', [claimed.channel_account_id, payload.catalogId]),
        );
        media = await resolve();
        if (!media.ok) return await mediaFailed(media);
        res = await send(media);
      }
    } else if (payload.kind === 'file') {
      const file = await withTenant(deps.pool, job.tenantId, async (client) =>
        (
          await client.query<{ data: Buffer; mime_type: string; media_type: 'image' | 'video' | 'document'; filename: string }>(
            'SELECT data, mime_type, media_type, filename FROM message_files WHERE id = $1',
            [payload.fileId],
          )
        ).rows[0],
      );
      if (!file) {
        await finish('failed', { error: 'el archivo ya no existe' });
        return { result: 'failed', reason: 'media_upload_failed' };
      }
      const upload = await sender.upload(file.data, file.mime_type, file.media_type, file.filename);
      if (!upload.ok) {
        if (upload.authError) return await authFailed(upload.message);
        if (upload.retryable && claimed.attempts < maxAttempts) {
          await finish('queued', { error: `subida de archivo: ${upload.message}` });
          throw new RetryableSendError(upload.message);
        }
        await finish('failed', { error: `subida de archivo: ${upload.message}` });
        return { result: 'failed', reason: 'media_upload_failed' };
      }
      res = await sender.media(payload.to, {
        mediaType: file.media_type,
        id: upload.id,
        filename: file.filename,
        ...(payload.caption ? { caption: payload.caption } : {}),
      });
    } else if (payload.kind === 'template') {
      const { name, language, bodyParams } = payload;
      // Foto del encabezado: se sube en cada envío (es una foto elegida para este cliente).
      let headerImageId: string | undefined;
      if (payload.headerFileId) {
        const file = await withTenant(deps.pool, job.tenantId, async (client) =>
          (await client.query<{ data: Buffer; mime_type: string; filename: string }>('SELECT data, mime_type, filename FROM message_files WHERE id = $1', [payload.headerFileId]))
            .rows[0],
        );
        if (!file) {
          await finish('failed', { error: 'la foto de la plantilla ya no existe' });
          return { result: 'failed', reason: 'media_upload_failed' };
        }
        const upload = await sender.upload(file.data, file.mime_type, 'image', file.filename);
        if (!upload.ok) return await mediaFailed({ ...upload, message: `subida de la foto de la plantilla: ${upload.message}` });
        headerImageId = upload.id;
      }
      res = await sender.template(payload.to, { name, language, bodyParams, ...(headerImageId ? { headerImageId } : {}) });
    } else if (payload.kind === 'options') {
      res = await sender.options(payload.to, payload.text, payload.options);
    } else if (payload.kind === 'carousel') {
      const imageUrl = deps.productImageUrl;
      if (!sender.carousel || !imageUrl) {
        await finish('failed', { error: 'el carrusel solo existe en WhatsApp, Messenger e Instagram, con la url pública configurada' });
        return { result: 'failed', reason: 'invalid_message' };
      }
      const cards: CarouselCard[] = payload.items.map((it) => ({
        title: it.title,
        ...(it.subtitle ? { subtitle: it.subtitle } : {}),
        imageUrl: imageUrl(job.tenantId, it.productImageId),
        buttons: (it.buttons ?? []).map((b) => ({ type: 'postback' as const, title: b.title, payload: `${BUTTON_TEXT_PREFIX}${b.text}` })),
      }));
      res = await sender.carousel(payload.to, cards);
    } else if (payload.kind === 'link') {
      // Sin botón de enlace (Messenger, Instagram, TikTok): el enlace va en el texto.
      res = sender.link ? await sender.link(payload.to, payload.text, payload.url, payload.button) : await sender.text(payload.to, `${payload.text}\n${payload.url}`);
    } else if (payload.kind === 'products') {
      if (!sender.products) {
        await finish('failed', { error: 'los productos del catálogo de Meta solo existen en WhatsApp' });
        return { result: 'failed', reason: 'invalid_message' };
      }
      res = await sender.products(payload.to, payload);
      const imageUrl = deps.productImageUrl;
      if (!res.ok && isCatalogMiss(res) && payload.fallback && payload.fallback.length >= 2 && sender.carousel && imageUrl) {
        // Meta no encontró los productos en su catálogo: se muestran con el carrusel de fotos.
        res = await sender.carousel(
          payload.to,
          payload.fallback.map((it) => ({
            title: it.title,
            ...(it.subtitle ? { subtitle: it.subtitle } : {}),
            imageUrl: imageUrl(job.tenantId, it.productImageId),
            buttons: (it.buttons ?? []).map((b) => ({ type: 'postback' as const, title: b.title, payload: `${BUTTON_TEXT_PREFIX}${b.text}` })),
          })),
        );
      } else if (!res.ok && isCatalogMiss(res) && payload.fallback?.length === 1) {
        // Uno solo: va la foto con su nombre.
        const only = payload.fallback[0]!;
        const media = await resolveProductImage(deps, job.tenantId, claimed.channel_account_id, only.productImageId, sender);
        if (!media.ok) return await mediaFailed(media);
        res = await sender.media(payload.to, { mediaType: 'image', id: media.mediaId, caption: only.title });
      }
    } else if (payload.kind === 'form') {
      if (!sender.form) {
        await finish('failed', { error: 'los formularios solo existen en WhatsApp' });
        return { result: 'failed', reason: 'invalid_message' };
      }
      res = await sender.form(payload.to, payload.flowId, payload.text);
    } else {
      res = await sender.text(payload.to, payload.text);
    }
  } catch (err) {
    if (err instanceof RetryableSendError) throw err;
    await finish('failed', { error: (err as Error).message });
    return { result: 'failed', reason: 'invalid_message' };
  }

  if (res.ok) {
    await finish('sent', { externalId: res.externalMessageId });
    return { result: 'sent', externalMessageId: res.externalMessageId };
  }
  if (res.authError) return authFailed(res.message);
  if (res.retryable && claimed.attempts < maxAttempts) {
    await finish('queued', { error: res.message });
    throw new RetryableSendError(res.message);
  }
  await finish('failed', { error: `${res.errorCode ?? res.httpStatus ?? ''} ${res.message}`.trim() });
  return { result: 'failed', reason: 'send_failed' };
}
