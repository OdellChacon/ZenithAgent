import { withTenant, type Pool } from '@zenith/db';
import {
  disconnectReasonLabel,
  qualityLabel,
  TEMPLATE_BLOCKING_EVENTS,
  templateEventSentence,
  templateReasonLabel,
  type NotifyJobData,
} from '@zenith/core';

export interface MailMessage {
  to: string[];
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

export const HANDOFF_REASON_LABELS: Record<string, string> = {
  precio: 'Pide precio o cotización',
  pedido_grande: 'Pedido grande',
  pago: 'Pregunta por formas de pago',
  queja: 'Queja o reclamo',
  pide_humano: 'Pidió hablar con una persona',
  fuera_de_alcance: 'Consulta que el bot no puede resolver',
  seguridad: 'El bot no pudo responder (filtro de seguridad)',
  error: 'El bot no pudo responder (falla técnica)',
  otro: 'Otro motivo',
};

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export type NotifyOutcome = { result: 'sent'; recipients: number } | { result: 'skipped'; reason: 'not_found' | 'already_taken' | 'no_recipients' };

/**
 * Avisa por correo a los asesores del negocio que hay un cliente derivado. El correo lleva
 * el nombre del cliente, el motivo, el resumen del bot y el enlace al panel; no lleva el
 * número de teléfono ni la conversación completa.
 */
export async function processNotifyJob(deps: { pool: Pool; mailer: Mailer; panelUrl: string }, job: NotifyJobData): Promise<NotifyOutcome> {
  const info = await withTenant(deps.pool, job.tenantId, async (client) => {
    const { rows } = await client.query<{ reason: string; summary: string | null; taken_at: Date | null; contact: string | null; tenant: string }>(
      `SELECT h.reason, h.summary, h.taken_at, ct.name AS contact, t.name AS tenant
         FROM handoffs h
         JOIN conversations c ON c.id = h.conversation_id
         JOIN contacts ct ON ct.id = c.contact_id
         JOIN tenants t ON t.id = h.tenant_id
        WHERE h.id = $1`,
      [job.handoffId],
    );
    return rows[0];
  });
  if (!info) return { result: 'skipped', reason: 'not_found' };
  if (info.taken_at) return { result: 'skipped', reason: 'already_taken' };

  const { rows: recipients } = await deps.pool.query<{ email: string }>(
    `SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.tenant_id = $1 AND m.notify_email AND u.status = 'active'`,
    [job.tenantId],
  );
  if (!recipients.length) return { result: 'skipped', reason: 'no_recipients' };

  const contact = info.contact?.trim() || 'Un cliente';
  const reason = HANDOFF_REASON_LABELS[info.reason] ?? info.reason;
  const link = new URL(`/conversaciones/${job.conversationId}`, deps.panelUrl).toString();
  const summary = info.summary?.trim() || 'Sin resumen.';

  await deps.mailer.send({
    to: recipients.map((r) => r.email),
    subject: `${contact} espera a un asesor · ${reason}`,
    text: `${contact} fue derivado a un asesor en ${info.tenant}.\n\nMotivo: ${reason}\nResumen del bot: ${summary}\n\nAtender: ${link}\n`,
    html:
      `<p><b>${escapeHtml(contact)}</b> fue derivado a un asesor en ${escapeHtml(info.tenant)}.</p>` +
      `<p><b>Motivo:</b> ${escapeHtml(reason)}<br><b>Resumen del bot:</b> ${escapeHtml(summary)}</p>` +
      `<p><a href="${escapeHtml(link)}">Abrir la conversación en el panel</a></p>`,
  });
  return { result: 'sent', recipients: recipients.length };
}

/** Correo corto al equipo del negocio (quienes reciben avisos), con enlace al panel. */
async function mailTeam(
  deps: { pool: Pool; mailer: Mailer; panelUrl: string },
  tenantId: string,
  subject: (tenant: string) => string,
  paragraphs: string[],
  path = '/whatsapp',
): Promise<NotifyOutcome> {
  const tenant = await withTenant(deps.pool, tenantId, async (c) => (await c.query<{ name: string }>('SELECT name FROM tenants WHERE id = $1', [tenantId])).rows[0]);
  if (!tenant) return { result: 'skipped', reason: 'not_found' };
  const { rows: recipients } = await deps.pool.query<{ email: string }>(
    `SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.tenant_id = $1 AND m.notify_email AND u.status = 'active'`,
    [tenantId],
  );
  if (!recipients.length) return { result: 'skipped', reason: 'no_recipients' };
  const link = new URL(path, deps.panelUrl).toString();
  await deps.mailer.send({
    to: recipients.map((r) => r.email),
    subject: subject(tenant.name),
    text: `${paragraphs.join('\n\n')}\n\nPanel: ${link}\n`,
    html: `${paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join('')}<p><a href="${escapeHtml(link)}">Abrir el panel</a></p>`,
  });
  return { result: 'sent', recipients: recipients.length };
}

/** La calidad de un número de WhatsApp bajó a media o baja (revisión diaria). */
export async function notifyQualityDrop(
  deps: { pool: Pool; mailer: Mailer; panelUrl: string },
  tenantId: string,
  channelAccountId: string,
  quality: 'YELLOW' | 'RED',
): Promise<NotifyOutcome> {
  const number = await withTenant(deps.pool, tenantId, async (c) =>
    (await c.query<{ name: string }>('SELECT coalesce(display_name, external_account_id) AS name FROM channel_accounts WHERE id = $1', [channelAccountId])).rows[0]?.name,
  );
  const label = qualityLabel(quality).toLowerCase();
  const what = number ? `del número ${number}` : 'de su número de WhatsApp';
  return mailTeam(deps, tenantId, (tenant) => `WhatsApp bajó la calidad ${what} (${tenant})`, [
    quality === 'RED'
      ? `WhatsApp marcó como ${label} la calidad ${what}. Esto pasa cuando varios clientes bloquean o reportan los mensajes del negocio. Si sigue así, WhatsApp puede limitar a cuántas personas se les puede escribir por día.`
      : `La calidad ${what} bajó a ${label}. Esto pasa cuando algunos clientes bloquean o reportan los mensajes del negocio. Por ahora no hay ninguna limitación.`,
    'Qué hacer: escriban solo a clientes que pidieron información y no insistan a quien no responde. La calidad mejora sola con el tiempo si no hay más reportes.',
  ]);
}

/** WhatsApp rechazó, pausó, desactivó o advirtió sobre una plantilla (mensaje predefinido). */
export async function notifyTemplateProblem(
  deps: { pool: Pool; mailer: Mailer; panelUrl: string },
  tenantId: string,
  template: { name: string; language: string; event: string; reason?: string },
): Promise<NotifyOutcome> {
  const followupName = await withTenant(deps.pool, tenantId, async (c) =>
    (await c.query<{ name: string | null }>(`SELECT settings->'followups'->'template'->>'name' AS name FROM tenants WHERE id = $1`, [tenantId])).rows[0]?.name,
  );
  const isFollowup = followupName === template.name;
  const subjectName = isFollowup ? 'el mensaje de seguimiento automático' : `el mensaje predefinido «${template.name}»`;
  const reason = templateReasonLabel(template.reason);
  const blocking = TEMPLATE_BLOCKING_EVENTS.has(template.event);
  const what = isFollowup
    ? blocking
      ? 'El bot sigue contestando normalmente. Lo único que deja de salir es el recordatorio automático a los clientes que no respondieron en más de un día.'
      : 'Todavía se está enviando, pero si siguen los reportes WhatsApp lo puede pausar.'
    : blocking
      ? 'Mientras tanto no se puede usar para escribir a clientes que llevan más de 24 horas sin contestar.'
      : 'Todavía se puede usar, pero si siguen los reportes WhatsApp lo puede pausar.';
  return mailTeam(
    deps,
    tenantId,
    (tenant) => `${blocking ? 'Se detuvo' : 'Advertencia sobre'} ${subjectName} de WhatsApp (${tenant})`,
    [
      `${subjectName.charAt(0).toUpperCase()}${subjectName.slice(1)} ${blocking ? 'está detenido' : 'tiene una advertencia'}: ${templateEventSentence(template.event)}.${reason ? ` Motivo que dio WhatsApp: ${reason}.` : ''}`,
      what,
      `Qué hacer: avisen a quien administra la cuenta de WhatsApp del negocio para que lo revise${blocking ? ' y lo vuelva a activar' : ''}. (Nombre interno: ${template.name}, idioma ${template.language}.)`,
    ],
  );
}

/**
 * Avisa por correo que Meta desconectó un número: mientras siga así, el bot no recibe ni
 * contesta mensajes en ese número y los clientes solo los ve quien tenga el teléfono.
 */
export async function notifyDisconnection(
  deps: { pool: Pool; mailer: Mailer; panelUrl: string },
  tenantId: string,
  reason: string | undefined,
): Promise<NotifyOutcome> {
  const info = await withTenant(deps.pool, tenantId, async (client) => {
    const { rows } = await client.query<{ tenant: string; numbers: string[] }>(
      `SELECT t.name AS tenant,
              coalesce(array_agg(coalesce(ca.display_name, ca.external_account_id)) FILTER (WHERE ca.id IS NOT NULL), '{}') AS numbers
         FROM tenants t
         LEFT JOIN channel_accounts ca ON ca.tenant_id = t.id AND ca.channel = 'whatsapp' AND ca.disconnected_at IS NOT NULL
        WHERE t.id = $1
        GROUP BY t.name`,
      [tenantId],
    );
    return rows[0];
  });
  if (!info) return { result: 'skipped', reason: 'not_found' };

  const { rows: recipients } = await deps.pool.query<{ email: string }>(
    `SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.tenant_id = $1 AND m.notify_email AND u.status = 'active'`,
    [tenantId],
  );
  if (!recipients.length) return { result: 'skipped', reason: 'no_recipients' };

  const why = disconnectReasonLabel(reason);
  const numbers = info.numbers.length ? info.numbers.join(', ') : 'WhatsApp';
  const link = new URL('/', deps.panelUrl).toString();
  const steps =
    'Mientras siga desconectado, el bot no contesta en ese número: atiendan a los clientes desde el teléfono. ' +
    'Qué hacer: avisen a quien administra la cuenta de WhatsApp del negocio para volver a conectarlo desde el panel. ' +
    'Para que no vuelva a pasar, abran WhatsApp Business en el teléfono del negocio al menos una vez cada 13 días.';
  await deps.mailer.send({
    to: recipients.map((r) => r.email),
    subject: `El WhatsApp de ${info.tenant} se desconectó: el bot dejó de contestar`,
    text: `WhatsApp desconectó ${numbers} de ${info.tenant}.

Motivo: ${why}

${steps}

Panel: ${link}
`,
    html:
      `<p>WhatsApp desconectó <b>${escapeHtml(numbers)}</b> de ${escapeHtml(info.tenant)}.</p>` +
      `<p><b>Motivo:</b> ${escapeHtml(why)}</p><p>${escapeHtml(steps)}</p>` +
      `<p><a href="${escapeHtml(link)}">Abrir el panel</a></p>`,
  });
  return { result: 'sent', recipients: recipients.length };
}
