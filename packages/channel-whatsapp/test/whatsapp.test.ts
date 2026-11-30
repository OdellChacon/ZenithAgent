import { describe, expect, it, vi } from 'vitest';
import {
  parseWhatsAppWebhook,
  sendWhatsAppImage,
  sendWhatsAppMedia,
  whatsappMediaTypeFor,
  exchangeSignupCode,
  sendWhatsAppText,
  uploadWhatsAppMedia,
  signMetaPayload,
  verifyMetaSignature,
  WhatsAppPayloadError,
  WhatsAppSendError,
  countTemplateParams,
  renderTemplateBody,
  toApprovedTemplate,
  sendWhatsAppInteractive,
  sendWhatsAppTemplate,
  createWhatsAppTemplate,
  uploadTemplateSample,
} from '../src/index.js';
import { accountUpdateWebhook, echoWebhook, historyWebhook, stateSyncWebhook, imageWebhook, PHONE_NUMBER_ID, statusWebhook, textWebhook } from './fixtures.js';

const SECRET = 'app-secret-de-prueba';

describe('verifyMetaSignature', () => {
  const body = Buffer.from(JSON.stringify(textWebhook()));

  it('acepta una firma correcta', () => {
    expect(verifyMetaSignature(body, signMetaPayload(body, SECRET), SECRET)).toBe(true);
  });

  it('rechaza si el cuerpo fue alterado', () => {
    const tampered = Buffer.from(body.toString().replace('exterior', 'interior'));
    expect(verifyMetaSignature(tampered, signMetaPayload(body, SECRET), SECRET)).toBe(false);
  });

  it('rechaza otro secreto, cabecera ausente o mal formada', () => {
    expect(verifyMetaSignature(body, signMetaPayload(body, 'otro'), SECRET)).toBe(false);
    expect(verifyMetaSignature(body, undefined, SECRET)).toBe(false);
    expect(verifyMetaSignature(body, 'sha1=abc', SECRET)).toBe(false);
    expect(verifyMetaSignature(body, 'sha256=zz', SECRET)).toBe(false);
  });

  it('rechaza todo si no hay secreto configurado', () => {
    expect(verifyMetaSignature(body, signMetaPayload(body, ''), '')).toBe(false);
  });
});

describe('parseWhatsAppWebhook', () => {
  it('traduce un mensaje de texto', () => {
    const [event] = parseWhatsAppWebhook(textWebhook());
    expect(event).toEqual({
      channel: 'whatsapp',
      channelExternalAccountId: PHONE_NUMBER_ID,
      externalEventId: 'msg:wamid.TEXT1',
      externalMessageId: 'wamid.TEXT1',
      kind: 'message',
      occurredAt: '2025-11-20T10:00:00.000Z',
      from: { externalUserId: '584141112233', phone: '584141112233', displayName: 'Cliente Prueba' },
      text: '¿Tienen porcelanato para exterior?',
    });
  });

  it('traduce imágenes con su leyenda y marca como no soportado lo demás', () => {
    const [img, loc] = parseWhatsAppWebhook(imageWebhook);
    expect(img?.kind).toBe('message');
    expect(img?.media).toEqual([
      { type: 'image', externalMediaId: 'media-123', mimeType: 'image/jpeg', caption: '¿Tienen esta cerámica?' },
    ]);
    expect(img?.text).toBe('¿Tienen esta cerámica?');
    expect(loc).toMatchObject({ kind: 'unsupported', unsupportedType: 'location', externalEventId: 'msg:wamid.LOC1' });
  });

  it('traduce estados de entrega e ignora estados desconocidos', () => {
    const events = parseWhatsAppWebhook(statusWebhook);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      kind: 'status',
      externalEventId: 'status:wamid.OUT1:delivered',
      status: { externalMessageId: 'wamid.OUT1', state: 'delivered' },
    });
    expect(events[1]?.status).toEqual({ externalMessageId: 'wamid.OUT2', state: 'failed', errorCode: '131047' });
  });

  it('rechaza sobres que no son de WhatsApp', () => {
    expect(() => parseWhatsAppWebhook({ object: 'page', entry: [] })).toThrow(WhatsAppPayloadError);
    expect(() => parseWhatsAppWebhook(null)).toThrow(WhatsAppPayloadError);
  });

  it('descarta cambios malformados sin perder los válidos', () => {
    const body = textWebhook();
    body.entry[0]!.changes.unshift({ field: 'messages', value: { nada: true } } as never);
    expect(parseWhatsAppWebhook(body)).toHaveLength(1);
  });

  it('traduce la copia de lo que el negocio mandó desde la app', () => {
    const events = parseWhatsAppWebhook(
      echoWebhook([
        { from: '584140000000', to: '584141112233', to_user_id: 'VE.123', id: 'wamid.E1', timestamp: '1763632900', type: 'text', text: { body: 'Le paso la cotización' } },
        { from: '584140000000', to: '584141112233', id: 'wamid.E2', timestamp: 1763632901, type: 'image', image: { id: 'MEDIA9', mime_type: 'image/jpeg', caption: 'Así queda' } },
        { from: '584140000000', to: '584141112233', id: 'wamid.E3', timestamp: '1763632902', type: 'location' },
      ]),
    );
    expect(events).toEqual([
      {
        channel: 'whatsapp',
        channelExternalAccountId: PHONE_NUMBER_ID,
        externalEventId: 'echo:wamid.E1',
        externalMessageId: 'wamid.E1',
        kind: 'echo',
        occurredAt: new Date(1763632900 * 1000).toISOString(),
        to: { externalUserId: '584141112233', phone: '584141112233', userId: 'VE.123' },
        text: 'Le paso la cotización',
      },
      expect.objectContaining({
        kind: 'echo',
        externalMessageId: 'wamid.E2',
        text: 'Así queda',
        media: [{ type: 'image', externalMediaId: 'MEDIA9', mimeType: 'image/jpeg', caption: 'Así queda' }],
      }),
      expect.objectContaining({ kind: 'echo', externalMessageId: 'wamid.E3', unsupportedType: 'location' }),
    ]);
  });

  it('traduce la edición y el borrado desde la app como cambios al mensaje original, no como mensajes nuevos', () => {
    const events = parseWhatsAppWebhook(
      echoWebhook([
        { from: '584140000000', to: '584141112233', id: 'wamid.E4', timestamp: '1763632903', type: 'revoke', revoke: { original_message_id: 'wamid.E1' } },
        {
          from: '584140000000',
          to: '584141112233',
          id: 'wamid.E5',
          timestamp: '1763632904',
          type: 'edit',
          edit: { original_message_id: 'wamid.E2', message: { type: 'text', text: { body: 'Son 12 cajas, no 10' } } },
        },
        // Cliente con nombre de usuario: sin teléfono, se ubica por su id de usuario.
        { from: '584140000000', to_user_id: 'VE.123', id: 'wamid.E6', timestamp: '1763632905', type: 'text', text: { body: 'Hola' } },
        { from: '584140000000', id: 'wamid.E7', timestamp: '1763632906', type: 'text', text: { body: 'Hola' } },
      ]),
    );
    expect(events.map((e) => [e.kind, e.edit ?? e.unsupportedType])).toEqual([
      ['edit', { originalExternalMessageId: 'wamid.E1', action: 'revoke', byBusiness: true }],
      ['edit', { originalExternalMessageId: 'wamid.E2', action: 'edit', byBusiness: true, text: 'Son 12 cajas, no 10' }],
      ['echo', undefined],
      ['unsupported', 'echo_sin_destinatario'],
    ]);
    expect(events[2]!.to).toEqual({ externalUserId: 'VE.123', userId: 'VE.123' });
    expect(events[0]!.externalEventId).toBe('echo:wamid.E4:revoke');
  });

  it('traduce la edición (con pie de foto) y el borrado que hace el cliente', () => {
    const payload = textWebhook();
    (payload.entry[0]!.changes[0]!.value as { messages: Record<string, unknown>[] }).messages = [
      { from: '584141112233', id: 'wamid.C2', timestamp: '1763632900', type: 'edit', edit: { original_message_id: 'wamid.C1', message: { image: { caption: 'Esta es la cocina' } } } },
      { from: '584141112233', id: 'wamid.C3', timestamp: '1763632901', type: 'revoke', revoke: { original_message_id: 'wamid.C0' } },
    ];
    expect(parseWhatsAppWebhook(payload).map((e) => [e.kind, e.edit])).toEqual([
      ['edit', { originalExternalMessageId: 'wamid.C1', action: 'edit', byBusiness: false, text: 'Esta es la cocina' }],
      ['edit', { originalExternalMessageId: 'wamid.C0', action: 'revoke', byBusiness: false }],
    ]);
  });

  it('guarda el nombre de los documentos', () => {
    const payload = textWebhook();
    (payload.entry[0]!.changes[0]!.value as { messages: Record<string, unknown>[] }).messages = [
      { from: '584141112233', id: 'wamid.D1', timestamp: '1763632900', type: 'document', document: { id: 'MEDIA9', mime_type: 'application/pdf', filename: 'plano-cocina.pdf' } },
    ];
    expect(parseWhatsAppWebhook(payload)[0]!.media).toEqual([
      { type: 'document', externalMediaId: 'MEDIA9', mimeType: 'application/pdf', filename: 'plano-cocina.pdf' },
    ]);
  });
});

describe('ubicaciones, contactos y notas de voz del cliente', () => {
  const msg = (m: Record<string, unknown>) => {
    const payload = textWebhook();
    (payload.entry[0]!.changes[0]!.value as { messages: Record<string, unknown>[] }).messages = [
      { from: '584141112233', id: 'wamid.X1', timestamp: '1763632800', ...m },
    ];
    return parseWhatsAppWebhook(payload)[0]!;
  };

  it('traduce una ubicación con nombre y dirección', () => {
    expect(msg({ type: 'location', location: { latitude: 7.7669, longitude: -72.225, name: 'Mi casa', address: 'Barrio Obrero, San Cristóbal' } })).toMatchObject({
      kind: 'message',
      location: { latitude: 7.7669, longitude: -72.225, name: 'Mi casa', address: 'Barrio Obrero, San Cristóbal' },
    });
    // Coordenadas imposibles o faltantes: no es una ubicación válida.
    expect(msg({ type: 'location', location: { latitude: 200, longitude: 0 } }).kind).toBe('unsupported');
    expect(msg({ type: 'location', location: {} }).kind).toBe('unsupported');
  });

  it('traduce tarjetas de contacto con nombre y teléfonos', () => {
    const e = msg({
      type: 'contacts',
      contacts: [
        { name: { formatted_name: 'Arq. Luis Pérez', first_name: 'Luis' }, phones: [{ phone: '+58 414-1234567', wa_id: '584141234567', type: 'CELL' }] },
        { name: {}, phones: [] },
      ],
    });
    expect(e).toMatchObject({ kind: 'message', sharedContacts: [{ name: 'Arq. Luis Pérez', phones: ['584141234567'] }, { name: 'Sin nombre', phones: [] }] });
  });

  it('guarda qué mensaje cita el cliente al responder; un reenvío (sin id) no cuenta como cita', () => {
    expect(msg({ type: 'text', text: { body: '¿Y este en 60x120?' }, context: { from: '584140000001', id: 'wamid.FOTO1' } })).toMatchObject({
      kind: 'message',
      text: '¿Y este en 60x120?',
      replyTo: { externalMessageId: 'wamid.FOTO1' },
    });
    expect(msg({ type: 'text', text: { body: 'Mira esto' }, context: { forwarded: true } })).not.toHaveProperty('replyTo');
    expect(msg({ type: 'text', text: { body: 'Hola' } })).not.toHaveProperty('replyTo');
  });

  it('traduce las reacciones del cliente; sin emoji es que la quitó', () => {
    expect(msg({ type: 'reaction', reaction: { message_id: 'wamid.FOTO1', emoji: '❤️' } })).toMatchObject({
      kind: 'reaction',
      externalEventId: 'msg:wamid.X1',
      from: { externalUserId: '584141112233' },
      reaction: { externalMessageId: 'wamid.FOTO1', emoji: '❤️' },
    });
    expect(msg({ type: 'reaction', reaction: { message_id: 'wamid.FOTO1' } }).reaction).toEqual({ externalMessageId: 'wamid.FOTO1', emoji: null });
  });

  it('traduce una nota de voz como audio para transcribir', () => {
    expect(msg({ type: 'audio', audio: { id: 'media-voz-1', mime_type: 'audio/ogg; codecs=opus', voice: true } })).toMatchObject({
      kind: 'message',
      media: [{ type: 'audio', externalMediaId: 'media-voz-1', mimeType: 'audio/ogg; codecs=opus' }],
    });
  });
});

describe('historial y avisos de conexión (coexistencia)', () => {
  const thread = (messages: Record<string, unknown>[]) => ({ id: '584141112233', context: { wa_id: '584141112233' }, messages });

  it('traduce cada chat del historial con quién escribió cada mensaje', () => {
    const events = parseWhatsAppWebhook(
      historyWebhook([
        {
          metadata: { phase: 0, chunk_order: 1, progress: 40 },
          threads: [
            thread([
              { from: '584141112233', from_user_id: 'VE.1', id: 'wamid.H1', timestamp: '1763600000', type: 'text', text: { body: 'Buenas, ¿tienen granito?' }, history_context: { status: 'READ' } },
              { from: '584140000000', id: 'wamid.H2', timestamp: '1763600100', type: 'text', text: { body: 'Buenas tardes, sí tenemos.' } },
              { from: '584141112233', id: 'wamid.H3', timestamp: '1763600200', type: 'media_placeholder' },
            ]),
            { context: { username: 'solo_usuario' }, messages: [{ id: 'wamid.H9', timestamp: '1763600000', type: 'text', text: { body: 'x' } }] },
          ],
        },
      ]),
    );
    expect(events).toHaveLength(1);
    const e = events[0]!;
    expect(e).toMatchObject({ kind: 'history', channelExternalAccountId: PHONE_NUMBER_ID, from: { externalUserId: '584141112233' } });
    expect(e.externalEventId).toMatch(/^history:584141112233:[0-9a-f]{24}$/);
    expect(e.occurredAt).toBe(new Date(1763600200 * 1000).toISOString());
    expect(e.history).toEqual({
      progress: 40,
      messages: [
        { externalMessageId: 'wamid.H1', fromBusiness: false, occurredAt: new Date(1763600000 * 1000).toISOString(), type: 'text', text: 'Buenas, ¿tienen granito?' },
        { externalMessageId: 'wamid.H2', fromBusiness: true, occurredAt: new Date(1763600100 * 1000).toISOString(), type: 'text', text: 'Buenas tardes, sí tenemos.' },
        { externalMessageId: 'wamid.H3', fromBusiness: false, occurredAt: new Date(1763600200 * 1000).toISOString(), type: 'media_placeholder' },
      ],
    });
  });

  it('da otra clave al aviso que trae el archivo de un mensaje ya recibido', () => {
    const placeholder = parseWhatsAppWebhook(
      historyWebhook([{ metadata: { progress: 100 }, threads: [thread([{ from: '584141112233', id: 'wamid.H3', timestamp: '1763600200', type: 'media_placeholder' }])] }]),
    );
    const media = parseWhatsAppWebhook(
      historyWebhook([
        {
          metadata: { progress: 100 },
          threads: [thread([{ from: '584141112233', id: 'wamid.H3', timestamp: '1763600200', type: 'image', image: { id: 'media-9', mime_type: 'image/jpeg', caption: 'Así la quiero' } }])],
        },
      ]),
    );
    expect(media[0]!.externalEventId).not.toBe(placeholder[0]!.externalEventId);
    expect(media[0]!.history!.messages[0]).toMatchObject({ type: 'image', text: 'Así la quiero', media: [{ type: 'image', externalMediaId: 'media-9' }] });
  });

  it('avisa cuando el negocio no compartió su historial', () => {
    const events = parseWhatsAppWebhook(historyWebhook([{ errors: [{ code: 2593109, title: 'History sync is turned off' }] }]));
    expect(events).toEqual([
      expect.objectContaining({ kind: 'account', channelExternalAccountId: PHONE_NUMBER_ID, account: { type: 'history_declined', scope: 'phone' } }),
    ]);
  });

  it('traduce la agenda de la app: altas, ediciones y bajas; sin teléfono se omite', () => {
    const events = parseWhatsAppWebhook(
      stateSyncWebhook([
        { type: 'contact', action: 'add', contact: { full_name: 'Carmen Obra Pirineos', first_name: 'Carmen', phone_number: '+58 414-1112233', user_id: 'VE.1' }, metadata: { timestamp: '1739321024' } },
        { type: 'contact', action: 'remove', contact: { phone_number: '584141119999' }, metadata: { timestamp: '1739321030' } },
        { type: 'contact', action: 'add', contact: { full_name: 'Solo Usuario', user_id: 'VE.2' }, metadata: { timestamp: '1739321031' } },
        { type: 'contact', action: 'add', contact: { full_name: 'Hora Rara', phone_number: '584141110000' }, metadata: { timestamp: '99999999999999999' } },
      ]),
    );
    expect(events).toEqual([
      {
        channel: 'whatsapp',
        channelExternalAccountId: PHONE_NUMBER_ID,
        externalEventId: 'contact:584141112233:add:1739321024',
        kind: 'contact',
        occurredAt: new Date(1739321024 * 1000).toISOString(),
        contact: { phone: '584141112233', action: 'add', fullName: 'Carmen Obra Pirineos' },
      },
      expect.objectContaining({ kind: 'contact', contact: { phone: '584141119999', action: 'remove' } }),
      expect.objectContaining({ kind: 'contact', contact: { phone: '584141110000', action: 'add', fullName: 'Hora Rara' } }),
    ]);
  });

  it('traduce desconexiones y reconexiones de la cuenta e ignora lo demás', () => {
    const removed = parseWhatsAppWebhook(
      accountUpdateWebhook({
        event: 'PARTNER_REMOVED',
        waba_info: { waba_id: '980198427658004', owner_business_id: '1' },
        disconnection_info: { reason: 'PRIMARY_INACTIVITY', initiated_by: 'SYSTEM' },
      }),
    );
    expect(removed).toEqual([
      {
        channel: 'whatsapp',
        channelExternalAccountId: '980198427658004',
        externalEventId: 'account:980198427658004:PARTNER_REMOVED:1763632800',
        kind: 'account',
        occurredAt: new Date(1763632800 * 1000).toISOString(),
        account: { type: 'disconnected', scope: 'waba', event: 'PARTNER_REMOVED', reason: 'PRIMARY_INACTIVITY' },
      },
    ]);
    // ACCOUNT_OFFBOARDED no trae waba_info: se usa entry.id.
    expect(parseWhatsAppWebhook(accountUpdateWebhook({ event: 'ACCOUNT_OFFBOARDED' }, '102290129340398'))[0]).toMatchObject({
      channelExternalAccountId: '102290129340398',
      account: { type: 'disconnected', event: 'ACCOUNT_OFFBOARDED' },
    });
    expect(parseWhatsAppWebhook(accountUpdateWebhook({ event: 'ACCOUNT_RECONNECTED' }))[0]!.account!.type).toBe('reconnected');
    expect(parseWhatsAppWebhook(accountUpdateWebhook({ event: 'VOLUME_BASED_PRICING_TIER_UPDATE' }))).toEqual([]);
  });

  it('traduce el cambio de estado de una plantilla (por WABA)', () => {
    const [e] = parseWhatsAppWebhook(
      accountUpdateWebhook(
        {
          event: 'PAUSED',
          message_template_id: 1689556908129832,
          message_template_name: 'seguimiento_consulta',
          message_template_language: 'es',
          reason: 'NONE',
          message_template_category: 'UTILITY',
          other_info: { title: 'FIRST_PAUSE', description: 'Pausada por calidad' },
        },
        '102290129340398',
        1751247548,
        'message_template_status_update',
      ),
    );
    expect(e).toEqual({
      channel: 'whatsapp',
      channelExternalAccountId: '102290129340398',
      externalEventId: 'template:102290129340398:1689556908129832:es:PAUSED:1751247548',
      kind: 'template',
      occurredAt: new Date(1751247548 * 1000).toISOString(),
      template: { name: 'seguimiento_consulta', language: 'es', event: 'PAUSED', reason: 'NONE', category: 'UTILITY' },
    });
    // Programada para borrarse: reason llega null.
    const [deleted] = parseWhatsAppWebhook(
      accountUpdateWebhook({ event: 'PENDING_DELETION', message_template_name: 'x', message_template_language: 'es', reason: null }, 'W', 1, 'message_template_status_update'),
    );
    expect(deleted!.template).toEqual({ name: 'x', language: 'es', event: 'PENDING_DELETION' });
  });

  it('traduce el cambio de límite de conversaciones del número; prefiere el campo nuevo', () => {
    const [e] = parseWhatsAppWebhook(
      accountUpdateWebhook(
        { display_phone_number: '+58 414-7110965', event: 'THROUGHPUT_UPGRADE', current_limit: 'TIER_2K', max_daily_conversations_per_business: 'TIER_10K' },
        '102290129340398',
        1748454394,
        'phone_number_quality_update',
      ),
    );
    expect(e).toMatchObject({
      kind: 'account',
      channelExternalAccountId: '102290129340398',
      account: { type: 'limit', scope: 'waba', event: 'THROUGHPUT_UPGRADE', limit: 'TIER_10K', displayPhone: '584147110965' },
    });
    expect(
      parseWhatsAppWebhook(accountUpdateWebhook({ display_phone_number: '15550783881', event: 'ONBOARDING', current_limit: 'TIER_250' }, 'W', 1, 'phone_number_quality_update'))[0]!.account,
    ).toMatchObject({ type: 'limit', limit: 'TIER_250' });
    // Sin límite no hay nada que guardar.
    expect(parseWhatsAppWebhook(accountUpdateWebhook({ event: 'ONBOARDING' }, 'W', 1, 'phone_number_quality_update'))).toEqual([]);
  });
});

describe('sendWhatsAppText', () => {
  const base = { graphApiVersion: 'v21.0', phoneNumberId: PHONE_NUMBER_ID, accessToken: 'token' };
  const reply = (status: number, body: unknown) =>
    vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body), { status }));

  it('envía el texto y devuelve el id del mensaje', async () => {
    const fetchMock = reply(200, { messages: [{ id: 'wamid.OUT9' }] });
    const res = await sendWhatsAppText({ ...base, fetch: fetchMock }, '584141112233', '  Hola  ');
    expect(res).toEqual({ ok: true, externalMessageId: 'wamid.OUT9' });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`https://graph.facebook.com/v21.0/${PHONE_NUMBER_ID}/messages`);
    expect(JSON.parse(String(init?.body))).toMatchObject({ to: '584141112233', type: 'text', text: { body: 'Hola' } });
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer token');
  });

  it('marca como reintentable el límite de tasa y los 5xx', async () => {
    expect(await sendWhatsAppText({ ...base, fetch: reply(429, {}) }, '584141112233', 'x')).toMatchObject({ ok: false, retryable: true });
    expect(await sendWhatsAppText({ ...base, fetch: reply(503, {}) }, '584141112233', 'x')).toMatchObject({ ok: false, retryable: true });
    expect(
      await sendWhatsAppText({ ...base, fetch: reply(400, { error: { code: 130429, message: 'rate' } }) }, '584141112233', 'x'),
    ).toMatchObject({ ok: false, retryable: true, errorCode: 130429 });
  });

  it('no reintenta errores permanentes', async () => {
    const res = await sendWhatsAppText(
      { ...base, fetch: reply(400, { error: { code: 131047, message: 'Fuera de la ventana de 24 h' } }) },
      '584141112233',
      'x',
    );
    expect(res).toEqual({ ok: false, retryable: false, httpStatus: 400, errorCode: 131047, message: 'Fuera de la ventana de 24 h' });
  });

  it('reintenta errores de red', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error('ECONNRESET'));
    expect(await sendWhatsAppText({ ...base, fetch: fetchMock }, '584141112233', 'x')).toMatchObject({ ok: false, retryable: true, httpStatus: null });
  });

  it('marca el token vencido o revocado (190 o 401) y no lo reintenta', async () => {
    const expired = await sendWhatsAppText({ ...base, fetch: reply(400, { error: { code: 190, message: 'expired' } }) }, '584141112233', 'x');
    expect(expired).toMatchObject({ ok: false, retryable: false, authError: true, errorCode: 190 });
    const unauthorized = await sendWhatsAppText({ ...base, fetch: reply(401, {}) }, '584141112233', 'x');
    expect(unauthorized).toMatchObject({ ok: false, retryable: false, authError: true });
  });

  it('no reintenta el 131048 (número restringido por spam): no es un límite de tasa', async () => {
    const res = await sendWhatsAppText({ ...base, fetch: reply(400, { error: { code: 131048, message: 'spam' } }) }, '584141112233', 'x');
    expect(res).toMatchObject({ ok: false, retryable: false, errorCode: 131048 });
    expect(res).not.toHaveProperty('authError');
  });

  it('manda un documento con su nombre y un video con pie', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ messages: [{ id: 'wamid.DOC' }] }), { status: 200 }));
    await sendWhatsAppMedia({ ...base, fetch: fetchMock }, '584141112233', { type: 'document', mediaId: 'M1', filename: 'cotizacion.pdf', caption: 'Su cotización' });
    await sendWhatsAppMedia({ ...base, fetch: fetchMock }, '584141112233', { type: 'video', mediaId: 'M2', caption: 'Así queda', filename: 'no-va.mp4' });
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toMatchObject({
      type: 'document',
      document: { id: 'M1', filename: 'cotizacion.pdf', caption: 'Su cotización' },
    });
    // El nombre de archivo solo va en documentos.
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)).video).toEqual({ id: 'M2', caption: 'Así queda' });
  });

  it('sube videos y documentos según los límites de Meta y rechaza lo que WhatsApp no admite', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ id: 'media-1' }), { status: 200 }));
    expect(await uploadWhatsAppMedia({ ...base, fetch: fetchMock }, Buffer.alloc(6 * 1024 * 1024), 'video/mp4', 'v.mp4')).toEqual({ ok: true, mediaId: 'media-1' });
    expect(await uploadWhatsAppMedia({ ...base, fetch: fetchMock }, Buffer.from('%PDF-1.4'), 'application/pdf', 'p.pdf')).toEqual({ ok: true, mediaId: 'media-1' });
    await expect(uploadWhatsAppMedia({ ...base, fetch: fetchMock }, Buffer.alloc(16 * 1024 * 1024 + 1), 'video/mp4', 'v.mp4')).rejects.toThrow('16 MB');
    await expect(uploadWhatsAppMedia({ ...base, fetch: fetchMock }, Buffer.from('x'), 'application/zip', 'a.zip')).rejects.toThrow('no admite');
    expect(whatsappMediaTypeFor('image/png')).toBe('image');
    expect(whatsappMediaTypeFor('application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe('document');
    expect(whatsappMediaTypeFor('image/gif')).toBeNull();
  });

  it('sube una foto como multipart y devuelve su id', async () => {
    const fetchMock = reply(200, { id: 'media-77' });
    const res = await uploadWhatsAppMedia({ ...base, fetch: fetchMock }, Buffer.from([1, 2, 3]), 'image/jpeg', 'foto.jpg');
    expect(res).toEqual({ ok: true, mediaId: 'media-77' });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`https://graph.facebook.com/v21.0/${PHONE_NUMBER_ID}/media`);
    const form = init?.body as FormData;
    expect(form.get('messaging_product')).toBe('whatsapp');
    expect(form.get('type')).toBe('image/jpeg');
    expect((form.get('file') as File).size).toBe(3);
    expect((init?.headers as Record<string, string>)['Content-Type']).toBeUndefined();
  });

  it('rechaza fotos vacías o de más de 5 MB antes de llamar a Meta', async () => {
    const fetchMock = reply(200, {});
    await expect(uploadWhatsAppMedia({ ...base, fetch: fetchMock }, Buffer.alloc(0), 'image/png', 'x.png')).rejects.toThrow(WhatsAppSendError);
    await expect(uploadWhatsAppMedia({ ...base, fetch: fetchMock }, Buffer.alloc(5 * 1024 * 1024 + 1), 'image/png', 'x.png')).rejects.toThrow(
      WhatsAppSendError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('envía la foto con su pie', async () => {
    const fetchMock = reply(200, { messages: [{ id: 'wamid.IMG9' }] });
    const res = await sendWhatsAppImage({ ...base, fetch: fetchMock }, '584141112233', 'media-77', ' Aconna Beige ');
    expect(res).toEqual({ ok: true, externalMessageId: 'wamid.IMG9' });
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toMatchObject({
      to: '584141112233',
      type: 'image',
      image: { id: 'media-77', caption: 'Aconna Beige' },
    });
  });

  it('valida entradas antes de llamar a Meta', async () => {
    const fetchMock = reply(200, {});
    await expect(sendWhatsAppText({ ...base, fetch: fetchMock }, '+58 414', 'x')).rejects.toThrow(WhatsAppSendError);
    await expect(sendWhatsAppText({ ...base, fetch: fetchMock }, '584141112233', '   ')).rejects.toThrow(WhatsAppSendError);
    await expect(sendWhatsAppText({ ...base, fetch: fetchMock }, '584141112233', 'x'.repeat(4097))).rejects.toThrow(WhatsAppSendError);
    await expect(sendWhatsAppText({ ...base, graphApiVersion: 'latest', fetch: fetchMock }, '584141112233', 'x')).rejects.toThrow(WhatsAppSendError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('plantillas aprobadas', () => {
  it('lee el cuerpo, cuenta los datos y deja fuera las que no se pueden mandar', () => {
    expect(countTemplateParams('Hola {{1}}, soy {{2}} y {{ 1 }}')).toBe(2);
    expect(renderTemplateBody('Hola {{1}}, soy {{2}}', ['Rosa', 'Ana'])).toBe('Hola Rosa, soy Ana');
    expect(
      toApprovedTemplate({
        name: 'x',
        language: 'es',
        status: 'APPROVED',
        category: 'utility',
        components: [{ type: 'HEADER', format: 'TEXT', text: 'Mora Mora' }, { type: 'BODY', text: 'Hola {{1}}' }, { type: 'FOOTER', text: 'Pie' }],
      }),
    ).toEqual({ name: 'x', language: 'es', category: 'UTILITY', body: 'Hola {{1}}', params: 1, header: 'Mora Mora', headerImage: false, footer: 'Pie', buttons: [] });
    expect(toApprovedTemplate({ name: 'x', language: 'es', status: 'PENDING', components: [{ type: 'BODY', text: 'a' }] })).toBeNull();
    expect(toApprovedTemplate({ name: 'x', language: 'es', status: 'APPROVED', components: [{ type: 'HEADER', format: 'TEXT', text: 'Hola {{1}}' }, { type: 'BODY', text: 'a' }] })).toBeNull();
    // Con foto arriba: se puede mandar (el asesor elige la foto); con video o documento, todavía no.
    expect(toApprovedTemplate({ name: 'f', language: 'es', status: 'APPROVED', components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Oferta' }] })).toMatchObject({
      headerImage: true,
      header: null,
    });
    expect(toApprovedTemplate({ name: 'v', language: 'es', status: 'APPROVED', components: [{ type: 'HEADER', format: 'VIDEO' }, { type: 'BODY', text: 'a' }] })).toBeNull();
  });
});

describe('clientes con nombre de usuario (sin número visible)', () => {
  const USER = 'VE.13491208655302741918';
  const webhookWith = (msg: Record<string, unknown>, contact: Record<string, unknown>) => {
    const payload = textWebhook();
    const value = payload.entry[0]!.changes[0]!.value as { messages: Record<string, unknown>[]; contacts: Record<string, unknown>[] };
    value.messages = [{ id: 'wamid.U1', timestamp: '1763632800', type: 'text', text: { body: 'Hola' }, ...msg }];
    value.contacts = [contact];
    return parseWhatsAppWebhook(payload);
  };

  it('sin teléfono, identifica al cliente por su id de usuario y guarda su usuario', () => {
    const [e] = webhookWith({ from_user_id: USER }, { user_id: USER, profile: { name: 'Ana Pérez', username: 'ana.perez' } });
    expect(e).toMatchObject({ kind: 'message', text: 'Hola', from: { externalUserId: USER, userId: USER, displayName: 'Ana Pérez', username: 'ana.perez' } });
    expect(e!.from).not.toHaveProperty('phone');
  });

  it('con teléfono, sigue identificándolo por el teléfono y además guarda el id de usuario', () => {
    const [e] = webhookWith({ from: '584141112233', from_user_id: USER }, { wa_id: '584141112233', user_id: USER, profile: { name: 'Ana' } });
    expect(e!.from).toEqual({ externalUserId: '584141112233', phone: '584141112233', userId: USER, displayName: 'Ana' });
  });

  it('sin teléfono ni id de usuario no hay a quién atribuir el mensaje', () => {
    expect(webhookWith({}, {})[0]).toMatchObject({ kind: 'unsupported', unsupportedType: 'sin_remitente' });
  });

  it('traduce el cambio de id de usuario y de número del cliente', () => {
    const [changedId] = webhookWith({ from_user_id: 'VE.NUEVO1', type: 'system', system: { type: 'user_changed_user_id', user_id: 'VE.NUEVO1', previous_user_id: USER } }, { user_id: 'VE.NUEVO1' });
    expect(changedId).toMatchObject({ kind: 'identity', identity: { newUserId: 'VE.NUEVO1', previousUserId: USER } });
    const [changedPhone] = webhookWith({ from: '584141112233', type: 'system', system: { type: 'user_changed_number', wa_id: '584149998877' } }, { wa_id: '584141112233' });
    expect(changedPhone).toMatchObject({ kind: 'identity', identity: { newPhone: '584149998877' } });
  });

  it('el historial reconoce un chat identificado por id de usuario', () => {
    const payload = historyWebhook([
      { metadata: { progress: 10 }, threads: [{ id: USER, messages: [{ from_user_id: USER, id: 'wamid.H1', timestamp: '1763632800', type: 'text', text: { body: 'Hola' } }] }] },
    ]);
    const [e] = parseWhatsAppWebhook(payload);
    expect(e).toMatchObject({ kind: 'history', from: { externalUserId: USER, userId: USER } });
    expect(e!.history!.messages[0]!.fromBusiness).toBe(false);
  });

  it('a un cliente sin número se le escribe con "recipient" en vez de "to"', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ messages: [{ id: 'wamid.OUT' }] }), { status: 200 }));
    const config = { phoneNumberId: '123', accessToken: 'T', graphApiVersion: 'v21.0', fetch: fetchFn };
    await sendWhatsAppText(config, USER, 'Hola');
    expect(JSON.parse(String(fetchFn.mock.calls[0]![1]!.body))).toEqual({ messaging_product: 'whatsapp', recipient_type: 'individual', recipient: USER, type: 'text', text: { body: 'Hola' } });
    await sendWhatsAppText(config, '584141112233', 'Hola');
    expect(JSON.parse(String(fetchFn.mock.calls[1]![1]!.body))).toMatchObject({ to: '584141112233' });
    await expect(sendWhatsAppText(config, 'cualquier cosa', 'Hola')).rejects.toThrow('Destinatario inválido');
  });
});

describe('botones, listas y plantillas con foto', () => {
  const setup = () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ messages: [{ id: 'wamid.OUT' }] }), { status: 200 }));
    const body = (i: number) => JSON.parse(String(fetchFn.mock.calls[i]![1]!.body));
    return { config: { phoneNumberId: '123', accessToken: 'T', graphApiVersion: 'v21.0', fetch: fetchFn }, body };
  };

  it('hasta 3 opciones van como botones; más, como lista; y corta los títulos al largo de WhatsApp', async () => {
    const { config, body } = setup();
    await sendWhatsAppInteractive(config, '584141112233', { body: '¿Para qué espacio es?', options: [{ id: 'a', title: 'Baño' }, { id: 'b', title: 'Cocina' }] });
    expect(body(0).interactive).toEqual({
      type: 'button',
      body: { text: '¿Para qué espacio es?' },
      action: { buttons: [{ type: 'reply', reply: { id: 'a', title: 'Baño' } }, { type: 'reply', reply: { id: 'b', title: 'Cocina' } }] },
    });
    const many = ['Baño', 'Cocina', 'Sala', 'Terraza', 'Un título muy largo para una fila'].map((title, i) => ({ id: `o${i}`, title }));
    await sendWhatsAppInteractive(config, '584141112233', { body: '¿Para qué espacio es?', options: many });
    expect(body(1).interactive).toMatchObject({ type: 'list', action: { button: 'Ver opciones', sections: [{ rows: expect.any(Array) }] } });
    expect(body(1).interactive.action.sections[0].rows.at(-1).title).toHaveLength(24);
    await expect(sendWhatsAppInteractive(config, '584141112233', { body: 'x', options: [] })).rejects.toThrow('Entre 1 y 10');
  });

  it('la plantilla con foto arriba manda la foto como parámetro del encabezado', async () => {
    const { config, body } = setup();
    await sendWhatsAppTemplate(config, '584141112233', { name: 'promo_foto', language: 'es', bodyParams: ['Ana'], headerImageId: 'MEDIA-1' });
    expect(body(0).template.components).toEqual([
      { type: 'header', parameters: [{ type: 'image', image: { id: 'MEDIA-1' } }] },
      { type: 'body', parameters: [{ type: 'text', text: 'Ana' }] },
    ]);
  });
});

describe('crear plantillas', () => {
  it('sube la foto de ejemplo con la subida reanudable y crea la plantilla con sus ejemplos', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = String(input);
      calls.push({ url, init: init! });
      if (url.includes('/uploads')) return new Response(JSON.stringify({ id: 'upload:ABC' }), { status: 200 });
      if (url.includes('upload:ABC')) return new Response(JSON.stringify({ h: '4::HANDLE' }), { status: 200 });
      return new Response(JSON.stringify({ id: '777', status: 'PENDING', category: 'MARKETING' }), { status: 200 });
    });
    const graph = { graphApiVersion: 'v21.0', fetch: fetchFn };
    const handle = await uploadTemplateSample(graph, 'TOKEN', '1234', Buffer.from([1, 2, 3]), 'image/jpeg', 'oferta.jpg');
    expect(handle).toBe('4::HANDLE');
    expect(calls[0]!.url).toBe('https://graph.facebook.com/v21.0/1234/uploads?file_name=oferta.jpg&file_length=3&file_type=image%2Fjpeg');
    expect(calls[1]!.url).toBe('https://graph.facebook.com/v21.0/upload:ABC');
    expect(calls[1]!.init.headers).toMatchObject({ Authorization: 'OAuth TOKEN', file_offset: '0' });

    const created = await createWhatsAppTemplate(graph, 'TOKEN', '5555', {
      name: 'oferta_julio',
      language: 'es',
      category: 'MARKETING',
      header: { type: 'image', handle },
      body: 'Hola {{1}}, tenemos ofertas en porcelanato.',
      examples: ['Ana'],
      footer: 'Inversiones Mora Mora',
      buttons: ['Me interesa'],
    });
    expect(created).toEqual({ id: '777', status: 'PENDING', category: 'MARKETING' });
    expect(calls[2]!.url).toBe('https://graph.facebook.com/v21.0/5555/message_templates');
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({
      name: 'oferta_julio',
      language: 'es',
      category: 'MARKETING',
      components: [
        { type: 'HEADER', format: 'IMAGE', example: { header_handle: ['4::HANDLE'] } },
        { type: 'BODY', text: 'Hola {{1}}, tenemos ofertas en porcelanato.', example: { body_text: [['Ana']] } },
        { type: 'FOOTER', text: 'Inversiones Mora Mora' },
        { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Me interesa' }] },
      ],
    });
    await expect(createWhatsAppTemplate(graph, 'TOKEN', '5555', { name: 'Con Mayúsculas', language: 'es', category: 'UTILITY', body: 'x', examples: [] })).rejects.toThrow('minúsculas');
  });

  it('muestra el mensaje de Meta cuando rechaza la plantilla', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ error: { message: 'Invalid parameter', error_user_msg: 'Ya existe una plantilla con ese nombre' } }), { status: 400 }));
    await expect(createWhatsAppTemplate({ graphApiVersion: 'v21.0', fetch: fetchFn }, 'T', '5555', { name: 'x', language: 'es', category: 'UTILITY', body: 'Hola', examples: [] })).rejects.toThrow(
      'Ya existe una plantilla con ese nombre',
    );
  });
});

describe('exchangeSignupCode', () => {
  const graph = (body: unknown) => ({
    graphApiVersion: 'v21.0',
    fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body), { status: 200 })),
  });

  it('no pone vencimiento si Meta no lo manda (el token de negocio no vence por defecto)', async () => {
    expect(await exchangeSignupCode(graph({ access_token: 'T1' }), { appId: 'a', appSecret: 's', code: 'c' })).toEqual({ accessToken: 'T1', expiresAt: null });
  });

  it('calcula el vencimiento cuando la configuración pidió 60 días', async () => {
    const now = new Date('2026-11-27T00:00:00Z');
    const res = await exchangeSignupCode(graph({ access_token: 'T2', expires_in: 60 * 86400 }), { appId: 'a', appSecret: 's', code: 'c', now });
    expect(res.expiresAt?.toISOString()).toBe('2027-01-26T00:00:00.000Z');
  });
});
