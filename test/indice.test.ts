import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buscarDocumentacion, MODELO_VECTORES, type Trozo } from '../src/services/indice.ts';
import { redactarNotaTecnica } from '../src/services/ai.ts';

const vec = (...v: number[]) => Buffer.from(new Int8Array(v).buffer).toString('base64');
const trozos: Trozo[] = [
  { a: 'usuario', t: 'Manual · Silos', x: 'los silos se cargan asi', v: vec(127, 0, 0) },
  { a: 'usuario', t: 'Manual · Zonas', x: 'las zonas se importan asi', v: vec(0, 127, 0) },
  { a: 'equipo', t: 'Arquitectura', x: 'SECRETO DE ARQUITECTURA', v: vec(127, 0, 0) },
];
const kv = (valor: unknown) => ({ get: async () => valor }) as unknown as KVNamespace;
const indice = () => kv({ modelo: MODELO_VECTORES, trozos });
const ia = (q: number[]) => ({ run: async () => ({ data: [q] }) }) as unknown as Ai;

test('devuelve el trozo parecido y deja fuera el que no tiene que ver', async () => {
  const r = await buscarDocumentacion(ia([1, 0, 0]), indice(), 'silo', 'usuario');
  assert.match(r, /los silos se cargan asi/);
  assert.doesNotMatch(r, /zonas se importan/);
});

test('la documentacion tecnica nunca sale para la audiencia usuario', async () => {
  const r = await buscarDocumentacion(ia([1, 0, 0]), indice(), 'arquitectura', 'usuario');
  assert.doesNotMatch(r, /SECRETO/);
});

test('la audiencia equipo si la recibe', async () => {
  assert.match(await buscarDocumentacion(ia([1, 0, 0]), indice(), 'x', 'equipo'), /SECRETO DE ARQUITECTURA/);
});

test('nada suficientemente parecido: sin contexto', async () => {
  assert.equal(await buscarDocumentacion(ia([0, 0, 1]), indice(), 'x', 'usuario'), '');
});

test('sin indice, con indice de otro modelo o sin KV: cadena vacia', async () => {
  assert.equal(await buscarDocumentacion(ia([1, 0, 0]), kv(null), 'x', 'usuario'), '');
  assert.equal(await buscarDocumentacion(ia([1, 0, 0]), kv({ modelo: 'otro', trozos }), 'x', 'usuario'), '');
  assert.equal(await buscarDocumentacion(ia([1, 0, 0]), undefined, 'x', 'usuario'), '');
});

test('si la IA o KV fallan, no lanza', async () => {
  const rota = { run: async () => { throw new Error('caida'); } } as unknown as Ai;
  assert.equal(await buscarDocumentacion(rota, indice(), 'x', 'usuario'), '');
  const kvRoto = { get: async () => { throw new Error('kv'); } } as unknown as KVNamespace;
  assert.equal(await buscarDocumentacion(ia([1, 0, 0]), kvRoto, 'x', 'usuario'), '');
});

test('sin documentacion tecnica relevante no se redacta nota para el equipo', async () => {
  let llamadas = 0;
  const ai = { run: async () => { llamadas++; return { data: [[0, 0, 1]] }; } } as unknown as Ai;
  const borrador = { ticket_id: 't', titulo: 'a', descripcion: 'b', pasos_reproduccion: [], severidad: 'media' as const };
  assert.equal(await redactarNotaTecnica(ai, indice(), borrador, {}), null);
  assert.equal(llamadas, 1, 'solo la del vector: no se llama al modelo de texto');
});
