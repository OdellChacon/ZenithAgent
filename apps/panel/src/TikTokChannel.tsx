import { useEffect, useRef, useState } from 'react';
import { Bot, CircleCheck, Clock, MessageCircle } from 'lucide-react';
import { api, ApiError, type ChannelStatus, type TikTokSignup } from './api';
import { EmptyState } from './EmptyState';
import { ReferralCard } from './Referrals';
import { playSound } from './sounds';
import { ChannelBadge } from './ui';

const date = (iso: string) => new Date(iso).toLocaleDateString('es-VE', { day: 'numeric', month: 'long', year: 'numeric' });

/**
 * Sección de TikTok: conectar la cuenta del negocio (autorización de TikTok), su estado, las reglas
 * de TikTok explicadas en simple y de dónde llegan los clientes. Los mensajes llegan a la bandeja
 * como los de los otros canales.
 */
export function TikTokChannel({ tick }: { tick: number }) {
  const [accounts, setAccounts] = useState<ChannelStatus[] | null>(null);
  const [cfg, setCfg] = useState<TikTokSignup | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{ ok: boolean; text: string; warnings?: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const handled = useRef(false);

  useEffect(() => {
    api
      .channels()
      .then((r) => setAccounts(r.items.filter((c) => c.channel === 'tiktok')))
      .catch(() => setAccounts([]));
  }, [tick, refresh]);
  useEffect(() => {
    api
      .tiktokSignup()
      .then(setCfg)
      .catch(() => setCfg({ enabled: false, canConnect: false }));
  }, []);

  const finish = async (code: string, state: string) => {
    setBusy(true);
    setResult(null);
    try {
      const r = await api.tiktokConnect(code, state);
      setResult({ ok: true, text: 'Listo: quedó conectada la cuenta de TikTok.', warnings: r.warnings });
      playSound('saved');
      setRefresh((n) => n + 1);
    } catch (e) {
      setResult({ ok: false, text: e instanceof ApiError ? e.message : 'No se pudo conectar la cuenta de TikTok' });
    } finally {
      setBusy(false);
    }
  };

  // TikTok vuelve a /tiktok/conectar?code=…&state=… después de autorizar.
  useEffect(() => {
    if (handled.current) return;
    const q = new URLSearchParams(location.search);
    const code = q.get('code');
    const state = q.get('state');
    const denied = q.get('error');
    if (!code && !denied) return;
    handled.current = true;
    history.replaceState(null, '', '/tiktok');
    if (denied || !code || !state) {
      setResult({ ok: false, text: 'TikTok no completó la autorización. Vuelve a intentarlo y acepta los permisos de mensajes.' });
      return;
    }
    void finish(code, state);
  }, []);

  const connect = async () => {
    setBusy(true);
    setResult(null);
    try {
      const start = await api.tiktokStart();
      if (start.simulated && start.state) {
        await finish('simulador', start.state);
        return;
      }
      if (start.url) {
        location.assign(start.url);
        return;
      }
      setResult({ ok: false, text: 'Falta la configuración de TikTok en el servidor.' });
    } catch (e) {
      setResult({ ok: false, text: e instanceof ApiError ? e.message : 'No se pudo iniciar la conexión con TikTok' });
    }
    setBusy(false);
  };

  const connected = Boolean(accounts && accounts.length > 0);
  const broken = accounts?.some((a) => a.token?.invalid) ?? false;
  const canManage = Boolean(cfg?.canConnect);

  return (
    <section className="channels-page meta-page">
      <header className="meta-head">
        <ChannelBadge channel="tiktok" large />
        <div className="meta-head-text">
          <h2>TikTok</h2>
          <p className="muted small">Mensajes directos de la cuenta de TikTok del negocio. Llegan a la bandeja y el bot los atiende como en los otros canales.</p>
        </div>
        {accounts !== null && (
          <span className={`chip ${!connected ? 'muted-chip' : broken ? 'hot' : 'ok'}`}>{!connected ? 'Sin conectar' : broken ? 'Necesita atención' : 'Conectado'}</span>
        )}
      </header>

      <div className={`meta-grid ${accounts?.length === 0 ? 'empty' : ''}`}>
        <div className="meta-main">
          {accounts === null && <p className="muted">Cargando…</p>}
          {accounts?.length === 0 && (
            <div className="card meta-empty">
              <EmptyState
                icon={MessageCircle}
                size="lg"
                tone="accent"
                title="Todavía no está conectada la cuenta de TikTok"
                text={canManage ? 'Conéctala con el botón de la derecha y el bot empieza a atender los mensajes directos.' : 'Un dueño o administrador del panel puede conectarla.'}
              />
            </div>
          )}
          {accounts?.map((a) => (
            <article key={a.id} className="card account-card">
              <div className="account-top">
                <ChannelBadge channel="tiktok" />
                <div className="account-name">
                  <b>{a.name}</b>
                  <span className="muted small">Conectada el {date(a.connectedAt)}</span>
                </div>
                {a.token?.invalid ? <span className="chip hot">El bot no puede enviar</span> : <span className="chip ok">Funcionando</span>}
              </div>
              <div className="wa-stats">
                <div className="wa-stat ok">
                  <Clock aria-hidden="true" />
                  <span>
                    <span className="wa-stat-title">Acceso a TikTok</span>
                    <b>Se renueva solo cada día</b>
                  </span>
                </div>
              </div>
              {a.token?.invalid && (
                <p className="notice">TikTok no renovó el acceso del bot (alguien lo quitó o venció). Un administrador debe volver a conectar la cuenta.</p>
              )}
            </article>
          ))}

          <article className="card comments-box">
            <div className="section-title">
              <MessageCircle aria-hidden="true" />
              <span>
                <b>Reglas de TikTok</b>
                <span className="muted small">TikTok es más estricto que WhatsApp o Instagram. El sistema las cumple solo.</span>
              </span>
            </div>
            <ul className="how-list small">
              {[
                'Solo se le puede escribir a quien escribió primero.',
                'Después de cada mensaje del cliente, la tienda puede mandar hasta 10 mensajes en las 48 horas siguientes. Por eso el bot contesta en un solo mensaje y manda menos fotos.',
                'Se pueden mandar textos, fotos (JPG o PNG de hasta 3 MB) y preguntas con hasta 3 botones. No se pueden mandar PDF, videos ni notas de voz.',
                'Pasadas 48 horas sin mensajes del cliente, nadie puede escribirle hasta que vuelva a escribir.',
              ].map((t) => (
                <li key={t}>
                  <CircleCheck aria-hidden="true" />
                  <span>{t}</span>
                </li>
              ))}
            </ul>
          </article>

          {connected && <ReferralCard channel="tiktok" tick={tick} />}
        </div>

        <aside className="meta-side">
          {canManage && (
            <div className={`card side-card ${connected ? '' : 'connect-hero'}`}>
              <b>{connected ? 'Volver a conectar' : 'Conectar TikTok'}</b>
              <ol className="steps small">
                <li>Se abre TikTok: entra con la cuenta del negocio.</li>
                <li>Acepta los permisos de mensajes.</li>
                <li>TikTok te devuelve a este panel y la cuenta queda conectada.</li>
              </ol>
              <p className="muted small">
                En la app de TikTok, la cuenta debe aceptar mensajes de todos (Configuración → Privacidad → Mensajes directos). Hace falta una cuenta de empresa
                o con acceso avanzado.
              </p>
              {!cfg?.enabled ? (
                <p className="notice">Falta configurar la app de TikTok en el servidor (TIKTOK_APP_ID, TIKTOK_APP_SECRET, TIKTOK_AUTH_URL y TIKTOK_REDIRECT_URI).</p>
              ) : (
                <button className="btn primary" type="button" disabled={busy} onClick={() => void connect()}>
                  {busy ? 'Conectando…' : cfg.simulated ? 'Conectar la cuenta de prueba (simulador)' : 'Conectar con TikTok'}
                </button>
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
          <div className="card side-card">
            <div className="section-title">
              <Bot aria-hidden="true" />
              <b>Qué hace el bot aquí</b>
            </div>
            <ul className="how-list small">
              {[
                'Contesta los mensajes directos con la información del catálogo y fotos de los productos.',
                'Marca los mensajes como vistos y muestra "escribiendo…" mientras prepara la respuesta.',
                'Si el cliente pide precio o un asesor, la conversación pasa a la bandeja.',
                'Si alguien contesta desde la app de TikTok, el bot se calla en ese chat.',
              ].map((t) => (
                <li key={t}>
                  <CircleCheck aria-hidden="true" />
                  <span>{t}</span>
                </li>
              ))}
            </ul>
          </div>
        </aside>
      </div>
    </section>
  );
}
