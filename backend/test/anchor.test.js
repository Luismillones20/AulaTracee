// Unitarias: reubicar un fragmento sin resaltar otro texto.
import test from 'node:test';
import assert from 'node:assert/strict';
import { locate } from '../../extension/anchor.js';

const page = 'La memoria se reconstruye. Otra vez la memoria se reconstruye al final.';
const squashed = page.replace(/\s+/g, '');
const second = squashed.indexOf('lamemoria');

test('en su sitio se reconoce, aunque la selección traiga saltos de línea', () => {
  assert.equal(locate(page, { start: 0, suffix: '. Otra' }, 'La memoria\nse reconstruye'), 0);
});

test('si el texto se desplazó, solo se acepta una coincidencia única con su contexto', () => {
  assert.equal(locate(page, { start: 999, prefix: 'Otra vez', suffix: 'al final' }, 'la memoria se reconstruye'), second);
});

test('ante la duda no resalta nada', () => {
  assert.equal(locate(page, { start: 999 }, 'se reconstruye'), null);
  assert.equal(locate(page, { start: 0, prefix: 'no existe' }, 'La memoria'), null);
  assert.equal(locate(page, { start: 0 }, 'texto ausente'), null);
  assert.equal(locate(page, { start: 0 }, '   '), null);
});

test('una ligadura cuenta como sus letras, y las tildes no mueven las posiciones', () => {
  assert.equal(locate('La deﬁnición es útil', { start: 2 }, 'definición'), 2);
});
