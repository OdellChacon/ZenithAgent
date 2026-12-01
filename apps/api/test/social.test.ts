import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { decryptCredentials, encryptCredentials, hashPassword } from '@zenith/core';
import type { Pool } from '@zenith/db';
import { buildApi } from '../src/server.js';
import { hasDb, seedTenant, setupDb } from '../../../packages/db/test/helpers.js';

/**
 * Panel: comentarios de Facebook con respuesta pública y ocultar, bienvenida de Messenger, de
 * dónde llegan los clientes, carrusel en la conversación y conexión de TikTok.
 */
describe.skipIf(!hasDb)('API: redes sociales y TikTok', () => {
  let owner: pg.Pool;
  let pool: Pool;
  let t: Awaited<ReturnType<typeof seedTenant>>;
  let app: ReturnType<typeof buildApi>;
  const run = randomUUID().slice(0, 8);
  const PASSWORD = 'clave-de-prueba-123';
  const users: Record<'ana' | 'admin', { id: string; email: string }> = {} as never;
  const masterKey = randomBytes(32);
  const pageId = `${Date.now()}3`;
  let messengerId: string;
  const calls: string[] = [];
  const businessId = `tt-biz-${run}`;

  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? 'GET'} ${url.hostname}${url.pathname}${url.search}${init?.body && typeof init.body === 'string' ? ` ${init.body}` : ''}`);
    if (url.pathname.endsWith('/me/messenger_profile')) {
      return init?.method === 'GET' || !init?.method
        ? json({ data: [{ get_started: { payload: 'EMPEZAR' }, greeting: [{ locale: 'default', text: 'Hola' }] }] })
        : json({ result: 'success' });
    }
    if (url.pathname.endsWith('/comments') || url.pathname.endsWith('/replies')) return json({ id: 'respuesta-1' });
    if (url.pathname.endsWith('/tt_user/oauth2/token/')) {
      const body = JSON.parse(String(init?.body)) as { auth_code: string };
      return body.auth_code === 'codigo-bueno'
        ? json({ code: 0, message: 'OK', data: { access_token: 'tt-a', refresh_token: 'tt-r', open_id: businessId, scope: 'message.list.read,message.list.send,message.list.manage', expires_in: 86400, refresh_token_expires_in: 31536000 } })
        : json({ code: 40002, message: 'Parameter error' });
    }
    return json({ success: true });
  };

  const headers = (cookie?: string) => ({ ...(cookie ? { cookie } : {}), 'x-zenith-csrf': '1' });
  async function login(email: string) {
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: headers(), payload: { email, password: PASSWORD } });
    const set = res.headers['set-cookie'];
    return ((Array.isArray(set) ? set[0] : set) ?? '').split(';')[0]!;
  }

  beforeAll(async () => {
    ({ owner, app: pool } = await setupDb());
    t = await seedTenant(owner, 'social-api');
    const hash = await hashPassword(PASSWORD);
    for (const [key, role] of [
      ['ana', 'agent'],
      ['admin', 'admin'],
    ] as const) {
      const email = `${key}-social-${run}@prueba.test`;
      const u = await owner.query<{ id: string }>('INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id', [email, key, hash]);
      await owner.query('INSERT INTO memberships (user_id, tenant_id, role) VALUES ($1, $2, $3)', [u.rows[0]!.id, t.tenantId, role]);
      users[key] = { id: u.rows[0]!.id, email };
    }
    messengerId = (
      await owner.query<{ id: string }>(`INSERT INTO channel_accounts (tenant_id, channel, external_account_id, display_name) VALUES ($1, 'messenger', $2, 'Mora Mora') RETURNING id`, [
        t.tenantId,
        pageId,
      ])
    ).rows[0]!.id;
    await owner.query('UPDATE channel_accounts SET credentials_enc = $2 WHERE id = $1', [messengerId, encryptCredentials(JSON.stringify({ accessToken: 'PAGE-TOKEN', pageId }), masterKey, messengerId)]);
    app = buildApi({
      pool,
      secureCookies: false,
      enqueueOutbound: async () => undefined,
      publish: async () => undefined,
      subscribe: async () => async () => undefined,
      graph: { graphApiVersion: 'v27.0', graphBaseUrl: 'https://graph.prueba.test', masterKey, fetch: fakeFetch },
      tiktok: { appId: 'TT-APP', appSecret: 'TT-SECRET', authUrl: 'https://www.tiktok.com/v2/auth/authorize?client_key=TT-APP', redirectUri: 'https://panel.test/tiktok/conectar', apiBaseUrl: 'https://tiktok.prueba.test', masterKey, fetch: fakeFetch },
    });
  });

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM users WHERE id = ANY($1)', [Object.values(users).map((u) => u.id)]);
      if (t) await owner.query('DELETE FROM tenants WHERE id = $1', [t.tenantId]);
      await owner.end();
    }
    await pool?.end();
  });

  async function fbComment(text = '¿Tienen 60x60?') {
    return (
      await owner.query<{ id: string }>(
        `INSERT INTO social_comments (tenant_id, channel_account_id, external_comment_id, media_type, author_id, author_name, text, commented_at)
         VALUES ($1, $2, $3, 'FB_POST', '5551', 'Laura Gómez', $4, now()) RETURNING id`,
        [t.tenantId, messengerId, `${pageId}_${randomUUID().slice(0, 6)}`, text],
      )
    ).rows[0]!.id;
  }

  it('comentarios por canal, respuesta pública (una vez) y ocultar (solo administrador)', async () => {
    const id = await fbComment();
    const ana = await login(users.ana.email);
    const admin = await login(users.admin.email);
    const list = await app.inject({ method: 'GET', url: '/api/v1/comments?channel=messenger', headers: headers(ana) });
    expect(list.json().items.find((c: { id: string }) => c.id === id)).toMatchObject({
      channel: 'messenger',
      authorName: 'Laura Gómez',
      canReply: true,
      canReplyPublic: true,
      canHide: true,
      hidden: false,
    });
    expect((await app.inject({ method: 'GET', url: '/api/v1/comments?channel=instagram', headers: headers(ana) })).json().items.map((c: { id: string }) => c.id)).not.toContain(id);
    expect((await app.inject({ method: 'GET', url: '/api/v1/comments?channel=otro', headers: headers(ana) })).statusCode).toBe(400);

    calls.length = 0;
    const pub = await app.inject({ method: 'POST', url: `/api/v1/comments/${id}/public-reply`, headers: headers(ana), payload: { text: '¡Sí! Te escribimos por privado' } });
    expect(pub.statusCode).toBe(200);
    expect(calls[0]).toMatch(/\/comments \{"message":"¡Sí! Te escribimos por privado"\}$/);
    expect((await app.inject({ method: 'POST', url: `/api/v1/comments/${id}/public-reply`, headers: headers(ana), payload: { text: 'Otra' } })).statusCode).toBe(409);

    expect((await app.inject({ method: 'POST', url: `/api/v1/comments/${id}/hide`, headers: headers(ana), payload: { hidden: true } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/v1/comments/${id}/hide`, headers: headers(admin), payload: { hidden: true } })).statusCode).toBe(200);
    expect(calls.at(-1)).toMatch(/\{"is_hidden":true\}$/);
    const row = (await owner.query('SELECT hidden, status, public_reply_text, public_reply_id FROM social_comments WHERE id = $1', [id])).rows[0];
    expect(row).toEqual({ hidden: true, status: 'ignored', public_reply_text: '¡Sí! Te escribimos por privado', public_reply_id: 'respuesta-1' });
  });

  it('la respuesta pública automática se guarda junto a la privada', async () => {
    const admin = await login(users.admin.email);
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/comments/settings',
      headers: headers(admin),
      payload: { autoReply: true, replyText: 'Te escribimos', publicReply: true, publicReplyText: '¡Gracias por comentar!' },
    });
    expect(res.statusCode).toBe(200);
    const s = (await app.inject({ method: 'GET', url: '/api/v1/comments', headers: headers(admin) })).json().settings;
    expect(s).toEqual({ autoReply: true, replyText: 'Te escribimos', publicReply: true, publicReplyText: '¡Gracias por comentar!' });
    expect((await app.inject({ method: 'PUT', url: '/api/v1/comments/settings', headers: headers(admin), payload: { autoReply: true, replyText: 'x', publicReply: true, publicReplyText: ' ' } })).statusCode).toBe(400);
  });

  it('bienvenida de Messenger: se lee, se guarda (solo administrador) y se validan los límites', async () => {
    const ana = await login(users.ana.email);
    const admin = await login(users.admin.email);
    const got = await app.inject({ method: 'GET', url: `/api/v1/channels/${messengerId}/welcome`, headers: headers(ana) });
    expect(got.json()).toMatchObject({ getStarted: true, greeting: 'Hola', menu: [], limits: { greetingMax: 160, menuMax: 5, menuTitleMax: 30 } });
    const body = { getStarted: true, greeting: '¡Hola {{user_first_name}}!', menu: ['Ver catálogo', 'Hablar con un asesor'] };
    expect((await app.inject({ method: 'PUT', url: `/api/v1/channels/${messengerId}/welcome`, headers: headers(ana), payload: body })).statusCode).toBe(403);
    calls.length = 0;
    expect((await app.inject({ method: 'PUT', url: `/api/v1/channels/${messengerId}/welcome`, headers: headers(admin), payload: body })).statusCode).toBe(200);
    expect(calls.some((c) => c.startsWith('POST graph.prueba.test/v27.0/me/messenger_profile') && c.includes('"persistent_menu"'))).toBe(true);
    const tooMany = { ...body, menu: ['1', '2', '3', '4', '5', '6'] };
    expect((await app.inject({ method: 'PUT', url: `/api/v1/channels/${messengerId}/welcome`, headers: headers(admin), payload: tooMany })).statusCode).toBe(400);
    const repeated = { ...body, menu: ['Catálogo', 'catálogo'] };
    expect((await app.inject({ method: 'PUT', url: `/api/v1/channels/${messengerId}/welcome`, headers: headers(admin), payload: repeated })).json().error.message).toContain('iguales');
  });

  it('de dónde llegan los clientes: resumen por canal y origen en la conversación, con el carrusel', async () => {
    const contact = (await owner.query<{ id: string }>(`INSERT INTO contacts (tenant_id, name) VALUES ($1, 'Ana') RETURNING id`, [t.tenantId])).rows[0]!.id;
    await owner.query(`INSERT INTO contact_identities (tenant_id, contact_id, channel, external_user_id) VALUES ($1, $2, 'messenger', '990001')`, [t.tenantId, contact]);
    const conv = (
      await owner.query<{ id: string }>(`INSERT INTO conversations (tenant_id, contact_id, channel_account_id, referral, last_inbound_at) VALUES ($1, $2, $3, $4, now()) RETURNING id`, [
        t.tenantId,
        contact,
        messengerId,
        JSON.stringify({ source: 'ad', adId: '6045', adTitle: 'Porcelanato en oferta', ref: 'oferta' }),
      ])
    ).rows[0]!.id;
    const img = randomUUID();
    await owner.query(`INSERT INTO messages (tenant_id, conversation_id, direction, author, type, body, attachments) VALUES ($1, $2, 'out', 'bot', 'image', 'Roble · Gris', $3)`, [
      t.tenantId,
      conv,
      JSON.stringify([
        { productImageId: img, title: 'Roble', carousel: true },
        { productImageId: img, title: 'Gris', carousel: true },
      ]),
    ]);
    const ana = await login(users.ana.email);
    const summary = (await app.inject({ method: 'GET', url: '/api/v1/referrals?channel=messenger', headers: headers(ana) })).json();
    expect(summary).toMatchObject({ days: 30, total: 1, withReferral: 1, items: [{ source: 'ad', label: 'Porcelanato en oferta', adId: '6045', count: 1 }] });
    expect((await app.inject({ method: 'GET', url: '/api/v1/referrals?channel=whatsapp', headers: headers(ana) })).json()).toMatchObject({ total: 0, items: [] });
    const detail = (await app.inject({ method: 'GET', url: `/api/v1/conversations/${conv}`, headers: headers(ana) })).json();
    expect(detail.referral).toEqual({ source: 'ad', adTitle: 'Porcelanato en oferta', adId: '6045', ref: 'oferta', photoUrl: null, prefilled: null });
    expect(detail.messages[0].carousel).toEqual([
      { imageId: img, title: 'Roble' },
      { imageId: img, title: 'Gris' },
    ]);
  });

  it('TikTok: la conexión exige el state de la sesión y guarda los tokens cifrados', async () => {
    const ana = await login(users.ana.email);
    const admin = await login(users.admin.email);
    expect((await app.inject({ method: 'GET', url: '/api/v1/channels/tiktok/signup', headers: headers(ana) })).json()).toEqual({ enabled: false, canConnect: false });
    expect((await app.inject({ method: 'GET', url: '/api/v1/channels/tiktok/signup', headers: headers(admin) })).json()).toEqual({ enabled: true, canConnect: true, simulated: false });
    expect((await app.inject({ method: 'POST', url: '/api/v1/channels/tiktok/start', headers: headers(ana) })).statusCode).toBe(403);

    const start = await app.inject({ method: 'POST', url: '/api/v1/channels/tiktok/start', headers: headers(admin) });
    const url = new URL(start.json().url);
    const state = url.searchParams.get('state')!;
    expect(url.searchParams.get('disable_auto_auth')).toBe('1');
    const cookie = String(start.headers['set-cookie']).split(';')[0]!;
    expect(String(start.headers['set-cookie'])).toContain('HttpOnly');

    const connect = (code: string, st: string, extraCookie = cookie) =>
      app.inject({ method: 'POST', url: '/api/v1/channels/tiktok/connect', headers: { ...headers(admin), cookie: `${admin}; ${extraCookie}` }, payload: { code, state: st } });
    // Sin la cookie del state (otra sesión o un enlace ajeno): no.
    expect((await connect('codigo-bueno', state, 'x=y')).statusCode).toBe(400);
    expect((await connect('codigo-bueno', randomUUID())).statusCode).toBe(400);
    const ok = await connect('codigo-bueno', state);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ ok: true, warnings: [] });
    const row = (await owner.query<{ id: string; credentials_enc: Buffer; token_expires_at: Date }>(`SELECT id, credentials_enc, token_expires_at FROM channel_accounts WHERE channel = 'tiktok' AND external_account_id = $1`, [businessId])).rows[0]!;
    expect(JSON.parse(decryptCredentials(row.credentials_enc, masterKey, row.id))).toMatchObject({ accessToken: 'tt-a', refreshToken: 'tt-r' });
    expect(row.token_expires_at.getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    expect(calls.some((c) => c.includes('tiktok.prueba.test/open_api/v1.3/tt_user/oauth2/token/') && c.includes('"client_secret":"TT-SECRET"'))).toBe(true);
  });
});
