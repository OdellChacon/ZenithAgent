import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import pino from 'pino';
import { z } from 'zod';
import {
  BRAIN_DEBOUNCE_MS,
  INBOUND_MAX_ATTEMPTS,
  parseMasterKey,
  productImageUrl,
  QUEUES,
  TEMPLATE_PROBLEM_EVENTS,
  tenantEventsChannel,
  type BrainJobData,
  type InboundJobData,
  type NotifyJobData,
  type OutboundJobData,
  type PanelEvent,
  WORKER_HEARTBEAT_EVERY_MS,
  WORKER_HEARTBEAT_KEY,
  WORKER_HEARTBEAT_STALE_MS,
} from '@zenith/core';
import { createPool, purgeOldWebhookEvents, reclaimStaleWebhookEvents } from '@zenith/db';
import { processBrainJob } from './brain-job.js';
import { processInboundEvent } from './inbound.js';
import { processOutbound } from './outbound.js';
import { notifyDisconnection, notifyQualityDrop, notifyTemplateProblem, processNotifyJob } from './notify.js';
import { runFollowups } from './followups.js';
import { checkChannelTokens, notifyCredentials } from './channel-health.js';
import { createLogMailer, createSmtpMailer } from './mailer.js';
import { aiEnvShape, buildLlm } from './llm-provider.js';
import { purgeExpiredConversations } from './retention.js';
import { autoReplyComment } from './comments.js';
import { renewTikTokTokens } from './tiktok-tokens.js';

const env = z
  .object({
    DATABASE_URL: z.string().url(),
    REDIS_URL: z.string().url(),
    ENCRYPTION_MASTER_KEY: z.string().min(1),
    META_GRAPH_API_VERSION: z.string().regex(/^v\d+\.\d+$/, 'Usa la forma vNN.N'),
    // Solo para pruebas locales contra un simulador de Graph API.
    META_GRAPH_BASE_URL: z.string().url().optional(),
    // TikTok (Business Messaging API). TIKTOK_API_BASE_URL solo para el simulador en local.
    TIKTOK_APP_ID: z.string().min(1).optional(),
    TIKTOK_APP_SECRET: z.string().min(1).optional(),
    TIKTOK_API_BASE_URL: z.string().url().optional(),
    // Url pública del gateway y secreto para firmar las fotos del carrusel (Messenger e Instagram).
    PUBLIC_BASE_URL: z.string().url().optional(),
    MEDIA_URL_SECRET: z.string().min(32, 'MEDIA_URL_SECRET debe tener al menos 32 caracteres').optional(),
    ENCRYPTION_MASTER_KEY_ID: z.string().min(1).optional(),
    // Ruta de ffmpeg para convertir las notas de voz (por defecto, el del PATH).
    FFMPEG_PATH: z.string().min(1).optional(),
    ...aiEnvShape,
    // Avisos a los asesores.
    PANEL_URL: z.string().url().default('http://localhost:5180'),
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
    SMTP_SECURE: z.enum(['true', 'false']).default('false'),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    SMTP_FROM: z.string().optional(),
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(8),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  })
  .parse(process.env);

const log = pino({ level: env.LOG_LEVEL });

/** Url firmada de una foto del catálogo (carrusel). Sin url pública configurada, no hay carrusel. */
const publicImageUrl =
  env.PUBLIC_BASE_URL && env.MEDIA_URL_SECRET
    ? (tenantId: string, imageId: string) => productImageUrl(env.PUBLIC_BASE_URL!, env.MEDIA_URL_SECRET!, tenantId, imageId)
    : undefined;
if (!publicImageUrl) log.warn('PUBLIC_BASE_URL o MEDIA_URL_SECRET sin configurar: en Messenger e Instagram las fotos van sueltas, sin carrusel');
const tiktokApi = env.TIKTOK_API_BASE_URL ? { tiktokApiBaseUrl: env.TIKTOK_API_BASE_URL } : {};

const { llm, model, audio } = buildLlm(env, (msg) => log.warn(msg));
const pool = createPool(env.DATABASE_URL);
const masterKey = parseMasterKey(env.ENCRYPTION_MASTER_KEY);
// BullMQ exige maxRetriesPerRequest: null en las conexiones de los workers.
const connection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });

const inboundQueue = new Queue<InboundJobData>(QUEUES.inbound, { connection });
const brainQueue = new Queue<BrainJobData>(QUEUES.brain, { connection });
const outboundQueue = new Queue<OutboundJobData>(QUEUES.outbound, { connection });
const notifyQueue = new Queue<NotifyJobData>(QUEUES.notify, { connection });

// Conexión aparte para publicar eventos al panel (las de BullMQ quedan bloqueadas esperando jobs).
const publisher = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 3 });
async function publish(tenantId: string, event: PanelEvent) {
  try {
    await publisher.publish(tenantEventsChannel(tenantId), JSON.stringify(event));
  } catch (err) {
    // El panel en vivo es un extra: si falla, el asesor igual ve todo al recargar.
    log.warn({ err: (err as Error).message }, 'no se pudo publicar un evento al panel');
  }
}

const mailer = env.SMTP_HOST
  ? createSmtpMailer({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE === 'true',
      ...(env.SMTP_USER ? { user: env.SMTP_USER } : {}),
      ...(env.SMTP_PASS ? { pass: env.SMTP_PASS } : {}),
      from: env.SMTP_FROM ?? env.SMTP_USER ?? 'ZenithAgent <no-reply@localhost>',
    })
  : createLogMailer((msg, data) => log.warn(data, msg));
if (!env.SMTP_HOST) log.warn('SMTP no configurado: los avisos por correo a los asesores solo quedan en el log');

/** Token rechazado o por vencer: el panel lo muestra en vivo y el equipo recibe un correo (uno por día). */
async function alertCredentials(tenantId: string, channelAccountId: string, state: 'invalid' | 'expiring') {
  await publish(tenantId, { type: 'channel.updated' });
  try {
    const mail = await notifyCredentials({ pool, mailer, panelUrl: env.PANEL_URL }, tenantId, channelAccountId, state);
    log.warn({ tenantId, channelAccountId, state, mail }, 'aviso de acceso a Meta');
  } catch (err) {
    log.error({ err: (err as Error).message, tenantId, channelAccountId }, 'No se pudo enviar el aviso de acceso a Meta');
  }
}

const inboundWorker = new Worker<InboundJobData>(
  QUEUES.inbound,
  async (job) => {
    const outcome = await processInboundEvent(pool, job.data.webhookEventId);
    log.info({ webhookEventId: job.data.webhookEventId, outcome: outcome.result }, 'evento procesado');
    if (outcome.result === 'message' && !outcome.duplicate) {
      await publish(outcome.tenantId, { type: 'message.new', conversationId: outcome.conversationId, direction: 'in', author: 'customer' });
    }
    if (outcome.result === 'agent_echo' && !outcome.duplicate) {
      // Un asesor contestó desde la app: el panel lo muestra y el bot ya no responde ahí.
      await publish(outcome.tenantId, { type: 'message.new', conversationId: outcome.conversationId, direction: 'out', author: 'agent' });
      await publish(outcome.tenantId, { type: 'conversation.updated', conversationId: outcome.conversationId });
    }
    // "Leído" (Messenger, Instagram, TikTok) o de dónde llegó el cliente: el panel lo muestra en vivo.
    if ((outcome.result === 'status' && outcome.updated > 0 && outcome.conversationId) || (outcome.result === 'referral' && outcome.conversationId)) {
      await publish(outcome.tenantId, { type: 'conversation.updated', conversationId: outcome.conversationId! });
    }
    if (outcome.result === 'edited' && outcome.conversationId) {
      await publish(outcome.tenantId, { type: 'conversation.updated', conversationId: outcome.conversationId });
    }
    if (outcome.result === 'history' && outcome.imported > 0) {
      await publish(outcome.tenantId, { type: 'conversation.updated', conversationId: outcome.conversationId });
    }
    if (outcome.result === 'comment' && outcome.commentId) {
      await publish(outcome.tenantId, { type: 'channel.updated' });
      // El evento ya quedó guardado: si la respuesta automática falla, el comentario queda para un asesor.
      try {
        const r = await autoReplyComment(
          {
            pool,
            masterKey,
            graphApiVersion: env.META_GRAPH_API_VERSION,
            ...(env.META_GRAPH_BASE_URL ? { graphBaseUrl: env.META_GRAPH_BASE_URL } : {}),
            ...tiktokApi,
          },
          outcome.tenantId,
          outcome.commentId,
        );
        if (r.result !== 'skipped') log.info({ tenantId: outcome.tenantId, commentId: outcome.commentId, ...r }, 'respuesta privada a un comentario');
        if (r.result === 'replied' && r.conversationId) {
          await publish(outcome.tenantId, { type: 'message.new', conversationId: r.conversationId, direction: 'out', author: 'bot' });
        }
      } catch (err) {
        log.error({ err: (err as Error).message, tenantId: outcome.tenantId }, 'falló la respuesta automática a un comentario');
      }
    }
    if (outcome.result === 'template') {
      for (const tenantId of outcome.tenantIds) {
        await publish(tenantId, { type: 'channel.updated' });
        if (!TEMPLATE_PROBLEM_EVENTS.has(outcome.template.event)) continue;
        try {
          const sent = await notifyTemplateProblem({ pool, mailer, panelUrl: env.PANEL_URL }, tenantId, outcome.template);
          log.warn({ tenantId, template: outcome.template, mail: sent.result }, 'problema con una plantilla de WhatsApp');
        } catch (err) {
          log.error({ err, tenantId }, 'No se pudo enviar el correo de la plantilla');
        }
      }
    }
    if (outcome.result === 'account') {
      for (const tenantId of outcome.tenantIds) {
        await publish(tenantId, { type: 'channel.updated' });
        if (outcome.notice.type !== 'disconnected') continue;
        // El evento ya quedó procesado: si el correo falla, el aviso igual se ve en el panel.
        try {
          const sent = await notifyDisconnection({ pool, mailer, panelUrl: env.PANEL_URL }, tenantId, outcome.notice.reason ?? outcome.notice.event);
          log.warn({ tenantId, notice: outcome.notice, mail: sent.result }, 'WhatsApp desconectado por Meta');
        } catch (err) {
          log.error({ err, tenantId }, 'No se pudo enviar el correo de desconexión');
        }
      }
    }
    if (outcome.result === 'message' && outcome.resumed) {
      await publish(outcome.tenantId, { type: 'conversation.updated', conversationId: outcome.conversationId });
    }
    if (outcome.result === 'message' && !outcome.duplicate && outcome.mode === 'bot') {
      // La espera agrupa ráfagas de mensajes; si llega otro, este turno se descarta solo.
      await brainQueue.add(
        'turn',
        { tenantId: outcome.tenantId, conversationId: outcome.conversationId, triggerMessageId: outcome.messageId },
        {
          jobId: `${outcome.conversationId}-${outcome.messageId}`,
          delay: BRAIN_DEBOUNCE_MS,
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: 1000,
          removeOnFail: 5000,
        },
      );
    }
    return outcome;
  },
  { connection, concurrency: env.WORKER_CONCURRENCY },
);

const brainWorker = new Worker<BrainJobData>(
  QUEUES.brain,
  async (job) => {
    const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    const outcome = await processBrainJob(
      {
        pool,
        llm,
        finalAttempt,
        config: { model, effort: env.AI_EFFORT },
        media: {
          masterKey,
          graphApiVersion: env.META_GRAPH_API_VERSION,
          ...(env.META_GRAPH_BASE_URL ? { graphBaseUrl: env.META_GRAPH_BASE_URL } : {}),
          ...(env.FFMPEG_PATH ? { ffmpegPath: env.FFMPEG_PATH } : {}),
          ...tiktokApi,
          log: (msg, data) => log.warn(data, msg),
        },
        carousel: Boolean(publicImageUrl),
        ...(audio ? { voice: { llm, model, ...(env.FFMPEG_PATH ? { ffmpegPath: env.FFMPEG_PATH } : {}) } } : {}),
      },
      job.data,
    );
    log.info({ conversationId: job.data.conversationId, outcome }, 'turno del bot');
    if (outcome.result === 'replied') {
      await outboundQueue.add(
        'send',
        { tenantId: job.data.tenantId, outboundMessageIds: outcome.outboundMessageIds, pausesMs: outcome.pausesMs },
        { jobId: outcome.outboundMessageId, attempts: 5, backoff: { type: 'exponential', delay: 3000 }, removeOnComplete: 1000 },
      );
      const { tenantId, conversationId } = job.data;
      await publish(tenantId, { type: 'message.new', conversationId, direction: 'out', author: 'bot' });
      if (outcome.handoffId) {
        await publish(tenantId, { type: 'handoff.requested', conversationId, reason: 'nuevo' });
        await notifyQueue.add(
          'handoff',
          { tenantId, conversationId, handoffId: outcome.handoffId },
          { jobId: outcome.handoffId, attempts: 5, backoff: { type: 'exponential', delay: 10_000 }, removeOnComplete: 1000 },
        );
      }
    }
    return outcome;
  },
  { connection, concurrency: env.WORKER_CONCURRENCY },
);

const notifyWorker = new Worker<NotifyJobData>(
  QUEUES.notify,
  async (job) => {
    const outcome = await processNotifyJob({ pool, mailer, panelUrl: env.PANEL_URL }, job.data);
    log.info({ handoffId: job.data.handoffId, outcome }, 'aviso a asesores');
    return outcome;
  },
  { connection, concurrency: 2 },
);

const outboundWorker = new Worker<OutboundJobData>(
  QUEUES.outbound,
  async (job) => {
    const outcome = await processOutbound(
      {
        pool,
        masterKey,
        graphApiVersion: env.META_GRAPH_API_VERSION,
        ...(env.META_GRAPH_BASE_URL ? { graphBaseUrl: env.META_GRAPH_BASE_URL } : {}),
        ...tiktokApi,
        ...(publicImageUrl ? { productImageUrl: publicImageUrl } : {}),
      },
      job.data,
    );
    log.info({ outboundMessageIds: job.data.outboundMessageIds, outcome: outcome.map((o) => o.result) }, 'envío procesado');
    const authFailed = new Set(outcome.flatMap((o) => (o.result === 'failed' && o.reason === 'auth_failed' && o.channelAccountId ? [o.channelAccountId] : [])));
    for (const channelAccountId of authFailed) await alertCredentials(job.data.tenantId, channelAccountId, 'invalid');
    return outcome;
  },
  { connection, concurrency: env.WORKER_CONCURRENCY },
);

for (const [name, worker] of [
  ['inbound', inboundWorker],
  ['brain', brainWorker],
  ['outbound', outboundWorker],
  ['notify', notifyWorker],
] as const) {
  worker.on('failed', (job, err) => log.error({ queue: name, jobId: job?.id, attempts: job?.attemptsMade, err: err.message }, 'falló un job'));
}

/** Recupera eventos guardados que no llegaron a la cola o que quedaron tomados por un worker caído. */
async function sweep() {
  try {
    const ids = await reclaimStaleWebhookEvents(pool, {
      receivedOlderThanMs: 2 * 60_000,
      processingOlderThanMs: 5 * 60_000,
      limit: 500,
    });
    for (const id of ids) {
      await inboundQueue.add(
        'event',
        { webhookEventId: id },
        { jobId: `${id}-sweep-${Date.now()}`, attempts: INBOUND_MAX_ATTEMPTS, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: 1000 },
      );
    }
    if (ids.length) log.warn({ count: ids.length }, 'eventos reencolados por el barrido');
  } catch (err) {
    log.error({ err: (err as Error).message }, 'falló el barrido');
  }
}
const sweepTimer = setInterval(sweep, 60_000);
void sweep();

/** Seguimiento a clientes que dejaron de responder (ver followups.ts). Una pasada a la vez. */
let followupsRunning = false;
async function followupTick() {
  if (followupsRunning || env.AI_PROVIDER === 'none') return;
  followupsRunning = true;
  try {
    const run = await runFollowups({
      pool,
      llm,
      model,
      effort: env.AI_EFFORT,
      log: (msg, data) => log.warn(data, msg),
    });
    for (const s of run.sent) {
      await outboundQueue.add(
        'send',
        { tenantId: s.tenantId, outboundMessageIds: [s.outboundMessageId] },
        { jobId: s.outboundMessageId, attempts: 5, backoff: { type: 'exponential', delay: 3000 }, removeOnComplete: 1000 },
      );
      await publish(s.tenantId, { type: 'message.new', conversationId: s.conversationId, direction: 'out', author: 'bot' });
    }
    if (run.sent.length || run.failed) log.info({ sent: run.sent.length, skipped: run.skipped, failed: run.failed }, 'seguimientos');
  } catch (err) {
    log.error({ err: (err as Error).message }, 'falló la pasada de seguimientos');
  } finally {
    followupsRunning = false;
  }
}
const followupTimer = setInterval(followupTick, 60_000);

/** Revisión diaria del token de cada cuenta (ver channel-health.ts). Cada hora mira a quién le toca. */
let healthRunning = false;
async function healthTick() {
  if (healthRunning) return;
  healthRunning = true;
  try {
    const findings = await checkChannelTokens({
      pool,
      masterKey,
      graphApiVersion: env.META_GRAPH_API_VERSION,
      ...(env.META_GRAPH_BASE_URL ? { graphBaseUrl: env.META_GRAPH_BASE_URL } : {}),
      log: (msg, data) => log.warn(data, msg),
    });
    for (const f of findings) {
      if (f.state === 'recovered' || f.state === 'quality_ok') await publish(f.tenantId, { type: 'channel.updated' });
      else if (f.state === 'quality_low') {
        await publish(f.tenantId, { type: 'channel.updated' });
        try {
          const sent = await notifyQualityDrop({ pool, mailer, panelUrl: env.PANEL_URL }, f.tenantId, f.channelAccountId, f.quality);
          log.warn({ tenantId: f.tenantId, channelAccountId: f.channelAccountId, quality: f.quality, mail: sent.result }, 'bajó la calidad del número');
        } catch (err) {
          log.error({ err, tenantId: f.tenantId }, 'No se pudo enviar el correo de calidad');
        }
      } else await alertCredentials(f.tenantId, f.channelAccountId, f.state);
    }
  } catch (err) {
    log.error({ err: (err as Error).message }, 'falló la revisión de tokens');
  } finally {
    healthRunning = false;
  }
}
const healthTimer = setInterval(healthTick, 60 * 60_000);
void healthTick();

/** Renovación del acceso a TikTok (el token dura un día). Cada hora; sin app de TikTok, nada. */
let tiktokRunning = false;
async function tiktokTick() {
  if (tiktokRunning || !env.TIKTOK_APP_ID || !env.TIKTOK_APP_SECRET) return;
  tiktokRunning = true;
  try {
    const findings = await renewTikTokTokens({
      pool,
      masterKey,
      ...(env.ENCRYPTION_MASTER_KEY_ID ? { masterKeyId: env.ENCRYPTION_MASTER_KEY_ID } : {}),
      app: { appId: env.TIKTOK_APP_ID, appSecret: env.TIKTOK_APP_SECRET, ...(env.TIKTOK_API_BASE_URL ? { apiBaseUrl: env.TIKTOK_API_BASE_URL } : {}) },
      log: (msg, data) => log.warn(data, msg),
    });
    for (const f of findings) {
      if (f.state === 'renewed') log.info({ channelAccountId: f.channelAccountId }, 'acceso a TikTok renovado');
      else await alertCredentials(f.tenantId, f.channelAccountId, f.state);
    }
  } catch (err) {
    log.error({ err: (err as Error).message }, 'falló la renovación del acceso a TikTok');
  } finally {
    tiktokRunning = false;
  }
}
const tiktokTimer = setInterval(tiktokTick, 60 * 60_000);
void tiktokTick();

/**
 * Limpieza de los eventos de Meta ya procesados con más de 30 días (ver purgeOldWebhookEvents).
 * La política de privacidad cuenta con esto. Cada hora; casi siempre no hay nada que borrar.
 */
const WEBHOOK_EVENTS_KEEP_DAYS = 30;
async function purgeTick() {
  try {
    const deleted = await purgeOldWebhookEvents(pool, { olderThanDays: WEBHOOK_EVENTS_KEEP_DAYS });
    if (deleted) log.info({ deleted, keepDays: WEBHOOK_EVENTS_KEEP_DAYS }, 'eventos de Meta viejos borrados');
  } catch (err) {
    log.error({ err: (err as Error).message }, 'falló la limpieza de eventos de Meta');
  }
  // Conversaciones vencidas según el plazo que configuró cada negocio (si lo hizo).
  try {
    for (const r of await purgeExpiredConversations(pool)) {
      log.info(r, 'conversaciones vencidas borradas');
      await publish(r.tenantId, { type: 'channel.updated' });
    }
  } catch (err) {
    log.error({ err: (err as Error).message }, 'falló el borrado de conversaciones vencidas');
  }
}
const purgeTimer = setInterval(purgeTick, 60 * 60_000);
void purgeTick();

/** Señal de vida para /healthz de la API (y el monitor externo que la consulta). */
async function heartbeat() {
  try {
    await publisher.set(WORKER_HEARTBEAT_KEY, String(Date.now()), 'PX', WORKER_HEARTBEAT_STALE_MS);
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'no se pudo escribir la señal de vida del worker');
  }
}
const heartbeatTimer = setInterval(heartbeat, WORKER_HEARTBEAT_EVERY_MS);
void heartbeat();

const shutdown = async () => {
  clearInterval(heartbeatTimer);
  clearInterval(sweepTimer);
  clearInterval(followupTimer);
  clearInterval(healthTimer);
  clearInterval(tiktokTimer);
  clearInterval(purgeTimer);
  await Promise.all([inboundWorker.close(), brainWorker.close(), outboundWorker.close(), notifyWorker.close()]);
  await Promise.all([inboundQueue.close(), brainQueue.close(), outboundQueue.close(), notifyQueue.close()]);
  connection.disconnect();
  publisher.disconnect();
  await pool.end();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

log.info(
  { concurrency: env.WORKER_CONCURRENCY, provider: env.AI_PROVIDER, ...(env.AI_PROVIDER !== 'none' ? { model, effort: env.AI_EFFORT } : {}) },
  'workers iniciados',
);
