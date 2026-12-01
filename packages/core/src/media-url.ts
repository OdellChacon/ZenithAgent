import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Url pública de una foto del catálogo, para el carrusel de Messenger e Instagram (Meta pide la
 * foto por url y la descarga al enviar). La sirve el gateway en
 *   /media/p/{tenantId}/{productImageId}/{vence}/{firma}.jpg
 * La firma (HMAC-SHA256 con MEDIA_URL_SECRET) impide pedir fotos que no se mandaron y la fecha
 * de vencimiento corta el acceso después. No da acceso a nada más que a esa foto.
 */
export const MEDIA_URL_TTL_S = 30 * 24 * 60 * 60;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sign(secret: string, tenantId: string, imageId: string, exp: number): string {
  return createHmac('sha256', secret).update(`product-image:${tenantId}:${imageId}:${exp}`).digest('base64url');
}

export function productImageUrl(baseUrl: string, secret: string, tenantId: string, imageId: string, nowS = Math.floor(Date.now() / 1000)): string {
  // Vence a fin de día: así la url de una misma foto es igual todo el día (Meta la guarda).
  const exp = (Math.floor(nowS / 86_400) + 1) * 86_400 + MEDIA_URL_TTL_S;
  return new URL(`/media/p/${tenantId}/${imageId}/${exp}/${sign(secret, tenantId, imageId, exp)}.jpg`, baseUrl).toString();
}

export function verifyProductImageUrl(secret: string, tenantId: string, imageId: string, exp: string, signature: string, nowS = Math.floor(Date.now() / 1000)): boolean {
  if (!secret || !UUID_RE.test(tenantId) || !UUID_RE.test(imageId) || !/^\d{1,12}$/.test(exp)) return false;
  if (Number(exp) < nowS) return false;
  const expected = Buffer.from(sign(secret, tenantId, imageId, Number(exp)));
  const got = Buffer.from(signature);
  return got.length === expected.length && timingSafeEqual(got, expected);
}
