import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { verifyProductImageUrl, type ParsedEvent } from '@zenith/core';
import { parseWhatsAppWebhook, verifyMetaSignature, WhatsAppPayloadError } from '@zenith/channel-whatsapp';
import { MetaPayloadError, parseMetaMessagingWebhook } from '@zenith/channel-meta';
import { parseTikTokWebhook, TikTokPayloadError, verifyTikTokSignature } from '@zenith/channel-tiktok';

/** Cada producto de Meta tiene su URL de webhook; Messenger e Instagram comparten el formato. */
const PARSERS = {
  whatsapp: { label: 'WhatsApp', parse: parseWhatsAppWebhook },
  messenger: { label: 'Messenger', parse: parseMetaMessagingWebhook },
  instagram: { label: 'Instagram', parse: parseMetaMessagingWebhook },
} as const;

export interface GatewayDeps {
  metaAppSecret: string;
  metaVerifyToken: string;
  /** Secreto de la app de TikTok (firma de sus webhooks). Sin él, /webhooks/tiktok no recibe nada. */
  tiktokAppSecret?: string;
  /** Fotos del carrusel por url firmada (ver productImageUrl). Sin secreto, la ruta no existe. */
  mediaUrlSecret?: string;
  loadProductImage?(tenantId: string, imageId: string): Promise<{ data: Buffer; mimeType: string } | null>;
  /** Guarda el evento si es nuevo y devuelve su id; `null` si ya existía. */
  saveEvent(event: ParsedEvent, payload: unknown): Promise<string | null>;
  enqueue(webhookEventId: string): Promise<void>;
  /** Comprueba BD y cola para /readyz. */
  checkReady?(): Promise<void>;
}

/** Meta reintenta si no respondemos rápido; el cuerpo de un webhook es pequeño. */
const BODY_LIMIT_BYTES = 1024 * 1024;

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * Gateway de webhooks. No ejecuta lógica de negocio: verifica la firma, guarda cada evento una
 * sola vez, lo encola y responde 200. Si encolar falla, el evento ya quedó guardado y el
 * barrido del worker lo recupera, así que igual se responde 200 para que Meta no reintente.
 */
export function buildGateway(deps: GatewayDeps, opts: FastifyServerOptions = {}): FastifyInstance {
  const app = Fastify({ bodyLimit: BODY_LIMIT_BYTES, ...opts });

  // El cuerpo se conserva crudo: la firma se calcula sobre los bytes exactos recibidos.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.get('/healthz', async () => ({ ok: true }));

  app.get('/readyz', async (_req, reply) => {
    try {
      await deps.checkReady?.();
      return { ok: true };
    } catch (err) {
      app.log.error({ err }, 'readyz falló');
      return reply.code(503).send({ ok: false });
    }
  });

  // Handshake de suscripción de Meta: llega por GET a la misma URL configurada como callback.
  const handshake = async (req: { query: Record<string, string | undefined> }, reply: import('fastify').FastifyReply) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && token && challenge && deps.metaVerifyToken && safeEqual(token, deps.metaVerifyToken)) {
      return reply.type('text/plain').send(challenge);
    }
    return reply.code(403).send({ error: { code: 'verification_failed', message: 'Token de verificación inválido' } });
  };
  app.get<{ Querystring: Record<string, string | undefined> }>('/webhooks/meta', handshake);
  app.get<{ Querystring: Record<string, string | undefined>; Params: { channel: string } }>('/webhooks/meta/:channel', async (req, reply) => {
    if (!(req.params.channel in PARSERS)) return reply.code(404).send({ error: { code: 'not_found', message: 'Canal desconocido' } });
    return handshake(req, reply);
  });

  app.post<{ Params: { channel: string } }>('/webhooks/meta/:channel', async (req, reply) => {
    const parser = PARSERS[req.params.channel as keyof typeof PARSERS];
    if (!parser) return reply.code(404).send({ error: { code: 'not_found', message: 'Canal desconocido' } });
    const raw = req.body;
    if (!Buffer.isBuffer(raw)) {
      return reply.code(415).send({ error: { code: 'unsupported_media_type', message: 'Se espera application/json' } });
    }

    const signature = req.headers['x-hub-signature-256'];
    if (!verifyMetaSignature(raw, typeof signature === 'string' ? signature : undefined, deps.metaAppSecret)) {
      req.log.warn(`Webhook de ${parser.label} con firma inválida`);
      return reply.code(401).send({ error: { code: 'invalid_signature', message: 'Firma inválida' } });
    }

    let payload: unknown;
    let events: ParsedEvent[];
    try {
      payload = JSON.parse(raw.toString('utf8'));
      events = parser.parse(payload);
      // Un webhook de Messenger mandado a la URL de Instagram (o al revés) se rechaza.
      if (req.params.channel !== 'whatsapp' && events.some((e) => e.channel !== req.params.channel)) {
        throw new MetaPayloadError('El webhook no corresponde a este canal');
      }
    } catch (err) {
      if (err instanceof SyntaxError || err instanceof WhatsAppPayloadError || err instanceof MetaPayloadError) {
        req.log.warn({ err: err.message }, `Webhook de ${parser.label} con cuerpo inválido`);
        return reply.code(400).send({ error: { code: 'invalid_payload', message: 'Cuerpo inválido' } });
      }
      throw err;
    }

    let stored = 0;
    for (const event of events) {
      // Si guardar falla, se responde 500 y Meta reintenta: la idempotencia evita duplicados.
      // Un aviso de historial trae cientos de chats: cada chat ya lleva sus mensajes en el
      // evento normalizado, así que no se copia el aviso completo en cada fila.
      const id = await deps.saveEvent(event, event.kind === 'history' ? { field: 'history', copia: 'ver normalized' } : payload);
      if (!id) continue;
      stored++;
      try {
        await deps.enqueue(id);
      } catch (err) {
        req.log.error({ err, webhookEventId: id }, 'No se pudo encolar; lo recupera el barrido del worker');
      }
    }

    req.log.info({ events: events.length, stored }, `Webhook de ${parser.label} recibido`);
    return reply.code(200).send({ ok: true });
  });

  /** Guarda y encola los eventos; devuelve cuántos eran nuevos. */
  const store = async (log: import('fastify').FastifyBaseLogger, events: ParsedEvent[], payload: unknown) => {
    let stored = 0;
    for (const event of events) {
      const id = await deps.saveEvent(event, payload);
      if (!id) continue;
      stored++;
      try {
        await deps.enqueue(id);
      } catch (err) {
        log.error({ err, webhookEventId: id }, 'No se pudo encolar; lo recupera el barrido del worker');
      }
    }
    return stored;
  };

  // TikTok Business Messaging: firma en TikTok-Signature (t=…,s=…), HMAC-SHA256 con el secreto de la app.
  app.post('/webhooks/tiktok', async (req, reply) => {
    const raw = req.body;
    if (!Buffer.isBuffer(raw)) return reply.code(415).send({ error: { code: 'unsupported_media_type', message: 'Se espera application/json' } });
    const signature = req.headers['tiktok-signature'];
    if (!deps.tiktokAppSecret || !verifyTikTokSignature(raw, typeof signature === 'string' ? signature : undefined, deps.tiktokAppSecret)) {
      req.log.warn('Webhook de TikTok con firma inválida');
      return reply.code(401).send({ error: { code: 'invalid_signature', message: 'Firma inválida' } });
    }
    let payload: unknown;
    let events: ParsedEvent[];
    try {
      payload = JSON.parse(raw.toString('utf8'));
      events = parseTikTokWebhook(payload);
    } catch (err) {
      if (err instanceof SyntaxError || err instanceof TikTokPayloadError) {
        req.log.warn({ err: err.message }, 'Webhook de TikTok con cuerpo inválido');
        return reply.code(400).send({ error: { code: 'invalid_payload', message: 'Cuerpo inválido' } });
      }
      throw err;
    }
    const stored = await store(req.log, events, payload);
    req.log.info({ events: events.length, stored }, 'Webhook de TikTok recibido');
    return reply.code(200).send({ ok: true });
  });

  // Fotos del catálogo para el carrusel de Messenger e Instagram: Meta las pide por url.
  app.get<{ Params: { tenantId: string; imageId: string; exp: string; file: string } }>('/media/p/:tenantId/:imageId/:exp/:file', async (req, reply) => {
    const { tenantId, imageId, exp, file } = req.params;
    const sig = file.endsWith('.jpg') ? file.slice(0, -4) : '';
    if (!deps.mediaUrlSecret || !deps.loadProductImage || !verifyProductImageUrl(deps.mediaUrlSecret, tenantId, imageId, exp, sig)) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No encontrado' } });
    }
    const image = await deps.loadProductImage(tenantId, imageId);
    if (!image) return reply.code(404).send({ error: { code: 'not_found', message: 'No encontrado' } });
    return reply
      .header('content-type', image.mimeType)
      .header('cache-control', 'public, max-age=86400, immutable')
      .header('x-content-type-options', 'nosniff')
      .send(image.data);
  });

  return app;
}
