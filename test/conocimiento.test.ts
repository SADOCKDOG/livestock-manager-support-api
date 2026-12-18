/**
 * Pruebas de la base de conocimiento. Sin red.
 *
 *   node --test test/
 */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { FICHAS, recuperarConocimiento } from '../src/services/conocimiento.ts';

const titulo = (clave: string) => FICHAS.find((f) => f.clave === clave)!.titulo;

// Como escribe la gente: sin acentos, sin nombres de menú y sin tecnicismos.
const CASOS: Array<[string, string]> = [
  ['como hago una copia de seguridad de mis animales', 'copia_guardar'],
  ['he perdido todo, como recupero la copia', 'copia_restaurar'],
  ['me he comprado un movil nuevo y quiero pasar las vacas', 'cambiar_de_dispositivo'],
  ['he actualizado en windows y la app esta vacia', 'traslado_windows'],
  ['no me deja dar de alta una oveja', 'alta_animal'],
  ['me dice que el crotal no es valido', 'crotal'],
  ['acerco el movil al crotal y el nfc no lee nada', 'chip'],
  ['se me ha muerto un ternero como lo quito', 'baja_animal'],
  ['no me deja meter mas animales, hay un maximo?', 'limites'],
  ['no me sale lo de los ordeños', 'leche'],
  ['le puse antibiotico a una vaca y no me deja venderla', 'tratamientos'],
  ['donde apunto un parto', 'reproduccion'],
  ['como peso los terneros', 'pesajes'],
  ['el silo no me dice los dias de autonomia', 'silos'],
  ['necesito la guia de movimiento', 'tramites'],
  ['quiero meter mis parcelas del sigpac', 'zonas'],
  ['no encuentro los documentos dimoe que ya estan registrados', 'archivo_dimoe'],
  ['donde esta el historial de guias dimoe', 'archivo_dimoe'],
  ['como saco un informe en pdf', 'informes'],
  ['donde estan los gastos de la finca', 'gastos'],
  ['donde veo el libro de ventas y albaranes de venta', 'libro_ventas'],
  ['donde puedo ver la trazabilidad 360 de un animal', 'trazabilidad_360'],
  ['donde consulto la trazabilidad porcina de una partida', 'trazabilidad_porcina'],
  ['se me ha caducado la suscripcion y no puedo renovar', 'licencia_soporte'],
  ['me contestara una persona a la incidencia?', 'incidencias'],
  ['la app se queda cargando', 'arranque'],
];

for (const [pregunta, clave] of CASOS) {
  test(`«${pregunta}» recibe la ficha ${clave}`, () => {
    assert.ok(recuperarConocimiento(pregunta).includes(`(${titulo(clave)})`));
  });
}

test('consultar respuestas recupera el recorrido completo sin abrir otra incidencia', () => {
  const contexto = recuperarConocimiento('¿Dónde puedo consultar las respuestas a una incidencia ya enviada sin abrir otra?');
  assert.match(contexto, /abre Soporte.*Mis incidencias.*pulsa el título.*Respuestas.*No hace falta crear otra incidencia.*campo.*Enviar/is);
});

test('el archivo DIMOE se distingue de la emision de guias y de Informes', () => {
  const contexto = recuperarConocimiento('no encuentro los documentos DIMOE registrados');
  assert.match(contexto, /Informes y Documentación.*Documentos DIMOE/is);
  assert.match(contexto, /no dentro de la pantalla Informes/i);
  assert.match(contexto, /Trámites.*emitir guías, no para consultar el archivo/i);
});

test('un texto sin relacion no aporta conocimiento', () => {
  assert.equal(recuperarConocimiento('xyz abc 123'), '');
});

test('«ordenador» no se confunde con ordeño', () => {
  assert.ok(!recuperarConocimiento('mi ordenador').includes(titulo('leche')));
});

test('nunca se inyectan mas de cuatro fichas', () => {
  const todo = FICHAS.flatMap((f) => f.temas).join(' ');
  assert.equal(recuperarConocimiento(todo).match(/^\(/gm)?.length, 4);
});

test('ninguna ficha contiene documentacion interna de desarrollo', () => {
  for (const f of FICHAS) {
    assert.doesNotMatch(f.texto, /MSIX|Partner Center|npm|Playwright|adb |GitHub|repositorio|IndexedDB|localStorage|\.js\b|Worker|Capacitor|Tauri/i, f.clave);
  }
});

test('ninguna ficha aconseja desinstalar ni borrar datos', () => {
  for (const f of FICHAS) {
    const sinAdvertencias = f.texto.replace(/(No hay que (desinstalar|borrar)|Actualizar no borra)[^.]*\./gi, '');
    assert.doesNotMatch(sinAdvertencias, /desinstala|borra los datos|borra la app/i, f.clave);
  }
});
