/**
 * Botón de enlace de WhatsApp: si un mensaje del bot trae un solo enlace al final de una línea
 * (o solo en su línea), el enlace sale como botón ("Ver en la web", "Abrir visualizador"…) y se
 * quita del texto. Si el enlace está en medio de una frase, el texto queda igual y el botón se
 * agrega igual: así nunca queda una frase cortada.
 */
export interface LinkButton {
  body: string;
  url: string;
  button: string;
}

export interface KnownLinks {
  website?: string | null;
  visualizer?: { name: string; url: string | null } | null;
}

const URL_RE = /https?:\/\/[^\s<>"'()]+[^\s<>"'().,;:!?]/gi;
/** Largo del botón en WhatsApp: 20 caracteres. */
const BUTTON_MAX = 20;

const host = (u: string) => {
  try {
    return new URL(u).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
};

function buttonFor(url: string, known: KnownLinks): string {
  const h = host(url);
  const visualizer = known.visualizer?.url?.replace(/\/+$/, '');
  if (visualizer && url.startsWith(visualizer)) {
    const name = `Abrir ${known.visualizer!.name}`;
    return name.length <= BUTTON_MAX ? name : 'Abrir visualizador';
  }
  if ((/(^|\.)google\.[a-z.]+$/.test(h) && url.includes('/maps')) || h === 'maps.app.goo.gl' || h === 'goo.gl') return 'Ver en el mapa';
  if (h === 'wa.me' || h === 'api.whatsapp.com') return 'Abrir chat';
  if (h === 'instagram.com') return 'Ver Instagram';
  if (h === 'facebook.com' || h === 'fb.com') return 'Ver Facebook';
  if (known.website && host(known.website) === h) return 'Ver en la web';
  return 'Abrir enlace';
}

export function linkButton(text: string, known: KnownLinks = {}): LinkButton | null {
  const urls = [...new Set(text.match(URL_RE) ?? [])];
  if (urls.length !== 1) return null;
  const url = urls[0]!;
  if (url.length > 2000) return null;
  const lines = text.split('\n');
  const i = lines.findIndex((l) => l.includes(url));
  const line = lines[i]!;
  const before = line.slice(0, line.indexOf(url));
  const after = line.slice(line.indexOf(url) + url.length).trim();
  let body = text;
  // Solo en su línea o presentado con dos puntos o una flecha ("Aquí lo puede probar: https://…"):
  // se quita del texto. En medio de una frase ("visítenos en https://…") se deja.
  const introduced = !before.trim() || /[:→👉👇]\s*$/u.test(before);
  if (introduced && (!after || /^[.!]*$/.test(after))) {
    const kept = before.replace(/[\s:→👉👇-]+$/u, '').trimEnd();
    const next = [...lines];
    if (kept) next[i] = /[.!?…]$/u.test(kept) ? kept : `${kept}:`;
    else next.splice(i, 1);
    body = next.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  if (!body) body = 'Toca el botón para abrirlo 👇';
  return { body, url, button: buttonFor(url, known) };
}
