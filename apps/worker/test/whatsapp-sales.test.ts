import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import sharp from 'sharp';
import { encryptCredentials } from '@zenith/core';
import { parseWhatsAppWebhook } from '@zenith/channel-whatsapp';
import { insertWebhookEvent, withTenant, type Pool } from '@zenith/db';
import { normalizeImage, syncProducts, type ProductInput } from '@zenith/catalog';
import { processInboundEvent } from '../src/inbound.js';
import { processBrainJob } from '../src/brain-job.js';
import { processOutbound } from '../src/outbound.js';
import { createCatalogReader } from '../src/catalog-reader.js';
import { hasDb, seedTenant, setupDb } from '../../../packages/db/test/helpers.js';
import { textWebhook } from '../../../packages/channel-whatsapp/test/fixtures.js';
import { scriptedLlm, text, tool } from '../../../packages/brain/test/fake-llm.js';
import moraMora from '../../../config/tenants/inversiones-mora-mora.json' with { type: 'json' };

const masterKey = randomBytes(32);

const tile = (externalId: string, name: string, extra: Partial<ProductInput> = {}): ProductInput => ({
  externalId,
  name,
  category: 'ceramicas',
  categoryName: 'Cerámicas',
  description: null,
  format: '60x60/1.80m²/5 Piezas',
  pieceWidthCm: 60,
  pieceLengthCm: 60,
  areaPerBoxM2: 1.8,
  piecesPerBox: 5,
  attributes: { surface: 'Piso' },
  price: null,
  currency: null,
  onOffer: false,
  inVisualizer: false,
  ...extra,
});

/**
 * WhatsApp de punta a punta en el worker: carrusel, catálogo de Meta con carrito (y su respaldo),
 * botón de enlace, formulario de cotización y los pedidos que llegan del carrito.
 */
describe.skipIf(!hasDb)('WhatsApp: carrusel, carrito, enlace y formulario', () => {
  let owner: pg.Pool;
  let app: Pool;
  let t: Awaited<ReturnType<typeof seedTenant>>;
  let ids: { arbor: string; roble: string };
  let seq = 0;
  const imageUrl = (tenant: string, img: string) => `https://bot.test/media/p/${tenant}/${img}/1/x.jpg`;

  async function customer(message: Record<string, unknown>, from: string) {
    seq++;
    const payload = textWebhook({ id: `wamid.SALE${Date.now()}${seq}`, from, timestamp: String(Math.floor(Date.now() / 1000)) });
    const value = payload.entry[0]!.changes[0]!.value as { metadata: { phone_number_id: string }; messages: Record<string, unknown>[] };
    value.metadata.phone_number_id = t.phoneNumberId;
    value.messages[0] = { ...value.messages[0], ...message };
    const [event] = parseWhatsAppWebhook(payload);
    const id = await insertWebhookEvent(app, event!, payload);
    const outcome = await processInboundEvent(app, id!);
    if (outcome.result !== 'message') throw new Error(`se esperaba un mensaje, llegó ${outcome.result}`);
    return outcome;
  }
  const says = (body: string, from: string) => customer({ type: 'text', text: { body } }, from);

  /** Meta de mentira: guarda cada cuerpo y deja decidir la respuesta. */
  function meta(answer: (body: Record<string, unknown>) => Response | null = () => null) {
    const bodies: Record<string, unknown>[] = [];
    const f = vi.fn<typeof fetch>(async (url, init) => {
      if (new URL(String(url)).pathname.endsWith('/media')) return new Response(JSON.stringify({ id: `media-${++seq}` }));
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (body.status === 'read') return new Response(JSON.stringify({ success: true }));
      bodies.push(body);
      return answer(body) ?? new Response(JSON.stringify({ messages: [{ id: `wamid.OUT${++seq}` }] }));
    });
    return { f, bodies };
  }
  const deps = (f: typeof fetch) => ({ pool: app, masterKey, graphApiVersion: 'v27.0', fetch: f, productImageUrl: imageUrl });

  beforeAll(async () => {
    ({ owner, app } = await setupDb());
    t = await seedTenant(owner, 'wa-sales');
    const settings = structuredClone(moraMora.settings) as { business: { website: string | null } };
    settings.business.website = 'https://moramora.test';
    await owner.query('UPDATE tenants SET settings = $2 WHERE id = $1', [t.tenantId, JSON.stringify(settings)]);
    await owner.query('UPDATE channel_accounts SET credentials_enc = $2 WHERE id = $1', [
      t.channelAccountId,
      encryptCredentials(JSON.stringify({ accessToken: 'token-prueba' }), masterKey, t.channelAccountId),
    ]);
    const jpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#a07850' } }).jpeg().toBuffer();
    const photo = await normalizeImage(`data:image/jpeg;base64,${jpeg.toString('base64')}`);
    await withTenant(app, t.tenantId, (c) =>
      syncProducts(c, t.tenantId, 'imm_store', [tile('1', 'Arbor Dual', { images: [photo!] }), tile('2', 'Roble Natural', { images: [photo!] })]),
    );
    await owner.query(`UPDATE products SET sku = 'SKU-' || external_id WHERE tenant_id = $1`, [t.tenantId]);
    const reader = createCatalogReader(app, t.tenantId);
    const find = async (q: string) => (await reader.search({ text: q, category: null, surface: null, usage: null, limit: 1 }))[0]!.id;
    ids = { arbor: await find('arbor'), roble: await find('roble') };
  });

  afterAll(async () => {
    if (t) {
      await owner.query('DELETE FROM webhook_events WHERE channel_external_account_id = $1', [t.phoneNumberId]);
      await owner.query('DELETE FROM tenants WHERE id = $1', [t.tenantId]);
    }
    await owner?.end();
    await app?.end();
  });

  const photosTurn = async (from: string, carousel = true) => {
    const msg = await says('Quiero ver pisos de madera', from);
    const turn = await processBrainJob(
      { pool: app, carousel, llm: scriptedLlm([tool('enviar_fotos', { producto_ids: [ids.arbor, ids.roble] }), text('Le muestro dos opciones.')]).llm },
      { tenantId: t.tenantId, conversationId: msg.conversationId, triggerMessageId: msg.messageId },
    );
    if (turn.result !== 'replied') throw new Error('se esperaba respuesta');
    return turn;
  };

  it('carrusel: las fotos salen en un carrusel de WhatsApp y el botón trae el texto para el bot', async () => {
    await owner.query('UPDATE channel_accounts SET wa_catalog_id = NULL, wa_catalog_cart = false WHERE id = $1', [t.channelAccountId]);
    const turn = await photosTurn('584141239001');
    const { f, bodies } = meta();
    const sent = await processOutbound(deps(f), { tenantId: t.tenantId, outboundMessageIds: turn.outboundMessageIds });
    expect(sent.map((r) => r.result)).toEqual(['sent', 'sent']);
    const carousel = bodies[0]!.interactive as { type: string; action: { cards: { header: { image: { link: string } }; body: { text: string }; action: { buttons: { quick_reply: { id: string } }[] } }[] } };
    expect(carousel.type).toBe('carousel');
    expect(carousel.action.cards).toHaveLength(2);
    expect(carousel.action.cards[0]!.header.image.link).toMatch(/^https:\/\/bot\.test\/media\/p\//);
    expect(carousel.action.cards[0]!.body.text).toBe('*Arbor Dual*\n60x60/1.80m²/5 Piezas · Cerámicas');
    expect(carousel.action.cards[0]!.action.buttons.map((b) => b.quick_reply.id)).toEqual(['msg:Me interesa: Arbor Dual', 'msg:Muéstrame otros parecidos a Arbor Dual']);
    expect(bodies[1]).toMatchObject({ type: 'text', text: { body: 'Le muestro dos opciones.' } });
    // Sin url pública (sin carrusel) salen las fotos una por una.
    const plain = await photosTurn('584141239002', false);
    expect(plain.outboundMessageIds).toHaveLength(3);
  });

  it('catálogo con carrito: los productos salen con su código; si Meta no los tiene, sale el carrusel', async () => {
    await owner.query(`UPDATE channel_accounts SET wa_catalog_id = '4455', wa_catalog_cart = true WHERE id = $1`, [t.channelAccountId]);
    // Sin código, va su id del catálogo de la tienda.
    await owner.query(`UPDATE products SET sku = NULL WHERE tenant_id = $1 AND external_id = '2'`, [t.tenantId]);
    const turn = await photosTurn('584141239003');
    await owner.query(`UPDATE products SET sku = 'SKU-2' WHERE tenant_id = $1 AND external_id = '2'`, [t.tenantId]);
    const { f, bodies } = meta();
    await processOutbound(deps(f), { tenantId: t.tenantId, outboundMessageIds: turn.outboundMessageIds });
    expect(bodies[0]!.interactive).toMatchObject({
      type: 'product_list',
      action: { catalog_id: '4455', sections: [{ product_items: [{ product_retailer_id: 'SKU-1' }, { product_retailer_id: '2' }] }] },
    });

    const again = await photosTurn('584141239004');
    const missing = meta((b) =>
      (b.interactive as { type?: string } | undefined)?.type === 'product_list'
        ? new Response(JSON.stringify({ error: { code: 131009, message: 'Ningún producto está en el catálogo' } }), { status: 400 })
        : null,
    );
    const out = await processOutbound(deps(missing.f), { tenantId: t.tenantId, outboundMessageIds: again.outboundMessageIds });
    expect(out.map((r) => r.result)).toEqual(['sent', 'sent']);
    expect(missing.bodies.map((b) => (b.interactive as { type?: string } | undefined)?.type ?? b.type)).toEqual(['product_list', 'carousel', 'text']);
    await owner.query('UPDATE channel_accounts SET wa_catalog_id = NULL, wa_catalog_cart = false WHERE id = $1', [t.channelAccountId]);
  });

  it('pedido del carrito y pregunta desde un producto: llegan con el nombre del producto', async () => {
    const order = await customer(
      { type: 'order', order: { catalog_id: '4455', text: 'Para el sábado', product_items: [{ product_retailer_id: 'SKU-1', quantity: 4, item_price: 10, currency: 'USD' }, { product_retailer_id: 'SKU-X', quantity: 1 }] } },
      '584141239005',
    );
    const saved = (await owner.query<{ body: string; attachments: { order: { items: { name: string | null }[] } }[] }>('SELECT body, attachments FROM messages WHERE id = $1', [order.messageId])).rows[0]!;
    expect(saved.body).toBe('🛒 Pedido desde el catálogo\n- 4 × Arbor Dual\n- 1 × producto SKU-X\nNota: Para el sábado');
    expect(saved.attachments[0]!.order.items.map((i) => i.name)).toEqual(['Arbor Dual', null]);

    const asked = await customer(
      { type: 'text', text: { body: '¿Lo tienen en 60x60?' }, context: { from: '584140000000', id: 'wamid.P', referred_product: { catalog_id: '4455', product_retailer_id: 'SKU-2' } } },
      '584141239005',
    );
    const q = (await owner.query<{ body: string }>('SELECT body FROM messages WHERE id = $1', [asked.messageId])).rows[0]!;
    expect(q.body).toBe('[Sobre el producto «Roble Natural»] ¿Lo tienen en 60x60?');
  });

  it('botón de enlace: el enlace del mensaje del bot sale como botón "Ver en la web"', async () => {
    const msg = await says('¿Tienen página web?', '584141239006');
    const turn = await processBrainJob(
      { pool: app, llm: scriptedLlm([text('Sí, ahí está todo el catálogo: https://moramora.test/catalogo')]).llm },
      { tenantId: t.tenantId, conversationId: msg.conversationId, triggerMessageId: msg.messageId },
    );
    if (turn.result !== 'replied') throw new Error('se esperaba respuesta');
    const { f, bodies } = meta();
    await processOutbound(deps(f), { tenantId: t.tenantId, outboundMessageIds: turn.outboundMessageIds });
    expect(bodies[0]!.interactive).toEqual({
      type: 'cta_url',
      body: { text: 'Sí, ahí está todo el catálogo:' },
      action: { name: 'cta_url', parameters: { display_text: 'Ver en la web', url: 'https://moramora.test/catalogo' } },
    });
  });

  it('formulario de cotización: el bot lo manda una vez y las respuestas le llegan como texto', async () => {
    await owner.query(`UPDATE channel_accounts SET wa_quote_flow_id = '8080', wa_quote_flow_status = 'published' WHERE id = $1`, [t.channelAccountId]);
    const from = '584141239007';
    const msg = await says('¿Cuánto cuesta el Arbor Dual para 40 metros?', from);
    const first = scriptedLlm([tool('enviar_formulario_cotizacion', {}), text('Con gusto. Toque "Pedir cotización" y deje sus datos.')]);
    const turn = await processBrainJob({ pool: app, llm: first.llm }, { tenantId: t.tenantId, conversationId: msg.conversationId, triggerMessageId: msg.messageId });
    if (turn.result !== 'replied') throw new Error('se esperaba respuesta');
    expect(first.calls[0]!.tools?.map((x) => (x as { name?: string }).name)).toContain('enviar_formulario_cotizacion');
    const { f, bodies } = meta();
    await processOutbound(deps(f), { tenantId: t.tenantId, outboundMessageIds: turn.outboundMessageIds });
    expect(bodies.map((b) => (b.interactive as { type?: string } | undefined)?.type ?? b.type)).toEqual(['text', 'flow']);
    expect((bodies[1]!.interactive as { action: { parameters: { flow_id: string; flow_token: string } } }).action.parameters).toMatchObject({ flow_id: '8080', flow_token: 'cotizacion' });

    // El cliente lo llena: llega como texto y el bot ya no tiene la herramienta.
    const reply = await customer(
      {
        type: 'interactive',
        context: { from: '584140000000', id: 'wamid.F' },
        interactive: { type: 'nfm_reply', nfm_reply: { name: 'flow', body: 'Sent', response_json: JSON.stringify({ flow_token: 'cotizacion', nombre: 'Ana', producto: 'Arbor Dual', metros: '40', ciudad: 'Táriba' }) } },
      },
      from,
    );
    const second = scriptedLlm([tool('derivar_a_asesor', { motivo: 'precio', resumen: 'Ana, Arbor Dual, 40 m², Táriba' }), text('¡Gracias! Un asesor le pasa la cotización por aquí.')]);
    await processBrainJob({ pool: app, llm: second.llm }, { tenantId: t.tenantId, conversationId: reply.conversationId, triggerMessageId: reply.messageId });
    expect(second.calls[0]!.tools?.map((x) => (x as { name?: string }).name)).not.toContain('enviar_formulario_cotizacion');
    const history = JSON.stringify(second.calls[0]!.messages);
    expect(history).toContain('Nombre y apellido: Ana');
    await owner.query('UPDATE channel_accounts SET wa_quote_flow_id = NULL, wa_quote_flow_status = NULL WHERE id = $1', [t.channelAccountId]);
  });
});
