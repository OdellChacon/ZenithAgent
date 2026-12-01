import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useState } from 'react';
import { Bot, CircleCheck, Eye, EyeOff, Hand, MessageCircle, MessageCircleQuestionMark, Plus, X } from 'lucide-react';
import { api, ApiError, type ChannelStatus, type CommentsResponse, type MetaPage, type PagesSignupConfig, type SocialComment } from './api';
import { EmptyState } from './EmptyState';
import { ReferralCard } from './Referrals';
import { runPagesLogin } from './signup';
import { playSound } from './sounds';
import { ago } from './time';
import { Avatar, ChannelBadge } from './ui';

type Which = 'facebook' | 'instagram';

const LABELS = {
  facebook: {
    name: 'Facebook Messenger',
    channel: 'messenger' as const,
    what: 'la página de Facebook',
    intro: 'Mensajes que los clientes le escriben a la página de Facebook.',
  },
  instagram: {
    name: 'Instagram',
    channel: 'instagram' as const,
    what: 'la cuenta de Instagram',
    intro: 'Mensajes directos, respuestas y menciones en historias, y comentarios de las publicaciones.',
  },
};

const spring = { type: 'spring', stiffness: 420, damping: 34 } as const;

/**
 * Sección de Facebook (Messenger) o Instagram: el estado de cada cuenta, las preguntas al abrir
 * el chat, en Instagram los comentarios para contestarlos por privado, y a un costado la conexión
 * con Meta y lo que hace el bot en este canal.
 */
export function MetaChannel({ which, tick, onOpenConversation }: { which: Which; tick: number; onOpenConversation: (id: string) => void }) {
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

  const connected = Boolean(accounts && accounts.length > 0);
  const broken = accounts?.some((a) => a.token?.invalid) ?? false;
  const canManage = Boolean(cfg?.canConnect);

  return (
    <section className="channels-page meta-page">
      <header className="meta-head">
        <ChannelBadge channel={which} large />
        <div className="meta-head-text">
          <h2>{L.name}</h2>
          <p className="muted small">{L.intro}</p>
        </div>
        {accounts !== null && (
          <span className={`chip ${!connected ? 'muted-chip' : broken ? 'hot' : 'ok'}`}>
            {!connected ? 'Sin conectar' : broken ? 'Necesita atención' : 'Conectado'}
          </span>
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
                title={`Todavía no está conectada ${L.what}`}
                text={canManage ? 'Conéctala con el botón de la derecha y el bot empieza a atender ahí.' : 'Un dueño o administrador del panel puede conectarla.'}
              />
            </div>
          )}
          {accounts?.map((a) => <AccountCard key={a.id} a={a} which={which} canManage={canManage} />)}
          {connected && <Comments tick={tick} channel={L.channel} onOpenConversation={onOpenConversation} />}
          {connected && <ReferralCard channel={L.channel} tick={tick} />}
        </div>

        <aside className="meta-side">
          {cfg?.canConnect && <Connect cfg={cfg} which={which} connected={connected} onConnected={() => setRefresh((r) => r + 1)} />}
          <HowItWorks which={which} />
        </aside>
      </div>
    </section>
  );
}

function AccountCard({ a, which, canManage }: { a: ChannelStatus; which: Which; canManage: boolean }) {
  const bad = Boolean(a.token?.invalid);
  return (
    <article className="card account-card">
      <div className="account-top">
        <ChannelBadge channel={which} />
        <div className="account-name">
          <b>{a.name}</b>
          <span className="muted small">Conectada el {new Date(a.connectedAt).toLocaleDateString('es-VE', { day: 'numeric', month: 'long', year: 'numeric' })}</span>
        </div>
        {bad ? <span className="chip hot">El bot no puede enviar</span> : <span className="chip ok">Funcionando</span>}
      </div>
      {bad && (
        <p className="notice">
          El bot perdió el permiso para enviar mensajes aquí. Un administrador debe volver a conectarla con el botón «Volver a conectar».
        </p>
      )}
      <IceBreakers accountId={a.id} accountName={a.name} which={which} canManage={canManage} />
      {which === 'facebook' && <MessengerWelcomeEditor accountId={a.id} accountName={a.name} canManage={canManage} />}
    </article>
  );
}

/**
 * Pantalla de bienvenida de Messenger: el saludo que ve quien abre el chat por primera vez, el
 * botón "Empezar" y el menú fijo (botones que al tocarlos le mandan ese texto al bot).
 */
function MessengerWelcomeEditor({ accountId, accountName, canManage }: { accountId: string; accountName: string; canManage: boolean }) {
  const [form, setForm] = useState<{ getStarted: boolean; greeting: string; menu: string[] } | null>(null);
  const [saved, setSaved] = useState('');
  const [limits, setLimits] = useState({ greetingMax: 160, menuMax: 5, menuTitleMax: 30 });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    api
      .welcome(accountId)
      .then((w) => {
        const f = { getStarted: w.getStarted, greeting: w.greeting, menu: w.menu };
        setForm(f);
        setSaved(JSON.stringify(f));
        if (w.limits) setLimits(w.limits);
      })
      .catch((e) => {
        setForm({ getStarted: false, greeting: '', menu: [] });
        setNotice({ ok: false, text: e instanceof ApiError ? e.message : 'No se pudo leer la bienvenida.' });
      });
  }, [accountId]);

  if (!form) return <p className="muted small">Cargando la bienvenida…</p>;
  const clean = { getStarted: form.getStarted || form.menu.some((m) => m.trim()), greeting: form.greeting.trim(), menu: form.menu.map((m) => m.trim()).filter(Boolean) };
  const changed = JSON.stringify(clean) !== saved;
  const save = async () => {
    setBusy(true);
    setNotice(null);
    try {
      await api.setWelcome(accountId, clean);
      setForm(clean);
      setSaved(JSON.stringify(clean));
      setNotice({ ok: true, text: 'Bienvenida guardada. Ya la ven quienes abren el chat por primera vez.' });
      playSound('saved');
    } catch (e) {
      setNotice({ ok: false, text: e instanceof ApiError ? e.message : 'No se pudo guardar.' });
    } finally {
      setBusy(false);
    }
  };
  const firstName = 'Ana';

  return (
    <div className="ice">
      <div className="ice-form">
        <div className="section-title">
          <Hand aria-hidden="true" />
          <span>
            <b>Bienvenida de Messenger</b>
            <span className="muted small">Lo que ve alguien que abre el chat de la página por primera vez, antes de escribir.</span>
          </span>
        </div>
        <label className="field">
          <span className="small">Saludo</span>
          <textarea
            rows={2}
            value={form.greeting}
            maxLength={limits.greetingMax}
            disabled={!canManage || busy}
            placeholder="Ej.: ¡Hola {{user_first_name}}! Somos Inversiones Mora Mora. Pregúntanos por cerámicas, sanitarios y más."
            onChange={(e) => setForm({ ...form, greeting: e.target.value })}
          />
          <span className="counter">
            {form.greeting.length}/{limits.greetingMax} · {'{{user_first_name}}'} pone el nombre del cliente
          </span>
        </label>
        <label className="toggle-row">
          <span>
            <b className="small">Botón «Empezar»</b>
            <span className="muted small">Al tocarlo, el bot saluda. Hace falta si hay menú.</span>
          </span>
          <span className="bot-setting-switch">
            <input
              type="checkbox"
              checked={clean.getStarted}
              disabled={!canManage || busy || clean.menu.length > 0}
              onChange={(e) => setForm({ ...form, getStarted: e.target.checked })}
            />
            <span className={`switch ${clean.getStarted ? 'on' : ''}`} aria-hidden="true" />
            <span className="sr-only">Mostrar el botón Empezar</span>
          </span>
        </label>
        <span className="small">
          <b>Menú fijo</b> <span className="muted">(hasta {limits.menuMax} botones; al tocar uno, el bot recibe ese texto)</span>
        </span>
        <ol className="ice-list">
          {form.menu.map((m, i) => (
            <li key={i}>
              <span className="ice-num" aria-hidden="true">
                {i + 1}
              </span>
              <span className="ice-input">
                <input
                  value={m}
                  maxLength={limits.menuTitleMax}
                  disabled={!canManage || busy}
                  placeholder={['Ver catálogo', 'Hablar con un asesor', 'Ubicación y horario'][i] ?? 'Texto del botón'}
                  aria-label={`Botón ${i + 1} del menú`}
                  autoFocus={i === form.menu.length - 1 && m === ''}
                  onChange={(e) => setForm({ ...form, menu: form.menu.map((x, j) => (j === i ? e.target.value : x)) })}
                />
                <span className="ice-count">
                  {m.length}/{limits.menuTitleMax}
                </span>
              </span>
              {canManage && (
                <button type="button" className="icon-btn" onClick={() => setForm({ ...form, menu: form.menu.filter((_, j) => j !== i) })} disabled={busy} aria-label={`Quitar el botón ${i + 1}`}>
                  <X aria-hidden="true" />
                </button>
              )}
            </li>
          ))}
        </ol>
        {canManage && (
          <div className="ice-actions">
            {form.menu.length < limits.menuMax && (
              <button type="button" className="btn ghost small" onClick={() => setForm({ ...form, menu: [...form.menu, ''] })} disabled={busy}>
                <Plus aria-hidden="true" /> Agregar botón
              </button>
            )}
            <button type="button" className="btn small primary" onClick={() => void save()} disabled={busy || !changed}>
              {busy ? 'Guardando…' : 'Guardar bienvenida'}
            </button>
          </div>
        )}
        {notice && (
          <p role="status" className={`small ${notice.ok ? 'ok-text' : 'error'}`}>
            {notice.text}
          </p>
        )}
      </div>
      <figure className="ice-phone facebook" aria-label="Vista previa en el teléfono">
        <div className="ice-phone-head">
          <ChannelBadge channel="facebook" />
          <span>{accountName}</span>
        </div>
        <div className="ice-phone-body">
          {clean.greeting ? <p className="small welcome-text">{clean.greeting.replace(/\{\{user_first_name\}\}/g, firstName)}</p> : <p className="muted small">Sin saludo</p>}
          {clean.getStarted && <span className="welcome-start">Empezar</span>}
          {clean.menu.length > 0 && (
            <div className="welcome-menu">
              {clean.menu.map((m) => (
                <span key={m}>{m}</span>
              ))}
            </div>
          )}
        </div>
        <figcaption className="muted small">Así lo ve el cliente</figcaption>
      </figure>
    </div>
  );
}

/** Preguntas que el cliente ve al abrir el chat (hasta 4). Al tocarla, al bot le llega esa pregunta. */
function IceBreakers({ accountId, accountName, which, canManage }: { accountId: string; accountName: string; which: Which; canManage: boolean }) {
  const [items, setItems] = useState<string[] | null>(null);
  const [saved, setSaved] = useState<string[]>([]);
  const [max, setMax] = useState(4);
  const [qMax, setQMax] = useState(80);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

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
        setNotice({ ok: false, text: e instanceof ApiError ? e.message : 'No se pudieron leer las preguntas.' });
      });
  }, [accountId]);

  if (items === null) return <p className="muted small">Cargando preguntas…</p>;
  const clean = items.map((q) => q.trim()).filter(Boolean);
  const changed = JSON.stringify(items.map((q) => q.trim())) !== JSON.stringify(saved);

  const save = async () => {
    setBusy(true);
    setNotice(null);
    try {
      await api.setIceBreakers(accountId, clean);
      setItems(clean);
      setSaved(clean);
      setNotice({ ok: true, text: clean.length ? 'Preguntas guardadas. Ya las ven los clientes nuevos.' : 'Se quitaron las preguntas.' });
      playSound('saved');
    } catch (e) {
      setNotice({ ok: false, text: e instanceof ApiError ? e.message : 'No se pudo guardar.' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ice">
      <div className="ice-form">
        <div className="section-title">
          <MessageCircleQuestionMark aria-hidden="true" />
          <span>
            <b>Preguntas al abrir el chat</b>
            <span className="muted small">
              El cliente las ve como botones antes de escribir. Al tocar una, el bot la responde. Hasta {max}.
            </span>
          </span>
        </div>

        {items.length === 0 && !canManage && <p className="muted small">No hay preguntas cargadas.</p>}
        <ol className="ice-list">
          <AnimatePresence initial={false}>
            {items.map((q, i) => (
              <motion.li key={i} layout initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, height: 0 }} transition={spring}>
                <span className="ice-num" aria-hidden="true">
                  {i + 1}
                </span>
                <span className="ice-input">
                  <input
                    value={q}
                    maxLength={qMax}
                    disabled={!canManage || busy}
                    onChange={(e) => setItems(items.map((x, j) => (j === i ? e.target.value : x)))}
                    placeholder={['Ej.: ¿Dónde quedan?', 'Ej.: ¿Qué horario tienen?', 'Ej.: ¿Hacen envíos?', 'Ej.: Quiero un presupuesto'][i] ?? 'Escribe una pregunta'}
                    aria-label={`Pregunta ${i + 1}`}
                    autoFocus={i === items.length - 1 && q === ''}
                  />
                  <span className={`ice-count ${q.length > qMax - 10 ? 'near' : ''}`}>
                    {q.length}/{qMax}
                  </span>
                </span>
                {canManage && (
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => setItems(items.filter((_, j) => j !== i))}
                    disabled={busy}
                    aria-label={`Quitar la pregunta ${i + 1}`}
                    title="Quitar"
                  >
                    <X aria-hidden="true" />
                  </button>
                )}
              </motion.li>
            ))}
          </AnimatePresence>
        </ol>

        {canManage && (
          <div className="ice-actions">
            {items.length < max && (
              <button type="button" className="btn ghost small" onClick={() => setItems([...items, ''])} disabled={busy}>
                <Plus aria-hidden="true" /> Agregar pregunta
              </button>
            )}
            <button type="button" className="btn small primary" onClick={() => void save()} disabled={busy || !changed}>
              {busy ? 'Guardando…' : 'Guardar preguntas'}
            </button>
          </div>
        )}
        {notice && (
          <p role="status" className={`small ${notice.ok ? 'ok-text' : 'error'}`}>
            {notice.text}
          </p>
        )}
      </div>

      <IcePreview which={which} name={accountName} questions={clean} />
    </div>
  );
}

/** Cómo se ven las preguntas en el teléfono del cliente al abrir un chat nuevo. */
function IcePreview({ which, name, questions }: { which: Which; name: string; questions: string[] }) {
  return (
    <figure className={`ice-phone ${which}`} aria-label="Vista previa en el teléfono">
      <div className="ice-phone-head">
        <ChannelBadge channel={which} />
        <span>{name}</span>
      </div>
      <div className="ice-phone-body">
        {questions.length === 0 ? (
          <p className="muted small">Sin preguntas: el cliente ve el chat vacío y escribe lo que quiera.</p>
        ) : (
          <>
            <p className="muted small">Toca una pregunta para empezar</p>
            {questions.map((q, i) => (
              <span className="ice-chip" key={`${i}-${q}`}>
                {q}
              </span>
            ))}
          </>
        )}
      </div>
      <figcaption className="muted small">Así lo ve el cliente</figcaption>
    </figure>
  );
}

/** Conectar la página de Facebook (y su Instagram) con el inicio de sesión de Meta. */
function Connect({ cfg, which, connected, onConnected }: { cfg: PagesSignupConfig; which: Which; connected: boolean; onConnected: () => void }) {
  const [open, setOpen] = useState(!connected);
  const [token, setToken] = useState<string | null>(null);
  const [pages, setPages] = useState<MetaPage[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string; warnings?: string[] } | null>(null);

  useEffect(() => setOpen(!connected), [connected]);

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
        <p className="muted small">Si cambió la contraseña de Facebook o el bot dejó de enviar, vuelve a conectar la página.</p>
        <button type="button" className="btn small" onClick={() => setOpen(true)}>
          Volver a conectar
        </button>
        {resultBox}
      </div>
    );
  }

  return (
    <div className={`card side-card ${connected ? '' : 'connect-hero'}`}>
      <b>{connected ? 'Volver a conectar' : `Conectar ${which === 'instagram' ? 'Instagram' : 'la página de Facebook'}`}</b>
      <ol className="steps small">
        <li>Entra con una cuenta de Facebook que administre la página.</li>
        <li>Acepta los permisos y elige la página.</li>
        <li>Si tiene un Instagram profesional vinculado, se conecta también.</li>
      </ol>
      {which === 'instagram' && (
        <p className="muted small">
          En Instagram hay que activar «Permitir acceso a los mensajes» (Configuración → Mensajes → Herramientas conectadas).
        </p>
      )}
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
                <span className="muted small">{p.instagram ? `Instagram @${p.instagram.username ?? p.instagram.id}` : 'Sin Instagram vinculado'}</span>
              </span>
              <button className="btn small primary" type="button" disabled={busy} onClick={() => void connect(p)}>
                Conectar
              </button>
            </li>
          ))}
        </ul>
      )}
      {connected && !pages && (
        <button type="button" className="btn ghost small" onClick={() => setOpen(false)} disabled={busy}>
          Cancelar
        </button>
      )}
      {resultBox}
    </div>
  );
}

/** Lo que el bot hace en este canal, en palabras simples. */
function HowItWorks({ which }: { which: Which }) {
  const items =
    which === 'instagram'
      ? [
          'Responde los mensajes directos; si muestra varios productos, van en un carrusel con botones.',
          'Contesta las respuestas a las historias y agradece cuando mencionan a la tienda.',
          'Los comentarios llegan a esta página para contestarlos por privado y en público.',
          'Si el cliente pide precio o un asesor, la conversación pasa a la bandeja.',
        ]
      : [
          'Responde los mensajes de la página; si muestra varios productos, van en un carrusel con botones.',
          'Los comentarios de las publicaciones llegan aquí para contestarlos por privado y en público.',
          'Si el cliente pide precio o un asesor, la conversación pasa a la bandeja.',
          'Después de 24 horas sin respuesta del cliente, solo un asesor puede escribirle (hasta 7 días).',
        ];
  return (
    <div className="card side-card">
      <div className="section-title">
        <Bot aria-hidden="true" />
        <b>Qué hace el bot aquí</b>
      </div>
      <ul className="how-list small">
        {items.map((t) => (
          <li key={t}>
            <CircleCheck aria-hidden="true" />
            <span>{t}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const MEDIA_LABEL: Record<string, string> = { REELS: 'Reel', FEED: 'Publicación', STORY: 'Historia', AD: 'Anuncio', FB_POST: 'Publicación', TIKTOK_VIDEO: 'Video' };

type Filter = 'pending' | 'done' | 'all';
const FILTERS: { id: Filter; label: string }[] = [
  { id: 'pending', label: 'Sin contestar' },
  { id: 'done', label: 'Contestados' },
  { id: 'all', label: 'Todos' },
];

/** Comentarios de clientes en las publicaciones (Instagram o la página de Facebook). */
function Comments({ tick, channel, onOpenConversation }: { tick: number; channel: 'instagram' | 'messenger'; onOpenConversation: (id: string) => void }) {
  const [data, setData] = useState<CommentsResponse | null>(null);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('pending');
  useEffect(() => {
    api
      .comments(channel)
      .then((r) => {
        setData(r);
        setError(null);
      })
      .catch(() => setError('No se pudieron cargar los comentarios.'));
  }, [tick, reload, channel]);
  if (error) return <p className="error">{error}</p>;
  if (!data) return null;

  const counts: Record<Filter, number> = {
    pending: data.items.filter((c) => c.canReply).length,
    done: data.items.filter((c) => !c.canReply).length,
    all: data.items.length,
  };
  const shown = data.items.filter((c) => (filter === 'all' ? true : filter === 'pending' ? c.canReply : !c.canReply));

  return (
    <article className="card comments-box">
      <div className="comments-head">
        <div className="section-title">
          <MessageCircle aria-hidden="true" />
          <span>
            <b>Comentarios en las publicaciones</b>
            <span className="muted small">
              Cada comentario se puede contestar con un solo mensaje privado (dentro de 7 días) y también en público, debajo del comentario.
            </span>
          </span>
        </div>
        {counts.pending > 0 && <span className="chip warn-chip">{counts.pending} sin contestar</span>}
      </div>

      <AutoReply settings={data.settings} canManage={data.canManage} onSaved={() => setReload((r) => r + 1)} />

      <nav className="tabs comment-tabs" role="tablist" aria-label="Filtrar comentarios">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            role="tab"
            type="button"
            className="tab"
            aria-selected={filter === f.id}
            onClick={() => {
              if (filter !== f.id) playSound('tap');
              setFilter(f.id);
            }}
          >
            {filter === f.id && <motion.i className="tab-pill" layoutId="comment-tab" transition={spring} />}
            <span>
              {f.label}
              {counts[f.id] > 0 && <span className={`count ${f.id === 'pending' ? 'hot' : ''}`}>{counts[f.id]}</span>}
            </span>
          </button>
        ))}
      </nav>

      {shown.length === 0 ? (
        <EmptyState
          icon={filter === 'pending' ? CircleCheck : MessageCircle}
          tone={filter === 'pending' ? 'ok' : 'muted'}
          title={filter === 'pending' ? (data.items.length ? 'Todo contestado' : 'Todavía no hay comentarios') : 'Nada por aquí'}
          text={
            filter === 'pending'
              ? data.items.length
                ? 'No quedan comentarios esperando respuesta.'
                : channel === 'instagram'
                  ? 'Cuando un cliente comente una publicación o un reel, aparece aquí.'
                  : 'Cuando un cliente comente una publicación de la página, aparece aquí.'
              : 'Todavía no hay comentarios contestados.'
          }
        />
      ) : (
        <ul className="comment-list">
          <AnimatePresence initial={false}>
            {shown.map((c) => (
              <CommentRow key={c.id} c={c} canManage={data.canManage} onDone={() => setReload((r) => r + 1)} onOpenConversation={onOpenConversation} />
            ))}
          </AnimatePresence>
        </ul>
      )}
    </article>
  );
}

function AutoReply({ settings, canManage, onSaved }: { settings: CommentsResponse['settings']; canManage: boolean; onSaved: () => void }) {
  const [on, setOn] = useState(settings.autoReply);
  const [text, setText] = useState(settings.replyText);
  const [pub, setPub] = useState(settings.publicReply);
  const [pubText, setPubText] = useState(settings.publicReplyText);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const changed = on !== settings.autoReply || text.trim() !== settings.replyText || pub !== settings.publicReply || pubText.trim() !== settings.publicReplyText;
  const save = async () => {
    setBusy(true);
    setNotice(null);
    try {
      await api.setCommentSettings({ autoReply: on, replyText: text.trim(), publicReply: pub, publicReplyText: pubText.trim() });
      setNotice({ ok: true, text: 'Guardado.' });
      playSound('saved');
      onSaved();
    } catch (e) {
      setNotice({ ok: false, text: e instanceof ApiError ? e.message : 'No se pudo guardar.' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={`auto-reply ${on ? 'on' : ''}`}>
      <div className="auto-reply-top">
        <span className="bot-setting-icon" aria-hidden="true">
          <Bot />
        </span>
        <span className="bot-setting-text">
          <b>Respuesta automática</b>
          <span className="muted small">
            {on ? 'El bot le escribe por privado a cada persona que comenta.' : 'Apagada: los comentarios esperan a que un asesor los conteste.'}
          </span>
        </span>
        {canManage ? (
          <label className="bot-setting-switch">
            <input type="checkbox" checked={on} disabled={busy} onChange={(e) => setOn(e.target.checked)} />
            <span className={`switch big ${on ? 'on' : ''}`} aria-hidden="true" />
            <span className="sr-only">El bot contesta solo por privado cada comentario nuevo</span>
          </label>
        ) : (
          <span className={`chip ${on ? 'ok' : 'muted-chip'}`}>{on ? 'Activada' : 'Desactivada'}</span>
        )}
      </div>
      <AnimatePresence initial={false}>
        {on && (
          <motion.div className="auto-reply-body" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={spring}>
            <label className="field">
              <span className="small">Mensaje privado que manda el bot</span>
              <textarea value={text} rows={2} maxLength={1000} disabled={!canManage || busy} onChange={(e) => setText(e.target.value)} />
            </label>
            <label className="toggle-row">
              <span>
                <b className="small">También contestar en público</b>
                <span className="muted small">Debajo del comentario, para que otros vean que la tienda responde.</span>
              </span>
              <span className="bot-setting-switch">
                <input type="checkbox" checked={pub} disabled={!canManage || busy} onChange={(e) => setPub(e.target.checked)} />
                <span className={`switch ${pub ? 'on' : ''}`} aria-hidden="true" />
                <span className="sr-only">También contestar en público</span>
              </span>
            </label>
            {pub && (
              <label className="field">
                <span className="small">Respuesta pública</span>
                <textarea value={pubText} rows={2} maxLength={1000} disabled={!canManage || busy} onChange={(e) => setPubText(e.target.value)} />
              </label>
            )}
          </motion.div>
        )}
      </AnimatePresence>
      {(changed || notice) && (
        <div className="auto-reply-actions">
          {notice && <span className={`small ${notice.ok ? 'ok-text' : 'error'}`}>{notice.text}</span>}
          {canManage && changed && (
            <button type="button" className="btn small primary" onClick={() => void save()} disabled={busy || (on && !text.trim()) || (pub && !pubText.trim())}>
              {busy ? 'Guardando…' : 'Guardar'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function CommentRow({ c, canManage, onDone, onOpenConversation }: { c: SocialComment; canManage: boolean; onDone: () => void; onOpenConversation: (id: string) => void }) {
  const [open, setOpen] = useState<null | 'private' | 'public'>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = c.authorName ?? (c.author ? `@${c.author}` : 'Cliente');
  const sendPublic = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.replyCommentPublic(c.id, text.trim());
      playSound('sent');
      setOpen(null);
      setText('');
      onDone();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'No se pudo enviar.');
    } finally {
      setBusy(false);
    }
  };
  const toggleHidden = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.hideComment(c.id, !c.hidden);
      onDone();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'No se pudo cambiar.');
    } finally {
      setBusy(false);
    }
  };
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.replyComment(c.id, text.trim());
      playSound('sent');
      setOpen(null);
      setText('');
      onDone();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'No se pudo enviar.');
    } finally {
      setBusy(false);
    }
  };
  const ignore = async () => {
    setBusy(true);
    try {
      await api.ignoreComment(c.id);
      onDone();
    } catch {
      setError('No se pudo marcar.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <motion.li
      className={`comment ${c.status} ${c.canReply ? 'waiting' : ''} ${c.hidden ? 'is-hidden' : ''}`}
      layout
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.97 }}
      transition={spring}
    >
      <Avatar name={c.authorName ?? c.author ?? 'Cliente'} size="sm" />
      <div className="comment-body">
        <div className="comment-meta">
          <b>{name}</b>
          <span className="chip muted-chip">{MEDIA_LABEL[c.mediaType ?? ''] ?? 'Publicación'}</span>
          {c.hidden && <span className="chip warn-chip">Oculto</span>}
          <span className="muted small comment-time">{ago(c.at)}</span>
          {canManage && c.canHide && (
            <button
              type="button"
              className="icon-btn comment-hide"
              onClick={() => void toggleHidden()}
              disabled={busy}
              title={c.hidden ? 'Volver a mostrar el comentario' : 'Ocultar el comentario (spam o insultos): solo lo sigue viendo quien lo escribió'}
              aria-label={c.hidden ? 'Volver a mostrar el comentario' : 'Ocultar el comentario'}
            >
              {c.hidden ? <Eye aria-hidden="true" /> : <EyeOff aria-hidden="true" />}
            </button>
          )}
        </div>
        <p className="comment-text">{c.text || <span className="muted">(sin texto)</span>}</p>
        {c.publicReply && (
          <div className="comment-answer public">
            <span className="small">
              <b>{c.publicReply.by}</b> respondió en público
            </span>
            <p className="small">«{c.publicReply.text}»</p>
          </div>
        )}
        {c.publicError && !c.publicReply && <p className="error small">No se pudo responder en público: {c.publicError}</p>}

        {c.status === 'replied' && c.reply && (
          <div className="comment-answer">
            <span className="small">
              <b>{c.reply.by}</b> le escribió por privado
            </span>
            <p className="small">«{c.reply.text.length > 160 ? `${c.reply.text.slice(0, 160)}…` : c.reply.text}»</p>
            {c.conversationId && (
              <button type="button" className="link-btn small" onClick={() => onOpenConversation(c.conversationId!)}>
                Abrir conversación
              </button>
            )}
          </div>
        )}
        {c.status === 'failed' && <p className="error small">No se pudo enviar: {c.error}</p>}
        {c.status === 'ignored' && <p className="muted small">Marcado como «no hace falta contestar».</p>}
        {!c.canReply && (c.status === 'new' || c.status === 'failed') && (
          <p className="muted small">Pasaron más de 7 días: Instagram ya no deja contestarlo por privado.</p>
        )}

        {!open && (c.canReply || c.canReplyPublic) && (
          <div className="comment-actions">
            {c.canReply && (
              <button type="button" className="btn small primary" onClick={() => setOpen('private')} disabled={busy}>
                Contestar por privado
              </button>
            )}
            {c.canReplyPublic && (
              <button type="button" className="btn small" onClick={() => setOpen('public')} disabled={busy}>
                Responder en público
              </button>
            )}
            {c.canReply && (
              <button type="button" className="btn ghost small" onClick={() => void ignore()} disabled={busy}>
                No hace falta
              </button>
            )}
          </div>
        )}
        {open && (
          <div className="comment-reply field">
            <textarea
              value={text}
              rows={3}
              maxLength={1000}
              onChange={(e) => setText(e.target.value)}
              placeholder={open === 'private' ? `Escríbele a ${name} por privado…` : 'Respuesta que verán todos debajo del comentario…'}
              aria-label={open === 'private' ? 'Mensaje privado' : 'Respuesta pública'}
              autoFocus
            />
            <div className="comment-reply-foot">
              <span className="muted small">{open === 'private' ? 'Se puede mandar uno solo por comentario.' : 'La verán todos los que miren la publicación.'}</span>
              <span className="comment-reply-btns">
                <button type="button" className="btn ghost small" onClick={() => setOpen(null)} disabled={busy}>
                  Cancelar
                </button>
                <button type="button" className="btn small primary" onClick={() => void (open === 'private' ? send() : sendPublic())} disabled={busy || !text.trim()}>
                  {busy ? 'Enviando…' : open === 'private' ? 'Enviar' : 'Publicar'}
                </button>
              </span>
            </div>
            {error && <p className="error small">{error}</p>}
          </div>
        )}
        {!open && error && <p className="error small">{error}</p>}
      </div>
    </motion.li>
  );
}
