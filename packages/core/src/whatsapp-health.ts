/**
 * Señales de Meta sobre la salud de WhatsApp: calidad del número, límite de conversaciones por
 * día y estado de las plantillas. Textos en español para el panel y los correos.
 */

/** Instagram deja contestar un comentario por privado una sola vez y dentro de 7 días (Meta). */
export const COMMENT_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const COMMENT_REPLY_DEFAULT = '¡Hola! Vimos tu comentario y te escribimos por aquí para ayudarte mejor. ¿Qué estás buscando?';
/** Respuesta pública del bot debajo del comentario (si el negocio la activa). */
export const COMMENT_PUBLIC_REPLY_DEFAULT = '¡Gracias por tu comentario! Te escribimos por mensaje privado 😊';

/** Calidad del número según Meta (GET del número, campo quality_rating). */
export function qualityLabel(rating: string | null | undefined): string {
  switch (rating) {
    case 'GREEN':
      return 'Alta';
    case 'YELLOW':
      return 'Media';
    case 'RED':
      return 'Baja';
    case 'NA':
      return 'Todavía sin calcular';
    default:
      return 'Sin dato';
  }
}

/**
 * Límite de conversaciones por día (aviso phone_number_quality_update: TIER_250, TIER_2K…).
 * Un valor que no se reconoce se muestra tal cual.
 */
export function messagingLimitLabel(limit: string | null | undefined): string {
  if (!limit) return 'Sin dato';
  if (limit === 'TIER_UNLIMITED') return 'sin límite de conversaciones';
  if (limit === 'TIER_NOT_SET') return 'todavía sin definir';
  const m = /^TIER_(\d+)(K?)$/.exec(limit);
  if (!m) return limit;
  const n = Number(m[1]) * (m[2] ? 1000 : 1);
  return `hasta ${n.toLocaleString('es-VE')} conversaciones nuevas por día`;
}

/**
 * Estados de plantilla que impiden mandarla o la ponen en riesgo. Con estos, los seguimientos
 * con plantilla se frenan y el equipo recibe un aviso.
 */
export const TEMPLATE_PROBLEM_EVENTS: ReadonlySet<string> = new Set([
  'REJECTED',
  'PAUSED',
  'DISABLED',
  'FLAGGED',
  'ARCHIVED',
  'DELETED',
  'PENDING_DELETION',
  'LOCKED',
  'LIMIT_EXCEEDED',
]);

/** De estos estados, los que impiden enviar la plantilla (FLAGGED y LOCKED todavía dejan enviar). */
export const TEMPLATE_BLOCKING_EVENTS: ReadonlySet<string> = new Set(['REJECTED', 'PAUSED', 'DISABLED', 'ARCHIVED', 'DELETED', 'PENDING_DELETION']);

const TEMPLATE_EVENTS: Record<string, string> = {
  APPROVED: 'Aprobada',
  PENDING: 'En revisión',
  REJECTED: 'Rechazada',
  PAUSED: 'Pausada por WhatsApp',
  DISABLED: 'Desactivada por WhatsApp',
  FLAGGED: 'Con advertencia de WhatsApp',
  ARCHIVED: 'Archivada por falta de uso',
  UNARCHIVED: 'Activa otra vez',
  DELETED: 'Borrada',
  PENDING_DELETION: 'Borrada',
  IN_APPEAL: 'En revisión (apelación)',
  LOCKED: 'No se puede modificar',
  REINSTATED: 'Activa otra vez',
  LIMIT_EXCEEDED: 'La cuenta llegó al máximo de plantillas',
};

export function templateEventLabel(event: string): string {
  return TEMPLATE_EVENTS[event] ?? event;
}

/**
 * Qué hizo WhatsApp con la plantilla, en una frase para alguien sin conocimientos técnicos
 * ("WhatsApp lo pausó"). Va después del nombre: "El mensaje de seguimiento … {frase}".
 */
const TEMPLATE_EVENT_SENTENCES: Record<string, string> = {
  REJECTED: 'WhatsApp no lo aprobó',
  PAUSED: 'WhatsApp lo pausó porque varios clientes lo bloquearon o reportaron',
  DISABLED: 'WhatsApp lo desactivó porque muchos clientes lo bloquearon o reportaron',
  FLAGGED: 'WhatsApp avisó que varios clientes lo están bloqueando o reportando',
  ARCHIVED: 'WhatsApp lo archivó porque llevaba tiempo sin usarse',
  DELETED: 'se borró de la cuenta de WhatsApp',
  PENDING_DELETION: 'se borró de la cuenta de WhatsApp',
  LOCKED: 'WhatsApp no deja modificarlo por ahora',
  LIMIT_EXCEEDED: 'la cuenta de WhatsApp llegó al máximo de mensajes predefinidos',
};

export function templateEventSentence(event: string): string {
  return TEMPLATE_EVENT_SENTENCES[event] ?? `WhatsApp cambió su estado (${templateEventLabel(event).toLowerCase()})`;
}

/** Para usar a mitad de frase: "quedó pausada por Meta" (solo la primera letra en minúscula). */
export function lowerFirst(s: string): string {
  return s ? s.charAt(0).toLowerCase() + s.slice(1) : s;
}

const TEMPLATE_REASONS: Record<string, string> = {
  ABUSIVE_CONTENT: 'WhatsApp consideró que el texto puede resultar ofensivo',
  CATEGORY_NOT_AVAILABLE: 'el tipo de mensaje elegido no está disponible en el país',
  INCORRECT_CATEGORY: 'se registró con un tipo de mensaje que no corresponde',
  INVALID_FORMAT: 'el texto tiene un error de formato',
  PROMOTIONAL: 'WhatsApp lo consideró publicidad',
  SCAM: 'WhatsApp lo confundió con un posible engaño',
  TAG_CONTENT_MISMATCH: 'el texto no coincide con el tipo de mensaje registrado',
};

/** Motivo de Meta en palabras; null si no trae uno útil (NONE). */
export function templateReasonLabel(reason: string | null | undefined): string | null {
  if (!reason || reason === 'NONE') return null;
  return TEMPLATE_REASONS[reason] ?? reason;
}
