import { useEffect, useState } from 'react';
import { api, CHANNEL_LABELS, type ChannelStatus, type TemplateStatus } from './api';
import { runEmbeddedSignup, type SignupConfig } from './signup';
import { TemplateCreator } from './TemplateCreator';

/** Id de cuenta ficticio para el simulador local (no hay cuenta de Meta real). */
const SIMULATED_WABA_ID = '100000000000999';

const HISTORY_LABELS: Record<string, string> = {
  importing: 'Importando chats anteriores',
  done: 'Chats anteriores importados',
  declined: 'El negocio no compartió sus chats anteriores',
};

function ChannelCard({ c }: { c: ChannelStatus }) {
  return (
    <li className="card channel-card">
      <div className="item-top">
        <b>{c.name}</b>
        <span className="muted small">
          {CHANNEL_LABELS[c.channel] ?? c.channel} · conectado el {new Date(c.connectedAt).toLocaleDateString('es-VE')}
        </span>
      </div>
      <div className="chips">
        {c.disconnected ? (
          <span className="chip hot">Desconectado</span>
        ) : c.token?.invalid ? (
          <span className="chip hot">El bot no puede enviar</span>
        ) : (
          <span className="chip ok">Funcionando</span>
        )}
        {c.token?.expiresAt && !c.token.invalid && (
          <span className="chip warn-chip">Hay que reconectar antes del {new Date(c.token.expiresAt).toLocaleDateString('es-VE')}</span>
        )}
        {c.quality && (
          <span
            className={`chip ${c.quality.rating === 'RED' ? 'hot' : c.quality.rating === 'YELLOW' ? 'warn-chip' : c.quality.rating === 'GREEN' ? 'ok' : 'muted-chip'}`}
            title="WhatsApp calcula la calidad según cuántos clientes bloquean o reportan los mensajes del negocio"
          >
            Calidad: {c.quality.label.toLowerCase()}
          </span>
        )}
        {c.messagingLimit && (
          <span className="chip muted-chip" title="Cuántas conversaciones nuevas por día permite WhatsApp iniciar en este número">
            Límite: {c.messagingLimit.label}
          </span>
        )}
        {c.coexistence && <span className="chip">También en la app del teléfono</span>}
        {c.history && (
          <span className="chip muted-chip">
            {HISTORY_LABELS[c.history.status] ?? c.history.status}
            {c.history.status === 'importing' ? ` (${c.history.progress}%)` : ''}
          </span>
        )}
      </div>
      {c.disconnected && (
        <p className="notice">
          {c.disconnected.label} Mientras siga así, el bot no contesta en este número. Para volver a conectarlo usa el botón de abajo.
        </p>
      )}
      {!c.disconnected && c.token?.invalid && (
        <p className="notice">
          El bot perdió el permiso para enviar mensajes aquí (venció o alguien lo quitó en la cuenta del negocio). Los clientes pueden escribir,
          pero no se les puede contestar hasta volver a conectar {c.channel === 'whatsapp' ? 'el número con el botón de abajo' : 'la página'}.
        </p>
      )}
    </li>
  );
}

export function Channels({ tick }: { tick: number }) {
  const [items, setItems] = useState<ChannelStatus[] | null>(null);
  const [templates, setTemplates] = useState<TemplateStatus[]>([]);
  const [creating, setCreating] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [cfg, setCfg] = useState<SignupConfig | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string; warnings?: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .channels()
      .then((r) => {
        setItems(r.items);
        setTemplates(r.templates ?? []);
      })
      .catch((e: Error) => setError(e.message));
  }, [tick, refresh]);
  useEffect(() => {
    api
      .signupConfig()
      .then(setCfg)
      .catch(() => setCfg({ enabled: false, canConnect: false }));
  }, []);

  const connect = async () => {
    if (!cfg) return;
    setBusy(true);
    setResult(null);
    try {
      const signup = cfg.simulated
        ? { code: 'simulador', phoneNumberId: cfg.simulated.phoneNumberId, wabaId: SIMULATED_WABA_ID }
        : await runEmbeddedSignup(cfg);
      const res = await api.connectWhatsApp(signup);
      setResult({ ok: true, text: `Listo: ${res.name ?? 'el número'} quedó conectado.`, warnings: res.warnings });
      setItems((await api.channels()).items);
    } catch (e) {
      setResult({ ok: false, text: e instanceof Error ? e.message : 'No se pudo conectar' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="channels-page">
      <h2>Canales conectados</h2>
      {error && <p className="error">{error}</p>}
      {items === null && !error && <p className="muted">Cargando…</p>}
      {items?.length === 0 && <p className="muted">Todavía no hay canales conectados.</p>}
      <ul className="channel-list">
        {items?.map((c) => (
          <ChannelCard key={c.id} c={c} />
        ))}
      </ul>

      {(templates.length > 0 || cfg?.canConnect) && (
        <div className="card templates-box">
          <div className="templates-head">
            <b>Mensajes predefinidos (plantillas)</b>
            {cfg?.canConnect && (
              <button className="btn small" type="button" onClick={() => setCreating(true)}>
                + Crear mensaje
              </button>
            )}
          </div>
          <p className="muted small">
            Son textos que WhatsApp revisa y aprueba antes de usarlos. Sirven para el seguimiento automático y para escribir a un cliente que lleva
            más de 24 horas sin contestar. Aquí se ve lo último que avisó WhatsApp de cada uno.
          </p>
          {templates.length === 0 && <p className="muted small">Todavía no hay avisos de WhatsApp sobre ningún mensaje.</p>}
          <ul className="template-list">
            {templates.map((t) => (
              <li key={`${t.name}-${t.language}`}>
                <span>
                  {t.followup ? <b>Seguimiento automático</b> : <code>{t.name}</code>}
                  {t.followup && <span className="muted small"> · {t.name}</span>}
                </span>
                <span className={`chip ${t.blocking ? 'hot' : t.problem ? 'warn-chip' : t.event === 'APPROVED' || t.event === 'REINSTATED' ? 'ok' : 'muted-chip'}`}>
                  {t.label}
                </span>
                <span className="muted small">{new Date(t.updatedAt).toLocaleDateString('es-VE')}</span>
                {t.reason && <span className="muted small template-reason">Motivo: {t.reason}.</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      <TemplateCreator open={creating} onClose={() => setCreating(false)} onCreated={() => setRefresh((r) => r + 1)} />

      {cfg?.canConnect && (
        <div className="card connect-box">
          <b>Conectar un número</b>
          <p className="muted">
            Se abre una ventana de Meta: elige la cuenta del negocio y el número. Si el número ya se usa en la app WhatsApp Business, sigue
            funcionando en el teléfono y el sistema trae los chats de los últimos 6 meses.
          </p>
          {cfg.enabled ? (
            <button className="btn primary" type="button" disabled={busy} onClick={() => void connect()}>
              {busy ? 'Conectando…' : cfg.simulated ? 'Conectar el número de prueba (simulador)' : 'Conectar WhatsApp'}
            </button>
          ) : (
            <p className="notice">Falta configurar la app de Meta en el servidor (META_APP_ID y META_ES_CONFIG_ID).</p>
          )}
          {result && (
            <div role="status" className="connect-result">
              <p className={result.ok ? 'ok-text' : 'error'}>{result.text}</p>
              {result.warnings?.map((w) => (
                <p key={w} className="notice">
                  {w}
                </p>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
