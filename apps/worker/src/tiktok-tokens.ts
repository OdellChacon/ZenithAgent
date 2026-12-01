import { decryptCredentials, encryptCredentials } from '@zenith/core';
import { refreshTikTokToken, TikTokAuthError, type TikTokApp } from '@zenith/channel-tiktok';
import { withTenant, type Pool } from '@zenith/db';

/**
 * TikTok da un token que dura un día y otro para renovarlo que dura un año. Cada hora se renuevan
 * los que vencen en menos de 6 horas (así un corte de unas horas no deja al bot sin acceso). Si
 * TikTok rechaza la renovación, la cuenta queda marcada y el equipo recibe el aviso de siempre.
 */
export interface TikTokTokenDeps {
  pool: Pool;
  masterKey: Buffer;
  masterKeyId?: string;
  app: TikTokApp;
  now?: () => Date;
  log?: (msg: string, data: Record<string, unknown>) => void;
}

const RENEW_BEFORE_MS = 6 * 60 * 60 * 1000;

export interface TikTokCreds {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: string;
  refreshExpiresAt: string;
}

export type TikTokTokenFinding = { tenantId: string; channelAccountId: string; state: 'invalid' | 'expiring' | 'renewed' };

export async function renewTikTokTokens(deps: TikTokTokenDeps): Promise<TikTokTokenFinding[]> {
  const now = deps.now?.() ?? new Date();
  const findings: TikTokTokenFinding[] = [];
  const { rows: tenants } = await deps.pool.query<{ id: string }>('SELECT active_tenant_ids() AS id');
  for (const { id: tenantId } of tenants) {
    const accounts = await withTenant(deps.pool, tenantId, async (c) =>
      (
        await c.query<{ id: string; credentials_enc: Buffer }>(
          `SELECT id, credentials_enc FROM channel_accounts
            WHERE channel = 'tiktok' AND status = 'active' AND credentials_enc IS NOT NULL AND credentials_invalid_at IS NULL
              AND (token_expires_at IS NULL OR token_expires_at < $1)`,
          [new Date(now.getTime() + RENEW_BEFORE_MS)],
        )
      ).rows,
    );
    for (const row of accounts) {
      let creds: TikTokCreds;
      try {
        creds = JSON.parse(decryptCredentials(row.credentials_enc, deps.masterKey, row.id)) as TikTokCreds;
      } catch {
        deps.log?.('no se pudieron leer las credenciales de TikTok', { channelAccountId: row.id });
        continue;
      }
      try {
        const t = await refreshTikTokToken(deps.app, creds.refreshToken, now);
        const next: TikTokCreds = { accessToken: t.accessToken, refreshToken: t.refreshToken, accessExpiresAt: t.accessExpiresAt, refreshExpiresAt: t.refreshExpiresAt };
        const enc = encryptCredentials(JSON.stringify(next), deps.masterKey, row.id);
        // Solo si nadie volvió a conectar la cuenta mientras tanto.
        const { rowCount } = await withTenant(deps.pool, tenantId, (c) =>
          c.query(
            `UPDATE channel_accounts SET credentials_enc = $2, credentials_key_id = COALESCE($4, credentials_key_id), token_expires_at = $5,
                    credentials_checked_at = now()
              WHERE id = $1 AND credentials_enc = $3`,
            [row.id, enc, row.credentials_enc, deps.masterKeyId ?? null, t.accessExpiresAt],
          ),
        );
        if (rowCount) findings.push({ tenantId, channelAccountId: row.id, state: 'renewed' });
        // El token para renovar dura un año: se avisa la semana antes de que venza.
        if (new Date(t.refreshExpiresAt).getTime() - now.getTime() < 7 * 24 * 60 * 60 * 1000) {
          findings.push({ tenantId, channelAccountId: row.id, state: 'expiring' });
        }
      } catch (err) {
        if (err instanceof TikTokAuthError && err.code !== undefined) {
          // TikTok no aceptó la renovación: hay que volver a autorizar la cuenta.
          const { rowCount } = await withTenant(deps.pool, tenantId, (c) =>
            c.query(
              `UPDATE channel_accounts SET credentials_invalid_at = COALESCE(credentials_invalid_at, now()), credentials_error = $2
                WHERE id = $1 AND credentials_enc = $3`,
              [row.id, `TikTok no renovó el acceso: ${err.message}`.slice(0, 500), row.credentials_enc],
            ),
          );
          if (rowCount) findings.push({ tenantId, channelAccountId: row.id, state: 'invalid' });
        } else {
          deps.log?.('no se pudo renovar el token de TikTok (se reintenta en una hora)', { channelAccountId: row.id, error: (err as Error).message });
        }
      }
    }
  }
  return findings;
}
