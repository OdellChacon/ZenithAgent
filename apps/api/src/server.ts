import { randomInt, randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  exchangeSignupCode,
  getPhoneInfo,
  registerPhone,
  requestSmbAppData,
  subscribeAppToWaba,
  WhatsAppOnboardingError,
  listWhatsAppTemplates,
  renderTemplateBody,
  createWhatsAppTemplate,
  uploadTemplateSample,
  createWhatsAppFlow,
  quoteFlowJson,
  QUOTE_FLOW,
  type ApprovedTemplate,
  type NewTemplate,
  WHATSAPP_AUDIO_MIME_TYPES,
  WHATSAPP_DOCUMENT_MIME_TYPES,
  WHATSAPP_MAX_AUDIO_BYTES,
  WHATSAPP_MAX_DOCUMENT_BYTES_IN,
  WHATSAPP_MAX_VIDEO_BYTES_IN,
  WHATSAPP_VIDEO_MIME_TYPES,
} from '@zenith/channel-whatsapp';
import {
  downloadCustomerMedia,
  exchangeLongLivedUserToken,
  getIceBreakers,
  ICE_BREAKER_QUESTION_MAX,
  ICE_BREAKERS_MAX,
  getMessengerWelcome,
  hideComment,
  listManagedPages,
  MESSENGER_WELCOME,
  META_LOGIN_SCOPES,
  META_MAX_IMAGE_BYTES,
  replyToCommentPublicly,
  sendPrivateReply,
  setIceBreakers,
  setMessengerWelcome,
  subscribePage,
} from '@zenith/channel-meta';
import {
  buildTikTokAuthUrl,
  downloadTikTokMedia,
  exchangeTikTokCode,
  sendTikTokCommentReply,
  TIKTOK_REQUIRED_SCOPES,
  type TikTokSendConfig,
} from '@zenith/channel-tiktok';
import { agentFileSpec, sniffFile, AGENT_FILE_MAX_BYTES, CATALOG_MAX_BYTES, catalogSendLimit } from './files.js';
import {
  COMMENT_PUBLIC_REPLY_DEFAULT,
  COMMENT_REPLY_DEFAULT,
  COMMENT_REPLY_WINDOW_MS,
  decryptCredentials,
  disconnectReasonLabel,
  dummyHash,
  encryptCredentials,
  messagingLimitLabel,
  outboundIdempotencyKey,
  qualityLabel,
  TEMPLATE_BLOCKING_EVENTS,
  TEMPLATE_PROBLEM_EVENTS,
  templateEventLabel,
  templateEventSentence,
  templateReasonLabel,
  verifyPassword,
  windowState,
  type Channel,
  type PanelEvent,
} from '@zenith/core';
import { recordCommentReply, withTenant, type Pool, type PoolClient } from '@zenith/db';

import {
  createLoginLimiter,
  createSession,
  findSession,
  revokeSession,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  type SessionUser,
} from './sessions.js';

export interface ApiDeps {
  pool: Pool;
  /** Encola el envío de mensajes de asesor. */
  enqueueOutbound(tenantId: string, outboundMessageIds: string[]): Promise<void>;
  /** Publica un evento al panel de un tenant. */
  publish(tenantId: string, event: PanelEvent): Promise<void>;
  /** Suscribe a los eventos de un tenant; devuelve la función para cancelar. */
  subscribe(tenantId: string, onEvent: (event: PanelEvent) => void): Promise<() => Promise<void>>;
  /** Cookie Secure: true en producción (https). */
  secureCookies: boolean;
  /** Para /healthz: revisa base de datos, Redis y que el worker siga vivo. */
  health?: () => Promise<Record<string, boolean>>;
  /** Acceso a Graph API con el token de cada número (para leer sus plantillas aprobadas). */
  graph?: { graphApiVersion: string; graphBaseUrl?: string; masterKey: Buffer; fetch?: typeof fetch };
  /** Alta de números con el registro insertado de Meta. Sin esto, el panel no ofrece conectar. */
  whatsappSignup?: WhatsAppSignupConfig;
  /** TikTok Business Messaging API. Sin esto, el panel no ofrece conectar TikTok. */
  tiktok?: TikTokConfig;
  now?: () => Date;
}

export interface TikTokConfig {
  appId: string;
  appSecret: string;
  /** "TikTok account holder authorization URL" de la app (portal de desarrolladores). */
  authUrl?: string;
  /** Redirect URL registrada en la app: la página /tiktok/conectar del panel. */
  redirectUri?: string;
  /** Solo para el simulador local. */
  apiBaseUrl?: string;
  masterKey: Buffer;
  masterKeyId?: string;
  /** Simulador local: se conecta la cuenta de prueba sin abrir TikTok. */
  simulated?: boolean;
  fetch?: typeof fetch;
}

export interface WhatsAppSignupConfig {
  appId: string;
  appSecret: string;
  /** Configuración de Facebook Login for Business (Embedded Signup). */
  configId: string;
  graphApiVersion: string;
  graphBaseUrl?: string;
  /** Clave para cifrar el token del número (ENCRYPTION_MASTER_KEY). */
  masterKey: Buffer;
  masterKeyId?: string;
  /** Solo con el simulador local: número que el panel conecta sin abrir el registro de Meta. */
  simulatedPhoneNumberId?: string;
  /** Configuración de Facebook Login for Business para conectar páginas (opcional). */
  pagesConfigId?: string;
  /** Solo con el simulador local: página que el panel conecta sin abrir el inicio de sesión de Meta. */
  simulatedPageId?: string;
  fetch?: typeof fetch;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: SessionUser;
  }
}

const CSRF_HEADER = 'x-zenith-csrf';
const UUID = z.string().uuid();

const err = (reply: FastifyReply, status: number, code: string, message: string) => reply.code(status).send({ error: { code, message } });

/**
 * API del panel de asesores. Toda consulta de datos del negocio pasa por withTenant con el
 * tenant de la sesión, así que RLS impide ver otro negocio aunque se adivine un id.
 */
export function buildApi(deps: ApiDeps): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024, trustProxy: true });
  void app.register(cookie);
  // Solo la ruta de archivos lee multipart; el resto de la API acepta JSON de hasta 64 KB.
  void app.register(multipart, { limits: { fileSize: AGENT_FILE_MAX_BYTES, files: 1, fields: 4, fieldSize: 4096 } });
  const now = () => deps.now?.() ?? new Date();
  // Por correo se frena la fuerza bruta contra una cuenta; por IP el límite es más alto porque
  // en una oficina todos los asesores salen por la misma IP.
  const emailLimiter = createLoginLimiter(10);
  const ipLimiter = createLoginLimiter(50);

  // Los cambios exigen una cabecera propia: un formulario de otro sitio no puede enviarla
  // sin una petición CORS previa, que esta API no permite.
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.headers[CSRF_HEADER] !== '1') {
      return err(reply, 403, 'csrf', 'Falta la cabecera de seguridad');
    }
    if (req.url.startsWith('/api/v1/auth/login')) return;
    req.user = (await findSession(deps.pool, req.cookies[SESSION_COOKIE])) ?? undefined;
    if (!req.user) return err(reply, 401, 'unauthenticated', 'Inicia sesión');
  });

  /**
   * Para el monitor externo (UptimeRobot o similar) y Docker: 200 si todo está bien, 503 si algo
   * falla. Solo dice qué parte falló, sin detalles internos.
   */
  app.get('/healthz', async (_req, reply) => {
    if (!deps.health) return { ok: true };
    let checks: Record<string, boolean>;
    try {
      checks = await deps.health();
    } catch {
      checks = { api: false };
    }
    const ok = Object.values(checks).every(Boolean);
    return reply.code(ok ? 200 : 503).header('cache-control', 'no-store').send({ ok, checks });
  });

  /**
   * Para el healthcheck de Docker: solo dice si este proceso responde. /healthz incluye al
   * worker y a Redis; si Docker usara ese, un worker caído marcaría también a la API como
   * enferma aunque el panel funcione.
   */
  app.get('/readyz', async (_req, reply) => reply.header('cache-control', 'no-store').send({ ok: true }));

  const user = (req: FastifyRequest) => req.user!;
  const tenant = <T>(req: FastifyRequest, fn: (c: PoolClient) => Promise<T>) => withTenant(deps.pool, user(req).tenantId, fn);

  // ---------------------------------------------------------------- sesión

  const loginSchema = z.object({ email: z.string().trim().toLowerCase().email().max(200), password: z.string().min(1).max(200) });

  app.post('/api/v1/auth/login', async (req, reply) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', 'Correo o contraseña inválidos');
    const { email, password } = parsed.data;
    const ipKey = `ip:${req.ip}`;
    const emailKey = `email:${email}`;
    if (ipLimiter.blocked(ipKey) || emailLimiter.blocked(emailKey)) {
      return err(reply, 429, 'too_many_attempts', 'Demasiados intentos. Prueba en unos minutos.');
    }

    const { rows } = await deps.pool.query<{ id: string; password_hash: string; tenant_id: string | null }>(
      `SELECT u.id, u.password_hash,
              (SELECT m.tenant_id FROM memberships m, LATERAL auth_tenant(m.tenant_id) t
                WHERE m.user_id = u.id AND t.status = 'active' ORDER BY m.created_at LIMIT 1) AS tenant_id
         FROM users u WHERE lower(u.email) = $1 AND u.status = 'active'`,
      [email],
    );
    const found = rows[0];
    const ok = await verifyPassword(password, found?.password_hash ?? (await dummyHash()));
    if (!found || !ok || !found.tenant_id) {
      ipLimiter.fail(ipKey);
      emailLimiter.fail(emailKey);
      return err(reply, 401, 'invalid_credentials', 'Correo o contraseña incorrectos');
    }
    emailLimiter.reset(emailKey);
    const session = await createSession(deps.pool, {
      userId: found.id,
      tenantId: found.tenant_id,
      ...(req.headers['user-agent'] ? { userAgent: req.headers['user-agent'] } : {}),
      ip: req.ip,
    });
    void reply.setCookie(SESSION_COOKIE, session.token, {
      httpOnly: true,
      secure: deps.secureCookies,
      sameSite: 'strict',
      path: '/',
      maxAge: Math.floor(SESSION_TTL_MS / 1000),
    });
    return { ok: true };
  });

  app.get('/api/v1/auth/me', async (req) => {
    const u = user(req);
    return { id: u.userId, name: u.name, email: u.email, role: u.role, tenant: { id: u.tenantId, name: u.tenantName } };
  });

  app.post('/api/v1/auth/logout', async (req, reply) => {
    await revokeSession(deps.pool, user(req).sessionId);
    void reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  // ---------------------------------------------------------------- bandeja

  const listSchema = z.object({ view: z.enum(['pending', 'mine', 'all']).default('pending') });

  app.get('/api/v1/conversations', async (req, reply) => {
    const parsed = listSchema.safeParse(req.query);
    if (!parsed.success) return err(reply, 400, 'invalid_input', 'Vista inválida');
    const { view } = parsed.data;
    const rows = await tenant(req, async (c) =>
      (
        await c.query(
          `SELECT c.id, ct.name AS contact_name, ca.channel, c.mode, c.status, c.assigned_user_id, u.name AS assigned_name,
                  c.window_expires_at, c.updated_at, c.agent_active_at,
                  lm.body AS last_body, lm.author AS last_author, lm.type AS last_type, lm.created_at AS last_at,
                  h.reason AS handoff_reason, h.summary AS handoff_summary, h.requested_at AS handoff_at
             FROM conversations c
             JOIN contacts ct ON ct.id = c.contact_id
             JOIN channel_accounts ca ON ca.id = c.channel_account_id
             LEFT JOIN users u ON u.id = c.assigned_user_id
             LEFT JOIN LATERAL (SELECT body, author, type, created_at FROM messages m
                                 WHERE m.conversation_id = c.id ORDER BY seq DESC LIMIT 1) lm ON true
             LEFT JOIN LATERAL (SELECT reason, summary, requested_at FROM handoffs h
                                 WHERE h.conversation_id = c.id AND h.returned_at IS NULL
                                 ORDER BY requested_at DESC LIMIT 1) h ON true
            WHERE c.status <> 'closed'
              AND CASE $1
                    WHEN 'pending' THEN c.mode = 'human' AND c.assigned_user_id IS NULL AND c.agent_active_at IS NULL
                    WHEN 'mine' THEN c.assigned_user_id = $2
                    ELSE true END
            ORDER BY CASE WHEN $1 = 'pending' THEN h.requested_at END ASC NULLS LAST, c.updated_at DESC
            LIMIT 100`,
          [view, user(req).userId],
        )
      ).rows,
    );
    return {
      items: rows.map((r) => ({
        id: r.id,
        contactName: r.contact_name ?? 'Cliente sin nombre',
        channel: r.channel,
        mode: r.mode,
        status: r.status,
        assignedTo: r.assigned_user_id ? { id: r.assigned_user_id, name: r.assigned_name } : null,
        agentPhoneAt: r.agent_active_at,
        lastMessage: r.last_at ? { body: r.last_body, author: r.last_author, type: r.last_type, at: r.last_at } : null,
        handoff: r.handoff_at ? { reason: r.handoff_reason, summary: r.handoff_summary, requestedAt: r.handoff_at } : null,
        windowExpiresAt: r.window_expires_at,
        updatedAt: r.updated_at,
      })),
    };
  });

  // ---------------------------------------------------------------- conversación

  async function loadConversation(c: PoolClient, id: string) {
    const { rows } = await c.query(
      `SELECT c.id, c.mode, c.status, c.assigned_user_id, u.name AS assigned_name, c.last_inbound_at, c.window_expires_at, c.agent_active_at,
              c.referral, ct.id AS contact_id, ct.name AS contact_name, ct.phone AS contact_phone, ct.tags AS contact_tags, ca.channel,
              (SELECT ci.external_user_id FROM contact_identities ci
                WHERE ci.contact_id = c.contact_id AND ci.channel = ca.channel LIMIT 1) AS recipient,
              (SELECT ci.profile->>'username' FROM contact_identities ci
                WHERE ci.contact_id = c.contact_id AND ci.profile ? 'username' LIMIT 1) AS contact_username
         FROM conversations c
         JOIN contacts ct ON ct.id = c.contact_id
         JOIN channel_accounts ca ON ca.id = c.channel_account_id
         LEFT JOIN users u ON u.id = c.assigned_user_id
        WHERE c.id = $1`,
      [id],
    );
    return rows[0] as
      | {
          id: string;
          mode: 'bot' | 'human';
          status: string;
          assigned_user_id: string | null;
          assigned_name: string | null;
          last_inbound_at: Date | null;
          window_expires_at: Date | null;
          agent_active_at: Date | null;
          referral: Record<string, string> | null;
          contact_id: string;
          contact_name: string | null;
          contact_phone: string | null;
          contact_tags: string[];
          channel: Channel;
          recipient: string | null;
          contact_username: string | null;
        }
      | undefined;
  }

  app.get<{ Params: { id: string } }>('/api/v1/conversations/:id', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Conversación no encontrada');
    const data = await tenant(req, async (c) => {
      const conv = await loadConversation(c, req.params.id);
      if (!conv) return null;
      const messages = (
        await c.query(
          `SELECT * FROM (
             SELECT m.id, m.direction, m.author, m.type, m.body, m.attachments, m.created_at, m.seq, su.name AS sent_by,
                    o.status AS delivery, m.edited_at, m.deleted_at, m.customer_reaction,
                    q.id AS q_id, q.author AS q_author, q.type AS q_type, q.attachments AS q_attachments,
                    CASE WHEN q.deleted_at IS NULL THEN q.body END AS q_body
               FROM messages m
               LEFT JOIN users su ON su.id = m.sent_by_user_id
               LEFT JOIN outbound_messages o ON o.message_id = m.id
               LEFT JOIN messages q ON q.id = m.reply_to_message_id
              WHERE m.conversation_id = $1 ORDER BY m.seq DESC LIMIT 200) recent
           ORDER BY seq`,
          [req.params.id],
        )
      ).rows;
      const handoff = (
        await c.query(
          `SELECT id, reason, summary, requested_at, taken_at, returned_at FROM handoffs
            WHERE conversation_id = $1 ORDER BY requested_at DESC LIMIT 1`,
          [req.params.id],
        )
      ).rows[0];
      // WhatsApp: el número tiene el formulario de cotización publicado (el asesor puede mandarlo).
      const quoteForm =
        conv.channel === 'whatsapp' &&
        Boolean(
          (
            await c.query(
              `SELECT 1 FROM conversations cv JOIN channel_accounts ca ON ca.id = cv.channel_account_id
                WHERE cv.id = $1 AND ca.wa_quote_flow_id IS NOT NULL AND ca.wa_quote_flow_status = 'published'`,
              [req.params.id],
            )
          ).rowCount,
        );
      return { conv, messages, handoff, quoteForm };
    });
    if (!data) return err(reply, 404, 'not_found', 'Conversación no encontrada');
    const { conv, messages, handoff, quoteForm } = data;
    return {
      id: conv.id,
      mode: conv.mode,
      status: conv.status,
      channel: conv.channel,
      /** WhatsApp: el asesor puede mandar el formulario de cotización. */
      quoteForm,
      contact: {
        id: conv.contact_id,
        name: conv.contact_name ?? 'Cliente sin nombre',
        phone: conv.contact_phone,
        /** Nombre de usuario de WhatsApp, si el cliente lo usa (puede no compartir su número). */
        username: conv.contact_username ?? null,
        tags: conv.contact_tags,
      },
      assignedTo: conv.assigned_user_id ? { id: conv.assigned_user_id, name: conv.assigned_name } : null,
      /** Cuándo escribió por última vez un asesor desde la app de WhatsApp Business. */
      agentPhoneAt: conv.agent_active_at,
      /** De dónde llegó el cliente (anuncio, enlace, publicación), si la plataforma lo avisó. */
      referral: conv.referral
        ? {
            source: conv.referral.source ?? 'other',
            adTitle: conv.referral.adTitle ?? null,
            adId: conv.referral.adId ?? null,
            ref: conv.referral.ref ?? null,
            photoUrl: conv.referral.photoUrl ?? null,
            prefilled: conv.referral.prefilled ?? null,
          }
        : null,
      window: {
        // Lo que puede hacer un asesor ahora: FREE = texto libre; fuera de eso, no se puede escribir.
        state: windowState({ channel: conv.channel, lastInboundAt: conv.last_inbound_at, now: now(), author: 'agent' }),
        expiresAt: conv.window_expires_at,
      },
      handoff: handoff
        ? { reason: handoff.reason, summary: handoff.summary, requestedAt: handoff.requested_at, takenAt: handoff.taken_at, returnedAt: handoff.returned_at }
        : null,
      messages: messages.map((m) => ({
        id: m.id,
        direction: m.direction,
        author: m.author,
        type: m.type,
        body: m.body,
        sentBy: m.sent_by,
        delivery: m.delivery,
        imageId: Array.isArray(m.attachments) ? (m.attachments[0]?.productImageId ?? null) : null,
        // Archivo que mandó un asesor desde el panel, o que mandó el cliente (se pide a Meta al abrirlo).
        file: presentFile(m.id, m.type, m.attachments),
        editedAt: m.edited_at,
        deletedAt: m.deleted_at,
        // 1 = mensaje de seguimiento del bot; 2 = plantilla de seguimiento.
        followup: Array.isArray(m.attachments) ? (m.attachments[0]?.followup ?? null) : null,
        // Instagram: respuesta a una historia del negocio o mención en la historia del cliente.
        story: Array.isArray(m.attachments)
          ? ((m.attachments as { story?: { kind?: string; url?: string } }[]).find((a) => a?.story)?.story ?? null)
          : null,
        // Respuesta privada a un comentario de Instagram (con el comentario original).
        commentReply: Array.isArray(m.attachments) && m.attachments[0]?.commentReply ? { commentText: (m.attachments[0].commentText as string) ?? '' } : null,
        // Carrusel de productos (Messenger e Instagram): todas las fotos, en orden.
        carousel:
          Array.isArray(m.attachments) && m.attachments.length > 1 && m.attachments[0]?.carousel
            ? (m.attachments as { productImageId?: string; title?: string }[]).flatMap((a) => (a.productImageId ? [{ imageId: a.productImageId, title: a.title ?? '' }] : []))
            : null,
        // Productos mostrados con el catálogo de Meta de WhatsApp (con carrito).
        catalogCart: Array.isArray(m.attachments) && m.attachments[0]?.catalog === true,
        // Opciones para tocar que el bot puso debajo del mensaje (botones o lista).
        options: Array.isArray(m.attachments) && Array.isArray(m.attachments[0]?.options) ? (m.attachments[0].options as string[]) : null,
        // WhatsApp: botón de enlace, formulario de cotización enviado o llenado, pedido del
        // carrito y producto del catálogo del que habla el cliente.
        link: Array.isArray(m.attachments) && m.attachments[0]?.link ? (m.attachments[0].link as { url: string; button: string }) : null,
        quoteForm: Array.isArray(m.attachments) && m.attachments[0]?.quoteForm === true,
        formReply: Array.isArray(m.attachments) && Boolean(m.attachments[0]?.form),
        order: Array.isArray(m.attachments) && m.attachments[0]?.order ? { items: ((m.attachments[0].order as { items?: unknown[] }).items ?? []).length } : null,
        product: Array.isArray(m.attachments) && m.attachments[0]?.product ? { name: String((m.attachments[0].product as { name?: string }).name ?? '') } : null,
        // Reacción del cliente a este mensaje (emoji), si la dejó.
        reaction: m.customer_reaction ?? null,
        // Mensaje que citó el cliente al responder (p. ej. una foto del bot).
        replyTo: m.q_id
          ? {
              id: m.q_id,
              author: m.q_author,
              type: m.q_type,
              body: m.q_body,
              imageId: Array.isArray(m.q_attachments) ? (m.q_attachments[0]?.productImageId ?? null) : null,
              catalogTitle: Array.isArray(m.q_attachments) && m.q_attachments[0]?.catalogId ? (m.q_attachments[0]?.title ?? null) : null,
            }
          : null,
        at: m.created_at,
      })),
    };
  });

  /** Archivo de un mensaje para el panel: dónde verlo, nombre y tipo. */
  function presentFile(messageId: string, type: string, attachments: unknown) {
    const a = Array.isArray(attachments) ? (attachments[0] as Record<string, unknown> | undefined) : undefined;
    if (!a) return null;
    const name = typeof a.filename === 'string' ? a.filename : null;
    const mimeType = typeof a.mimeType === 'string' ? a.mimeType : null;
    // mediaType en el adjunto: la foto del encabezado de una plantilla (el mensaje es "template").
    if (typeof a.fileId === 'string') return { url: `/api/v1/files/${a.fileId}`, name, mimeType, mediaType: typeof a.mediaType === 'string' ? a.mediaType : type };
    if (typeof a.catalogId === 'string') return { url: `/api/v1/catalogs/${a.catalogId}/file`, name, mimeType, mediaType: type };
    if ((typeof a.externalMediaId === 'string' && a.externalMediaId) || typeof a.url === 'string') {
      return { url: `/api/v1/messages/${messageId}/media`, name, mimeType, mediaType: typeof a.type === 'string' ? a.type : type };
    }
    return null;
  }

  /**
   * Lo que puede escribir un asesor ahora. En WhatsApp, fuera de 24 h solo plantillas; en
   * Messenger e Instagram, hasta 7 días con la etiqueta Human Agent.
   */
  const agentCanWrite = (channel: Channel, window: ReturnType<typeof windowState>) =>
    window === 'FREE' || (window === 'HUMAN_AGENT_ONLY' && (channel === 'messenger' || channel === 'instagram'));

  const windowClosedMessage = (channel: Channel) =>
    channel === 'whatsapp'
      ? 'Pasaron más de 24 h desde el último mensaje del cliente: WhatsApp solo permite plantillas aprobadas.'
      : channel === 'tiktok'
        ? 'Pasaron más de 48 h desde el último mensaje del cliente: TikTok no deja escribirle hasta que vuelva a escribir.'
        : 'Pasaron más de 7 días desde el último mensaje del cliente: Meta no deja escribirle hasta que vuelva a escribir.';

  /** Solo quien tiene la conversación (o un administrador) puede actuar sobre ella. */
  const canAct = (u: SessionUser, assigned: string | null) => assigned === u.userId || u.role !== 'agent';

  app.post<{ Params: { id: string } }>('/api/v1/conversations/:id/take', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Conversación no encontrada');
    const u = user(req);
    const result = await tenant(req, async (c) => {
      const conv = await loadConversation(c, req.params.id);
      if (!conv) return 'not_found' as const;
      if (conv.assigned_user_id && conv.assigned_user_id !== u.userId && u.role === 'agent') return 'taken' as const;
      await c.query(`UPDATE conversations SET mode = 'human', assigned_user_id = $2, status = 'open', updated_at = now() WHERE id = $1`, [
        conv.id,
        u.userId,
      ]);
      await c.query(`UPDATE handoffs SET taken_by = $2, taken_at = now() WHERE conversation_id = $1 AND returned_at IS NULL AND taken_at IS NULL`, [
        conv.id,
        u.userId,
      ]);
      return 'ok' as const;
    });
    if (result === 'not_found') return err(reply, 404, 'not_found', 'Conversación no encontrada');
    if (result === 'taken') return err(reply, 409, 'already_taken', 'Otro asesor ya atiende esta conversación');
    await deps.publish(u.tenantId, { type: 'conversation.updated', conversationId: req.params.id });
    return { ok: true };
  });

  const sendSchema = z.object({ text: z.string().trim().min(1).max(4096), clientId: z.string().uuid().optional() });

  app.post<{ Params: { id: string } }>('/api/v1/conversations/:id/messages', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Conversación no encontrada');
    const parsed = sendSchema.safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', 'Escribe un mensaje (máximo 4096 caracteres)');
    const u = user(req);
    const clientId = parsed.data.clientId ?? randomUUID();
    const result = await tenant(req, async (c) => {
      const conv = await loadConversation(c, req.params.id);
      if (!conv) return { error: 'not_found' as const };
      if (conv.assigned_user_id !== u.userId) return { error: 'not_assigned' as const };
      if (!conv.recipient) return { error: 'no_recipient' as const };
      const window = windowState({ channel: conv.channel, lastInboundAt: conv.last_inbound_at, now: now(), author: 'agent' });
      // Por ahora solo texto libre: las plantillas de WhatsApp y la etiqueta Human Agent llegan después.
      if (!agentCanWrite(conv.channel, window)) return { error: 'window_closed' as const, window, channel: conv.channel };

      const key = outboundIdempotencyKey(conv.id, clientId, `agent:${u.userId}`);
      const existing = await findOutboundByKey(c, key);
      if (existing.rows[0]) return { id: existing.rows[0].id, duplicate: true };

      const message = await c.query<{ id: string }>(
        `INSERT INTO messages (tenant_id, conversation_id, direction, author, type, body, sent_by_user_id)
         VALUES ($1, $2, 'out', 'agent', 'text', $3, $4) RETURNING id`,
        [u.tenantId, conv.id, parsed.data.text, u.userId],
      );
      const outbound = await c.query<{ id: string }>(
        `INSERT INTO outbound_messages (tenant_id, conversation_id, message_id, idempotency_key, channel, payload)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [
          u.tenantId,
          conv.id,
          message.rows[0]!.id,
          key,
          conv.channel,
          JSON.stringify({ kind: 'text', text: parsed.data.text, to: conv.recipient, author: 'agent' }),
        ],
      );
      await c.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [conv.id]);
      return { id: outbound.rows[0]!.id, duplicate: false };
    });

    if ('error' in result) {
      switch (result.error) {
        case 'not_found':
          return err(reply, 404, 'not_found', 'Conversación no encontrada');
        case 'not_assigned':
          return err(reply, 409, 'not_assigned', 'Toma la conversación antes de responder');
        case 'no_recipient':
          return err(reply, 409, 'no_recipient', 'No se encontró el destinatario de esta conversación');
        case 'window_closed':
          return err(reply, 409, 'window_closed', windowClosedMessage(result.channel));
      }
    }
    if (!result.duplicate) {
      await deps.enqueueOutbound(u.tenantId, [result.id]);
      await deps.publish(u.tenantId, { type: 'message.new', conversationId: req.params.id, direction: 'out', author: 'agent' });
    }
    return { ok: true };
  });

  // ---------------------------------------------------------------- plantillas (fuera de las 24 h)

  /** Plantillas aprobadas por número, guardadas unos minutos para no pedírselas a Meta cada vez. */
  const templateCache = new Map<string, { at: number; items: ApprovedTemplate[] }>();
  const TEMPLATE_TTL_MS = 5 * 60_000;

  async function approvedTemplates(c: PoolClient, conversationId: string): Promise<ApprovedTemplate[] | { error: string }> {
    const g = deps.graph;
    if (!g) return { error: 'El servidor no tiene configurado el acceso a Meta (META_GRAPH_API_VERSION y ENCRYPTION_MASTER_KEY).' };
    const { rows } = await c.query<{ id: string; waba_id: string | null; credentials_enc: Buffer | null }>(
      `SELECT ca.id, ca.waba_id, ca.credentials_enc FROM conversations c JOIN channel_accounts ca ON ca.id = c.channel_account_id WHERE c.id = $1`,
      [conversationId],
    );
    const acc = rows[0];
    if (!acc) return { error: 'Conversación no encontrada' };
    const cached = templateCache.get(acc.id);
    if (cached && Date.now() - cached.at < TEMPLATE_TTL_MS) return cached.items;
    if (!acc.waba_id || !acc.credentials_enc) return { error: 'Este número no tiene su cuenta de WhatsApp Business registrada: vuelva a conectarlo desde la sección WhatsApp.' };
    let token: string;
    try {
      token = (JSON.parse(decryptCredentials(acc.credentials_enc, g.masterKey, acc.id)) as { accessToken?: string }).accessToken ?? '';
    } catch {
      token = '';
    }
    if (!token) return { error: 'No se pudieron leer las credenciales del número: vuelva a conectarlo.' };
    try {
      const items = await listWhatsAppTemplates(
        { graphApiVersion: g.graphApiVersion, ...(g.graphBaseUrl ? { graphBaseUrl: g.graphBaseUrl } : {}), ...(g.fetch ? { fetch: g.fetch } : {}) },
        token,
        acc.waba_id,
      );
      templateCache.set(acc.id, { at: Date.now(), items });
      return items;
    } catch (e) {
      return { error: `Meta no devolvió las plantillas: ${(e as Error).message}` };
    }
  }

  app.get<{ Params: { id: string } }>('/api/v1/conversations/:id/templates', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Conversación no encontrada');
    const result = await tenant(req, (c) => approvedTemplates(c, req.params.id));
    if ('error' in result) return err(reply, 503, 'templates_unavailable', result.error);
    return { items: result };
  });

  // Meta no admite saltos de línea, tabulaciones ni más de 4 espacios seguidos en los valores.
  const templateParam = z
    .string()
    .transform((v) => v.trim())
    .pipe(
      z
        .string()
        .min(1, 'Completa todos los datos de la plantilla')
        .max(200, 'Cada dato de la plantilla tiene como máximo 200 caracteres')
        .refine((v) => !/[\n\r\t]| {4,}/.test(v), 'Los datos de la plantilla no pueden tener saltos de línea ni muchos espacios seguidos'),
    );
  const templateSendSchema = z
    .object({
      name: z.string().min(1).max(512),
      language: z.string().min(2).max(15),
      params: z.array(templateParam).max(20),
      clientId: z.string().uuid().optional(),
    })
    .strict();

  /**
   * El asesor manda una plantilla aprobada. Si la plantilla lleva foto en el encabezado, se
   * manda como multipart: los datos en el campo "template" (JSON) y la foto (JPG o PNG) aparte.
   */
  app.post<{ Params: { id: string } }>('/api/v1/conversations/:id/templates', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Conversación no encontrada');
    let input: unknown = req.body;
    let image: { data: Buffer; filename: string } | null = null;
    if (req.isMultipart()) {
      let raw: string | undefined;
      try {
        for await (const part of req.parts()) {
          if (part.type === 'file') image = { data: await part.toBuffer(), filename: part.filename };
          else if (part.fieldname === 'template' && typeof part.value === 'string') raw = part.value;
        }
      } catch (e) {
        if ((e as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') return err(reply, 413, 'file_too_large', 'La foto supera los 5 MB');
        return err(reply, 400, 'invalid_input', 'No se pudo leer la foto');
      }
      try {
        input = JSON.parse(raw ?? '');
      } catch {
        return err(reply, 400, 'invalid_input', 'Faltan los datos de la plantilla');
      }
    }
    const parsed = templateSendSchema.safeParse(input);
    if (!parsed.success) return err(reply, 400, 'invalid_input', parsed.error.issues[0]?.message ?? 'Datos inválidos');
    const v = parsed.data;
    // La foto del encabezado: WhatsApp acepta JPG o PNG de hasta 5 MB.
    const sniffedImage = image ? sniffFile(image.data, image.filename) : null;
    if (image && (!sniffedImage || !['image/jpeg', 'image/png'].includes(sniffedImage.mimeType))) {
      return err(reply, 415, 'unsupported_file', 'La foto del encabezado debe ser JPG o PNG');
    }
    if (image && image.data.length > 5 * 1024 * 1024) return err(reply, 413, 'file_too_large', 'La foto supera los 5 MB');
    const u = user(req);
    const clientId = v.clientId ?? randomUUID();
    const result = await tenant(req, async (c) => {
      const conv = await loadConversation(c, req.params.id);
      if (!conv) return { error: 'not_found' as const };
      if (conv.assigned_user_id !== u.userId) return { error: 'not_assigned' as const };
      if (!conv.recipient) return { error: 'no_recipient' as const };
      const list = await approvedTemplates(c, conv.id);
      if ('error' in list) return { error: 'unavailable' as const, message: list.error };
      const tpl = list.find((t) => t.name === v.name && t.language === v.language);
      if (!tpl) return { error: 'unknown_template' as const };
      if (v.params.length !== tpl.params) return { error: 'bad_params' as const, expected: tpl.params };
      if (tpl.headerImage && !image) return { error: 'needs_image' as const };

      const key = outboundIdempotencyKey(conv.id, clientId, `agent-template:${u.userId}`);
      const existing = await findOutboundByKey(c, key);
      if (existing.rows[0]) return { id: existing.rows[0].id, duplicate: true };

      let headerFileId: string | null = null;
      if (tpl.headerImage && image && sniffedImage) {
        const file = await c.query<{ id: string }>(
          `INSERT INTO message_files (tenant_id, conversation_id, uploaded_by, media_type, mime_type, filename, bytes, sha256, data)
           VALUES ($1, $2, $3, 'image', $4, $5, $6, $7, $8) RETURNING id`,
          [u.tenantId, conv.id, u.userId, sniffedImage.mimeType, sniffedImage.filename, image.data.length, createHash('sha256').update(image.data).digest('hex'), image.data],
        );
        headerFileId = file.rows[0]!.id;
      }
      const body = [tpl.header, renderTemplateBody(tpl.body, v.params)].filter(Boolean).join('\n\n');
      const attachments = headerFileId
        ? [{ fileId: headerFileId, filename: sniffedImage!.filename, mimeType: sniffedImage!.mimeType, mediaType: 'image', template: tpl.name }]
        : [];
      const message = await c.query<{ id: string }>(
        `INSERT INTO messages (tenant_id, conversation_id, direction, author, type, body, attachments, sent_by_user_id)
         VALUES ($1, $2, 'out', 'agent', 'template', $3, $4, $5) RETURNING id`,
        [u.tenantId, conv.id, body, JSON.stringify(attachments), u.userId],
      );
      const outbound = await c.query<{ id: string }>(
        `INSERT INTO outbound_messages (tenant_id, conversation_id, message_id, idempotency_key, channel, payload)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [
          u.tenantId,
          conv.id,
          message.rows[0]!.id,
          key,
          conv.channel,
          JSON.stringify({
            kind: 'template',
            name: tpl.name,
            language: tpl.language,
            bodyParams: v.params,
            ...(headerFileId ? { headerFileId } : {}),
            to: conv.recipient,
            author: 'agent',
          }),
        ],
      );
      await c.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [conv.id]);
      return { id: outbound.rows[0]!.id, duplicate: false };
    });

    if ('error' in result) {
      switch (result.error) {
        case 'not_found':
          return err(reply, 404, 'not_found', 'Conversación no encontrada');
        case 'not_assigned':
          return err(reply, 409, 'not_assigned', 'Toma la conversación antes de responder');
        case 'no_recipient':
          return err(reply, 409, 'no_recipient', 'No se encontró el destinatario de esta conversación');
        case 'unavailable':
          return err(reply, 503, 'templates_unavailable', result.message);
        case 'unknown_template':
          return err(reply, 400, 'unknown_template', 'Esa plantilla no está aprobada para este número');
        case 'bad_params':
          return err(reply, 400, 'invalid_input', `La plantilla pide ${result.expected} ${result.expected === 1 ? 'dato' : 'datos'}`);
        case 'needs_image':
          return err(reply, 400, 'invalid_input', 'Esta plantilla lleva una foto arriba: elige la foto antes de enviarla');
      }
    }
    if (!result.duplicate) {
      await deps.enqueueOutbound(u.tenantId, [result.id]);
      await deps.publish(u.tenantId, { type: 'message.new', conversationId: req.params.id, direction: 'out', author: 'agent' });
    }
    return { ok: true, outboundMessageId: result.id };
  });

  // ---------------------------------------------------------------- crear plantillas

  /** "Recordatorio de cotización" → "recordatorio_de_cotizacion" (como pide Meta). */
  const templateSlug = (s: string) =>
    s
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 60);

  const newTemplateSchema = z
    .object({
      name: z.string().trim().min(3, 'Ponle un nombre al mensaje (al menos 3 letras)').max(60, 'El nombre tiene como máximo 60 caracteres'),
      category: z.enum(['MARKETING', 'UTILITY'], { message: 'Elige para qué es el mensaje' }),
      language: z.string().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/).default('es'),
      header: z.discriminatedUnion('type', [
        z.object({ type: z.literal('none') }),
        z.object({ type: z.literal('text'), text: z.string().trim().min(1, 'Escribe el título').max(60, 'El título tiene como máximo 60 caracteres') }),
        z.object({ type: z.literal('image') }),
      ]),
      body: z.string().trim().min(1, 'Escribe el mensaje').max(1024, 'El mensaje tiene como máximo 1024 caracteres'),
      examples: z.array(z.string().trim().min(1, 'Completa el ejemplo de cada dato').max(200)).max(20),
      footer: z.string().trim().max(60, 'La nota de abajo tiene como máximo 60 caracteres').optional(),
      buttons: z.array(z.string().trim().min(1, 'Un botón está vacío').max(25, 'Cada botón tiene como máximo 25 caracteres')).max(10, 'Hasta 10 botones').default([]),
    })
    .superRefine((v, ctx) => {
      const nums = [...v.body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1]));
      const n = nums.length ? Math.max(...nums) : 0;
      if (nums.length && new Set(nums).size !== n) {
        ctx.addIssue({ code: 'custom', message: 'Los datos variables van en orden: {{1}}, {{2}}, {{3}}…, sin saltarse ninguno' });
      }
      if (v.examples.length !== n) ctx.addIssue({ code: 'custom', message: `Escribe un ejemplo para cada dato variable (${n})` });
      if (/^\s*\{\{\s*\d+\s*\}\}|\{\{\s*\d+\s*\}\}[\s.!?]*$/.test(v.body)) {
        ctx.addIssue({ code: 'custom', message: 'WhatsApp no acepta que el mensaje empiece o termine con un dato variable' });
      }
      if (new Set(v.buttons.map((b) => b.toLowerCase())).size !== v.buttons.length) ctx.addIssue({ code: 'custom', message: 'Hay dos botones iguales' });
    });

  /**
   * Crea un mensaje predefinido (plantilla) y lo manda a revisión de WhatsApp. Solo el dueño o un
   * administrador. Multipart: los datos en "template" (JSON) y, si lleva foto arriba, la foto de
   * ejemplo. Queda "en revisión"; cuando WhatsApp la aprueba o rechaza, avisa por webhook.
   */
  app.post('/api/v1/whatsapp/templates', async (req, reply) => {
    const u = user(req);
    if (u.role === 'agent') return err(reply, 403, 'forbidden', 'Solo el dueño o un administrador puede crear mensajes predefinidos');
    const g = deps.graph;
    if (!g) return err(reply, 503, 'unavailable', 'El servidor no tiene configurado el acceso a Meta.');
    let raw: unknown = req.body;
    let image: { data: Buffer; filename: string } | null = null;
    if (req.isMultipart()) {
      let json: string | undefined;
      try {
        for await (const part of req.parts()) {
          if (part.type === 'file') image = { data: await part.toBuffer(), filename: part.filename };
          else if (part.fieldname === 'template' && typeof part.value === 'string') json = part.value;
        }
        raw = JSON.parse(json ?? '');
      } catch {
        return err(reply, 400, 'invalid_input', 'No se pudieron leer los datos del mensaje');
      }
    }
    const parsed = newTemplateSchema.safeParse(raw);
    if (!parsed.success) return err(reply, 400, 'invalid_input', parsed.error.issues[0]?.message ?? 'Datos inválidos');
    const v = parsed.data;
    const name = templateSlug(v.name);
    if (!name) return err(reply, 400, 'invalid_input', 'El nombre tiene que tener letras o números');
    let sample: { data: Buffer; mimeType: string; filename: string } | null = null;
    if (v.header.type === 'image') {
      const sniffed = image ? sniffFile(image.data, image.filename) : null;
      if (!image || !sniffed || !['image/jpeg', 'image/png'].includes(sniffed.mimeType)) {
        return err(reply, 400, 'invalid_input', 'Elige una foto de ejemplo (JPG o PNG) para la parte de arriba');
      }
      if (image.data.length > 5 * 1024 * 1024) return err(reply, 413, 'file_too_large', 'La foto supera los 5 MB');
      sample = { data: image.data, mimeType: sniffed.mimeType, filename: sniffed.filename };
    }

    const acc = await tenant(req, async (c) =>
      (
        await c.query<{ id: string; waba_id: string | null; credentials_enc: Buffer | null }>(
          `SELECT id, waba_id, credentials_enc FROM channel_accounts
            WHERE channel = 'whatsapp' AND status = 'active' AND waba_id IS NOT NULL AND credentials_enc IS NOT NULL
            ORDER BY connected_at LIMIT 1`,
        )
      ).rows[0],
    );
    if (!acc?.waba_id || !acc.credentials_enc) return err(reply, 409, 'no_account', 'Primero hay que conectar un número de WhatsApp');
    let token = '';
    try {
      token = (JSON.parse(decryptCredentials(acc.credentials_enc, g.masterKey, acc.id)) as { accessToken?: string }).accessToken ?? '';
    } catch {
      token = '';
    }
    if (!token) return err(reply, 409, 'no_account', 'No se pudieron leer las credenciales del número: vuelva a conectarlo.');
    const graph = { graphApiVersion: g.graphApiVersion, ...(g.graphBaseUrl ? { graphBaseUrl: g.graphBaseUrl } : {}), ...(g.fetch ? { fetch: g.fetch } : {}) };

    let created: { id: string; status: string; category: string };
    try {
      let header: NewTemplate['header'];
      if (v.header.type === 'text') header = { type: 'text', text: v.header.text };
      if (v.header.type === 'image') {
        const appId = deps.whatsappSignup?.appId;
        if (!appId) return err(reply, 503, 'unavailable', 'Falta configurar la app de Meta en el servidor (META_APP_ID) para subir la foto.');
        header = { type: 'image', handle: await uploadTemplateSample(graph, token, appId, sample!.data, sample!.mimeType, sample!.filename) };
      }
      created = await createWhatsAppTemplate(graph, token, acc.waba_id, {
        name,
        language: v.language,
        category: v.category,
        ...(header ? { header } : {}),
        body: v.body,
        examples: v.examples,
        ...(v.footer ? { footer: v.footer } : {}),
        buttons: v.buttons,
      });
    } catch (e) {
      req.log.warn({ err: (e as Error).message }, 'Meta rechazó la plantilla nueva');
      return err(reply, 502, 'meta_rejected', `WhatsApp no aceptó el mensaje: ${(e as Error).message}`);
    }
    // Queda en la lista como "en revisión" hasta que WhatsApp avise si la aprobó.
    await tenant(req, (c) =>
      c.query(
        `INSERT INTO whatsapp_template_status (tenant_id, waba_id, name, language, event, category, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, now())
         ON CONFLICT (tenant_id, waba_id, name, language) DO UPDATE SET event = EXCLUDED.event, category = EXCLUDED.category, updated_at = now()`,
        [u.tenantId, acc.waba_id, name, v.language, created.status.slice(0, 40) || 'PENDING', created.category.slice(0, 40)],
      ),
    );
    templateCache.delete(acc.id);
    req.log.info({ name, userId: u.userId }, 'plantilla enviada a revisión');
    await deps.publish(u.tenantId, { type: 'channel.updated' });
    return { ok: true, name, status: created.status };
  });

  // ---------------------------------------------------------------- archivos del asesor

  const fileFieldsSchema = z.object({
    caption: z.string().trim().max(1024, 'El texto que acompaña al archivo tiene como máximo 1024 caracteres').optional(),
    clientId: z.string().uuid().optional(),
  });

  /**
   * El asesor manda una foto, un video o un documento (multipart: caption y clientId antes del
   * archivo). Se revisa el tipo real por su contenido, no por el nombre, y que el canal lo admita.
   */
  app.post<{ Params: { id: string } }>('/api/v1/conversations/:id/files', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Conversación no encontrada');
    if (!req.isMultipart()) return err(reply, 415, 'unsupported_media_type', 'Se espera un archivo (multipart/form-data)');
    const u = user(req);
    const fields: Record<string, string> = {};
    let upload: { data: Buffer; filename: string } | null = null;
    try {
      for await (const part of req.parts()) {
        if (part.type === 'file') {
          const data = await part.toBuffer();
          upload = { data, filename: part.filename };
        } else if (typeof part.value === 'string') {
          fields[part.fieldname] = part.value;
        }
      }
    } catch (e) {
      if ((e as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') {
        return err(reply, 413, 'file_too_large', `El archivo supera los ${AGENT_FILE_MAX_BYTES / 1024 / 1024} MB`);
      }
      return err(reply, 400, 'invalid_input', 'No se pudo leer el archivo');
    }
    if (!upload || !upload.data.length) return err(reply, 400, 'invalid_input', 'Adjunta un archivo');
    const parsedFields = fileFieldsSchema.safeParse(fields);
    if (!parsedFields.success) return err(reply, 400, 'invalid_input', parsedFields.error.issues[0]?.message ?? 'Datos inválidos');
    const { caption, clientId = randomUUID() } = parsedFields.data;

    const sniffed = sniffFile(upload.data, upload.filename);
    if (!sniffed) {
      return err(reply, 415, 'unsupported_file', 'Ese tipo de archivo no se puede enviar. Usa una foto (JPG o PNG), un video MP4 o un PDF, Word, Excel, PowerPoint o texto.');
    }
    const data = upload.data;

    const result = await tenant(req, async (c) => {
      const conv = await loadConversation(c, req.params.id);
      if (!conv) return { error: 'not_found' as const };
      if (conv.assigned_user_id !== u.userId) return { error: 'not_assigned' as const };
      if (!conv.recipient) return { error: 'no_recipient' as const };
      const window = windowState({ channel: conv.channel, lastInboundAt: conv.last_inbound_at, now: now(), author: 'agent' });
      if (!agentCanWrite(conv.channel, window)) return { error: 'window_closed' as const, channel: conv.channel };
      const spec = agentFileSpec(conv.channel, sniffed.mimeType);
      if (!spec) return { error: 'channel_unsupported' as const };
      if (data.length > spec.maxBytes) return { error: 'too_large' as const, maxBytes: spec.maxBytes };

      const key = outboundIdempotencyKey(conv.id, clientId, `agent-file:${u.userId}`);
      const existing = await findOutboundByKey(c, key);
      if (existing.rows[0]) return { id: existing.rows[0].id, duplicate: true };

      const file = await c.query<{ id: string }>(
        `INSERT INTO message_files (tenant_id, conversation_id, uploaded_by, media_type, mime_type, filename, bytes, sha256, data)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [u.tenantId, conv.id, u.userId, spec.mediaType, sniffed.mimeType, sniffed.filename, data.length, createHash('sha256').update(data).digest('hex'), data],
      );
      const fileId = file.rows[0]!.id;
      const message = await c.query<{ id: string }>(
        `INSERT INTO messages (tenant_id, conversation_id, direction, author, type, body, attachments, sent_by_user_id)
         VALUES ($1, $2, 'out', 'agent', $3, $4, $5, $6) RETURNING id`,
        [u.tenantId, conv.id, spec.mediaType, caption || null, JSON.stringify([{ fileId, filename: sniffed.filename, mimeType: sniffed.mimeType }]), u.userId],
      );
      const outbound = await c.query<{ id: string }>(
        `INSERT INTO outbound_messages (tenant_id, conversation_id, message_id, idempotency_key, channel, payload)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [
          u.tenantId,
          conv.id,
          message.rows[0]!.id,
          key,
          conv.channel,
          JSON.stringify({ kind: 'file', fileId, ...(caption ? { caption } : {}), to: conv.recipient, author: 'agent' }),
        ],
      );
      await c.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [conv.id]);
      return { id: outbound.rows[0]!.id, duplicate: false };
    });

    if ('error' in result) {
      switch (result.error) {
        case 'not_found':
          return err(reply, 404, 'not_found', 'Conversación no encontrada');
        case 'not_assigned':
          return err(reply, 409, 'not_assigned', 'Toma la conversación antes de responder');
        case 'no_recipient':
          return err(reply, 409, 'no_recipient', 'No se encontró el destinatario de esta conversación');
        case 'window_closed':
          return err(reply, 409, 'window_closed', windowClosedMessage(result.channel));
        case 'channel_unsupported':
          return err(reply, 415, 'unsupported_file', 'Este canal no admite ese tipo de archivo');
        case 'too_large':
          return err(reply, 413, 'file_too_large', `En este canal el archivo puede pesar hasta ${Math.round(result.maxBytes / 1024 / 1024)} MB`);
      }
    }
    if (!result.duplicate) {
      await deps.enqueueOutbound(u.tenantId, [result.id]);
      await deps.publish(u.tenantId, { type: 'message.new', conversationId: req.params.id, direction: 'out', author: 'agent' });
    }
    return { ok: true };
  });

  /**
   * Busca un envío por su clave de idempotencia. Antes toma un candado de la transacción sobre la
   * clave: si el panel reintenta el mismo envío dos veces a la vez, el segundo espera a que el
   * primero termine y lo encuentra, en vez de chocar con la restricción única (500).
   */
  const findOutboundByKey = async (c: PoolClient, key: string) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
    return c.query<{ id: string }>('SELECT id FROM outbound_messages WHERE idempotency_key = $1', [key]);
  };

  /** RFC 6266: nombre del archivo en la descarga, sin romper la cabecera con caracteres raros. */
  const disposition = (kind: 'inline' | 'attachment', name: string | null) => {
    if (!name) return kind;
    const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
    return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
  };

  /** Cabeceras para servir un archivo que no controlamos: nunca se ejecuta en el origen del panel. */
  const sendFile = (reply: FastifyReply, data: Buffer, mimeType: string, name: string | null, inline: boolean) =>
    reply
      .header('content-type', mimeType)
      .header('content-disposition', disposition(inline ? 'inline' : 'attachment', name))
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('cache-control', 'private, max-age=3600')
      .send(data);

  const INLINE_TYPES = /^(image\/(jpeg|png|webp)|video\/(mp4|3gpp)|audio\/.+)$/;

  // ---------------------------------------------------------------- catálogos

  type CatalogRow = {
    id: string;
    title: string;
    description: string | null;
    media_type: 'image' | 'video' | 'document';
    mime_type: string;
    filename: string;
    bytes: number;
    category: string | null;
    default_message: string | null;
    bot_enabled: boolean;
    created_at: Date;
    updated_at: Date;
    /** Solo en el listado: envíos que llegaron a salir (asesores y bot). */
    sent_count?: number;
    bot_sent_count?: number;
    last_sent_at?: Date | null;
  };
  const CATALOG_COLUMNS = 'id, title, description, media_type, mime_type, filename, bytes, category, default_message, bot_enabled, created_at, updated_at';
  const presentCatalog = (r: CatalogRow) => ({
    id: r.id,
    title: r.title,
    description: r.description,
    category: r.category,
    defaultMessage: r.default_message,
    botEnabled: r.bot_enabled,
    mediaType: r.media_type,
    mimeType: r.mime_type,
    filename: r.filename,
    bytes: r.bytes,
    url: `/api/v1/catalogs/${r.id}/file`,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    usage: { sent: r.sent_count ?? 0, byBot: r.bot_sent_count ?? 0, lastSentAt: r.last_sent_at ?? null },
  });
  const canManageCatalogs = (req: FastifyRequest) => user(req).role !== 'agent';
  const botCanSendCatalogs = async (c: PoolClient) =>
    Boolean((await c.query<{ bot_can_send: boolean }>('SELECT bot_can_send FROM catalog_settings')).rows[0]?.bot_can_send);

  app.get('/api/v1/catalogs', async (req) => {
    const { rows, botCanSend } = await tenant(req, async (c) => ({
      // Cuántas veces salió cada catálogo: los envíos quedan en outbound_messages (índice por catalogId).
      rows: (
        await c.query<CatalogRow>(
          `SELECT ${CATALOG_COLUMNS.split(', ').map((col) => `k.${col}`).join(', ')},
                  coalesce(u.sent, 0)::int AS sent_count, coalesce(u.by_bot, 0)::int AS bot_sent_count, u.last_sent_at
             FROM catalogs k
             LEFT JOIN LATERAL (
               SELECT count(*) AS sent, count(*) FILTER (WHERE o.payload->>'author' = 'bot') AS by_bot, max(o.created_at) AS last_sent_at
                 FROM outbound_messages o
                WHERE o.tenant_id = k.tenant_id AND o.payload->>'kind' = 'catalog' AND o.payload->>'catalogId' = k.id::text
                  AND o.status IN ('sent', 'delivered', 'read')
             ) u ON true
            WHERE k.archived_at IS NULL
            ORDER BY k.created_at DESC
            LIMIT 200`,
        )
      ).rows,
      botCanSend: await botCanSendCatalogs(c),
    }));
    const categories = [...new Set(rows.map((r) => r.category).filter((x): x is string => Boolean(x)))].sort((a, b) => a.localeCompare(b, 'es'));
    return { items: rows.map(presentCatalog), categories, canManage: canManageCatalogs(req), botCanSend };
  });

  /** Si el bot puede mandar catálogos por su cuenta. Lo decide el dueño o un administrador. */
  app.put('/api/v1/catalogs/settings', async (req, reply) => {
    if (!canManageCatalogs(req)) return err(reply, 403, 'forbidden', 'Solo el dueño o un administrador puede cambiar esto');
    const parsed = z.object({ botCanSend: z.boolean() }).strict().safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', 'Indica si el bot puede mandar catálogos');
    const u = user(req);
    await tenant(req, (c) =>
      c.query(
        `INSERT INTO catalog_settings (tenant_id, bot_can_send, updated_by) VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id) DO UPDATE SET bot_can_send = EXCLUDED.bot_can_send, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [u.tenantId, parsed.data.botCanSend, u.userId],
      ),
    );
    return { ok: true, botCanSend: parsed.data.botCanSend };
  });

  const catalogTitle = z.string().trim().min(1, 'Ponle un nombre al catálogo').max(120, 'El nombre tiene como máximo 120 caracteres');
  const catalogDescription = z
    .string()
    .trim()
    .max(300, 'La descripción tiene como máximo 300 caracteres')
    .transform((d) => d || null);
  const catalogCategory = z
    .string()
    .trim()
    .max(40, 'La categoría tiene como máximo 40 caracteres')
    .transform((d) => d.replace(/\s+/g, ' ') || null);
  const catalogMessage = z
    .string()
    .trim()
    .max(1000, 'El mensaje tiene como máximo 1000 caracteres')
    .transform((d) => d || null);

  /** Sube un catálogo (multipart: title y description antes del archivo). Solo dueño o administrador. */
  app.post('/api/v1/catalogs', async (req, reply) => {
    if (!canManageCatalogs(req)) return err(reply, 403, 'forbidden', 'Solo el dueño o un administrador puede subir catálogos');
    if (!req.isMultipart()) return err(reply, 415, 'unsupported_media_type', 'Se espera un archivo (multipart/form-data)');
    const fields: Record<string, string> = {};
    let upload: { data: Buffer; filename: string } | null = null;
    try {
      for await (const part of req.parts({ limits: { fileSize: CATALOG_MAX_BYTES } })) {
        if (part.type === 'file') upload = { data: await part.toBuffer(), filename: part.filename };
        else if (typeof part.value === 'string') fields[part.fieldname] = part.value;
      }
    } catch (e) {
      if ((e as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') return err(reply, 413, 'file_too_large', 'El catálogo supera los 25 MB');
      return err(reply, 400, 'invalid_input', 'No se pudo leer el archivo');
    }
    if (!upload?.data.length) return err(reply, 400, 'invalid_input', 'Adjunta el archivo del catálogo');
    const parsed = z
      .object({
        title: catalogTitle.optional(),
        description: catalogDescription.optional(),
        category: catalogCategory.optional(),
        defaultMessage: catalogMessage.optional(),
        botEnabled: z.enum(['true', 'false']).optional(),
        allowDuplicate: z.enum(['true', 'false']).optional(),
      })
      .safeParse(fields);
    if (!parsed.success) return err(reply, 400, 'invalid_input', parsed.error.issues[0]?.message ?? 'Datos inválidos');
    const sniffed = sniffFile(upload.data, upload.filename);
    if (!sniffed) return err(reply, 415, 'unsupported_file', 'Sube un PDF, una foto (JPG o PNG), un video MP4 o un documento de Office');
    const mediaType = sniffed.mimeType.startsWith('image/') ? 'image' : sniffed.mimeType.startsWith('video/') ? 'video' : 'document';
    const title = parsed.data.title ?? sniffed.filename.replace(/\.[^.]+$/, '').slice(0, 120);
    const sha256 = createHash('sha256').update(upload.data).digest('hex');
    const u = user(req);
    const result = await tenant(req, async (c) => {
      // El mismo archivo ya subido: se avisa (y se puede subir igual con allowDuplicate).
      if (parsed.data.allowDuplicate !== 'true') {
        const dup = (await c.query<CatalogRow>(`SELECT ${CATALOG_COLUMNS} FROM catalogs WHERE sha256 = $1 AND archived_at IS NULL LIMIT 1`, [sha256])).rows[0];
        if (dup) return { duplicate: dup };
      }
      const row = (
        await c.query<CatalogRow>(
          `INSERT INTO catalogs (tenant_id, title, description, category, default_message, bot_enabled, media_type, mime_type, filename, bytes, sha256, data, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING ${CATALOG_COLUMNS}`,
          [
            u.tenantId,
            title,
            parsed.data.description ?? null,
            parsed.data.category ?? null,
            parsed.data.defaultMessage ?? null,
            parsed.data.botEnabled !== 'false',
            mediaType,
            sniffed.mimeType,
            sniffed.filename,
            upload!.data.length,
            sha256,
            upload!.data,
            u.userId,
          ],
        )
      ).rows[0]!;
      return { row };
    });
    if (result.duplicate) {
      return reply.code(409).send({
        error: { code: 'duplicate', message: `Este archivo ya está subido como “${result.duplicate.title}”.` },
        existing: presentCatalog(result.duplicate),
      });
    }
    return { ok: true, item: presentCatalog(result.row!) };
  });

  const catalogPatchSchema = z
    .object({
      title: catalogTitle.optional(),
      description: catalogDescription.nullable().optional(),
      category: catalogCategory.nullable().optional(),
      defaultMessage: catalogMessage.nullable().optional(),
      botEnabled: z.boolean().optional(),
    })
    .strict()
    .refine((v) => Object.keys(v).length > 0, 'No hay cambios');

  app.patch<{ Params: { id: string } }>('/api/v1/catalogs/:id', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Catálogo no encontrado');
    if (!canManageCatalogs(req)) return err(reply, 403, 'forbidden', 'Solo el dueño o un administrador puede editar catálogos');
    const parsed = catalogPatchSchema.safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', parsed.error.issues[0]?.message ?? 'Datos inválidos');
    const v = parsed.data;
    const row = await tenant(req, async (c) =>
      (
        await c.query<CatalogRow>(
          `UPDATE catalogs SET title = COALESCE($2, title),
                  description = CASE WHEN $3 THEN $4 ELSE description END,
                  category = CASE WHEN $5 THEN $6 ELSE category END,
                  default_message = CASE WHEN $7 THEN $8 ELSE default_message END,
                  bot_enabled = COALESCE($9, bot_enabled),
                  updated_at = now()
            WHERE id = $1 AND archived_at IS NULL RETURNING ${CATALOG_COLUMNS}`,
          [
            req.params.id,
            v.title ?? null,
            v.description !== undefined,
            v.description ?? null,
            v.category !== undefined,
            v.category ?? null,
            v.defaultMessage !== undefined,
            v.defaultMessage ?? null,
            v.botEnabled ?? null,
          ],
        )
      ).rows[0],
    );
    if (!row) return err(reply, 404, 'not_found', 'Catálogo no encontrado');
    return { ok: true, item: presentCatalog(row) };
  });

  /** Quita el catálogo de la lista. Se archiva: los chats donde ya se mandó lo siguen mostrando. */
  app.delete<{ Params: { id: string } }>('/api/v1/catalogs/:id', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Catálogo no encontrado');
    if (!canManageCatalogs(req)) return err(reply, 403, 'forbidden', 'Solo el dueño o un administrador puede quitar catálogos');
    const { rowCount } = await tenant(req, (c) => c.query('UPDATE catalogs SET archived_at = now() WHERE id = $1 AND archived_at IS NULL', [req.params.id]));
    if (!rowCount) return err(reply, 404, 'not_found', 'Catálogo no encontrado');
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>('/api/v1/catalogs/:id/file', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Catálogo no encontrado');
    const file = await tenant(req, async (c) =>
      (await c.query<{ data: Buffer; mime_type: string; filename: string }>('SELECT data, mime_type, filename FROM catalogs WHERE id = $1', [req.params.id])).rows[0],
    );
    if (!file) return err(reply, 404, 'not_found', 'Catálogo no encontrado');
    // El PDF se abre en el visor del navegador; con "sandbox" Chrome no lo mostraría. El visor
    // corre aparte y no ejecuta nada en el origen del panel; content-type fijo + nosniff impiden
    // que un archivo disfrazado se interprete como HTML. Además: ningún otro sitio puede
    // incrustarlo (frame-ancestors) ni leerlo (CORP), y abre sin acceso a la ventana del panel.
    if (file.mime_type === 'application/pdf') {
      return reply
        .header('content-type', 'application/pdf')
        .header('content-disposition', disposition('inline', file.filename))
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "frame-ancestors 'self'")
        .header('cross-origin-resource-policy', 'same-origin')
        .header('cross-origin-opener-policy', 'same-origin')
        .header('cache-control', 'private, max-age=3600')
        .send(file.data);
    }
    return sendFile(reply, file.data, file.mime_type, file.filename, INLINE_TYPES.test(file.mime_type));
  });

  const shareCatalogSchema = z
    .object({
      catalogId: z.string().uuid(),
      caption: z.string().trim().max(1024, 'El texto que acompaña al catálogo tiene como máximo 1024 caracteres').optional(),
      clientId: z.string().uuid().optional(),
    })
    .strict();

  /** El asesor manda un catálogo al cliente (lo arrastró al chat o lo eligió de la lista). */
  app.post<{ Params: { id: string } }>('/api/v1/conversations/:id/catalogs', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Conversación no encontrada');
    const parsed = shareCatalogSchema.safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', parsed.error.issues[0]?.message ?? 'Datos inválidos');
    const { catalogId, caption, clientId = randomUUID() } = parsed.data;
    const u = user(req);
    const result = await tenant(req, async (c) => {
      const conv = await loadConversation(c, req.params.id);
      if (!conv) return { error: 'not_found' as const };
      if (conv.assigned_user_id !== u.userId) return { error: 'not_assigned' as const };
      if (!conv.recipient) return { error: 'no_recipient' as const };
      const window = windowState({ channel: conv.channel, lastInboundAt: conv.last_inbound_at, now: now(), author: 'agent' });
      if (!agentCanWrite(conv.channel, window)) return { error: 'window_closed' as const, channel: conv.channel };
      const catalog = (
        await c.query<{ id: string; title: string; media_type: 'image' | 'video' | 'document'; mime_type: string; filename: string; bytes: number }>(
          'SELECT id, title, media_type, mime_type, filename, bytes FROM catalogs WHERE id = $1 AND archived_at IS NULL',
          [catalogId],
        )
      ).rows[0];
      if (!catalog) return { error: 'no_catalog' as const };
      const limit = catalogSendLimit(conv.channel, catalog.media_type, catalog.mime_type);
      if (limit === null) return { error: 'channel_unsupported' as const };
      if (catalog.bytes > limit) return { error: 'too_large' as const, maxBytes: limit };

      const key = outboundIdempotencyKey(conv.id, clientId, `agent-catalog:${u.userId}`);
      const existing = await findOutboundByKey(c, key);
      if (existing.rows[0]) return { id: existing.rows[0].id, duplicate: true };

      const message = await c.query<{ id: string }>(
        `INSERT INTO messages (tenant_id, conversation_id, direction, author, type, body, attachments, sent_by_user_id)
         VALUES ($1, $2, 'out', 'agent', $3, $4, $5, $6) RETURNING id`,
        [
          u.tenantId,
          conv.id,
          catalog.media_type,
          caption || null,
          JSON.stringify([{ catalogId: catalog.id, filename: catalog.filename, mimeType: catalog.mime_type, title: catalog.title }]),
          u.userId,
        ],
      );
      const outbound = await c.query<{ id: string }>(
        `INSERT INTO outbound_messages (tenant_id, conversation_id, message_id, idempotency_key, channel, payload)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [
          u.tenantId,
          conv.id,
          message.rows[0]!.id,
          key,
          conv.channel,
          JSON.stringify({ kind: 'catalog', catalogId: catalog.id, ...(caption ? { caption } : {}), to: conv.recipient, author: 'agent' }),
        ],
      );
      await c.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [conv.id]);
      return { id: outbound.rows[0]!.id, duplicate: false };
    });

    if ('error' in result) {
      switch (result.error) {
        case 'not_found':
          return err(reply, 404, 'not_found', 'Conversación no encontrada');
        case 'not_assigned':
          return err(reply, 409, 'not_assigned', 'Toma la conversación antes de responder');
        case 'no_recipient':
          return err(reply, 409, 'no_recipient', 'No se encontró el destinatario de esta conversación');
        case 'window_closed':
          return err(reply, 409, 'window_closed', windowClosedMessage(result.channel));
        case 'no_catalog':
          return err(reply, 404, 'no_catalog', 'Ese catálogo ya no está disponible');
        case 'channel_unsupported':
          return err(reply, 415, 'unsupported_file', 'Este canal no admite ese tipo de archivo');
        case 'too_large':
          return err(reply, 413, 'file_too_large', `Por este canal el catálogo puede pesar hasta ${Math.round(result.maxBytes / 1024 / 1024)} MB`);
      }
    }
    if (!result.duplicate) {
      await deps.enqueueOutbound(u.tenantId, [result.id]);
      await deps.publish(u.tenantId, { type: 'message.new', conversationId: req.params.id, direction: 'out', author: 'agent' });
    }
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>('/api/v1/files/:id', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Archivo no encontrado');
    const file = await tenant(req, async (c) =>
      (await c.query<{ data: Buffer; mime_type: string; filename: string }>('SELECT data, mime_type, filename FROM message_files WHERE id = $1', [req.params.id])).rows[0],
    );
    if (!file) return err(reply, 404, 'not_found', 'Archivo no encontrado');
    return sendFile(reply, file.data, file.mime_type, file.filename, INLINE_TYPES.test(file.mime_type));
  });

  /** Límites al traer de Meta lo que mandó el cliente, según el tipo. */
  const CUSTOMER_MEDIA_LIMITS: Record<string, { maxBytes: number; allowedMimeTypes: ReadonlySet<string> }> = {
    image: { maxBytes: META_MAX_IMAGE_BYTES, allowedMimeTypes: new Set(['image/jpeg', 'image/png', 'image/webp']) },
    sticker: { maxBytes: 1024 * 1024, allowedMimeTypes: new Set(['image/webp', 'image/png']) },
    audio: { maxBytes: WHATSAPP_MAX_AUDIO_BYTES, allowedMimeTypes: new Set([...WHATSAPP_AUDIO_MIME_TYPES, 'audio/x-m4a', 'audio/wav', 'video/mp4']) },
    video: { maxBytes: WHATSAPP_MAX_VIDEO_BYTES_IN, allowedMimeTypes: WHATSAPP_VIDEO_MIME_TYPES },
    document: { maxBytes: WHATSAPP_MAX_DOCUMENT_BYTES_IN, allowedMimeTypes: WHATSAPP_DOCUMENT_MIME_TYPES },
  };

  /**
   * Archivo que mandó el cliente (o un asesor desde el teléfono): se pide a Meta en el momento.
   * WhatsApp guarda los archivos unos 30 días; pasado eso Meta ya no lo entrega.
   */
  app.get<{ Params: { id: string } }>('/api/v1/messages/:id/media', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Archivo no encontrado');
    const row = await tenant(req, async (c) =>
      (
        await c.query<{
          attachments: unknown;
          type: string;
          channel: Channel;
          account_id: string;
          credentials_enc: Buffer | null;
          external_message_id: string | null;
          recipient: string | null;
        }>(
          `SELECT m.attachments, m.type, ca.channel, ca.id AS account_id, ca.credentials_enc, m.external_message_id,
                  (SELECT ci.external_user_id FROM contact_identities ci WHERE ci.contact_id = c.contact_id AND ci.channel = ca.channel LIMIT 1) AS recipient
             FROM messages m JOIN conversations c ON c.id = m.conversation_id JOIN channel_accounts ca ON ca.id = c.channel_account_id
            WHERE m.id = $1 AND m.deleted_at IS NULL`,
          [req.params.id],
        )
      ).rows[0],
    );
    const a = row && Array.isArray(row.attachments) ? (row.attachments[0] as Record<string, unknown> | undefined) : undefined;
    const mediaType = typeof a?.type === 'string' ? a.type : row?.type;
    const limits = mediaType ? CUSTOMER_MEDIA_LIMITS[mediaType] : undefined;
    if (!row || !a || !limits) return err(reply, 404, 'not_found', 'Archivo no encontrado');
    // TikTok: el archivo se pide con la cuenta, la conversación y el mensaje.
    if (row.channel === 'tiktok') {
      const acc = await tenant(req, (c) => tiktokAccount(c, row.account_id));
      if (!('config' in acc)) return err(reply, 503, 'no_credentials', acc.error);
      if (typeof a.externalMediaId !== 'string' || !row.external_message_id || !row.recipient || (mediaType !== 'image' && mediaType !== 'video')) {
        return err(reply, 404, 'not_found', 'Archivo no encontrado');
      }
      try {
        const file = await downloadTikTokMedia(
          acc.config,
          { conversationId: row.recipient, messageId: row.external_message_id, mediaId: a.externalMediaId, type: mediaType },
          limits.maxBytes,
        );
        return sendFile(reply, file.data, file.mimeType, null, INLINE_TYPES.test(file.mimeType));
      } catch (e) {
        req.log.warn({ messageId: req.params.id, error: (e as Error).message }, 'No se pudo traer un archivo de TikTok');
        return err(reply, 502, 'media_unavailable', 'TikTok ya no entrega este archivo o no se pudo descargar');
      }
    }
    const g = deps.graph;
    if (!g) return err(reply, 503, 'not_configured', 'El servidor no tiene configurado el acceso a Meta');
    let accessToken: string | undefined;
    if (row.channel === 'whatsapp') {
      try {
        accessToken = row.credentials_enc
          ? (JSON.parse(decryptCredentials(row.credentials_enc, g.masterKey, row.account_id)) as { accessToken?: string }).accessToken
          : undefined;
      } catch {
        accessToken = undefined;
      }
      if (!accessToken) return err(reply, 503, 'no_credentials', 'No se pudieron leer las credenciales del número');
    }
    const res = await downloadCustomerMedia(
      {
        channel: row.channel,
        ...(accessToken ? { accessToken } : {}),
        graphApiVersion: g.graphApiVersion,
        ...(g.graphBaseUrl ? { graphBaseUrl: g.graphBaseUrl } : {}),
        ...(g.fetch ? { fetch: g.fetch } : {}),
      },
      { externalMediaId: typeof a.externalMediaId === 'string' ? a.externalMediaId : '', ...(typeof a.url === 'string' ? { url: a.url } : {}) },
      { ...limits, timeoutMs: 30_000 },
    );
    if (!res.ok) {
      req.log.warn({ messageId: req.params.id, error: res.message }, 'No se pudo traer un archivo de Meta');
      return err(reply, 502, 'media_unavailable', 'Meta ya no entrega este archivo o no se pudo descargar');
    }
    const name = typeof a.filename === 'string' ? a.filename : null;
    return sendFile(reply, res.data, res.mimeType, name, INLINE_TYPES.test(res.mimeType));
  });

  const finishSchema = z.object({ action: z.enum(['release', 'close']) });

  app.post<{ Params: { id: string } }>('/api/v1/conversations/:id/finish', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Conversación no encontrada');
    const parsed = finishSchema.safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', 'Acción inválida');
    const u = user(req);
    const result = await tenant(req, async (c) => {
      const conv = await loadConversation(c, req.params.id);
      if (!conv) return 'not_found' as const;
      if (!canAct(u, conv.assigned_user_id)) return 'forbidden' as const;
      // Devolver: el bot vuelve a responder. Cerrar: la próxima vez que escriba el cliente empieza una conversación nueva.
      await c.query(
        `UPDATE conversations SET mode = 'bot', assigned_user_id = NULL, agent_active_at = NULL, status = $2, updated_at = now() WHERE id = $1`,
        [conv.id, parsed.data.action === 'close' ? 'closed' : 'open'],
      );
      await c.query('UPDATE handoffs SET returned_at = now() WHERE conversation_id = $1 AND returned_at IS NULL', [conv.id]);
      return 'ok' as const;
    });
    if (result === 'not_found') return err(reply, 404, 'not_found', 'Conversación no encontrada');
    if (result === 'forbidden') return err(reply, 403, 'forbidden', 'Esta conversación la atiende otro asesor');
    await deps.publish(u.tenantId, { type: 'conversation.updated', conversationId: req.params.id });
    return { ok: true };
  });

  // ---------------------------------------------------------------- contactos

  /**
   * Resumen de cada contacto: sus etiquetas (las pone el equipo) y señales que salen de los
   * datos, no de la IA: qué productos le mostró el bot, si pidió precio, si lo atiende un
   * asesor, si recibió seguimiento y si pidió que no le escriban.
   */
  const CONTACT_SUMMARY = `
    SELECT ct.id, ct.name, ct.phone, ct.tags, ct.opt_out_followups, ct.notes, ct.created_at,
           (SELECT array_agg(DISTINCT ci.channel::text) FROM contact_identities ci WHERE ci.contact_id = ct.id) AS channels,
           (SELECT ci.profile->>'username' FROM contact_identities ci WHERE ci.contact_id = ct.id AND ci.profile ? 'username' LIMIT 1) AS username,
           lc.id AS conversation_id, lc.mode, lc.status, lc.assigned_user_id, lc.agent_active_at, lc.updated_at AS last_activity_at,
           (SELECT h.reason FROM handoffs h JOIN conversations c2 ON c2.id = h.conversation_id
             WHERE c2.contact_id = ct.id ORDER BY h.requested_at DESC LIMIT 1) AS last_handoff_reason,
           EXISTS (SELECT 1 FROM followups f JOIN conversations c3 ON c3.id = f.conversation_id
                    WHERE c3.contact_id = ct.id AND f.status = 'sent') AS followup_sent,
           shown.products, shown.categories
      FROM contacts ct
      LEFT JOIN LATERAL (SELECT c.id, c.mode, c.status, c.assigned_user_id, c.agent_active_at, c.updated_at FROM conversations c
                          WHERE c.contact_id = ct.id ORDER BY (c.status <> 'closed') DESC, c.updated_at DESC LIMIT 1) lc ON true
      LEFT JOIN LATERAL (
        SELECT (array_agg(name ORDER BY last_seen DESC))[1:3] AS products,
               (array_agg(DISTINCT category) FILTER (WHERE category IS NOT NULL))[1:3] AS categories
          FROM (SELECT p.name, coalesce(p.category_name, p.category) AS category, max(m.created_at) AS last_seen
                  FROM messages m
                  JOIN conversations c4 ON c4.id = m.conversation_id AND c4.contact_id = ct.id
                  JOIN product_images pi ON pi.id = (m.attachments->0->>'productImageId')::uuid
                  JOIN products p ON p.id = pi.product_id
                 WHERE m.author = 'bot' AND m.type = 'image'
                 GROUP BY p.name, coalesce(p.category_name, p.category)) seen
      ) shown ON true`;

  type ContactRow = {
    id: string;
    name: string | null;
    phone: string | null;
    username: string | null;
    tags: string[];
    opt_out_followups: boolean;
    notes: string | null;
    created_at: Date;
    channels: string[] | null;
    conversation_id: string | null;
    mode: 'bot' | 'human' | null;
    status: string | null;
    assigned_user_id: string | null;
    agent_active_at: Date | null;
    last_activity_at: Date | null;
    last_handoff_reason: string | null;
    followup_sent: boolean;
    products: string[] | null;
    categories: string[] | null;
  };

  const presentContact = (r: ContactRow) => ({
    id: r.id,
    name: r.name ?? 'Cliente sin nombre',
    phone: r.phone,
    username: r.username,
    channels: r.channels ?? [],
    tags: r.tags,
    notes: r.notes,
    optOutFollowups: r.opt_out_followups,
    lastActivityAt: r.last_activity_at ?? r.created_at,
    conversation: r.conversation_id
      ? {
          id: r.conversation_id,
          mode: r.mode,
          status: r.status,
          waitingAdvisor: r.mode === 'human' && !r.assigned_user_id && !r.agent_active_at && r.status !== 'closed',
        }
      : null,
    lastHandoffReason: r.last_handoff_reason,
    followupSent: r.followup_sent,
    interest: { products: r.products ?? [], categories: r.categories ?? [] },
  });

  /** Etiquetas en minúsculas, sin # ni espacios de más. */
  const tagSchema = z
    .string()
    .transform((t) => t.trim().replace(/^#+/, '').replace(/\s+/g, ' ').toLocaleLowerCase('es'))
    .pipe(
      z
        .string()
        .min(1, 'Etiqueta vacía')
        .max(30, 'Cada etiqueta tiene como máximo 30 caracteres')
        .regex(/^[\p{L}\p{N} _-]+$/u, 'Usa letras, números, espacios, - o _'),
    );

  const contactListSchema = z.object({
    q: z.string().trim().max(80).optional(),
    tag: tagSchema.optional(),
  });

  // % y _ son comodines de LIKE: se escapan para buscar el texto tal cual.
  const likeEscape = (s: string) => s.replace(/[\\%_]/g, (ch) => `\\${ch}`);

  app.get('/api/v1/contacts', async (req, reply) => {
    const parsed = contactListSchema.safeParse(req.query);
    if (!parsed.success) return err(reply, 400, 'invalid_input', parsed.error.issues[0]?.message ?? 'Filtro inválido');
    const { q, tag } = parsed.data;
    const digits = q?.replace(/\D/g, '') ?? '';
    const rows = await tenant(req, async (c) =>
      (
        await c.query<ContactRow>(
          `${CONTACT_SUMMARY}
            WHERE ($1::text IS NULL OR ct.name ILIKE '%' || $1 || '%' OR ($2 <> '' AND ct.phone LIKE '%' || $2 || '%')
                   OR EXISTS (SELECT 1 FROM unnest(ct.tags) tg WHERE tg ILIKE '%' || $1 || '%'))
              AND ($3::text IS NULL OR $3 = ANY (ct.tags))
            ORDER BY coalesce(lc.updated_at, ct.created_at) DESC
            LIMIT 200`,
          [q ? likeEscape(q) : null, digits, tag ?? null],
        )
      ).rows,
    );
    return { items: rows.map(presentContact) };
  });

  // ---------------------------------------------------------------- canales

  // Estado de los números conectados: desconexiones de Meta e importación del historial.
  app.get('/api/v1/channels', async (req) => {
    const rows = await tenant(req, async (c) =>
      (
        await c.query<{
          id: string;
          channel: string;
          display_name: string | null;
          disconnected_at: Date | null;
          disconnect_reason: string | null;
          history_status: string | null;
          history_progress: number | null;
          on_biz_app: boolean;
          connected_at: Date;
          token_expires_at: Date | null;
          credentials_invalid_at: Date | null;
          credentials_error: string | null;
          quality_rating: string | null;
          quality_checked_at: Date | null;
          messaging_limit: string | null;
          messaging_limit_at: Date | null;
          wa_catalog_id: string | null;
          wa_catalog_cart: boolean;
          wa_quote_flow_id: string | null;
          wa_quote_flow_status: string | null;
          wa_quote_flow_errors: string[];
          wa_quote_flow_at: Date | null;
        }>(
          `SELECT id, channel, display_name, disconnected_at, disconnect_reason, history_status, history_progress, on_biz_app, connected_at,
                  token_expires_at, credentials_invalid_at, credentials_error, quality_rating, quality_checked_at, messaging_limit, messaging_limit_at,
                  wa_catalog_id, wa_catalog_cart, wa_quote_flow_id, wa_quote_flow_status, wa_quote_flow_errors, wa_quote_flow_at
             FROM channel_accounts WHERE status = 'active' ORDER BY connected_at`,
        )
      ).rows,
    );
    const { templates, followupTemplate } = await tenant(req, async (c) => ({
      templates: (
        await c.query<{ name: string; language: string; event: string; reason: string | null; category: string | null; updated_at: Date }>(
          `SELECT DISTINCT ON (name, language) name, language, event, reason, category, updated_at
             FROM whatsapp_template_status ORDER BY name, language, updated_at DESC`,
        )
      ).rows,
      // Nombre de la plantilla del seguimiento automático, para explicarla con palabras simples.
      followupTemplate: (
        await c.query<{ name: string | null }>(`SELECT settings->'followups'->'template'->>'name' AS name FROM tenants WHERE id = app_current_tenant()`)
      ).rows[0]?.name,
    }));
    return {
      /**
       * Último estado que avisó Meta de cada plantilla. `problem`: conviene revisarla;
       * `blocking`: no se puede enviar (los seguimientos con plantilla quedan en pausa).
       */
      templates: templates.map((t) => ({
        name: t.name,
        language: t.language,
        event: t.event,
        label: templateEventLabel(t.event),
        /** Qué pasó, en una frase simple ("WhatsApp lo pausó porque…"). */
        sentence: templateEventSentence(t.event),
        reason: templateReasonLabel(t.reason),
        /** Es la plantilla del seguimiento automático (el panel la nombra así). */
        followup: Boolean(followupTemplate && t.name === followupTemplate),
        category: t.category,
        problem: TEMPLATE_PROBLEM_EVENTS.has(t.event),
        blocking: TEMPLATE_BLOCKING_EVENTS.has(t.event),
        updatedAt: t.updated_at.toISOString(),
      })),
      items: rows.map((r) => ({
        /** Calidad del número según Meta (solo WhatsApp), de la revisión diaria. */
        quality: r.quality_rating
          ? { rating: r.quality_rating, label: qualityLabel(r.quality_rating), checkedAt: r.quality_checked_at?.toISOString() ?? null }
          : null,
        /** Conversaciones por día que permite Meta (aviso de Meta al cambiar). */
        messagingLimit: r.messaging_limit
          ? { limit: r.messaging_limit, label: messagingLimitLabel(r.messaging_limit), at: r.messaging_limit_at?.toISOString() ?? null }
          : null,
        id: r.id,
        channel: r.channel,
        name: r.display_name ?? 'Número sin nombre',
        disconnected: r.disconnected_at
          ? { at: r.disconnected_at.toISOString(), reason: r.disconnect_reason, label: disconnectReasonLabel(r.disconnect_reason) }
          : null,
        /**
         * El token de Meta: `invalid` si Meta lo rechazó (vencido o revocado: el bot no puede
         * enviar hasta volver a conectar); `expiresAt` si tiene fecha de vencimiento.
         */
        token: {
          invalid: r.credentials_invalid_at ? { at: r.credentials_invalid_at.toISOString(), error: r.credentials_error } : null,
          expiresAt: r.token_expires_at ? r.token_expires_at.toISOString() : null,
        },
        history: r.history_status ? { status: r.history_status, progress: r.history_progress ?? 0 } : null,
        /** WhatsApp: catálogo de Meta conectado y si el bot muestra los productos con carrito. */
        catalog: r.channel === 'whatsapp' ? { id: r.wa_catalog_id, cart: r.wa_catalog_cart } : null,
        /** WhatsApp: formulario de cotización creado en Meta. */
        quoteForm:
          r.channel === 'whatsapp' && r.wa_quote_flow_id
            ? { id: r.wa_quote_flow_id, status: r.wa_quote_flow_status, errors: r.wa_quote_flow_errors, at: r.wa_quote_flow_at?.toISOString() ?? null }
            : null,
        coexistence: r.on_biz_app,
        connectedAt: r.connected_at.toISOString(),
      })),
    };
  });

  // Datos públicos para abrir el registro de Meta en el panel. Sin configuración, el botón no aparece.
  app.get('/api/v1/channels/whatsapp/signup', async (req) => {
    const s = deps.whatsappSignup;
    const canConnect = user(req).role !== 'agent';
    if (!s || !canConnect) return { enabled: false, canConnect };
    return {
      enabled: true,
      canConnect,
      appId: s.appId,
      configId: s.configId,
      graphApiVersion: s.graphApiVersion,
      // Con el simulador local no hay registro de Meta: el panel conecta el número de prueba.
      simulated: s.simulatedPhoneNumberId ? { phoneNumberId: s.simulatedPhoneNumberId } : null,
    };
  });

  const connectSchema = z.object({
    code: z.string().trim().min(1).max(2048),
    phoneNumberId: z.string().regex(/^\d{1,32}$/),
    wabaId: z.string().regex(/^\d{1,32}$/),
  });

  const STEP_LABELS: Record<WhatsAppOnboardingError['step'], string> = {
    code: 'Meta no aceptó el código del registro (vence a los 5 minutos); vuelve a intentarlo',
    phone: 'No se pudo leer el número en Meta',
    subscribe: 'No se pudo suscribir el sistema a los mensajes del número',
    register: 'No se pudo registrar el número en la API',
    sync: 'No se pudo pedir el historial',
  };

  /**
   * Termina el registro de Meta: canjea el código, suscribe los webhooks, registra el número
   * si es nuevo y, si sigue en la app (coexistencia), pide contactos e historial. Guarda el
   * token cifrado. Solo dueño o administrador.
   */
  app.post('/api/v1/channels/whatsapp/connect', async (req, reply) => {
    const u = user(req);
    if (u.role === 'agent') return err(reply, 403, 'forbidden', 'Solo el dueño o un administrador puede conectar números');
    const s = deps.whatsappSignup;
    if (!s) return err(reply, 503, 'not_configured', 'La conexión con Meta no está configurada en el servidor');
    const parsed = connectSchema.safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', 'Datos del registro inválidos');
    const { code, phoneNumberId, wabaId } = parsed.data;
    const graph = { graphApiVersion: s.graphApiVersion, ...(s.graphBaseUrl ? { graphBaseUrl: s.graphBaseUrl } : {}), ...(s.fetch ? { fetch: s.fetch } : {}) };

    let token: string;
    let tokenExpiresAt: Date | null;
    let info: Awaited<ReturnType<typeof getPhoneInfo>>;
    let pin: string | null = null;
    try {
      ({ accessToken: token, expiresAt: tokenExpiresAt } = await exchangeSignupCode(graph, { appId: s.appId, appSecret: s.appSecret, code }));
      info = await getPhoneInfo(graph, token, phoneNumberId);
      await subscribeAppToWaba(graph, token, wabaId);
      if (!info.isOnBizApp) {
        // Número nuevo en la API: se registra con un PIN propio, guardado cifrado con el token.
        pin = String(randomInt(0, 1_000_000)).padStart(6, '0');
        await registerPhone(graph, token, phoneNumberId, pin);
      }
    } catch (e) {
      if (e instanceof WhatsAppOnboardingError) {
        req.log.warn({ step: e.step, code: e.errorCode, message: e.message }, 'Falló la conexión de WhatsApp');
        return err(reply, 502, `meta_${e.step}`, STEP_LABELS[e.step]);
      }
      throw e;
    }

    const name = info.verifiedName && info.displayPhoneNumber ? `${info.verifiedName} · ${info.displayPhoneNumber}` : (info.displayPhoneNumber ?? info.verifiedName);
    let accountId: string;
    try {
      accountId = await tenant(req, async (c) => {
        const row = await c.query<{ id: string }>(
          `INSERT INTO channel_accounts (tenant_id, channel, external_account_id, display_name, waba_id, on_biz_app)
           VALUES ($1, 'whatsapp', $2, $3, $4, $5)
           ON CONFLICT (channel, external_account_id) DO UPDATE
             SET display_name = COALESCE(EXCLUDED.display_name, channel_accounts.display_name),
                 waba_id = EXCLUDED.waba_id, on_biz_app = EXCLUDED.on_biz_app, connected_at = now()
           RETURNING id`,
          [u.tenantId, phoneNumberId, name, wabaId, info.isOnBizApp],
        );
        const id = row.rows[0]!.id;
        const enc = encryptCredentials(JSON.stringify({ accessToken: token, ...(pin ? { pin } : {}) }), s.masterKey, id);
        await c.query(
          `UPDATE channel_accounts SET credentials_enc = $2, credentials_key_id = $3, disconnected_at = NULL, disconnect_reason = NULL,
                  token_expires_at = $4, credentials_invalid_at = NULL, credentials_error = NULL,
                  credentials_checked_at = now(), credentials_alerted_at = NULL, credentials_alert_state = NULL
            WHERE id = $1`,
          [id, enc, s.masterKeyId ?? null, tokenExpiresAt],
        );
        return id;
      });
    } catch (e) {
      // El número ya está conectado en otro negocio: RLS no deja tocar su fila.
      if ((e as { code?: string }).code === '42501') return err(reply, 409, 'taken', 'Ese número ya está conectado en otra cuenta');
      throw e;
    }

    // Coexistencia: contactos y luego historial, una sola vez y dentro de 24 h.
    const warnings: string[] = [];
    if (info.isOnBizApp) {
      try {
        await requestSmbAppData(graph, token, phoneNumberId, 'smb_app_state_sync');
      } catch (e) {
        req.log.warn({ message: (e as Error).message }, 'No se pudieron pedir los contactos de la app');
        warnings.push('No se pudieron pedir los contactos de la app.');
      }
      try {
        await requestSmbAppData(graph, token, phoneNumberId, 'history');
        await tenant(req, (c) =>
          c.query(`UPDATE channel_accounts SET history_status = 'importing', history_progress = 0 WHERE id = $1 AND history_status IS NULL`, [accountId]),
        );
      } catch (e) {
        req.log.warn({ message: (e as Error).message }, 'No se pudo pedir el historial de la app');
        warnings.push('No se pudo pedir el historial de chats. Avisa a soporte: Meta solo permite pedirlo dentro de las 24 h siguientes a la conexión.');
      }
    }

    await deps.publish(u.tenantId, { type: 'channel.updated' });
    return { ok: true, channelId: accountId, name, coexistence: info.isOnBizApp, warnings };
  });

  // ---------------------------------------------------------------- Facebook (Messenger) e Instagram

  const metaGraph = (s: { graphApiVersion: string; graphBaseUrl?: string; fetch?: typeof fetch }) => ({
    graphApiVersion: s.graphApiVersion,
    ...(s.graphBaseUrl ? { graphBaseUrl: s.graphBaseUrl } : {}),
    ...(s.fetch ? { fetch: s.fetch } : {}),
  });

  // Datos para abrir el inicio de sesión de Meta y elegir la página. Sin configuración, no hay botón.
  app.get('/api/v1/channels/meta/signup', async (req) => {
    const s = deps.whatsappSignup;
    const canConnect = user(req).role !== 'agent';
    if (!s || !canConnect) return { enabled: false, canConnect };
    return {
      enabled: true,
      canConnect,
      appId: s.appId,
      graphApiVersion: s.graphApiVersion,
      configId: s.pagesConfigId ?? null,
      scopes: META_LOGIN_SCOPES,
      simulated: s.simulatedPageId ? { pageId: s.simulatedPageId } : null,
    };
  });

  const metaTokenSchema = z.object({ userToken: z.string().trim().min(1).max(4096) });

  /** Páginas que administra quien inició sesión (sin sus tokens), para elegir cuál conectar. */
  app.post('/api/v1/channels/meta/pages', async (req, reply) => {
    const u = user(req);
    if (u.role === 'agent') return err(reply, 403, 'forbidden', 'Solo el dueño o un administrador puede conectar cuentas');
    const s = deps.whatsappSignup;
    if (!s) return err(reply, 503, 'not_configured', 'La conexión con Meta no está configurada en el servidor');
    const parsed = metaTokenSchema.safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', 'Falta el inicio de sesión de Meta');
    try {
      const longToken = await exchangeLongLivedUserToken(metaGraph(s), s, parsed.data.userToken);
      const pages = await listManagedPages(metaGraph(s), longToken);
      return { pages: pages.map((p) => ({ id: p.id, name: p.name, instagram: p.instagram })) };
    } catch (e) {
      req.log.warn({ message: (e as Error).message }, 'No se pudieron leer las páginas de Meta');
      return err(reply, 502, 'meta_pages', 'Meta no devolvió las páginas: vuelve a iniciar sesión y acepta todos los permisos.');
    }
  });

  const metaConnectSchema = metaTokenSchema.extend({ pageId: z.string().regex(/^\d{1,32}$/), instagram: z.boolean().default(true) });

  /**
   * Conecta la página elegida (Messenger) y, si se pide, su cuenta de Instagram. El token de la
   * página sale de un token largo de usuario, así no vence (Meta); se guarda cifrado.
   */
  app.post('/api/v1/channels/meta/connect', async (req, reply) => {
    const u = user(req);
    if (u.role === 'agent') return err(reply, 403, 'forbidden', 'Solo el dueño o un administrador puede conectar cuentas');
    const s = deps.whatsappSignup;
    if (!s) return err(reply, 503, 'not_configured', 'La conexión con Meta no está configurada en el servidor');
    const parsed = metaConnectSchema.safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', 'Elige la página que quieres conectar');
    const { userToken, pageId, instagram } = parsed.data;
    const graph = metaGraph(s);
    let page: Awaited<ReturnType<typeof listManagedPages>>[number] | undefined;
    try {
      const longToken = await exchangeLongLivedUserToken(graph, s, userToken);
      page = (await listManagedPages(graph, longToken)).find((p) => p.id === pageId);
      if (!page) return err(reply, 404, 'not_found', 'Esa página no está entre las que administras');
      await subscribePage(graph, page.accessToken, pageId);
    } catch (e) {
      req.log.warn({ message: (e as Error).message }, 'Falló la conexión de la página');
      return err(reply, 502, 'meta_connect', 'Meta no permitió conectar la página. Vuelve a intentarlo aceptando todos los permisos.');
    }
    const connected: { channel: 'messenger' | 'instagram'; id: string; name: string | null }[] = [];
    try {
      await tenant(req, async (c) => {
        const save = async (channel: 'messenger' | 'instagram', externalId: string, name: string | null) => {
          const row = await c.query<{ id: string }>(
            `INSERT INTO channel_accounts (tenant_id, channel, external_account_id, display_name)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (channel, external_account_id) DO UPDATE
               SET display_name = COALESCE(EXCLUDED.display_name, channel_accounts.display_name), connected_at = now()
             RETURNING id`,
            [u.tenantId, channel, externalId, name],
          );
          const id = row.rows[0]!.id;
          const enc = encryptCredentials(JSON.stringify({ accessToken: page!.accessToken, pageId }), s.masterKey, id);
          await c.query(
            `UPDATE channel_accounts SET credentials_enc = $2, credentials_key_id = $3, disconnected_at = NULL, disconnect_reason = NULL,
                    token_expires_at = NULL, credentials_invalid_at = NULL, credentials_error = NULL,
                    credentials_checked_at = now(), credentials_alerted_at = NULL, credentials_alert_state = NULL
              WHERE id = $1`,
            [id, enc, s.masterKeyId ?? null],
          );
          connected.push({ channel, id, name });
        };
        await save('messenger', pageId, page!.name);
        if (instagram && page!.instagram) await save('instagram', page!.instagram.id, page!.instagram.username ? `@${page!.instagram.username}` : page!.name);
      });
    } catch (e) {
      if ((e as { code?: string }).code === '42501') return err(reply, 409, 'taken', 'Esa página o cuenta ya está conectada en otro negocio');
      throw e;
    }
    await deps.publish(u.tenantId, { type: 'channel.updated' });
    return {
      ok: true,
      connected,
      warnings: instagram && !page.instagram ? ['Esta página no tiene una cuenta de Instagram profesional vinculada: solo se conectó Messenger.'] : [],
    };
  });

  /** Token y página de una cuenta de Messenger o Instagram de este negocio. */
  async function metaAccount(c: PoolClient, accountId: string) {
    const g = deps.graph;
    if (!g) return { error: 'El servidor no tiene configurado el acceso a Meta.' } as const;
    const row = (
      await c.query<{ id: string; channel: Channel; external_account_id: string; credentials_enc: Buffer | null }>(
        `SELECT id, channel, external_account_id, credentials_enc FROM channel_accounts WHERE id = $1 AND status = 'active'`,
        [accountId],
      )
    ).rows[0];
    if (!row || (row.channel !== 'messenger' && row.channel !== 'instagram')) return { error: 'Cuenta no encontrada' } as const;
    if (!row.credentials_enc) return { error: 'La cuenta no tiene credenciales: vuelve a conectarla.' } as const;
    try {
      const creds = JSON.parse(decryptCredentials(row.credentials_enc, g.masterKey, row.id)) as { accessToken?: string; pageId?: string };
      const pageId = row.channel === 'messenger' ? row.external_account_id : creds.pageId;
      if (!creds.accessToken || !pageId) return { error: 'La cuenta no tiene credenciales: vuelve a conectarla.' } as const;
      return { channel: row.channel as 'messenger' | 'instagram', token: creds.accessToken, pageId, graph: metaGraph(g) };
    } catch {
      return { error: 'No se pudieron leer las credenciales: vuelve a conectarla.' } as const;
    }
  }

  // Preguntas que el cliente ve al abrir el chat (ice breakers), leídas de Meta.
  app.get<{ Params: { id: string } }>('/api/v1/channels/:id/ice-breakers', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Cuenta no encontrada');
    const acc = await tenant(req, (c) => metaAccount(c, req.params.id));
    if ('error' in acc) return err(reply, 409, 'unavailable', acc.error ?? 'No disponible');
    try {
      return { items: await getIceBreakers(acc.graph, acc.token, acc.channel), max: ICE_BREAKERS_MAX, questionMax: ICE_BREAKER_QUESTION_MAX };
    } catch (e) {
      return err(reply, 502, 'meta_error', `Meta no devolvió las preguntas: ${(e as Error).message}`);
    }
  });

  const iceBreakersSchema = z.object({
    items: z
      .array(z.string().trim().min(1, 'Una pregunta está vacía').max(ICE_BREAKER_QUESTION_MAX, `Cada pregunta tiene como máximo ${ICE_BREAKER_QUESTION_MAX} caracteres`))
      .max(ICE_BREAKERS_MAX, `Hasta ${ICE_BREAKERS_MAX} preguntas`),
  });

  app.put<{ Params: { id: string } }>('/api/v1/channels/:id/ice-breakers', async (req, reply) => {
    const u = user(req);
    if (u.role === 'agent') return err(reply, 403, 'forbidden', 'Solo el dueño o un administrador puede cambiar esto');
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Cuenta no encontrada');
    const parsed = iceBreakersSchema.safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', parsed.error.issues[0]?.message ?? 'Datos inválidos');
    if (new Set(parsed.data.items.map((q) => q.toLowerCase())).size !== parsed.data.items.length) return err(reply, 400, 'invalid_input', 'Hay dos preguntas iguales');
    const acc = await tenant(req, (c) => metaAccount(c, req.params.id));
    if ('error' in acc) return err(reply, 409, 'unavailable', acc.error ?? 'No disponible');
    try {
      // Al tocarla, al bot le llega la pregunta como si el cliente la hubiera escrito.
      await setIceBreakers(acc.graph, acc.token, acc.channel, parsed.data.items.map((q, i) => ({ question: q, payload: `pregunta:${i + 1}` })));
    } catch (e) {
      return err(reply, 502, 'meta_error', `Meta no guardó las preguntas: ${(e as Error).message}`);
    }
    req.log.info({ userId: u.userId, accountId: req.params.id, count: parsed.data.items.length }, 'preguntas al abrir el chat actualizadas');
    return { ok: true };
  });

  // ---------------------------------------------------------------- comentarios (Instagram, Facebook, TikTok)

  /** Plazo para contestar por privado: Meta 7 días; TikTok 48 h. */
  const replyWindowMs = (channel: string) => (channel === 'tiktok' ? 48 * 60 * 60 * 1000 : COMMENT_REPLY_WINDOW_MS);
  const commentChannel = z.enum(['instagram', 'messenger', 'tiktok']).optional();

  app.get<{ Querystring: { channel?: string } }>('/api/v1/comments', async (req, reply) => {
    const u = user(req);
    const ch = commentChannel.safeParse(req.query.channel || undefined);
    if (!ch.success) return err(reply, 400, 'invalid_input', 'Canal inválido');
    return tenant(req, async (c) => {
      const items = (
        await c.query<{
          id: string;
          channel: string;
          author_username: string | null;
          author_name: string | null;
          text: string | null;
          media_type: string | null;
          commented_at: Date;
          status: string;
          reply_text: string | null;
          replied_at: Date | null;
          reply_error: string | null;
          conversation_id: string | null;
          replied_by_name: string | null;
          account_name: string | null;
          public_reply_text: string | null;
          public_replied_at: Date | null;
          public_reply_error: string | null;
          public_by_name: string | null;
          hidden: boolean;
        }>(
          `SELECT sc.id, ca.channel, sc.author_username, sc.author_name, sc.text, sc.media_type, sc.commented_at, sc.status, sc.reply_text, sc.replied_at,
                  sc.reply_error, sc.conversation_id, us.name AS replied_by_name, ca.display_name AS account_name,
                  sc.public_reply_text, sc.public_replied_at, sc.public_reply_error, pu.name AS public_by_name, sc.hidden
             FROM social_comments sc
             JOIN channel_accounts ca ON ca.id = sc.channel_account_id
             LEFT JOIN users us ON us.id = sc.replied_by
             LEFT JOIN users pu ON pu.id = sc.public_replied_by
            WHERE $1::text IS NULL OR ca.channel::text = $1
            ORDER BY sc.commented_at DESC LIMIT 100`,
          [ch.data ?? null],
        )
      ).rows;
      const settings = (
        await c.query<{ auto_reply: boolean; reply_text: string; public_reply: boolean; public_reply_text: string }>(
          'SELECT auto_reply, reply_text, public_reply, public_reply_text FROM comment_settings WHERE tenant_id = $1',
          [u.tenantId],
        )
      ).rows[0];
      const nowMs = now().getTime();
      return {
        canManage: u.role !== 'agent',
        settings: {
          autoReply: settings?.auto_reply ?? false,
          replyText: settings?.reply_text ?? COMMENT_REPLY_DEFAULT,
          publicReply: settings?.public_reply ?? false,
          publicReplyText: settings?.public_reply_text ?? COMMENT_PUBLIC_REPLY_DEFAULT,
        },
        items: items.map((r) => ({
          id: r.id,
          channel: r.channel,
          author: r.author_username,
          authorName: r.author_name,
          text: r.text,
          mediaType: r.media_type,
          at: r.commented_at.toISOString(),
          status: r.status,
          // Meta deja contestar por privado una sola vez y dentro de 7 días (TikTok, 48 h).
          canReply: r.status === 'new' || r.status === 'failed' ? nowMs - r.commented_at.getTime() < replyWindowMs(r.channel) : false,
          reply: r.reply_text ? { text: r.reply_text, at: r.replied_at?.toISOString() ?? null, by: r.replied_by_name ?? 'Bot' } : null,
          error: r.reply_error,
          // Respuesta pública debajo del comentario (Instagram y Facebook).
          canReplyPublic: r.channel !== 'tiktok' && !r.public_reply_text && !r.hidden,
          publicReply: r.public_reply_text ? { text: r.public_reply_text, at: r.public_replied_at?.toISOString() ?? null, by: r.public_by_name ?? 'Bot' } : null,
          publicError: r.public_reply_error,
          hidden: r.hidden,
          canHide: r.channel !== 'tiktok',
          conversationId: r.conversation_id,
          account: r.account_name,
        })),
      };
    });
  });

  app.put('/api/v1/comments/settings', async (req, reply) => {
    const u = user(req);
    if (u.role === 'agent') return err(reply, 403, 'forbidden', 'Solo el dueño o un administrador puede cambiar esto');
    const text = (label: string) => z.string().trim().min(1, `Escribe ${label}`).max(1000, `${label[0]!.toUpperCase()}${label.slice(1)} tiene como máximo 1000 caracteres`);
    const parsed = z
      .object({
        autoReply: z.boolean(),
        replyText: text('el mensaje'),
        publicReply: z.boolean().default(false),
        publicReplyText: text('la respuesta pública').default(COMMENT_PUBLIC_REPLY_DEFAULT),
      })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', parsed.error.issues[0]?.message ?? 'Datos inválidos');
    const d = parsed.data;
    await tenant(req, (c) =>
      c.query(
        `INSERT INTO comment_settings (tenant_id, auto_reply, reply_text, public_reply, public_reply_text, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5, $6, now())
         ON CONFLICT (tenant_id) DO UPDATE SET auto_reply = EXCLUDED.auto_reply, reply_text = EXCLUDED.reply_text, public_reply = EXCLUDED.public_reply,
           public_reply_text = EXCLUDED.public_reply_text, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [u.tenantId, d.autoReply, d.replyText, d.publicReply, d.publicReplyText, u.userId],
      ),
    );
    return { ok: true };
  });

  /** Cuenta (y su acceso) de un comentario: Messenger e Instagram por Meta; TikTok por su API. */
  type MetaAcc = { channel: 'messenger' | 'instagram'; token: string; pageId: string; graph: ReturnType<typeof metaGraph> };
  async function commentAccount(
    c: PoolClient,
    channelAccountId: string,
  ): Promise<{ error: string } | ({ kind: 'tiktok' } & TikTokAcc) | ({ kind: 'meta' } & MetaAcc)> {
    const ch = (await c.query<{ channel: Channel }>('SELECT channel FROM channel_accounts WHERE id = $1', [channelAccountId])).rows[0]?.channel;
    if (ch === 'tiktok') {
      const t = await tiktokAccount(c, channelAccountId);
      return 'config' in t ? { kind: 'tiktok', config: t.config } : { error: t.error };
    }
    const m = await metaAccount(c, channelAccountId);
    return m.error !== undefined ? { error: m.error } : { kind: 'meta', channel: m.channel, token: m.token, pageId: m.pageId, graph: m.graph };
  }

  /** Un asesor contesta un comentario por privado (una sola vez, dentro del plazo). */
  app.post<{ Params: { id: string } }>('/api/v1/comments/:id/reply', async (req, reply) => {
    const u = user(req);
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Comentario no encontrado');
    const parsed = z.object({ text: z.string().trim().min(1, 'Escribe el mensaje').max(1000, 'El mensaje tiene como máximo 1000 caracteres') }).safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', parsed.error.issues[0]?.message ?? 'Datos inválidos');
    const result = await tenant(req, async (c) => {
      // Se toma el comentario para que dos asesores no le escriban a la vez.
      const claimed = (
        await c.query<{ id: string; channel_account_id: string; external_comment_id: string }>(
          `UPDATE social_comments sc SET status = 'replied', reply_text = $2, replied_by = $3, replied_at = now(), reply_error = NULL
             FROM channel_accounts ca
            WHERE sc.id = $1 AND ca.id = sc.channel_account_id AND sc.status IN ('new', 'failed')
              AND sc.commented_at > now() - CASE WHEN ca.channel = 'tiktok' THEN interval '48 hours' ELSE interval '7 days' END
            RETURNING sc.id, sc.channel_account_id, sc.external_comment_id`,
          [req.params.id, parsed.data.text, u.userId],
        )
      ).rows[0];
      if (!claimed) return { error: 'gone' as const };
      const acc = await commentAccount(c, claimed.channel_account_id);
      if (!('kind' in acc)) {
        await c.query(`UPDATE social_comments SET status = 'failed', reply_error = $2 WHERE id = $1`, [claimed.id, acc.error]);
        return { error: 'unavailable' as const, message: acc.error };
      }
      return { claimed, acc };
    });
    if ('error' in result) {
      return result.error === 'gone'
        ? err(reply, 409, 'already_replied', 'Ese comentario ya se contestó por privado o ya pasó el plazo para hacerlo')
        : err(reply, 409, 'unavailable', result.message ?? 'No disponible');
    }
    const { acc, claimed } = result;
    try {
      let sent: { recipientId: string | null; messageId: string | null };
      if (acc.kind === 'tiktok') {
        const r = await sendTikTokCommentReply(acc.config, claimed.external_comment_id, parsed.data.text);
        if (!r.ok) throw new Error(r.message);
        sent = { recipientId: null, messageId: r.externalMessageId };
      } else {
        sent = await sendPrivateReply(acc.graph, acc.token, acc.pageId, claimed.external_comment_id, parsed.data.text);
      }
      const channel = acc.kind === 'tiktok' ? 'tiktok' : acc.channel;
      await tenant(req, (c) => recordCommentReply(c, u.tenantId, claimed.id, claimed.channel_account_id, sent, parsed.data.text, u.userId, channel));
    } catch (e) {
      await tenant(req, (c) => c.query(`UPDATE social_comments SET status = 'failed', reply_error = $2 WHERE id = $1`, [claimed.id, (e as Error).message.slice(0, 500)]));
      const net = acc.kind === 'tiktok' ? 'TikTok' : acc.channel === 'instagram' ? 'Instagram' : 'Facebook';
      return err(reply, 502, 'platform_error', `${net} no aceptó el mensaje: ${(e as Error).message}`);
    }
    await deps.publish(u.tenantId, { type: 'channel.updated' });
    return { ok: true };
  });

  /** Respuesta pública debajo del comentario (Instagram y Facebook). */
  app.post<{ Params: { id: string } }>('/api/v1/comments/:id/public-reply', async (req, reply) => {
    const u = user(req);
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Comentario no encontrado');
    const parsed = z.object({ text: z.string().trim().min(1, 'Escribe la respuesta').max(1000, 'La respuesta tiene como máximo 1000 caracteres') }).safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', parsed.error.issues[0]?.message ?? 'Datos inválidos');
    const result = await tenant(req, async (c) => {
      const claimed = (
        await c.query<{ id: string; channel_account_id: string; external_comment_id: string }>(
          `UPDATE social_comments SET public_reply_text = $2, public_replied_by = $3, public_replied_at = now(), public_reply_error = NULL
            WHERE id = $1 AND public_reply_text IS NULL AND NOT hidden
            RETURNING id, channel_account_id, external_comment_id`,
          [req.params.id, parsed.data.text, u.userId],
        )
      ).rows[0];
      if (!claimed) return { error: 'gone' as const };
      const acc = await metaAccount(c, claimed.channel_account_id);
      if (acc.error !== undefined) {
        await c.query(`UPDATE social_comments SET public_reply_text = NULL, public_reply_error = $2 WHERE id = $1`, [claimed.id, acc.error]);
        return { error: 'unavailable' as const, message: acc.error };
      }
      return { claimed, acc };
    });
    if ('error' in result) {
      return result.error === 'gone'
        ? err(reply, 409, 'already_replied', 'Ese comentario ya tiene respuesta pública o está oculto')
        : err(reply, 409, 'unavailable', result.message ?? 'No disponible');
    }
    try {
      const id = await replyToCommentPublicly(result.acc.graph, result.acc.token, result.acc.channel, result.claimed.external_comment_id, parsed.data.text);
      await tenant(req, (c) => c.query('UPDATE social_comments SET public_reply_id = $2 WHERE id = $1', [result.claimed.id, id]));
    } catch (e) {
      await tenant(req, (c) =>
        c.query(`UPDATE social_comments SET public_reply_text = NULL, public_replied_by = NULL, public_replied_at = NULL, public_reply_error = $2 WHERE id = $1`, [
          result.claimed.id,
          (e as Error).message.slice(0, 500),
        ]),
      );
      return err(reply, 502, 'platform_error', `${result.acc.channel === 'instagram' ? 'Instagram' : 'Facebook'} no aceptó la respuesta: ${(e as Error).message}`);
    }
    await deps.publish(u.tenantId, { type: 'channel.updated' });
    return { ok: true };
  });

  /** Oculta o vuelve a mostrar un comentario (spam, insultos). Solo dueño o administrador. */
  app.post<{ Params: { id: string } }>('/api/v1/comments/:id/hide', async (req, reply) => {
    const u = user(req);
    if (u.role === 'agent') return err(reply, 403, 'forbidden', 'Solo el dueño o un administrador puede ocultar comentarios');
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Comentario no encontrado');
    const parsed = z.object({ hidden: z.boolean() }).strict().safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', 'Datos inválidos');
    const found = await tenant(req, async (c) => {
      const row = (
        await c.query<{ id: string; channel_account_id: string; external_comment_id: string }>(
          'SELECT id, channel_account_id, external_comment_id FROM social_comments WHERE id = $1',
          [req.params.id],
        )
      ).rows[0];
      if (!row) return null;
      return { row, acc: await metaAccount(c, row.channel_account_id) };
    });
    if (!found) return err(reply, 404, 'not_found', 'Comentario no encontrado');
    if (found.acc.error !== undefined) return err(reply, 409, 'unavailable', found.acc.error);
    try {
      await hideComment(found.acc.graph, found.acc.token, found.acc.channel, found.row.external_comment_id, parsed.data.hidden);
    } catch (e) {
      return err(reply, 502, 'platform_error', `No se pudo ${parsed.data.hidden ? 'ocultar' : 'mostrar'} el comentario: ${(e as Error).message}`);
    }
    await tenant(req, (c) =>
      c.query(`UPDATE social_comments SET hidden = $2, status = CASE WHEN $2 AND status = 'new' THEN 'ignored' ELSE status END WHERE id = $1`, [
        found.row.id,
        parsed.data.hidden,
      ]),
    );
    await deps.publish(u.tenantId, { type: 'channel.updated' });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/v1/comments/:id/ignore', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Comentario no encontrado');
    const { rowCount } = await tenant(req, (c) => c.query(`UPDATE social_comments SET status = 'ignored' WHERE id = $1 AND status IN ('new', 'failed')`, [req.params.id]));
    if (!rowCount) return err(reply, 409, 'already_replied', 'Ese comentario ya no está pendiente');
    return { ok: true };
  });

  // ---------------------------------------------------------------- catálogo y formulario de WhatsApp

  /** Número de WhatsApp con su cuenta de negocio y token, para hablar con Meta. */
  async function whatsappAccount(c: PoolClient, id: string): Promise<{ error: string } | { error?: undefined; id: string; wabaId: string; token: string; graph: { graphApiVersion: string; graphBaseUrl?: string; fetch?: typeof fetch } }> {
    const g = deps.graph;
    if (!g) return { error: 'El servidor no tiene configurado el acceso a Meta.' };
    const acc = (
      await c.query<{ id: string; waba_id: string | null; credentials_enc: Buffer | null }>(
        `SELECT id, waba_id, credentials_enc FROM channel_accounts WHERE id = $1 AND channel = 'whatsapp' AND status = 'active'`,
        [id],
      )
    ).rows[0];
    if (!acc) return { error: 'Ese número de WhatsApp no está conectado' };
    if (!acc.waba_id || !acc.credentials_enc) return { error: 'Al número le falta la cuenta de WhatsApp Business: vuelva a conectarlo.' };
    let token = '';
    try {
      token = (JSON.parse(decryptCredentials(acc.credentials_enc, g.masterKey, acc.id)) as { accessToken?: string }).accessToken ?? '';
    } catch {
      token = '';
    }
    if (!token) return { error: 'No se pudieron leer las credenciales del número: vuelva a conectarlo.' };
    return {
      id: acc.id,
      wabaId: acc.waba_id,
      token,
      graph: { graphApiVersion: g.graphApiVersion, ...(g.graphBaseUrl ? { graphBaseUrl: g.graphBaseUrl } : {}), ...(g.fetch ? { fetch: g.fetch } : {}) },
    };
  }

  /**
   * Catálogo de Meta del número (se conecta en el Administrador de comercio de Meta) y si el bot
   * muestra los productos con él (con carrito) en vez del carrusel de fotos.
   */
  app.put<{ Params: { id: string } }>('/api/v1/channels/:id/catalog', async (req, reply) => {
    const u = user(req);
    if (u.role === 'agent') return err(reply, 403, 'forbidden', 'Solo el dueño o un administrador puede cambiar esto');
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Cuenta no encontrada');
    const parsed = z
      .object({
        catalogId: z
          .string()
          .trim()
          .regex(/^\d{1,30}$/, 'El id del catálogo son solo números (se ve en el Administrador de comercio de Meta)')
          .nullable(),
        cart: z.boolean(),
      })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', parsed.error.issues[0]?.message ?? 'Datos inválidos');
    const { catalogId, cart } = parsed.data;
    if (cart && !catalogId) return err(reply, 400, 'invalid_input', 'Para mostrar los productos con carrito, primero escribe el id del catálogo');
    const { rowCount } = await tenant(req, (c) =>
      c.query(`UPDATE channel_accounts SET wa_catalog_id = $2, wa_catalog_cart = $3 WHERE id = $1 AND channel = 'whatsapp' AND status = 'active'`, [
        req.params.id,
        catalogId,
        cart,
      ]),
    );
    if (!rowCount) return err(reply, 404, 'not_found', 'Ese número de WhatsApp no está conectado');
    return { ok: true };
  });

  /**
   * Crea en Meta el formulario de cotización del número y lo publica. Si ya había uno, se crea
   * otro (Meta no deja editar uno publicado) y el bot pasa a usar el nuevo.
   */
  app.post<{ Params: { id: string } }>('/api/v1/channels/:id/quote-form', async (req, reply) => {
    const u = user(req);
    if (u.role === 'agent') return err(reply, 403, 'forbidden', 'Solo el dueño o un administrador puede crear el formulario');
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Cuenta no encontrada');
    const acc = await tenant(req, (c) => whatsappAccount(c, req.params.id));
    if (acc.error !== undefined) return err(reply, 409, 'unavailable', acc.error);
    const stamp = now().toISOString().slice(0, 16).replace('T', ' ');
    let created;
    try {
      created = await createWhatsAppFlow(acc.graph, acc.token, acc.wabaId, {
        name: `${QUOTE_FLOW.name} ${stamp}`,
        categories: ['LEAD_GENERATION'],
        json: quoteFlowJson('Déjanos tus datos y un asesor te envía la cotización por este chat.'),
        publish: true,
      });
    } catch (e) {
      return err(reply, 502, 'platform_error', `WhatsApp no aceptó el formulario: ${(e as Error).message}`);
    }
    const status = created.published ? 'published' : 'draft';
    await tenant(req, (c) =>
      c.query(
        `UPDATE channel_accounts SET wa_quote_flow_id = $2, wa_quote_flow_status = $3, wa_quote_flow_errors = $4, wa_quote_flow_at = now() WHERE id = $1`,
        [acc.id, created.id, status, created.errors],
      ),
    );
    return { id: created.id, status, errors: created.errors };
  });

  /** El asesor manda el formulario de cotización al cliente (WhatsApp). */
  app.post<{ Params: { id: string } }>('/api/v1/conversations/:id/quote-form', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Conversación no encontrada');
    const parsed = z.object({ clientId: z.string().uuid().optional() }).strict().safeParse(req.body ?? {});
    if (!parsed.success) return err(reply, 400, 'invalid_input', 'Datos inválidos');
    const clientId = parsed.data.clientId ?? randomUUID();
    const u = user(req);
    const text = 'Toca el botón para dejar tus datos y te preparamos la cotización.';
    const result = await tenant(req, async (c) => {
      const conv = await loadConversation(c, req.params.id);
      if (!conv) return { error: 'not_found' as const };
      if (conv.assigned_user_id !== u.userId) return { error: 'not_assigned' as const };
      if (!conv.recipient) return { error: 'no_recipient' as const };
      if (conv.channel !== 'whatsapp') return { error: 'channel_unsupported' as const };
      const window = windowState({ channel: conv.channel, lastInboundAt: conv.last_inbound_at, now: now(), author: 'agent' });
      if (!agentCanWrite(conv.channel, window)) return { error: 'window_closed' as const, channel: conv.channel };
      const flow = (
        await c.query<{ wa_quote_flow_id: string | null; wa_quote_flow_status: string | null }>(
          `SELECT ca.wa_quote_flow_id, ca.wa_quote_flow_status FROM conversations cv JOIN channel_accounts ca ON ca.id = cv.channel_account_id WHERE cv.id = $1`,
          [conv.id],
        )
      ).rows[0];
      if (!flow?.wa_quote_flow_id || flow.wa_quote_flow_status !== 'published') return { error: 'no_form' as const };
      const key = outboundIdempotencyKey(conv.id, clientId, `agent-quote-form:${u.userId}`);
      const existing = await findOutboundByKey(c, key);
      if (existing.rows[0]) return { id: existing.rows[0].id, duplicate: true };
      const message = await c.query<{ id: string }>(
        `INSERT INTO messages (tenant_id, conversation_id, direction, author, type, body, attachments, sent_by_user_id)
         VALUES ($1, $2, 'out', 'agent', 'text', $3, $4, $5) RETURNING id`,
        [u.tenantId, conv.id, text, JSON.stringify([{ quoteForm: true }]), u.userId],
      );
      const outbound = await c.query<{ id: string }>(
        `INSERT INTO outbound_messages (tenant_id, conversation_id, message_id, idempotency_key, channel, payload)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [u.tenantId, conv.id, message.rows[0]!.id, key, conv.channel, JSON.stringify({ kind: 'form', flowId: flow.wa_quote_flow_id, text, to: conv.recipient, author: 'agent' })],
      );
      await c.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [conv.id]);
      return { id: outbound.rows[0]!.id, duplicate: false };
    });
    if ('error' in result) {
      switch (result.error) {
        case 'not_found':
          return err(reply, 404, 'not_found', 'Conversación no encontrada');
        case 'not_assigned':
          return err(reply, 409, 'not_assigned', 'Toma la conversación antes de responder');
        case 'no_recipient':
          return err(reply, 409, 'no_recipient', 'No se encontró el destinatario de esta conversación');
        case 'channel_unsupported':
          return err(reply, 400, 'invalid_input', 'El formulario solo existe en WhatsApp');
        case 'window_closed':
          return err(reply, 409, 'window_closed', windowClosedMessage(result.channel));
        case 'no_form':
          return err(reply, 409, 'no_form', 'Este número todavía no tiene el formulario de cotización publicado (WhatsApp → Formulario de cotización)');
      }
    }
    if (!result.duplicate) {
      await deps.enqueueOutbound(u.tenantId, [result.id]);
      await deps.publish(u.tenantId, { type: 'message.new', conversationId: req.params.id, direction: 'out', author: 'agent' });
    }
    return { ok: true };
  });

  // ---------------------------------------------------------------- bienvenida de Messenger

  app.get<{ Params: { id: string } }>('/api/v1/channels/:id/welcome', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Cuenta no encontrada');
    const acc = await tenant(req, (c) => metaAccount(c, req.params.id));
    if (acc.error !== undefined) return err(reply, 409, 'unavailable', acc.error);
    if (acc.channel !== 'messenger') return err(reply, 400, 'invalid_input', 'La bienvenida es solo de Messenger');
    try {
      return { ...(await getMessengerWelcome(acc.graph, acc.token)), limits: MESSENGER_WELCOME };
    } catch (e) {
      return err(reply, 502, 'platform_error', `Facebook no devolvió la bienvenida: ${(e as Error).message}`);
    }
  });

  app.put<{ Params: { id: string } }>('/api/v1/channels/:id/welcome', async (req, reply) => {
    const u = user(req);
    if (u.role === 'agent') return err(reply, 403, 'forbidden', 'Solo el dueño o un administrador puede cambiar esto');
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Cuenta no encontrada');
    const parsed = z
      .object({
        getStarted: z.boolean(),
        greeting: z.string().trim().max(MESSENGER_WELCOME.greetingMax, `El saludo tiene como máximo ${MESSENGER_WELCOME.greetingMax} caracteres`),
        menu: z
          .array(z.string().trim().min(1, 'Un botón del menú está vacío').max(MESSENGER_WELCOME.menuTitleMax, `Cada botón tiene como máximo ${MESSENGER_WELCOME.menuTitleMax} caracteres`))
          .max(MESSENGER_WELCOME.menuMax, `El menú tiene como máximo ${MESSENGER_WELCOME.menuMax} botones`),
      })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', parsed.error.issues[0]?.message ?? 'Datos inválidos');
    if (new Set(parsed.data.menu.map((m) => m.toLocaleLowerCase('es'))).size !== parsed.data.menu.length) {
      return err(reply, 400, 'invalid_input', 'Hay dos botones del menú iguales');
    }
    const acc = await tenant(req, (c) => metaAccount(c, req.params.id));
    if (acc.error !== undefined) return err(reply, 409, 'unavailable', acc.error);
    if (acc.channel !== 'messenger') return err(reply, 400, 'invalid_input', 'La bienvenida es solo de Messenger');
    try {
      await setMessengerWelcome(acc.graph, acc.token, parsed.data);
    } catch (e) {
      return err(reply, 502, 'platform_error', `Facebook no aceptó la bienvenida: ${(e as Error).message}`);
    }
    return { ok: true };
  });

  // ---------------------------------------------------------------- de dónde llegan los clientes

  /**
   * Resumen del origen de las conversaciones (anuncios, enlaces, publicaciones) en los últimos
   * días, por canal. Sirve para saber qué anuncios y enlaces traen clientes.
   */
  app.get<{ Querystring: { channel?: string; days?: string } }>('/api/v1/referrals', async (req, reply) => {
    const ch = z.enum(['whatsapp', 'instagram', 'messenger', 'tiktok']).optional().safeParse(req.query.channel || undefined);
    const days = z.coerce.number().int().min(1).max(365).default(30).safeParse(req.query.days ?? undefined);
    if (!ch.success || !days.success) return err(reply, 400, 'invalid_input', 'Datos inválidos');
    return tenant(req, async (c) => {
      const totals = (
        await c.query<{ total: string; with_ref: string }>(
          `SELECT count(*) AS total, count(c.referral) AS with_ref
             FROM conversations c JOIN channel_accounts ca ON ca.id = c.channel_account_id
            WHERE c.created_at > now() - make_interval(days => $1) AND ($2::text IS NULL OR ca.channel::text = $2)`,
          [days.data, ch.data ?? null],
        )
      ).rows[0];
      const groups = (
        await c.query<{ source: string; label: string | null; ad_id: string | null; ref: string | null; n: string; last_at: Date }>(
          `SELECT c.referral->>'source' AS source, coalesce(c.referral->>'adTitle', c.referral->>'ref') AS label,
                  c.referral->>'adId' AS ad_id, c.referral->>'ref' AS ref, count(*) AS n, max(c.created_at) AS last_at
             FROM conversations c JOIN channel_accounts ca ON ca.id = c.channel_account_id
            WHERE c.referral IS NOT NULL AND c.created_at > now() - make_interval(days => $1) AND ($2::text IS NULL OR ca.channel::text = $2)
            GROUP BY 1, 2, 3, 4 ORDER BY count(*) DESC, max(c.created_at) DESC LIMIT 20`,
          [days.data, ch.data ?? null],
        )
      ).rows;
      return {
        days: days.data,
        total: Number(totals?.total ?? 0),
        withReferral: Number(totals?.with_ref ?? 0),
        items: groups.map((g) => ({
          source: g.source,
          label: g.label,
          adId: g.ad_id,
          ref: g.ref,
          count: Number(g.n),
          lastAt: g.last_at.toISOString(),
        })),
      };
    });
  });

  // ---------------------------------------------------------------- TikTok

  type TikTokAcc = { config: TikTokSendConfig };
  /** Token y cuenta de TikTok de este negocio. */
  async function tiktokAccount(c: PoolClient, accountId: string): Promise<{ error: string } | TikTokAcc> {
    const t = deps.tiktok;
    if (!t) return { error: 'El servidor no tiene configurado el acceso a TikTok.' };
    const row = (
      await c.query<{ id: string; channel: Channel; external_account_id: string; credentials_enc: Buffer | null }>(
        `SELECT id, channel, external_account_id, credentials_enc FROM channel_accounts WHERE id = $1 AND status = 'active'`,
        [accountId],
      )
    ).rows[0];
    if (!row || row.channel !== 'tiktok') return { error: 'Cuenta no encontrada' };
    if (!row.credentials_enc) return { error: 'La cuenta no tiene credenciales: vuelve a conectarla.' };
    try {
      const creds = JSON.parse(decryptCredentials(row.credentials_enc, t.masterKey, row.id)) as { accessToken?: string };
      if (!creds.accessToken) return { error: 'La cuenta no tiene credenciales: vuelve a conectarla.' };
      return {
        config: {
          businessId: row.external_account_id,
          accessToken: creds.accessToken,
          ...(t.apiBaseUrl ? { apiBaseUrl: t.apiBaseUrl } : {}),
          ...(t.fetch ? { fetch: t.fetch } : {}),
        },
      };
    } catch {
      return { error: 'No se pudieron leer las credenciales: vuelve a conectarla.' };
    }
  }

  const TIKTOK_STATE_COOKIE = 'zenith_tiktok_state';

  app.get('/api/v1/channels/tiktok/signup', async (req) => {
    const t = deps.tiktok;
    const canConnect = user(req).role !== 'agent';
    if (!t || !canConnect) return { enabled: false, canConnect };
    return { enabled: Boolean(t.simulated || (t.authUrl && t.redirectUri)), canConnect, simulated: Boolean(t.simulated) };
  });

  /**
   * Empieza la autorización: guarda un `state` en una cookie y devuelve la url de TikTok. TikTok
   * vuelve al panel (/tiktok/conectar?code=…&state=…) y el panel lo manda a /connect.
   */
  app.post('/api/v1/channels/tiktok/start', async (req, reply) => {
    const u = user(req);
    if (u.role === 'agent') return err(reply, 403, 'forbidden', 'Solo el dueño o un administrador puede conectar cuentas');
    const t = deps.tiktok;
    if (!t) return err(reply, 503, 'not_configured', 'La conexión con TikTok no está configurada en el servidor');
    const state = randomUUID();
    reply.setCookie(TIKTOK_STATE_COOKIE, state, { path: '/api/v1/channels/tiktok', httpOnly: true, sameSite: 'strict', secure: deps.secureCookies, maxAge: 15 * 60 });
    if (t.simulated) return { simulated: true, state };
    if (!t.authUrl || !t.redirectUri) return err(reply, 503, 'not_configured', 'Falta la url de autorización de TikTok en el servidor');
    return { url: buildTikTokAuthUrl(t.authUrl, state) };
  });

  app.post('/api/v1/channels/tiktok/connect', async (req, reply) => {
    const u = user(req);
    if (u.role === 'agent') return err(reply, 403, 'forbidden', 'Solo el dueño o un administrador puede conectar cuentas');
    const t = deps.tiktok;
    if (!t) return err(reply, 503, 'not_configured', 'La conexión con TikTok no está configurada en el servidor');
    const parsed = z.object({ code: z.string().trim().min(1).max(1000), state: z.string().uuid() }).strict().safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', 'Falta la autorización de TikTok');
    const expected = req.cookies[TIKTOK_STATE_COOKIE];
    reply.clearCookie(TIKTOK_STATE_COOKIE, { path: '/api/v1/channels/tiktok' });
    if (!expected || expected !== parsed.data.state) return err(reply, 400, 'invalid_state', 'La autorización venció o no es de esta sesión: vuelve a empezar');
    let tokens;
    try {
      tokens = await exchangeTikTokCode(
        { appId: t.appId, appSecret: t.appSecret, ...(t.apiBaseUrl ? { apiBaseUrl: t.apiBaseUrl } : {}), ...(t.fetch ? { fetch: t.fetch } : {}) },
        parsed.data.code,
        t.redirectUri ?? '',
      );
    } catch (e) {
      req.log.warn({ message: (e as Error).message }, 'TikTok no aceptó la autorización');
      return err(reply, 502, 'tiktok_auth', 'TikTok no aceptó la autorización: vuelve a intentarlo aceptando todos los permisos.');
    }
    const missing = TIKTOK_REQUIRED_SCOPES.filter((s) => tokens.scope.length && !tokens.scope.includes(s));
    let accountId: string;
    try {
      accountId = await tenant(req, async (c) => {
        const row = await c.query<{ id: string }>(
          `INSERT INTO channel_accounts (tenant_id, channel, external_account_id, display_name)
           VALUES ($1, 'tiktok', $2, 'Cuenta de TikTok')
           ON CONFLICT (channel, external_account_id) DO UPDATE SET connected_at = now()
           RETURNING id`,
          [u.tenantId, tokens.businessId],
        );
        const id = row.rows[0]!.id;
        const enc = encryptCredentials(
          JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, accessExpiresAt: tokens.accessExpiresAt, refreshExpiresAt: tokens.refreshExpiresAt }),
          t.masterKey,
          id,
        );
        await c.query(
          `UPDATE channel_accounts SET credentials_enc = $2, credentials_key_id = $3, disconnected_at = NULL, disconnect_reason = NULL,
                  token_expires_at = $4, credentials_invalid_at = NULL, credentials_error = NULL,
                  credentials_checked_at = now(), credentials_alerted_at = NULL, credentials_alert_state = NULL
            WHERE id = $1`,
          [id, enc, t.masterKeyId ?? null, tokens.accessExpiresAt],
        );
        return id;
      });
    } catch (e) {
      if ((e as { code?: string }).code === '42501') return err(reply, 409, 'taken', 'Esa cuenta de TikTok ya está conectada en otro negocio');
      throw e;
    }
    await deps.publish(u.tenantId, { type: 'channel.updated' });
    return {
      ok: true,
      id: accountId,
      warnings: missing.length ? ['No se aceptaron todos los permisos de mensajes: el bot puede no recibir o no poder enviar. Vuelve a conectar aceptándolos todos.'] : [],
    };
  });

  // ---------------------------------------------------------------- etiquetas de contactos

  const TAG_COLORS = ['gray', 'red', 'orange', 'amber', 'lime', 'green', 'teal', 'sky', 'blue', 'violet', 'pink'] as const;
  const groupNameSchema = z
    .string()
    .transform((g) => g.trim().replace(/\s+/g, ' '))
    .pipe(z.string().min(1, 'El grupo necesita un nombre').max(30, 'El nombre del grupo tiene como máximo 30 caracteres'));
  const descriptionSchema = z
    .string()
    .max(200, 'La descripción tiene como máximo 200 caracteres')
    .transform((d) => d.trim() || null)
    .nullable();
  const tagCreateSchema = z
    .object({
      name: tagSchema,
      color: z.enum(TAG_COLORS).optional(),
      group: groupNameSchema.nullable().optional(),
      description: descriptionSchema.optional(),
    })
    .strict();
  const tagPatchSchema = z
    .object({
      name: tagSchema.optional(),
      color: z.enum(TAG_COLORS).optional(),
      group: groupNameSchema.nullable().optional(),
      description: descriptionSchema.optional(),
    })
    .strict()
    .refine((v) => Object.keys(v).length > 0, 'No hay cambios');
  const groupCreateSchema = z.object({ name: groupNameSchema, exclusive: z.boolean().optional() }).strict();
  const groupPatchSchema = z
    .object({ name: groupNameSchema.optional(), exclusive: z.boolean().optional() })
    .strict()
    .refine((v) => Object.keys(v).length > 0, 'No hay cambios');

  /** Color estable para una etiqueta nueva sin color elegido. */
  const autoColor = (name: string) => {
    let h = 0;
    for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return TAG_COLORS[1 + (h % (TAG_COLORS.length - 1))]!;
  };

  const canManageTags = (req: FastifyRequest) => user(req).role !== 'agent';
  const tagParam = (raw: string) => tagSchema.safeParse(raw);
  const pgCode = (e: unknown) => (e as { code?: string })?.code;

  // ---------------------------------------------------------------- privacidad

  /** Plazos que se ofrecen en el panel (días). null: guardar sin límite. */
  const RETENTION_CHOICES = [null, 180, 365, 730, 1095] as const;

  app.get('/api/v1/settings/privacy', async (req) => {
    const u = user(req);
    const row = await tenant(req, async (c) =>
      (await c.query<{ days: number | null; updated_at: Date }>('SELECT conversation_retention_days AS days, updated_at FROM privacy_settings WHERE tenant_id = $1', [u.tenantId])).rows[0],
    );
    return { retentionDays: row?.days ?? null, updatedAt: row?.updated_at?.toISOString() ?? null, canManage: u.role !== 'agent', choices: RETENTION_CHOICES };
  });

  app.put('/api/v1/settings/privacy', async (req, reply) => {
    const u = user(req);
    if (u.role === 'agent') return err(reply, 403, 'forbidden', 'Solo el dueño o un administrador puede cambiar esto');
    const parsed = z
      .object({ retentionDays: z.union([z.null(), z.literal(180), z.literal(365), z.literal(730), z.literal(1095)], { message: 'Elige uno de los plazos' }) })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', parsed.error.issues[0]?.message ?? 'Datos inválidos');
    await tenant(req, (c) =>
      c.query(
        `INSERT INTO privacy_settings (tenant_id, conversation_retention_days, updated_by, updated_at) VALUES ($1, $2, $3, now())
         ON CONFLICT (tenant_id) DO UPDATE SET conversation_retention_days = EXCLUDED.conversation_retention_days, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [u.tenantId, parsed.data.retentionDays, u.userId],
      ),
    );
    req.log.info({ userId: u.userId, retentionDays: parsed.data.retentionDays }, 'plazo de conversaciones cambiado');
    return { ok: true, retentionDays: parsed.data.retentionDays };
  });

  app.get('/api/v1/contact-tags', async (req) => {
    return tenant(req, async (c) => {
      const tags = await c.query<{ tag: string; count: number; color: string | null; group_name: string | null; description: string | null }>(
        `WITH used AS (SELECT tg, count(*)::int AS n FROM contacts, unnest(tags) tg GROUP BY tg)
         SELECT coalesce(d.name, u.tg) AS tag, coalesce(u.n, 0) AS count, d.color, d.group_name, d.description
           FROM contact_tag_defs d
           FULL JOIN used u ON u.tg = d.name
           LEFT JOIN contact_tag_groups g ON g.tenant_id = d.tenant_id AND g.name = d.group_name
          ORDER BY g.position NULLS LAST, d.group_name NULLS LAST, d.position, coalesce(u.n, 0) DESC, 1
          LIMIT 300`,
      );
      const groups = await c.query<{ name: string; exclusive: boolean }>(
        'SELECT name, exclusive FROM contact_tag_groups ORDER BY position, created_at, name',
      );
      return {
        items: tags.rows.map((t) => ({
          tag: t.tag,
          count: t.count,
          color: t.color ?? autoColor(t.tag),
          group: t.group_name,
          description: t.description,
        })),
        groups: groups.rows,
        canManage: canManageTags(req),
      };
    });
  });

  app.post('/api/v1/contact-tags', async (req, reply) => {
    const parsed = tagCreateSchema.safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', parsed.error.issues[0]?.message ?? 'Datos inválidos');
    const v = parsed.data;
    try {
      await tenant(req, (c) =>
        c.query(
          `INSERT INTO contact_tag_defs (tenant_id, name, color, group_name, description, position)
           VALUES (app_current_tenant(), $1, $2, $3, $4, (SELECT coalesce(max(position), 0) + 1 FROM contact_tag_defs))`,
          [v.name, v.color ?? autoColor(v.name), v.group ?? null, v.description ?? null],
        ),
      );
    } catch (e) {
      if (pgCode(e) === '23505') return err(reply, 409, 'conflict', 'Ya existe una etiqueta con ese nombre');
      if (pgCode(e) === '23503') return err(reply, 400, 'invalid_input', 'Ese grupo no existe');
      throw e;
    }
    return reply.code(201).send({ ok: true, name: v.name });
  });

  app.patch<{ Params: { name: string } }>('/api/v1/contact-tags/:name', async (req, reply) => {
    if (!canManageTags(req)) return err(reply, 403, 'forbidden', 'Solo un administrador puede editar etiquetas');
    const current = tagParam(req.params.name);
    if (!current.success) return err(reply, 404, 'not_found', 'Etiqueta no encontrada');
    const parsed = tagPatchSchema.safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', parsed.error.issues[0]?.message ?? 'Datos inválidos');
    const from = current.data;
    const v = parsed.data;
    let result: 'ok' | 'not_found' | 'merged';
    try {
      result = await tenant(req, async (c) => {
        // Las etiquetas que solo existían en contactos (sin definición) se registran al editarlas.
        await c.query(
          `INSERT INTO contact_tag_defs (tenant_id, name, color)
           SELECT app_current_tenant(), $1, $2 WHERE EXISTS (SELECT 1 FROM contacts WHERE $1 = ANY (tags))
           ON CONFLICT DO NOTHING`,
          [from, autoColor(from)],
        );
        const exists = await c.query('SELECT 1 FROM contact_tag_defs WHERE name = $1', [from]);
        if (!exists.rowCount) return 'not_found';
        let target = from;
        let merged = false;
        if (v.name && v.name !== from) {
          target = v.name;
          // Renombrar a una etiqueta que ya existe = fusionarlas: los contactos quedan con la otra.
          merged = !!(await c.query('SELECT 1 FROM contact_tag_defs WHERE name = $1', [target])).rowCount;
          await c.query(
            `UPDATE contacts
                SET tags = ARRAY(SELECT t FROM unnest(array_replace(tags, $1, $2)) WITH ORDINALITY AS x(t, i) GROUP BY t ORDER BY min(i)),
                    updated_at = now()
              WHERE $1 = ANY (tags)`,
            [from, target],
          );
          if (merged) await c.query('DELETE FROM contact_tag_defs WHERE name = $1', [from]);
          else await c.query('UPDATE contact_tag_defs SET name = $2 WHERE name = $1', [from, target]);
        }
        await c.query(
          `UPDATE contact_tag_defs SET
              color = CASE WHEN $2 THEN $3 ELSE color END,
              group_name = CASE WHEN $4 THEN $5 ELSE group_name END,
              description = CASE WHEN $6 THEN $7 ELSE description END
            WHERE name = $1`,
          [
            target,
            v.color !== undefined && !merged,
            v.color ?? null,
            v.group !== undefined && !merged,
            v.group ?? null,
            v.description !== undefined && !merged,
            v.description ?? null,
          ],
        );
        return merged ? 'merged' : 'ok';
      });
    } catch (e) {
      if (pgCode(e) === '23503') return err(reply, 400, 'invalid_input', 'Ese grupo no existe');
      throw e;
    }
    if (result === 'not_found') return err(reply, 404, 'not_found', 'Etiqueta no encontrada');
    return { ok: true, merged: result === 'merged' };
  });

  app.delete<{ Params: { name: string } }>('/api/v1/contact-tags/:name', async (req, reply) => {
    if (!canManageTags(req)) return err(reply, 403, 'forbidden', 'Solo un administrador puede borrar etiquetas');
    const name = tagParam(req.params.name);
    if (!name.success) return err(reply, 404, 'not_found', 'Etiqueta no encontrada');
    const removed = await tenant(req, async (c) => {
      const contacts = await c.query(
        'UPDATE contacts SET tags = array_remove(tags, $1), updated_at = now() WHERE $1 = ANY (tags)',
        [name.data],
      );
      const def = await c.query('DELETE FROM contact_tag_defs WHERE name = $1', [name.data]);
      return { contacts: contacts.rowCount ?? 0, found: (def.rowCount ?? 0) + (contacts.rowCount ?? 0) > 0 };
    });
    if (!removed.found) return err(reply, 404, 'not_found', 'Etiqueta no encontrada');
    return { ok: true, contacts: removed.contacts };
  });

  app.post('/api/v1/contact-tag-groups', async (req, reply) => {
    if (!canManageTags(req)) return err(reply, 403, 'forbidden', 'Solo un administrador puede crear grupos');
    const parsed = groupCreateSchema.safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', parsed.error.issues[0]?.message ?? 'Datos inválidos');
    try {
      await tenant(req, (c) =>
        c.query(
          `INSERT INTO contact_tag_groups (tenant_id, name, exclusive, position)
           VALUES (app_current_tenant(), $1, $2, (SELECT coalesce(max(position), 0) + 1 FROM contact_tag_groups))`,
          [parsed.data.name, parsed.data.exclusive ?? false],
        ),
      );
    } catch (e) {
      if (pgCode(e) === '23505') return err(reply, 409, 'conflict', 'Ya existe un grupo con ese nombre');
      throw e;
    }
    return reply.code(201).send({ ok: true });
  });

  app.patch<{ Params: { name: string } }>('/api/v1/contact-tag-groups/:name', async (req, reply) => {
    if (!canManageTags(req)) return err(reply, 403, 'forbidden', 'Solo un administrador puede editar grupos');
    const parsed = groupPatchSchema.safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', parsed.error.issues[0]?.message ?? 'Datos inválidos');
    const v = parsed.data;
    let count: number;
    try {
      count = await tenant(req, async (c) => {
        const r = await c.query(
          `UPDATE contact_tag_groups SET
              name = CASE WHEN $2 THEN $3 ELSE name END,
              exclusive = CASE WHEN $4 THEN $5 ELSE exclusive END
            WHERE name = $1`,
          [req.params.name, v.name !== undefined, v.name ?? null, v.exclusive !== undefined, v.exclusive ?? false],
        );
        return r.rowCount ?? 0;
      });
    } catch (e) {
      if (pgCode(e) === '23505') return err(reply, 409, 'conflict', 'Ya existe un grupo con ese nombre');
      throw e;
    }
    if (!count) return err(reply, 404, 'not_found', 'Grupo no encontrado');
    return { ok: true };
  });

  app.delete<{ Params: { name: string } }>('/api/v1/contact-tag-groups/:name', async (req, reply) => {
    if (!canManageTags(req)) return err(reply, 403, 'forbidden', 'Solo un administrador puede borrar grupos');
    // Las etiquetas del grupo se conservan, sin grupo.
    const count = await tenant(req, async (c) => (await c.query('DELETE FROM contact_tag_groups WHERE name = $1', [req.params.name])).rowCount ?? 0);
    if (!count) return err(reply, 404, 'not_found', 'Grupo no encontrado');
    return { ok: true };
  });

  /**
   * Prepara las etiquetas de un contacto antes de guardarlas: registra las nuevas y, en los
   * grupos de una sola opción, deja solo la última que se agregó (cambiar de "potencial" a
   * "cliente" reemplaza en vez de acumular).
   */
  async function resolveContactTags(c: PoolClient, tags: string[]): Promise<string[]> {
    if (!tags.length) return tags;
    await c.query(
      `INSERT INTO contact_tag_defs (tenant_id, name, color, position)
       SELECT app_current_tenant(), t.name, t.color, (SELECT coalesce(max(position), 0) FROM contact_tag_defs) + t.i
         FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS t(name, color, i)
       ON CONFLICT DO NOTHING`,
      [tags, tags.map(autoColor)],
    );
    const { rows } = await c.query<{ name: string; group_name: string }>(
      `SELECT d.name, d.group_name FROM contact_tag_defs d
         JOIN contact_tag_groups g ON g.tenant_id = d.tenant_id AND g.name = d.group_name
        WHERE g.exclusive AND d.name = ANY ($1)`,
      [tags],
    );
    const groupOf = new Map(rows.map((r) => [r.name, r.group_name]));
    const taken = new Set<string>();
    const keep: string[] = [];
    for (const t of [...tags].reverse()) {
      const g = groupOf.get(t);
      if (g) {
        if (taken.has(g)) continue;
        taken.add(g);
      }
      keep.unshift(t);
    }
    return keep;
  }

  app.get<{ Params: { id: string } }>('/api/v1/contacts/:id', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Contacto no encontrado');
    const data = await tenant(req, async (c) => {
      const contact = (await c.query<ContactRow>(`${CONTACT_SUMMARY} WHERE ct.id = $1`, [req.params.id])).rows[0];
      if (!contact) return null;
      const conversations = await c.query<{
        id: string;
        mode: string;
        status: string;
        channel: string;
        created_at: Date;
        updated_at: Date;
        last_body: string | null;
        last_author: string | null;
        last_type: string | null;
      }>(
        `SELECT c.id, c.mode, c.status, ca.channel, c.created_at, c.updated_at,
                lm.body AS last_body, lm.author AS last_author, lm.type AS last_type
           FROM conversations c
           JOIN channel_accounts ca ON ca.id = c.channel_account_id
           LEFT JOIN LATERAL (SELECT body, author, type FROM messages m
                               WHERE m.conversation_id = c.id ORDER BY seq DESC LIMIT 1) lm ON true
          WHERE c.contact_id = $1
          ORDER BY c.updated_at DESC
          LIMIT 20`,
        [req.params.id],
      );
      return { contact, conversations: conversations.rows };
    });
    if (!data) return err(reply, 404, 'not_found', 'Contacto no encontrado');
    return {
      ...presentContact(data.contact),
      conversations: data.conversations.map((r) => ({
        id: r.id,
        mode: r.mode,
        status: r.status,
        channel: r.channel,
        startedAt: r.created_at,
        updatedAt: r.updated_at,
        lastMessage: r.last_author ? { body: r.last_body, author: r.last_author, type: r.last_type } : null,
      })),
    };
  });

  const contactPatchSchema = z
    .object({
      name: z.string().trim().min(1, 'El nombre no puede quedar vacío').max(80).optional(),
      tags: z
        .array(tagSchema)
        .max(15, 'Máximo 15 etiquetas por contacto')
        .transform((tags) => [...new Set(tags)])
        .optional(),
      notes: z
        .string()
        .max(2000, 'Las notas tienen como máximo 2000 caracteres')
        .transform((n) => n.trim() || null)
        .nullable()
        .optional(),
      optOutFollowups: z.boolean().optional(),
    })
    .strict()
    .refine((v) => Object.keys(v).length > 0, 'No hay cambios');

  app.patch<{ Params: { id: string } }>('/api/v1/contacts/:id', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Contacto no encontrado');
    const parsed = contactPatchSchema.safeParse(req.body);
    if (!parsed.success) return err(reply, 400, 'invalid_input', parsed.error.issues[0]?.message ?? 'Datos inválidos');
    const v = parsed.data;
    const updated = await tenant(req, async (c) => {
      // Primero se confirma que el contacto es de este negocio: si no, no se registra ninguna etiqueta.
      if (!(await c.query('SELECT 1 FROM contacts WHERE id = $1', [req.params.id])).rowCount) return null;
      const tags = v.tags !== undefined ? await resolveContactTags(c, v.tags) : [];
      const { rows } = await c.query<{ id: string; conversation_id: string | null }>(
        `UPDATE contacts SET
            name = CASE WHEN $2 THEN $3 ELSE name END,
            tags = CASE WHEN $4 THEN $5::text[] ELSE tags END,
            notes = CASE WHEN $6 THEN $7 ELSE notes END,
            opt_out_followups = CASE WHEN $8 THEN $9 ELSE opt_out_followups END,
            updated_at = now()
          WHERE id = $1
          RETURNING id, (SELECT id FROM conversations WHERE contact_id = $1 ORDER BY updated_at DESC LIMIT 1) AS conversation_id`,
        [
          req.params.id,
          v.name !== undefined,
          v.name ?? null,
          v.tags !== undefined,
          tags,
          v.notes !== undefined,
          v.notes ?? null,
          v.optOutFollowups !== undefined,
          v.optOutFollowups ?? false,
        ],
      );
      return rows[0] ? { ...rows[0], tags } : null;
    });
    if (!updated) return err(reply, 404, 'not_found', 'Contacto no encontrado');
    if (updated.conversation_id) {
      await deps.publish(user(req).tenantId, { type: 'conversation.updated', conversationId: updated.conversation_id });
    }
    return v.tags !== undefined ? { ok: true, tags: updated.tags } : { ok: true };
  });

  /**
   * Borra los datos de un cliente que lo pidió (página "Borrar mis datos"). Al borrar el contacto
   * se van en cascada sus canales, conversaciones, mensajes, archivos, derivaciones y
   * seguimientos. Aparte se borran los eventos de Meta que guardan sus mensajes tal como
   * llegaron. Solo el dueño o un administrador, y no se puede deshacer.
   */
  app.delete<{ Params: { id: string } }>('/api/v1/contacts/:id', async (req, reply) => {
    const u = user(req);
    if (u.role === 'agent') return err(reply, 403, 'forbidden', 'Solo el dueño o un administrador puede borrar los datos de un cliente');
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Contacto no encontrado');
    const deleted = await tenant(req, async (c) => {
      const identities = await c.query<{ channel: Channel; external_user_id: string; platform_user_id: string | null; accounts: string[] }>(
        `SELECT ci.channel, ci.external_user_id, ci.platform_user_id,
                ARRAY(SELECT ca.external_account_id FROM channel_accounts ca WHERE ca.channel = ci.channel) AS accounts
           FROM contact_identities ci WHERE ci.contact_id = $1`,
        [req.params.id],
      );
      const conversations = await c.query<{ id: string }>('SELECT id FROM conversations WHERE contact_id = $1', [req.params.id]);
      const { rowCount } = await c.query('DELETE FROM contacts WHERE id = $1', [req.params.id]);
      if (!rowCount) return null;
      let events = 0;
      for (const ident of identities.rows) {
        // Solo eventos de las cuentas de este negocio. Los de entrega y lectura no traen al
        // cliente; esos (y cualquier otro) se van con la limpieza de los 30 días.
        const res = await c.query(
          `DELETE FROM webhook_events
            WHERE channel = $1 AND channel_external_account_id = ANY($2::text[])
              AND (normalized->'from'->>'externalUserId' = $3 OR normalized->'to'->>'externalUserId' = $3
                   OR normalized->'contact'->>'phone' = $3
                   OR ($4::text IS NOT NULL AND (normalized->'from'->>'userId' = $4 OR normalized->'to'->>'userId' = $4)))`,
          [ident.channel, ident.accounts, ident.external_user_id, ident.platform_user_id],
        );
        events += res.rowCount ?? 0;
      }
      return { conversations: conversations.rows.map((r) => r.id), events };
    });
    if (!deleted) return err(reply, 404, 'not_found', 'Contacto no encontrado');
    req.log.info({ contactId: req.params.id, userId: u.userId, conversations: deleted.conversations.length, events: deleted.events }, 'datos del cliente borrados');
    await deps.publish(u.tenantId, { type: 'contact.deleted', contactId: req.params.id });
    for (const conversationId of deleted.conversations) await deps.publish(u.tenantId, { type: 'conversation.updated', conversationId });
    return { ok: true };
  });

  // ---------------------------------------------------------------- fotos de productos

  app.get<{ Params: { id: string } }>('/api/v1/product-images/:id', async (req, reply) => {
    if (!UUID.safeParse(req.params.id).success) return err(reply, 404, 'not_found', 'Foto no encontrada');
    const img = await tenant(req, async (c) =>
      (await c.query<{ data: Buffer; mime_type: string; sha256: string }>('SELECT data, mime_type, sha256 FROM product_images WHERE id = $1', [req.params.id]))
        .rows[0],
    );
    if (!img) return err(reply, 404, 'not_found', 'Foto no encontrada');
    return reply.type(img.mime_type).header('cache-control', 'private, max-age=86400').header('etag', `"${img.sha256}"`).send(img.data);
  });

  // ---------------------------------------------------------------- eventos en vivo

  app.get('/api/v1/events', async (req, reply) => {
    const u = user(req);
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    reply.raw.write(': conectado\n\n');
    const unsubscribe = await deps.subscribe(u.tenantId, (event) => reply.raw.write(`data: ${JSON.stringify(event)}\n\n`));
    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 20_000);
    // La sesión se revisa cada minuto: si caduca o se cierra, el stream se corta.
    const check = setInterval(async () => {
      if (!(await findSession(deps.pool, req.cookies[SESSION_COOKIE]))) reply.raw.end();
    }, 60_000);
    req.raw.on('close', () => {
      clearInterval(ping);
      clearInterval(check);
      void unsubscribe();
    });
  });

  return app;
}
