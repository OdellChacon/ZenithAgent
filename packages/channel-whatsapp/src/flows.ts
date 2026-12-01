/**
 * Formularios de WhatsApp (Flows), sin servidor propio: el formulario vive en Meta, el cliente
 * lo llena dentro del chat y al enviarlo llega un mensaje "nfm_reply" con sus respuestas.
 *
 * Documentación de Meta revisada el 01/12/2026:
 * - Crear: POST /{waba_id}/flows {name, categories[], flow_json (texto), publish}. Responde
 *   {id, success, validation_errors[]}. Sin flow_json válido no se publica.
 * - Versión del Flow JSON recomendada para publicar: 7.3. Sin "data_api_version" ni
 *   endpoint, Meta arma solo el recorrido entre pantallas.
 * - Una pantalla final lleva `terminal: true` y un Footer con la acción "complete", cuyo
 *   `payload` es lo que llega en `response_json` (junto con el `flow_token`).
 * - Límites: etiqueta de un campo 20 caracteres, botón del Footer 35, opciones de una lista
 *   de 30.
 */
import { graphBase, graphJson } from './templates.js';
import type { GraphConfig } from './onboarding.js';

export class WhatsAppFlowError extends Error {
  override name = 'WhatsAppFlowError';
}

export const FLOW_JSON_VERSION = '7.3';

/** El formulario de cotización: pantalla, token y campos (nombre interno y etiqueta). */
export const QUOTE_FLOW = {
  name: 'Solicitud de cotizacion',
  screen: 'COTIZACION',
  /** Llega en la respuesta: así se sabe qué formulario contestó el cliente. */
  token: 'cotizacion',
  cta: 'Pedir cotización',
  fields: [
    { name: 'nombre', label: 'Nombre y apellido', kind: 'text', required: true },
    { name: 'producto', label: 'Producto que buscas', kind: 'text', required: true },
    { name: 'metros', label: 'Metros cuadrados', kind: 'number', required: false },
    { name: 'uso', label: '¿Para dónde es?', kind: 'choice', required: false },
    { name: 'ciudad', label: 'Ciudad o zona', kind: 'text', required: true },
    { name: 'comentarios', label: 'Comentarios', kind: 'area', required: false },
  ],
  uses: ['Piso', 'Pared', 'Baño', 'Cocina', 'Exterior', 'Otro'],
} as const;

/** Id de una opción de la lista: sin tildes ni mayúsculas ("Baño" → "bano"). */
const optionId = (title: string) =>
  title
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();

/** Flow JSON del formulario de cotización (una sola pantalla, sin servidor). */
export function quoteFlowJson(intro: string): Record<string, unknown> {
  const children: Record<string, unknown>[] = [{ type: 'TextBody', text: intro.trim().slice(0, 4096) || 'Déjanos tus datos y un asesor te envía la cotización.' }];
  for (const f of QUOTE_FLOW.fields) {
    if (f.kind === 'choice') {
      children.push({
        type: 'Dropdown',
        name: f.name,
        label: f.label,
        required: f.required,
        'data-source': QUOTE_FLOW.uses.map((u) => ({ id: optionId(u), title: u })),
      });
    } else if (f.kind === 'area') {
      children.push({ type: 'TextArea', name: f.name, label: f.label, required: f.required, 'max-length': 600 });
    } else {
      children.push({ type: 'TextInput', name: f.name, label: f.label, required: f.required, 'input-type': f.kind === 'number' ? 'number' : 'text' });
    }
  }
  children.push({
    type: 'Footer',
    label: 'Enviar solicitud',
    'on-click-action': {
      name: 'complete',
      payload: Object.fromEntries(QUOTE_FLOW.fields.map((f) => [f.name, `\${form.${f.name}}`])),
    },
  });
  return {
    version: FLOW_JSON_VERSION,
    screens: [
      {
        id: QUOTE_FLOW.screen,
        title: 'Cotización',
        terminal: true,
        success: true,
        layout: { type: 'SingleColumnLayout', children },
      },
    ],
  };
}

export const FLOW_CATEGORIES = ['SIGN_UP', 'SIGN_IN', 'APPOINTMENT_BOOKING', 'LEAD_GENERATION', 'CONTACT_US', 'CUSTOMER_SUPPORT', 'SURVEY', 'OTHER'] as const;

export interface CreatedFlow {
  id: string;
  /** Quedó publicado (se puede mandar a los clientes). */
  published: boolean;
  /** Errores que encontró Meta en el formulario (si los hay, queda en borrador). */
  errors: string[];
}

/** Crea el formulario en la cuenta de WhatsApp Business y lo publica. */
export async function createWhatsAppFlow(
  config: GraphConfig,
  accessToken: string,
  wabaId: string,
  flow: { name: string; categories: (typeof FLOW_CATEGORIES)[number][]; json: Record<string, unknown>; publish: boolean },
): Promise<CreatedFlow> {
  if (!/^\d{1,32}$/.test(wabaId)) throw new WhatsAppFlowError('Id de la cuenta de WhatsApp Business inválido');
  const name = flow.name.trim().slice(0, 200);
  if (!name) throw new WhatsAppFlowError('Falta el nombre del formulario');
  if (!flow.categories.length) throw new WhatsAppFlowError('Falta la categoría del formulario');
  let data: Record<string, unknown>;
  try {
    data = await graphJson(config, new URL(`/${config.graphApiVersion}/${wabaId}/flows`, graphBase(config)), {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, categories: flow.categories, flow_json: JSON.stringify(flow.json), publish: flow.publish }),
    });
  } catch (err) {
    throw new WhatsAppFlowError((err as Error).message);
  }
  const id = typeof data.id === 'string' ? data.id : '';
  if (!/^\d{1,30}$/.test(id)) throw new WhatsAppFlowError('Meta no devolvió el id del formulario');
  const errors = (Array.isArray(data.validation_errors) ? data.validation_errors : [])
    .map((e) => {
      const v = e as { message?: unknown; error?: unknown };
      return String(v.message ?? v.error ?? '').slice(0, 300);
    })
    .filter(Boolean);
  return { id, published: flow.publish && errors.length === 0, errors };
}

/** Publica un formulario que quedó en borrador. */
export async function publishWhatsAppFlow(config: GraphConfig, accessToken: string, flowId: string): Promise<void> {
  if (!/^\d{1,30}$/.test(flowId)) throw new WhatsAppFlowError('Id del formulario inválido');
  try {
    await graphJson(config, new URL(`/${config.graphApiVersion}/${flowId}/publish`, graphBase(config)), {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  } catch (err) {
    throw new WhatsAppFlowError((err as Error).message);
  }
}

/**
 * Respuestas de un formulario, como texto para el bot y el asesor. Los campos del formulario de
 * cotización van con su etiqueta y en orden; otros formularios, con su nombre interno.
 */
export function formResponseText(responseJson: string): { token: string | null; fields: Record<string, string>; text: string } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(responseJson);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const token = typeof obj.flow_token === 'string' ? obj.flow_token.slice(0, 200) : null;
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'flow_token' || !/^[A-Za-z0-9_]{1,40}$/.test(k)) continue;
    const value = (Array.isArray(v) ? v.join(', ') : typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '').trim();
    // Una lista sin elegir o un campo vacío llega vacío (o como la expresión sin resolver).
    if (!value || value.startsWith('${')) continue;
    fields[k] = value.slice(0, 600);
    if (Object.keys(fields).length >= 20) break;
  }
  const isQuote = token === QUOTE_FLOW.token;
  const known = new Map<string, string>(QUOTE_FLOW.fields.map((f) => [f.name, f.label]));
  const uses = new Map<string, string>(QUOTE_FLOW.uses.map((u) => [optionId(u), u]));
  const lines = Object.entries(fields)
    .sort(([a], [b]) => (isQuote ? QUOTE_FLOW.fields.findIndex((f) => f.name === a) - QUOTE_FLOW.fields.findIndex((f) => f.name === b) : 0))
    .map(([k, v]) => `${isQuote ? (known.get(k) ?? k) : k}: ${isQuote && k === 'uso' ? (uses.get(v) ?? v) : v}`);
  const title = isQuote ? 'Formulario de cotización' : 'Formulario';
  return { token, fields, text: lines.length ? `📝 ${title}\n${lines.join('\n')}` : `📝 ${title} (sin datos)` };
}
