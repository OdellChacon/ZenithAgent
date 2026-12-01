import type { SendFailure, SendResult } from '@zenith/channel-whatsapp';

/**
 * Envío por TikTok Business Messaging API v1.3 (documentación oficial revisada el 01/12/2026):
 *   POST {base}/open_api/v1.3/business/message/send/          (cabecera Access-Token)
 *   POST {base}/open_api/v1.3/business/message/media/upload/  (multipart; solo IMAGE, JPG/PNG, 3 MB)
 *   POST {base}/open_api/v1.3/business/message/media/download/ → download_url (24 h; pedir con x-user)
 * Reglas: solo se contesta a quien escribió primero; hasta 10 mensajes en las 48 h siguientes a
 * cada mensaje del cliente; un mensaje no puede llevar texto y foto juntos; texto de hasta 6000
 * caracteres; tarjeta de preguntas (QA_BUTTON_CARD) con título de hasta 40 caracteres y 1 a 3
 * botones de hasta 20; el media_id de una foto subida sirve 30 días. Las fotos solo funcionan si
 * el país del negocio y el del cliente las permiten.
 * Respuesta: { code, message, request_id, data }; code 0 = bien. Códigos: 40100 = demasiadas
 * solicitudes, 40105 = token inválido, 51065 = error del sistema (reintentar), 40064 = bloqueado
 * por las reglas de mensajes directos, 40001 = sin permiso.
 */
export const TIKTOK_MAX_TEXT_CHARS = 6000;
export const TIKTOK_MAX_IMAGE_BYTES = 3 * 1024 * 1024;
export const TIKTOK_CARD = { title: 40, buttons: 3, buttonTitle: 20 };

const RETRYABLE_CODES = new Set([40100, 51065]);
const AUTH_CODES = new Set([40105]);

export interface TikTokSendConfig {
  /** Cuenta del negocio (open_id del token). */
  businessId: string;
  accessToken: string;
  /** https://business-api.tiktok.com (o el simulador en local). */
  apiBaseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export class TikTokSendError extends Error {
  override name = 'TikTokSendError';
}

export function tiktokUrl(apiBaseUrl: string | undefined, path: string): string {
  const base = new URL(apiBaseUrl ?? 'https://business-api.tiktok.com');
  if (base.protocol !== 'https:' && base.hostname !== 'localhost' && base.hostname !== '127.0.0.1') {
    throw new TikTokSendError('La URL de la API de TikTok debe usar https');
  }
  return new URL(`/open_api/v1.3/${path}`, base).toString();
}

type Reply = { code?: number; message?: string; data?: Record<string, unknown> } | null;

async function call(config: TikTokSendConfig, path: string, body: Record<string, unknown> | FormData): Promise<{ ok: true; data: Record<string, unknown> } | SendFailure> {
  let res: Response;
  try {
    res = await (config.fetch ?? fetch)(tiktokUrl(config.apiBaseUrl, path), {
      method: 'POST',
      headers: { 'Access-Token': config.accessToken, ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }) },
      body: body instanceof FormData ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(config.timeoutMs ?? 15_000),
    });
  } catch (err) {
    return { ok: false, retryable: true, httpStatus: null, message: `Error de red: ${(err as Error).message}` };
  }
  const data = (await res.json().catch(() => null)) as Reply;
  if (res.ok && data?.code === 0) return { ok: true, data: data.data ?? {} };
  const code = data?.code;
  const authError = res.status === 401 || (code !== undefined && AUTH_CODES.has(code));
  const retryable = !authError && (res.status === 429 || res.status >= 500 || (code !== undefined && RETRYABLE_CODES.has(code)));
  return {
    ok: false,
    retryable,
    httpStatus: res.status,
    ...(code !== undefined ? { errorCode: code } : {}),
    ...(authError ? { authError: true as const } : {}),
    message: code === 40064 ? 'TikTok bloqueó el mensaje por sus reglas de mensajes directos' : (data?.message ?? `Respuesta inesperada de TikTok (HTTP ${res.status})`),
  };
}

function checkConversation(id: string) {
  if (!/^[\w:.=+/-]{1,200}$/.test(id)) throw new TikTokSendError('Conversación de TikTok inválida');
}

async function send(config: TikTokSendConfig, conversationId: string, message: Record<string, unknown>): Promise<SendResult> {
  checkConversation(conversationId);
  const res = await call(config, 'business/message/send/', { business_id: config.businessId, recipient_type: 'CONVERSATION', recipient: conversationId, ...message });
  if (!res.ok) return res;
  const id = (res.data.message as { message_id?: string } | undefined)?.message_id;
  return id ? { ok: true, externalMessageId: id } : { ok: false, retryable: false, httpStatus: 200, message: 'TikTok no devolvió el id del mensaje' };
}

/** Texto. Si pasa el límite se corta (TikTok cuenta mensajes: no conviene partirlo en varios). */
export function sendTikTokText(config: TikTokSendConfig, conversationId: string, text: string, replyTo?: string): Promise<SendResult> {
  const body = text.trim();
  if (!body) throw new TikTokSendError('El mensaje está vacío');
  return send(config, conversationId, {
    message_type: 'TEXT',
    text: { body: body.slice(0, TIKTOK_MAX_TEXT_CHARS) },
    ...(replyTo ? { referenced_message_info: { referenced_message_id: replyTo } } : {}),
  });
}

export function sendTikTokImage(config: TikTokSendConfig, conversationId: string, mediaId: string): Promise<SendResult> {
  if (!mediaId) throw new TikTokSendError('Falta el id de la foto');
  return send(config, conversationId, { message_type: 'IMAGE', image: { media_id: mediaId } });
}

/**
 * Pregunta con botones (QA_BUTTON_CARD): al tocar uno, al chat llega ese texto como si lo
 * hubiera escrito el cliente. Hasta 3 botones; si hay más opciones, se usan las 3 primeras.
 */
export function sendTikTokOptions(config: TikTokSendConfig, conversationId: string, question: string, options: string[]): Promise<SendResult> {
  const buttons = options
    .map((o) => o.trim())
    .filter(Boolean)
    .slice(0, TIKTOK_CARD.buttons)
    .map((title, i) => ({ type: 'REPLY', title: title.slice(0, TIKTOK_CARD.buttonTitle), id: `opcion-${i + 1}` }));
  if (!buttons.length) throw new TikTokSendError('Faltan las opciones');
  return send(config, conversationId, {
    message_type: 'TEMPLATE',
    template: { type: 'QA_BUTTON_CARD', title: (question.trim() || 'Elige una opción').slice(0, TIKTOK_CARD.title), buttons },
  });
}

/**
 * Respuesta por mensaje directo a un comentario con intención de compra (Comment-to-Message).
 * TikTok solo lo permite en EE. UU., Vietnam, Indonesia y Tailandia, a comentarios de primer
 * nivel de menos de 48 h, una sola vez y si no hubo mensajes con esa persona en 24 h.
 */
export async function sendTikTokCommentReply(config: TikTokSendConfig, commentId: string, text: string): Promise<SendResult> {
  if (!/^[\w-]{1,100}$/.test(commentId)) throw new TikTokSendError('Id de comentario inválido');
  const body = text.trim();
  if (!body) throw new TikTokSendError('El mensaje está vacío');
  const res = await call(config, 'business/message/send/', {
    business_id: config.businessId,
    direct_reply: { reply_type: 'COMMENT_REPLY', comment_reply: { comment_id: commentId } },
    message_type: 'TEXT',
    text: { body: body.slice(0, TIKTOK_MAX_TEXT_CHARS) },
  });
  if (!res.ok) return res;
  const id = (res.data.message as { message_id?: string } | undefined)?.message_id;
  return id ? { ok: true, externalMessageId: id } : { ok: false, retryable: false, httpStatus: 200, message: 'TikTok no devolvió el id del mensaje' };
}

/** "Escribiendo…" o "visto". Si falla no pasa nada. */
export async function sendTikTokSenderAction(config: TikTokSendConfig, conversationId: string, action: 'TYPING' | 'MARK_READ'): Promise<boolean> {
  checkConversation(conversationId);
  const res = await call(config, 'business/message/send/', {
    business_id: config.businessId,
    recipient_type: 'CONVERSATION',
    recipient: conversationId,
    message_type: 'SENDER_ACTION',
    sender_action: action,
  });
  return res.ok;
}

/** Sube una foto (JPG o PNG, hasta 3 MB) y devuelve su media_id (sirve 30 días). */
export async function uploadTikTokImage(config: TikTokSendConfig, data: Buffer, mimeType: string, filename: string): Promise<{ ok: true; mediaId: string } | SendFailure> {
  if (mimeType !== 'image/jpeg' && mimeType !== 'image/png') {
    return { ok: false, retryable: false, httpStatus: null, message: 'TikTok solo acepta fotos JPG o PNG' };
  }
  if (!data.length) throw new TikTokSendError('La foto está vacía');
  if (data.length > TIKTOK_MAX_IMAGE_BYTES) return { ok: false, retryable: false, httpStatus: null, message: 'La foto supera los 3 MB que acepta TikTok' };
  const form = new FormData();
  form.append('business_id', config.businessId);
  form.append('media_type', 'IMAGE');
  form.append('file', new Blob([new Uint8Array(data)], { type: mimeType }), filename);
  const res = await call(config, 'business/message/media/upload/', form);
  if (!res.ok) return res;
  const id = res.data.media_id;
  return typeof id === 'string' && id ? { ok: true, mediaId: id } : { ok: false, retryable: false, httpStatus: 200, message: 'TikTok no devolvió el id de la foto' };
}

/**
 * Baja una foto o video que mandó el cliente: primero se pide la url (vale 24 h) y después el
 * archivo, con el token en la cabecera x-user.
 */
export async function downloadTikTokMedia(
  config: TikTokSendConfig,
  ref: { conversationId: string; messageId: string; mediaId: string; type: 'image' | 'video' },
  maxBytes = 25 * 1024 * 1024,
): Promise<{ data: Buffer; mimeType: string }> {
  checkConversation(ref.conversationId);
  const res = await call(config, 'business/message/media/download/', {
    business_id: config.businessId,
    conversation_id: ref.conversationId,
    message_id: ref.messageId,
    media_id: ref.mediaId,
    media_type: ref.type === 'video' ? 'VIDEO' : 'IMAGE',
  });
  if (!res.ok) throw new TikTokSendError(res.message);
  const url = res.data.download_url;
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new TikTokSendError('TikTok no devolvió la url del archivo');
  const file = await (config.fetch ?? fetch)(url, { headers: { 'x-user': config.accessToken }, signal: AbortSignal.timeout(config.timeoutMs ?? 30_000) });
  if (!file.ok) throw new TikTokSendError(`No se pudo bajar el archivo de TikTok (HTTP ${file.status})`);
  const length = Number(file.headers.get('content-length') ?? 0);
  if (length > maxBytes) throw new TikTokSendError('El archivo es demasiado grande');
  const data = Buffer.from(await file.arrayBuffer());
  if (data.length > maxBytes) throw new TikTokSendError('El archivo es demasiado grande');
  const mimeType = (file.headers.get('content-type') ?? (ref.type === 'video' ? 'video/mp4' : 'image/jpeg')).split(';')[0]!.trim();
  return { data, mimeType };
}
