/**
 * Conexión de una página de Facebook (Messenger) y de la cuenta de Instagram vinculada.
 * Con el token de la página:
 * 1. GET /{page_id}?fields=name,instagram_business_account{id,username} → nombre y cuenta de IG.
 * 2. POST /{page_id}/subscribed_apps con los campos de mensajería → la app recibe los webhooks.
 * Los campos de la página (Messenger) son messages, message_echoes, message_edits,
 * message_deliveries, message_reactions y messaging_postbacks. Instagram se suscribe en la
 * configuración del webhook de la app (objeto "instagram", campos messages y message_reactions).
 */
export interface MetaGraphConfig {
  graphApiVersion: string;
  graphBaseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export class MetaOnboardingError extends Error {
  override name = 'MetaOnboardingError';
  constructor(
    message: string,
    readonly errorCode?: number,
  ) {
    super(message);
  }
}

export const MESSENGER_SUBSCRIBED_FIELDS = ['messages', 'message_echoes', 'message_edits', 'message_deliveries', 'message_reactions', 'messaging_postbacks'];

function url(config: MetaGraphConfig, path: string, query: Record<string, string> = {}): string {
  if (!/^v\d+\.\d+$/.test(config.graphApiVersion)) throw new MetaOnboardingError('META_GRAPH_API_VERSION debe tener la forma vNN.N');
  const base = new URL(config.graphBaseUrl ?? 'https://graph.facebook.com');
  if (base.protocol !== 'https:' && base.hostname !== 'localhost' && base.hostname !== '127.0.0.1') {
    throw new MetaOnboardingError('La URL de Graph API debe usar https');
  }
  const u = new URL(`/${config.graphApiVersion}/${path}`, base);
  for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
  return u.toString();
}

async function call(config: MetaGraphConfig, method: 'GET' | 'POST' | 'DELETE', target: string, token: string, body?: unknown): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await (config.fetch ?? fetch)(target, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(config.timeoutMs ?? 15_000),
    });
  } catch (err) {
    throw new MetaOnboardingError(`No se pudo conectar con Meta: ${(err as Error).message}`);
  }
  const data = (await res.json().catch(() => null)) as { error?: { code?: number; message?: string } } | null;
  if (!res.ok || !data || data.error) throw new MetaOnboardingError(data?.error?.message ?? `Meta respondió ${res.status}`, data?.error?.code);
  return data as Record<string, unknown>;
}

export interface PageInfo {
  name: string | null;
  instagram: { id: string; username: string | null } | null;
}

export async function getPageInfo(config: MetaGraphConfig, token: string, pageId: string): Promise<PageInfo> {
  if (!/^\d{1,32}$/.test(pageId)) throw new MetaOnboardingError('Id de página inválido');
  const data = await call(config, 'GET', url(config, pageId, { fields: 'name,instagram_business_account{id,username}' }), token);
  const ig = data.instagram_business_account as { id?: unknown; username?: unknown } | undefined;
  return {
    name: typeof data.name === 'string' ? data.name : null,
    instagram: ig && typeof ig.id === 'string' ? { id: ig.id, username: typeof ig.username === 'string' ? ig.username : null } : null,
  };
}

export async function subscribePage(config: MetaGraphConfig, token: string, pageId: string): Promise<void> {
  if (!/^\d{1,32}$/.test(pageId)) throw new MetaOnboardingError('Id de página inválido');
  await call(config, 'POST', url(config, `${pageId}/subscribed_apps`, { subscribed_fields: MESSENGER_SUBSCRIBED_FIELDS.join(',') }), token);
}

/**
 * Permisos que se piden al conectar una página desde el panel (Facebook Login for Business):
 * mensajes de la página y de Instagram, sus webhooks y los comentarios de Instagram (respuesta
 * privada). Según la documentación de Meta para la API de mensajes de Instagram.
 */
export const META_LOGIN_SCOPES = [
  'pages_show_list',
  'pages_messaging',
  'pages_manage_metadata',
  'instagram_basic',
  'instagram_manage_messages',
  'instagram_manage_comments',
];

/**
 * Cambia el token corto del inicio de sesión por uno largo (unos 60 días). Con un token largo,
 * los tokens de página que se sacan de él no vencen (Meta). Se hace desde el servidor.
 */
export async function exchangeLongLivedUserToken(
  config: MetaGraphConfig,
  app: { appId: string; appSecret: string },
  shortToken: string,
): Promise<string> {
  const target = url(config, 'oauth/access_token', {
    grant_type: 'fb_exchange_token',
    client_id: app.appId,
    client_secret: app.appSecret,
    fb_exchange_token: shortToken,
  });
  let res: Response;
  try {
    res = await (config.fetch ?? fetch)(target, { signal: AbortSignal.timeout(config.timeoutMs ?? 15_000) });
  } catch (err) {
    throw new MetaOnboardingError(`No se pudo conectar con Meta: ${(err as Error).message}`);
  }
  const data = (await res.json().catch(() => null)) as { access_token?: string; error?: { code?: number; message?: string } } | null;
  if (!res.ok || !data?.access_token) throw new MetaOnboardingError(data?.error?.message ?? 'Meta no aceptó el inicio de sesión', data?.error?.code);
  return data.access_token;
}

export interface ManagedPage {
  id: string;
  name: string | null;
  /** Token de la página (no se manda al navegador). */
  accessToken: string;
  instagram: { id: string; username: string | null } | null;
}

/** Páginas que administra quien inició sesión, con su token y su cuenta de Instagram vinculada. */
export async function listManagedPages(config: MetaGraphConfig, userToken: string): Promise<ManagedPage[]> {
  const data = await call(config, 'GET', url(config, 'me/accounts', { fields: 'id,name,access_token,instagram_business_account{id,username}', limit: '100' }), userToken);
  const rows = Array.isArray(data.data) ? (data.data as Record<string, unknown>[]) : [];
  return rows
    .filter((p) => typeof p.id === 'string' && /^\d{1,32}$/.test(p.id) && typeof p.access_token === 'string')
    .map((p) => {
      const ig = p.instagram_business_account as { id?: unknown; username?: unknown } | undefined;
      return {
        id: p.id as string,
        name: typeof p.name === 'string' ? p.name : null,
        accessToken: p.access_token as string,
        instagram: ig && typeof ig.id === 'string' ? { id: ig.id, username: typeof ig.username === 'string' ? ig.username : null } : null,
      };
    });
}

/** Preguntas frecuentes que el cliente ve al abrir el chat (Meta: hasta 4). */
export interface IceBreaker {
  question: string;
  payload: string;
}
export const ICE_BREAKERS_MAX = 4;
/** Largo de cada pregunta: Meta no lo publica para Instagram; se usa 80 para que se vea completa. */
export const ICE_BREAKER_QUESTION_MAX = 80;

/** Preguntas al abrir el chat de Instagram (platform=instagram) o de Messenger. */
export async function getIceBreakers(config: MetaGraphConfig, pageToken: string, channel: 'messenger' | 'instagram'): Promise<IceBreaker[]> {
  const data = await call(
    config,
    'GET',
    url(config, 'me/messenger_profile', { fields: 'ice_breakers', ...(channel === 'instagram' ? { platform: 'instagram' } : {}) }),
    pageToken,
  );
  const rows = Array.isArray(data.data) ? (data.data as { ice_breakers?: unknown; call_to_actions?: unknown; locale?: unknown }[]) : [];
  // Instagram devuelve [{ call_to_actions, locale }]; Messenger, [{ ice_breakers: [...] }].
  const first = rows[0];
  const list = Array.isArray(first?.call_to_actions)
    ? (rows.find((r) => r.locale === 'default') ?? first)!.call_to_actions
    : Array.isArray(first?.ice_breakers)
      ? (first!.ice_breakers as { call_to_actions?: unknown }[])[0]?.call_to_actions ?? first!.ice_breakers
      : [];
  return (Array.isArray(list) ? list : [])
    .map((c: { question?: unknown; payload?: unknown }) => ({ question: String(c.question ?? ''), payload: String(c.payload ?? '') }))
    .filter((c) => c.question);
}

/** Guarda las preguntas al abrir el chat (reemplaza las anteriores). Sin preguntas, las borra. */
export async function setIceBreakers(config: MetaGraphConfig, pageToken: string, channel: 'messenger' | 'instagram', items: IceBreaker[]): Promise<void> {
  const query: Record<string, string> = channel === 'instagram' ? { platform: 'instagram' } : {};
  if (!items.length) {
    await call(config, 'DELETE', url(config, 'me/messenger_profile', query), pageToken, { fields: ['ice_breakers'] });
    return;
  }
  if (items.length > ICE_BREAKERS_MAX) throw new MetaOnboardingError(`Hasta ${ICE_BREAKERS_MAX} preguntas`);
  const callToActions = items.map((i) => ({ question: i.question.slice(0, ICE_BREAKER_QUESTION_MAX), payload: i.payload.slice(0, 1000) }));
  await call(config, 'POST', url(config, 'me/messenger_profile', query), pageToken, {
    ...(channel === 'instagram' ? { platform: 'instagram' } : {}),
    ice_breakers: [{ call_to_actions: callToActions, locale: 'default' }],
  });
}

/**
 * Respuesta privada a un comentario de Instagram: un solo mensaje al que comentó, dentro de 7
 * días (Meta). Devuelve el id del cliente para mensajes (con él sigue la conversación si
 * contesta) y el id del mensaje.
 */
export async function sendInstagramPrivateReply(
  config: MetaGraphConfig,
  pageToken: string,
  pageId: string,
  commentId: string,
  text: string,
): Promise<{ recipientId: string | null; messageId: string | null }> {
  if (!/^\d{1,32}$/.test(pageId)) throw new MetaOnboardingError('Id de página inválido');
  if (!/^[\w-]{1,100}$/.test(commentId)) throw new MetaOnboardingError('Id de comentario inválido');
  const body = text.trim();
  if (!body) throw new MetaOnboardingError('El mensaje está vacío');
  const data = await call(config, 'POST', url(config, `${pageId}/messages`), pageToken, { recipient: { comment_id: commentId }, message: { text: body.slice(0, 1000) } });
  return {
    recipientId: typeof data.recipient_id === 'string' ? data.recipient_id : null,
    messageId: typeof data.message_id === 'string' ? data.message_id : null,
  };
}

/**
 * Nombre del cliente: en Messenger, first_name y last_name; en Instagram, name y username.
 * Necesita los permisos de la app; si Meta no lo da, devuelve null y el contacto queda sin nombre.
 */
export async function getMetaProfile(
  config: MetaGraphConfig,
  token: string,
  channel: 'messenger' | 'instagram',
  userId: string,
): Promise<string | null> {
  if (!/^\d{1,40}$/.test(userId)) return null;
  try {
    const fields = channel === 'messenger' ? 'first_name,last_name' : 'name,username';
    const data = await call(config, 'GET', url(config, userId, { fields }), token);
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    const name =
      channel === 'messenger'
        ? [str(data.first_name), str(data.last_name)].filter(Boolean).join(' ') || null
        : (str(data.name) ?? (str(data.username) ? `@${str(data.username)}` : null));
    return name ? name.slice(0, 120) : null;
  } catch {
    return null;
  }
}
