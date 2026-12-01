import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import { z } from 'zod';
import { signMetaPayload } from '@zenith/channel-whatsapp';

/**
 * Simulador local del bot. Hace dos papeles:
 * 1. Cliente: arma un webhook de WhatsApp, Messenger o Instagram como lo haría Meta, lo firma y
 *    lo manda al gateway.
 * 2. Meta: recibe los envíos del worker (apuntando META_GRAPH_BASE_URL aquí) por la Cloud API
 *    de WhatsApp o por la Send API de la página, y se los muestra al navegador por SSE. También
 *    devuelve los estados "entregado" y "leído".
 * Todo el resto del sistema (gateway, colas, worker, BD, ventanas de mensajería) es el real.
 */
export type SimChannel = 'whatsapp' | 'messenger' | 'instagram';
export interface SimulatorDeps {
  gatewayUrl: string;
  metaAppSecret: string;
  phoneNumberId: string;
  /** Página de Facebook simulada (Messenger) y cuenta de Instagram vinculada. */
  pageId?: string;
  instagramId?: string;
  fetch?: typeof fetch;
  /**
   * Archivo donde se recuerdan los clientes de Messenger e Instagram entre reinicios (con
   * tsx watch el simulador se reinicia a cada cambio). null: solo en memoria (pruebas).
   */
  metaUsersFile?: string | null;
  /** Retardo de los estados simulados; 0 en pruebas. */
  statusDelayMs?: number;
  /**
   * Plantillas "aprobadas" en esta cuenta simulada. Como Meta, el simulador guarda el texto y
   * los botones; el worker solo manda el nombre y los parámetros.
   */
  templates?: Record<string, SimTemplate>;
}

export interface SimTemplate {
  language: string;
  /** MARKETING o UTILITY, como la clasifica Meta. */
  category?: string;
  /** Encabezado: texto fijo o foto (la foto se elige al enviarla). */
  header?: { format: 'TEXT' | 'IMAGE'; text?: string };
  body: string;
  footer?: string;
  buttons?: string[];
}

/** Lo que acepta el simulador al crear una plantilla (con los límites de Meta). */
const createTemplateSchema = z.object({
  name: z.string().regex(/^[a-z0-9_]{1,512}$/, 'nombre'),
  language: z.string().min(2).max(20),
  category: z.enum(['MARKETING', 'UTILITY']),
  components: z
    .array(
      z.object({
        type: z.enum(['HEADER', 'BODY', 'FOOTER', 'BUTTONS']),
        format: z.enum(['TEXT', 'IMAGE']).optional(),
        text: z.string().max(1024).optional(),
        example: z.object({ header_handle: z.array(z.string()).optional(), body_text: z.array(z.array(z.string())).optional() }).passthrough().optional(),
        buttons: z.array(z.object({ type: z.literal('QUICK_REPLY'), text: z.string().min(1).max(25) })).max(10).optional(),
      }),
    )
    .min(1),
});

export interface BotMessage {
  id: string;
  to: string;
  /** Texto, o pie de foto si es una imagen. */
  text: string;
  /** Ruta para ver la imagen en el navegador, si el mensaje es una foto. */
  image?: string;
  /** Botones de respuesta rápida, si el mensaje es una plantilla que los tiene. */
  buttons?: string[];
  /** Video o documento que mandó un asesor desde el panel. */
  file?: { url: string; name: string; kind: 'video' | 'document'; mime?: string; size?: number };
  /** Canal por el que salió. */
  channel?: SimChannel;
  at: string;
}

export const SIM_PAGE_ID = '100000000000777';
export const SIM_INSTAGRAM_ID = '17841400000000777';
const channelSchema = z.enum(['whatsapp', 'messenger', 'instagram']).default('whatsapp');

const customerSchema = z.object({
  from: z.string().regex(/^\d{8,15}$/, 'Número inválido'),
  name: z.string().trim().min(1).max(60),
  caption: z.string().trim().max(1024).optional(),
  channel: channelSchema,
});

const sendSchema = z.object({
  from: z.string().regex(/^\d{8,15}$/, 'Número inválido'),
  name: z.string().trim().min(1).max(60),
  text: z.string().trim().min(1).max(4096),
  button: z.boolean().optional(),
  /** Id del mensaje del negocio que el cliente cita al responder (como "Responder" en WhatsApp). */
  replyTo: z.string().trim().min(1).max(200).optional(),
  /** Instagram: el texto responde a una historia de la tienda, o es una mención en la del cliente. */
  story: z.enum(['reply', 'mention']).optional(),
  /** El cliente tocó una pregunta al abrir el chat (el texto es la pregunta). */
  iceBreaker: z.boolean().optional(),
  channel: channelSchema,
});

/** Imagen de una historia simulada (para el enlace "Ver historia" del panel). */
const STORY_URL = 'https://lookaside.fbsbx.com/ig_messaging_cdn/historia-simulada.jpg';

const reactSchema = z.object({
  from: z.string().regex(/^\d{8,15}$/, 'Número inválido'),
  name: z.string().trim().min(1).max(60),
  messageId: z.string().trim().min(1).max(200),
  /** Sin emoji: el cliente quita su reacción. */
  emoji: z.string().trim().min(1).max(16).optional(),
  channel: channelSchema,
});

const metaEventSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('template'),
    wabaId: z.string().regex(/^\d{1,30}$/),
    name: z.string().min(1).max(512),
    language: z.string().min(1).max(20).default('es'),
    event: z.string().regex(/^[A-Z_]{3,40}$/),
    reason: z.string().regex(/^[A-Z_]{2,40}$/).optional(),
  }),
  z.object({ kind: z.literal('limit'), wabaId: z.string().regex(/^\d{1,30}$/), limit: z.string().regex(/^TIER_[A-Z0-9_]{1,20}$/) }),
  z.object({ kind: z.literal('quality'), rating: z.enum(['GREEN', 'YELLOW', 'RED', 'NA']) }),
]);

const readSchema = z.object({
  messaging_product: z.literal('whatsapp'),
  status: z.literal('read'),
  message_id: z.string().min(1),
  typing_indicator: z.object({ type: z.literal('text') }).optional(),
});

const graphBodySchema = z.discriminatedUnion('type', [
  z.object({ messaging_product: z.literal('whatsapp'), to: z.string().min(1), type: z.literal('text'), text: z.object({ body: z.string() }) }),
  z.object({
    messaging_product: z.literal('whatsapp'),
    to: z.string().min(1),
    type: z.literal('image'),
    image: z.object({ id: z.string().min(1), caption: z.string().optional() }),
  }),
  z.object({
    messaging_product: z.literal('whatsapp'),
    to: z.string().min(1),
    type: z.literal('video'),
    video: z.object({ id: z.string().min(1), caption: z.string().optional() }),
  }),
  z.object({
    messaging_product: z.literal('whatsapp'),
    to: z.string().min(1),
    type: z.literal('document'),
    document: z.object({ id: z.string().min(1), caption: z.string().optional(), filename: z.string().optional() }),
  }),
  z.object({
    messaging_product: z.literal('whatsapp'),
    to: z.string().min(1),
    type: z.literal('template'),
    template: z.object({
      name: z.string().min(1),
      language: z.object({ code: z.string().min(1) }),
      components: z
        .array(
          z.object({
            type: z.string(),
            parameters: z
              .array(
                z.union([
                  z.object({ type: z.literal('text'), text: z.string() }),
                  z.object({ type: z.literal('image'), image: z.object({ id: z.string().min(1) }) }),
                ]),
              )
              .optional(),
          }),
        )
        .optional(),
    }),
  }),
  // Botones (hasta 3) o lista (hasta 10 opciones), con los límites de Meta.
  z.object({
    messaging_product: z.literal('whatsapp'),
    to: z.string().min(1),
    type: z.literal('interactive'),
    interactive: z.discriminatedUnion('type', [
      z.object({
        type: z.literal('button'),
        body: z.object({ text: z.string().min(1).max(1024) }),
        action: z.object({ buttons: z.array(z.object({ type: z.literal('reply'), reply: z.object({ id: z.string().min(1).max(256), title: z.string().min(1).max(20) }) })).min(1).max(3) }),
      }),
      z.object({
        type: z.literal('list'),
        body: z.object({ text: z.string().min(1).max(4096) }),
        action: z.object({
          button: z.string().min(1).max(20),
          sections: z
            .array(z.object({ title: z.string().max(24).optional(), rows: z.array(z.object({ id: z.string().min(1).max(200), title: z.string().min(1).max(24), description: z.string().max(72).optional() })) }))
            .min(1)
            .max(10),
        }),
      }),
    ]),
  }),
]);

/** Arma el texto de una plantilla como lo vería el cliente. null si los parámetros no calzan. */
export function renderSimTemplate(template: SimTemplate, params: string[]): string | null {
  const needed = new Set([...template.body.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1])));
  if (needed.size !== params.length || params.some((p) => !p.trim())) return null;
  return template.body.replace(/\{\{(\d+)\}\}/g, (_w, n: string) => params[Number(n) - 1]!);
}

/** Fotos del cliente: como Meta, JPEG o PNG de hasta 5 MB. */
const MEDIA_TYPES = new Set(['image/jpeg', 'image/png']);
/** Lo que puede subir el worker (fotos del catálogo y archivos de los asesores). */
const UPLOAD_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'video/mp4',
  'video/3gpp',
  'application/pdf',
  'text/plain',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);
/** Notas de voz que acepta el simulador (WhatsApp las manda en ogg/opus). */
const AUDIO_TYPES = new Set(['audio/ogg', 'audio/mpeg', 'audio/webm']);

/**
 * Chrome graba las notas de voz en webm/opus; WhatsApp las manda en ogg/opus. El simulador
 * cambia el contenedor (sin recodificar) para que el negocio reciba lo mismo que con Meta.
 */
function webmToOgg(data: Buffer, ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg'): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(ffmpegPath, ['-loglevel', 'error', '-i', 'pipe:0', '-c:a', 'copy', '-f', 'ogg', 'pipe:1'], { windowsHide: true });
    } catch {
      return resolve(null);
    }
    const out: Buffer[] = [];
    const timer = setTimeout(() => proc.kill('SIGKILL'), 15_000);
    proc.stdout.on('data', (c: Buffer) => out.push(c));
    proc.on('error', () => resolve(null));
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 && out.length ? Buffer.concat(out) : null);
    });
    proc.stdin.on('error', () => undefined);
    proc.stdin.end(data);
  });
}

const sharedSchema = z
  .object({
    from: z.string().regex(/^\d{8,15}$/, 'Número inválido'),
    name: z.string().trim().min(1).max(60),
    location: z
      .object({
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
        name: z.string().trim().max(200).optional(),
        address: z.string().trim().max(300).optional(),
      })
      .optional(),
    contact: z.object({ name: z.string().trim().min(1).max(120), phone: z.string().trim().min(6).max(30) }).optional(),
  })
  .refine((v) => Boolean(v.location) !== Boolean(v.contact), 'Manda una ubicación o un contacto');
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;

const UI_PATH = new URL('../public/index.html', import.meta.url);

export function buildSimulator(deps: SimulatorDeps): FastifyInstance & { botMessages: BotMessage[] } {
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 });
  void app.register(multipart, { limits: { fileSize: MAX_MEDIA_BYTES, files: 1, fields: 5, fieldSize: 2048 } });
  const media = new Map<string, { mime: string; data: Buffer }>();
  const doFetch = deps.fetch ?? fetch;
  const bus = new EventEmitter();
  bus.setMaxListeners(100);
  const botMessages: BotMessage[] = [];
  const pageId = deps.pageId ?? SIM_PAGE_ID;
  const instagramId = deps.instagramId ?? SIM_INSTAGRAM_ID;
  /** Clientes de Messenger e Instagram (PSID o IGSID → canal y nombre), para estados y perfil. */
  const metaUsersFile = deps.metaUsersFile === undefined ? path.join(tmpdir(), 'zenith-simulador-clientes-meta.json') : deps.metaUsersFile;
  const metaUsers = new Map<string, { channel: 'messenger' | 'instagram'; name: string }>();
  if (metaUsersFile) {
    try {
      for (const [id, u] of Object.entries(JSON.parse(readFileSync(metaUsersFile, 'utf8')) as Record<string, { channel: 'messenger' | 'instagram'; name: string }>)) {
        metaUsers.set(id, u);
      }
    } catch {
      /* primera vez o archivo dañado: se empieza vacío */
    }
  }
  const rememberMetaUser = (id: string, u: { channel: 'messenger' | 'instagram'; name: string }) => {
    metaUsers.set(id, u);
    if (!metaUsersFile) return;
    try {
      writeFileSync(metaUsersFile, JSON.stringify(Object.fromEntries(metaUsers)));
    } catch {
      /* si no se puede guardar, sigue en memoria */
    }
  };
  const uploads = new Map<string, { mime: string; name: string; size?: number }>();
  /** Tipo y peso del archivo subido, para que el teléfono lo muestre como WhatsApp ("PDF · 5,1 MB"). */
  const fileInfo = (id: string) => {
    const u = uploads.get(id);
    return { ...(u?.mime ? { mime: u.mime } : {}), ...(u?.size ? { size: u.size } : {}) };
  };
  /** Mensajes que mandó cada cliente (wamid → número), para aceptar el "leído" como Meta. */
  const inbound = new Map<string, string>();
  let seq = 0;
  /**
   * Clientes que usan nombre de usuario y ocultan su número (teléfono → usuario). Como en
   * WhatsApp, el negocio los ve por su id de usuario ("VE.…") y les responde con `recipient`.
   */
  const usernames = new Map<string, string>();
  /** Id de usuario de WhatsApp de un número simulado (fijo para cada número). */
  const waUserId = (phone: string) => `VE.${createHash('sha256').update(`sim-user:${phone}`).digest('hex').slice(0, 20)}`;
  /** Número al que corresponde un id de usuario (para mostrar la respuesta en su teléfono). */
  const phoneOfUser = (userId: string) => [...knownPhones].find((p) => waUserId(p) === userId);
  const knownPhones = new Set<string>();
  /** Plantillas de la cuenta: las de la configuración y las que se crean por la API. */
  const templates: Record<string, SimTemplate & { status?: string }> = { ...(deps.templates ?? {}) };
  /** Calidad del número simulado (la cambia /api/sim/meta-event). */
  let quality: 'GREEN' | 'YELLOW' | 'RED' | 'NA' = 'GREEN';

  async function postWebhook(payload: unknown, channel: SimChannel = 'whatsapp'): Promise<number> {
    const raw = JSON.stringify(payload);
    const res = await doFetch(new URL(`/webhooks/meta/${channel}`, deps.gatewayUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': signMetaPayload(raw, deps.metaAppSecret) },
      body: raw,
    });
    return res.status;
  }

  const envelope = (value: Record<string, unknown>, field = 'messages') => ({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'SIMULADOR',
        changes: [
          {
            field,
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: 'simulador', phone_number_id: deps.phoneNumberId },
              ...value,
            },
          },
        ],
      },
    ],
  });

  // Sin caché: así el navegador siempre carga la última versión de la página del simulador.
  app.get('/', async (_req, reply) =>
    reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').send(await readFile(UI_PATH, 'utf8')),
  );

  // ---------------------------------------------------------------- papel de cliente

  /** Texto del cliente, o el toque de un botón de plantilla (button: true), como los manda Meta. */
  app.post('/api/send', async (req, reply) => {
    const parsed = sendSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: { code: 'invalid_input', message: parsed.error.issues[0]?.message ?? 'Datos inválidos' } });
    }
    const { from, name, text, button, replyTo, channel, story, iceBreaker } = parsed.data;
    const id = channel === 'whatsapp' ? `wamid.SIM${Date.now()}${++seq}` : `m_SIM${Date.now()}${++seq}`;
    inbound.set(id, from);
    if (channel !== 'whatsapp') {
      // Pregunta al abrir el chat: llega como postback con la pregunta y su payload.
      if (iceBreaker) {
        const payload = (iceBreakers.get(channel === 'instagram' ? 'instagram' : 'messenger') ?? []).find((i) => i.question === text)?.payload ?? text;
        return sendCustomerWebhook(reply, from, name, id, { postback: { title: text, payload, mid: id } }, channel);
      }
      // Instagram: respuesta a una historia de la tienda o mención en la historia del cliente.
      if (story === 'reply') {
        return sendCustomerWebhook(reply, from, name, id, { text, reply_to: { story: { url: `${STORY_URL}?h=${seq}`, id: `story-${seq}` } } }, channel);
      }
      if (story === 'mention') {
        return sendCustomerWebhook(reply, from, name, id, { attachments: [{ type: 'story_mention', payload: { url: `${STORY_URL}?m=${seq}` } }] }, channel);
      }
      const message = replyTo ? { text, reply_to: { mid: replyTo } } : { text };
      return sendCustomerWebhook(reply, from, name, id, button ? { postback: { title: text, payload: text, mid: id } } : message, channel);
    }
    const content = button
      ? { type: 'button', button: { text, payload: text } }
      : { type: 'text', text: { body: text }, ...(replyTo ? { context: { from: deps.phoneNumberId, id: replyTo } } : {}) };
    return sendCustomerWebhook(reply, from, name, id, content);
  });

  /**
   * Nota de voz del cliente (multipart: from y name antes del archivo ogg/opus o mp3). Como Meta,
   * el webhook solo lleva el id y el worker la baja por la Graph API.
   */
  app.post('/api/send-audio', async (req, reply) => {
    const bad = (message: string) => reply.code(400).send({ error: { code: 'invalid_input', message } });
    let file;
    try {
      file = await req.file();
    } catch {
      return bad('Se espera multipart/form-data');
    }
    if (!file) return bad('Falta el audio');
    let data: Buffer;
    try {
      data = await file.toBuffer();
    } catch {
      return bad('El audio supera los 5 MB');
    }
    let mime = file.mimetype.split(';')[0]!.trim();
    if (!AUDIO_TYPES.has(mime)) return bad('Solo audio ogg, webm o mp3');
    if (mime === 'audio/webm') {
      const ogg = await webmToOgg(data);
      if (!ogg) return bad('No se pudo convertir la nota de voz (¿está instalado ffmpeg?)');
      data = ogg;
      mime = 'audio/ogg';
    }
    const field = (name: string) => {
      const f = file.fields[name];
      const one = Array.isArray(f) ? f[0] : f;
      return one && 'value' in one && typeof one.value === 'string' ? one.value : undefined;
    };
    const parsed = customerSchema.safeParse({ from: field('from'), name: field('name'), channel: field('channel') });
    if (!parsed.success) return bad(parsed.error.issues[0]?.message ?? 'Datos inválidos');
    const { from, name, channel } = parsed.data;
    const mediaId = `${Date.now()}${++seq}`;
    media.set(mediaId, { mime, data });
    const id = channel === 'whatsapp' ? `wamid.SIM${Date.now()}${++seq}` : `m_SIM${Date.now()}${++seq}`;
    inbound.set(id, from);
    if (channel !== 'whatsapp') {
      // Messenger e Instagram mandan la url del archivo en su CDN, no un id.
      return sendCustomerWebhook(reply, from, name, id, { attachments: [{ type: 'audio', payload: { url: mediaUrl(req, mediaId) } }] }, channel);
    }
    return sendCustomerWebhook(reply, from, name, id, {
      type: 'audio',
      audio: { id: mediaId, mime_type: mime === 'audio/ogg' ? 'audio/ogg; codecs=opus' : mime, voice: true },
    });
  });

  /** Ubicación o tarjeta de contacto del cliente, con la forma de Meta. */
  app.post('/api/send-shared', async (req, reply) => {
    const parsed = sharedSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: { code: 'invalid_input', message: parsed.error.issues[0]?.message ?? 'Datos inválidos' } });
    }
    const { from, name, location, contact } = parsed.data;
    const id = `wamid.SIM${Date.now()}${++seq}`;
    inbound.set(id, from);
    const content = location
      ? { type: 'location', location }
      : { type: 'contacts', contacts: [{ name: { formatted_name: contact!.name, first_name: contact!.name.split(' ')[0] }, phones: [{ phone: contact!.phone, wa_id: contact!.phone.replace(/\D/g, ''), type: 'CELL' }] }] };
    return sendCustomerWebhook(reply, from, name, id, content);
  });

  /** Url pública de un archivo del simulador (Messenger e Instagram mandan urls, no ids). */
  const mediaUrl = (req: import('fastify').FastifyRequest, mediaId: string) =>
    `${req.protocol}://${req.headers.host ?? 'localhost'}/sim-media/${encodeURIComponent(mediaId)}`;

  /** Webhook de Messenger (object "page") o Instagram (object "instagram") con un evento de mensajería. */
  const metaEnvelope = (channel: 'messenger' | 'instagram', event: Record<string, unknown>) => {
    const account = channel === 'messenger' ? pageId : instagramId;
    return {
      object: channel === 'messenger' ? 'page' : 'instagram',
      entry: [{ id: account, time: Date.now(), messaging: [{ recipient: { id: account }, timestamp: Date.now(), ...event }] }],
    };
  };

  /**
   * Reacción del cliente a un mensaje del negocio (sin emoji: la quita), como la manda Meta:
   * en WhatsApp es un mensaje de tipo "reaction"; en Messenger e Instagram, el campo reaction.
   */
  app.post('/api/react', async (req, reply) => {
    const parsed = reactSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: { code: 'invalid_input', message: parsed.error.issues[0]?.message ?? 'Datos inválidos' } });
    }
    const { from, name, messageId, emoji, channel } = parsed.data;
    let status: number;
    try {
      if (channel !== 'whatsapp') {
        rememberMetaUser(from, { channel, name });
        status = await postWebhook(
          metaEnvelope(channel, { sender: { id: from }, reaction: { mid: messageId, action: emoji ? 'react' : 'unreact', ...(emoji ? { emoji } : {}) } }),
          channel,
        );
      } else {
        const id = `wamid.SIMR${Date.now()}${++seq}`;
        status = await postWebhook(
          envelope({
            contacts: [{ profile: { name }, wa_id: from }],
            messages: [{ from, id, timestamp: String(Math.floor(Date.now() / 1000)), type: 'reaction', reaction: { message_id: messageId, ...(emoji ? { emoji } : {}) } }],
          }),
        );
      }
    } catch {
      return reply.code(502).send({ error: { code: 'gateway_unreachable', message: `No se pudo conectar con el gateway en ${deps.gatewayUrl}` } });
    }
    if (status !== 200) return reply.code(502).send({ error: { code: 'gateway_rejected', message: `El gateway respondió ${status}` } });
    return { ok: true };
  });

  /**
   * Avisos de Meta a la cuenta (para probar el panel sin una cuenta real): cambio de estado de
   * una plantilla, límite de conversaciones del número y calidad del número (esta última la lee
   * la revisión diaria del worker al pedir los datos del número).
   */
  app.post('/api/sim/meta-event', async (req, reply) => {
    const parsed = metaEventSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: { code: 'invalid_input', message: parsed.error.issues[0]?.message ?? 'Datos inválidos' } });
    }
    const e = parsed.data;
    if (e.kind === 'quality') {
      quality = e.rating;
      return { ok: true, quality };
    }
    const time = Math.floor(Date.now() / 1000);
    const value =
      e.kind === 'template'
        ? {
            event: e.event,
            message_template_id: Number(String(time).slice(-6)),
            message_template_name: e.name,
            message_template_language: e.language,
            reason: e.reason ?? 'NONE',
            message_template_category: 'UTILITY',
          }
        : { display_phone_number: '+58 414-0000000', event: 'THROUGHPUT_UPGRADE', max_daily_conversations_per_business: e.limit };
    const field = e.kind === 'template' ? 'message_template_status_update' : 'phone_number_quality_update';
    let status: number;
    try {
      status = await postWebhook({ object: 'whatsapp_business_account', entry: [{ id: e.wabaId, time, changes: [{ field, value }] }] });
    } catch {
      return reply.code(502).send({ error: { code: 'gateway_unreachable', message: `No se pudo conectar con el gateway en ${deps.gatewayUrl}` } });
    }
    if (status !== 200) return reply.code(502).send({ error: { code: 'gateway_rejected', message: `El gateway respondió ${status}` } });
    return { ok: true };
  });

  async function sendCustomerWebhook(
    reply: import('fastify').FastifyReply,
    from: string,
    name: string,
    id: string,
    content: Record<string, unknown>,
    channel: SimChannel = 'whatsapp',
  ) {
    let status: number;
    try {
      if (channel !== 'whatsapp') {
        rememberMetaUser(from, { channel, name });
        const event = 'postback' in content ? { sender: { id: from }, ...content } : { sender: { id: from }, message: { mid: id, ...content } };
        status = await postWebhook(metaEnvelope(channel, event), channel);
      } else {
        // Como Meta con nombres de usuario: siempre va el id de usuario; el teléfono, solo si el
        // cliente no lo oculta.
        knownPhones.add(from);
        const userId = waUserId(from);
        const username = usernames.get(from);
        status = await postWebhook(
          envelope({
            contacts: [{ profile: { name, ...(username ? { username } : {}) }, ...(username ? {} : { wa_id: from }), user_id: userId }],
            messages: [{ ...(username ? {} : { from }), from_user_id: userId, id, timestamp: String(Math.floor(Date.now() / 1000)), ...content }],
          }),
        );
      }
    } catch {
      return reply.code(502).send({ error: { code: 'gateway_unreachable', message: `No se pudo conectar con el gateway en ${deps.gatewayUrl}` } });
    }
    if (status !== 200) return reply.code(502).send({ error: { code: 'gateway_rejected', message: `El gateway respondió ${status}` } });
    return { ok: true, id };
  }

  /**
   * Foto del cliente (multipart: from, name y caption antes del archivo). Queda guardada como
   * la guardaría Meta y el webhook solo lleva su id: el worker la baja por la Graph API.
   */
  app.post('/api/send-image', async (req, reply) => {
    const bad = (message: string) => reply.code(400).send({ error: { code: 'invalid_input', message } });
    let file;
    try {
      file = await req.file();
    } catch {
      return bad('Se espera multipart/form-data');
    }
    if (!file) return bad('Falta la foto');
    let data: Buffer;
    try {
      data = await file.toBuffer();
    } catch {
      return bad('La foto supera los 5 MB');
    }
    if (!MEDIA_TYPES.has(file.mimetype)) return bad('Solo JPEG o PNG');
    const field = (name: string) => {
      const f = file.fields[name];
      const one = Array.isArray(f) ? f[0] : f;
      return one && 'value' in one && typeof one.value === 'string' ? one.value : undefined;
    };
    const caption = field('caption')?.trim();
    const parsed = customerSchema.safeParse({ from: field('from'), name: field('name'), channel: field('channel'), ...(caption ? { caption } : {}) });
    if (!parsed.success) return bad(parsed.error.issues[0]?.message ?? 'Datos inválidos');
    const { from, name, channel } = parsed.data;

    const mediaId = `${Date.now()}${++seq}`;
    media.set(mediaId, { mime: file.mimetype, data });
    const id = channel === 'whatsapp' ? `wamid.SIM${Date.now()}${++seq}` : `m_SIM${Date.now()}${++seq}`;
    inbound.set(id, from);
    const content =
      channel === 'whatsapp'
        ? { type: 'image', image: { id: mediaId, mime_type: file.mimetype, ...(parsed.data.caption ? { caption: parsed.data.caption } : {}) } }
        : { attachments: [{ type: 'image', payload: { url: mediaUrl(req, mediaId) } }], ...(parsed.data.caption ? { text: parsed.data.caption } : {}) };
    const sent = await sendCustomerWebhook(reply, from, name, id, content, channel);
    return 'ok' in (sent as object) ? { ok: true, id, image: `/sim-media/${mediaId}` } : sent;
  });

  /** Mensajes del bot para un cliente, en vivo (Server-Sent Events). */
  app.get<{ Querystring: { to?: string } }>('/api/stream', (req, reply) => {
    const to = req.query.to ?? '';
    if (!/^\d{8,15}$/.test(to)) {
      void reply.code(400).send({ error: { code: 'invalid_input', message: 'Número inválido' } });
      return;
    }
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    // Un primer comentario abre el stream de inmediato en el navegador.
    reply.raw.write(': conectado\n\n');
    const push = (m: BotMessage) => {
      if (m.to === to) reply.raw.write(`data: ${JSON.stringify(m)}\n\n`);
    };
    // "Leído" + "escribiendo…": evento con nombre propio, para no mezclarlo con los mensajes.
    const read = (r: { to: string; typing: boolean }) => {
      if (r.to === to) reply.raw.write(`event: read\ndata: ${JSON.stringify(r)}\n\n`);
    };
    bus.on('bot', push);
    bus.on('read', read);
    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 15_000);
    req.raw.on('close', () => {
      clearInterval(ping);
      bus.off('bot', push);
      bus.off('read', read);
    });
  });

  // ---------------------------------------------------------------- papel de Meta (Graph API)

  app.post<{ Params: { version: string; phoneNumberId: string } }>('/:version/:phoneNumberId/messages', async (req, reply) => {
    if (!/^Bearer \S+$/.test(req.headers.authorization ?? '')) {
      return reply.code(401).send({ error: { code: 190, message: 'Falta el token de acceso' } });
    }
    if (req.params.phoneNumberId === pageId) return pageSend(req.body, reply);
    if (req.params.phoneNumberId !== deps.phoneNumberId) {
      return reply.code(400).send({ error: { code: 100, message: 'phone_number_id desconocido' } });
    }
    // Marcar como leído (con "escribiendo…" opcional), como POST /messages con status "read".
    const readBody = readSchema.safeParse(req.body);
    if (readBody.success) {
      const to = inbound.get(readBody.data.message_id);
      if (!to) return reply.code(400).send({ error: { code: 131009, message: 'Parameter value is not valid' } });
      bus.emit('read', { to, typing: readBody.data.typing_indicator?.type === 'text' });
      return { success: true };
    }
    // A un cliente que oculta su número se le escribe por su id de usuario (`recipient`).
    let raw = req.body as Record<string, unknown>;
    let sentToUserId: string | undefined;
    if (raw && typeof raw === 'object' && !raw.to && typeof raw.recipient === 'string') {
      const phone = phoneOfUser(raw.recipient);
      if (!phone) return reply.code(400).send({ error: { code: 131062, message: 'Id de usuario desconocido' } });
      sentToUserId = raw.recipient;
      raw = { ...raw, to: phone };
    }
    const parsed = graphBodySchema.safeParse(raw);
    if (!parsed.success) return reply.code(400).send({ error: { code: 100, message: 'Cuerpo inválido' } });
    const body = parsed.data;
    if (body.type === 'interactive' && body.interactive.type === 'list' && body.interactive.action.sections.reduce((n, s) => n + s.rows.length, 0) > 10) {
      return reply.code(400).send({ error: { code: 131009, message: 'Una lista admite hasta 10 opciones' } });
    }
    const mediaRef = body.type === 'image' ? body.image : body.type === 'video' ? body.video : body.type === 'document' ? body.document : null;
    if (mediaRef && !media.has(mediaRef.id)) {
      return reply.code(400).send({ error: { code: 131053, message: 'Id de archivo desconocido' } });
    }

    let text: string;
    let buttons: string[] | undefined;
    let templateImage: string | undefined;
    if (body.type === 'template') {
      // Como Meta: la plantilla tiene que existir aprobada en ese idioma y con sus parámetros.
      const tpl = templates[body.template.name];
      if (!tpl || tpl.language !== body.template.language.code) {
        return reply.code(404).send({ error: { code: 132001, message: 'La plantilla no existe en ese idioma' } });
      }
      if (tpl.status && tpl.status !== 'APPROVED') {
        return reply.code(400).send({ error: { code: 132015, message: 'La plantilla todavía no está aprobada' } });
      }
      const components = body.template.components ?? [];
      const params = (components.find((c) => c.type === 'body')?.parameters ?? []).flatMap((p) => (p.type === 'text' ? [p.text] : []));
      const rendered = renderSimTemplate(tpl, params);
      if (rendered === null) {
        return reply.code(400).send({ error: { code: 132000, message: 'El número de parámetros no coincide con la plantilla' } });
      }
      // Encabezado con foto: hay que mandarla (un archivo ya subido).
      const headerImage = components.find((c) => c.type === 'header')?.parameters?.find((p) => p.type === 'image');
      if (tpl.header?.format === 'IMAGE') {
        if (!headerImage || headerImage.type !== 'image' || !media.has(headerImage.image.id)) {
          return reply.code(400).send({ error: { code: 132012, message: 'Falta la foto del encabezado' } });
        }
        templateImage = `/sim-media/${encodeURIComponent(headerImage.image.id)}`;
      }
      text = [tpl.header?.format === 'TEXT' ? `*${tpl.header.text}*` : '', rendered, tpl.footer ? `_${tpl.footer}_` : ''].filter(Boolean).join('\n\n');
      buttons = tpl.buttons?.length ? tpl.buttons : undefined;
    } else if (body.type === 'interactive') {
      text = body.interactive.body.text;
      buttons =
        body.interactive.type === 'button'
          ? body.interactive.action.buttons.map((b) => b.reply.title)
          : body.interactive.action.sections.flatMap((s) => s.rows.map((r) => r.title));
    } else {
      text = body.type === 'text' ? body.text.body : (mediaRef?.caption ?? '');
    }

    const message: BotMessage = {
      id: `wamid.BOT${Date.now()}${++seq}`,
      to: body.to,
      text,
      channel: 'whatsapp',
      ...(body.type === 'image' ? { image: `/sim-media/${encodeURIComponent(body.image.id)}` } : {}),
      ...(templateImage ? { image: templateImage } : {}),
      ...(body.type === 'video' || body.type === 'document'
        ? {
            file: {
              url: `/sim-media/${encodeURIComponent(mediaRef!.id)}`,
              name: (body.type === 'document' ? body.document.filename : undefined) ?? uploads.get(mediaRef!.id)?.name ?? 'archivo',
              kind: body.type,
              ...fileInfo(mediaRef!.id),
            },
          }
        : {}),
      ...(buttons ? { buttons } : {}),
      at: new Date().toISOString(),
    };
    botMessages.push(message);
    bus.emit('bot', message);

    // Como Meta: después del envío llegan los estados por webhook.
    const delay = deps.statusDelayMs ?? 400;
    for (const [i, state] of (['delivered', 'read'] as const).entries()) {
      setTimeout(() => {
        void postWebhook(
          envelope({
            statuses: [
              {
                id: message.id,
                status: state,
                timestamp: String(Math.floor(Date.now() / 1000)),
                ...(sentToUserId ? {} : { recipient_id: message.to }),
                recipient_user_id: waUserId(message.to),
              },
            ],
          }),
        ).catch(() => undefined);
      }, delay * (i + 1));
    }

    return {
      messaging_product: 'whatsapp',
      contacts: [sentToUserId ? { input: sentToUserId, user_id: sentToUserId } : { input: message.to, wa_id: message.to }],
      messages: [{ id: message.id }],
    };
  });

  /** Subida de archivos, como /{phone_number_id}/media de Meta. */
  app.post<{ Params: { version: string; phoneNumberId: string } }>('/:version/:phoneNumberId/media', async (req, reply) => {
    if (!/^Bearer \S+$/.test(req.headers.authorization ?? '')) {
      return reply.code(401).send({ error: { code: 190, message: 'Falta el token de acceso' } });
    }
    if (req.params.phoneNumberId !== deps.phoneNumberId) {
      return reply.code(400).send({ error: { code: 100, message: 'phone_number_id desconocido' } });
    }
    let file;
    try {
      file = await req.file();
    } catch {
      return reply.code(400).send({ error: { code: 100, message: 'Se espera multipart/form-data' } });
    }
    if (!file) return reply.code(400).send({ error: { code: 100, message: 'Falta el archivo' } });
    let data: Buffer;
    try {
      data = await file.toBuffer();
    } catch {
      return reply.code(400).send({ error: { code: 131052, message: 'El archivo supera los 5 MB' } });
    }
    if (!UPLOAD_TYPES.has(file.mimetype)) {
      return reply.code(400).send({ error: { code: 131053, message: `Tipo no admitido: ${file.mimetype}` } });
    }
    const id = `${Date.now()}${++seq}`;
    media.set(id, { mime: file.mimetype, data });
    uploads.set(id, { mime: file.mimetype, name: file.filename, size: data.length });
    return { id };
  });

  // ---------------------------------------------------------------- papel de Meta: Send API de la página

  const pageSendSchema = z.object({
    // id: la persona; comment_id: respuesta privada a un comentario de Instagram.
    recipient: z.union([z.object({ id: z.string().min(1) }), z.object({ comment_id: z.string().min(1) })]),
    messaging_type: z.string().optional(),
    tag: z.string().optional(),
    sender_action: z.enum(['mark_seen', 'typing_on', 'typing_off']).optional(),
    message: z
      .object({
        text: z.string().optional(),
        attachment: z.object({ type: z.string(), payload: z.object({ attachment_id: z.string() }) }).optional(),
        quick_replies: z.array(z.object({ content_type: z.literal('text'), title: z.string().min(1).max(20), payload: z.string().max(1000) })).max(13).optional(),
      })
      .optional(),
  });

  /** Comentarios simulados de Instagram: id → quién comentó (y si ya se le contestó por privado). */
  const comments = new Map<string, { from: string; replied: boolean }>();

  /**
   * POST /{page_id}/messages: Messenger y las cuentas de Instagram vinculadas. Como Meta: fuera
   * de las 24 h solo con la etiqueta HUMAN_AGENT (el sistema ya lo controla; aquí solo se valida
   * la forma). Instagram corta en 1000 bytes.
   */
  async function pageSend(raw: unknown, reply: import('fastify').FastifyReply) {
    const parsed = pageSendSchema.safeParse(raw);
    if (!parsed.success) return reply.code(400).send({ error: { code: 100, message: 'Cuerpo inválido' } });
    const body = parsed.data;
    let to: string;
    if ('comment_id' in body.recipient) {
      // Como Meta: un solo mensaje privado por comentario, solo texto.
      const comment = comments.get(body.recipient.comment_id);
      if (!comment) return reply.code(400).send({ error: { code: 100, message: 'Comentario desconocido' } });
      if (comment.replied) return reply.code(400).send({ error: { code: 10900, message: 'Ya se respondió este comentario por privado' } });
      if (!body.message?.text) return reply.code(400).send({ error: { code: 100, message: 'La respuesta privada es solo texto' } });
      comment.replied = true;
      to = comment.from;
    } else {
      to = body.recipient.id;
    }
    const user = metaUsers.get(to);
    if (!user) return reply.code(400).send({ error: { code: 100, message: 'No hay ninguna persona con ese id' } });
    if (body.sender_action) {
      if (body.sender_action !== 'typing_off') bus.emit('read', { to, typing: body.sender_action === 'typing_on' });
      return { recipient_id: to };
    }
    if (body.messaging_type === 'MESSAGE_TAG' && body.tag !== 'HUMAN_AGENT') {
      return reply.code(400).send({ error: { code: 100, message: 'Etiqueta no admitida' } });
    }
    const text = body.message?.text;
    if (user.channel === 'instagram' && text && Buffer.byteLength(text, 'utf8') > 1000) {
      return reply.code(400).send({ error: { code: 100, message: 'El texto supera los 1000 bytes' } });
    }
    const att = body.message?.attachment;
    if (att && !media.has(att.payload.attachment_id)) return reply.code(400).send({ error: { code: 100, message: 'Archivo desconocido' } });
    if (!text && !att) return reply.code(400).send({ error: { code: 100, message: 'Mensaje vacío' } });
    const fileUrl = att ? `/sim-media/${encodeURIComponent(att.payload.attachment_id)}` : null;
    const message: BotMessage = {
      id: `m_BOT${Date.now()}${++seq}`,
      to,
      text: text ?? '',
      channel: user.channel,
      ...(att?.type === 'image' ? { image: fileUrl! } : {}),
      ...(att && att.type !== 'image'
        ? {
            file: {
              url: fileUrl!,
              name: uploads.get(att.payload.attachment_id)?.name ?? 'archivo',
              kind: att.type === 'video' ? ('video' as const) : ('document' as const),
              ...fileInfo(att.payload.attachment_id),
            },
          }
        : {}),
      ...(body.message?.quick_replies?.length ? { buttons: body.message.quick_replies.map((q) => q.title) } : {}),
      at: new Date().toISOString(),
    };
    botMessages.push(message);
    bus.emit('bot', message);
    // Messenger avisa la entrega por webhook (Instagram usa "visto", que el sistema no necesita).
    if (user.channel === 'messenger') {
      setTimeout(() => {
        void postWebhook(metaEnvelope('messenger', { sender: { id: to }, delivery: { mids: [message.id], watermark: Date.now() } }), 'messenger').catch(
          () => undefined,
        );
      }, deps.statusDelayMs ?? 400);
    }
    return { recipient_id: to, message_id: message.id };
  }

  /** POST /{page_id}/message_attachments: subida de archivos de la página. */
  app.post<{ Params: { version: string; pageId: string } }>('/:version/:pageId/message_attachments', async (req, reply) => {
    if (!/^Bearer \S+$/.test(req.headers.authorization ?? '')) return reply.code(401).send({ error: { code: 190, message: 'Falta el token de acceso' } });
    if (req.params.pageId !== pageId) return reply.code(400).send({ error: { code: 100, message: 'Página desconocida' } });
    let data: Buffer | null = null;
    let mime = '';
    let name = 'archivo';
    try {
      for await (const part of req.parts()) {
        if (part.type === 'file') {
          data = await part.toBuffer();
          mime = part.mimetype;
          name = part.filename;
        }
      }
    } catch {
      return reply.code(400).send({ error: { code: 100, message: 'Se espera multipart/form-data' } });
    }
    if (!data?.length || !UPLOAD_TYPES.has(mime)) return reply.code(400).send({ error: { code: 100, message: `Tipo no admitido: ${mime}` } });
    const id = `att${Date.now()}${++seq}`;
    media.set(id, { mime, data });
    uploads.set(id, { mime, name, size: data.length });
    return { attachment_id: id };
  });

  // ---------------------------------------------------------------- papel de Meta: conexión del número

  /**
   * Registro insertado (Embedded Signup) contra el simulador: canje del código, suscripción,
   * registro y pedido de contactos e historial. Como Meta, cada sincronización se acepta una
   * sola vez; el historial llega después como webhook, con chats ficticios.
   */
  const synced = new Set<string>();
  const bearer = (auth: string | undefined) => /^Bearer \S+$/.test(auth ?? '');
  const badVersion = (v: string) => !/^v\d+\.\d+$/.test(v);

  /** Plantillas aprobadas de la cuenta (las de templates.json), con la forma de Graph. */
  app.get<{ Params: { version: string; wabaId: string } }>('/:version/:wabaId/message_templates', async (req, reply) => {
    if (!/^Bearer \S+$/.test(req.headers.authorization ?? '')) {
      return reply.code(401).send({ error: { code: 190, message: 'Falta el token de acceso' } });
    }
    const data = Object.entries(templates).map(([name, t]) => ({
      name,
      language: t.language,
      status: t.status ?? 'APPROVED',
      category: t.category ?? 'UTILITY',
      components: [
        ...(t.header ? [{ type: 'HEADER', format: t.header.format, ...(t.header.text ? { text: t.header.text } : {}) }] : []),
        { type: 'BODY', text: t.body },
        ...(t.footer ? [{ type: 'FOOTER', text: t.footer }] : []),
        ...(t.buttons?.length ? [{ type: 'BUTTONS', buttons: t.buttons.map((text) => ({ type: 'QUICK_REPLY', text })) }] : []),
      ],
    }));
    return { data };
  });

  /**
   * Crear una plantilla (POST /{waba_id}/message_templates). Como Meta: queda "en revisión" y, a
   * los pocos segundos, el simulador la aprueba y avisa por el webhook de estado de plantillas.
   */
  app.post<{ Params: { version: string; wabaId: string } }>('/:version/:wabaId/message_templates', async (req, reply) => {
    if (!bearer(req.headers.authorization)) return reply.code(401).send({ error: { code: 190, message: 'Falta el token de acceso' } });
    const parsed = createTemplateSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: 100, message: `Plantilla inválida: ${parsed.error.issues[0]?.message ?? ''}` } });
    const t = parsed.data;
    if (templates[t.name]) return reply.code(400).send({ error: { code: 2388024, message: 'Ya existe una plantilla con ese nombre e idioma' } });
    const header = t.components.find((c) => c.type === 'HEADER');
    const body = t.components.find((c) => c.type === 'BODY');
    const footer = t.components.find((c) => c.type === 'FOOTER');
    const buttons = t.components.find((c) => c.type === 'BUTTONS');
    if (!body?.text) return reply.code(400).send({ error: { code: 100, message: 'Falta el cuerpo' } });
    if (header?.format === 'IMAGE' && !header.example?.header_handle?.[0]?.startsWith('4::')) {
      return reply.code(400).send({ error: { code: 100, message: 'Falta el ejemplo de la imagen (header_handle)' } });
    }
    const id = String(Date.now()).slice(-9);
    templates[t.name] = {
      language: t.language,
      category: t.category,
      body: body.text,
      status: 'PENDING',
      ...(header ? { header: { format: header.format as 'TEXT' | 'IMAGE', ...(header.text ? { text: header.text } : {}) } } : {}),
      ...(footer?.text ? { footer: footer.text } : {}),
      ...(buttons?.buttons?.length ? { buttons: buttons.buttons.map((b) => b.text) } : {}),
    };
    setTimeout(() => {
      const tpl = templates[t.name];
      if (!tpl) return;
      tpl.status = 'APPROVED';
      const time = Math.floor(Date.now() / 1000);
      void postWebhook({
        object: 'whatsapp_business_account',
        entry: [
          {
            id: req.params.wabaId,
            time,
            changes: [
              {
                field: 'message_template_status_update',
                value: { event: 'APPROVED', message_template_id: Number(id), message_template_name: t.name, message_template_language: t.language, reason: 'NONE', message_template_category: t.category },
              },
            ],
          },
        ],
      }).catch(() => undefined);
    }, deps.statusDelayMs ?? 3000);
    return { id, status: 'PENDING', category: t.category };
  });

  /**
   * Subida reanudable de Meta, para la foto de ejemplo de una plantilla: 1) POST
   * /{app_id}/uploads crea la sesión; 2) POST /{sesión} con el archivo devuelve el "handle".
   */
  const uploadSessions = new Map<string, { length: number; type: string }>();
  app.post<{ Params: { version: string; appId: string }; Querystring: Record<string, string | undefined> }>('/:version/:appId/uploads', async (req, reply) => {
    if (!bearer(req.headers.authorization) && !req.query.access_token) return reply.code(401).send({ error: { code: 190, message: 'Falta el token de acceso' } });
    const length = Number(req.query.file_length);
    const type = req.query.file_type ?? '';
    if (!Number.isInteger(length) || length <= 0 || !['image/jpeg', 'image/png'].includes(type)) {
      return reply.code(400).send({ error: { code: 100, message: 'Parámetros de subida inválidos' } });
    }
    const session = `upload:sim${Date.now()}${++seq}`;
    uploadSessions.set(session, { length, type });
    return { id: session };
  });
  app.addContentTypeParser(['image/jpeg', 'image/png', 'application/octet-stream'], { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  app.post<{ Params: { version: string; session: string } }>('/:version/:session', async (req, reply) => {
    const session = uploadSessions.get(req.params.session);
    if (!session) return reply.code(404).send({ error: { code: 100, message: 'Sesión de subida desconocida' } });
    if (!/^OAuth \S+$/.test(String(req.headers.authorization ?? ''))) return reply.code(401).send({ error: { code: 190, message: 'Falta el token (OAuth)' } });
    const data = req.body as Buffer;
    if (!Buffer.isBuffer(data) || data.length !== session.length) return reply.code(400).send({ error: { code: 100, message: 'El archivo no coincide con la sesión' } });
    uploadSessions.delete(req.params.session);
    return { h: `4::sim-${createHash('sha256').update(data).digest('hex').slice(0, 16)}` };
  });

  /**
   * El cliente comenta una publicación de Instagram de la tienda: llega como webhook de Instagram
   * con el campo "comments". Forma según lo conocido de Meta **[por confirmar con uno real]**.
   */
  app.post('/api/sim/comment', async (req, reply) => {
    const parsed = z
      .object({
        from: z.string().regex(/^\d{8,15}$/),
        name: z.string().trim().min(1).max(60),
        text: z.string().trim().min(1).max(2200),
        mediaType: z.enum(['FEED', 'REELS']).default('FEED'),
      })
      .safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: 'invalid_input', message: 'Datos inválidos' } });
    const { from, name, text, mediaType } = parsed.data;
    rememberMetaUser(from, { channel: 'instagram', name });
    const commentId = `179${Date.now()}${++seq}`;
    comments.set(commentId, { from, replied: false });
    // "Ana Pérez" → "ana.perez": primero se quitan las tildes, después lo que no es letra o número.
    const username =
      name
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '.')
        .replace(/^\.+|\.+$/g, '') || 'cliente';
    let status: number;
    try {
      status = await postWebhook(
        {
          object: 'instagram',
          entry: [
            {
              id: instagramId,
              time: Math.floor(Date.now() / 1000),
              changes: [{ field: 'comments', value: { id: commentId, text, from: { id: `ig${from}`, username }, media: { id: '18000000000000001', media_product_type: mediaType } } }],
            },
          ],
        },
        'instagram',
      );
    } catch {
      return reply.code(502).send({ error: { code: 'gateway_unreachable', message: `No se pudo conectar con el gateway en ${deps.gatewayUrl}` } });
    }
    if (status !== 200) return reply.code(502).send({ error: { code: 'gateway_rejected', message: `El gateway respondió ${status}` } });
    return { ok: true, commentId };
  });

  /** Para probar clientes con nombre de usuario: oculta (o vuelve a mostrar) el número de un cliente. */
  app.post('/api/sim/username', async (req, reply) => {
    const parsed = z
      .object({ from: z.string().regex(/^\d{8,15}$/), username: z.string().trim().regex(/^[a-z0-9._]{3,35}$/i).nullable() })
      .safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: 'invalid_input', message: 'Usuario inválido: letras, números, punto o guion bajo (3 a 35)' } });
    if (parsed.data.username) usernames.set(parsed.data.from, parsed.data.username);
    else usernames.delete(parsed.data.from);
    knownPhones.add(parsed.data.from);
    return { ok: true, userId: waUserId(parsed.data.from) };
  });

  app.get<{ Params: { version: string }; Querystring: Record<string, string | undefined> }>('/:version/oauth/access_token', async (req, reply) => {
    if (badVersion(req.params.version)) return reply.code(404).send({ error: { code: 'not_found', message: 'No existe' } });
    const { client_id, client_secret, code, grant_type, fb_exchange_token } = req.query;
    // Cambio por un token largo de usuario (conexión de la página desde el panel).
    if (grant_type === 'fb_exchange_token') {
      if (!client_id || !client_secret || !fb_exchange_token) return reply.code(400).send({ error: { code: 100, message: 'Faltan parámetros' } });
      return { access_token: `SIM-USER-${Date.now()}`, token_type: 'bearer', expires_in: 5183944 };
    }
    if (!client_id || !client_secret || !code) return reply.code(400).send({ error: { code: 100, message: 'Faltan parámetros' } });
    return { access_token: `SIM-TOKEN-${Date.now()}`, token_type: 'bearer' };
  });

  /** Páginas que administra quien inició sesión: la página simulada con su Instagram. */
  app.get<{ Params: { version: string } }>('/:version/me/accounts', async (req, reply) => {
    if (badVersion(req.params.version) || !bearer(req.headers.authorization)) return reply.code(401).send({ error: { code: 190, message: 'Token inválido' } });
    return {
      data: [{ id: pageId, name: 'Simulador IMM', access_token: `SIM-PAGE-${Date.now()}`, tasks: ['MESSAGING'], instagram_business_account: { id: instagramId, username: 'simulador.imm' } }],
    };
  });

  /** Preguntas al abrir el chat (messenger_profile), por plataforma; como Meta, hasta 4. */
  const iceBreakers = new Map<string, { question: string; payload: string }[]>();
  app.get<{ Params: { version: string }; Querystring: Record<string, string | undefined> }>('/:version/me/messenger_profile', async (req, reply) => {
    if (!bearer(req.headers.authorization)) return reply.code(401).send({ error: { code: 190, message: 'Token inválido' } });
    const platform = req.query.platform === 'instagram' ? 'instagram' : 'messenger';
    const items = iceBreakers.get(platform) ?? [];
    if (!items.length) return { data: [] };
    return platform === 'instagram'
      ? { data: [{ call_to_actions: items, locale: 'default' }] }
      : { data: [{ ice_breakers: [{ call_to_actions: items, locale: 'default' }] }] };
  });
  app.post<{ Params: { version: string }; Querystring: Record<string, string | undefined> }>('/:version/me/messenger_profile', async (req, reply) => {
    if (!bearer(req.headers.authorization)) return reply.code(401).send({ error: { code: 190, message: 'Token inválido' } });
    const parsed = z
      .object({
        ice_breakers: z
          .array(z.object({ call_to_actions: z.array(z.object({ question: z.string().min(1), payload: z.string() })).min(1).max(4), locale: z.string() }))
          .min(1),
      })
      .passthrough()
      .safeParse(req.body);
    if (!parsed.success || !parsed.data.ice_breakers.some((i) => i.locale === 'default')) {
      return reply.code(400).send({ error: { code: 100, message: 'Hasta 4 preguntas y el idioma "default" es obligatorio' } });
    }
    const platform = req.query.platform === 'instagram' ? 'instagram' : 'messenger';
    iceBreakers.set(platform, parsed.data.ice_breakers.find((i) => i.locale === 'default')!.call_to_actions);
    return { result: 'success' };
  });
  app.delete<{ Params: { version: string }; Querystring: Record<string, string | undefined> }>('/:version/me/messenger_profile', async (req, reply) => {
    if (!bearer(req.headers.authorization)) return reply.code(401).send({ error: { code: 190, message: 'Token inválido' } });
    iceBreakers.delete(req.query.platform === 'instagram' ? 'instagram' : 'messenger');
    return { result: 'success' };
  });
  /** Para el teléfono simulado: las preguntas al abrir el chat de cada plataforma. */
  app.get<{ Querystring: { channel?: string } }>('/api/ice-breakers', async (req) => ({
    items: (iceBreakers.get(req.query.channel === 'instagram' ? 'instagram' : 'messenger') ?? []).map((i) => i.question),
  }));

  app.post<{ Params: { version: string; id: string } }>('/:version/:id/subscribed_apps', async (req, reply) => {
    if (badVersion(req.params.version) || !bearer(req.headers.authorization)) return reply.code(401).send({ error: { code: 190, message: 'Token inválido' } });
    return { success: true };
  });

  app.post<{ Params: { version: string; id: string } }>('/:version/:id/register', async (req, reply) => {
    if (badVersion(req.params.version) || !bearer(req.headers.authorization)) return reply.code(401).send({ error: { code: 190, message: 'Token inválido' } });
    return { success: true };
  });

  app.post<{ Params: { version: string; id: string }; Body: { sync_type?: string } }>('/:version/:id/smb_app_data', async (req, reply) => {
    if (badVersion(req.params.version) || !bearer(req.headers.authorization)) return reply.code(401).send({ error: { code: 190, message: 'Token inválido' } });
    const type = req.body?.sync_type;
    if (type !== 'smb_app_state_sync' && type !== 'history') return reply.code(400).send({ error: { code: 100, message: 'sync_type inválido' } });
    if (req.params.id !== deps.phoneNumberId) return reply.code(400).send({ error: { code: 100, message: 'phone_number_id desconocido' } });
    if (synced.has(type)) return reply.code(400).send({ error: { code: 100, message: 'Esta sincronización ya se pidió' } });
    synced.add(type);
    if (type === 'history') setTimeout(() => void postWebhook(simulatedHistory()).catch(() => undefined), deps.statusDelayMs ?? 1000);
    return { messaging_product: 'whatsapp', request_id: `sim-${type}-${Date.now()}` };
  });

  /** Dos chats ficticios de hace semanas, como los mandaría Meta tras conectar el número. */
  function simulatedHistory() {
    const now = Math.floor(Date.now() / 1000);
    const day = 86_400;
    const thread = (phone: string, msgs: [boolean, number, string][]) => ({
      id: phone,
      context: { wa_id: phone },
      messages: msgs.map(([business, ago, body], i) => ({
        from: business ? 'simulador' : phone,
        ...(business ? {} : { from_user_id: `VE.${phone}` }),
        id: `wamid.SIMHIST${phone}${i}`,
        timestamp: String(now - ago),
        type: 'text',
        text: { body },
        history_context: { status: 'READ' },
      })),
    });
    return envelope(
      {
        history: [
          {
            metadata: { phase: 1, chunk_order: 1, progress: 100 },
            threads: [
              thread('584247770001', [
                [false, 21 * day, 'Buenas, ¿tienen cerámica para baño en tono beige?'],
                [true, 21 * day - 600, 'Buenas tardes. Sí, tenemos varias opciones en beige. ¿Para piso o pared?'],
                [false, 21 * day - 900, 'Para pared, unos 12 metros.'],
              ]),
              thread('584247770002', [
                [false, 40 * day, '¿Trabajan grama artificial?'],
                [true, 40 * day - 300, 'Sí, con gusto. Le paso la información por aquí.'],
              ]),
            ],
          },
        ],
      },
      'history',
    );
  }

  /** Como GET /{media_id} de Meta: devuelve la url para descargar el archivo (con el token). */
  app.get<{ Params: { version: string; mediaId: string } }>('/:version/:mediaId', async (req, reply) => {
    if (!/^v\d+\.\d+$/.test(req.params.version)) return reply.code(404).send({ error: { code: 'not_found', message: 'No existe' } });
    if (!/^Bearer \S+$/.test(req.headers.authorization ?? '')) {
      return reply.code(401).send({ error: { code: 190, message: 'Falta el token de acceso' } });
    }
    // GET /{page_id}: datos de la página y su cuenta de Instagram (conexión de Messenger e Instagram).
    if (req.params.mediaId === pageId) {
      return { id: pageId, name: 'Simulador IMM', instagram_business_account: { id: instagramId, username: 'simulador.imm' } };
    }
    // GET /{psid}: perfil del cliente de Messenger o Instagram.
    const metaUser = metaUsers.get(req.params.mediaId);
    if (metaUser) {
      const [first, ...rest] = metaUser.name.split(' ');
      return metaUser.channel === 'messenger'
        ? { id: req.params.mediaId, first_name: first, last_name: rest.join(' ') }
        : { id: req.params.mediaId, name: metaUser.name, username: metaUser.name.toLowerCase().replace(/\s+/g, '.') };
    }
    // GET /{phone_number_id}: datos del número (conexión). El número simulado "sigue en la app".
    if (req.params.mediaId === deps.phoneNumberId) {
      return {
        id: deps.phoneNumberId,
        display_phone_number: '+58 414-0000000',
        verified_name: 'Simulador IMM',
        is_on_biz_app: true,
        platform_type: 'CLOUD_API',
        quality_rating: quality,
      };
    }
    const item = media.get(req.params.mediaId);
    if (!item) return reply.code(404).send({ error: { code: 100, message: 'Id de archivo desconocido' } });
    const origin = `${req.protocol}://${req.headers.host ?? 'localhost'}`;
    return {
      messaging_product: 'whatsapp',
      id: req.params.mediaId,
      url: `${origin}/sim-media/${encodeURIComponent(req.params.mediaId)}`,
      mime_type: item.mime,
      file_size: item.data.length,
    };
  });

  app.get<{ Params: { id: string } }>('/sim-media/:id', async (req, reply) => {
    const item = media.get(req.params.id);
    if (!item) return reply.code(404).send({ error: { code: 'not_found', message: 'No existe' } });
    return reply.type(item.mime).header('cache-control', 'private, max-age=3600').send(item.data);
  });

  return Object.assign(app, { botMessages });
}
