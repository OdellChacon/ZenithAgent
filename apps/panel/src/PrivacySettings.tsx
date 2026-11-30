import { useEffect, useState } from 'react';
import { api, ApiError } from './api';
import { Modal } from './Modal';
import { playSound } from './sounds';

// En una lista (no un objeto): las claves numéricas de un objeto se ordenan solas antes que "none".
const OPTIONS: [string, string][] = [
  ['none', 'Guardarlas siempre (no borrar solas)'],
  ['180', 'Borrar las que lleven 6 meses sin actividad'],
  ['365', 'Borrar las que lleven 1 año sin actividad'],
  ['730', 'Borrar las que lleven 2 años sin actividad'],
  ['1095', 'Borrar las que lleven 3 años sin actividad'],
];

/**
 * Cuánto tiempo se guardan las conversaciones. Con un plazo, el sistema borra solo las
 * conversaciones sin actividad desde hace más de ese tiempo (y los contactos que quedan vacíos).
 */
export function PrivacySettings({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [value, setValue] = useState<string>('none');
  const [initial, setInitial] = useState<string>('none');
  const [canManage, setCanManage] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    api
      .privacy()
      .then((p) => {
        const v = p.retentionDays === null ? 'none' : String(p.retentionDays);
        setValue(v);
        setInitial(v);
        setCanManage(p.canManage);
      })
      .catch(() => setError('No se pudo cargar.'));
  }, [open]);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.setRetention(value === 'none' ? null : Number(value));
      playSound('saved');
      onClose();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'No se pudo guardar.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      busy={busy}
      size="sm"
      title="¿Cuánto tiempo guardar las conversaciones?"
      description="Para cuidar los datos de los clientes, el sistema puede borrar solo las conversaciones viejas. No se puede deshacer: lo borrado no se recupera."
      footer={
        canManage ? (
          <>
            {error && <p className="error small tc-error">{error}</p>}
            <button className="btn ghost" type="button" onClick={onClose} disabled={busy}>
              Cancelar
            </button>
            <button className="btn primary" type="button" onClick={() => void save()} disabled={busy || value === initial}>
              {busy ? 'Guardando…' : 'Guardar'}
            </button>
          </>
        ) : (
          <button className="btn" type="button" onClick={onClose}>
            Cerrar
          </button>
        )
      }
    >
      <fieldset className="field tc-choice privacy-choice" disabled={!canManage || busy}>
        <legend className="sr-only">Plazo</legend>
        {OPTIONS.map(([k, label]) => (
          <label key={k}>
            <input type="radio" name="retention" checked={value === k} onChange={() => setValue(k)} /> {label}
          </label>
        ))}
      </fieldset>
      <p className="muted small">
        "Sin actividad" quiere decir que nadie escribió en esa conversación durante ese tiempo. Si el cliente vuelve a escribir, empieza una conversación
        nueva. {!canManage && 'Solo el dueño o un administrador puede cambiar esto.'}
      </p>
    </Modal>
  );
}
