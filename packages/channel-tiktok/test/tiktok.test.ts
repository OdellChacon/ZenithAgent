import { describe, expect, it, vi } from 'vitest';
import {
  buildTikTokAuthUrl,
  exchangeTikTokCode,
  parseTikTokWebhook,
  refreshTikTokToken,
  sendTikTokOptions,
  sendTikTokText,
  signTikTokBody,
  TikTokAuthError,
  TikTokPayloadError,
  uploadTikTokImage,
  verifyTikTokSignature,
} from '../src/index.js';

const envelope = (event: string, content: Record<string, unknown>) => ({
  client_key: 'app',
  event,
  create_time: 1701090882,
  user_openid: 'biz-1',
  content: JSON.stringify(content),
});
const customer = {
  from: 'laura.g',
  to: 'tienda',
  unique_identifier: 'u-1',
  from_user: { id: 'u-1', role: 'personal_account' },
  to_user: { id: 'biz-1', role: 'business_account' },
  conversation_id: 'conv-1',
  timestamp: 1701090879815,
};

describe('parseTikTokWebhook (documentación oficial v1.3)', () => {
  it('mensaje de texto: el cliente es la conversación; su id estable y su usuario quedan aparte', () => {
    const [e] = parseTikTokWebhook(envelope('im_receive_msg', { ...customer, message_id: 'm-1', type: 'text', text: { body: 'Hola' }, message_tag: { source: 'APP' } }));
    expect(e).toEqual({
      channel: 'tiktok',
      channelExternalAccountId: 'biz-1',
      occurredAt: new Date(1701090879815).toISOString(),
      kind: 'message',
      externalEventId: 'msg:m-1',
      externalMessageId: 'm-1',
      from: { externalUserId: 'conv-1', userId: 'u-1', username: 'laura.g', displayName: '@laura.g' },
      text: 'Hola',
    });
  });

  it('foto (por media_id), respuesta citando un mensaje y reacción', () => {
    const [img] = parseTikTokWebhook(envelope('im_receive_msg', { ...customer, message_id: 'm-2', type: 'image', image: { media_id: 'media-9' } }));
    expect(img).toMatchObject({ kind: 'message', media: [{ type: 'image', externalMediaId: 'media-9' }] });
    const [quote] = parseTikTokWebhook(
      envelope('im_receive_msg', { ...customer, message_id: 'm-3', type: 'text', text: { body: '¿Y este?' }, referenced_message_info: { referenced_message_id: 'b-1' } }),
    );
    expect(quote).toMatchObject({ replyTo: { externalMessageId: 'b-1' } });
    const [react] = parseTikTokWebhook(
      envelope('im_receive_msg', { ...customer, message_id: 'm-4', type: 'reaction', reaction: [{ operation: 'ADD', type: 'EMOJI', emoji: '❤️', original_msg_id: 'b-2' }] }),
    );
    expect(react).toMatchObject({ kind: 'reaction', reaction: { externalMessageId: 'b-2', emoji: '❤️' } });
  });

  it('lo que manda el negocio: desde la app es un eco (el bot se calla); por la API o automático, no', () => {
    const fromApp = parseTikTokWebhook(envelope('im_send_msg', { ...customer, message_id: 's-1', type: 'text', text: { body: 'Te escribo yo' }, message_tag: { source: 'APP' } }));
    expect(fromApp[0]).toMatchObject({ kind: 'echo', externalMessageId: 's-1', to: { externalUserId: 'conv-1' }, text: 'Te escribo yo' });
    const fromApi = parseTikTokWebhook(envelope('im_send_msg', { ...customer, message_id: 's-2', type: 'text', text: { body: 'x' }, message_tag: { source: 'API' } }));
    expect(fromApi[0]).toMatchObject({ kind: 'unsupported', unsupportedType: 'echo_api' });
    const auto = parseTikTokWebhook(envelope('im_send_msg', { ...customer, message_id: 's-3', type: 'text', text: { body: 'Bienvenido' }, auto_message_type: 'WELCOME_MESSAGE', message_tag: { source: 'OTHERS' } }));
    expect(auto[0]).toMatchObject({ kind: 'unsupported' });
  });

  it('visto, origen (anuncio y TikTok.me) y comentario con intención de compra', () => {
    expect(parseTikTokWebhook(envelope('im_mark_read_msg', { ...customer, read: { last_read_timestamp: 1701090879815 } }))[0]).toMatchObject({
      kind: 'read',
      from: { externalUserId: 'conv-1' },
      read: { upTo: new Date(1701090879815).toISOString() },
    });
    expect(
      parseTikTokWebhook(envelope('im_referral_msg', { ...customer, referral: { source: 'ad', ad: { advertiser_id: 'a', ad_id: 'ad-7', ad_name: 'Pisos en oferta' } } }))[0],
    ).toMatchObject({ kind: 'referral', referral: { source: 'ad', adId: 'ad-7', adTitle: 'Pisos en oferta' } });
    expect(
      parseTikTokWebhook(envelope('im_referral_msg', { ...customer, referral: { source: 'short_link', short_link: { ref: 'bio', prefilled_message: 'Hola' } } }))[0],
    ).toMatchObject({ kind: 'referral', referral: { source: 'link', ref: 'bio', prefilled: 'Hola' } });
    expect(parseTikTokWebhook(envelope('im_receive_high_intent_comment', { ...customer, comment_id: 'c-1', comment_text: '¿Precio?' }))[0]).toMatchObject({
      kind: 'comment',
      comment: { id: 'c-1', text: '¿Precio?', author: { id: 'u-1', username: 'laura.g' } },
    });
  });

  it('cliente del EEE (sin contenido) y eventos que no se atienden', () => {
    expect(parseTikTokWebhook(envelope('im_receive_msg_eu', { to: 'tienda', timestamp: 1 }))[0]).toMatchObject({ kind: 'unsupported', unsupportedType: 'mensaje_eu_sin_contenido' });
    expect(parseTikTokWebhook(envelope('im_auto_message_config_update', {}))).toEqual([]);
  });

  it('un sobre que no es de TikTok es un error; el contenido debe ser JSON', () => {
    expect(() => parseTikTokWebhook({ object: 'page' })).toThrow(TikTokPayloadError);
    expect(() => parseTikTokWebhook({ ...envelope('im_receive_msg', {}), content: 'no-json' })).toThrow(TikTokPayloadError);
  });
});

describe('firma de los webhooks (TikTok-Signature: t=…,s=…)', () => {
  const raw = Buffer.from('{"event":"im_receive_msg"}');
  it('acepta la firma correcta y reciente; rechaza otra clave, otro cuerpo o una vieja', () => {
    const now = 1_700_000_000;
    const sig = signTikTokBody(raw, 'secreto', now);
    expect(sig).toMatch(/^t=1700000000,s=[0-9a-f]{64}$/);
    expect(verifyTikTokSignature(raw, sig, 'secreto', now + 10)).toBe(true);
    expect(verifyTikTokSignature(raw, sig, 'otro', now)).toBe(false);
    expect(verifyTikTokSignature(Buffer.from('{"event":"x"}'), sig, 'secreto', now)).toBe(false);
    expect(verifyTikTokSignature(raw, sig, 'secreto', now + 3600)).toBe(false);
    expect(verifyTikTokSignature(raw, undefined, 'secreto', now)).toBe(false);
    expect(verifyTikTokSignature(raw, 't=abc,s=zz', 'secreto', now)).toBe(false);
  });
});

describe('envío por la API de TikTok', () => {
  const ok = (data: Record<string, unknown>) => new Response(JSON.stringify({ code: 0, message: 'OK', request_id: 'r', data }));
  it('texto: cuerpo, cabecera Access-Token y id del mensaje', async () => {
    const f = vi.fn<typeof fetch>().mockResolvedValue(ok({ message: { message_id: 'mid-1' } }));
    const r = await sendTikTokText({ businessId: 'biz', accessToken: 'tok', fetch: f }, 'conv-1', ' Hola ');
    expect(r).toEqual({ ok: true, externalMessageId: 'mid-1' });
    expect(f.mock.calls[0]![0]).toBe('https://business-api.tiktok.com/open_api/v1.3/business/message/send/');
    expect(f.mock.calls[0]![1]!.headers).toEqual({ 'Access-Token': 'tok', 'Content-Type': 'application/json' });
    expect(JSON.parse(String(f.mock.calls[0]![1]!.body))).toEqual({ business_id: 'biz', recipient_type: 'CONVERSATION', recipient: 'conv-1', message_type: 'TEXT', text: { body: 'Hola' } });
  });

  it('códigos de TikTok: token inválido (40105), demasiadas solicitudes (40100, se reintenta) y reglas de mensajes (40064)', async () => {
    const reply = (code: number) => vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ code, message: 'x' })));
    expect(await sendTikTokText({ businessId: 'b', accessToken: 't', fetch: reply(40105) }, 'c', 'Hola')).toMatchObject({ ok: false, authError: true, retryable: false });
    expect(await sendTikTokText({ businessId: 'b', accessToken: 't', fetch: reply(40100) }, 'c', 'Hola')).toMatchObject({ ok: false, retryable: true });
    expect(await sendTikTokText({ businessId: 'b', accessToken: 't', fetch: reply(40064) }, 'c', 'Hola')).toMatchObject({
      ok: false,
      retryable: false,
      message: expect.stringContaining('reglas de mensajes'),
    });
  });

  it('pregunta con botones: título de hasta 40 y hasta 3 botones de 20', async () => {
    const f = vi.fn<typeof fetch>().mockResolvedValue(ok({ message: { message_id: 'mid-2' } }));
    await sendTikTokOptions({ businessId: 'biz', accessToken: 'tok', fetch: f }, 'conv-1', '¿Qué espacio quieres renovar en tu casa?', ['Baño completo con ducha', 'Cocina', 'Sala', 'Patio']);
    const body = JSON.parse(String(f.mock.calls[0]![1]!.body));
    expect(body.template.title).toHaveLength(40);
    expect(body.template.buttons.map((b: { title: string }) => b.title)).toEqual(['Baño completo con du', 'Cocina', 'Sala']);
  });

  it('foto: solo JPG o PNG de hasta 3 MB, por multipart', async () => {
    const f = vi.fn<typeof fetch>().mockResolvedValue(ok({ media_id: 'media-1' }));
    expect(await uploadTikTokImage({ businessId: 'biz', accessToken: 'tok', fetch: f }, Buffer.from('jpeg'), 'image/jpeg', 'a.jpg')).toEqual({ ok: true, mediaId: 'media-1' });
    const form = f.mock.calls[0]![1]!.body as FormData;
    expect([form.get('business_id'), form.get('media_type')]).toEqual(['biz', 'IMAGE']);
    expect(await uploadTikTokImage({ businessId: 'biz', accessToken: 'tok', fetch: f }, Buffer.from('gif'), 'image/gif', 'a.gif')).toMatchObject({ ok: false, retryable: false });
    expect(await uploadTikTokImage({ businessId: 'biz', accessToken: 'tok', fetch: f }, Buffer.alloc(3 * 1024 * 1024 + 1), 'image/png', 'a.png')).toMatchObject({ ok: false });
  });
});

describe('autorización de la cuenta de TikTok', () => {
  const tokens = { access_token: 'a', refresh_token: 'r', open_id: 'biz', scope: 'message.list.read,message.list.send', expires_in: 86400, refresh_token_expires_in: 31536000 };
  it('cambia el código por los tokens (un día y un año) y los renueva', async () => {
    const f = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ code: 0, message: 'OK', data: tokens })));
    const now = new Date('2026-12-01T00:00:00Z');
    const t = await exchangeTikTokCode({ appId: 'APP', appSecret: 'SEC', fetch: f }, 'code-1', 'https://bot.test/tiktok/conectar', now);
    expect(t).toEqual({
      accessToken: 'a',
      refreshToken: 'r',
      businessId: 'biz',
      scope: ['message.list.read', 'message.list.send'],
      accessExpiresAt: '2026-12-02T00:00:00.000Z',
      refreshExpiresAt: '2027-12-01T00:00:00.000Z',
    });
    expect(JSON.parse(String(f.mock.calls[0]![1]!.body))).toEqual({
      client_id: 'APP',
      client_secret: 'SEC',
      grant_type: 'authorization_code',
      auth_code: 'code-1',
      redirect_uri: 'https://bot.test/tiktok/conectar',
    });
    await refreshTikTokToken({ appId: 'APP', appSecret: 'SEC', fetch: f }, 'r');
    expect(f.mock.calls[1]![0]).toBe('https://business-api.tiktok.com/open_api/v1.3/tt_user/oauth2/refresh_token/');
  });

  it('si TikTok no acepta, el error trae su código', async () => {
    const f = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ code: 40105, message: 'Invalid' })));
    await expect(refreshTikTokToken({ appId: 'APP', appSecret: 'SEC', fetch: f }, 'r')).rejects.toMatchObject({ name: 'TikTokAuthError', code: 40105 });
    await expect(exchangeTikTokCode({ appId: 'A', appSecret: 'S', fetch: f }, 'código raro<>', 'x')).rejects.toBeInstanceOf(TikTokAuthError);
  });

  it('la url de autorización lleva el state y desactiva la vuelta automática', () => {
    const u = new URL(buildTikTokAuthUrl('https://www.tiktok.com/v2/auth/authorize?client_key=abc&scope=x', 'st-1'));
    expect([u.searchParams.get('client_key'), u.searchParams.get('state'), u.searchParams.get('disable_auto_auth')]).toEqual(['abc', 'st-1', '1']);
    expect(() => buildTikTokAuthUrl('http://malo.test/auth', 's')).toThrow();
  });
});
