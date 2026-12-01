import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { INBOUND_MAX_ATTEMPTS, QUEUES, type InboundJobData } from '@zenith/core';
import { createPool, insertWebhookEvent, withTenant } from '@zenith/db';
import { loadGatewayConfig } from './config.js';
import { buildGateway } from './server.js';

const config = loadGatewayConfig();
const pool = createPool(config.DATABASE_URL);
const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 3 });
const inbound = new Queue<InboundJobData>(QUEUES.inbound, { connection: redis });

const app = buildGateway(
  {
    metaAppSecret: config.META_APP_SECRET,
    metaVerifyToken: config.META_WEBHOOK_VERIFY_TOKEN,
    ...(config.TIKTOK_APP_SECRET ? { tiktokAppSecret: config.TIKTOK_APP_SECRET } : {}),
    ...(config.MEDIA_URL_SECRET ? { mediaUrlSecret: config.MEDIA_URL_SECRET } : {}),
    loadProductImage: (tenantId, imageId) =>
      withTenant(pool, tenantId, async (c) => {
        const r = await c.query<{ data: Buffer; mime_type: string }>('SELECT data, mime_type FROM product_images WHERE id = $1', [imageId]);
        return r.rows[0] ? { data: r.rows[0].data, mimeType: r.rows[0].mime_type } : null;
      }),
    saveEvent: (event, payload) => insertWebhookEvent(pool, event, payload),
    enqueue: async (webhookEventId) => {
      await inbound.add(
        'event',
        { webhookEventId },
        {
          jobId: webhookEventId,
          attempts: INBOUND_MAX_ATTEMPTS,
          backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: 1000,
          removeOnFail: 5000,
        },
      );
    },
    checkReady: async () => {
      await pool.query('SELECT 1');
      await redis.ping();
    },
  },
  {
    logger: {
      level: config.LOG_LEVEL,
      // Nunca se registran cuerpos ni cabeceras de firma.
      redact: ['req.headers["x-hub-signature-256"]', 'req.headers["tiktok-signature"]', 'req.headers.authorization'],
    },
  },
);

const shutdown = async () => {
  await app.close();
  await inbound.close();
  redis.disconnect();
  await pool.end();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await app.listen({ host: '0.0.0.0', port: config.GATEWAY_PORT });
