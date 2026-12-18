/**
 * Pruebas del adaptador de respuestas de Workers AI. Sin red.
 */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { estructurarReporte, redactarRespuestaInicial, redactarRespuestaSeguimiento } from '../src/services/ai.ts';

const hilo = [{ autor: 'usuario' as const, texto: 'Sigue sin funcionar.' }];
const ticketId = 'ticket-sintetico';
const json = JSON.stringify({
  resumen: 'He entendido que la incidencia sigue ocurriendo.',
  comprobaciones: ['Cierra y vuelve a abrir la aplicación.'],
  resuelta: false,
});

function proveedor(respuesta: unknown) {
  return {
    run: async () => respuesta,
  } as never;
}

test('acepta la respuesta directa como cadena', async () => {
  const resultado = await redactarRespuestaSeguimiento(proveedor(json), ticketId, hilo);
  assert.match(resultado.texto ?? '', /sigue ocurriendo/);
});

test('acepta la respuesta envuelta en response', async () => {
  const resultado = await redactarRespuestaSeguimiento(
    proveedor({ response: json }),
    ticketId,
    hilo,
  );
  assert.match(resultado.texto ?? '', /Cierra y vuelve/);
});

test('acepta la respuesta Chat Completions de Workers AI', async () => {
  const resultado = await redactarRespuestaSeguimiento(
    proveedor({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      choices: [{ message: { role: 'assistant', content: json } }],
    }),
    ticketId,
    hilo,
  );
  assert.match(resultado.texto ?? '', /sigue ocurriendo/);
});

test('usa el modelo y contrato del adaptador en borrador y primera respuesta', async () => {
  const invocaciones: Array<{ modelo: string; entrada: Record<string, unknown> }> = [];
  const ai = {
    async run(modelo: string, entrada: Record<string, unknown>) {
      invocaciones.push({ modelo, entrada });
      const salida = invocaciones.length === 1
        ? {
            titulo: 'No se guarda el pesaje',
            descripcion: 'El pesaje no se guarda al confirmar.',
            pasos_reproduccion: ['Abrir el pesaje y confirmar.'],
            severidad: 'media',
          }
        : {
            resumen: 'El pesaje no se guarda al confirmar.',
            comprobaciones: ['Comprueba si aparece un aviso al confirmar.'],
            datos_que_faltan: [],
          };
      return { response: JSON.stringify(salida) };
    },
  } as never;
  const contexto = { version_app: '1.2.3', plataforma: 'android' as const };

  const borrador = await estructurarReporte(ai, ticketId, 'No se guarda el pesaje', contexto);
  assert.equal(borrador.titulo, 'No se guarda el pesaje');
  const inicial = await redactarRespuestaInicial(ai, borrador, contexto);
  assert.ok('valor' in inicial);

  assert.equal(invocaciones.length, 2);
  for (const invocacion of invocaciones) {
    assert.equal(invocacion.modelo, '@cf/mistralai/mistral-small-3.1-24b-instruct');
    assert.equal(Object.hasOwn(invocacion.entrada, 'chat_template_kwargs'), false);
  }
});

test('devuelve respuesta vacía para una forma inesperada', async () => {
  const resultado = await redactarRespuestaSeguimiento(
    proveedor({ choices: [] }),
    ticketId,
    hilo,
  );
  assert.deepEqual(resultado, { texto: null, resuelta: false });
});

test('los tres usos reciben siempre los hechos de la app y nada interno de desarrollo', async () => {
  const sistemas: string[] = [];
  const ai = { async run(_m: string, e: { messages: { content: string }[] }) {
    sistemas.push(e.messages[0]!.content);
    return { response: JSON.stringify({ titulo: 'T', descripcion: 'D', resumen: 'R', comprobaciones: ['Abre la ficha.'], resuelta: false }) };
  } } as never;
  const texto = '¿Con qué cuenta entro en la versión de la Microsoft Store para pasar las vacas al móvil? Sale en GitHub y en el paquete MSIX.';
  const borrador = await estructurarReporte(ai, ticketId, texto, { plataforma: 'windows' });
  await redactarRespuestaInicial(ai, { ...borrador, descripcion: texto }, { plataforma: 'windows' });
  await redactarRespuestaSeguimiento(ai, ticketId, [{ autor: 'usuario', texto }]);
  assert.equal(sistemas.length, 3);
  for (const sistema of sistemas) {
    assert.match(sistema, /No hay cuenta de usuario ni sincronizacion/);
    assert.match(sistema, /NUNCA sugieras desinstalar/);
    assert.doesNotMatch(sistema, /MSIX|GitHub|npm run|Partner Center|adb |tauri/i);
  }
  assert.match(sistemas[1]!, /no repitas esa ruta/i);
  assert.match(sistemas[2]!, /no repitas esa ruta/i);
});

test('un consejo que borraría los datos nunca llega al usuario', async () => {
  const peligrosos = [
    'Desinstala la app y vuelve a instalarla.', 'Prueba a reinstalar la aplicación.', 'Borra los datos de la app en Ajustes.',
    'Limpia la caché de la aplicación.', 'Restablece el móvil de fábrica.', 'Elimina la app y descárgala otra vez.',
    'Borra el pesaje que se queda cargando.', 'Bórralo y créalo de nuevo.',
  ];
  const seguros = ['Cierra la app y vuelve a abrirla.', 'Comprueba que tienes la última versión instalada.', 'Reinicia el móvil.',
    'Mira si aparecen los datos de otros meses.', 'Comprueba si el filtro de fechas está limpio.'];
  for (const consejo of peligrosos) {
    const salida = JSON.stringify({ resumen: 'No se guarda el pesaje.', comprobaciones: [consejo, 'Abre la ficha del animal.'], resuelta: false });
    const inicial = await redactarRespuestaInicial(proveedor(salida), { ticket_id: ticketId, titulo: 'T', descripcion: 'D', pasos_reproduccion: [], severidad: 'media' }, {});
    assert.ok('valor' in inicial && !inicial.valor.includes(consejo) && inicial.valor.includes('Abre la ficha'), consejo);
    assert.ok(!(await redactarRespuestaSeguimiento(proveedor(salida), ticketId, hilo)).texto?.includes(consejo), consejo);
  }
  const salida = JSON.stringify({ resumen: 'R', comprobaciones: seguros.slice(0, 4), resuelta: false });
  for (const consejo of seguros.slice(0, 4)) assert.ok((await redactarRespuestaSeguimiento(proveedor(salida), ticketId, hilo)).texto?.includes(consejo), consejo);
  const solo = JSON.stringify({ resumen: 'R', comprobaciones: [peligrosos[0]], resuelta: false });
  assert.deepEqual(await redactarRespuestaInicial(proveedor(solo), { ticket_id: ticketId, titulo: 'T', descripcion: 'D', pasos_reproduccion: [], severidad: 'media' }, {}), { categoria: 'sin_analisis_util' });
});

test('un resumen que da datos por perdidos o manda borrar se descarta y se reintenta', async () => {
  const borrador = { ticket_id: ticketId, titulo: 'T', descripcion: 'D', pasos_reproduccion: [], severidad: 'alta' as const };
  for (const frase of ['Si los has perdido, no hay forma de recuperarlos.', 'Los pesajes no se pueden recuperar.', 'Son datos irrecuperables.', 'Bórralo y vuélvelo a crear.', 'Reinstala la app.']) {
    let llamadas = 0;
    const ai = { run: async () => ({ response: JSON.stringify({
      resumen: llamadas++ % 2 ? 'Han desaparecido los pesajes de noviembre.' : frase, comprobaciones: ['Mira otros meses.'], resuelta: false,
    }) }) } as never;
    const inicial = await redactarRespuestaInicial(ai, borrador, {});
    assert.ok('valor' in inicial && inicial.valor.startsWith('Han desaparecido'), frase);
    assert.match((await redactarRespuestaSeguimiento(ai, ticketId, hilo)).texto ?? '', /^Han desaparecido/, frase);
    assert.equal(llamadas, 4);
  }
  const normal = JSON.stringify({ resumen: 'Al borrar un animal, la app se cierra y no se puede abrir el informe.', comprobaciones: ['Abre otro informe.'], datos_que_faltan: [] });
  assert.ok('valor' in await redactarRespuestaInicial(proveedor(normal), borrador, {}));
});
