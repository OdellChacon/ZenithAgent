import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { encryptCredentials } from '@zenith/core';
import { autoReplyComment } from '../src/comments.js';
import { parseWhatsAppWebhook } from '@zenith/channel-whatsapp';
import { parseMetaMessagingWebhook } from '@zenith/channel-meta';
import { insertWebhookEvent, purgeOldWebhookEvents, reclaimStaleWebhookEvents, withTenant, type Pool } from '@zenith/db';
import { processInboundEvent } from '../src/inbound.js';
import { purgeExpiredConversations } from '../src/retention.js';
import { hasDb, seedTenant, setupDb } from '../../../packages/db/test/helpers.js';
import { accountUpdateWebhook, echoWebhook, historyWebhook, stateSyncWebhook, statusWebhook, textWebhook } from '../../../packages/channel-whatsapp/test/fixtures.js';

describe.skipIf(!hasDb)('worker de entrada', () => {
  let owner: pg.Pool;
  let app: Pool;
  let t: Awaited<ReturnType<typeof seedTenant>>;
  let seq = 0;

  /** Webhook con el phone_number_id del tenant de prueba e ids únicos por prueba. */
  function webhook(opts: { body?: string; from?: string; timestamp?: string } = {}) {
    seq++;
    const payload = textWebhook({ id: `wamid.T${Date.now()}${seq}`, ...opts });
    (payload.entry[0]!.changes[0]!.value as { metadata: { phone_number_id: string } }).metadata.phone_number_id = t.phoneNumberId;
    return payload;
  }

  /** Copia de un mensaje que un asesor mandó desde la app, con la hora actual. */
  function echo(opts: { to: string; id?: string; body?: string }) {
    seq++;
    const payload = echoWebhook([
      {
        from: '584140000000',
        to: opts.to,
        id: opts.id ?? `wamid.E${Date.now()}${seq}`,
        timestamp: String(Math.floor(Date.now() / 1000)),
        type: 'text',
        text: { body: opts.body ?? 'Buenas, le escribo por la cotización' },
      },
    ]);
    (payload.entry[0]!.changes[0]!.value as { metadata: { phone_number_id: string } }).metadata.phone_number_id = t.phoneNumberId;
    return payload;
  }

  const nowTs = () => String(Math.floor(Date.now() / 1000));

  async function conversation(id: string) {
    return withTenant(app, t.tenantId, async (c) => (await c.query('SELECT * FROM conversations WHERE id = $1', [id])).rows[0]);
  }

  async function ingest(payload: unknown) {
    const ids: string[] = [];
    for (const e of parseWhatsAppWebhook(payload)) {
      const id = await insertWebhookEvent(app, e, payload);
      if (id) ids.push(id);
    }
    return ids;
  }

  beforeAll(async () => {
    ({ owner, app } = await setupDb());
    t = await seedTenant(owner, 'worker');
  });

  afterAll(async () => {
    if (t) {
      await owner.query('DELETE FROM webhook_events WHERE channel_external_account_id = $1', [t.phoneNumberId]);
      await owner.query('DELETE FROM tenants WHERE id = $1', [t.tenantId]);
    }
    await owner?.end();
    await app?.end();
  });

  it('crea contacto, conversación y mensaje, y abre la ventana de 24 h', async () => {
    const [id] = await ingest(webhook({ from: '584140000001', timestamp: '1763632800' }));
    const outcome = await processInboundEvent(app, id!);
    expect(outcome.result).toBe('message');
    if (outcome.result !== 'message') return;
    expect(outcome.tenantId).toBe(t.tenantId);

    const conv = await withTenant(app, t.tenantId, async (c) =>
      (await c.query('SELECT * FROM conversations WHERE id = $1', [outcome.conversationId])).rows[0],
    );
    expect(conv.mode).toBe('bot');
    expect(new Date(conv.last_inbound_at).toISOString()).toBe('2025-11-20T10:00:00.000Z');
    expect(new Date(conv.window_expires_at).toISOString()).toBe('2025-11-21T10:00:00.000Z');

    const contact = await withTenant(app, t.tenantId, async (c) =>
      (await c.query('SELECT name, phone FROM contacts WHERE id = $1', [conv.contact_id])).rows[0],
    );
    expect(contact).toEqual({ name: 'Cliente Prueba', phone: '584140000001' });

    const { rows } = await owner.query('SELECT status FROM webhook_events WHERE id = $1', [id]);
    expect(rows[0]?.status).toBe('processed');
  });

  it('guarda qué mensaje citó el cliente, solo si es de una conversación suya', async () => {
    const [first] = await ingest(webhook({ from: '584140000051', timestamp: nowTs() }));
    const o = await processInboundEvent(app, first!);
    if (o.result !== 'message') throw new Error('se esperaba un mensaje');
    const wamid = `wamid.FOTO${Date.now()}`;
    const photo = (
      await owner.query<{ id: string }>(
        `INSERT INTO messages (tenant_id, conversation_id, direction, author, type, body, external_message_id) VALUES ($1, $2, 'out', 'bot', 'image', 'Roble 60x60', $3) RETURNING id`,
        [t.tenantId, o.conversationId, wamid],
      )
    ).rows[0]!.id;

    const quoting = (from: string) => {
      const payload = webhook({ from, timestamp: nowTs(), body: '¿Y este en 60x120?' });
      const value = payload.entry[0]!.changes[0]!.value as { messages: Record<string, unknown>[] };
      value.messages[0]!.context = { from: t.phoneNumberId, id: wamid };
      return payload;
    };
    const [reply] = await ingest(quoting('584140000051'));
    const r = await processInboundEvent(app, reply!);
    if (r.result !== 'message') throw new Error('se esperaba un mensaje');
    const stored = await owner.query('SELECT reply_to_message_id FROM messages WHERE id = $1', [r.messageId]);
    expect(stored.rows[0].reply_to_message_id).toBe(photo);

    // Otro cliente que cita ese id (no es de su conversación): no se enlaza.
    const [stranger] = await ingest(quoting('584140000052'));
    const s = await processInboundEvent(app, stranger!);
    if (s.result !== 'message') throw new Error('se esperaba un mensaje');
    expect((await owner.query('SELECT reply_to_message_id FROM messages WHERE id = $1', [s.messageId])).rows[0].reply_to_message_id).toBeNull();
  });

  it('cliente con nombre de usuario: sin número se reconoce por su id, y es el mismo contacto cuando muestra el número', async () => {
    const userId = `VE.U${Date.now()}`;
    const asUser = (opts: { phone?: string; body: string; userId?: string; system?: Record<string, unknown> }) => {
      const payload = webhook({ body: opts.body, timestamp: nowTs() });
      const value = payload.entry[0]!.changes[0]!.value as { messages: Record<string, unknown>[]; contacts: Record<string, unknown>[] };
      const uid = opts.userId ?? userId;
      const msg: Record<string, unknown> = { ...value.messages[0]!, from_user_id: uid };
      if (opts.phone) msg.from = opts.phone;
      else delete msg.from;
      if (opts.system) Object.assign(msg, { type: 'system', system: opts.system });
      value.messages = [msg];
      value.contacts = [{ user_id: uid, profile: { name: 'Ana Usuario', username: 'ana.usuario' }, ...(opts.phone ? { wa_id: opts.phone } : {}) }];
      return payload;
    };

    const [first] = await ingest(asUser({ body: 'Hola, busco porcelanato' }));
    const a = await processInboundEvent(app, first!);
    if (a.result !== 'message') throw new Error('se esperaba un mensaje');
    const identity = async () =>
      (await owner.query(`SELECT external_user_id, platform_user_id, profile, contact_id FROM contact_identities WHERE tenant_id = $1 AND platform_user_id = $2`, [t.tenantId, userId])).rows[0];
    expect(await identity()).toMatchObject({ external_user_id: userId, platform_user_id: userId, profile: { name: 'Ana Usuario', username: 'ana.usuario' } });
    const contact = (await identity()).contact_id;
    expect((await owner.query('SELECT name, phone FROM contacts WHERE id = $1', [contact])).rows[0]).toEqual({ name: 'Ana Usuario', phone: null });

    // Después escribe mostrando su número: es la misma conversación y el número queda en el contacto.
    const [second] = await ingest(asUser({ body: 'Este es mi número', phone: '584140000081' }));
    const b = await processInboundEvent(app, second!);
    if (b.result !== 'message') throw new Error('se esperaba un mensaje');
    expect(b.conversationId).toBe(a.conversationId);
    expect((await owner.query('SELECT phone FROM contacts WHERE id = $1', [contact])).rows[0].phone).toBe('584140000081');

    // WhatsApp le cambia el id de usuario: la identidad sigue siendo la misma y se le escribe al id nuevo.
    const newId = `${userId}N`;
    const [changed] = await ingest(asUser({ body: '', userId: newId, system: { type: 'user_changed_user_id', user_id: newId, previous_user_id: userId } }));
    expect(await processInboundEvent(app, changed!)).toMatchObject({ result: 'contact', contactId: contact });
    const after = (await owner.query(`SELECT external_user_id, platform_user_id FROM contact_identities WHERE contact_id = $1`, [contact])).rows[0];
    expect(after).toEqual({ external_user_id: newId, platform_user_id: newId });
  });

  it('guarda la reacción del cliente en el mensaje, sin despertar al bot; otro cliente no puede reaccionar ahí', async () => {
    const [first] = await ingest(webhook({ from: '584140000071', timestamp: nowTs() }));
    const o = await processInboundEvent(app, first!);
    if (o.result !== 'message') throw new Error('se esperaba un mensaje');
    const wamid = `wamid.FOTOR${Date.now()}`;
    const photo = (
      await owner.query<{ id: string }>(
        `INSERT INTO messages (tenant_id, conversation_id, direction, author, type, body, external_message_id) VALUES ($1, $2, 'out', 'bot', 'image', 'Roble', $3) RETURNING id`,
        [t.tenantId, o.conversationId, wamid],
      )
    ).rows[0]!.id;
    const react = (from: string, emoji?: string, ts = nowTs()) => {
      const payload = webhook({ from, timestamp: ts });
      const value = payload.entry[0]!.changes[0]!.value as { messages: Record<string, unknown>[] };
      value.messages[0] = { ...value.messages[0], type: 'reaction', reaction: { message_id: wamid, ...(emoji ? { emoji } : {}) } };
      delete value.messages[0]!.text;
      return payload;
    };
    const reaction = async () => (await owner.query('SELECT customer_reaction FROM messages WHERE id = $1', [photo])).rows[0].customer_reaction;

    const [love] = await ingest(react('584140000071', '❤️'));
    expect(await processInboundEvent(app, love!)).toEqual({ result: 'edited', tenantId: t.tenantId, conversationId: o.conversationId });
    expect(await reaction()).toBe('❤️');

    const [stranger] = await ingest(react('584140000072', '😡'));
    expect(await processInboundEvent(app, stranger!)).toEqual({ result: 'ignored', reason: 'reacción a un mensaje que no está guardado' });
    expect(await reaction()).toBe('❤️');

    const [off] = await ingest(react('584140000071', undefined, String(Number(nowTs()) + 5)));
    await processInboundEvent(app, off!);
    expect(await reaction()).toBeNull();
  });

  it('con un plazo configurado, borra las conversaciones sin actividad y los contactos que quedan vacíos', async () => {
    const [oldId] = await ingest(webhook({ from: '584140000091', timestamp: nowTs() }));
    const [newId] = await ingest(webhook({ from: '584140000092', timestamp: nowTs() }));
    const old = await processInboundEvent(app, oldId!);
    const recent = await processInboundEvent(app, newId!);
    if (old.result !== 'message' || recent.result !== 'message') throw new Error('se esperaban mensajes');
    const contactOf = async (conv: string) => (await owner.query('SELECT contact_id FROM conversations WHERE id = $1', [conv])).rows[0]?.contact_id;
    const oldContact = await contactOf(old.conversationId);
    // La conversación vieja: sin actividad desde hace 200 días.
    await owner.query(`UPDATE messages SET created_at = now() - interval '200 days' WHERE conversation_id = $1`, [old.conversationId]);
    await owner.query(`UPDATE conversations SET updated_at = now() - interval '200 days' WHERE id = $1`, [old.conversationId]);
    await owner.query(`UPDATE contacts SET updated_at = now() - interval '200 days', created_at = now() - interval '200 days' WHERE id = $1`, [oldContact]);

    // Sin plazo configurado no se borra nada.
    await owner.query('DELETE FROM privacy_settings WHERE tenant_id = $1', [t.tenantId]);
    expect((await purgeExpiredConversations(app)).filter((r) => r.tenantId === t.tenantId)).toEqual([]);
    await owner.query('INSERT INTO privacy_settings (tenant_id, conversation_retention_days) VALUES ($1, 180)', [t.tenantId]);
    expect((await purgeExpiredConversations(app)).find((r) => r.tenantId === t.tenantId)).toMatchObject({ conversations: 1, contacts: 1 });
    expect((await owner.query('SELECT 1 FROM conversations WHERE id = $1', [old.conversationId])).rowCount).toBe(0);
    expect((await owner.query('SELECT 1 FROM contacts WHERE id = $1', [oldContact])).rowCount).toBe(0);
    expect((await owner.query('SELECT 1 FROM conversations WHERE id = $1', [recent.conversationId])).rowCount).toBe(1);
    await owner.query('DELETE FROM privacy_settings WHERE tenant_id = $1', [t.tenantId]);
  });

  it('borra los eventos de Meta ya terminados de más de 30 días y deja los recientes y los pendientes', async () => {
    const ids = await ingest(webhook({ from: '584140000061', timestamp: nowTs() }));
    const [oldDone, oldPending, recent] = [...ids, ...(await ingest(webhook({ from: '584140000062', timestamp: nowTs() }))), ...(await ingest(webhook({ from: '584140000063', timestamp: nowTs() })))];
    await owner.query(`UPDATE webhook_events SET status = 'processed', received_at = now() - interval '31 days' WHERE id = $1`, [oldDone]);
    await owner.query(`UPDATE webhook_events SET status = 'received', received_at = now() - interval '31 days' WHERE id = $1`, [oldPending]);
    await owner.query(`UPDATE webhook_events SET status = 'processed' WHERE id = $1`, [recent]);
    expect(await purgeOldWebhookEvents(app, { olderThanDays: 30, batch: 1 })).toBeGreaterThanOrEqual(1);
    const left = (await owner.query<{ id: string }>('SELECT id FROM webhook_events WHERE id = ANY($1)', [[oldDone, oldPending, recent]])).rows.map((r) => r.id);
    expect(left.sort()).toEqual([oldPending, recent].sort());
  });

  it('un segundo mensaje del mismo cliente va a la misma conversación', async () => {
    const [id1] = await ingest(webhook({ from: '584140000002', timestamp: '1763632800' }));
    const [id2] = await ingest(webhook({ from: '584140000002', timestamp: '1763640000' }));
    const o1 = await processInboundEvent(app, id1!);
    const o2 = await processInboundEvent(app, id2!);
    expect(o1.result === 'message' && o2.result === 'message' && o1.conversationId === o2.conversationId).toBe(true);
  });

  it('un mensaje viejo que llega tarde no acorta la ventana', async () => {
    const [nuevo] = await ingest(webhook({ from: '584140000003', timestamp: '1763640000' }));
    const [viejo] = await ingest(webhook({ from: '584140000003', timestamp: '1763632800' }));
    await processInboundEvent(app, nuevo!);
    const o = await processInboundEvent(app, viejo!);
    if (o.result !== 'message') throw new Error('se esperaba un mensaje');
    const conv = await withTenant(app, t.tenantId, async (c) =>
      (await c.query('SELECT last_inbound_at FROM conversations WHERE id = $1', [o.conversationId])).rows[0],
    );
    expect(new Date(conv.last_inbound_at).toISOString()).toBe(new Date(1763640000 * 1000).toISOString());
  });

  it('el mismo evento no se procesa dos veces', async () => {
    const payload = webhook({ from: '584140000004' });
    const [id] = await ingest(payload);
    expect(await ingest(payload)).toHaveLength(0); // el gateway no lo guarda de nuevo
    await processInboundEvent(app, id!);
    expect(await processInboundEvent(app, id!)).toEqual({ result: 'skipped' });
  });

  it('guarda ubicaciones y tarjetas de contacto como mensajes del cliente', async () => {
    const payload = webhook({ from: '584140000006' });
    const msg = (payload.entry[0]!.changes[0]!.value as { messages: Record<string, unknown>[] }).messages[0]!;
    msg.type = 'location';
    delete msg.text;
    msg.location = { latitude: 7.7669, longitude: -72.225, name: 'Mi casa', address: 'Barrio Obrero' };
    const [id] = await ingest(payload);
    const loc = await processInboundEvent(app, id!);
    if (loc.result !== 'message') throw new Error('se esperaba un mensaje');
    expect(loc.mode).toBe('bot');

    const payload2 = webhook({ from: '584140000006' });
    const msg2 = (payload2.entry[0]!.changes[0]!.value as { messages: Record<string, unknown>[] }).messages[0]!;
    msg2.type = 'contacts';
    delete msg2.text;
    msg2.contacts = [{ name: { formatted_name: 'Arq. Luis Pérez' }, phones: [{ phone: '+58 414-1234567', wa_id: '584141234567' }] }];
    const [id2] = await ingest(payload2);
    expect(await processInboundEvent(app, id2!)).toMatchObject({ result: 'message' });

    const rows = await withTenant(app, t.tenantId, async (c) =>
      (await c.query('SELECT type, body, attachments FROM messages WHERE conversation_id = $1 ORDER BY seq', [loc.conversationId])).rows,
    );
    expect(rows).toEqual([
      {
        type: 'location',
        body: 'Mi casa, Barrio Obrero (7.76690, -72.22500)',
        attachments: [{ location: { latitude: 7.7669, longitude: -72.225, name: 'Mi casa', address: 'Barrio Obrero' } }],
      },
      { type: 'contacts', body: 'Arq. Luis Pérez: 584141234567', attachments: [{ contacts: [{ name: 'Arq. Luis Pérez', phones: ['584141234567'] }] }] },
    ]);
  });

  it('ignora tipos de mensaje no soportados', async () => {
    const payload = webhook({ from: '584140000005' });
    const msg = (payload.entry[0]!.changes[0]!.value as { messages: Record<string, unknown>[] }).messages[0]!;
    msg.type = 'location';
    delete msg.text;
    const [id] = await ingest(payload);
    expect(await processInboundEvent(app, id!)).toEqual({ result: 'ignored', reason: 'unsupported' });
  });

  it('marca como fallido un evento de una cuenta desconocida', async () => {
    const payload = textWebhook({ id: `wamid.UNK${Date.now()}` });
    (payload.entry[0]!.changes[0]!.value as { metadata: { phone_number_id: string } }).metadata.phone_number_id = `unk-${Date.now()}`;
    const [id] = await ingest(payload);
    expect(await processInboundEvent(app, id!)).toEqual({ result: 'failed', reason: 'unknown_channel_account' });
    await owner.query('DELETE FROM webhook_events WHERE id = $1', [id]);
  });

  it('actualiza el estado de un envío sin retroceder', async () => {
    const [msgId] = await ingest(webhook({ from: '584140000006' }));
    const m = await processInboundEvent(app, msgId!);
    if (m.result !== 'message') throw new Error('se esperaba un mensaje');
    await withTenant(app, t.tenantId, (c) =>
      c.query(
        `INSERT INTO outbound_messages (tenant_id, conversation_id, idempotency_key, channel, payload, status, external_message_id)
         VALUES ($1, $2, $3, 'whatsapp', '{}', 'read', 'wamid.OUT1')`,
        [t.tenantId, m.conversationId, `k-${Date.now()}`],
      ),
    );
    const payload = structuredClone(statusWebhook);
    (payload.entry[0]!.changes[0]!.value as { metadata: { phone_number_id: string } }).metadata.phone_number_id = t.phoneNumberId;
    const ids = await ingest(payload);
    const delivered = await processInboundEvent(app, ids[0]!); // 'delivered' llega después de 'read'
    expect(delivered).toEqual({ result: 'status', tenantId: t.tenantId, updated: 0 });
  });

  it('el barrido recupera eventos que no llegaron a la cola', async () => {
    const [id] = await ingest(webhook({ from: '584140000007' }));
    await owner.query(`UPDATE webhook_events SET received_at = now() - interval '10 minutes' WHERE id = $1`, [id]);
    const reclaimed = await reclaimStaleWebhookEvents(app, { receivedOlderThanMs: 60_000, processingOlderThanMs: 60_000, limit: 100 });
    expect(reclaimed).toContain(id);
  });
  describe('asesor que contesta desde la app (coexistencia)', () => {
    it('guarda el mensaje del asesor, calla al bot y da por atendido el pase', async () => {
      const [inId] = await ingest(webhook({ from: '584140000101', timestamp: nowTs() }));
      const m = await processInboundEvent(app, inId!);
      if (m.result !== 'message') throw new Error('se esperaba un mensaje');
      const before = await conversation(m.conversationId);
      await withTenant(app, t.tenantId, async (c) => {
        await c.query(`UPDATE conversations SET mode = 'human' WHERE id = $1`, [m.conversationId]);
        await c.query(`INSERT INTO handoffs (tenant_id, conversation_id, reason) VALUES ($1, $2, 'precio')`, [t.tenantId, m.conversationId]);
      });

      const [echoId] = await ingest(echo({ to: '584140000101', id: 'wamid.ECHO-A' }));
      const outcome = await processInboundEvent(app, echoId!);
      expect(outcome).toMatchObject({ result: 'agent_echo', conversationId: m.conversationId, duplicate: false });

      const conv = await conversation(m.conversationId);
      expect(conv.mode).toBe('human');
      expect(conv.agent_active_at).not.toBeNull();
      // La app no mueve la ventana de 24 h.
      expect(conv.window_expires_at).toEqual(before.window_expires_at);

      const rows = await withTenant(app, t.tenantId, async (c) => ({
        msg: (await c.query(`SELECT direction, author, body, sent_by_user_id FROM messages WHERE external_message_id = 'wamid.ECHO-A'`)).rows[0],
        handoff: (await c.query('SELECT taken_at, returned_at FROM handoffs WHERE conversation_id = $1', [m.conversationId])).rows[0],
      }));
      expect(rows.msg).toEqual({ direction: 'out', author: 'agent', body: 'Buenas, le escribo por la cotización', sent_by_user_id: null });
      expect(rows.handoff.taken_at).not.toBeNull();
      expect(rows.handoff.returned_at).toBeNull();

      // Si el cliente responde ahora, el bot sigue callado.
      const [next] = await ingest(webhook({ from: '584140000101', timestamp: nowTs() }));
      expect(await processInboundEvent(app, next!)).toMatchObject({ result: 'message', mode: 'human', resumed: false });
    });

    it('si el asesor escribe primero a un cliente nuevo, el bot no le contesta', async () => {
      const [echoId] = await ingest(echo({ to: '584140000102' }));
      const outcome = await processInboundEvent(app, echoId!);
      if (outcome.result !== 'agent_echo') throw new Error('se esperaba una copia');
      const [reply] = await ingest(webhook({ from: '584140000102', timestamp: nowTs() }));
      expect(await processInboundEvent(app, reply!)).toMatchObject({ result: 'message', conversationId: outcome.conversationId, mode: 'human' });
    });

    it('ignora la copia de un mensaje que mandó la API', async () => {
      const [inId] = await ingest(webhook({ from: '584140000103', timestamp: nowTs() }));
      const m = await processInboundEvent(app, inId!);
      if (m.result !== 'message') throw new Error('se esperaba un mensaje');
      await withTenant(app, t.tenantId, (c) =>
        c.query(
          `INSERT INTO outbound_messages (tenant_id, conversation_id, idempotency_key, channel, payload, status, external_message_id)
           VALUES ($1, $2, $3, 'whatsapp', '{}', 'sent', 'wamid.OWN-1')`,
          [t.tenantId, m.conversationId, `k-own-${Date.now()}`],
        ),
      );
      const [echoId] = await ingest(echo({ to: '584140000103', id: 'wamid.OWN-1' }));
      expect(await processInboundEvent(app, echoId!)).toEqual({ result: 'ignored', reason: 'copia de un mensaje enviado por la API' });
      expect((await conversation(m.conversationId)).mode).toBe('bot');
      const { rows } = await owner.query('SELECT status FROM webhook_events WHERE id = $1', [echoId]);
      expect(rows[0]?.status).toBe('ignored');
    });

    it('el bot retoma si el asesor lleva más de 12 h sin escribir', async () => {
      const [echoId] = await ingest(echo({ to: '584140000104' }));
      const e = await processInboundEvent(app, echoId!);
      if (e.result !== 'agent_echo') throw new Error('se esperaba una copia');
      await withTenant(app, t.tenantId, async (c) => {
        await c.query(`INSERT INTO handoffs (tenant_id, conversation_id, reason, taken_at) VALUES ($1, $2, 'precio', now())`, [
          t.tenantId,
          e.conversationId,
        ]);
        await c.query(`UPDATE conversations SET agent_active_at = now() - interval '13 hours' WHERE id = $1`, [e.conversationId]);
      });

      const [inId] = await ingest(webhook({ from: '584140000104', timestamp: nowTs() }));
      expect(await processInboundEvent(app, inId!)).toMatchObject({ result: 'message', mode: 'bot', resumed: true });
      expect((await conversation(e.conversationId)).agent_active_at).toBeNull();
      const handoff = await withTenant(app, t.tenantId, async (c) =>
        (await c.query('SELECT returned_at FROM handoffs WHERE conversation_id = $1', [e.conversationId])).rows[0],
      );
      expect(handoff.returned_at).not.toBeNull();
    });

    it('no retoma un chat tomado desde el panel ni si el negocio lo desactivó', async () => {
      const user = await owner.query<{ id: string }>(
        `INSERT INTO users (email, name, password_hash) VALUES ($1, 'Asesora', 'x') RETURNING id`,
        [`asesora-${Date.now()}@ejemplo.test`],
      );
      try {
        const [echoId] = await ingest(echo({ to: '584140000105' }));
        const e = await processInboundEvent(app, echoId!);
        if (e.result !== 'agent_echo') throw new Error('se esperaba una copia');
        await owner.query(`UPDATE conversations SET assigned_user_id = $2, agent_active_at = now() - interval '2 days' WHERE id = $1`, [
          e.conversationId,
          user.rows[0]!.id,
        ]);
        const [inId] = await ingest(webhook({ from: '584140000105', timestamp: nowTs() }));
        expect(await processInboundEvent(app, inId!)).toMatchObject({ mode: 'human', resumed: false });

        const [echo2] = await ingest(echo({ to: '584140000106' }));
        const e2 = await processInboundEvent(app, echo2!);
        if (e2.result !== 'agent_echo') throw new Error('se esperaba una copia');
        await owner.query(`UPDATE tenants SET settings = settings || '{"takeover": {"resumeBotAfterMinutes": 0}}' WHERE id = $1`, [t.tenantId]);
        await owner.query(`UPDATE conversations SET agent_active_at = now() - interval '2 days' WHERE id = $1`, [e2.conversationId]);
        const [in2] = await ingest(webhook({ from: '584140000106', timestamp: nowTs() }));
        expect(await processInboundEvent(app, in2!)).toMatchObject({ mode: 'human', resumed: false });
      } finally {
        await owner.query(`UPDATE tenants SET settings = settings - 'takeover' WHERE id = $1`, [t.tenantId]);
        await owner.query('UPDATE conversations SET assigned_user_id = NULL WHERE assigned_user_id = $1', [user.rows[0]!.id]);
        await owner.query('DELETE FROM users WHERE id = $1', [user.rows[0]!.id]);
      }
    });
  });

  describe('historial y conexión del número (coexistencia)', () => {
    const wabaId = `WABA${Date.now()}`;

    /** Un chat del historial con el phone_number_id del tenant de prueba. */
    function history(customer: string, messages: Record<string, unknown>[], progress = 50) {
      const payload = historyWebhook([{ metadata: { phase: 0, chunk_order: 1, progress }, threads: [{ id: customer, messages }] }]);
      (payload.entry[0]!.changes[0]!.value as { metadata: { phone_number_id: string } }).metadata.phone_number_id = t.phoneNumberId;
      return payload;
    }
    const tsAgo = (minutes: number) => String(Math.floor(Date.now() / 1000) - minutes * 60);
    const account = async () => (await owner.query('SELECT * FROM channel_accounts WHERE id = $1', [t.channelAccountId])).rows[0];

    beforeAll(async () => {
      await owner.query('UPDATE channel_accounts SET waba_id = $2 WHERE id = $1', [t.channelAccountId, wabaId]);
    });
    afterAll(async () => {
      await owner.query('DELETE FROM webhook_events WHERE channel_external_account_id = $1', [wabaId]);
    });

    it('importa el chat sin despertar al bot, sin abrir la ventana y antes de lo recibido en vivo', async () => {
      const customer = '584140000201';
      const [live] = await ingest(webhook({ from: customer, timestamp: nowTs() }));
      const m = await processInboundEvent(app, live!);
      if (m.result !== 'message') throw new Error('se esperaba un mensaje');
      const before = await conversation(m.conversationId);

      const [h] = await ingest(
        history(customer, [
          { from: customer, id: `wamid.HA${seq}`, timestamp: tsAgo(60 * 24 * 30), type: 'text', text: { body: 'Buenas, ¿tienen granito?' } },
          { from: '584140000000', id: `wamid.HB${seq}`, timestamp: tsAgo(60 * 24 * 30 - 5), type: 'text', text: { body: 'Buenas tardes, sí tenemos.' } },
        ]),
      );
      expect(await processInboundEvent(app, h!)).toEqual({ result: 'history', tenantId: t.tenantId, conversationId: m.conversationId, imported: 2 });

      const conv = await conversation(m.conversationId);
      // El asesor escribió hace un mes: el bot sigue atendiendo.
      expect(conv.mode).toBe('bot');
      expect(conv.agent_active_at).toBeNull();
      expect(conv.window_expires_at).toEqual(before.window_expires_at);
      expect(conv.last_inbound_at).toEqual(before.last_inbound_at);

      const rows = await withTenant(app, t.tenantId, async (c) =>
        (await c.query('SELECT author, direction, body FROM messages WHERE conversation_id = $1 ORDER BY seq', [m.conversationId])).rows,
      );
      expect(rows.map((r) => `${r.author}:${r.body}`)).toEqual([
        'customer:Buenas, ¿tienen granito?',
        'agent:Buenas tardes, sí tenemos.',
        'customer:¿Tienen porcelanato para exterior?',
      ]);
      expect((await account()).history_status).toBe('importing');
    });

    it('si el asesor escribió hace poco, el chat importado queda en sus manos', async () => {
      const customer = '584140000202';
      const [h] = await ingest(
        history(customer, [
          { from: customer, id: `wamid.HC${seq}`, timestamp: tsAgo(40), type: 'text', text: { body: '¿Me cotiza 20 m²?' } },
          { from: '584140000000', id: `wamid.HD${seq}`, timestamp: tsAgo(30), type: 'text', text: { body: 'Con gusto, ya le preparo la cotización.' } },
        ]),
      );
      const out = await processInboundEvent(app, h!);
      if (out.result !== 'history') throw new Error('se esperaba historial');
      const conv = await conversation(out.conversationId);
      expect(conv.mode).toBe('human');
      expect(conv.agent_active_at).not.toBeNull();
      // Un chat creado por la importación se ordena por su último mensaje.
      expect(new Date(conv.updated_at).getTime()).toBeLessThan(Date.now() - 25 * 60_000);

      const [next] = await ingest(webhook({ from: customer, timestamp: nowTs() }));
      expect(await processInboundEvent(app, next!)).toMatchObject({ result: 'message', mode: 'human', resumed: false });
    });

    it('completa el archivo que llegó después y no duplica lo ya importado', async () => {
      const customer = '584140000203';
      const id = `wamid.HE${seq}`;
      const ts = tsAgo(600);
      const [p] = await ingest(history(customer, [{ from: customer, id, timestamp: ts, type: 'media_placeholder' }]));
      expect(await processInboundEvent(app, p!)).toMatchObject({ result: 'history', imported: 1 });
      const [media] = await ingest(
        history(customer, [{ from: customer, id, timestamp: ts, type: 'image', image: { id: 'media-77', mime_type: 'image/jpeg', caption: 'Como esta' } }], 100),
      );
      expect(await processInboundEvent(app, media!)).toMatchObject({ result: 'history', imported: 0 });

      const msg = await withTenant(app, t.tenantId, async (c) =>
        (await c.query('SELECT type, body, attachments FROM messages WHERE external_message_id = $1', [id])).rows[0],
      );
      expect(msg).toEqual({ type: 'image', body: 'Como esta', attachments: [{ type: 'image', externalMediaId: 'media-77', mimeType: 'image/jpeg', caption: 'Como esta' }] });
      expect(await account()).toMatchObject({ history_status: 'done', history_progress: 100 });
    });

    it('registra que el negocio no compartió su historial', async () => {
      const payload = historyWebhook([{ errors: [{ code: 2593109, title: 'History sync is turned off' }] }]);
      (payload.entry[0]!.changes[0]!.value as { metadata: { phone_number_id: string } }).metadata.phone_number_id = t.phoneNumberId;
      await owner.query('DELETE FROM webhook_events WHERE external_event_id = $1', [`history-declined:${t.phoneNumberId}`]);
      const [id] = await ingest(payload);
      expect(await processInboundEvent(app, id!)).toEqual({
        result: 'account',
        tenantIds: [t.tenantId],
        notice: { type: 'history_declined', scope: 'phone' },
      });
      expect((await account()).history_status).toBe('declined');
      await owner.query('UPDATE channel_accounts SET history_status = NULL, history_progress = NULL WHERE id = $1', [t.channelAccountId]);
    });

    it('marca el número como desconectado por su WABA y lo limpia al reconectar', async () => {
      const time = Math.floor(Date.now() / 1000) - 60;
      const [off] = await ingest(
        accountUpdateWebhook(
          { event: 'PARTNER_REMOVED', waba_info: { waba_id: wabaId }, disconnection_info: { reason: 'PRIMARY_INACTIVITY', initiated_by: 'SYSTEM' } },
          wabaId,
          time,
        ),
      );
      expect(await processInboundEvent(app, off!)).toMatchObject({ result: 'account', tenantIds: [t.tenantId], notice: { type: 'disconnected', reason: 'PRIMARY_INACTIVITY' } });
      expect(await account()).toMatchObject({ disconnect_reason: 'PRIMARY_INACTIVITY' });
      expect((await account()).disconnected_at).not.toBeNull();

      const [on] = await ingest(accountUpdateWebhook({ event: 'ACCOUNT_RECONNECTED' }, wabaId, time + 30));
      expect(await processInboundEvent(app, on!)).toMatchObject({ result: 'account', notice: { type: 'reconnected' } });
      expect(await account()).toMatchObject({ disconnected_at: null, disconnect_reason: null });

      const [unknown] = await ingest(accountUpdateWebhook({ event: 'ACCOUNT_OFFBOARDED' }, `${wabaId}X`, time));
      expect(await processInboundEvent(app, unknown!)).toEqual({ result: 'ignored', reason: 'unknown_waba' });
      await owner.query('DELETE FROM webhook_events WHERE channel_external_account_id = $1', [`${wabaId}X`]);
    });

    it('guarda el estado que avisa Meta de cada plantilla; un aviso viejo no pisa uno nuevo', async () => {
      const time = Math.floor(Date.now() / 1000) - 600;
      const status = (event: string, at: number, reason = 'NONE') =>
        accountUpdateWebhook(
          { event, message_template_id: 77, message_template_name: 'seguimiento_consulta', message_template_language: 'es', reason, message_template_category: 'UTILITY' },
          wabaId,
          at,
          'message_template_status_update',
        );
      const stored = async () =>
        (await owner.query('SELECT event, reason, category FROM whatsapp_template_status WHERE tenant_id = $1 AND waba_id = $2', [t.tenantId, wabaId])).rows;

      const [paused] = await ingest(status('PAUSED', time));
      expect(await processInboundEvent(app, paused!)).toEqual({
        result: 'template',
        tenantIds: [t.tenantId],
        template: { name: 'seguimiento_consulta', language: 'es', event: 'PAUSED', reason: 'NONE', category: 'UTILITY' },
      });
      expect(await stored()).toEqual([{ event: 'PAUSED', reason: 'NONE', category: 'UTILITY' }]);

      const [old] = await ingest(status('APPROVED', time - 3600));
      expect(await processInboundEvent(app, old!)).toMatchObject({ result: 'template', tenantIds: [] });
      expect((await stored())[0].event).toBe('PAUSED');

      const [back] = await ingest(status('REINSTATED', time + 60));
      await processInboundEvent(app, back!);
      expect((await stored())[0].event).toBe('REINSTATED');
    });

    it('guarda el límite de conversaciones por día que avisa Meta para el número', async () => {
      const time = Math.floor(Date.now() / 1000) - 600;
      const limit = (tier: string, at: number) =>
        accountUpdateWebhook({ display_phone_number: '15550783881', event: 'THROUGHPUT_UPGRADE', max_daily_conversations_per_business: tier }, wabaId, at, 'phone_number_quality_update');
      const [up] = await ingest(limit('TIER_10K', time));
      expect(await processInboundEvent(app, up!)).toMatchObject({ result: 'account', notice: { type: 'limit', limit: 'TIER_10K' } });
      expect((await account()).messaging_limit).toBe('TIER_10K');
      const [old] = await ingest(limit('TIER_250', time - 3600));
      await processInboundEvent(app, old!);
      expect((await account()).messaging_limit).toBe('TIER_10K');
    });
  });

  describe('agenda de la app WhatsApp Business', () => {
    const sync = (items: Record<string, unknown>[]) => stateSyncWebhook(items, t.phoneNumberId);
    const contactOf = async (phone: string) =>
      withTenant(app, t.tenantId, async (c) =>
        (
          await c.query(
            `SELECT ct.name, ci.profile FROM contact_identities ci JOIN contacts ct ON ct.id = ci.contact_id
              WHERE ci.channel = 'whatsapp' AND ci.external_user_id = $1`,
            [phone],
          )
        ).rows[0],
      );

    it('usa el nombre de la agenda, sin pisar uno cambiado en el panel, y lo quita al borrarlo', async () => {
      // Cliente que ya escribió: tenía el nombre de su perfil de WhatsApp.
      const [m] = await ingest(webhook({ from: '584140000301', timestamp: nowTs() }));
      await processInboundEvent(app, m!);
      expect((await contactOf('584140000301')).name).toBe('Cliente Prueba');

      const ts = Math.floor(Date.now() / 1000);
      const [a] = await ingest(sync([{ type: 'contact', action: 'add', contact: { full_name: 'Carmen Obra Pirineos', phone_number: '584140000301' }, metadata: { timestamp: String(ts) } }]));
      expect(await processInboundEvent(app, a!)).toMatchObject({ result: 'contact', tenantId: t.tenantId });
      expect(await contactOf('584140000301')).toMatchObject({ name: 'Carmen Obra Pirineos', profile: { name: 'Cliente Prueba', agendaName: 'Carmen Obra Pirineos' } });

      // Alguien lo renombró en el panel: la agenda ya no lo cambia.
      await owner.query(
        `UPDATE contacts SET name = 'Carmen (arquitecta)' WHERE id = (SELECT contact_id FROM contact_identities WHERE external_user_id = '584140000301' AND tenant_id = $1)`,
        [t.tenantId],
      );
      const [b] = await ingest(sync([{ type: 'contact', action: 'add', contact: { full_name: 'Carmen P.', phone_number: '584140000301' }, metadata: { timestamp: String(ts + 1) } }]));
      await processInboundEvent(app, b!);
      expect(await contactOf('584140000301')).toMatchObject({ name: 'Carmen (arquitecta)', profile: { agendaName: 'Carmen P.' } });

      const [r] = await ingest(sync([{ type: 'contact', action: 'remove', contact: { phone_number: '584140000301' }, metadata: { timestamp: String(ts + 2) } }]));
      await processInboundEvent(app, r!);
      const after = await contactOf('584140000301');
      expect(after.profile.agendaName).toBeUndefined();
      expect(after.name).toBe('Carmen (arquitecta)');
    });

    it('un contacto de la agenda que nunca escribió queda creado, sin conversación', async () => {
      const [a] = await ingest(sync([{ type: 'contact', action: 'add', contact: { full_name: 'Ferretería El Tornillo', phone_number: '584140000302' }, metadata: { timestamp: String(Math.floor(Date.now() / 1000)) } }]));
      const out = await processInboundEvent(app, a!);
      if (out.result !== 'contact' || !out.contactId) throw new Error('se esperaba un contacto');
      expect((await contactOf('584140000302')).name).toBe('Ferretería El Tornillo');
      const convs = await withTenant(app, t.tenantId, async (c) => (await c.query('SELECT 1 FROM conversations WHERE contact_id = $1', [out.contactId])).rowCount);
      expect(convs).toBe(0);
    });
  });

  describe('ediciones y borrados', () => {
    /** Mensaje de edición o borrado del cliente, como lo manda Meta. */
    function change(type: 'edit' | 'revoke', original: string, from: string, text?: string, ts = nowTs()) {
      const payload = webhook({ from, timestamp: ts });
      const value = payload.entry[0]!.changes[0]!.value as { messages: Record<string, unknown>[] };
      const id = `wamid.CH${Date.now()}${++seq}`;
      value.messages = [
        type === 'edit'
          ? { from, id, timestamp: ts, type, edit: { original_message_id: original, message: { text: { body: text } } } }
          : { from, id, timestamp: ts, type, revoke: { original_message_id: original } },
      ];
      return payload;
    }

    it('aplica la edición del cliente al mensaje original sin despertar al bot', async () => {
      const original = webhook({ from: '584140000301', timestamp: nowTs(), body: 'Necesito 10 cajas' });
      const originalId = (original.entry[0]!.changes[0]!.value as { messages: { id: string }[] }).messages[0]!.id;
      const [inId] = await ingest(original);
      const m = await processInboundEvent(app, inId!);
      if (m.result !== 'message') throw new Error('se esperaba un mensaje');

      const [editId] = await ingest(change('edit', originalId, '584140000301', 'Necesito 12 cajas'));
      expect(await processInboundEvent(app, editId!)).toEqual({ result: 'edited', tenantId: t.tenantId, conversationId: m.conversationId });
      const row = await withTenant(app, t.tenantId, async (c) => (await c.query('SELECT body, edited_at, deleted_at FROM messages WHERE id = $1', [m.messageId])).rows[0]);
      expect(row.body).toBe('Necesito 12 cajas');
      expect(row.edited_at).not.toBeNull();
      expect(row.deleted_at).toBeNull();

      const [revokeId] = await ingest(change('revoke', originalId, '584140000301'));
      expect(await processInboundEvent(app, revokeId!)).toMatchObject({ result: 'edited' });
      const gone = await withTenant(app, t.tenantId, async (c) => (await c.query('SELECT body, deleted_at FROM messages WHERE id = $1', [m.messageId])).rows[0]);
      expect(gone.body).toBeNull();
      expect(gone.deleted_at).not.toBeNull();
    });

    it('una edición vieja que llega tarde no pisa a la más nueva', async () => {
      const original = webhook({ from: '584140000304', timestamp: nowTs(), body: 'Quiero 10' });
      const originalId = (original.entry[0]!.changes[0]!.value as { messages: { id: string }[] }).messages[0]!.id;
      const [inId] = await ingest(original);
      const m = await processInboundEvent(app, inId!);
      if (m.result !== 'message') throw new Error('se esperaba un mensaje');
      const t0 = Math.floor(Date.now() / 1000);
      const [newer] = await ingest(change('edit', originalId, '584140000304', 'Quiero 14', String(t0 + 60)));
      const [older] = await ingest(change('edit', originalId, '584140000304', 'Quiero 12', String(t0 + 30)));
      await processInboundEvent(app, newer!);
      expect(await processInboundEvent(app, older!)).toMatchObject({ result: 'edited' });
      const row = await withTenant(app, t.tenantId, async (c) => (await c.query('SELECT body, edited_at FROM messages WHERE id = $1', [m.messageId])).rows[0]);
      expect(row.body).toBe('Quiero 14');
      expect(new Date(row.edited_at).getTime()).toBe((t0 + 60) * 1000);
    });

    it('aplica el borrado que hace el asesor desde la app y ignora cambios a mensajes que no están guardados', async () => {
      const [echoId] = await ingest(echo({ to: '584140000302', id: 'wamid.ECHO-DEL' }));
      await processInboundEvent(app, echoId!);
      const revoke = echoWebhook([
        { from: '584140000000', to: '584140000302', id: `wamid.R${Date.now()}`, timestamp: nowTs(), type: 'revoke', revoke: { original_message_id: 'wamid.ECHO-DEL' } },
      ]);
      (revoke.entry[0]!.changes[0]!.value as { metadata: { phone_number_id: string } }).metadata.phone_number_id = t.phoneNumberId;
      const [rId] = await ingest(revoke);
      expect(await processInboundEvent(app, rId!)).toMatchObject({ result: 'edited' });
      const row = await withTenant(app, t.tenantId, async (c) => (await c.query(`SELECT deleted_at FROM messages WHERE external_message_id = 'wamid.ECHO-DEL'`)).rows[0]);
      expect(row.deleted_at).not.toBeNull();

      const [unknown] = await ingest(change('edit', 'wamid.NO-EXISTE', '584140000303', 'x'));
      expect(await processInboundEvent(app, unknown!)).toEqual({ result: 'ignored', reason: 'edición de un mensaje que no está guardado' });
    });
  });

  describe('Messenger e Instagram', () => {
    let pageId: string;
    beforeAll(async () => {
      pageId = String(Date.now());
      await owner.query(`INSERT INTO channel_accounts (tenant_id, channel, external_account_id) VALUES ($1, 'messenger', $2)`, [t.tenantId, pageId]);
    });
    afterAll(async () => {
      await owner.query('DELETE FROM webhook_events WHERE channel_external_account_id = $1', [pageId]);
    });

    const page = (messaging: unknown[]) => ({ object: 'page', entry: [{ id: pageId, time: Date.now(), messaging }] });
    async function ingestMeta(payload: unknown) {
      const ids: string[] = [];
      for (const e of parseMetaMessagingWebhook(payload)) {
        const id = await insertWebhookEvent(app, e, payload);
        if (id) ids.push(id);
      }
      return ids;
    }

    it('crea el contacto por su PSID (sin teléfono) y abre la ventana', async () => {
      const [id] = await ingestMeta(page([{ sender: { id: '9001' }, recipient: { id: pageId }, timestamp: Date.now(), message: { mid: `m_${Date.now()}`, text: 'Hola' } }]));
      const m = await processInboundEvent(app, id!);
      if (m.result !== 'message') throw new Error('se esperaba un mensaje');
      expect(m.mode).toBe('bot');
      const contact = await withTenant(app, t.tenantId, async (c) =>
        (await c.query(`SELECT ct.phone, ci.channel, ci.external_user_id FROM contacts ct JOIN contact_identities ci ON ci.contact_id = ct.id
                         JOIN conversations cv ON cv.contact_id = ct.id WHERE cv.id = $1`, [m.conversationId])).rows[0],
      );
      expect(contact).toEqual({ phone: null, channel: 'messenger', external_user_id: '9001' });
      expect((await conversation(m.conversationId)).window_expires_at).not.toBeNull();
    });

    it('una copia con el mismo texto que el sistema acaba de mandar no calla al bot; una escrita a mano sí', async () => {
      const [id] = await ingestMeta(page([{ sender: { id: '9002' }, recipient: { id: pageId }, timestamp: Date.now(), message: { mid: `m_a${Date.now()}`, text: 'Precio?' } }]));
      const m = await processInboundEvent(app, id!);
      if (m.result !== 'message') throw new Error('se esperaba un mensaje');
      await withTenant(app, t.tenantId, (c) =>
        c.query(
          `INSERT INTO outbound_messages (tenant_id, conversation_id, idempotency_key, channel, payload, status)
           VALUES ($1, $2, $3, 'messenger', $4, 'sending')`,
          [t.tenantId, m.conversationId, `k-meta-${Date.now()}`, JSON.stringify({ kind: 'text', text: 'El precio lo da un asesor.', to: '9002', author: 'bot' })],
        ),
      );
      const echoOf = (mid: string, text: string) => page([{ sender: { id: pageId }, recipient: { id: '9002' }, timestamp: Date.now(), message: { mid, text, is_echo: true } }]);
      const [own] = await ingestMeta(echoOf(`m_own${Date.now()}`, 'El precio lo da un asesor.'));
      expect(await processInboundEvent(app, own!)).toEqual({ result: 'ignored', reason: 'copia de un mensaje enviado por la API' });
      expect((await conversation(m.conversationId)).mode).toBe('bot');

      const [manual] = await ingestMeta(echoOf(`m_man${Date.now()}`, 'Hola, soy Ana de la tienda'));
      expect(await processInboundEvent(app, manual!)).toMatchObject({ result: 'agent_echo', conversationId: m.conversationId });
      expect((await conversation(m.conversationId)).mode).toBe('human');
    });

    it('si el asesor escribe lo mismo que el bot ya mandó (y guardó su id), cuenta como del asesor', async () => {
      const [id] = await ingestMeta(page([{ sender: { id: '9003' }, recipient: { id: pageId }, timestamp: Date.now(), message: { mid: `m_b${Date.now()}`, text: 'Gracias' } }]));
      const m = await processInboundEvent(app, id!);
      if (m.result !== 'message') throw new Error('se esperaba un mensaje');
      await withTenant(app, t.tenantId, (c) =>
        c.query(
          `INSERT INTO outbound_messages (tenant_id, conversation_id, idempotency_key, channel, payload, status, external_message_id)
           VALUES ($1, $2, $3, 'messenger', $4, 'sent', $5)`,
          [t.tenantId, m.conversationId, `k-meta-ok-${Date.now()}`, JSON.stringify({ kind: 'text', text: 'Ok', to: '9003', author: 'bot' }), `m_bot${Date.now()}`],
        ),
      );
      const [manual] = await ingestMeta(page([{ sender: { id: pageId }, recipient: { id: '9003' }, timestamp: Date.now(), message: { mid: `m_ok${Date.now()}`, text: 'Ok', is_echo: true } }]));
      expect(await processInboundEvent(app, manual!)).toMatchObject({ result: 'agent_echo', conversationId: m.conversationId });
    });
  });

  describe('Instagram: historias, comentarios y respuesta privada', () => {
    const masterKey = randomBytes(32);
    const igId = `1784${Date.now()}`;
    const igPage = `${Date.now()}7`;
    let igAccount: string;
    beforeAll(async () => {
      igAccount = (
        await owner.query<{ id: string }>(`INSERT INTO channel_accounts (tenant_id, channel, external_account_id, display_name) VALUES ($1, 'instagram', $2, '@tienda') RETURNING id`, [
          t.tenantId,
          igId,
        ])
      ).rows[0]!.id;
      await owner.query('UPDATE channel_accounts SET credentials_enc = $2 WHERE id = $1', [
        igAccount,
        encryptCredentials(JSON.stringify({ accessToken: 'PAGE-TOKEN', pageId: igPage }), masterKey, igAccount),
      ]);
    });
    afterAll(async () => {
      await owner.query('DELETE FROM webhook_events WHERE channel_external_account_id = $1', [igId]);
      await owner.query('DELETE FROM comment_settings WHERE tenant_id = $1', [t.tenantId]);
    });
    const ig = (messaging: unknown[]) => ({ object: 'instagram', entry: [{ id: igId, time: Date.now(), messaging }] });
    async function ingestIg(payload: unknown) {
      const ids: string[] = [];
      for (const e of parseMetaMessagingWebhook(payload)) {
        const id = await insertWebhookEvent(app, e, payload);
        if (id) ids.push(id);
      }
      return ids;
    }

    it('guarda la respuesta a una historia y la mención como mensajes del cliente, con la historia', async () => {
      const [replyId] = await ingestIg(ig([{ sender: { id: '7001' }, recipient: { id: igId }, timestamp: Date.now(), message: { mid: `m_s${Date.now()}`, text: '¿Ese piso lo tienen?', reply_to: { story: { url: 'https://lookaside.fbsbx.com/h', id: 'S1' } } } }]));
      const r = await processInboundEvent(app, replyId!);
      if (r.result !== 'message') throw new Error('se esperaba un mensaje');
      const [mentionId] = await ingestIg(ig([{ sender: { id: '7001' }, recipient: { id: igId }, timestamp: Date.now(), message: { mid: `m_m${Date.now()}`, attachments: [{ type: 'story_mention', payload: { url: 'https://lookaside.fbsbx.com/m' } }] } }]));
      const m = await processInboundEvent(app, mentionId!);
      if (m.result !== 'message') throw new Error('se esperaba un mensaje');
      const rows = (await owner.query(`SELECT type, body, attachments FROM messages WHERE conversation_id = $1 ORDER BY seq`, [r.conversationId])).rows;
      expect(rows).toEqual([
        { type: 'text', body: '¿Ese piso lo tienen?', attachments: [{ story: { kind: 'reply', url: 'https://lookaside.fbsbx.com/h', id: 'S1' } }] },
        { type: 'story_mention', body: null, attachments: [{ story: { kind: 'mention', url: 'https://lookaside.fbsbx.com/m' } }] },
      ]);
    });

    it('guarda los comentarios una sola vez y, si está activado, el bot contesta por privado y abre la conversación', async () => {
      const comment = (id: string, text: string) => ({
        object: 'instagram',
        entry: [{ id: igId, time: Math.floor(Date.now() / 1000), changes: [{ field: 'comments', value: { id, text, from: { id: 'IGU1', username: 'ana.p' }, media: { id: 'M1', media_product_type: 'FEED' } } }] }],
      });
      const cid = `17890${Date.now()}`;
      const [first] = await ingestIg(comment(cid, '¿Precio?'));
      const out = await processInboundEvent(app, first!);
      expect(out).toMatchObject({ result: 'comment', tenantId: t.tenantId, commentId: expect.any(String) });
      if (out.result !== 'comment') return;
      // El mismo aviso otra vez (otro webhook con el mismo comentario): no se duplica.
      await owner.query('DELETE FROM webhook_events WHERE external_event_id = $1', [`comment:${cid}`]);
      const [again] = await ingestIg(comment(cid, '¿Precio?'));
      expect(await processInboundEvent(app, again!)).toMatchObject({ result: 'comment', commentId: null });

      const calls: { url: string; body: unknown }[] = [];
      const graph = async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
        return new Response(JSON.stringify({ recipient_id: '7002', message_id: 'm_priv1' }), { status: 200 });
      };
      const deps = { pool: app, masterKey, graphApiVersion: 'v27.0', fetch: graph as typeof fetch };
      // Sin activar, no contesta.
      expect(await autoReplyComment(deps, t.tenantId, out.commentId!)).toEqual({ result: 'skipped', reason: 'disabled' });
      await owner.query(`INSERT INTO comment_settings (tenant_id, auto_reply, reply_text) VALUES ($1, true, '¡Hola! Te escribimos por aquí.')`, [t.tenantId]);
      const replied = await autoReplyComment(deps, t.tenantId, out.commentId!);
      expect(replied).toEqual({ result: 'replied', conversationId: expect.any(String) });
      expect(calls[0]).toEqual({ url: `https://graph.facebook.com/v27.0/${igPage}/messages`, body: { recipient: { comment_id: cid }, message: { text: '¡Hola! Te escribimos por aquí.' } } });
      // Una sola respuesta privada por comentario.
      expect(await autoReplyComment(deps, t.tenantId, out.commentId!)).toEqual({ result: 'skipped', reason: 'not_pending' });

      if (replied.result !== 'replied') return;
      const conv = (await owner.query('SELECT c.last_inbound_at, ci.external_user_id, ct.name FROM conversations c JOIN contacts ct ON ct.id = c.contact_id JOIN contact_identities ci ON ci.contact_id = ct.id WHERE c.id = $1', [replied.conversationId])).rows[0];
      expect(conv).toEqual({ last_inbound_at: null, external_user_id: '7002', name: '@ana.p' });
      const msg = (await owner.query('SELECT author, body, external_message_id, attachments FROM messages WHERE conversation_id = $1', [replied.conversationId])).rows[0];
      expect(msg).toEqual({ author: 'bot', body: '¡Hola! Te escribimos por aquí.', external_message_id: 'm_priv1', attachments: [{ commentReply: true, commentText: '¿Precio?' }] });
      expect((await owner.query('SELECT status, conversation_id FROM social_comments WHERE id = $1', [out.commentId])).rows[0]).toEqual({ status: 'replied', conversation_id: replied.conversationId });

      // Si el cliente contesta, sigue la misma conversación (ya con la ventana abierta).
      const [answer] = await ingestIg(ig([{ sender: { id: '7002' }, recipient: { id: igId }, timestamp: Date.now(), message: { mid: `m_r${Date.now()}`, text: 'Hola, quería el precio del piso' } }]));
      expect(await processInboundEvent(app, answer!)).toMatchObject({ result: 'message', conversationId: replied.conversationId });
    });

    it('si Meta rechaza la respuesta privada, el comentario queda para un asesor con el motivo', async () => {
      const cid = `17891${Date.now()}`;
      const [id] = await ingestIg({
        object: 'instagram',
        entry: [{ id: igId, time: Math.floor(Date.now() / 1000), changes: [{ field: 'comments', value: { id: cid, text: 'Lindo', from: { id: 'IGU2' } } }] }],
      });
      const out = await processInboundEvent(app, id!);
      if (out.result !== 'comment') throw new Error('se esperaba un comentario');
      const failing = async () => new Response(JSON.stringify({ error: { code: 10900, message: 'Activity already replied to' } }), { status: 400 });
      const r = await autoReplyComment({ pool: app, masterKey, graphApiVersion: 'v27.0', fetch: failing as typeof fetch }, t.tenantId, out.commentId!);
      expect(r).toMatchObject({ result: 'failed', error: expect.stringContaining('already replied') });
      expect((await owner.query('SELECT status, reply_error FROM social_comments WHERE id = $1', [out.commentId])).rows[0]).toMatchObject({ status: 'failed' });
    });

    it('una cita o reacción a la foto (enviada con su texto aparte) se enlaza al mensaje de la foto', async () => {
      const [hi] = await ingestIg(ig([{ sender: { id: '7003' }, recipient: { id: igId }, timestamp: Date.now(), message: { mid: `m_hi${Date.now()}`, text: 'Hola' } }]));
      const h = await processInboundEvent(app, hi!);
      if (h.result !== 'message') throw new Error('se esperaba un mensaje');
      // La foto salió en dos partes: la foto (m_foto) y el texto (m_texto, que queda como principal).
      const photo = (
        await owner.query<{ id: string }>(
          `INSERT INTO messages (tenant_id, conversation_id, direction, author, type, body, external_message_id, alt_external_ids) VALUES ($1, $2, 'out', 'bot', 'image', 'Roble', $3, $4) RETURNING id`,
          [t.tenantId, h.conversationId, `m_texto${Date.now()}`, [`m_foto${Date.now()}`, `m_texto${Date.now()}`]],
        )
      ).rows[0]!.id;
      const photoMid = (await owner.query<{ alt_external_ids: string[] }>('SELECT alt_external_ids FROM messages WHERE id = $1', [photo])).rows[0]!.alt_external_ids[0]!;
      const [q] = await ingestIg(ig([{ sender: { id: '7003' }, recipient: { id: igId }, timestamp: Date.now(), message: { mid: `m_q${Date.now()}`, text: '¿Y esta?', reply_to: { mid: photoMid } } }]));
      const quoted = await processInboundEvent(app, q!);
      if (quoted.result !== 'message') throw new Error('se esperaba un mensaje');
      expect((await owner.query('SELECT reply_to_message_id FROM messages WHERE id = $1', [quoted.messageId])).rows[0].reply_to_message_id).toBe(photo);
      const [react] = await ingestIg(ig([{ sender: { id: '7003' }, recipient: { id: igId }, timestamp: Date.now(), reaction: { mid: photoMid, action: 'react', emoji: '❤️' } }]));
      await processInboundEvent(app, react!);
      expect((await owner.query('SELECT customer_reaction FROM messages WHERE id = $1', [photo])).rows[0].customer_reaction).toBe('❤️');
    });
  });
});
