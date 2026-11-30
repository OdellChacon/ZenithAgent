import { useEffect, useMemo, useState } from 'react';
import { api, ApiError } from './api';
import { Modal } from './Modal';
import { playSound } from './sounds';

const MAX = { name: 60, header: 60, body: 1024, footer: 60, button: 25, buttons: 10 };

/** Cuántos datos variables ({{1}}, {{2}}…) tiene el texto. */
const countVars = (text: string) => {
  const nums = [...text.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1]));
  return nums.length ? Math.max(...nums) : 0;
};

/**
 * Formulario para crear un mensaje predefinido (plantilla de WhatsApp) y mandarlo a revisión.
 * Explica cada parte con palabras simples y muestra cómo lo verá el cliente.
 */
export function TemplateCreator({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const [name, setName] = useState('');
  const [category, setCategory] = useState<'UTILITY' | 'MARKETING'>('UTILITY');
  const [headerType, setHeaderType] = useState<'none' | 'text' | 'image'>('none');
  const [headerText, setHeaderText] = useState('');
  const [image, setImage] = useState<File | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [body, setBody] = useState('');
  const [examples, setExamples] = useState<string[]>([]);
  const [footer, setFooter] = useState('');
  const [buttons, setButtons] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!image) return setImageUrl(null);
    const url = URL.createObjectURL(image);
    setImageUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [image]);

  const vars = countVars(body);
  useEffect(() => setExamples((ex) => Array.from({ length: vars }, (_, i) => ex[i] ?? '')), [vars]);

  const reset = () => {
    setName('');
    setCategory('UTILITY');
    setHeaderType('none');
    setHeaderText('');
    setImage(null);
    setBody('');
    setExamples([]);
    setFooter('');
    setButtons([]);
    setError(null);
  };

  const preview = useMemo(
    () => body.replace(/\{\{\s*(\d+)\s*\}\}/g, (w, n: string) => examples[Number(n) - 1]?.trim() || `[dato ${n}]`),
    [body, examples],
  );

  const addVar = () => setBody((b) => `${b}${b && !b.endsWith(' ') ? ' ' : ''}{{${vars + 1}}}`);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.createTemplate(
        {
          name: name.trim(),
          category,
          language: 'es',
          header: headerType === 'text' ? { type: 'text', text: headerText.trim() } : { type: headerType },
          body: body.trim(),
          examples: examples.map((e) => e.trim()),
          ...(footer.trim() ? { footer: footer.trim() } : {}),
          buttons: buttons.map((b) => b.trim()).filter(Boolean),
        },
        headerType === 'image' && image ? image : undefined,
      );
      playSound('saved');
      reset();
      onCreated();
      onClose();
    } catch (e) {
      playSound('error');
      setError(e instanceof ApiError ? e.message : 'No se pudo enviar. Intenta de nuevo.');
    } finally {
      setBusy(false);
    }
  };

  const incomplete =
    name.trim().length < 3 || !body.trim() || examples.some((e) => !e.trim()) || (headerType === 'text' && !headerText.trim()) || (headerType === 'image' && !image);

  return (
    <Modal
      open={open}
      onClose={onClose}
      busy={busy}
      title="Nuevo mensaje predefinido"
      description="WhatsApp lo revisa antes de poder usarlo (suele tardar de minutos a un día). Te avisamos aquí cuando lo apruebe o lo rechace."
      footer={
        <>
          {error && (
            <p className="error small tc-error" role="alert">
              {error}
            </p>
          )}
          <button className="btn ghost" type="button" onClick={onClose} disabled={busy}>
            Cancelar
          </button>
          <button className="btn primary" type="button" onClick={() => void submit()} disabled={busy || incomplete}>
            {busy ? 'Enviando a WhatsApp…' : 'Enviar a revisión'}
          </button>
        </>
      }
    >
      <div className="tc">
        <div className="tc-form">
          <label className="field">
            <span className="label">Nombre interno</span>
            <input value={name} maxLength={MAX.name} onChange={(e) => setName(e.target.value)} placeholder="Ej.: Recordatorio de cotización" />
            <span className="muted small">Solo lo ven ustedes. No se puede repetir.</span>
          </label>

          <fieldset className="field tc-choice">
            <legend className="label">¿Para qué es?</legend>
            <label>
              <input type="radio" checked={category === 'UTILITY'} onChange={() => setCategory('UTILITY')} /> Seguimiento de una consulta o pedido
              <span className="muted small"> (más barato)</span>
            </label>
            <label>
              <input type="radio" checked={category === 'MARKETING'} onChange={() => setCategory('MARKETING')} /> Promoción u oferta
            </label>
          </fieldset>

          <fieldset className="field tc-choice">
            <legend className="label">Parte de arriba (opcional)</legend>
            <label>
              <input type="radio" checked={headerType === 'none'} onChange={() => setHeaderType('none')} /> Nada
            </label>
            <label>
              <input type="radio" checked={headerType === 'text'} onChange={() => setHeaderType('text')} /> Un título
            </label>
            <label>
              <input type="radio" checked={headerType === 'image'} onChange={() => setHeaderType('image')} /> Una foto
            </label>
            {headerType === 'text' && (
              <input value={headerText} maxLength={MAX.header} onChange={(e) => setHeaderText(e.target.value)} placeholder="Ej.: Su cotización" />
            )}
            {headerType === 'image' && (
              <>
                <input
                  type="file"
                  accept="image/jpeg,image/png"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f && (!['image/jpeg', 'image/png'].includes(f.type) || f.size > 5 * 1024 * 1024)) return setError('La foto debe ser JPG o PNG de hasta 5 MB.');
                    setImage(f ?? null);
                  }}
                />
                <span className="muted small">Es una foto de ejemplo para la revisión. Al enviarlo a un cliente, el asesor elige la foto que quiera.</span>
              </>
            )}
          </fieldset>

          <label className="field">
            <span className="label">Mensaje</span>
            <textarea value={body} maxLength={MAX.body} rows={5} onChange={(e) => setBody(e.target.value)} placeholder="Ej.: Hola {{1}}, le escribimos de Inversiones Mora Mora por la cotización que pidió. ¿Seguimos con su proyecto?" />
            <span className="tc-row">
              <button type="button" className="btn ghost small" onClick={addVar}>
                + Agregar un dato que cambia
              </button>
              <span className="muted small">
                {body.length}/{MAX.body}
              </span>
            </span>
            <span className="muted small">
              Un "dato que cambia" se completa al enviarlo, por ejemplo el nombre del cliente. No puede ir al principio ni al final del mensaje.
            </span>
          </label>

          {vars > 0 && (
            <div className="field">
              <span className="label">Ejemplos para la revisión</span>
              {examples.map((ex, i) => (
                <input
                  key={i}
                  value={ex}
                  maxLength={200}
                  onChange={(e) => setExamples(examples.map((x, j) => (j === i ? e.target.value : x)))}
                  placeholder={i === 0 ? 'Dato 1, ej.: Ana' : `Dato ${i + 1}`}
                  aria-label={`Ejemplo del dato ${i + 1}`}
                />
              ))}
            </div>
          )}

          <label className="field">
            <span className="label">Nota de abajo (opcional)</span>
            <input value={footer} maxLength={MAX.footer} onChange={(e) => setFooter(e.target.value)} placeholder="Ej.: Responda NO si no desea más mensajes" />
          </label>

          <div className="field">
            <span className="label">Botones de respuesta (opcional)</span>
            {buttons.map((b, i) => (
              <span className="tc-row" key={i}>
                <input
                  value={b}
                  maxLength={MAX.button}
                  // El botón recién agregado recibe el foco para escribir enseguida.
                  autoFocus={i === buttons.length - 1 && b === ''}
                  onChange={(e) => setButtons(buttons.map((x, j) => (j === i ? e.target.value : x)))}
                  placeholder="Ej.: Sí, me interesa"
                  aria-label={`Texto del botón ${i + 1}`}
                />
                <button type="button" className="btn ghost small" onClick={() => setButtons(buttons.filter((_, j) => j !== i))} aria-label={`Quitar el botón ${i + 1}`}>
                  Quitar
                </button>
              </span>
            ))}
            {buttons.length < MAX.buttons && (
              <button type="button" className="btn ghost small tc-add" onClick={() => setButtons([...buttons, ''])}>
                + Agregar botón
              </button>
            )}
          </div>
        </div>

        <div className="tc-preview" aria-label="Así lo verá el cliente">
          <span className="label">Así lo verá el cliente</span>
          <div className="tpl-bubble tc-bubble">
            {headerType === 'image' &&
              (imageUrl ? <img className="tpl-image" src={imageUrl} alt="Foto de ejemplo" /> : <span className="tpl-image empty">Foto</span>)}
            {headerType === 'text' && headerText.trim() && <b>{headerText}</b>}
            <p className="tpl-preview">{preview || <span className="muted">Escribe el mensaje…</span>}</p>
            {footer.trim() && <small className="muted">{footer}</small>}
            {buttons.some((b) => b.trim()) && (
              <div className="tpl-buttons">
                {buttons
                  .filter((b) => b.trim())
                  .map((b, i) => (
                    <span key={i}>{b}</span>
                  ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}
