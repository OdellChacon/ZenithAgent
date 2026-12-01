import { useEffect, useState } from 'react';
import { ClipboardList, ShoppingCart } from 'lucide-react';
import { api, type ChannelStatus } from './api';

/**
 * Herramientas de venta de un número de WhatsApp: el formulario de cotización (Flow) que el bot
 * y los asesores mandan al cliente, y el catálogo de Meta con carrito.
 */
export function WhatsAppExtras({ c, canManage, onChanged }: { c: ChannelStatus; canManage: boolean; onChanged: () => void }) {
  return (
    <article className="card wa-extras">
      <QuoteForm c={c} canManage={canManage} onChanged={onChanged} />
      <CatalogCart c={c} canManage={canManage} onChanged={onChanged} />
    </article>
  );
}

function QuoteForm({ c, canManage, onChanged }: { c: ChannelStatus; canManage: boolean; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const f = c.quoteForm;
  const create = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.createQuoteForm(c.id);
      setMsg(
        r.status === 'published'
          ? { ok: true, text: 'Listo: el formulario quedó publicado y el bot ya puede mandarlo.' }
          : { ok: false, text: `WhatsApp lo guardó como borrador porque encontró errores: ${r.errors.join(' · ') || 'sin detalle'}` },
      );
      onChanged();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="wa-extra">
      <div className="section-title">
        <ClipboardList aria-hidden="true" />
        <b>Formulario de cotización</b>
        <span className={`chip ${f?.status === 'published' ? 'ok' : f ? 'hot' : 'muted-chip'}`}>
          {f?.status === 'published' ? 'Publicado' : f ? 'Con errores' : 'Sin crear'}
        </span>
      </div>
      <p className="muted small">
        Cuando un cliente pide precio, el bot le manda un formulario dentro del chat (nombre, producto, metros cuadrados, para dónde es y ciudad). Al
        enviarlo, el bot pasa la conversación a un asesor con esos datos. Los asesores también pueden mandarlo desde la conversación.
      </p>
      {f?.status === 'draft' && f.errors.length > 0 && <p className="notice small">{f.errors.join(' · ')}</p>}
      {canManage && (
        <button type="button" className="btn small" disabled={busy} onClick={() => void create()}>
          {busy ? 'Creando…' : f ? 'Volver a crear' : 'Crear el formulario'}
        </button>
      )}
      {msg && (
        <p className={msg.ok ? 'ok-text small' : 'error small'} role="status">
          {msg.text}
        </p>
      )}
    </section>
  );
}

function CatalogCart({ c, canManage, onChanged }: { c: ChannelStatus; canManage: boolean; onChanged: () => void }) {
  const [catalogId, setCatalogId] = useState(c.catalog?.id ?? '');
  const [cart, setCart] = useState(c.catalog?.cart ?? false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    setCatalogId(c.catalog?.id ?? '');
    setCart(c.catalog?.cart ?? false);
  }, [c.catalog?.id, c.catalog?.cart]);
  const dirty = catalogId.trim() !== (c.catalog?.id ?? '') || cart !== (c.catalog?.cart ?? false);
  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await api.setWhatsAppCatalog(c.id, { catalogId: catalogId.trim() || null, cart: cart && Boolean(catalogId.trim()) });
      setMsg({ ok: true, text: 'Guardado.' });
      onChanged();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="wa-extra">
      <div className="section-title">
        <ShoppingCart aria-hidden="true" />
        <b>Catálogo con carrito</b>
        <span className={`chip ${c.catalog?.cart ? 'ok' : 'muted-chip'}`}>{c.catalog?.cart ? 'Activo' : 'Apagado'}</span>
      </div>
      <p className="muted small">
        Con el catálogo de Meta conectado al número, el bot muestra los productos con su ficha de WhatsApp y el cliente puede armar un pedido con el
        carrito. En el catálogo de Meta, cada producto va con su código como id o, si no tiene código, con su número del catálogo de la tienda. Si un producto no está
        en Meta, el bot muestra el carrusel de fotos.
      </p>
      <label className="field small">
        <span>Id del catálogo de Meta</span>
        <input
          inputMode="numeric"
          aria-label="Id del catálogo de Meta"
          value={catalogId}
          disabled={!canManage || busy}
          placeholder="Ej. 1234567890123456"
          onChange={(e) => setCatalogId(e.target.value.replace(/\D/g, '').slice(0, 30))}
        />
      </label>
      <label className="toggle-row small">
        <span>Mostrar los productos con el catálogo de Meta (con carrito)</span>
        <input type="checkbox" aria-label="Mostrar los productos con el catálogo de Meta (con carrito)" checked={cart} disabled={!canManage || busy || !catalogId.trim()} onChange={(e) => setCart(e.target.checked)} />
      </label>
      {canManage && (
        <button type="button" className="btn small" disabled={busy || !dirty} onClick={() => void save()}>
          {busy ? 'Guardando…' : 'Guardar'}
        </button>
      )}
      {msg && (
        <p className={msg.ok ? 'ok-text small' : 'error small'} role="status">
          {msg.text}
        </p>
      )}
    </section>
  );
}
