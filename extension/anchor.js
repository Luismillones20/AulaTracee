// Reencuentra un fragmento en el texto de una página. Sin DOM, para poder probarlo.
// Las ligaduras (ﬁ, ﬂ…) cuentan como sus letras: la capa de texto del lector las conserva y la manual no.
export const expand = (text) => text.replace(/[\uFB00-\uFB06]/g, (c) => c.normalize('NFKD'));
export const squash = (text) => expand(text).replace(/\s+/g, '');

// Devuelve el desplazamiento (sin espacios) del fragmento, o null si no es seguro.
export function locate(pageText, { start, prefix = '', suffix = '' }, selectedText) {
  const page = squash(pageText);
  const wanted = squash(selectedText);
  if (!wanted) return null;
  const fits = (at) => page.startsWith(wanted, at)
    && page.slice(0, at).endsWith(squash(prefix))
    && page.startsWith(squash(suffix), at + wanted.length);
  if (fits(start)) return start;
  // En otra posición solo si hay una única coincidencia con su contexto.
  const found = [];
  for (let at = page.indexOf(wanted); at !== -1; at = page.indexOf(wanted, at + 1)) {
    if (fits(at)) found.push(at);
  }
  return found.length === 1 ? found[0] : null;
}
