import { describe, expect, it } from 'vitest';
import { linkButton } from '../src/index.js';

const known = { website: 'https://www.moramora.test', visualizer: { name: 'visualizador', url: 'https://moramora.test/visualizador/' } };

describe('botón de enlace de WhatsApp', () => {
  it('saca el enlace presentado con dos puntos o solo en su línea y elige el texto del botón', () => {
    expect(linkButton('Pruébelo en su espacio: https://moramora.test/visualizador/pisos', known)).toEqual({
      body: 'Pruébelo en su espacio:',
      url: 'https://moramora.test/visualizador/pisos',
      button: 'Abrir visualizador',
    });
    expect(linkButton('Estamos aquí 👇\nhttps://maps.app.goo.gl/abc123', known)).toEqual({ body: 'Estamos aquí 👇', url: 'https://maps.app.goo.gl/abc123', button: 'Ver en el mapa' });
    expect(linkButton('Vea todo el catálogo → https://moramora.test/catalogo.', known)).toMatchObject({ body: 'Vea todo el catálogo:', button: 'Ver en la web' });
  });

  it('en medio de una frase deja el texto igual; sin enlace o con dos, no hay botón', () => {
    expect(linkButton('Puede verlo en https://otro.test/x y nos cuenta', known)).toEqual({
      body: 'Puede verlo en https://otro.test/x y nos cuenta',
      url: 'https://otro.test/x',
      button: 'Abrir enlace',
    });
    expect(linkButton('Hola, ¿en qué le ayudo?', known)).toBeNull();
    expect(linkButton('https://a.test y https://b.test', known)).toBeNull();
    expect(linkButton('https://instagram.com/moramora', known)).toEqual({ body: 'Toca el botón para abrirlo 👇', url: 'https://instagram.com/moramora', button: 'Ver Instagram' });
  });
});
