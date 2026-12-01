import { useEffect, useState } from 'react';
import { Link2, Megaphone, Newspaper, Route } from 'lucide-react';
import { api, type Referral, type ReferralSummary } from './api';
import { ago } from './time';

export const REFERRAL_LABEL: Record<Referral['source'], string> = {
  ad: 'Anuncio',
  link: 'Enlace',
  post: 'Publicación',
  other: 'Otro origen',
};

const ICONS = { ad: Megaphone, link: Link2, post: Newspaper, other: Route } as const;

/** Frase corta del origen de una conversación ("Anuncio «Porcelanato en oferta»"). */
export function referralText(r: Pick<Referral, 'source' | 'adTitle' | 'ref'>): string {
  const what = REFERRAL_LABEL[r.source] ?? 'Otro origen';
  if (r.source === 'ad' && r.adTitle) return `${what} «${r.adTitle}»`;
  if (r.ref) return `${what} (${r.ref})`;
  return what;
}

/**
 * De dónde llegan los clientes de un canal en los últimos 30 días: anuncios de "clic para enviar
 * mensaje", enlaces con referencia (m.me, ig.me, wa.me, TikTok.me) y publicaciones.
 */
export function ReferralCard({ channel, tick }: { channel: 'whatsapp' | 'messenger' | 'instagram' | 'tiktok'; tick: number }) {
  const [data, setData] = useState<ReferralSummary | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    api
      .referrals(channel)
      .then((r) => {
        setData(r);
        setError(false);
      })
      .catch(() => setError(true));
  }, [channel, tick]);

  return (
    <article className="card comments-box">
      <div className="section-title">
        <Route aria-hidden="true" />
        <span>
          <b>De dónde llegan los clientes</b>
          <span className="muted small">Conversaciones nuevas de los últimos 30 días que llegaron por un anuncio, un enlace o una publicación.</span>
        </span>
      </div>
      {error && <p className="error small">No se pudo cargar el origen de los clientes.</p>}
      {data && (
        <>
          <div className="ref-totals">
            <span>
              <b>{data.total}</b>
              <span className="muted small">conversaciones nuevas</span>
            </span>
            <span>
              <b>{data.withReferral}</b>
              <span className="muted small">con origen conocido</span>
            </span>
          </div>
          {data.items.length === 0 ? (
            <p className="muted small">
              Todavía no llegó nadie por un anuncio o un enlace con referencia. Cuando alguien entre así, aparece aquí con el nombre del anuncio o del enlace.
            </p>
          ) : (
            <ul className="ref-list">
              {data.items.map((it, i) => {
                const I = ICONS[it.source] ?? Route;
                const max = data.items[0]!.count;
                return (
                  <li key={`${it.source}-${it.label}-${i}`}>
                    <span className={`ref-icon ${it.source}`} aria-hidden="true">
                      <I />
                    </span>
                    <span className="ref-main">
                      <b>{it.label ?? REFERRAL_LABEL[it.source]}</b>
                      <span className="muted small">
                        {REFERRAL_LABEL[it.source]}
                        {it.adId ? ` · id ${it.adId}` : ''} · último {ago(it.lastAt)}
                      </span>
                      <i className="ref-bar" style={{ width: `${Math.max(6, (it.count / max) * 100)}%` }} />
                    </span>
                    <span className="ref-count">{it.count}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </article>
  );
}
