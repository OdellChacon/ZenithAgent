import type Anthropic from '@anthropic-ai/sdk';
import type { BetaMessageParam } from './llm.js';

export interface HistoryMessage {
  /** Id del mensaje; sirve para emparejarlo con su foto descargada. */
  id?: string;
  direction: 'in' | 'out';
  author: 'customer' | 'bot' | 'agent' | 'system';
  type: string;
  body: string | null;
  /** Nombre del documento que mandó el cliente, si lo trae. */
  fileName?: string | null;
  /** Si el negocio mandó un catálogo: su nombre (para que el bot no lo vuelva a mandar). */
  catalogTitle?: string | null;
  /** Mensaje que citó el cliente al responder ("¿y este en 60x60?" sobre una foto). */
  replyTo?: QuotedMessage | null;
  /** Reacción del cliente a este mensaje (❤️ a una foto del bot: le gustó ese producto). */
  customerReaction?: string | null;
  /** Instagram: el mensaje responde a una historia de la tienda, o es una mención en la del cliente. */
  story?: 'reply' | 'mention' | null;
}

export interface QuotedMessage {
  direction: 'in' | 'out';
  author: string;
  type: string;
  /** null si el mensaje citado se borró. */
  body: string | null;
  catalogTitle?: string | null;
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/**
 * Nota para el modelo sobre el mensaje que cita el cliente. Lo importante es la foto: el cliente
 * responde "¿y este?" a una de varias fotos, y sin la cita el bot no sabe cuál.
 */
export function describeQuote(q: QuotedMessage): string {
  const body = q.body?.trim() ? clip(q.body.trim().replace(/\s+/g, ' '), 300) : null;
  if (q.direction === 'out') {
    if (q.catalogTitle?.trim()) return `[El cliente responde citando el catálogo que le mandaron: «${clip(q.catalogTitle.trim(), 120)}».]`;
    if (q.type === 'image') return `[El cliente responde citando la foto que le mandaron${body ? ` de: ${body}` : ''}.]`;
    if (q.type === 'video' || q.type === 'document') return `[El cliente responde citando un archivo que le mandaron${body ? ` («${body}»)` : ''}.]`;
    if (q.type === 'template' || q.type === 'text') {
      return body ? `[El cliente responde citando este mensaje del negocio: «${body}»]` : '[El cliente responde citando un mensaje del negocio que ya no está.]';
    }
    return '[El cliente responde citando un mensaje del negocio.]';
  }
  if (q.type === 'image' || q.type === 'video') return `[El cliente responde citando ${q.type === 'image' ? 'una foto' : 'un video'} que él mismo mandó antes.]`;
  if (q.type === 'audio') return '[El cliente responde citando una nota de voz suya anterior.]';
  return body ? `[El cliente responde citando un mensaje suyo anterior: «${body}»]` : '[El cliente responde citando un mensaje suyo anterior.]';
}

/** Foto del cliente lista para el modelo (JPEG en base64). */
export interface ModelImage {
  mediaType: 'image/jpeg' | 'image/png';
  base64: string;
}

const MEDIA_LABEL: Record<string, string> = {
  image:
    '[El cliente envió una foto hace rato, que ya no tienes a la vista. Si la necesitas, pídale con naturalidad que se la vuelva a mandar.]',
  audio: '[El cliente envió una nota de voz que no se pudo transcribir. Pídale con amabilidad que la repita o que la escriba.]',
  video:
    '[El cliente envió un video que no se pudo ver. Si parece importante, pídale con naturalidad que cuente qué muestra o que mande una foto.]',
  document:
    '[El cliente envió un documento que no puedes abrir. Si parece una lista de materiales, un plano o una cotización, ofrécele que un asesor lo revise.]',
  sticker: '[El cliente envió un sticker.]',
};

const IMAGE_INTRO = '[El cliente envió esta foto:]';
const VIDEO_INTRO = '[El cliente envió un video; esta es una imagen tomada del video:]';
const DOCUMENT_IMAGE_INTRO = '[El cliente envió esta imagen como documento:]';

/** Tipos de mensaje del cliente que el modelo puede ver como imagen (el video, por un cuadro). */
export const VISUAL_TYPES: ReadonlySet<string> = new Set(['image', 'video', 'document']);

/** Cómo ve el modelo una foto que ya le mandó el negocio al cliente. */
export const PHOTO_SENT_PREFIX = '[Foto enviada al cliente: ';
export const CATALOG_SENT_PREFIX = '[Catálogo enviado al cliente: ';

/**
 * Texto para el modelo de lo que no es texto ni foto. La nota de voz va transcrita; de la
 * ubicación y las tarjetas de contacto solo pasan nombres y dirección: ni coordenadas ni
 * teléfonos de terceros, que el bot no necesita.
 */
function describeForModel(type: string, body: string | null): string | null {
  const text = body?.trim();
  if (type === 'story_mention') {
    return `[El cliente mencionó a la tienda en una historia suya de Instagram${text ? ` y escribió: ${text}` : ''}. Agradécele con naturalidad y ofrécele ayuda.]`;
  }
  if (type === 'audio' && text) return `[Nota de voz del cliente, transcrita automáticamente:] ${text}`;
  if (type === 'location') {
    const label = text?.replace(/\s*\(-?\d+(?:\.\d+)?, -?\d+(?:\.\d+)?\)\s*$/, '').replace(/^-?\d+(?:\.\d+)?, -?\d+(?:\.\d+)?$/, '');
    return `[El cliente compartió una ubicación${label ? `: ${label}` : ' (sin nombre ni dirección)'}.]`;
  }
  if (type === 'contacts') {
    const names = (text ?? '')
      .split('\n')
      .map((line) => line.replace(/:\s*[\d+][\d+,\s-]*$/, '').trim())
      .filter(Boolean);
    return `[El cliente compartió la tarjeta de contacto de: ${names.length ? names.join('; ') : 'una persona'}.]`;
  }
  return null;
}

type Block = Anthropic.Beta.BetaTextBlockParam | Anthropic.Beta.BetaImageBlockParam;

/**
 * Convierte el historial guardado en mensajes para el modelo. El texto del cliente va tal
 * cual (es dato, no instrucción); lo que escribió un asesor también cuenta como respuesta
 * del negocio. La conversación debe empezar por el cliente.
 *
 * `images` trae las fotos del cliente ya descargadas, por id de mensaje. Las que no están
 * (viejas o que no se pudieron bajar) quedan como una nota de texto.
 */
export function toModelMessages(
  history: HistoryMessage[],
  images?: ReadonlyMap<string, ModelImage>,
  opts: {
    /**
     * Nota interna que se agrega al final como turno del usuario. Sirve para pedirle algo al
     * modelo cuando el último mensaje es del negocio (por ejemplo, un seguimiento).
     */
    trailingNote?: string;
    /** Nota interna al principio de la conversación (hora de la tienda, nombre del cliente). */
    leadingNote?: string;
  } = {},
): BetaMessageParam[] {
  const turns: { role: 'user' | 'assistant'; blocks: Block[] }[] = [];
  for (const m of history) {
    if (m.author === 'system') continue;
    const role = m.direction === 'in' ? 'user' : 'assistant';
    const blocks: Block[] = [];
    if (m.direction === 'in' && m.replyTo) blocks.push({ type: 'text', text: describeQuote(m.replyTo) });
    if (m.direction === 'in' && m.story === 'reply') {
      blocks.push({ type: 'text', text: '[El cliente responde a una historia de la tienda en Instagram (no ves la historia).]' });
    }
    const described = m.direction === 'in' ? describeForModel(m.type, m.body) : null;
    if (described) {
      blocks.push({ type: 'text', text: described });
    } else if (m.direction === 'in' && m.type !== 'text') {
      const image = VISUAL_TYPES.has(m.type) && m.id ? images?.get(m.id) : undefined;
      if (image) {
        blocks.push({ type: 'text', text: m.type === 'video' ? VIDEO_INTRO : m.type === 'document' ? DOCUMENT_IMAGE_INTRO : IMAGE_INTRO });
        blocks.push({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.base64 } });
      } else {
        const label = MEDIA_LABEL[m.type] ?? '[Mensaje no compatible]';
        const name = m.type === 'document' && m.fileName?.trim() ? ` (archivo: ${m.fileName.trim().slice(0, 120)})` : '';
        blocks.push({ type: 'text', text: name ? label.replace(/\]$/, `${name}]`) : label });
      }
    }
    // La reacción va dentro de la marca (entre corchetes): si fuera texto suelto del negocio, el
    // modelo podría imitarla.
    const reacted = m.direction === 'out' && m.customerReaction ? ` — el cliente reaccionó con ${m.customerReaction}` : '';
    if (m.direction === 'out' && m.catalogTitle?.trim()) {
      blocks.push({ type: 'text', text: `${CATALOG_SENT_PREFIX}${m.catalogTitle.trim().slice(0, 120)}${reacted}]` });
      if (m.body?.trim()) blocks.push({ type: 'text', text: m.body.trim() });
    } else if (m.direction === 'out' && m.type === 'image') {
      // Las fotos que mandó el negocio llevan el nombre como pie. Si pasaran como texto suelto, el
      // modelo aprende a escribir el nombre solo en un mensaje: se marcan como foto.
      blocks.push({ type: 'text', text: `${PHOTO_SENT_PREFIX}${m.body?.trim() || 'producto'}${reacted}]` });
    } else if (!described && m.body?.trim()) blocks.push({ type: 'text', text: m.body.trim() });
    if (!blocks.length) continue;

    const last = turns[turns.length - 1];
    if (last && last.role === role) last.blocks.push(...blocks); // mensajes seguidos del mismo lado se unen
    else turns.push({ role, blocks });
  }
  if (opts.trailingNote) {
    const note: Block = { type: 'text', text: opts.trailingNote };
    const last = turns[turns.length - 1];
    if (last && last.role === 'user') last.blocks.push(note);
    else turns.push({ role: 'user', blocks: [note] });
  }
  while (turns.length && turns[0]!.role !== 'user') turns.shift();
  if (opts.leadingNote && turns.length) turns[0]!.blocks.unshift({ type: 'text', text: opts.leadingNote });
  // El bot responde al cliente: el historial siempre termina en un mensaje suyo.
  while (turns.length && turns[turns.length - 1]!.role !== 'user') turns.pop();

  return turns.map(({ role, blocks }) => {
    if (blocks.every((b) => b.type === 'text')) {
      return { role, content: blocks.map((b) => (b as Anthropic.Beta.BetaTextBlockParam).text).join('\n\n') };
    }
    return { role, content: blocks };
  });
}

/**
 * Fotos del cliente que el modelo debe ver en este turno: las que mandó después de la última
 * respuesta del negocio y, además, la última foto anterior si es reciente (el cliente suele
 * volver sobre ella: "¿y algo como la pared del fondo?"). Como máximo `max`.
 */
export function pendingCustomerImages(history: HistoryMessage[], max = 3, lookback = 12): HistoryMessage[] {
  const out: HistoryMessage[] = [];
  let i = history.length - 1;
  for (; i >= 0; i--) {
    const m = history[i]!;
    if (m.direction === 'out' && m.author !== 'system') break;
    if (m.direction === 'in' && VISUAL_TYPES.has(m.type) && m.id) out.unshift(m);
  }
  if (out.length < max) {
    for (let j = i; j >= Math.max(0, history.length - lookback); j--) {
      const m = history[j]!;
      if (m.direction === 'in' && VISUAL_TYPES.has(m.type) && m.id) {
        out.unshift(m);
        break;
      }
    }
  }
  return out.slice(-max);
}
