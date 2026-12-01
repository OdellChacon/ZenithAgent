import { tiktokUrl } from './send.js';

/**
 * Autorización de una cuenta de TikTok (documentación oficial v1.3, revisada el 01/12/2026):
 * 1. El negocio abre la "TikTok account holder authorization URL" de la app (se copia del portal
 *    de desarrolladores) con un `state` propio, y acepta los permisos de mensajes.
 * 2. TikTok vuelve a la redirect URL de la app con `code` (vale 10 minutos, un solo uso).
 * 3. POST /tt_user/oauth2/token/ {client_id, client_secret, grant_type: authorization_code,
 *    auth_code, redirect_uri} → access_token (1 día), refresh_token (1 año), open_id (la cuenta:
 *    business_id), scope.
 * 4. Antes de que venza: POST /tt_user/oauth2/refresh_token/ {client_id, client_secret,
 *    grant_type: refresh_token, refresh_token}. Si vence el refresh_token, hay que volver a
 *    autorizar.
 * Permisos que necesita el bot: message.list.read, message.list.send y message.list.manage.
 */
export const TIKTOK_REQUIRED_SCOPES = ['message.list.read', 'message.list.send', 'message.list.manage'];

export interface TikTokApp {
  appId: string;
  appSecret: string;
  apiBaseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface TikTokTokens {
  accessToken: string;
  refreshToken: string;
  /** Cuenta del negocio (open_id = business_id). */
  businessId: string;
  scope: string[];
  accessExpiresAt: string;
  refreshExpiresAt: string;
}

export class TikTokAuthError extends Error {
  override name = 'TikTokAuthError';
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

async function tokenCall(app: TikTokApp, path: string, body: Record<string, string>, now: Date): Promise<TikTokTokens> {
  let res: Response;
  try {
    res = await (app.fetch ?? fetch)(tiktokUrl(app.apiBaseUrl, path), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: app.appId, client_secret: app.appSecret, ...body }),
      signal: AbortSignal.timeout(app.timeoutMs ?? 15_000),
    });
  } catch (err) {
    throw new TikTokAuthError(`No se pudo conectar con TikTok: ${(err as Error).message}`);
  }
  const data = (await res.json().catch(() => null)) as { code?: number; message?: string; data?: Record<string, unknown> } | null;
  const d = data?.data ?? {};
  if (!res.ok || data?.code !== 0 || typeof d.access_token !== 'string' || typeof d.refresh_token !== 'string' || typeof d.open_id !== 'string') {
    throw new TikTokAuthError(data?.message ?? `TikTok respondió ${res.status}`, data?.code);
  }
  const secs = (v: unknown, fallback: number) => (typeof v === 'number' && v > 0 ? v : fallback);
  return {
    accessToken: d.access_token,
    refreshToken: d.refresh_token,
    businessId: d.open_id,
    scope: typeof d.scope === 'string' ? d.scope.split(',').map((s) => s.trim()).filter(Boolean) : [],
    accessExpiresAt: new Date(now.getTime() + secs(d.expires_in, 86_400) * 1000).toISOString(),
    refreshExpiresAt: new Date(now.getTime() + secs(d.refresh_token_expires_in, 31_536_000) * 1000).toISOString(),
  };
}

export async function exchangeTikTokCode(app: TikTokApp, code: string, redirectUri: string, now = new Date()): Promise<TikTokTokens> {
  // El código de TikTok trae letras, números y símbolos (*, !, …); se rechaza lo que no es imprimible.
  if (!/^[!-~]{1,1000}$/.test(code)) throw new TikTokAuthError('Código de autorización inválido');
  return tokenCall(app, 'tt_user/oauth2/token/', { grant_type: 'authorization_code', auth_code: code, redirect_uri: redirectUri }, now);
}

export async function refreshTikTokToken(app: TikTokApp, refreshToken: string, now = new Date()): Promise<TikTokTokens> {
  return tokenCall(app, 'tt_user/oauth2/refresh_token/', { grant_type: 'refresh_token', refresh_token: refreshToken }, now);
}

/** Agrega el `state` (contra CSRF) y desactiva la vuelta automática a la URL de autorización. */
export function buildTikTokAuthUrl(authUrl: string, state: string): string {
  const u = new URL(authUrl);
  if (u.protocol !== 'https:' && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') throw new TikTokAuthError('La URL de autorización debe usar https');
  u.searchParams.set('state', state);
  // Sin esto, quien ya autorizó vuelve sin código (documentación de TikTok).
  u.searchParams.set('disable_auto_auth', '1');
  return u.toString();
}
