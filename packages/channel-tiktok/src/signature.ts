import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Firma de los webhooks de TikTok (documentación "Webhook verification", revisada el 01/12/2026):
 * cabecera `TikTok-Signature: t=<segundos>,s=<firma>`. La firma es HMAC-SHA256 en hexadecimal,
 * con el secreto de la app, de `${t}.${cuerpo}`. El tiempo va firmado: un aviso viejo se rechaza.
 */
export const TIKTOK_SIGNATURE_MAX_AGE_S = 300;

export function verifyTikTokSignature(rawBody: Buffer, header: string | undefined, appSecret: string, nowS = Math.floor(Date.now() / 1000)): boolean {
  if (!header || !appSecret) return false;
  const parts = Object.fromEntries(
    header.split(',').map((p) => {
      const i = p.indexOf('=');
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    }),
  );
  const t = parts.t;
  const s = parts.s;
  if (!t || !s || !/^\d{1,12}$/.test(t) || !/^[0-9a-f]{64}$/i.test(s)) return false;
  if (Math.abs(nowS - Number(t)) > TIKTOK_SIGNATURE_MAX_AGE_S) return false;
  const expected = createHmac('sha256', appSecret).update(`${t}.`).update(rawBody).digest();
  const got = Buffer.from(s, 'hex');
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** Firma un cuerpo como lo hace TikTok (para el simulador y las pruebas). */
export function signTikTokBody(rawBody: string | Buffer, appSecret: string, nowS = Math.floor(Date.now() / 1000)): string {
  const s = createHmac('sha256', appSecret).update(`${nowS}.`).update(rawBody).digest('hex');
  return `t=${nowS},s=${s}`;
}
