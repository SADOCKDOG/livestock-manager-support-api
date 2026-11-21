import { strict as assert } from 'node:assert';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { Hono } from 'hono';
import { SignJWT } from 'jose';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';
import type { Env, Ticket } from '../src/types.ts';
import { LIMITES } from '../src/utils/sanitize.ts';

// Node ejecuta los tests directamente. El Worker deja las extensiones y las
// propiedades de parámetros de Almacen en manos del compilador.
const fuente = new URL('../src/', import.meta.url).href;
const hooks = registerHooks({
  resolve(especificador, contexto, resolver) {
    if (contexto.parentURL?.startsWith(fuente) && /^\.\.?\//.test(especificador) && !especificador.endsWith('.ts')) {
      return resolver(`${especificador}.ts`, contexto);
    }
    return resolver(especificador, contexto);
  },
  load(url, contexto, cargar) {
    if (url === `${fuente}services/storage.ts`) {
      const { outputText } = transpileModule(readFileSync(new URL(url), 'utf8'), {
        compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
      });
      return { source: outputText, format: 'module', shortCircuit: true };
    }
    return cargar(url, contexto);
  },
});
const { default: rutas } = await import('../src/routes/tickets.ts');
hooks.deregister();

const app = new Hono<{ Bindings: Env }>();
app.route('/tickets', rutas);

const userId = 'usuario-de-prueba';
const secreto = 'secreto-para-pruebas-locales';
const fecha = '2026-11-01T12:00:00.000Z';
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const datosIA = {
  titulo: 'Pantalla de pesaje < 10 & registro',
  descripcion: 'La pantalla no guarda el peso < 10 & muestra &lt;.',
  pasos_reproduccion: ['Introducir un peso < 10 & guardar'],
  severidad: 'alta',
  posible_causa: 'La confirmación podría fallar con peso < 10 & modo manual.',
};
const fuenteSensible = '  Aquí no carga 🐄\r\n\r\n\r\n\r\n<b>texto</b> & «registro»\n';
const reporte = fuenteSensible + '<'.repeat(LIMITES.descripcion - fuenteSensible.length - 1) + ' ';

function registroLegado(ticketId: string): Ticket {
  return {
    ticket_id: ticketId,
    github_issue_number: 20,
    user_id: userId,
    estado: 'analizada',
    titulo: 'Incidencia anterior',
    severidad: 'media',
    created_at: fecha,
    updated_at: fecha,
    respuestas: [{ fecha, texto: 'Respuesta del equipo.', autor: 'equipo' }],
  };
}

async function escenario(t: TestContext) {
  const valores = new Map<string, string>();
  const pendientes: Promise<unknown>[] = [];
  const kv = {
    async get(clave: string, tipo?: string) {
      const valor = valores.get(clave);
      if (valor === undefined) return null;
      return tipo === 'json' ? JSON.parse(valor) : valor;
    },
    async put(clave: string, valor: string) { valores.set(clave, valor); },
    async delete(clave: string) { valores.delete(clave); },
  };
  await kv.put(`usuario:${userId}`, JSON.stringify({
    user_id: userId,
    email: 'pruebas@example.test',
    plataforma: 'android',
    licencia_soporte_activa: true,
    licencia_expira: null,
  }));

  const llamarIA = t.mock.fn(async () => ({ response: JSON.stringify(datosIA) }));
  const github = t.mock.method(globalThis, 'fetch', async (entrada) => {
    const ruta = new URL(String(entrada)).pathname;
    if (ruta === '/app/installations/1/access_tokens') {
      return Response.json({ token: 'token-de-prueba', expires_at: '2099-01-01T00:00:00Z' });
    }
    if (ruta === '/repos/pruebas/soporte/issues') return Response.json({ number: 123 }, { status: 201 });
    if (ruta.startsWith('/repos/pruebas/soporte/issues/123/')) return new Response(null, { status: 204 });
    throw new Error('Petición inesperada en la prueba local');
  });
  t.after(async () => { await Promise.all(pendientes); });

  const env = {
    TICKETS_KV: kv as unknown as Env['TICKETS_KV'],
    AI: { run: llamarIA } as unknown as Env['AI'],
    MAX_TICKETS_PER_DAY: '5',
    JWT_SECRET: secreto,
    GITHUB_APP_ID: '1',
    GITHUB_APP_INSTALLATION_ID: '1',
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    GITHUB_REPO_OWNER: 'pruebas',
    GITHUB_REPO_NAME: 'soporte',
  } as Env;
  const token = await new SignJWT({ plataforma: 'android' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .sign(new TextEncoder().encode(secreto));

  function solicitar(ruta: string, cuerpo?: Record<string, unknown>) {
    return app.request(ruta, {
      method: cuerpo ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: cuerpo && JSON.stringify(cuerpo),
    }, env, { waitUntil: (promesa: Promise<unknown>) => pendientes.push(promesa) } as ExecutionContext);
  }

  function issueCreado() {
    const creacion = github.mock.calls.find(({ arguments: [url] }) => String(url).endsWith('/issues'));
    assert.ok(creacion);
    return JSON.parse(String(creacion.arguments[1]?.body));
  }

  return { solicitar, kv, valores, llamarIA, github, issueCreado };
}

test('POST /tickets conserva el reporte íntegro en el borrador del servidor', async (t) => {
  const { solicitar, kv, valores, github } = await escenario(t);
  assert.equal(reporte.length, LIMITES.descripcion);
  const respuesta = await solicitar('/tickets', { descripcion: reporte });
  assert.equal(respuesta.status, 200);
  const { borrador } = await respuesta.json();
  const guardado = await kv.get(`borrador:${borrador.ticket_id}`, 'json');
  assert.equal(guardado.descripcion_original === reporte, true, 'el borrador conserva el texto exacto');
  assert.equal(Object.hasOwn(borrador, 'descripcion_original'), false);
  assert.equal(Object.hasOwn(borrador, 'formato_texto'), false);
  assert.equal(valores.has(`ticket:${borrador.ticket_id}`), false);
  assert.equal(github.mock.callCount(), 0);
});

test('POST /tickets rechaza un reporte que supera el límite antes de invocar IA', async (t) => {
  const { solicitar, valores, llamarIA, github } = await escenario(t);
  const respuesta = await solicitar('/tickets', { descripcion: `${reporte} ` });

  assert.equal(respuesta.status, 400);
  assert.match((await respuesta.json()).error, new RegExp(String(LIMITES.descripcion)));
  assert.equal(llamarIA.mock.callCount(), 0);
  assert.equal(github.mock.callCount(), 0);
  assert.deepEqual([...valores.keys()], [`usuario:${userId}`]);
});

test('la confirmación conserva la fuente del servidor y el detalle incluye la ficha editada como texto plano', async (t) => {
  const { solicitar, kv, github, issueCreado } = await escenario(t);
  const respuesta = await solicitar('/tickets', { descripcion: reporte });
  assert.equal(respuesta.status, 200);
  const { borrador } = await respuesta.json();
  const id = borrador.ticket_id;
  const confirmacion = await solicitar('/tickets/confirm', {
    ticket_id: id,
    titulo: 'Pesaje revisado < 10 & registro',
    descripcion: 'Ganado < 10 & registro con etiqueta literal &lt;.',
    pasos_reproduccion: ['Introducir un peso < 10', 'Guardar & salir'],
    descripcion_original: 'Una fuente manipulada por el cliente.',
  });
  assert.equal(confirmacion.status, 200);
  const ticket = await kv.get(`ticket:${id}`, 'json');
  assert.equal(ticket.descripcion, 'Ganado < 10 & registro con etiqueta literal &lt;.');
  assert.equal(ticket.descripcion_original === reporte, true, 'el ticket conserva la fuente del servidor');
  assert.equal(await kv.get(`borrador:${id}`), null);

  const respuestaDetalle = await solicitar(`/tickets/${id}`);
  assert.equal(respuestaDetalle.status, 200);
  const detalle = await respuestaDetalle.json();
  assert.equal(detalle.descripcion_original === reporte, true, 'el detalle devuelve la fuente íntegra');
  assert.equal(detalle.titulo, 'Pesaje revisado < 10 & registro');
  assert.equal(detalle.descripcion, 'Ganado < 10 & registro con etiqueta literal &lt;.');
  assert.deepEqual(detalle.pasos_reproduccion, ['Introducir un peso < 10', 'Guardar & salir']);
  assert.equal(detalle.severidad, datosIA.severidad);
  assert.equal(detalle.posible_causa, datosIA.posible_causa);
  assert.equal(detalle.analisis_estado, 'pendiente');
  assert.deepEqual(detalle.respuestas, []);

  const issue = issueCreado();
  assert.equal(issue.title, 'Pesaje revisado &lt; 10 &amp; registro');
  assert.equal(issue.body.split('\n')[0], 'Ganado &lt; 10 &amp; registro con etiqueta literal &amp;lt;.');
  assert.match(issue.body, /1\. Introducir un peso &lt; 10\n2\. Guardar &amp; salir/);
  const comentario = github.mock.calls.find(({ arguments: [url] }) => String(url).endsWith('/comments'));
  assert.ok(comentario);
  const causa = JSON.parse(String(comentario.arguments[1]?.body));
  assert.match(causa.body, /peso &lt; 10 &amp; modo manual\.$/);

  const respuestaLista = await solicitar('/tickets');
  assert.equal(respuestaLista.status, 200);
  const { tickets } = await respuestaLista.json();
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0].ticket_id, id);
  assert.equal(tickets[0].respuestas, 0);
  for (const campo of ['descripcion_original', 'descripcion', 'pasos_reproduccion', 'posible_causa']) {
    assert.equal(Object.hasOwn(tickets[0], campo), false);
  }
});

test('la confirmación sin ediciones conserva el texto plano del borrador y escapa el issue una vez', async (t) => {
  const { solicitar, issueCreado } = await escenario(t);
  const respuesta = await solicitar('/tickets', { descripcion: reporte });
  assert.equal(respuesta.status, 200);
  const { borrador } = await respuesta.json();
  const confirmacion = await solicitar('/tickets/confirm', { ticket_id: borrador.ticket_id });
  assert.equal(confirmacion.status, 200);
  const detalle = await (await solicitar(`/tickets/${borrador.ticket_id}`)).json();
  const issue = issueCreado();

  assert.deepEqual({
    borrador: borrador.descripcion,
    detalle: detalle.descripcion,
    issue: issue.body.split('\n')[0],
  }, {
    borrador: datosIA.descripcion,
    detalle: datosIA.descripcion,
    issue: 'La pantalla no guarda el peso &lt; 10 &amp; muestra &amp;lt;.',
  });
});

test('la confirmación admite un borrador anterior ya escapado y su descripción reenviada', async (t) => {
  const { solicitar, kv, issueCreado } = await escenario(t);
  const id = 'borrador-legado';
  const descripcionAnterior = 'La pantalla no guarda el peso &lt; 10 &amp; muestra &amp;lt;.';
  await kv.put(`borrador:${id}`, JSON.stringify({
    ...datosIA,
    ticket_id: id,
    user_id: userId,
    titulo: 'Pantalla de pesaje &lt; 10 &amp; registro',
    descripcion: descripcionAnterior,
    pasos_reproduccion: ['Introducir un peso &lt; 10 &amp; guardar'],
    posible_causa: 'La confirmación podría fallar con peso &lt; 10 &amp; modo manual.',
  }));
  const confirmacion = await solicitar('/tickets/confirm', { ticket_id: id, descripcion: descripcionAnterior });
  assert.equal(confirmacion.status, 200);
  const detalle = await (await solicitar(`/tickets/${id}`)).json();
  const issue = issueCreado();
  assert.deepEqual({ detalle: detalle.descripcion, issue: issue.body.split('\n')[0] }, {
    detalle: datosIA.descripcion,
    issue: descripcionAnterior,
  });
  assert.equal(detalle.titulo, datosIA.titulo);
  assert.deepEqual(detalle.pasos_reproduccion, datosIA.pasos_reproduccion);
  assert.equal(detalle.posible_causa, datosIA.posible_causa);
});

test('el detalle de un ticket legado devuelve null para la descripción original ausente', async (t) => {
  const { solicitar, kv } = await escenario(t);
  const legado = registroLegado('ticket-legado');
  await kv.put(`ticket:${legado.ticket_id}`, JSON.stringify(legado));

  const respuesta = await solicitar(`/tickets/${legado.ticket_id}`);
  assert.equal(respuesta.status, 200);
  const detalle = await respuesta.json();
  assert.equal(detalle.descripcion_original, null);
  assert.equal(detalle.descripcion, null);
  assert.deepEqual(detalle.pasos_reproduccion, []);
  assert.equal(detalle.posible_causa, null);
  assert.equal(detalle.analisis_estado, null);
  assert.deepEqual(detalle.respuestas, legado.respuestas);
});
