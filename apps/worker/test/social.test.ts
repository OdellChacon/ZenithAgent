import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { encryptCredentials, type ParsedEvent } from '@zenith/core';
import { parseMetaMessagingWebhook } from '@zenith/channel-meta';
import { parseTikTokWebhook } from '@zenith/channel-tiktok';
import { insertWebhookEvent, type Pool } from '@zenith/db';
import { processInboundEvent } from '../src/inbound.js';
import { processOutboundMessage } from '../src/outbound.js';
import { autoReplyComment } from '../src/comments.js';
import { renewTikTokTokens } from '../src/tiktok-tokens.js';
import { hasDb, seedTenant, setupDb } from '../../../packages/db/test/helpers.js';

const masterKey = randomBytes(32);
const HOUR = 3_600_000;

/**
 * Messenger, Instagram y TikTok de punta a punta en el worker: "visto", de dónde llega el
 * cliente, comentarios de la página de Facebook (privado y en público), carrusel y las reglas de
 * TikTok (10 mensajes por cada mensaje del cliente, renovación del acceso).
 */
describe.skipIf(!hasDb)('redes sociales: visto, origen, comentarios, carrusel y TikTok', () => {
  let owner: pg.Pool;
  let app: Pool;
  let t: Awaited<ReturnType<typeof seedTenant>>;
  let messengerId: string;
  let instagramId: string;
  let tiktokId: string;
  const pageId = `${Date.now()}1`;
  const igId = `1784${Date.now()}`;
  const businessId = `tt-biz-${randomUUID().slice(0, 8)}`;
  let seq = 0;

  beforeAll(async () => {
    ({ owner, app } = await setupDb());
    t = await seedTenant(owner, 'social');
    const add = async (channel: string, external: string, creds: object) => {
      const id = (
        await owner.query<{ id: string }>(`INSERT INTO channel_accounts (tenant_id, channel, external_account_id, display_name) VALUES ($1, $2, $3, 'Tienda') RETURNING id`, [
          t.tenantId,
          channel,
          external,
        ])
      ).rows[0]!.id;
      await owner.query('UPDATE channel_accounts SET credentials_enc = $2 WHERE id = $1', [id, encryptCredentials(JSON.stringify(creds), masterKey, id)]);
      return id;
    };
    messengerId = await add('messenger', pageId, { accessToken: 'PAGE-TOKEN', pageId });
    instagramId = await add('instagram', igId, { accessToken: 'PAGE-TOKEN', pageId });
    tiktokId = await add('tiktok', businessId, {
      accessToken: 'tt-access-1',
      refreshToken: 'tt-refresh-1',
      accessExpiresAt: new Date(Date.now() + HOUR).toISOString(),
      refreshExpiresAt: new Date(Date.now() + 300 * 24 * HOUR).toISOString(),
    });
  });

  afterAll(async () => {
    if (t) {
      await owner.query('DELETE FROM webhook_events WHERE channel_external_account_id = ANY($1)', [[pageId, igId, businessId]]);
      await owner.query('DELETE FROM tenants WHERE id = $1', [t.tenantId]);
    }
    await owner?.end();
    await app?.end();
  });

  async function ingest(events: ParsedEvent[], payload: unknown) {
    const ids: string[] = [];
    for (const e of events) {
      const id = await insertWebhookEvent(app, e, payload);
      if (id) ids.push(id);
    }
    return ids;
  }
  const meta = (object: 'page' | 'instagram', messaging: unknown[]) => {
    const payload = { object, entry: [{ id: object === 'page' ? pageId : igId, time: Date.now(), messaging }] };
    return ingest(parseMetaMessagingWebhook(payload), payload);
  };
  const tiktok = (event: string, content: Record<string, unknown>) => {
    const payload = { client_key: 'app', event, create_time: Math.floor(Date.now() / 1000), user_openid: businessId, content: JSON.stringify(content) };
    return ingest(parseTikTokWebhook(payload), payload);
  };

  async function sentOutbound(conversationId: string, externalId: string, at: Date) {
    const message = (
      await owner.query<{ id: string }>(`INSERT INTO messages (tenant_id, conversation_id, direction, author, type, body, external_message_id) VALUES ($1, $2, 'out', 'bot', 'text', 'Hola', $3) RETURNING id`, [
        t.tenantId,
        conversationId,
        externalId,
      ])
    ).rows[0]!.id;
    return (
      await owner.query<{ id: string }>(
        `INSERT INTO outbound_messages (tenant_id, conversation_id, message_id, idempotency_key, channel, payload, status, external_message_id, updated_at)
         VALUES ($1, $2, $3, $4, 'messenger', '{}', 'delivered', $5, $6) RETURNING id`,
        [t.tenantId, conversationId, message, randomUUID(), externalId, at],
      )
    ).rows[0]!.id;
  }
  const status = async (id: string) => (await owner.query<{ status: string }>('SELECT status FROM outbound_messages WHERE id = $1', [id])).rows[0]!.status;

  it('Messenger: el "visto" marca leído todo lo enviado hasta ese momento, y no lo posterior', async () => {
    const psid = `${Date.now()}11`;
    const [hi] = await meta('page', [{ sender: { id: psid }, recipient: { id: pageId }, timestamp: Date.now(), message: { mid: `m_hi${++seq}`, text: 'Hola' } }]);
    const m = await processInboundEvent(app, hi!);
    if (m.result !== 'message') throw new Error('se esperaba un mensaje');
    const watermark = Date.now() - 60_000;
    const before = await sentOutbound(m.conversationId, `m_b${++seq}`, new Date(watermark - 30_000));
    const after = await sentOutbound(m.conversationId, `m_a${++seq}`, new Date(watermark + 30_000));
    const [read] = await meta('page', [{ sender: { id: psid }, recipient: { id: pageId }, timestamp: Date.now(), read: { watermark } }]);
    expect(await processInboundEvent(app, read!)).toEqual({ result: 'status', tenantId: t.tenantId, updated: 1, conversationId: m.conversationId });
    expect(await status(before)).toBe('read');
    expect(await status(after)).toBe('delivered');
  });

  it('Instagram: el "visto" trae el último mensaje visto y marca ese y los anteriores', async () => {
    const igsid = `${Date.now()}12`;
    const [hi] = await meta('instagram', [{ sender: { id: igsid }, recipient: { id: igId }, timestamp: Date.now(), message: { mid: `m_ih${++seq}`, text: 'Hola' } }]);
    const m = await processInboundEvent(app, hi!);
    if (m.result !== 'message') throw new Error('se esperaba un mensaje');
    const first = await sentOutbound(m.conversationId, `m_1${++seq}`, new Date(Date.now() - 120_000));
    const seenMid = `m_2${++seq}`;
    const second = await sentOutbound(m.conversationId, seenMid, new Date(Date.now() - 60_000));
    const later = await sentOutbound(m.conversationId, `m_3${++seq}`, new Date(Date.now() + 60_000));
    const [read] = await meta('instagram', [{ sender: { id: igsid }, recipient: { id: igId }, timestamp: Date.now(), read: { mid: seenMid } }]);
    expect(await processInboundEvent(app, read!)).toMatchObject({ result: 'status', updated: 2 });
    expect([await status(first), await status(second), await status(later)]).toEqual(['read', 'read', 'delivered']);
  });

  it('origen: el primer mensaje desde un anuncio queda en la conversación; un enlace de quien ya escribió, en la siguiente', async () => {
    const psid = `${Date.now()}13`;
    const [ad] = await meta('page', [
      {
        sender: { id: psid },
        recipient: { id: pageId },
        timestamp: Date.now(),
        message: { mid: `m_ad${++seq}`, text: 'Hola, vi el anuncio', referral: { ref: 'oferta', ad_id: '6045', source: 'ADS', type: 'OPEN_THREAD', ads_context_data: { ad_title: 'Porcelanato en oferta' } } },
      },
    ]);
    const m = await processInboundEvent(app, ad!);
    if (m.result !== 'message') throw new Error('se esperaba un mensaje');
    expect((await owner.query('SELECT referral FROM conversations WHERE id = $1', [m.conversationId])).rows[0].referral).toEqual({
      source: 'ad',
      ref: 'oferta',
      adId: '6045',
      adTitle: 'Porcelanato en oferta',
      raw: 'ADS',
    });

    // Se cierra la conversación; el cliente vuelve por un enlace m.me (llega el aviso suelto) y escribe.
    await owner.query(`UPDATE conversations SET status = 'closed' WHERE id = $1`, [m.conversationId]);
    const [link] = await meta('page', [{ sender: { id: psid }, recipient: { id: pageId }, timestamp: Date.now(), referral: { ref: 'volante', source: 'SHORTLINK', type: 'OPEN_THREAD' } }]);
    expect(await processInboundEvent(app, link!)).toEqual({ result: 'referral', tenantId: t.tenantId, conversationId: null });
    const [again] = await meta('page', [{ sender: { id: psid }, recipient: { id: pageId }, timestamp: Date.now(), message: { mid: `m_ag${++seq}`, text: 'Hola de nuevo' } }]);
    const n = await processInboundEvent(app, again!);
    if (n.result !== 'message') throw new Error('se esperaba un mensaje');
    expect(n.conversationId).not.toBe(m.conversationId);
    expect((await owner.query('SELECT referral FROM conversations WHERE id = $1', [n.conversationId])).rows[0].referral).toMatchObject({ source: 'link', ref: 'volante' });
  });

  it('Facebook: guarda el comentario de la página y el bot contesta por privado y en público', async () => {
    const commentId = `${pageId}_${Date.now()}`;
    const payload = {
      object: 'page',
      entry: [
        {
          id: pageId,
          time: Math.floor(Date.now() / 1000),
          changes: [
            {
              field: 'feed',
              value: { item: 'comment', verb: 'add', comment_id: commentId, post_id: `${pageId}_9`, parent_id: `${pageId}_9`, message: '¿Tienen en 60x60?', from: { id: '5551', name: 'Laura Gómez' }, created_time: Math.floor(Date.now() / 1000) },
            },
          ],
        },
      ],
    };
    const [id] = await ingest(parseMetaMessagingWebhook(payload), payload);
    const out = await processInboundEvent(app, id!);
    if (out.result !== 'comment' || !out.commentId) throw new Error('se esperaba un comentario');
    expect((await owner.query('SELECT author_name, media_type, channel_account_id FROM social_comments WHERE id = $1', [out.commentId])).rows[0]).toEqual({
      author_name: 'Laura Gómez',
      media_type: 'FB_POST',
      channel_account_id: messengerId,
    });

    await owner.query(
      `INSERT INTO comment_settings (tenant_id, auto_reply, reply_text, public_reply, public_reply_text) VALUES ($1, true, 'Te escribimos por privado', true, '¡Gracias! Te escribimos por mensaje')
       ON CONFLICT (tenant_id) DO UPDATE SET auto_reply = true, public_reply = true`,
      [t.tenantId],
    );
    const calls: { url: string; body: unknown }[] = [];
    const graph = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      calls.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return String(input).endsWith('/messages')
        ? new Response(JSON.stringify({ recipient_id: '5551', message_id: 'm_fbpriv' }))
        : new Response(JSON.stringify({ id: `${commentId}_r1` }));
    });
    const r = await autoReplyComment({ pool: app, masterKey, graphApiVersion: 'v27.0', fetch: graph }, t.tenantId, out.commentId);
    expect(r).toEqual({ result: 'replied', conversationId: expect.any(String), publicReply: 'sent' });
    expect(calls).toEqual([
      { url: `https://graph.facebook.com/v27.0/${pageId}/messages`, body: { recipient: { comment_id: commentId }, message: { text: 'Te escribimos por privado' } } },
      { url: `https://graph.facebook.com/v27.0/${commentId}/comments`, body: { message: '¡Gracias! Te escribimos por mensaje' } },
    ]);
    const row = (await owner.query('SELECT status, public_reply_text, public_reply_id FROM social_comments WHERE id = $1', [out.commentId])).rows[0];
    expect(row).toEqual({ status: 'replied', public_reply_text: '¡Gracias! Te escribimos por mensaje', public_reply_id: `${commentId}_r1` });
    // El cliente quedó como contacto de Messenger con su nombre.
    const contact = (await owner.query(`SELECT ct.name FROM contact_identities ci JOIN contacts ct ON ct.id = ci.contact_id WHERE ci.channel = 'messenger' AND ci.external_user_id = '5551' AND ci.tenant_id = $1`, [t.tenantId])).rows[0];
    expect(contact).toEqual({ name: 'Laura Gómez' });
  });

  /** Conversación con envío pendiente (como en outbound.test). */
  async function pending(accountId: string, channel: string, recipient: string, payload: Record<string, unknown>, hoursAgo = 1) {
    const contact = (await owner.query<{ id: string }>('INSERT INTO contacts (tenant_id, name) VALUES ($1, $2) RETURNING id', [t.tenantId, 'Cliente'])).rows[0]!.id;
    await owner.query('INSERT INTO contact_identities (tenant_id, contact_id, channel, external_user_id) VALUES ($1, $2, $3, $4)', [t.tenantId, contact, channel, recipient]);
    const conv = (
      await owner.query<{ id: string }>(`INSERT INTO conversations (tenant_id, contact_id, channel_account_id, last_inbound_at) VALUES ($1, $2, $3, $4) RETURNING id`, [
        t.tenantId,
        contact,
        accountId,
        new Date(Date.now() - hoursAgo * HOUR),
      ])
    ).rows[0]!.id;
    const message = (
      await owner.query<{ id: string }>(`INSERT INTO messages (tenant_id, conversation_id, direction, author, type) VALUES ($1, $2, 'out', 'bot', 'text') RETURNING id`, [t.tenantId, conv])
    ).rows[0]!.id;
    const out = (
      await owner.query<{ id: string }>(
        `INSERT INTO outbound_messages (tenant_id, conversation_id, message_id, idempotency_key, channel, payload) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [t.tenantId, conv, message, randomUUID(), channel, JSON.stringify({ to: recipient, ...payload })],
      )
    ).rows[0]!.id;
    return { conv, message, out };
  }

  it('carrusel: Messenger recibe las tarjetas con la foto por url firmada y los botones con su texto', async () => {
    const image = randomUUID();
    const p = await pending(messengerId, 'messenger', '24680000001', {
      kind: 'carousel',
      author: 'bot',
      items: [
        { productImageId: image, title: 'Porcelanato Roble', subtitle: '60x60 · Pisos', buttons: [{ title: 'Me interesa', text: 'Me interesa: Porcelanato Roble' }] },
        { productImageId: image, title: 'Cerámica Gris', buttons: [{ title: 'Me interesa', text: 'Me interesa: Cerámica Gris' }] },
      ],
    });
    const bodies: unknown[] = [];
    const graph = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ message_id: 'm_carrusel' }));
    });
    const out = await processOutboundMessage(
      { pool: app, masterKey, graphApiVersion: 'v27.0', fetch: graph, productImageUrl: (tenant, img) => `https://bot.test/media/p/${tenant}/${img}/1/x.jpg` },
      { tenantId: t.tenantId, outboundMessageId: p.out },
    );
    expect(out).toEqual({ result: 'sent', externalMessageId: 'm_carrusel' });
    expect(bodies[0]).toEqual({
      recipient: { id: '24680000001' },
      messaging_type: 'RESPONSE',
      message: {
        attachment: {
          type: 'template',
          payload: {
            template_type: 'generic',
            elements: [
              {
                title: 'Porcelanato Roble',
                subtitle: '60x60 · Pisos',
                image_url: `https://bot.test/media/p/${t.tenantId}/${image}/1/x.jpg`,
                buttons: [{ type: 'postback', title: 'Me interesa', payload: 'msg:Me interesa: Porcelanato Roble' }],
              },
              {
                title: 'Cerámica Gris',
                image_url: `https://bot.test/media/p/${t.tenantId}/${image}/1/x.jpg`,
                buttons: [{ type: 'postback', title: 'Me interesa', payload: 'msg:Me interesa: Cerámica Gris' }],
              },
            ],
          },
        },
      },
    });
  });

  it('TikTok: guarda el mensaje del cliente con su conversación, y el "visto" marca lo enviado', async () => {
    const convId = `tt-conv-${++seq}${Date.now()}`;
    const [hi] = await tiktok('im_receive_msg', {
      from: 'laura.g',
      to: 'tienda',
      unique_identifier: `tt-user-${seq}`,
      from_user: { id: `tt-user-${seq}`, role: 'personal_account' },
      conversation_id: convId,
      message_id: `tt-m-${seq}`,
      timestamp: Date.now(),
      type: 'text',
      text: { body: 'Hola, ¿tienen grifería?' },
      message_tag: { source: 'APP' },
    });
    const m = await processInboundEvent(app, hi!);
    if (m.result !== 'message') throw new Error('se esperaba un mensaje');
    const ident = (await owner.query('SELECT external_user_id, platform_user_id, profile FROM contact_identities ci JOIN conversations c ON c.contact_id = ci.contact_id WHERE c.id = $1', [m.conversationId])).rows[0];
    expect(ident).toEqual({ external_user_id: convId, platform_user_id: `tt-user-${seq}`, profile: { name: '@laura.g', username: 'laura.g' } });
    const conv = (await owner.query('SELECT last_inbound_at, window_expires_at FROM conversations WHERE id = $1', [m.conversationId])).rows[0];
    expect(new Date(conv.window_expires_at).getTime() - new Date(conv.last_inbound_at).getTime()).toBe(48 * HOUR);

    const sent = await sentOutbound(m.conversationId, `tt-out-${seq}`, new Date(Date.now() - 1000));
    const [read] = await tiktok('im_mark_read_msg', {
      from: 'laura.g',
      unique_identifier: `tt-user-${seq}`,
      from_user: { id: `tt-user-${seq}`, role: 'personal_account' },
      conversation_id: convId,
      timestamp: Date.now(),
      read: { last_read_timestamp: Date.now() },
    });
    expect(await processInboundEvent(app, read!)).toMatchObject({ result: 'status', updated: 1 });
    expect(await status(sent)).toBe('read');
  });

  it('TikTok: manda por la API de TikTok y frena al llegar a 10 mensajes por cada mensaje del cliente', async () => {
    const convId = `tt-conv-out-${Date.now()}`;
    const calls: { url: string; headers: Record<string, string>; body: unknown }[] = [];
    const api = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      calls.push({ url: String(input), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ code: 0, message: 'OK', data: { message: { message_id: `tt-sent-${calls.length}` } } }));
    });
    const deps = { pool: app, masterKey, graphApiVersion: 'v27.0', fetch: api };
    const p = await pending(tiktokId, 'tiktok', convId, { kind: 'options', text: '¿Para qué espacio es?', options: ['Baño', 'Cocina', 'Sala', 'Patio'], author: 'bot' });
    expect(await processOutboundMessage(deps, { tenantId: t.tenantId, outboundMessageId: p.out })).toEqual({ result: 'sent', externalMessageId: 'tt-sent-1' });
    expect(calls[0]).toEqual({
      url: 'https://business-api.tiktok.com/open_api/v1.3/business/message/send/',
      headers: { 'Access-Token': 'tt-access-1', 'Content-Type': 'application/json' },
      body: {
        business_id: businessId,
        recipient_type: 'CONVERSATION',
        recipient: convId,
        message_type: 'TEMPLATE',
        template: {
          type: 'QA_BUTTON_CARD',
          title: '¿Para qué espacio es?',
          // TikTok: hasta 3 botones.
          buttons: [
            { type: 'REPLY', title: 'Baño', id: 'opcion-1' },
            { type: 'REPLY', title: 'Cocina', id: 'opcion-2' },
            { type: 'REPLY', title: 'Sala', id: 'opcion-3' },
          ],
        },
      },
    });

    // Ya salieron 10 desde el último mensaje del cliente: el siguiente no se manda.
    for (let i = 0; i < 9; i++) await sentOutbound(p.conv, `tt-prev-${i}-${Date.now()}`, new Date());
    const blocked = await owner.query<{ id: string }>(
      `INSERT INTO outbound_messages (tenant_id, conversation_id, idempotency_key, channel, payload) VALUES ($1, $2, $3, 'tiktok', $4) RETURNING id`,
      [t.tenantId, p.conv, randomUUID(), JSON.stringify({ kind: 'text', text: 'Otro', to: convId, author: 'bot' })],
    );
    expect(await processOutboundMessage(deps, { tenantId: t.tenantId, outboundMessageId: blocked.rows[0]!.id })).toEqual({ result: 'blocked_window' });
    expect(calls).toHaveLength(1);
  });

  it('TikTok: pasadas 48 h desde el último mensaje del cliente, no se manda nada', async () => {
    const p = await pending(tiktokId, 'tiktok', `tt-conv-old-${Date.now()}`, { kind: 'text', text: 'Hola', author: 'agent' }, 49);
    const api = vi.fn<typeof fetch>();
    expect(await processOutboundMessage({ pool: app, masterKey, graphApiVersion: 'v27.0', fetch: api }, { tenantId: t.tenantId, outboundMessageId: p.out })).toEqual({ result: 'blocked_window' });
    expect(api).not.toHaveBeenCalled();
  });

  it('TikTok: renueva el acceso antes de que venza; si TikTok lo rechaza, marca la cuenta', async () => {
    const api = vi.fn<typeof fetch>().mockImplementation(async () =>
      new Response(JSON.stringify({ code: 0, message: 'OK', data: { access_token: 'tt-access-2', refresh_token: 'tt-refresh-2', open_id: businessId, expires_in: 86400, refresh_token_expires_in: 31536000 } })),
    );
    const findings = await renewTikTokTokens({ pool: app, masterKey, app: { appId: 'APP', appSecret: 'SECRET', fetch: api } });
    expect(findings).toContainEqual({ tenantId: t.tenantId, channelAccountId: tiktokId, state: 'renewed' });
    expect(JSON.parse(String(api.mock.calls[0]![1]!.body))).toEqual({ client_id: 'APP', client_secret: 'SECRET', grant_type: 'refresh_token', refresh_token: 'tt-refresh-1' });
    const row = (await owner.query('SELECT token_expires_at FROM channel_accounts WHERE id = $1', [tiktokId])).rows[0];
    expect(new Date(row.token_expires_at).getTime()).toBeGreaterThan(Date.now() + 23 * HOUR);
    // Recién renovado: no se vuelve a pedir.
    expect(await renewTikTokTokens({ pool: app, masterKey, app: { appId: 'APP', appSecret: 'SECRET', fetch: api } })).toEqual([]);

    await owner.query('UPDATE channel_accounts SET token_expires_at = now() WHERE id = $1', [tiktokId]);
    const rejected = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ code: 40105, message: 'Invalid refresh token' })));
    expect(await renewTikTokTokens({ pool: app, masterKey, app: { appId: 'APP', appSecret: 'SECRET', fetch: rejected } })).toEqual([
      { tenantId: t.tenantId, channelAccountId: tiktokId, state: 'invalid' },
    ]);
    expect((await owner.query('SELECT credentials_invalid_at IS NOT NULL AS invalid FROM channel_accounts WHERE id = $1', [tiktokId])).rows[0]).toEqual({ invalid: true });
  });
});
