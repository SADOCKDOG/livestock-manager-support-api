import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { SignJWT } from 'jose';

const raiz = fileURLToPath(new URL('../', import.meta.url));
const opcionesBundle = { absWorkingDir: raiz, bundle: true, platform: 'browser', format: 'esm', write: false } as const;
const lectorReversion = 'f9d19048ce0f0b7425ab4c6ac1a06030e3a7321b'; // main legado, sin checkout
async function cargarAlmacen(contents: string) {
  const { outputFiles } = await build({ ...opcionesBundle, stdin: { contents, resolveDir: raiz, loader: 'ts' } });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
  return mod.Almacen;
}

test('Miniflare: el binding privado real serializa entregas y conserva las proyecciones; compara con main legado (R05)', async () => {
  const { outputFiles } = await build({ ...opcionesBundle, entryPoints: ['src/index.ts'] });
  const sintetico = 'clave-de-pruebas-solo-en-memoria';
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const llamadas: string[] = [];
  const bloqueadas: string[] = [];
  const opciones = {
    modules: true,
    script: outputFiles[0].text,
    compatibilityDate: '2026-08-01',
    host: '127.0.0.1',
    cf: false,
    kvNamespaces: ['TICKETS_KV'],
    durableObjects: { COORDINACION_TICKET: { className: 'CoordinacionTicket', useSQLite: true } },
    bindings: {
      JWT_SECRET: sintetico, GITHUB_WEBHOOK_SECRET: sintetico,
      GITHUB_REPO_OWNER: 'local', GITHUB_REPO_NAME: 'fixture',
      GITHUB_APP_ID: '1', GITHUB_APP_INSTALLATION_ID: '1',
      GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    },
    outboundService: (r: Request) => {
      const url = new URL(r.url);
      const ruta = `${r.method} ${url.pathname}`;
      llamadas.push(ruta);
      if (url.origin === 'https://api.github.com') {
        if (ruta === 'POST /app/installations/1/access_tokens') {
          return Response.json({ token: 'solo-local', expires_at: '2099-01-01T00:00:00Z' });
        }
        if (ruta === 'POST /repos/local/fixture/issues/17/comments' || ruta === 'PATCH /repos/local/fixture/issues/17') {
          return new Response(null, { status: 204 });
        }
      }
      bloqueadas.push(ruta);
      return new Response(null, { status: 503 });
    },
  };
  const mf = new Miniflare(convertV4MiniflareOptions?.(opciones) ?? opciones);
  try {
    const kv = await mf.getKVNamespace('TICKETS_KV');
    const id = 'ticket-sintetico-r05';
    const user_id = 'usuario-sintetico-r05';
    const fecha = new Date(Date.now() - 10_000).toISOString();
    const cierre = new Date(Date.now() - 1_000).toISOString();
    const ficha = {
      ticket_id: id, user_id, github_issue_number: 17, estado: 'enviada', severidad: 'alta',
      titulo: 'Ficha sintética', descripcion_original: 'Descripción de prueba', analisis_estado: 'pendiente',
      created_at: fecha, updated_at: fecha,
    };
    const Escritor = await cargarAlmacen("export { Almacen } from './src/services/storage';");
    const escritor = new Escritor(kv);
    await kv.put(`usuario:${user_id}`, JSON.stringify({ user_id, plataforma: 'android', licencia_soporte_activa: false }));
    await escritor.guardarTicket(ficha);
    await escritor.indexarTicket(ficha);
    await escritor.guardarPrimeraRespuesta(id, { autor: 'ia', fecha, texto: 'Análisis sintético' }, 'completado');
    const token = await new SignJWT({ plataforma: 'android' }).setSubject(user_id).setExpirationTime('5m')
      .setProtectedHeader({ alg: 'HS256' }).sign(new TextEncoder().encode(sintetico));
    const pedir = (ruta: string, datos?: object) => mf.dispatchFetch('http://local.test' + ruta, {
      method: datos ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: datos ? JSON.stringify(datos) : undefined,
    });
    const webhook = (evento: string, datos: object, entrega: string) => {
      const body = JSON.stringify({ repository: { full_name: 'local/fixture' }, ...datos });
      return mf.dispatchFetch('http://local.test/webhooks/github', { method: 'POST', body, headers: {
        'X-GitHub-Event': evento, 'X-GitHub-Delivery': entrega,
        'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', sintetico).update(body).digest('hex'),
      } });
    };
    const comentario = { action: 'created', issue: { number: 17, state: 'open', updated_at: fecha },
      comment: { id: 98, body: 'Nota humana sintética', user: { type: 'User' }, created_at: fecha } };
    const entregas = await Promise.all(['1', '2'].map(n => webhook('issue_comment', comentario, `00000000-0000-4000-8000-00000000000${n}`)));
    assert.deepEqual(entregas.map(r => r.status), [200, 200]);
    assert.equal((await webhook('issues', { action: 'closed', issue: { number: 17, state: 'closed', closed_at: cierre } },
      '00000000-0000-4000-8000-000000000003')).status, 200);
    const aceptacion = await pedir(`/tickets/${id}/confirmar`, {});
    assert.equal(aceptacion.status, 200);
    const { confirmada_at } = await aceptacion.json();
    assert.ok(confirmada_at);
    assert.equal((await pedir(`/tickets/${id}/responder`, { texto: 'No debe publicarse' })).status, 409);
    assert.equal((await pedir('/evento', {})).status, 404, 'no hay ruta pública hacia el objeto');
    assert.deepEqual(llamadas, ['POST /app/installations/1/access_tokens', 'POST /repos/local/fixture/issues/17/comments', 'PATCH /repos/local/fixture/issues/17']);
    assert.deepEqual(bloqueadas, []);

    const detalle = await (await pedir(`/tickets/${id}`)).json();
    const { tickets } = await (await pedir('/tickets')).json();
    assert.equal(detalle.estado, 'resuelta');
    assert.equal(detalle.cerrada_at, cierre);
    assert.equal(detalle.confirmada_at, confirmada_at);
    assert.equal(detalle.analisis_estado, 'completado');
    assert.equal(detalle.descripcion_original, ficha.descripcion_original);
    assert.equal(detalle.respuestas.filter(r => r.texto === 'Nota humana sintética').length, 1);
    assert.equal(detalle.respuestas.filter(r => r.texto === 'Análisis sintético').length, 1);
    assert.ok(detalle.respuestas.every(r => !Object.hasOwn(r, 'github_comment_id')));
    assert.deepEqual(tickets.map(t => [t.ticket_id, t.estado, t.cerrada_at, t.respuestas]), [[id, 'resuelta', cierre, 2]]);

    const fuente = execFileSync('git', ['show', `${lectorReversion}:src/services/storage.ts`], { cwd: raiz, encoding: 'utf8' });
    const Lector = await cargarAlmacen(fuente.replaceAll("'../types'", "'./src/types'"));
    const legado = new Lector(kv);
    assert.deepEqual(await legado.listarTicketsDeUsuario(user_id), [], 'el índice individual no alimenta el listado legado');
    // En una copia lógica únicamente, reconstruir el índice no rescata las proyecciones.
    const copia = Object.create(kv, { get: { value: (clave: string, tipo: string) =>
      clave === `tickets-usuario:${user_id}` ? Promise.resolve([id]) : kv.get(clave, tipo) } });
    const reparado = new Lector(copia);
    assert.deepEqual((await reparado.listarTicketsDeUsuario(user_id)).map(t => t.ticket_id), [id]);
    const anterior = await reparado.obtenerTicket(id);
    assert.notEqual(anterior.estado, detalle.estado);
    assert.notEqual(anterior.cerrada_at, detalle.cerrada_at);
    assert.notEqual(anterior.confirmada_at, detalle.confirmada_at);
    assert.notEqual(anterior.analisis_estado, detalle.analisis_estado);
    assert.deepEqual(anterior.respuestas.map(r => r.texto), ['Nota humana sintética']);
    assert.equal(anterior.respuestas[0].github_comment_id, 98, 'el lector legado entrega el metadato que las rutas antiguas no filtran');
  } finally {
    await mf.dispose();
  }
});
