import { describe, expect, it, vi } from 'vitest';
import {
  createWhatsAppFlow,
  formResponseText,
  parseWhatsAppWebhook,
  QUOTE_FLOW,
  quoteFlowJson,
  sendWhatsAppCarousel,
  sendWhatsAppFlow,
  sendWhatsAppLink,
  sendWhatsAppProducts,
  WhatsAppSendError,
} from '../src/index.js';
import { PHONE_NUMBER_ID } from './fixtures.js';

const config = (f: typeof fetch) => ({ graphApiVersion: 'v27.0', phoneNumberId: PHONE_NUMBER_ID, accessToken: 'tok', fetch: f });

function capture() {
  const bodies: Record<string, unknown>[] = [];
  const f = vi.fn<typeof fetch>().mockImplementation(async (_u, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.OUT' }] }));
  });
  return { f, bodies };
}

/** Un mensaje del cliente, con la forma del webhook de WhatsApp. */
const inbound = (message: Record<string, unknown>) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: 'WABA_ID',
      changes: [
        {
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: { display_phone_number: '584140000000', phone_number_id: PHONE_NUMBER_ID },
            contacts: [{ profile: { name: 'Ana' }, wa_id: '584141112233' }],
            messages: [{ from: '584141112233', id: 'wamid.IN1', timestamp: '1763632800', ...message }],
          },
        },
      ],
    },
  ],
});

describe('WhatsApp: carrusel, enlace, productos y formulario (01/12/2026)', () => {
  it('carrusel: misma cantidad de botones en todas las tarjetas, texto de 160 con 2 saltos', async () => {
    const { f, bodies } = capture();
    await sendWhatsAppCarousel(config(f), '584141112233', {
      body: 'Desliza 👉',
      cards: [
        { imageUrl: 'https://bot.test/a.jpg', body: '*Arbor*\n60x60\nPiso\nExtra', buttons: [{ id: 'msg:Me interesa: Arbor', title: 'Me interesa' }, { id: 'msg:Parecidos', title: 'Ver parecidos' }] },
        { imageUrl: 'https://bot.test/b.jpg', body: 'x'.repeat(200), buttons: [{ id: 'msg:Me interesa: B', title: 'Me interesa' }] },
      ],
    });
    const it0 = bodies[0]!.interactive as { type: string; action: { cards: { card_index: number; header: unknown; body?: { text: string }; action: { buttons: unknown[] } }[] } };
    expect(it0.type).toBe('carousel');
    expect(it0.action.cards.map((c) => c.action.buttons.length)).toEqual([1, 1]);
    expect(it0.action.cards[0]).toMatchObject({ card_index: 0, header: { type: 'image', image: { link: 'https://bot.test/a.jpg' } }, body: { text: '*Arbor*\n60x60\nPiso Extra' } });
    expect(it0.action.cards[1]!.body!.text).toHaveLength(160);
    expect(it0.action.cards[0]!.action.buttons[0]).toEqual({ type: 'quick_reply', quick_reply: { id: 'msg:Me interesa: Arbor', title: 'Me interesa' } });
    await expect(sendWhatsAppCarousel(config(f), '584141112233', { body: 'x', cards: [{ imageUrl: 'https://bot.test/a.jpg', buttons: [{ id: 'a', title: 'A' }] }] })).rejects.toThrow('2 tarjetas');
    await expect(
      sendWhatsAppCarousel(config(f), '584141112233', {
        body: 'x',
        cards: [
          { imageUrl: '/local.jpg', buttons: [{ id: 'a', title: 'A' }] },
          { imageUrl: 'https://bot.test/b.jpg', buttons: [{ id: 'b', title: 'B' }] },
        ],
      }),
    ).rejects.toThrow('url');
  });

  it('botón de enlace: cta_url con botón de 20 y solo enlaces http(s)', async () => {
    const { f, bodies } = capture();
    await sendWhatsAppLink(config(f), '584141112233', { body: 'Pruébalo en tu espacio:', url: 'https://moramora.test/visualizador', button: 'Abrir el visualizador de pisos' });
    expect(bodies[0]!.interactive).toEqual({
      type: 'cta_url',
      body: { text: 'Pruébalo en tu espacio:' },
      action: { name: 'cta_url', parameters: { display_text: 'Abrir el visualizado', url: 'https://moramora.test/visualizador' } },
    });
    await expect(sendWhatsAppLink(config(f), '584141112233', { body: 'x', url: 'javascript:alert(1)', button: 'Abrir' })).rejects.toThrow(WhatsAppSendError);
  });

  it('productos: uno solo va como "product"; varios, como lista sin repetidos y hasta 30', async () => {
    const { f, bodies } = capture();
    await sendWhatsAppProducts(config(f), '584141112233', { catalogId: '123', header: 'Arbor', body: 'Mira', sections: [{ title: 'Productos', retailerIds: ['SKU1'] }] });
    expect(bodies[0]!.interactive).toEqual({ type: 'product', body: { text: 'Mira' }, action: { catalog_id: '123', product_retailer_id: 'SKU1' } });
    const ids = Array.from({ length: 40 }, (_, i) => `S${i}`);
    await sendWhatsAppProducts(config(f), '584141112233', { catalogId: '123', header: 'Productos para ti', body: 'Toca', sections: [{ title: 'Pisos', retailerIds: ['S0', 'S0', ...ids] }] });
    const list = bodies[1]!.interactive as { type: string; header: unknown; action: { sections: { product_items: unknown[] }[] } };
    expect(list.type).toBe('product_list');
    expect(list.header).toEqual({ type: 'text', text: 'Productos para ti' });
    expect(list.action.sections[0]!.product_items).toHaveLength(30);
    await expect(sendWhatsAppProducts(config(f), '584141112233', { catalogId: 'abc', header: '', body: 'x', sections: [{ title: '', retailerIds: ['a'] }] })).rejects.toThrow('catálogo');
  });

  it('formulario: mensaje "flow" versión 3, botón sin emojis y la pantalla de entrada', async () => {
    const { f, bodies } = capture();
    await sendWhatsAppFlow(config(f), '584141112233', { flowId: '555', body: 'Déjanos tus datos', cta: '📝 Pedir cotización', flowToken: 'cotizacion', screen: 'COTIZACION' });
    expect(bodies[0]!.interactive).toEqual({
      type: 'flow',
      body: { text: 'Déjanos tus datos' },
      action: {
        name: 'flow',
        parameters: {
          flow_message_version: '3',
          flow_id: '555',
          flow_cta: 'Pedir cotización',
          flow_token: 'cotizacion',
          flow_action: 'navigate',
          flow_action_payload: { screen: 'COTIZACION' },
        },
      },
    });
  });

  it('formulario de cotización: Flow JSON 7.3, etiquetas de 20 y botón que termina con las respuestas', () => {
    const json = quoteFlowJson('Déjanos tus datos') as { version: string; screens: { id: string; terminal: boolean; layout: { children: Record<string, unknown>[] } }[] };
    expect(json.version).toBe('7.3');
    expect(json.screens[0]).toMatchObject({ id: QUOTE_FLOW.screen, terminal: true });
    const children = json.screens[0]!.layout.children;
    for (const c of children) if (typeof c.label === 'string' && c.type !== 'Footer') expect((c.label as string).length).toBeLessThanOrEqual(20);
    const footer = children.at(-1)!;
    expect(footer).toMatchObject({ type: 'Footer', 'on-click-action': { name: 'complete' } });
    expect((footer['on-click-action'] as { payload: Record<string, string> }).payload).toMatchObject({ nombre: '${form.nombre}', uso: '${form.uso}' });
  });

  it('crear el formulario: publicado si Meta no encuentra errores; borrador con sus errores si los hay', async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    let errors: unknown[] = [];
    const f = vi.fn<typeof fetch>().mockImplementation(async (u, init) => {
      calls.push({ url: String(u), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ id: '777', success: true, validation_errors: errors }));
    });
    const g = { graphApiVersion: 'v27.0', fetch: f };
    const flow = { name: 'Cotización', categories: ['LEAD_GENERATION' as const], json: quoteFlowJson(''), publish: true };
    expect(await createWhatsAppFlow(g, 'tok', '999', flow)).toEqual({ id: '777', published: true, errors: [] });
    expect(calls[0]!.url).toBe('https://graph.facebook.com/v27.0/999/flows');
    expect(JSON.parse(String(calls[0]!.body.flow_json))).toMatchObject({ version: '7.3' });
    errors = [{ error: 'INVALID_PROPERTY', message: 'Falta algo' }];
    expect(await createWhatsAppFlow(g, 'tok', '999', flow)).toEqual({ id: '777', published: false, errors: ['Falta algo'] });
    await expect(createWhatsAppFlow(g, 'tok', '../x', flow)).rejects.toThrow('inválido');
  });

  it('respuestas del formulario: texto ordenado con etiquetas, sin campos vacíos', () => {
    const r = formResponseText(JSON.stringify({ flow_token: 'cotizacion', ciudad: 'San Cristóbal', nombre: 'Ana Pérez', producto: 'Porcelanato', metros: '45', uso: 'piso', comentarios: '' }));
    expect(r).toEqual({
      token: 'cotizacion',
      fields: { ciudad: 'San Cristóbal', nombre: 'Ana Pérez', producto: 'Porcelanato', metros: '45', uso: 'piso' },
      text: '📝 Formulario de cotización\nNombre y apellido: Ana Pérez\nProducto que buscas: Porcelanato\nMetros cuadrados: 45\n¿Para dónde es?: Piso\nCiudad o zona: San Cristóbal',
    });
    expect(formResponseText('no es json')).toBeNull();
  });

  it('lee lo que manda el cliente: botón del carrusel, formulario, pedido y pregunta desde un producto', () => {
    const [carousel] = parseWhatsAppWebhook(inbound({ type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'msg:Me interesa: Arbor', title: 'Me interesa' } } }));
    expect(carousel).toMatchObject({ kind: 'message', text: 'Me interesa: Arbor' });
    const [plain] = parseWhatsAppWebhook(inbound({ type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'opcion:1', title: 'Piso' } } }));
    expect(plain).toMatchObject({ text: 'Piso' });

    const [form] = parseWhatsAppWebhook(
      inbound({
        type: 'interactive',
        context: { from: '584140000000', id: 'wamid.FORM' },
        interactive: { type: 'nfm_reply', nfm_reply: { name: 'flow', body: 'Sent', response_json: JSON.stringify({ flow_token: 'cotizacion', nombre: 'Ana', producto: 'Arbor', ciudad: 'Táriba' }) } },
      }),
    );
    expect(form).toMatchObject({ kind: 'message', form: { token: 'cotizacion', fields: { nombre: 'Ana' } } });
    expect(form!.text).toContain('Nombre y apellido: Ana');

    const [order] = parseWhatsAppWebhook(
      inbound({
        type: 'order',
        order: { catalog_id: '123', text: 'Para el lunes', product_items: [{ product_retailer_id: 'SKU1', quantity: 3, item_price: 30, currency: 'USD' }, { quantity: 1 }] },
      }),
    );
    expect(order).toMatchObject({ kind: 'message', order: { catalogId: '123', items: [{ retailerId: 'SKU1', quantity: 3 }], note: 'Para el lunes' } });
    expect(order!.text).toBe('🛒 Pedido desde el catálogo\n- 3 × SKU1\nNota: Para el lunes');

    const [asked] = parseWhatsAppWebhook(
      inbound({ type: 'text', text: { body: '¿Lo tienen?' }, context: { from: '584140000000', id: 'wamid.X', referred_product: { catalog_id: '123', product_retailer_id: 'SKU1' } } }),
    );
    expect(asked).toMatchObject({ text: '¿Lo tienen?', product: { retailerId: 'SKU1', catalogId: '123' } });
    expect(asked!.replyTo).toBeUndefined();
  });
});
