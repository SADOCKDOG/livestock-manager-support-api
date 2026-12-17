import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { partir } from '../scripts/segmentar-conocimiento.mjs';

test('el indexador divide un token largo sin atascarse ni perder caracteres', () => {
  const texto = 'x'.repeat(2500);
  const trozos = partir(texto);

  assert.equal(trozos.join(''), texto);
  assert.ok(trozos.length > 1);
  assert.ok(trozos.every((trozo) => trozo.length <= 1100));
});

test('el indexador conserva el texto al cortar por separadores', () => {
  const texto = `${'palabra '.repeat(180)}fin`;
  const trozos = partir(texto);

  assert.equal(trozos.join(' '), texto.trim());
  assert.ok(trozos.every((trozo) => trozo.length <= 1100));
});
