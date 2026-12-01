import { useEffect, useState, type ReactNode } from 'react';
import { CircleAlert, Info, TriangleAlert } from 'lucide-react';
import { api, type ChannelStatus, type TemplateStatus } from './api';

/** Quién arregla lo que no puede resolver un asesor desde el panel. */
const ADMIN = 'quien administra la cuenta de WhatsApp del negocio';
const NETWORK: Record<string, string> = { whatsapp: 'WhatsApp', messenger: 'Facebook', instagram: 'Instagram', tiktok: 'TikTok' };
const net = (c: ChannelStatus) => NETWORK[c.channel] ?? c.channel;
const adminOf = (c: ChannelStatus) => `quien administra la cuenta de ${net(c)} del negocio`;

/**
 * Un aviso escrito para cualquier persona del equipo, sin términos técnicos: qué pasó, qué
 * significa para los clientes y qué hacer. `tone`: urgent (el bot o los mensajes dejaron de
 * funcionar), warn (conviene actuar pronto) o info (solo para saber).
 */
function Alert({ tone, title, children, todo }: { tone: 'urgent' | 'warn' | 'info'; title: ReactNode; children?: ReactNode; todo?: ReactNode }) {
  const Icon = tone === 'urgent' ? CircleAlert : tone === 'warn' ? TriangleAlert : Info;
  return (
    <div className={`channel-alert ${tone}`} role={tone === 'urgent' ? 'alert' : 'status'}>
      <Icon className="channel-alert-icon" aria-hidden="true" />
      <div className="channel-alert-body">
        <b className="channel-alert-title">{title}</b>
        {children && <span>{children}</span>}
        {todo && (
          <span className="channel-alert-todo">
            <b>Qué hacer:</b> {todo}
          </span>
        )}
      </div>
    </div>
  );
}

/** "El mensaje de seguimiento automático" o "El mensaje predefinido «x»". */
function templateName(t: TemplateStatus) {
  return t.followup ? 'El mensaje de seguimiento automático' : `El mensaje predefinido «${t.name}»`;
}

/**
 * Franjas bajo la barra superior cuando algo de WhatsApp necesita atención: un número
 * desconectado, el bot sin permiso para enviar, la calidad del número en baja, un mensaje
 * predefinido detenido por WhatsApp, o mientras se traen los chats anteriores.
 */
export function ChannelAlerts({ tick }: { tick: number }) {
  const [items, setItems] = useState<ChannelStatus[]>([]);
  const [templates, setTemplates] = useState<TemplateStatus[]>([]);

  useEffect(() => {
    let alive = true;
    api
      .channels()
      .then((r) => {
        if (!alive) return;
        setItems(r.items);
        setTemplates(r.templates ?? []);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [tick]);

  const down = items.filter((c) => c.disconnected);
  const importing = items.filter((c) => c.history?.status === 'importing');
  const noAccess = items.filter((c) => !c.disconnected && c.token?.invalid);
  const WEEK = 7 * 24 * 3_600_000;
  // TikTok renueva su acceso solo cada día: su vencimiento no es un aviso.
  const expiring = items.filter(
    (c) => c.channel !== 'tiktok' && !c.token?.invalid && c.token?.expiresAt && new Date(c.token.expiresAt).getTime() - Date.now() < WEEK,
  );
  const lowQuality = items.filter((c) => !c.disconnected && (c.quality?.rating === 'YELLOW' || c.quality?.rating === 'RED'));
  const badTemplates = templates.filter((t) => t.problem);
  if (!down.length && !importing.length && !noAccess.length && !expiring.length && !lowQuality.length && !badTemplates.length) return null;

  return (
    <div className="channel-alerts">
      {down.map((c) => (
        <Alert
          key={c.id}
          tone="urgent"
          title={`El WhatsApp ${c.name} está desconectado: el bot no está contestando en ese número.`}
          todo={`mientras tanto, atiendan a los clientes desde el teléfono. Para volver a conectarlo, avisen a ${ADMIN}.`}
        >
          Motivo: {c.disconnected!.label}
        </Alert>
      ))}
      {noAccess.map((c) => (
        <Alert
          key={c.id}
          tone="urgent"
          title={`El bot perdió el permiso para enviar mensajes en ${c.name}.`}
          todo={`avisen a ${adminOf(c)} para que vuelva a conectar la cuenta en la sección ${net(c)} de este panel.`}
        >
          Los clientes pueden seguir escribiendo, pero ni el bot ni el panel pueden contestarles hasta que se vuelva a conectar.
        </Alert>
      ))}
      {expiring.map((c) => (
        <Alert
          key={c.id}
          tone="warn"
          title={`El permiso del bot en ${c.name} vence el ${new Date(c.token.expiresAt!).toLocaleDateString('es-VE', { day: 'numeric', month: 'long' })}.`}
          todo={`pidan a ${adminOf(c)} que vuelva a conectar la cuenta antes de esa fecha, para que el bot no deje de contestar.`}
        />
      ))}
      {lowQuality.map((c) =>
        c.quality!.rating === 'RED' ? (
          <Alert
            key={`q-${c.id}`}
            tone="urgent"
            title={`WhatsApp marcó como baja la calidad del número ${c.name}.`}
            todo="escriban solo a clientes que pidieron información y no insistan a quien no responde. La calidad mejora sola con el tiempo si no hay más reportes."
          >
            Varios clientes bloquearon o reportaron mensajes del negocio. Si sigue así, WhatsApp puede limitar a cuántas personas se les puede
            escribir por día.
          </Alert>
        ) : (
          <Alert
            key={`q-${c.id}`}
            tone="warn"
            title={`Bajó la calidad del número ${c.name}.`}
            todo="escriban solo a clientes que pidieron información y no insistan a quien no responde."
          >
            Algunos clientes bloquearon o reportaron mensajes del negocio. Por ahora no hay ninguna limitación.
          </Alert>
        ),
      )}
      {badTemplates.map((t) => (
        <Alert
          key={`t-${t.name}-${t.language}`}
          tone={t.blocking ? 'urgent' : 'warn'}
          title={`${templateName(t)} ${t.blocking ? 'está detenido' : 'tiene una advertencia'}: ${t.sentence}.`}
          todo={`avisen a ${ADMIN} para que lo revise${t.blocking ? ' y lo vuelva a activar' : ''}.`}
        >
          {t.followup
            ? t.blocking
              ? 'El bot sigue contestando normalmente. Lo único que deja de salir es el recordatorio automático a los clientes que no respondieron en más de un día.'
              : 'Todavía se está enviando, pero si siguen los reportes WhatsApp lo puede pausar.'
            : t.blocking
              ? 'Mientras tanto no se puede usar para escribir a clientes que llevan más de 24 horas sin contestar.'
              : 'Todavía se puede usar, pero si siguen los reportes WhatsApp lo puede pausar.'}
          {t.reason ? ` Motivo que dio WhatsApp: ${t.reason}.` : ''}
        </Alert>
      ))}
      {importing.map((c) => (
        <Alert key={c.id} tone="info" title={`Trayendo los chats anteriores de ${c.name} (${c.history!.progress}%).`}>
          Van apareciendo en la bandeja a medida que llegan. No hace falta hacer nada.
        </Alert>
      ))}
    </div>
  );
}
