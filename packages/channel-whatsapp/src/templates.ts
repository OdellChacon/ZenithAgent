/**
 * Plantillas de mensaje aprobadas de una cuenta de WhatsApp Business.
 *   GET https://graph.facebook.com/{version}/{waba_id}/message_templates
 * Fuera de la ventana de 24 h, WhatsApp solo deja escribirle al cliente con una de estas.
 */
import type { GraphConfig } from './onboarding.js';

export interface ApprovedTemplate {
  name: string;
  /** Código de idioma con que se aprobó (ej. "es", "es_MX"). */
  language: string;
  /** MARKETING, UTILITY o AUTHENTICATION: define el costo en Meta. */
  category: string;
  /** Texto del cuerpo con sus {{1}}, {{2}}… */
  body: string;
  /** Cuántos valores pide el cuerpo. */
  params: number;
  /** Encabezado de texto fijo, si tiene. */
  header: string | null;
  /** El encabezado es una foto: hay que elegirla al enviar la plantilla. */
  headerImage: boolean;
  footer: string | null;
  buttons: string[];
}

interface GraphComponent {
  type?: string;
  format?: string;
  text?: string;
  buttons?: { type?: string; text?: string }[];
}

interface GraphTemplate {
  name?: string;
  language?: string;
  status?: string;
  category?: string;
  components?: GraphComponent[];
}

export class WhatsAppTemplatesError extends Error {
  override name = 'WhatsAppTemplatesError';
}

const GRAPH_VERSION_RE = /^v\d+\.\d+$/;
const ID_RE = /^\d{1,32}$/;

/** {{1}}, {{2}}… del texto: el número más alto (deben ir seguidos desde 1). */
export function countTemplateParams(text: string): number {
  const nums = [...text.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1]));
  return nums.length ? Math.max(...nums) : 0;
}

export function renderTemplateBody(body: string, params: string[]): string {
  return body.replace(/\{\{\s*(\d+)\s*\}\}/g, (w, n: string) => params[Number(n) - 1] ?? w);
}

/**
 * Convierte una plantilla de Graph a lo que el panel puede enviar. Se dejan fuera las que el
 * sistema todavía no sabe mandar: encabezado con video, documento o ubicación, o texto con variables.
 */
export function toApprovedTemplate(t: GraphTemplate): ApprovedTemplate | null {
  if (!t.name || !t.language || t.status !== 'APPROVED') return null;
  const comps = t.components ?? [];
  const body = comps.find((c) => c.type?.toUpperCase() === 'BODY')?.text;
  if (!body) return null;
  const header = comps.find((c) => c.type?.toUpperCase() === 'HEADER');
  const format = header?.format?.toUpperCase() ?? (header ? 'TEXT' : null);
  if (header && format !== 'TEXT' && format !== 'IMAGE') return null;
  if (format === 'TEXT' && countTemplateParams(header?.text ?? '') > 0) return null;
  const buttons = comps.find((c) => c.type?.toUpperCase() === 'BUTTONS')?.buttons ?? [];
  return {
    name: t.name,
    language: t.language,
    category: (t.category ?? '').toUpperCase(),
    body,
    params: countTemplateParams(body),
    headerImage: format === 'IMAGE',
    header: format === 'TEXT' ? (header?.text ?? null) : null,
    footer: comps.find((c) => c.type?.toUpperCase() === 'FOOTER')?.text ?? null,
    buttons: buttons.map((b) => b.text ?? '').filter(Boolean),
  };
}

/** Límites de Meta al crear una plantilla. */
export const TEMPLATE_LIMITS = { name: 512, headerText: 60, body: 1024, footer: 60, buttons: 10, buttonText: 25, params: 20 };

export interface NewTemplate {
  /** Solo minúsculas, números y guion bajo. */
  name: string;
  language: string;
  category: 'MARKETING' | 'UTILITY';
  header?: { type: 'text'; text: string } | { type: 'image'; handle: string };
  /** Cuerpo con {{1}}, {{2}}…, y un ejemplo para cada uno (Meta los pide para revisarla). */
  body: string;
  examples: string[];
  footer?: string;
  /** Botones de respuesta rápida. */
  buttons?: string[];
}

export function graphBase(config: GraphConfig): URL {
  if (!GRAPH_VERSION_RE.test(config.graphApiVersion)) throw new WhatsAppTemplatesError('META_GRAPH_API_VERSION debe tener la forma vNN.N');
  const base = new URL(config.graphBaseUrl ?? 'https://graph.facebook.com');
  if (base.protocol !== 'https:' && base.hostname !== 'localhost' && base.hostname !== '127.0.0.1') {
    throw new WhatsAppTemplatesError('La URL de Graph API debe usar https');
  }
  return base;
}

export async function graphJson(config: GraphConfig, url: URL, init: RequestInit): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await (config.fetch ?? fetch)(url.toString(), { ...init, signal: AbortSignal.timeout(config.timeoutMs ?? 30_000) });
  } catch (err) {
    throw new WhatsAppTemplatesError(`No se pudo conectar con Meta: ${(err as Error).message}`);
  }
  const data = (await res.json().catch(() => null)) as (Record<string, unknown> & { error?: { message?: string; error_user_msg?: string } }) | null;
  if (!res.ok || !data || data.error) {
    throw new WhatsAppTemplatesError(data?.error?.error_user_msg ?? data?.error?.message ?? `Meta respondió ${res.status}`);
  }
  return data;
}

/**
 * Sube la foto de ejemplo de una plantilla con la subida reanudable de Meta y devuelve el
 * "handle" que pide el encabezado: 1) POST /{app_id}/uploads crea la sesión; 2) POST
 * /{sesión} con el archivo (cabeceras Authorization: OAuth y file_offset: 0) devuelve { h }.
 */
export async function uploadTemplateSample(config: GraphConfig, accessToken: string, appId: string, data: Buffer, mimeType: string, filename: string): Promise<string> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(appId)) throw new WhatsAppTemplatesError('Falta el id de la app de Meta (META_APP_ID)');
  if (!['image/jpeg', 'image/png'].includes(mimeType)) throw new WhatsAppTemplatesError('La foto debe ser JPG o PNG');
  const base = graphBase(config);
  const start = new URL(`/${config.graphApiVersion}/${encodeURIComponent(appId)}/uploads`, base);
  start.searchParams.set('file_name', filename.slice(0, 120) || 'foto.jpg');
  start.searchParams.set('file_length', String(data.length));
  start.searchParams.set('file_type', mimeType);
  const session = await graphJson(config, start, { method: 'POST', headers: { Authorization: `Bearer ${accessToken}` } });
  const id = typeof session.id === 'string' ? session.id : '';
  if (!/^upload:[\w-]+/.test(id)) throw new WhatsAppTemplatesError('Meta no abrió la subida de la foto');
  const done = await graphJson(config, new URL(`/${config.graphApiVersion}/${id}`, base), {
    method: 'POST',
    headers: { Authorization: `OAuth ${accessToken}`, file_offset: '0', 'Content-Type': mimeType },
    body: new Uint8Array(data),
  });
  if (typeof done.h !== 'string' || !done.h) throw new WhatsAppTemplatesError('Meta no devolvió la foto subida');
  return done.h;
}

/** Arma los componentes de Graph de una plantilla nueva (con los ejemplos que pide la revisión). */
export function templateComponents(t: NewTemplate): Record<string, unknown>[] {
  return [
    ...(t.header?.type === 'text' ? [{ type: 'HEADER', format: 'TEXT', text: t.header.text }] : []),
    ...(t.header?.type === 'image' ? [{ type: 'HEADER', format: 'IMAGE', example: { header_handle: [t.header.handle] } }] : []),
    { type: 'BODY', text: t.body, ...(t.examples.length ? { example: { body_text: [t.examples] } } : {}) },
    ...(t.footer ? [{ type: 'FOOTER', text: t.footer }] : []),
    ...(t.buttons?.length ? [{ type: 'BUTTONS', buttons: t.buttons.map((text) => ({ type: 'QUICK_REPLY', text })) }] : []),
  ];
}

/** Manda una plantilla nueva a revisión de Meta. Devuelve su id y el estado inicial (casi siempre PENDING). */
export async function createWhatsAppTemplate(config: GraphConfig, accessToken: string, wabaId: string, t: NewTemplate): Promise<{ id: string; status: string; category: string }> {
  if (!ID_RE.test(wabaId)) throw new WhatsAppTemplatesError('Id de la cuenta de WhatsApp Business inválido');
  if (!/^[a-z0-9_]{1,512}$/.test(t.name)) throw new WhatsAppTemplatesError('El nombre solo puede tener minúsculas, números y guion bajo');
  const data = await graphJson(config, new URL(`/${config.graphApiVersion}/${wabaId}/message_templates`, graphBase(config)), {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: t.name, language: t.language, category: t.category, components: templateComponents(t) }),
  });
  return { id: String(data.id ?? ''), status: String(data.status ?? 'PENDING'), category: String(data.category ?? t.category) };
}

/** Plantillas aprobadas de la cuenta, en el orden en que las devuelve Meta (máximo 100). */
export async function listWhatsAppTemplates(config: GraphConfig, accessToken: string, wabaId: string): Promise<ApprovedTemplate[]> {
  if (!GRAPH_VERSION_RE.test(config.graphApiVersion)) throw new WhatsAppTemplatesError('META_GRAPH_API_VERSION debe tener la forma vNN.N');
  if (!ID_RE.test(wabaId)) throw new WhatsAppTemplatesError('Id de la cuenta de WhatsApp Business inválido');
  const base = new URL(config.graphBaseUrl ?? 'https://graph.facebook.com');
  if (base.protocol !== 'https:' && base.hostname !== 'localhost' && base.hostname !== '127.0.0.1') {
    throw new WhatsAppTemplatesError('La URL de Graph API debe usar https');
  }
  const url = new URL(`/${config.graphApiVersion}/${wabaId}/message_templates`, base);
  url.searchParams.set('fields', 'name,language,status,category,components');
  url.searchParams.set('status', 'APPROVED');
  url.searchParams.set('limit', '100');
  let res: Response;
  try {
    res = await (config.fetch ?? fetch)(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(config.timeoutMs ?? 15_000),
    });
  } catch (err) {
    throw new WhatsAppTemplatesError(`No se pudo conectar con Meta: ${(err as Error).message}`);
  }
  const data = (await res.json().catch(() => null)) as { data?: GraphTemplate[]; error?: { message?: string } } | null;
  if (!res.ok || !data || data.error || !Array.isArray(data.data)) {
    throw new WhatsAppTemplatesError(data?.error?.message ?? `Meta respondió ${res.status}`);
  }
  return data.data.map(toApprovedTemplate).filter((t): t is ApprovedTemplate => t !== null);
}
