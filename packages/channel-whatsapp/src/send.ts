/**
 * Envío por WhatsApp Cloud API:
 * - Mensajes: POST https://graph.facebook.com/{version}/{phone_number_id}/messages
 * - Archivos:  POST https://graph.facebook.com/{version}/{phone_number_id}/media (multipart)
 *
 * Límites confirmados en la documentación de Meta (revisada el 27/11/2026):
 * - texto: 4096 caracteres; pie de foto, video o documento: 1024 caracteres;
 * - imagen JPEG o PNG hasta 5 MB; video MP4 o 3GP (H.264 + AAC) hasta 16 MB; documento
 *   (PDF, TXT, Word, Excel, PowerPoint) hasta 100 MB. Los ids de archivos subidos duran 30 días;
 * - límite de tasa, se puede reintentar: 4 (app), 80007 (cuenta), 130429 (caudal) y 131056
 *   (demasiados mensajes al mismo cliente). El 131048 (número restringido por spam) no se
 *   reintenta: es una restricción de calidad, no de tasa;
 * - token vencido o revocado: 190 (y 0 cuando Meta no puede autenticar). Hay que volver a
 *   conectar el número: reintentar no sirve.
 */
export const WHATSAPP_MAX_TEXT_LENGTH = 4096;
export const WHATSAPP_MAX_CAPTION_LENGTH = 1024;
export const WHATSAPP_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const WHATSAPP_MAX_VIDEO_BYTES = 16 * 1024 * 1024;
export const WHATSAPP_MAX_DOCUMENT_BYTES = 100 * 1024 * 1024;
const RATE_LIMIT_CODES = new Set([4, 80007, 130429, 131056]);
/** Token vencido, revocado o que Meta no puede autenticar. */
export const META_AUTH_ERROR_CODES: ReadonlySet<number> = new Set([0, 190]);

/** Tipos de archivo que se pueden mandar y su tamaño máximo según Meta. */
export const WHATSAPP_UPLOAD_TYPES = {
  image: { maxBytes: WHATSAPP_MAX_IMAGE_BYTES, mimeTypes: new Set(['image/jpeg', 'image/png']) },
  video: { maxBytes: WHATSAPP_MAX_VIDEO_BYTES, mimeTypes: new Set(['video/mp4', 'video/3gpp']) },
  document: {
    maxBytes: WHATSAPP_MAX_DOCUMENT_BYTES,
    mimeTypes: new Set([
      'application/pdf',
      'text/plain',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ]),
  },
} as const;
export type WhatsAppUploadType = keyof typeof WHATSAPP_UPLOAD_TYPES;

/** Qué tipo de mensaje corresponde a un archivo, o null si WhatsApp no lo admite. */
export function whatsappMediaTypeFor(mimeType: string): WhatsAppUploadType | null {
  for (const type of Object.keys(WHATSAPP_UPLOAD_TYPES) as WhatsAppUploadType[]) {
    if ((WHATSAPP_UPLOAD_TYPES[type].mimeTypes as ReadonlySet<string>).has(mimeType)) return type;
  }
  return null;
}
const GRAPH_VERSION_RE = /^v\d+\.\d+$/;

export interface WhatsAppSendConfig {
  graphApiVersion: string;
  phoneNumberId: string;
  accessToken: string;
  /** Solo para pruebas locales contra un simulador. Por defecto, Graph API de Meta. */
  graphBaseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_GRAPH_BASE_URL = 'https://graph.facebook.com';

/** `authError`: el token venció o fue revocado; hay que volver a conectar la cuenta. */
export type SendFailure = { ok: false; retryable: boolean; httpStatus: number | null; errorCode?: number; authError?: true; message: string };

export type SendResult = { ok: true; externalMessageId: string } | SendFailure;

export type UploadResult = { ok: true; mediaId: string } | SendFailure;

export class WhatsAppSendError extends Error {
  override name = 'WhatsAppSendError';
}

function endpoint(config: WhatsAppSendConfig, path: 'messages' | 'media'): string {
  if (!GRAPH_VERSION_RE.test(config.graphApiVersion)) {
    throw new WhatsAppSendError('META_GRAPH_API_VERSION debe tener la forma vNN.N');
  }
  const base = new URL(config.graphBaseUrl ?? DEFAULT_GRAPH_BASE_URL);
  if (base.protocol !== 'https:' && base.hostname !== 'localhost' && base.hostname !== '127.0.0.1') {
    throw new WhatsAppSendError('La URL de Graph API debe usar https');
  }
  return new URL(`/${config.graphApiVersion}/${encodeURIComponent(config.phoneNumberId)}/${path}`, base).toString();
}

type GraphReply = { id?: string; messages?: { id?: string }[]; error?: { code?: number; message?: string } } | null;

async function graphCall(
  config: WhatsAppSendConfig,
  url: string,
  init: { body: string | FormData; json: boolean },
): Promise<{ ok: true; data: GraphReply } | SendFailure> {
  const doFetch = config.fetch ?? fetch;
  let res: Response;
  try {
    res = await doFetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.accessToken}`, ...(init.json ? { 'Content-Type': 'application/json' } : {}) },
      body: init.body,
      signal: AbortSignal.timeout(config.timeoutMs ?? 15_000),
    });
  } catch (err) {
    // Red caída o timeout: se puede reintentar.
    return { ok: false, retryable: true, httpStatus: null, message: `Error de red: ${(err as Error).message}` };
  }
  const data = (await res.json().catch(() => null)) as GraphReply;
  if (res.ok) return { ok: true, data };
  const errorCode = data?.error?.code;
  const authError = res.status === 401 || (errorCode !== undefined && META_AUTH_ERROR_CODES.has(errorCode));
  const retryable = !authError && (res.status === 429 || res.status >= 500 || (errorCode !== undefined && RATE_LIMIT_CODES.has(errorCode)));
  return {
    ok: false,
    retryable,
    httpStatus: res.status,
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(authError ? { authError: true as const } : {}),
    message: data?.error?.message ?? `Respuesta inesperada de Meta (HTTP ${res.status})`,
  };
}

/**
 * Id de usuario de WhatsApp para clientes sin número visible (nombre de usuario): prefijo de
 * país, punto y hasta 128 caracteres, ej. "US.13491208655302741918" o "US.ENT.1181…" (Meta).
 */
export const WHATSAPP_USER_ID_RE = /^[A-Z]{2}(?:\.ENT)?\.[A-Za-z0-9]{1,128}$/;

export const isWhatsAppPhone = (to: string) => /^\d{6,20}$/.test(to);

function checkRecipient(to: string) {
  if (!isWhatsAppPhone(to) && !WHATSAPP_USER_ID_RE.test(to)) throw new WhatsAppSendError('Destinatario inválido');
}

async function sendMessage(config: WhatsAppSendConfig, to: string, message: Record<string, unknown>): Promise<SendResult> {
  const url = endpoint(config, 'messages');
  // Con número se usa `to`; a un cliente que solo tiene id de usuario, `recipient` (Meta).
  const recipient = isWhatsAppPhone(to) ? { to } : { recipient: to };
  const res = await graphCall(config, url, {
    json: true,
    body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', ...recipient, ...message }),
  });
  if (!res.ok) return res;
  const id = res.data?.messages?.[0]?.id;
  return id
    ? { ok: true, externalMessageId: id }
    : { ok: false, retryable: false, httpStatus: 200, message: 'Meta no devolvió el id del mensaje' };
}

export async function sendWhatsAppText(config: WhatsAppSendConfig, to: string, body: string): Promise<SendResult> {
  checkRecipient(to);
  const text = body.trim();
  if (!text) throw new WhatsAppSendError('El mensaje está vacío');
  if (text.length > WHATSAPP_MAX_TEXT_LENGTH) throw new WhatsAppSendError('El mensaje supera el largo máximo');
  return sendMessage(config, to, { type: 'text', text: { body: text } });
}

/**
 * Marca como leído un mensaje del cliente (y los anteriores de ese chat). Con `typing`, el
 * cliente ve "escribiendo…" hasta que llega la respuesta o pasan 25 segundos (Meta). Solo
 * se usa cuando de verdad se va a responder.
 */
export async function markWhatsAppRead(
  config: WhatsAppSendConfig,
  externalMessageId: string,
  opts: { typing?: boolean } = {},
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!externalMessageId) throw new WhatsAppSendError('Falta el id del mensaje');
  const res = await graphCall(config, endpoint(config, 'messages'), {
    json: true,
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: externalMessageId,
      ...(opts.typing ? { typing_indicator: { type: 'text' } } : {}),
    }),
  });
  return res.ok ? { ok: true } : { ok: false, message: res.message };
}

/** Envía una imagen ya subida (mediaId) con un pie de foto opcional. */
export async function sendWhatsAppImage(config: WhatsAppSendConfig, to: string, mediaId: string, caption?: string): Promise<SendResult> {
  return sendWhatsAppMedia(config, to, { type: 'image', mediaId, ...(caption ? { caption } : {}) });
}

/** Envía una foto, un video o un documento ya subido. El documento lleva su nombre de archivo. */
export async function sendWhatsAppMedia(
  config: WhatsAppSendConfig,
  to: string,
  media: { type: WhatsAppUploadType; mediaId: string; caption?: string; filename?: string },
): Promise<SendResult> {
  checkRecipient(to);
  if (!media.mediaId) throw new WhatsAppSendError('Falta el id del archivo');
  const text = media.caption?.trim();
  if (text && text.length > WHATSAPP_MAX_CAPTION_LENGTH) throw new WhatsAppSendError('El pie de foto supera el largo máximo');
  const filename = media.type === 'document' ? media.filename?.trim().slice(0, 240) : undefined;
  return sendMessage(config, to, {
    type: media.type,
    [media.type]: { id: media.mediaId, ...(text ? { caption: text } : {}), ...(filename ? { filename } : {}) },
  });
}

/** Sube un archivo (foto, video o documento) a WhatsApp y devuelve su id (válido 30 días según Meta). */
export async function uploadWhatsAppMedia(config: WhatsAppSendConfig, data: Buffer, mimeType: string, filename: string): Promise<UploadResult> {
  if (!data.length) throw new WhatsAppSendError('El archivo está vacío');
  const type = whatsappMediaTypeFor(mimeType);
  if (!type) throw new WhatsAppSendError(`WhatsApp no admite archivos ${mimeType}`);
  const limit = WHATSAPP_UPLOAD_TYPES[type].maxBytes;
  if (data.length > limit) throw new WhatsAppSendError(`El archivo supera los ${Math.round(limit / 1024 / 1024)} MB`);
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mimeType);
  form.append('file', new Blob([new Uint8Array(data)], { type: mimeType }), filename);
  const res = await graphCall(config, endpoint(config, 'media'), { json: false, body: form });
  if (!res.ok) return res;
  const id = res.data?.id;
  return id ? { ok: true, mediaId: id } : { ok: false, retryable: false, httpStatus: 200, message: 'Meta no devolvió el id del archivo' };
}

export interface WhatsAppTemplate {
  /** Nombre de la plantilla aprobada en el administrador de WhatsApp. */
  name: string;
  /** Código de idioma con el que se aprobó (ej. "es", "es_MX"). */
  language: string;
  /** Valores de {{1}}, {{2}}… del cuerpo, en orden. */
  bodyParams: string[];
  /** Foto del encabezado (id de un archivo ya subido), si la plantilla la lleva. */
  headerImageId?: string;
}

/** Límites de los mensajes con botones y listas (documentación de Meta). */
export const WHATSAPP_INTERACTIVE = { maxButtons: 3, buttonTitle: 20, body: 1024, listBody: 4096, listButton: 20, maxRows: 10, rowTitle: 24, rowDescription: 72 };

export interface WhatsAppOption {
  id: string;
  title: string;
  description?: string;
}

/**
 * Texto con opciones para tocar: hasta 3 opciones van como botones; de 4 a 10, como lista
 * (un botón "Ver opciones" que abre la lista). El cliente responde tocando una y llega como
 * texto con el título de la opción.
 */
export async function sendWhatsAppInteractive(
  config: WhatsAppSendConfig,
  to: string,
  message: { body: string; options: WhatsAppOption[]; listButton?: string },
): Promise<SendResult> {
  checkRecipient(to);
  const L = WHATSAPP_INTERACTIVE;
  const body = message.body.trim();
  const options = message.options.filter((o) => o.title.trim());
  if (!body) throw new WhatsAppSendError('El mensaje está vacío');
  if (options.length < 1 || options.length > L.maxRows) throw new WhatsAppSendError('Entre 1 y 10 opciones');
  if (options.length <= L.maxButtons) {
    if (body.length > L.body) throw new WhatsAppSendError('El mensaje supera el largo máximo');
    return sendMessage(config, to, {
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: body },
        action: { buttons: options.map((o) => ({ type: 'reply', reply: { id: o.id.slice(0, 256), title: o.title.trim().slice(0, L.buttonTitle) } })) },
      },
    });
  }
  if (body.length > L.listBody) throw new WhatsAppSendError('El mensaje supera el largo máximo');
  return sendMessage(config, to, {
    type: 'interactive',
    interactive: {
      type: 'list',
      body: { text: body },
      action: {
        button: (message.listButton ?? 'Ver opciones').slice(0, L.listButton),
        sections: [
          {
            title: 'Opciones',
            rows: options.map((o) => ({
              id: o.id.slice(0, 200),
              title: o.title.trim().slice(0, L.rowTitle),
              ...(o.description?.trim() ? { description: o.description.trim().slice(0, L.rowDescription) } : {}),
            })),
          },
        ],
      },
    },
  });
}

/**
 * Envía una plantilla aprobada. Es lo único que WhatsApp permite fuera de las 24 h desde el
 * último mensaje del cliente. Meta rechaza parámetros vacíos o con saltos de línea.
 */
export async function sendWhatsAppTemplate(config: WhatsAppSendConfig, to: string, template: WhatsAppTemplate): Promise<SendResult> {
  checkRecipient(to);
  if (!/^[a-z0-9_]{1,512}$/.test(template.name)) throw new WhatsAppSendError('Nombre de plantilla inválido');
  if (!/^[a-z]{2,3}(_[A-Z]{2})?$/.test(template.language)) throw new WhatsAppSendError('Idioma de plantilla inválido');
  for (const p of template.bodyParams) {
    if (!p.trim() || /[\n\t]| {4,}/.test(p)) throw new WhatsAppSendError('Parámetro de plantilla vacío o con saltos de línea');
  }
  const components = [
    ...(template.headerImageId ? [{ type: 'header', parameters: [{ type: 'image', image: { id: template.headerImageId } }] }] : []),
    ...(template.bodyParams.length ? [{ type: 'body', parameters: template.bodyParams.map((text) => ({ type: 'text', text })) }] : []),
  ];
  return sendMessage(config, to, {
    type: 'template',
    template: {
      name: template.name,
      language: { code: template.language },
      ...(components.length ? { components } : {}),
    },
  });
}

/**
 * Carrusel de WhatsApp (mensaje interactivo "carousel", documentación de Meta revisada el
 * 01/12/2026): de 2 a 10 tarjetas con foto (por url pública) y un texto opcional de 160
 * caracteres (hasta 2 saltos de línea), y un texto general obligatorio de 1024. Cada tarjeta
 * lleva botones de respuesta rápida (título de 20) y todas tienen que tener la misma cantidad.
 */
export const WHATSAPP_CAROUSEL = { minCards: 2, maxCards: 10, body: 1024, cardBody: 160, buttonTitle: 20, buttonId: 256 };

export interface WhatsAppCarouselCard {
  imageUrl: string;
  body?: string;
  buttons: { id: string; title: string }[];
}

const isHttpUrl = (u: string) => /^https?:\/\/\S+$/i.test(u);

/** Recorta el texto de una tarjeta: 160 caracteres y como mucho 2 saltos de línea. */
function cardBody(text: string): string {
  const lines = text
    .trim()
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const joined = [...lines.slice(0, 2), lines.slice(2).join(' ')].filter(Boolean).join('\n');
  return joined.slice(0, WHATSAPP_CAROUSEL.cardBody).trim();
}

export async function sendWhatsAppCarousel(config: WhatsAppSendConfig, to: string, message: { body: string; cards: WhatsAppCarouselCard[] }): Promise<SendResult> {
  checkRecipient(to);
  const L = WHATSAPP_CAROUSEL;
  const body = message.body.trim();
  if (!body) throw new WhatsAppSendError('El mensaje está vacío');
  if (body.length > L.body) throw new WhatsAppSendError('El mensaje supera el largo máximo');
  const cards = message.cards.slice(0, L.maxCards);
  if (cards.length < L.minCards) throw new WhatsAppSendError('El carrusel necesita al menos 2 tarjetas');
  // Meta pide la misma cantidad de botones en todas las tarjetas: se usa la menor.
  const buttons = Math.min(...cards.map((c) => c.buttons.filter((b) => b.title.trim()).length));
  if (buttons < 1) throw new WhatsAppSendError('Cada tarjeta necesita al menos un botón');
  return sendMessage(config, to, {
    type: 'interactive',
    interactive: {
      type: 'carousel',
      body: { text: body },
      action: {
        cards: cards.map((c, i) => {
          if (!isHttpUrl(c.imageUrl)) throw new WhatsAppSendError('La foto de la tarjeta debe ser una url');
          const text = c.body ? cardBody(c.body) : '';
          return {
            card_index: i,
            type: 'cta_url',
            header: { type: 'image', image: { link: c.imageUrl } },
            ...(text ? { body: { text } } : {}),
            action: {
              buttons: c.buttons
                .filter((b) => b.title.trim())
                .slice(0, buttons)
                .map((b) => ({ type: 'quick_reply', quick_reply: { id: b.id.slice(0, L.buttonId), title: b.title.trim().slice(0, L.buttonTitle) } })),
            },
          };
        }),
      },
    },
  });
}

/** Botón de enlace (cta_url): texto de 1024, botón de 20 y nota de abajo de 60 (Meta). */
export const WHATSAPP_LINK = { body: 1024, button: 20, footer: 60 };

export async function sendWhatsAppLink(
  config: WhatsAppSendConfig,
  to: string,
  message: { body: string; url: string; button: string; footer?: string },
): Promise<SendResult> {
  checkRecipient(to);
  const body = message.body.trim();
  const button = message.button.trim().slice(0, WHATSAPP_LINK.button);
  if (!body) throw new WhatsAppSendError('El mensaje está vacío');
  if (body.length > WHATSAPP_LINK.body) throw new WhatsAppSendError('El mensaje supera el largo máximo');
  if (!button) throw new WhatsAppSendError('Falta el texto del botón');
  if (!isHttpUrl(message.url) || message.url.length > 2000) throw new WhatsAppSendError('Enlace inválido');
  const footer = message.footer?.trim().slice(0, WHATSAPP_LINK.footer);
  return sendMessage(config, to, {
    type: 'interactive',
    interactive: {
      type: 'cta_url',
      body: { text: body },
      ...(footer ? { footer: { text: footer } } : {}),
      action: { name: 'cta_url', parameters: { display_text: button, url: message.url } },
    },
  });
}

/**
 * Productos del catálogo de Meta (con carrito): uno solo va como "product"; de 2 a 30, como
 * "product_list" en secciones. El id de cada producto es el que tiene en el catálogo de Meta
 * (en este sistema, el código del producto). Meta descarta los que no encuentra y falla si no
 * encuentra ninguno. El largo de los títulos de sección no lo indica Meta: se usa 24, como en
 * las listas.
 */
export const WHATSAPP_PRODUCTS = { maxItems: 30, header: 60, body: 1024, footer: 60, sectionTitle: 24, maxSections: 10 };

export async function sendWhatsAppProducts(
  config: WhatsAppSendConfig,
  to: string,
  message: { catalogId: string; header: string; body: string; footer?: string; sections: { title: string; retailerIds: string[] }[] },
): Promise<SendResult> {
  checkRecipient(to);
  const L = WHATSAPP_PRODUCTS;
  if (!/^\d{1,30}$/.test(message.catalogId)) throw new WhatsAppSendError('Id del catálogo inválido');
  const body = message.body.trim();
  if (!body) throw new WhatsAppSendError('El mensaje está vacío');
  if (body.length > L.body) throw new WhatsAppSendError('El mensaje supera el largo máximo');
  const footer = message.footer?.trim().slice(0, L.footer);
  let left = L.maxItems;
  const seen = new Set<string>();
  const sections = message.sections.slice(0, L.maxSections).flatMap((s) => {
    const ids = s.retailerIds
      .map((r) => r.trim())
      .filter((r) => {
        if (!r || r.length > 100 || seen.has(r)) return false;
        seen.add(r);
        return true;
      })
      .slice(0, left);
    left -= ids.length;
    return ids.length ? [{ title: (s.title.trim() || 'Productos').slice(0, L.sectionTitle), product_items: ids.map((id) => ({ product_retailer_id: id })) }] : [];
  });
  const all = sections.flatMap((s) => s.product_items);
  if (!all.length) throw new WhatsAppSendError('No hay productos para mostrar');
  if (all.length === 1) {
    return sendMessage(config, to, {
      type: 'interactive',
      interactive: {
        type: 'product',
        body: { text: body },
        ...(footer ? { footer: { text: footer } } : {}),
        action: { catalog_id: message.catalogId, product_retailer_id: all[0]!.product_retailer_id },
      },
    });
  }
  return sendMessage(config, to, {
    type: 'interactive',
    interactive: {
      type: 'product_list',
      header: { type: 'text', text: message.header.trim().slice(0, L.header) || 'Productos' },
      body: { text: body },
      ...(footer ? { footer: { text: footer } } : {}),
      action: { catalog_id: message.catalogId, sections },
    },
  });
}

/**
 * Formulario de WhatsApp (Flow) ya publicado. `flow_message_version` "3" (Meta). El cliente lo
 * abre con el botón (30 caracteres, sin emojis) y al enviarlo llega un mensaje "nfm_reply" con
 * sus respuestas y el `flow_token`.
 */
export const WHATSAPP_FLOW_MESSAGE = { body: 1024, cta: 30, header: 60, footer: 60 };

export async function sendWhatsAppFlow(
  config: WhatsAppSendConfig,
  to: string,
  message: { flowId: string; body: string; cta: string; flowToken: string; screen: string; header?: string; footer?: string },
): Promise<SendResult> {
  checkRecipient(to);
  const L = WHATSAPP_FLOW_MESSAGE;
  if (!/^\d{1,30}$/.test(message.flowId)) throw new WhatsAppSendError('Id del formulario inválido');
  const body = message.body.trim();
  if (!body) throw new WhatsAppSendError('El mensaje está vacío');
  if (body.length > L.body) throw new WhatsAppSendError('El mensaje supera el largo máximo');
  // Meta pide el botón sin emojis.
  const cta = message.cta
    .replace(/\p{Extended_Pictographic}/gu, '')
    .trim()
    .slice(0, L.cta);
  if (!cta) throw new WhatsAppSendError('Falta el texto del botón');
  const header = message.header?.trim().slice(0, L.header);
  const footer = message.footer?.trim().slice(0, L.footer);
  return sendMessage(config, to, {
    type: 'interactive',
    interactive: {
      type: 'flow',
      ...(header ? { header: { type: 'text', text: header } } : {}),
      body: { text: body },
      ...(footer ? { footer: { text: footer } } : {}),
      action: {
        name: 'flow',
        parameters: {
          flow_message_version: '3',
          flow_id: message.flowId,
          flow_cta: cta,
          flow_token: message.flowToken.slice(0, 200),
          flow_action: 'navigate',
          flow_action_payload: { screen: message.screen },
        },
      },
    },
  });
}
