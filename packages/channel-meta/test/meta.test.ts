import { describe, expect, it, vi } from 'vitest';
import {
  getMessengerWelcome,
  hideComment,
  replyToCommentPublicly,
  sendMetaCarousel,
  setMessengerWelcome,
  downloadMetaUrl,
  exchangeLongLivedUserToken,
  getIceBreakers,
  isMetaCdnUrl,
  listManagedPages,
  sendInstagramPrivateReply,
  setIceBreakers,
  MetaPayloadError,
  parseMetaMessagingWebhook,
  sendMetaAttachment,
  sendMetaQuickReplies,
  sendMetaText,
  splitForMetaChannel,
  uploadMetaAttachment,
  INSTAGRAM_MAX_TEXT_BYTES,
} from '../src/index.js';

const PAGE = '111222333';
const IG = '17841400000000';
const PSID = '24680135791';

const webhook = (object: 'page' | 'instagram', accountId: string, messaging: unknown[]) => ({ object, entry: [{ id: accountId, time: 1764200000000, messaging }] });
const event = (over: Record<string, unknown>) => ({ sender: { id: PSID }, recipient: { id: PAGE }, timestamp: 1764200000000, ...over });

describe('parseMetaMessagingWebhook', () => {
  it('traduce un mensaje de texto de Messenger', () => {
    const [e] = parseMetaMessagingWebhook(webhook('page', PAGE, [event({ message: { mid: 'm_1', text: 'Hola, ¿tienen porcelanato?' } })]));
    expect(e).toEqual({
      channel: 'messenger',
      channelExternalAccountId: PAGE,
      occurredAt: new Date(1764200000000).toISOString(),
      kind: 'message',
      externalEventId: 'msg:m_1',
      externalMessageId: 'm_1',
      from: { externalUserId: PSID },
      text: 'Hola, ¿tienen porcelanato?',
    });
  });

  it('Instagram: respuesta a una historia y mención en la historia del cliente', () => {
    const [reply] = parseMetaMessagingWebhook(
      webhook('instagram', IG, [event({ message: { mid: 'm_h1', text: '¿Y ese piso?', reply_to: { story: { url: 'https://lookaside.fbsbx.com/historia', id: 'S1' } } } })]),
    );
    expect(reply).toMatchObject({ kind: 'message', text: '¿Y ese piso?', story: { kind: 'reply', url: 'https://lookaside.fbsbx.com/historia', id: 'S1' } });
    expect(reply).not.toHaveProperty('replyTo');
    const [mention] = parseMetaMessagingWebhook(
      webhook('instagram', IG, [event({ message: { mid: 'm_h2', attachments: [{ type: 'story_mention', payload: { url: 'https://lookaside.fbsbx.com/mencion' } }] } })]),
    );
    expect(mention).toMatchObject({ kind: 'message', externalMessageId: 'm_h2', story: { kind: 'mention', url: 'https://lookaside.fbsbx.com/mencion' } });
  });

  it('Instagram: comentarios en publicaciones; los de la propia cuenta y los de Facebook se ignoran', () => {
    const body = (object: 'instagram' | 'page', from: string) => ({
      object,
      entry: [{ id: IG, time: 1764200000, changes: [{ field: 'comments', value: { id: '17890', text: '¿Precio?', from: { id: from, username: 'ana.p' }, media: { id: 'M1', media_product_type: 'REELS' } } }] }],
    });
    expect(parseMetaMessagingWebhook(body('instagram', 'IGUSER1'))).toEqual([
      {
        channel: 'instagram',
        channelExternalAccountId: IG,
        externalEventId: 'comment:17890',
        kind: 'comment',
        occurredAt: new Date(1764200000 * 1000).toISOString(),
        comment: { id: '17890', text: '¿Precio?', mediaId: 'M1', mediaType: 'REELS', author: { id: 'IGUSER1', username: 'ana.p' } },
      },
    ]);
    expect(parseMetaMessagingWebhook(body('instagram', IG))).toEqual([]);
    expect(parseMetaMessagingWebhook(body('page', 'X'))).toEqual([]);
  });

  it('traduce reacciones del cliente (y quitarlas); las de la página se ignoran', () => {
    const [love] = parseMetaMessagingWebhook(
      webhook('instagram', PAGE, [event({ reaction: { mid: 'm_foto', action: 'react', reaction: 'love', emoji: '❤️' } })]),
    );
    expect(love).toMatchObject({ kind: 'reaction', from: { externalUserId: PSID }, reaction: { externalMessageId: 'm_foto', emoji: '❤️' } });
    // Sin emoji pero con nombre: se traduce.
    const [like] = parseMetaMessagingWebhook(webhook('page', PAGE, [event({ reaction: { mid: 'm_foto', action: 'react', reaction: 'like' } })]));
    expect(like!.reaction).toEqual({ externalMessageId: 'm_foto', emoji: '👍' });
    const [off] = parseMetaMessagingWebhook(webhook('page', PAGE, [event({ reaction: { mid: 'm_foto', action: 'unreact' } })]));
    expect(off!.reaction).toEqual({ externalMessageId: 'm_foto', emoji: null });
    expect(love!.externalEventId).not.toBe(off!.externalEventId);
    expect(parseMetaMessagingWebhook(webhook('page', PAGE, [{ ...event({ reaction: { mid: 'm_1', action: 'react', emoji: '👍' } }), sender: { id: PAGE } }]))).toEqual([]);
  });

  it('guarda qué mensaje cita el cliente; responder a una historia de Instagram (sin mid) no cuenta', () => {
    const [cited] = parseMetaMessagingWebhook(webhook('page', PAGE, [event({ message: { mid: 'm_2', text: '¿Y ese?', reply_to: { mid: 'm_foto' } } })]));
    expect(cited).toMatchObject({ kind: 'message', text: '¿Y ese?', replyTo: { externalMessageId: 'm_foto' } });
    const [story] = parseMetaMessagingWebhook(
      webhook('instagram', PAGE, [event({ message: { mid: 'm_3', text: 'Qué lindo', reply_to: { story: { id: 's1', url: 'https://x' } } } })]),
    );
    expect(story).not.toHaveProperty('replyTo');
  });

  it('traduce fotos, audios y archivos de Instagram con su url del CDN', () => {
    const [e] = parseMetaMessagingWebhook(
      webhook('instagram', IG, [
        event({
          recipient: { id: IG },
          message: {
            mid: 'ig_1',
            attachments: [
              { type: 'image', payload: { url: 'https://scontent.cdninstagram.com/a.jpg' } },
              { type: 'file', payload: { url: 'https://lookaside.fbsbx.com/f.pdf', title: 'plano.pdf' } },
            ],
          },
        }),
      ]),
    );
    expect(e!.channel).toBe('instagram');
    expect(e!.media).toEqual([
      { type: 'image', externalMediaId: '', url: 'https://scontent.cdninstagram.com/a.jpg' },
      { type: 'document', externalMediaId: '', url: 'https://lookaside.fbsbx.com/f.pdf', filename: 'plano.pdf' },
    ]);
  });

  it('una copia sin app_id es un asesor escribiendo a mano; con app_id la mandó una app y se ignora', () => {
    const events = parseMetaMessagingWebhook(
      webhook('page', PAGE, [
        event({ sender: { id: PAGE }, recipient: { id: PSID }, message: { mid: 'm_2', is_echo: true, text: 'Le escribo yo' } }),
        event({ sender: { id: PAGE }, recipient: { id: PSID }, message: { mid: 'm_3', is_echo: true, app_id: 123, text: 'Respuesta del bot' } }),
      ]),
    );
    expect(events[0]).toMatchObject({ kind: 'echo', externalMessageId: 'm_2', to: { externalUserId: PSID }, text: 'Le escribo yo' });
    expect(events[1]).toMatchObject({ kind: 'unsupported', unsupportedType: 'echo_api' });
  });

  it('traduce ediciones (Messenger), borrados (Instagram), entregas y botones', () => {
    const edits = parseMetaMessagingWebhook(webhook('page', PAGE, [event({ message_edit: { mid: 'm_1', text: 'Mejor 20 m²', num_edit: 1 } })]));
    expect(edits[0]).toMatchObject({ kind: 'edit', edit: { originalExternalMessageId: 'm_1', action: 'edit', byBusiness: false, text: 'Mejor 20 m²' } });

    const deleted = parseMetaMessagingWebhook(webhook('instagram', IG, [event({ message: { mid: 'ig_9', is_deleted: true } })]));
    expect(deleted[0]).toMatchObject({ kind: 'edit', edit: { originalExternalMessageId: 'ig_9', action: 'revoke' } });

    const delivered = parseMetaMessagingWebhook(webhook('page', PAGE, [event({ delivery: { mids: ['m_a', 'm_b'], watermark: 1 } })]));
    expect(delivered.map((d) => [d.kind, d.status?.externalMessageId, d.status?.state])).toEqual([
      ['status', 'm_a', 'delivered'],
      ['status', 'm_b', 'delivered'],
    ]);

    const button = parseMetaMessagingWebhook(webhook('page', PAGE, [event({ postback: { title: 'Ver catálogo', payload: 'CAT', mid: 'm_p' } })]));
    expect(button[0]).toMatchObject({ kind: 'message', text: 'Ver catálogo', externalMessageId: 'm_p' });
  });

  it('descarta eventos raros sin tumbar el resto y rechaza sobres que no son de Meta', () => {
    const events = parseMetaMessagingWebhook(webhook('page', PAGE, [{ basura: true }, event({ message: { mid: 'm_ok', text: 'hola' } })]));
    expect(events.map((e) => e.externalMessageId)).toEqual(['m_ok']);
    expect(() => parseMetaMessagingWebhook({ object: 'whatsapp_business_account', entry: [] })).toThrow(MetaPayloadError);
  });
});

describe('conexión de páginas, preguntas al abrir el chat y respuestas privadas', () => {
  const graphWith = (responder: (url: URL, init?: RequestInit) => unknown) => {
    const calls: { url: URL; init?: RequestInit }[] = [];
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      calls.push({ url, ...(init ? { init } : {}) });
      return new Response(JSON.stringify(responder(url, init)), { status: 200 });
    });
    return { config: { graphApiVersion: 'v27.0', fetch: fetchFn }, calls };
  };

  it('cambia el token corto por uno largo y lista las páginas con su Instagram', async () => {
    const g = graphWith((url) =>
      url.pathname.endsWith('/oauth/access_token')
        ? { access_token: 'LARGO', expires_in: 5183944 }
        : { data: [{ id: PAGE, name: 'Mora Mora', access_token: 'PAGE-T', instagram_business_account: { id: IG, username: 'moramora' } }, { id: 'no-numero', access_token: 'x' }] },
    );
    expect(await exchangeLongLivedUserToken(g.config, { appId: 'A', appSecret: 'S' }, 'CORTO')).toBe('LARGO');
    expect(Object.fromEntries(g.calls[0]!.url.searchParams)).toEqual({ grant_type: 'fb_exchange_token', client_id: 'A', client_secret: 'S', fb_exchange_token: 'CORTO' });
    expect(await listManagedPages(g.config, 'LARGO')).toEqual([{ id: PAGE, name: 'Mora Mora', accessToken: 'PAGE-T', instagram: { id: IG, username: 'moramora' } }]);
    expect(g.calls[1]!.url.searchParams.get('fields')).toContain('instagram_business_account{id,username}');
  });

  it('lee y guarda las preguntas al abrir el chat de Instagram (platform=instagram) y de Messenger', async () => {
    const g = graphWith((_url, init) =>
      init?.method === 'GET' || !init?.method ? { data: [{ call_to_actions: [{ question: '¿Dónde quedan?', payload: 'pregunta:1' }], locale: 'default' }] } : { result: 'success' },
    );
    expect(await getIceBreakers(g.config, 'T', 'instagram')).toEqual([{ question: '¿Dónde quedan?', payload: 'pregunta:1' }]);
    expect(g.calls[0]!.url.searchParams.get('platform')).toBe('instagram');
    await setIceBreakers(g.config, 'T', 'instagram', [{ question: '¿Hacen envíos?', payload: 'pregunta:1' }]);
    expect(JSON.parse(String(g.calls[1]!.init!.body))).toEqual({
      platform: 'instagram',
      ice_breakers: [{ call_to_actions: [{ question: '¿Hacen envíos?', payload: 'pregunta:1' }], locale: 'default' }],
    });
    await setIceBreakers(g.config, 'T', 'messenger', []);
    expect(g.calls[2]!.init!.method).toBe('DELETE');
    expect(g.calls[2]!.url.searchParams.has('platform')).toBe(false);
    await expect(setIceBreakers(g.config, 'T', 'instagram', Array.from({ length: 5 }, (_, i) => ({ question: `P${i}`, payload: '' })))).rejects.toThrow('Hasta 4');
  });

  it('contesta un comentario por privado con recipient.comment_id', async () => {
    const g = graphWith(() => ({ recipient_id: '5261', message_id: 'aWdfZ' }));
    expect(await sendInstagramPrivateReply(g.config, 'T', PAGE, '17890', 'Hola, te escribimos')).toEqual({ recipientId: '5261', messageId: 'aWdfZ' });
    expect(g.calls[0]!.url.pathname).toBe(`/v27.0/${PAGE}/messages`);
    expect(JSON.parse(String(g.calls[0]!.init!.body))).toEqual({ recipient: { comment_id: '17890' }, message: { text: 'Hola, te escribimos' } });
  });
});

describe('envío por la Send API', () => {
  const ok = (body: unknown) => vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify(body), { status: 200 }));
  const config = (fetchFn: typeof fetch, channel: 'messenger' | 'instagram' = 'messenger') => ({
    graphApiVersion: 'v27.0',
    pageId: PAGE,
    accessToken: 'PAGE-TOKEN',
    channel,
    fetch: fetchFn,
  });

  it('responde dentro de 24 h con messaging_type RESPONSE', async () => {
    const fetchMock = ok({ recipient_id: PSID, message_id: 'm_out' });
    expect(await sendMetaText(config(fetchMock), PSID, 'Hola')).toEqual({ ok: true, externalMessageId: 'm_out' });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`https://graph.facebook.com/v27.0/${PAGE}/messages`);
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer PAGE-TOKEN');
    expect(JSON.parse(String(init?.body))).toEqual({ recipient: { id: PSID }, messaging_type: 'RESPONSE', message: { text: 'Hola' } });
  });

  it('manda opciones como respuestas rápidas (hasta 13, títulos de 20 caracteres)', async () => {
    const fetchMock = ok({ recipient_id: PSID, message_id: 'm_qr' });
    const options = ['Baño', 'Cocina', 'Una opción con un nombre larguísimo', ...Array.from({ length: 12 }, (_, i) => `Op ${i}`)];
    expect(await sendMetaQuickReplies(config(fetchMock, 'instagram'), PSID, '¿Para qué espacio es?', options)).toEqual({ ok: true, externalMessageId: 'm_qr' });
    const message = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)).message;
    expect(message.text).toBe('¿Para qué espacio es?');
    expect(message.quick_replies).toHaveLength(13);
    expect(message.quick_replies[0]).toEqual({ content_type: 'text', title: 'Baño', payload: 'opcion:1' });
    expect(message.quick_replies[2].title).toHaveLength(20);
  });

  it('un asesor entre 24 h y 7 días responde con la etiqueta Human Agent', async () => {
    const fetchMock = ok({ message_id: 'm_out' });
    await sendMetaText(config(fetchMock), PSID, 'Le escribo yo', { humanAgent: true });
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toMatchObject({ messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT' });
  });

  it('parte en varios mensajes un texto que no entra en Instagram (1000 bytes)', async () => {
    const long = Array.from({ length: 30 }, (_, i) => `Párrafo número ${i} con acentos: cerámica, porcelanato, baño.`).join('\n\n');
    const parts = splitForMetaChannel(long, 'instagram');
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(Buffer.byteLength(p, 'utf8')).toBeLessThanOrEqual(INSTAGRAM_MAX_TEXT_BYTES);
    expect(parts.join(' ').replace(/\s+/g, ' ')).toBe(long.replace(/\s+/g, ' '));
    const fetchMock = ok({ message_id: 'm_x' });
    await sendMetaText(config(fetchMock, 'instagram'), PSID, long);
    expect(fetchMock).toHaveBeenCalledTimes(parts.length);
  });

  it('sube un archivo y lo manda por su attachment_id, con el pie como texto aparte', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => new Response(JSON.stringify({ attachment_id: 'att_1' }), { status: 200 }))
      .mockImplementation(async () => new Response(JSON.stringify({ message_id: 'm_y' }), { status: 200 }));
    const up = await uploadMetaAttachment(config(fetchMock), Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg', 'image', 'foto.jpg');
    expect(up).toEqual({ ok: true, attachmentId: 'att_1' });
    expect(fetchMock.mock.calls[0]![0]).toBe(`https://graph.facebook.com/v27.0/${PAGE}/message_attachments`);
    const form = fetchMock.mock.calls[0]![1]?.body as FormData;
    expect(JSON.parse(String(form.get('message')))).toEqual({ attachment: { type: 'image', payload: { is_reusable: true } } });

    await sendMetaAttachment(config(fetchMock), PSID, { type: 'image', attachmentId: 'att_1', caption: 'Este es el modelo' });
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)).message).toEqual({ attachment: { type: 'image', payload: { attachment_id: 'att_1' } } });
    expect(JSON.parse(String(fetchMock.mock.calls[2]![1]?.body)).message).toEqual({ text: 'Este es el modelo' });
  });

  it('si una parte falla, el reintento sigue desde ahí: no repite el archivo ni pierde el texto', async () => {
    let n = 0;
    const flaky = vi.fn<typeof fetch>().mockImplementation(async () =>
      ++n === 2
        ? new Response(JSON.stringify({ error: { code: 2, message: 'temporal' } }), { status: 500 })
        : new Response(JSON.stringify({ message_id: `m_${n}` }), { status: 200 }),
    );
    const done: number[] = [];
    const progress = { skip: 0, onPart: async (i: number) => void done.push(i) };
    const att = { type: 'image' as const, attachmentId: 'att_1', caption: 'Este es el modelo' };
    // El archivo sale; el texto falla: se devuelve el error (antes se daba por enviado).
    expect(await sendMetaAttachment(config(flaky), PSID, att, { progress })).toMatchObject({ ok: false, retryable: true });
    expect(done).toEqual([0]);
    // Reintento: solo el texto.
    expect(await sendMetaAttachment(config(flaky), PSID, att, { progress: { ...progress, skip: 1 } })).toEqual({ ok: true, externalMessageId: 'm_3' });
    expect(flaky).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(flaky.mock.calls[2]![1]?.body)).message).toEqual({ text: 'Este es el modelo' });
    // Si ya había salido todo (se cayó antes de marcarlo), no manda nada y devuelve el último id.
    expect(await sendMetaText(config(flaky), PSID, 'Hola', { progress: { skip: 1, onPart: async () => undefined, lastExternalId: 'm_3' } })).toEqual({
      ok: true,
      externalMessageId: 'm_3',
    });
    expect(flaky).toHaveBeenCalledTimes(3);
  });

  it('distingue token rechazado, límite de tasa y errores definitivos', async () => {
    const fail = (status: number, code: number) =>
      vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ error: { code, message: 'x' } }), { status }));
    expect(await sendMetaText(config(fail(400, 190)), PSID, 'x')).toMatchObject({ ok: false, retryable: false, authError: true });
    expect(await sendMetaText(config(fail(400, 613)), PSID, 'x')).toMatchObject({ ok: false, retryable: true });
    expect(await sendMetaText(config(fail(400, 10)), PSID, 'x')).toMatchObject({ ok: false, retryable: false, errorCode: 10 });
  });
});

describe('descarga del CDN de Meta', () => {
  it('solo baja de hosts de Meta (o del simulador local)', () => {
    expect(isMetaCdnUrl('https://scontent.xx.fbcdn.net/v/a.jpg')).toBe(true);
    expect(isMetaCdnUrl('https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1')).toBe(true);
    expect(isMetaCdnUrl('https://evil.example.com/fbcdn.net')).toBe(false);
    expect(isMetaCdnUrl('http://scontent.fbcdn.net/a.jpg')).toBe(false);
    expect(isMetaCdnUrl('http://localhost:4010/sim-media/1', 'http://localhost:4010')).toBe(true);
  });

  it('respeta el tipo y el tamaño máximo', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => new Response(Buffer.alloc(10), { status: 200, headers: { 'content-type': 'image/jpeg' } }));
    const allowed = new Set(['image/jpeg']);
    expect(await downloadMetaUrl('https://a.fbcdn.net/x.jpg', { maxBytes: 100, allowedMimeTypes: allowed, fetch: fetchFn })).toMatchObject({ ok: true, mimeType: 'image/jpeg' });
    expect(await downloadMetaUrl('https://a.fbcdn.net/x.jpg', { maxBytes: 5, allowedMimeTypes: allowed, fetch: fetchFn })).toMatchObject({ ok: false });
    expect(await downloadMetaUrl('https://a.fbcdn.net/x.jpg', { maxBytes: 100, allowedMimeTypes: new Set(['video/mp4']), fetch: fetchFn })).toMatchObject({
      ok: false,
    });
    expect(await downloadMetaUrl('https://otro.com/x.jpg', { maxBytes: 100, allowedMimeTypes: allowed, fetch: fetchFn })).toMatchObject({ ok: false });
  });

  it('valida cada redirección antes de seguirla: nunca pide un host fuera de Meta', async () => {
    const asked: string[] = [];
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const u = String(input);
      asked.push(u);
      if (u.includes('/a')) return new Response(null, { status: 302, headers: { location: 'https://b.fbcdn.net/b' } });
      if (u.includes('/b')) return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } });
      return new Response(Buffer.alloc(10), { status: 200, headers: { 'content-type': 'image/jpeg' } });
    });
    const allowed = new Set(['image/jpeg']);
    expect(await downloadMetaUrl('https://a.fbcdn.net/a', { maxBytes: 100, allowedMimeTypes: allowed, fetch: fetchFn })).toMatchObject({
      ok: false,
      message: 'La descarga salió de los hosts de Meta',
    });
    expect(asked).toEqual(['https://a.fbcdn.net/a', 'https://b.fbcdn.net/b']);
    expect(fetchFn.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' });

    // Una redirección dentro de Meta se sigue.
    const ok = vi.fn<typeof fetch>().mockImplementation(async (input) =>
      String(input).endsWith('/a') ? new Response(null, { status: 301, headers: { location: '/final' } }) : new Response(Buffer.alloc(10), { status: 200, headers: { 'content-type': 'image/jpeg' } }),
    );
    expect(await downloadMetaUrl('https://a.fbcdn.net/a', { maxBytes: 100, allowedMimeTypes: allowed, fetch: ok })).toMatchObject({ ok: true });
    expect(String(ok.mock.calls[1]![0])).toBe('https://a.fbcdn.net/final');
  });
});

describe('Messenger e Instagram: visto, origen, botones propios y comentarios de Facebook (01/12/2026)', () => {
  const msg = (object: 'page' | 'instagram', messaging: unknown[]) => ({ object, entry: [{ id: PAGE, time: 1, messaging }] });

  it('visto: Messenger trae hasta cuándo leyó; Instagram, el último mensaje visto', () => {
    expect(parseMetaMessagingWebhook(msg('page', [{ sender: { id: '1' }, recipient: { id: PAGE }, timestamp: 2, read: { watermark: 1458668856253 } }]))[0]).toMatchObject({
      kind: 'read',
      from: { externalUserId: '1' },
      read: { upTo: new Date(1458668856253).toISOString() },
    });
    expect(parseMetaMessagingWebhook(msg('instagram', [{ sender: { id: '2' }, recipient: { id: PAGE }, timestamp: 2, read: { mid: 'm_9' } }]))[0]).toMatchObject({
      kind: 'read',
      read: { externalMessageId: 'm_9' },
    });
  });

  it('origen: aviso suelto (m.me), dentro del primer mensaje (anuncio) y en el botón Empezar', () => {
    const [link] = parseMetaMessagingWebhook(msg('page', [{ sender: { id: '1' }, recipient: { id: PAGE }, timestamp: 2, referral: { ref: 'volante', source: 'SHORTLINK', type: 'OPEN_THREAD' } }]));
    expect(link).toMatchObject({ kind: 'referral', referral: { source: 'link', ref: 'volante', raw: 'SHORTLINK' } });
    const [ad] = parseMetaMessagingWebhook(
      msg('instagram', [
        {
          sender: { id: '2' },
          recipient: { id: PAGE },
          timestamp: 2,
          message: { mid: 'm_ad', text: 'Hola', referral: { ad_id: 123, source: 'ADS', type: 'OPEN_THREAD', ads_context_data: { ad_title: 'Oferta', photo_url: 'https://x/y.jpg' } } },
        },
      ]),
    );
    expect(ad).toMatchObject({ kind: 'message', text: 'Hola', referral: { source: 'ad', adId: '123', adTitle: 'Oferta', photoUrl: 'https://x/y.jpg' } });
    const [start] = parseMetaMessagingWebhook(
      msg('page', [{ sender: { id: '3' }, recipient: { id: PAGE }, timestamp: 2, postback: { mid: 'm_gs', title: 'Empezar', payload: 'EMPEZAR', referral: { ref: 'qr', source: 'SHORTLINK', type: 'OPEN_THREAD' } } }]),
    );
    expect(start).toMatchObject({ kind: 'message', text: 'Empezar', referral: { source: 'link', ref: 'qr' } });
  });

  it('botón propio (carrusel o menú): al bot le llega el texto del payload', () => {
    const [e] = parseMetaMessagingWebhook(msg('page', [{ sender: { id: '1' }, recipient: { id: PAGE }, timestamp: 2, postback: { mid: 'm_c', title: 'Me interesa', payload: 'msg:Me interesa: Porcelanato Roble' } }]));
    expect(e).toMatchObject({ kind: 'message', text: 'Me interesa: Porcelanato Roble' });
  });

  it('comentarios: Facebook (feed) y el formato de Instagram con comment_id', () => {
    const [fb] = parseMetaMessagingWebhook({
      object: 'page',
      entry: [
        {
          id: PAGE,
          time: 1,
          changes: [
            { field: 'feed', value: { item: 'comment', verb: 'add', comment_id: `${PAGE}_5`, post_id: `${PAGE}_9`, parent_id: `${PAGE}_9`, message: '¿Precio?', from: { id: '77', name: 'Ana' }, created_time: 1700000000 } },
          ],
        },
      ],
    });
    expect(fb).toEqual({
      channel: 'messenger',
      channelExternalAccountId: PAGE,
      externalEventId: `comment:${PAGE}_5`,
      kind: 'comment',
      occurredAt: new Date(1700000000 * 1000).toISOString(),
      comment: { id: `${PAGE}_5`, text: '¿Precio?', mediaId: `${PAGE}_9`, mediaType: 'FB_POST', author: { id: '77', name: 'Ana' } },
    });
    // Respuesta a otro comentario: queda el padre. La página comentando o un "me gusta": no.
    const reply = parseMetaMessagingWebhook({
      object: 'page',
      entry: [{ id: PAGE, time: 1, changes: [{ field: 'feed', value: { item: 'comment', verb: 'add', comment_id: 'c2', post_id: 'p', parent_id: 'c1', message: 'Sí', from: { id: '8' } } }] }],
    });
    expect(reply[0]!.comment).toMatchObject({ parentId: 'c1' });
    expect(
      parseMetaMessagingWebhook({
        object: 'page',
        entry: [
          {
            id: PAGE,
            time: 1,
            changes: [
              { field: 'feed', value: { item: 'comment', verb: 'add', comment_id: 'c3', post_id: 'p', message: 'Gracias', from: { id: PAGE } } },
              { field: 'feed', value: { item: 'reaction', verb: 'add', post_id: 'p', from: { id: '9' } } },
            ],
          },
        ],
      }),
    ).toEqual([]);
    const [ig] = parseMetaMessagingWebhook({
      object: 'instagram',
      entry: [{ id: PAGE, time: 1, changes: [{ field: 'comments', value: { comment_id: '1789', text: 'Lindo', from: { id: '5', username: 'ana' }, media: { id: 'M', media_product_type: 'REELS' } } }] }],
    });
    expect(ig).toMatchObject({ kind: 'comment', comment: { id: '1789', mediaType: 'REELS', author: { username: 'ana' } } });
  });

  it('carrusel: plantilla genérica con hasta 10 tarjetas, títulos de 80 y 3 botones', async () => {
    const calls: unknown[] = [];
    const f = vi.fn<typeof fetch>().mockImplementation(async (_u, init) => {
      calls.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ message_id: 'm_g' }));
    });
    const cards = Array.from({ length: 12 }, (_, i) => ({
      title: `Producto ${i} ${'x'.repeat(90)}`,
      imageUrl: `https://bot.test/${i}.jpg`,
      buttons: [1, 2, 3, 4].map((n) => ({ type: 'postback' as const, title: `Botón número ${n} largo`, payload: `msg:${n}` })),
    }));
    const r = await sendMetaCarousel({ graphApiVersion: 'v27.0', pageId: PAGE, accessToken: 't', channel: 'instagram', fetch: f }, '123', cards);
    expect(r).toEqual({ ok: true, externalMessageId: 'm_g' });
    const elements = (calls[0] as { message: { attachment: { payload: { elements: { title: string; buttons: { title: string }[] }[] } } } }).message.attachment.payload.elements;
    expect(elements).toHaveLength(10);
    expect(elements[0]!.title).toHaveLength(80);
    expect(elements[0]!.buttons).toHaveLength(3);
    expect(elements[0]!.buttons[0]!.title).toHaveLength(20);
    await expect(sendMetaCarousel({ graphApiVersion: 'v27.0', pageId: PAGE, accessToken: 't', channel: 'messenger', fetch: f }, '123', [{ title: 'Solo título' }])).rejects.toThrow();
  });

  it('bienvenida de Messenger: quita el menú antes que el botón Empezar y guarda saludo y menú', async () => {
    const calls: { method: string; url: string; body: unknown }[] = [];
    const current = { data: [{ get_started: { payload: 'EMPEZAR' }, greeting: [{ locale: 'default', text: 'Hola' }], persistent_menu: [{ locale: 'default', call_to_actions: [{ title: 'Ver catálogo' }] }] }] };
    const f = vi.fn<typeof fetch>().mockImplementation(async (u, init) => {
      calls.push({ method: String(init?.method), url: String(u), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify(init?.method === 'GET' ? current : { result: 'success' }));
    });
    const g = { graphApiVersion: 'v27.0', fetch: f };
    expect(await getMessengerWelcome(g, 'tok')).toEqual({ getStarted: true, greeting: 'Hola', menu: ['Ver catálogo'] });
    await setMessengerWelcome(g, 'tok', { getStarted: true, greeting: ' ¡Hola {{user_first_name}}! ', menu: ['Ver catálogo', ' '] });
    expect(calls[1]).toEqual({
      method: 'POST',
      url: 'https://graph.facebook.com/v27.0/me/messenger_profile',
      body: {
        get_started: { payload: 'EMPEZAR' },
        greeting: [{ locale: 'default', text: '¡Hola {{user_first_name}}!' }],
        persistent_menu: [{ locale: 'default', composer_input_disabled: false, call_to_actions: [{ type: 'postback', title: 'Ver catálogo', payload: 'msg:Ver catálogo' }] }],
      },
    });
    calls.length = 0;
    await setMessengerWelcome(g, 'tok', { getStarted: false, greeting: '', menu: [] });
    expect(calls).toEqual([{ method: 'DELETE', url: 'https://graph.facebook.com/v27.0/me/messenger_profile', body: { fields: ['persistent_menu', 'greeting', 'get_started'] } }]);
    await expect(setMessengerWelcome(g, 'tok', { getStarted: true, greeting: 'x'.repeat(161), menu: [] })).rejects.toThrow('160');
  });

  it('respuesta pública y ocultar: rutas distintas en Instagram y Facebook', async () => {
    const calls: { method: string; url: string; body: unknown }[] = [];
    const f = vi.fn<typeof fetch>().mockImplementation(async (u, init) => {
      calls.push({ method: String(init?.method), url: String(u), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({ id: 'r1', success: true }));
    });
    const g = { graphApiVersion: 'v27.0', fetch: f };
    expect(await replyToCommentPublicly(g, 'tok', 'instagram', '1789', '¡Gracias!')).toBe('r1');
    expect(await replyToCommentPublicly(g, 'tok', 'messenger', `${PAGE}_5`, '¡Gracias!')).toBe('r1');
    await hideComment(g, 'tok', 'instagram', '1789', true);
    await hideComment(g, 'tok', 'messenger', `${PAGE}_5`, false);
    expect(calls).toEqual([
      { method: 'POST', url: 'https://graph.facebook.com/v27.0/1789/replies?message=%C2%A1Gracias%21', body: undefined },
      { method: 'POST', url: `https://graph.facebook.com/v27.0/${PAGE}_5/comments`, body: { message: '¡Gracias!' } },
      { method: 'POST', url: 'https://graph.facebook.com/v27.0/1789?hide=true', body: undefined },
      { method: 'POST', url: `https://graph.facebook.com/v27.0/${PAGE}_5`, body: { is_hidden: false } },
    ]);
    await expect(replyToCommentPublicly(g, 'tok', 'instagram', '../me', 'x')).rejects.toThrow('inválido');
  });
});
