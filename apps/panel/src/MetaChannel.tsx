import { useEffect, useState } from 'react';
import { api, ApiError, type ChannelStatus, type CommentsResponse, type MetaPage, type PagesSignupConfig, type SocialComment } from './api';
import { runPagesLogin } from './signup';
import { playSound } from './sounds';
import { ago } from './time';
import { ChannelBadge } from './ui';

const LABELS = {
  facebook: { name: 'Facebook Messenger', channel: 'messenger' as const, account: 'página' },
  instagram: { name: 'Instagram', channel: 'instagram' as const, account: 'cuenta' },
};

/**
 * Sección de Facebook (Messenger) o Instagram: conectar la página (y su Instagram) con el inicio
 * de sesión de Meta, el estado de cada cuenta, las preguntas al abrir el chat y, en Instagram,
 * los comentarios de las publicaciones para contestarlos por privado.
 */
export function MetaChannel({ which, tick, onOpenConversation }: { which: 'facebook' | 'instagram'; tick: number; onOpenConversation: (id: string) => void }) {
  const L = LABELS[which];
  const [accounts, setAccounts] = useState<ChannelStatus[] | null>(null);
  const [cfg, setCfg] = useState<PagesSignupConfig | null>(null);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    api
      .channels()
      .then((r) => setAccounts(r.items.filter((c) => c.channel === L.channel)))
      .catch(() => setAccounts([]));
  }, [tick, refresh, L.channel]);
  useEffect(() => {
    api
      .metaSignup()
      .then(setCfg)
      .catch(() => setCfg({ enabled: false, canConnect: false }));
  }, []);

  return (
    <section className="channels-page meta-page">
      <div className="meta-head">
        <ChannelBadge channel={which} large />
        <div>
          <h2>{L.name}</h2>
          <p className="muted small">
            {which === 'instagram'
              ? 'Mensajes directos, respuestas y menciones en historias, y comentarios de las publicaciones.'
              : 'Mensajes de la página de Facebook.'}
          </p>
        </div>
      </div>

      {accounts === null && <p className="muted">Cargando…</p>}
      {accounts?.length === 0 && (
        <p className="muted">
          Todavía no hay {which === 'instagram' ? 'una cuenta de Instagram conectada' : 'una página conectada'}.
          {cfg?.canConnect ? ' Conéctala con el botón de abajo.' : ' Un administrador puede conectarla.'}
        </p>
      )}
      <ul className="channel-list">
        {accounts?.map((a) => (
          <AccountCard key={a.id} a={a} canManage={Boolean(cfg?.canConnect)} />
        ))}
      </ul>

      {which === 'instagram' && accounts && accounts.length > 0 && <Comments tick={tick} onOpenConversation={onOpenConversation} />}

      {cfg?.canConnect && <Connect cfg={cfg} which={which} onConnected={() => setRefresh((r) => r + 1)} />}
    </section>
  );
}

function AccountCard({ a, canManage }: { a: ChannelStatus; canManage: boolean }) {
  return (
    <li className="card channel-card">
      <div className="item-top">
        <b>{a.name}</b>
        <span className="muted small">conectada el {new Date(a.connectedAt).toLocaleDateString('es-VE')}</span>
      </div>
      <div className="chips">
        {a.token?.invalid ? <span className="chip hot">El bot no puede enviar</span> : <span className="chip ok">Funcionando</span>}
      </div>
      {a.token?.invalid && (
        <p className="notice">El bot perdió el permiso para enviar mensajes aquí. Un administrador debe volver a conectarla con el botón de abajo.</p>
      )}
      <IceBreakers accountId={a.id} canManage={canManage} />
    </li>
  );
}

/** Preguntas que el cliente ve al abrir el chat (hasta 4). Al tocarla, al bot le llega esa pregunta. */
function IceBreakers({ accountId, canManage }: { accountId: string; canManage: boolean }) {
  const [items, setItems] = useState<string[] | null>(null);
  const [saved, setSaved] = useState<string[]>([]);
  const [max, setMax] = useState(4);
  const [qMax, setQMax] = useState(80);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    api
      .iceBreakers(accountId)
      .then((r) => {
        const qs = r.items.map((i) => i.question);
        setItems(qs);
        setSaved(qs);
        setMax(r.max);
        setQMax(r.questionMax);
      })
      .catch((e) => {
        setItems([]);
        setNotice(e instanceof ApiError ? e.message : 'No se pudieron leer las preguntas.');
      });
  }, [accountId]);

  if (items === null) return <p className="muted small">Cargando preguntas…</p>;
  const changed = JSON.stringify(items.map((q) => q.trim())) !== JSON.stringify(saved);

  const save = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const clean = items.map((q) => q.trim()).filter(Boolean);
      await api.setIceBreakers(accountId, clean);
      setItems(clean);
      setSaved(clean);
      setNotice('Preguntas guardadas.');
      playSound('saved');
    } catch (e) {
      setNotice(e instanceof ApiError ? e.message : 'No se pudo guardar.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ice">
      <b className="small">Preguntas al abrir el chat</b>
      <p className="muted small">
        El cliente las ve como botones antes de escribir (en el teléfono). Al tocar una, el bot la responde. Hasta {max}.
      </p>
      {items.map((q, i) => (
        <span className="tc-row" key={i}>
          <input
            value={q}
            maxLength={qMax}
            disabled={!canManage || busy}
            onChange={(e) => setItems(items.map((x, j) => (j === i ? e.target.value : x)))}
            placeholder="Ej.: ¿Dónde quedan?"
            aria-label={`Pregunta ${i + 1}`}
            autoFocus={i === items.length - 1 && q === ''}
          />
          {canManage && (
            <button type="button" className="btn ghost small" onClick={() => setItems(items.filter((_, j) => j !== i))} disabled={busy}>
              Quitar
            </button>
          )}
        </span>
      ))}
      {canManage && (
        <span className="tc-row ice-actions">
          {items.length < max ? (
            <button type="button" className="btn ghost small" onClick={() => setItems([...items, ''])} disabled={busy}>
              + Agregar pregunta
            </button>
          ) : (
            <span />
          )}
          <button type="button" className="btn small primary" onClick={() => void save()} disabled={busy || !changed}>
            {busy ? 'Guardando…' : 'Guardar preguntas'}
          </button>
        </span>
      )}
      {notice && <p className="notice small">{notice}</p>}
    </div>
  );
}

/** Conectar la página de Facebook (y su Instagram) con el inicio de sesión de Meta. */
function Connect({ cfg, which, onConnected }: { cfg: PagesSignupConfig; which: 'facebook' | 'instagram'; onConnected: () => void }) {
  const [token, setToken] = useState<string | null>(null);
  const [pages, setPages] = useState<MetaPage[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string; warnings?: string[] } | null>(null);

  const start = async () => {
    setBusy(true);
    setResult(null);
    try {
      const t = cfg.simulated ? 'simulador' : await runPagesLogin(cfg);
      setToken(t);
      setPages((await api.metaPages(t)).pages);
    } catch (e) {
      setResult({ ok: false, text: e instanceof Error ? e.message : 'No se pudo iniciar sesión en Meta' });
    } finally {
      setBusy(false);
    }
  };

  const connect = async (page: MetaPage) => {
    if (!token) return;
    setBusy(true);
    try {
      const r = await api.connectMeta(token, page.id, true);
      const names = r.connected.map((c) => (c.channel === 'instagram' ? `Instagram ${c.name ?? ''}` : `la página ${c.name ?? ''}`).trim());
      setResult({ ok: true, text: `Listo: quedó conectada ${names.join(' y ')}.`, warnings: r.warnings });
      setPages(null);
      playSound('saved');
      onConnected();
    } catch (e) {
      setResult({ ok: false, text: e instanceof ApiError ? e.message : 'No se pudo conectar' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card connect-box">
      <b>Conectar {which === 'instagram' ? 'Instagram' : 'la página de Facebook'}</b>
      <p className="muted">
        Se abre una ventana de Meta: entra con una cuenta de Facebook que administre la página, acepta los permisos y elige la página. Si tiene una
        cuenta de Instagram profesional vinculada, se conecta también.
        {which === 'instagram' && ' En Instagram, además, hay que activar "Permitir acceso a los mensajes" (Configuración → Mensajes → Herramientas conectadas).'}
      </p>
      {!cfg.enabled ? (
        <p className="notice">Falta configurar la app de Meta en el servidor (META_APP_ID y META_APP_SECRET).</p>
      ) : !pages ? (
        <button className="btn primary" type="button" disabled={busy} onClick={() => void start()}>
          {busy ? 'Abriendo Meta…' : cfg.simulated ? 'Conectar la página de prueba (simulador)' : 'Iniciar sesión con Facebook'}
        </button>
      ) : pages.length === 0 ? (
        <p className="notice">Esa cuenta de Facebook no administra ninguna página, o no se aceptó el permiso para verlas.</p>
      ) : (
        <ul className="page-pick">
          {pages.map((p) => (
            <li key={p.id}>
              <span>
                <b>{p.name ?? p.id}</b>
                <span className="muted small">{p.instagram ? ` · Instagram @${p.instagram.username ?? p.instagram.id}` : ' · sin Instagram vinculado'}</span>
              </span>
              <button className="btn small primary" type="button" disabled={busy} onClick={() => void connect(p)}>
                Conectar
              </button>
            </li>
          ))}
        </ul>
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
  );
}

const MEDIA_LABEL: Record<string, string> = { REELS: 'un reel', FEED: 'una publicación', STORY: 'una historia', AD: 'un anuncio' };

/** Comentarios de clientes en las publicaciones de Instagram, para contestarlos por privado. */
function Comments({ tick, onOpenConversation }: { tick: number; onOpenConversation: (id: string) => void }) {
  const [data, setData] = useState<CommentsResponse | null>(null);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api
      .comments()
      .then(setData)
      .catch(() => setError('No se pudieron cargar los comentarios.'));
  }, [tick, reload]);
  if (error) return <p className="error">{error}</p>;
  if (!data) return null;
  const pending = data.items.filter((c) => c.canReply).length;

  return (
    <div className="card comments-box">
      <div className="templates-head">
        <b>Comentarios en las publicaciones</b>
        {pending > 0 && <span className="chip warn-chip">{pending} sin contestar</span>}
      </div>
      <p className="muted small">
        Instagram deja contestar cada comentario con un solo mensaje privado, dentro de 7 días. Si el cliente responde, la conversación sigue en la
        bandeja como cualquier otra.
      </p>
      <AutoReply settings={data.settings} canManage={data.canManage} onSaved={() => setReload((r) => r + 1)} />
      {data.items.length === 0 && <p className="muted small">Todavía no llegaron comentarios.</p>}
      <ul className="comment-list">
        {data.items.map((c) => (
          <CommentRow key={c.id} c={c} onDone={() => setReload((r) => r + 1)} onOpenConversation={onOpenConversation} />
        ))}
      </ul>
    </div>
  );
}

function AutoReply({ settings, canManage, onSaved }: { settings: CommentsResponse['settings']; canManage: boolean; onSaved: () => void }) {
  const [on, setOn] = useState(settings.autoReply);
  const [text, setText] = useState(settings.replyText);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const changed = on !== settings.autoReply || text.trim() !== settings.replyText;
  const save = async () => {
    setBusy(true);
    setNotice(null);
    try {
      await api.setCommentSettings({ autoReply: on, replyText: text.trim() });
      setNotice('Guardado.');
      playSound('saved');
      onSaved();
    } catch (e) {
      setNotice(e instanceof ApiError ? e.message : 'No se pudo guardar.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="auto-reply">
      <label className="check-row">
        <input type="checkbox" checked={on} disabled={!canManage || busy} onChange={(e) => setOn(e.target.checked)} />
        El bot contesta solo por privado cada comentario nuevo
      </label>
      {on && (
        <textarea value={text} rows={2} maxLength={1000} disabled={!canManage || busy} onChange={(e) => setText(e.target.value)} aria-label="Mensaje que manda el bot" />
      )}
      {canManage && changed && (
        <button type="button" className="btn small primary" onClick={() => void save()} disabled={busy || !text.trim()}>
          {busy ? 'Guardando…' : 'Guardar'}
        </button>
      )}
      {!canManage && <span className="muted small">Solo el dueño o un administrador puede cambiar esto.</span>}
      {notice && <span className="muted small">{notice}</span>}
    </div>
  );
}

function CommentRow({ c, onDone, onOpenConversation }: { c: SocialComment; onDone: () => void; onOpenConversation: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.replyComment(c.id, text.trim());
      playSound('sent');
      setOpen(false);
      onDone();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'No se pudo enviar.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className={`comment ${c.status}`}>
      <div className="item-top">
        <span>
          <b>{c.author ? `@${c.author}` : 'Cliente'}</b>
          <span className="muted small"> en {MEDIA_LABEL[c.mediaType ?? ''] ?? 'una publicación'}</span>
        </span>
        <span className="muted small">{ago(c.at)}</span>
      </div>
      <p className="comment-text">{c.text || <span className="muted">(sin texto)</span>}</p>
      {c.status === 'replied' && c.reply && (
        <p className="muted small">
          {c.reply.by} le escribió por privado: «{c.reply.text.slice(0, 120)}»
          {c.conversationId && (
            <>
              {' · '}
              <button type="button" className="link-btn" onClick={() => onOpenConversation(c.conversationId!)}>
                Abrir conversación
              </button>
            </>
          )}
        </p>
      )}
      {c.status === 'failed' && <p className="error small">No se pudo enviar: {c.error}</p>}
      {c.status === 'ignored' && <p className="muted small">Marcado como "no hace falta contestar".</p>}
      {c.canReply && !open && (
        <span className="tc-row comment-actions">
          <button type="button" className="btn small" onClick={() => setOpen(true)}>
            Contestar por privado
          </button>
          <button
            type="button"
            className="btn ghost small"
            onClick={() =>
              void api
                .ignoreComment(c.id)
                .then(onDone)
                .catch(() => undefined)
            }
          >
            No hace falta
          </button>
        </span>
      )}
      {!c.canReply && (c.status === 'new' || c.status === 'failed') && <p className="muted small">Pasaron más de 7 días: Instagram ya no deja contestarlo por privado.</p>}
      {open && (
        <div className="comment-reply">
          <textarea value={text} rows={2} maxLength={1000} onChange={(e) => setText(e.target.value)} placeholder="Escribe el mensaje privado…" autoFocus />
          <span className="tc-row">
            <span className="muted small">Se puede mandar uno solo por comentario.</span>
            <span>
              <button type="button" className="btn ghost small" onClick={() => setOpen(false)} disabled={busy}>
                Cancelar
              </button>{' '}
              <button type="button" className="btn small primary" onClick={() => void send()} disabled={busy || !text.trim()}>
                {busy ? 'Enviando…' : 'Enviar'}
              </button>
            </span>
          </span>
          {error && <p className="error small">{error}</p>}
        </div>
      )}
    </li>
  );
}
