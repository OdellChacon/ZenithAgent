import { useEffect, useState } from 'react';
import { Archive, Bot, CircleCheck, FileText, Gauge, Plus, Smartphone, Signal } from 'lucide-react';
import { api, type ChannelStatus, type TemplateStatus } from './api';
import { EmptyState } from './EmptyState';
import { runEmbeddedSignup, type SignupConfig } from './signup';
import { playSound } from './sounds';
import { TemplateCreator } from './TemplateCreator';
import { WhatsAppExtras } from './WhatsAppExtras';
import { ChannelBadge } from './ui';

/** Id de cuenta ficticio para el simulador local (no hay cuenta de Meta real). */
const SIMULATED_WABA_ID = '100000000000999';

const HISTORY_LABELS: Record<string, string> = {
  importing: 'Importando',
  done: 'Importados',
  declined: 'No se compartieron',
};

const date = (iso: string) => new Date(iso).toLocaleDateString('es-VE', { day: 'numeric', month: 'long', year: 'numeric' });

function statusOf(c: ChannelStatus): { tone: 'ok' | 'hot'; label: string } {
  if (c.disconnected) return { tone: 'hot', label: 'Desconectado' };
  if (c.token?.invalid) return { tone: 'hot', label: 'El bot no puede enviar' };
  return { tone: 'ok', label: 'Funcionando' };
}

/** Un dato del número: ícono, título y valor, con un color según cómo está. */
function Stat({ icon: I, title, value, tone, hint }: { icon: typeof Gauge; title: string; value: string; tone?: 'ok' | 'warn' | 'hot' | 'muted'; hint?: string }) {
  return (
    <div className={`wa-stat ${tone ?? 'muted'}`} title={hint}>
      <I aria-hidden="true" />
      <span>
        <span className="wa-stat-title">{title}</span>
        <b>{value}</b>
      </span>
    </div>
  );
}

function NumberCard({ c }: { c: ChannelStatus }) {
  const st = statusOf(c);
  const q = c.quality;
  const qTone = q?.rating === 'GREEN' ? 'ok' : q?.rating === 'YELLOW' ? 'warn' : q?.rating === 'RED' ? 'hot' : 'muted';
  return (
    <article className="card account-card">
      <div className="account-top">
        <ChannelBadge channel="whatsapp" />
        <div className="account-name">
          <b>{c.name}</b>
          <span className="muted small">Conectado el {date(c.connectedAt)}</span>
        </div>
        <span className={`chip ${st.tone}`}>{st.label}</span>
      </div>

      <div className="wa-stats">
        <Stat
          icon={Signal}
          title="Calidad del número"
          value={q ? q.label : 'Sin dato todavía'}
          tone={qTone}
          hint="WhatsApp la calcula según cuántos clientes bloquean o reportan los mensajes del negocio"
        />
        <Stat
          icon={Gauge}
          title="Límite diario"
          value={c.messagingLimit ? c.messagingLimit.label : 'Sin dato todavía'}
          hint="Cuántas conversaciones nuevas por día permite WhatsApp iniciar en este número"
        />
        <Stat icon={Smartphone} title="App del teléfono" value={c.coexistence ? 'También se usa ahí' : 'Solo el bot y el panel'} tone={c.coexistence ? 'ok' : 'muted'} />
        {c.history && (
          <Stat
            icon={Archive}
            title="Chats anteriores"
            value={`${HISTORY_LABELS[c.history.status] ?? c.history.status}${c.history.status === 'importing' ? ` (${c.history.progress}%)` : ''}`}
            tone={c.history.status === 'done' ? 'ok' : 'muted'}
          />
        )}
      </div>
      {c.history?.status === 'importing' && (
        <div className="wa-progress" role="progressbar" aria-valuenow={c.history.progress} aria-valuemin={0} aria-valuemax={100} aria-label="Importando chats anteriores">
          <i style={{ width: `${Math.max(3, c.history.progress)}%` }} />
        </div>
      )}

      {c.token?.expiresAt && !c.token.invalid && !c.disconnected && (
        <p className="notice">Hay que volver a conectar este número antes del {date(c.token.expiresAt)} para que el bot siga contestando.</p>
      )}
      {c.disconnected && (
        <p className="notice">
          {c.disconnected.label} Mientras siga así, el bot no contesta en este número. Para volver a conectarlo usa «Conectar un número».
        </p>
      )}
      {!c.disconnected && c.token?.invalid && (
        <p className="notice">
          El bot perdió el permiso para enviar mensajes aquí (venció o alguien lo quitó en la cuenta del negocio). Los clientes pueden escribir, pero
          no se les puede contestar hasta volver a conectar el número.
        </p>
      )}
    </article>
  );
}

function Templates({ templates, canCreate, onCreate }: { templates: TemplateStatus[]; canCreate: boolean; onCreate: () => void }) {
  const problems = templates.filter((t) => t.problem || t.blocking).length;
  return (
    <article className="card comments-box">
      <div className="comments-head">
        <div className="section-title">
          <FileText aria-hidden="true" />
          <span>
            <b>Mensajes predefinidos (plantillas)</b>
            <span className="muted small">
              WhatsApp los revisa antes de usarlos. Sirven para el seguimiento automático y para escribir a un cliente que lleva más de 24 horas sin
              contestar.
            </span>
          </span>
        </div>
        {canCreate && (
          <button className="btn small primary wa-create" type="button" onClick={onCreate}>
            <Plus aria-hidden="true" /> Crear mensaje
          </button>
        )}
      </div>
      {problems > 0 && <p className="notice">{problems === 1 ? 'Un mensaje necesita revisión.' : `${problems} mensajes necesitan revisión.`}</p>}

      {templates.length === 0 ? (
        <EmptyState
          icon={FileText}
          title="Sin avisos de WhatsApp"
          text={canCreate ? 'Cuando WhatsApp apruebe o rechace un mensaje, aparece aquí.' : 'Cuando WhatsApp avise algo de un mensaje, aparece aquí.'}
        />
      ) : (
        <ul className="wa-templates">
          {templates.map((t) => {
            const tone = t.blocking ? 'hot' : t.problem ? 'warn-chip' : t.event === 'APPROVED' || t.event === 'REINSTATED' ? 'ok' : 'muted-chip';
            return (
              <li key={`${t.name}-${t.language}`} className={t.blocking ? 'bad' : t.problem ? 'warn' : ''}>
                <div className="wa-template-top">
                  <span className="wa-template-name">
                    {t.followup ? <b>Seguimiento automático</b> : <b>{t.name.replace(/_/g, ' ')}</b>}
                    <code className="muted small">
                      {t.name} · {t.language}
                    </code>
                  </span>
                  <span className={`chip ${tone}`}>{t.label}</span>
                </div>
                {(t.problem || t.blocking) && t.sentence && <p className="small">{t.sentence}</p>}
                {t.reason && <p className="muted small">Motivo: {t.reason}.</p>}
                <span className="muted small">Último aviso: {date(t.updatedAt)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </article>
  );
}

function Connect({ cfg, hasNumbers, onConnected }: { cfg: SignupConfig; hasNumbers: boolean; onConnected: () => void }) {
  const [open, setOpen] = useState(!hasNumbers);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string; warnings?: string[] } | null>(null);
  useEffect(() => setOpen(!hasNumbers), [hasNumbers]);

  const connect = async () => {
    setBusy(true);
    setResult(null);
    try {
      const signup = cfg.simulated
        ? { code: 'simulador', phoneNumberId: cfg.simulated.phoneNumberId, wabaId: SIMULATED_WABA_ID }
        : await runEmbeddedSignup(cfg);
      const res = await api.connectWhatsApp(signup);
      setResult({ ok: true, text: `Listo: ${res.name ?? 'el número'} quedó conectado.`, warnings: res.warnings });
      playSound('saved');
      onConnected();
    } catch (e) {
      setResult({ ok: false, text: e instanceof Error ? e.message : 'No se pudo conectar' });
    } finally {
      setBusy(false);
    }
  };

  const resultBox = result && (
    <div role="status" className="connect-result">
      <p className={result.ok ? 'ok-text' : 'error'}>{result.text}</p>
      {result.warnings?.map((w) => (
        <p key={w} className="notice">
          {w}
        </p>
      ))}
    </div>
  );

  if (!open) {
    return (
      <div className="card side-card">
        <b>Conexión con Meta</b>
        <p className="muted small">Para sumar otro número, o si el bot dejó de contestar en uno, conéctalo de nuevo.</p>
        <button type="button" className="btn small" onClick={() => setOpen(true)}>
          Conectar un número
        </button>
        {resultBox}
      </div>
    );
  }

  return (
    <div className={`card side-card ${hasNumbers ? '' : 'connect-hero'}`}>
      <b>Conectar un número</b>
      <ol className="steps small">
        <li>Se abre una ventana de Meta.</li>
        <li>Elige la cuenta del negocio y el número.</li>
        <li>Si el número ya se usa en la app WhatsApp Business, sigue funcionando en el teléfono y se traen los chats de los últimos 6 meses.</li>
      </ol>
      {cfg.enabled ? (
        <button className="btn primary" type="button" disabled={busy} onClick={() => void connect()}>
          {busy ? 'Conectando…' : cfg.simulated ? 'Conectar el número de prueba (simulador)' : 'Conectar WhatsApp'}
        </button>
      ) : (
        <p className="notice">Falta configurar la app de Meta en el servidor (META_APP_ID y META_ES_CONFIG_ID).</p>
      )}
      {hasNumbers && (
        <button type="button" className="btn ghost small" onClick={() => setOpen(false)} disabled={busy}>
          Cancelar
        </button>
      )}
      {resultBox}
    </div>
  );
}

const HOW = [
  'Responde al momento con fotos del catálogo, notas de voz transcritas y lo que ve en las fotos que mandan.',
  'Si el cliente pide precio o un asesor, la conversación pasa a la bandeja con aviso.',
  'A las ~20 horas sin respuesta manda un seguimiento; después de 24 horas solo se puede escribir con un mensaje predefinido.',
  'Si alguien responde desde la app del teléfono, el bot se calla en ese chat.',
];

export function Channels({ tick }: { tick: number }) {
  const [items, setItems] = useState<ChannelStatus[] | null>(null);
  const [templates, setTemplates] = useState<TemplateStatus[]>([]);
  const [creating, setCreating] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [cfg, setCfg] = useState<SignupConfig | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .channels()
      .then((r) => {
        setItems(r.items.filter((c) => c.channel === 'whatsapp'));
        setTemplates(r.templates ?? []);
        setError(null);
      })
      .catch((e: Error) => setError(e.message));
  }, [tick, refresh]);
  useEffect(() => {
    api
      .signupConfig()
      .then(setCfg)
      .catch(() => setCfg({ enabled: false, canConnect: false }));
  }, []);

  const has = Boolean(items && items.length > 0);
  const broken = items?.some((c) => c.disconnected || c.token?.invalid) ?? false;
  const canManage = Boolean(cfg?.canConnect);

  return (
    <section className="channels-page meta-page">
      <header className="meta-head">
        <ChannelBadge channel="whatsapp" large />
        <div className="meta-head-text">
          <h2>WhatsApp</h2>
          <p className="muted small">El número del negocio: su estado, su calidad y los mensajes predefinidos que aprueba WhatsApp.</p>
        </div>
        {items !== null && (
          <span className={`chip ${!has ? 'muted-chip' : broken ? 'hot' : 'ok'}`}>{!has ? 'Sin conectar' : broken ? 'Necesita atención' : 'Conectado'}</span>
        )}
      </header>

      <div className={`meta-grid ${items?.length === 0 ? 'empty' : ''}`}>
        <div className="meta-main">
          {error && <p className="error">{error}</p>}
          {items === null && !error && <p className="muted">Cargando…</p>}
          {items?.length === 0 && (
            <div className="card meta-empty">
              <EmptyState
                icon={Smartphone}
                size="lg"
                tone="accent"
                title="Todavía no hay un número conectado"
                text={canManage ? 'Conéctalo con el botón de la derecha y el bot empieza a atender por WhatsApp.' : 'Un dueño o administrador del panel puede conectarlo.'}
              />
            </div>
          )}
          {items?.map((c) => (
            <div key={c.id} className="wa-number">
              <NumberCard c={c} />
              <WhatsAppExtras c={c} canManage={canManage} onChanged={() => setRefresh((r) => r + 1)} />
            </div>
          ))}
          {(templates.length > 0 || canManage) && <Templates templates={templates} canCreate={canManage} onCreate={() => setCreating(true)} />}
        </div>

        <aside className="meta-side">
          {cfg?.canConnect && <Connect cfg={cfg} hasNumbers={has} onConnected={() => setRefresh((r) => r + 1)} />}
          <div className="card side-card">
            <div className="section-title">
              <Bot aria-hidden="true" />
              <b>Qué hace el bot aquí</b>
            </div>
            <ul className="how-list small">
              {HOW.map((t) => (
                <li key={t}>
                  <CircleCheck aria-hidden="true" />
                  <span>{t}</span>
                </li>
              ))}
            </ul>
          </div>
        </aside>
      </div>

      <TemplateCreator open={creating} onClose={() => setCreating(false)} onCreated={() => setRefresh((r) => r + 1)} />
    </section>
  );
}
