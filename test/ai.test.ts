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
    assert.equal(invocacion.modelo, '@cf/meta/llama-3.3-70b-instruct-fp8-fast');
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
