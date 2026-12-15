import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');

// Wrangler no hereda los bindings por entorno. Sin este, confirmar, responder y
// aceptar una incidencia devuelven 503 en producción aunque todo lo demás funcione.
for (const [entorno, prefijo] of [['base', ''], ['production', 'env.production.']]) {
  test(`la configuración ${entorno} incluye el coordinador de incidencias y su migración`, () => {
    const bloque = (nombre: string) => {
      const cabecera = `[[${prefijo}${nombre}]]`;
      const inicio = toml.indexOf(`\n${cabecera}`);
      assert.notEqual(inicio, -1, `falta ${cabecera}`);
      return toml.slice(inicio + cabecera.length + 1).split(/\n\[/)[0];
    };
    assert.match(bloque('durable_objects.bindings'), /name = "COORDINACION_TICKET"/);
    assert.match(bloque('durable_objects.bindings'), /class_name = "CoordinacionTicket"/);
    assert.match(bloque('migrations'), /new_sqlite_classes = \["CoordinacionTicket"\]/);
  });
}

test('producción no activa el acceso de pruebas', () => {
  assert.doesNotMatch(toml, /QA_ACCESS|ENTORNO/);
});
