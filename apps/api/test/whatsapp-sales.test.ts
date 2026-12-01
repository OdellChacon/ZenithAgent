import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { encryptCredentials, hashPassword } from '@zenith/core';
import type { Pool } from '@zenith/db';
import { buildApi } from '../src/server.js';
import { hasDb, seedTenant, setupDb } from '../../../packages/db/test/helpers.js';

/** Panel: catálogo de Meta con carrito y formulario de cotización de cada número de WhatsApp. */
describe.skipIf(!hasDb)('API: catálogo y formulario de WhatsApp', () => {
  let owner: pg.Pool;
  let pool: Pool;
  let t: Awaited<ReturnType<typeof seedTenant>>;
  let app: ReturnType<typeof buildApi>;
  const run = randomUUID().slice(0, 8);
  const PASSWORD = 'clave-de-prueba-123';
  const users: Record<'ana' | 'admin', { id: string; email: string }> = {} as never;
  const masterKey = randomBytes(32);
  const enqueued: string[] = [];
  let flowErrors: unknown[] = [];
  const flowBodies: Record<string, unknown>[] = [];

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/flows')) {
      flowBodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ id: String(7000 + flowBodies.length), success: true, validation_errors: flowErrors }));
    }
    return new Response(JSON.stringify({ success: true }));
  };
  const headers = (cookie?: string) => ({ ...(cookie ? { cookie } : {}), 'x-zenith-csrf': '1' });
  async function login(email: string) {
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: headers(), payload: { email, password: PASSWORD } });
    const set = res.headers['set-cookie'];
    return ((Array.isArray(set) ? set[0] : set) ?? '').split(';')[0]!;
  }

  beforeAll(async () => {
    ({ owner, app: pool } = await setupDb());
    t = await seedTenant(owner, 'wa-sales-api');
    const hash = await hashPassword(PASSWORD);
    for (const [key, role] of [
      ['ana', 'agent'],
      ['admin', 'admin'],
    ] as const) {
      const email = `${key}-wasales-${run}@prueba.test`;
      const u = await owner.query<{ id: string }>('INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id', [email, key, hash]);
      await owner.query('INSERT INTO memberships (user_id, tenant_id, role) VALUES ($1, $2, $3)', [u.rows[0]!.id, t.tenantId, role]);
      users[key] = { id: u.rows[0]!.id, email };
    }
    await owner.query(`UPDATE channel_accounts SET waba_id = '900100', credentials_enc = $2 WHERE id = $1`, [
      t.channelAccountId,
      encryptCredentials(JSON.stringify({ accessToken: 'WA-TOKEN' }), masterKey, t.channelAccountId),
    ]);
    app = buildApi({
      pool,
      secureCookies: false,
      enqueueOutbound: async (_tenant, ids) => {
        enqueued.push(...ids);
      },
      publish: async () => undefined,
      subscribe: async () => async () => undefined,
      graph: { graphApiVersion: 'v27.0', graphBaseUrl: 'https://graph.prueba.test', masterKey, fetch: fakeFetch },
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

  it('catálogo con carrito: solo un administrador lo cambia; el carrito pide el id del catálogo', async () => {
    const ana = await login(users.ana.email);
    const admin = await login(users.admin.email);
    const url = `/api/v1/channels/${t.channelAccountId}/catalog`;
    expect((await app.inject({ method: 'PUT', url, headers: headers(ana), payload: { catalogId: '123', cart: true } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url, headers: headers(admin), payload: { catalogId: null, cart: true } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url, headers: headers(admin), payload: { catalogId: '12a', cart: false } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url, headers: headers(admin), payload: { catalogId: '123456', cart: true } })).json()).toEqual({ ok: true });
    const list = await app.inject({ method: 'GET', url: '/api/v1/channels', headers: headers(ana) });
    expect(list.json().items.find((c: { id: string }) => c.id === t.channelAccountId)).toMatchObject({ catalog: { id: '123456', cart: true }, quoteForm: null });
  });

  it('formulario de cotización: se crea publicado (o en borrador con los errores) y el asesor lo manda', async () => {
    const ana = await login(users.ana.email);
    const admin = await login(users.admin.email);
    const url = `/api/v1/channels/${t.channelAccountId}/quote-form`;
    expect((await app.inject({ method: 'POST', url, headers: headers(ana) })).statusCode).toBe(403);

    flowErrors = [{ message: 'Etiqueta muy larga' }];
    expect((await app.inject({ method: 'POST', url, headers: headers(admin) })).json()).toEqual({ id: '7001', status: 'draft', errors: ['Etiqueta muy larga'] });
    flowErrors = [];
    expect((await app.inject({ method: 'POST', url, headers: headers(admin) })).json()).toEqual({ id: '7002', status: 'published', errors: [] });
    expect(flowBodies[1]).toMatchObject({ categories: ['LEAD_GENERATION'], publish: true });
    expect(JSON.parse(String(flowBodies[1]!.flow_json))).toMatchObject({ version: '7.3' });

    // Conversación de WhatsApp tomada por Ana.
    const contact = (await owner.query<{ id: string }>(`INSERT INTO contacts (tenant_id, name) VALUES ($1, 'Cliente') RETURNING id`, [t.tenantId])).rows[0]!.id;
    await owner.query(`INSERT INTO contact_identities (tenant_id, contact_id, channel, external_user_id) VALUES ($1, $2, 'whatsapp', '584141110000')`, [t.tenantId, contact]);
    const conv = (
      await owner.query<{ id: string }>(
        `INSERT INTO conversations (tenant_id, contact_id, channel_account_id, last_inbound_at, mode, assigned_user_id) VALUES ($1, $2, $3, now(), 'human', $4) RETURNING id`,
        [t.tenantId, contact, t.channelAccountId, users.ana.id],
      )
    ).rows[0]!.id;
    const detail = await app.inject({ method: 'GET', url: `/api/v1/conversations/${conv}`, headers: headers(ana) });
    expect(detail.json().quoteForm).toBe(true);
    const clientId = randomUUID();
    const send = () => app.inject({ method: 'POST', url: `/api/v1/conversations/${conv}/quote-form`, headers: headers(ana), payload: { clientId } });
    expect((await send()).json()).toEqual({ ok: true });
    expect((await send()).json()).toEqual({ ok: true }); // el mismo clic dos veces no lo manda dos veces
    expect(enqueued).toHaveLength(1);
    const out = (await owner.query<{ payload: Record<string, unknown> }>('SELECT payload FROM outbound_messages WHERE id = $1', [enqueued[0]])).rows[0]!;
    expect(out.payload).toMatchObject({ kind: 'form', flowId: '7002', to: '584141110000', author: 'agent' });
    const after = await app.inject({ method: 'GET', url: `/api/v1/conversations/${conv}`, headers: headers(ana) });
    expect(after.json().messages.at(-1)).toMatchObject({ quoteForm: true, author: 'agent' });
  });
});
