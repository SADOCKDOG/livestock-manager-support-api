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
const { default: rutasAuth } = await import('../src/routes/auth.ts');
const { default: webhooks } = await import('../src/routes/webhooks.ts');
const { Almacen } = await import('../src/services/storage.ts');
const { CoordinacionTicket } = await import('../src/services/coordinacion-ticket.ts');
const { default: worker } = await import('../src/index.ts');
hooks.deregister();

const app = new Hono<{ Bindings: Env }>();
app.route('/auth', rutasAuth);
app.route('/tickets', rutas);
app.route('/webhooks', webhooks);

test('CORS del Worker: credenciales solo en QA para orígenes permitidos', async (t) => {
  const origenesWebView = ['https://localhost', 'http://tauri.localhost', 'https://tauri.localhost'];
  const origenNoAutorizado = 'https://evil.example';

  for (const entorno of ['qa', 'production', undefined]) {
    for (const ruta of ['/auth/me', '/tickets', '/tickets/ticket-de-prueba']) {
      for (const origen of [...origenesWebView, origenNoAutorizado]) {
        await t.test(`${entorno ?? 'sin entorno'} ${ruta} ${origen}`, async () => {
          const env = entorno === undefined ? undefined : { ENTORNO: entorno };
          const permitido = origen !== origenNoAutorizado;
          const credenciales = entorno === 'qa' && permitido;
          const respuesta = await worker.request(ruta, { headers: { Origin: origen } }, env);
          assert.equal(respuesta.status, 401, 'CORS no sustituye la sesión de la aplicación');

          const preflight = await worker.request(ruta, {
            method: 'OPTIONS',
            headers: {
              Origin: origen,
              'Access-Control-Request-Method': 'POST',
              'Access-Control-Request-Headers': 'authorization, content-type',
            },
          }, env);
          assert.equal(preflight.status, 204);

          for (const [tipo, res] of [['GET', respuesta], ['OPTIONS', preflight]] as const) {
            assert.equal(res.headers.get('Access-Control-Allow-Origin'), permitido ? origen : null, tipo);
            assert.equal(res.headers.get('Access-Control-Allow-Credentials'), credenciales ? 'true' : null, tipo);
          }
          if (credenciales) {
            assert.deepEqual(preflight.headers.get('Access-Control-Allow-Methods')?.split(',').sort(),
              ['GET', 'OPTIONS', 'POST']);
            assert.deepEqual(preflight.headers.get('Access-Control-Allow-Headers')?.toLowerCase().split(',').sort(),
              ['authorization', 'content-type']);
          }
        });
      }
    }
  }
});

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
const datosRespuesta = {
  resumen: 'El peso introducido desaparece al guardar el registro < 10.',
  comprobaciones: ['Vuelve a abrir el registro y comprueba si el peso aparece.'],
  datos_que_faltan: ['Indica si se muestra algún aviso al guardar.'],
  resuelta: true,
};
const detallePrivado = 'DETALLE_SINTETICO_NO_REGISTRAR';
const credencialPrivada = 'CREDENCIAL_SINTETICA_NO_REGISTRAR';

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

async function escenario(t: TestContext, opciones: {
  ejecutarIA?: (senal?: AbortSignal) => Promise<unknown>;
  rechazarIssue?: boolean;
  rechazarComentario?: boolean;
  fallosAnalisis?: number;
  errorAnalisis?: string;
  fallarConfirmacion?: 'contador' | 'borrador' | 'indice';
  maximoTickets?: string;
  antesDeGuardarAnalisis?: () => Promise<void>;
} = {}) {
  const valores = new Map<string, string>();
  const expiraciones = new Map<string, number>();
  const ttlEscrituras = new Map<string, number[]>();
  const pendientes: Promise<unknown>[] = [];
  let fallosAnalisis = opciones.fallosAnalisis ?? 0;
  let confirmacionRechazada = false;
  let issuesCreados = 0;
  const kv = {
    async get(clave: string | string[], tipo?: string) {
      function leer(id: string) {
        const valor = valores.get(id);
        if (valor === undefined) return null;
        return tipo === 'json' ? JSON.parse(valor) : valor;
      }
      return Array.isArray(clave) ? new Map(clave.map(id => [id, leer(id)])) : leer(clave);
    },
    async list({ prefix = '', limit = 1_000, cursor }: { prefix?: string; limit?: number; cursor?: string } = {}) {
      const coincidencias = [...valores.keys()].filter(clave => clave.startsWith(prefix)).sort();
      const inicio = Number(cursor ?? 0);
      const fin = inicio + limit;
      return {
        keys: coincidencias.slice(inicio, fin).map(name => ({ name })),
        list_complete: fin >= coincidencias.length,
        cursor: String(fin),
      };
    },
    async put(clave: string, valor: string, opcionesPut?: { expirationTtl?: number }) {
      const esAnalisis = clave.startsWith('analisis:') || clave.startsWith('analisis-reserva:') || (clave.startsWith('ticket:') &&
        ['completado', 'fallido'].includes(JSON.parse(valor).analisis_estado));
      if (esAnalisis) {
        await opciones.antesDeGuardarAnalisis?.();
        if (fallosAnalisis > 0) {
          fallosAnalisis--;
          throw new Error(opciones.errorAnalisis ?? 'KV PUT failed: 429 Too Many Requests');
        }
      }
      if (!confirmacionRechazada && (
        (opciones.fallarConfirmacion === 'contador' && clave.startsWith('ratelimit:')) ||
        (opciones.fallarConfirmacion === 'indice' && /^tickets?-usuario:/.test(clave))
      )) {
        confirmacionRechazada = true;
        throw new Error('KV PUT failed: 503 Service unavailable');
      }
      valores.set(clave, valor);
      if (opcionesPut?.expirationTtl !== undefined) {
        expiraciones.set(clave, opcionesPut.expirationTtl);
        ttlEscrituras.set(clave, [...(ttlEscrituras.get(clave) ?? []), opcionesPut.expirationTtl]);
      }
    },
    async delete(clave: string) {
      if (opciones.fallarConfirmacion === 'borrador' && !confirmacionRechazada && clave.startsWith('borrador:')) {
        confirmacionRechazada = true;
        throw new Error('KV DELETE failed: 503 Service unavailable');
      }
      valores.delete(clave);
      expiraciones.delete(clave);
    },
  };

  function expirar(clave: string) {
    valores.delete(clave);
    expiraciones.delete(clave);
  }
  await kv.put(`usuario:${userId}`, JSON.stringify({
    user_id: userId,
    email: 'pruebas@example.test',
    plataforma: 'android',
    licencia_soporte_activa: true,
    licencia_expira: null,
  }));

  const llamarIA = t.mock.fn(async (
    _modelo: string, entrada: { messages: [{ content: string }] }, configuracion?: { signal?: AbortSignal },
  ) => {
    if (entrada.messages[0].content.startsWith('Eres el clasificador')) {
      return { response: JSON.stringify(datosIA) };
    }
    return opciones.ejecutarIA
      ? opciones.ejecutarIA(configuracion?.signal)
      : { response: JSON.stringify(datosRespuesta) };
  });
  const github = t.mock.method(globalThis, 'fetch', async (entrada) => {
    const url = new URL(String(entrada));
    if (url.hostname === 'login.microsoftonline.com') {
      return Response.json({ access_token: 'token-de-entra-sintetico', expires_in: 3600 });
    }
    const ruta = url.pathname;
    if (ruta === '/app/installations/1/access_tokens') {
      return Response.json({ token: 'token-de-prueba', expires_at: '2099-01-01T00:00:00Z' });
    }
    if (ruta === '/repos/pruebas/soporte/issues') {
      if (opciones.rechazarIssue) return new Response(`${detallePrivado} ${credencialPrivada}`, { status: 502 });
      return Response.json({ number: 123 + issuesCreados++ }, { status: 201 });
    }
    if (opciones.rechazarComentario && ruta.endsWith('/comments')) {
      return new Response(`${detallePrivado} ${credencialPrivada}`, { status: 502 });
    }
    if (/^\/repos\/pruebas\/soporte\/issues\/\d+(?:\/|$)/.test(ruta)) return new Response(null, { status: 204 });
    throw new Error('Petición inesperada en la prueba local');
  });
  t.after(async () => { await Promise.all(pendientes); });

  const env = {
    TICKETS_KV: kv as unknown as Env['TICKETS_KV'],
    AI: { run: llamarIA } as unknown as Env['AI'],
    MAX_TICKETS_PER_DAY: opciones.maximoTickets ?? '5',
    MAX_TICKETS_MS_POR_HORA: '1',
    MS_ENTRA_TENANT_ID: 'tenant-sintetico',
    MS_ENTRA_CLIENT_ID: 'cliente-sintetico',
    MS_ENTRA_CLIENT_SECRET: 'secreto-sintetico',
    JWT_SECRET: secreto,
    GITHUB_APP_ID: '1',
    GITHUB_APP_INSTALLATION_ID: '1',
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    GITHUB_REPO_OWNER: 'pruebas',
    GITHUB_REPO_NAME: 'soporte',
    GITHUB_WEBHOOK_SECRET: secreto,
  } as Env;
  const instancias = new Map<string, InstanceType<typeof CoordinacionTicket>>();
  const recibos = new Map<string, Map<string, unknown>>();
  const alarmas = new Map<string, number>();
  env.COORDINACION_TICKET = {
    idFromName: (id: string) => id,
    get(id: string) {
      if (!instancias.has(id)) {
        const datos = recibos.get(id) ?? new Map<string, unknown>();
        recibos.set(id, datos);
        instancias.set(id, new CoordinacionTicket({
          waitUntil: (tarea: Promise<unknown>) => pendientes.push(tarea),
          storage: {
            async get(clave: string) { return structuredClone(datos.get(clave)); },
            async put(clave: string | Record<string, unknown>, valor: unknown) {
              for (const [k, v] of typeof clave === 'string' ? [[clave, valor] as const] : Object.entries(clave)) {
                datos.set(k, structuredClone(v));
              }
            },
            async delete(clave: string) { return datos.delete(clave); },
            async setAlarm(cuando: number) { alarmas.set(id, cuando); },
          } as DurableObjectStorage,
        }, env));
      }
      return { fetch: (url: string, init: RequestInit) => instancias.get(id)!.fetch(new Request(url, init)) };
    },
  } as unknown as DurableObjectNamespace;
  const reiniciarCoordinador = (id: string) => instancias.delete(id);
  let idComentario = 1000;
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

  function enviarWebhook(cuerpo: string | null, tipoAutor = 'Bot') {
    return enviarEventoGitHub(cuerpo === null ? 'issues' : 'issue_comment', {
      action: cuerpo === null ? 'opened' : 'created',
      issue: { number: 123, state: 'open', labels: [{ name: 'estado:enviada' }] },
      ...(cuerpo !== null && { comment: { user: { type: tipoAutor }, body: cuerpo } }),
    });
  }

  async function enviarEventoGitHub(evento: string, datos: Record<string, unknown>, entrega?: string) {
    const comentario = datos.comment as Record<string, unknown> | undefined;
    const crudo = JSON.stringify({ repository: { full_name: 'pruebas/soporte' }, ...datos,
      ...(comentario && { comment: { id: ++idComentario, ...comentario } }),
    });
    const clave = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(secreto), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
    );
    const firma = await crypto.subtle.sign('HMAC', clave, new TextEncoder().encode(crudo));
    return app.request('/webhooks/github', {
      method: 'POST',
      body: crudo,
      headers: {
        'X-GitHub-Event': evento,
        'X-Hub-Signature-256': 'sha256=' + Buffer.from(firma).toString('hex'),
        ...(entrega && { 'X-GitHub-Delivery': entrega }),
      },
    }, env);
  }

  async function crearBorrador() {
    const respuesta = await solicitar('/tickets', { descripcion: detallePrivado });
    assert.equal(respuesta.status, 200);
    const { borrador } = await respuesta.json();
    return borrador.ticket_id as string;
  }

  async function detalle(id: string) {
    const respuesta = await solicitar(`/tickets/${id}`);
    assert.equal(respuesta.status, 200);
    return respuesta.json() as Promise<Ticket>;
  }

  return {
    solicitar, kv, valores, expiraciones, ttlEscrituras, expirar, llamarIA, github, issueCreado, crearBorrador, detalle, enviarWebhook, enviarEventoGitHub,
    pendientes, env, reiniciarCoordinador, recibos,
    alarmas, sonarAlarma: (id: string) => {
      env.COORDINACION_TICKET!.get(id as never);
      return instancias.get(id)!.alarm();
    },
  };
}

test('dos confirmaciones del mismo borrador comparten un único POST aunque la primera esté en vuelo', async (t) => {
  const banco = await escenario(t);
  const id = await banco.crearBorrador();
  const llego = Promise.withResolvers<void>();
  const liberar = Promise.withResolvers<void>();
  const fetchLocal = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (String(url).endsWith('/issues') && init.method === 'POST') {
      llego.resolve();
      await liberar.promise;
    }
    return fetchLocal(url, init);
  });
  const pedir = () => banco.solicitar('/tickets/confirm', { ticket_id: id, severidad: 'alta' });
  const primera = pedir();
  await llego.promise;
  const segunda = pedir();
  liberar.resolve();
  const respuestas = await Promise.all([primera, segunda]);
  assert.ok(respuestas.every(r => r.status === 200 || r.status === 503));
  assert.equal(banco.github.mock.calls.filter(({ arguments: [url, init] }) =>
    String(url).endsWith('/issues') && init?.method === 'POST').length, 1);
});

test('un resultado incierto del POST no autoriza otro POST', async (t) => {
  const banco = await escenario(t, { rechazarIssue: true });
  const id = await banco.crearBorrador();
  const pedir = () => banco.solicitar('/tickets/confirm', { ticket_id: id });
  assert.equal((await pedir()).status, 503);
  assert.equal((await pedir()).status, 503);
  assert.equal(banco.github.mock.calls.filter(({ arguments: [url, init] }) =>
    String(url).endsWith('/issues') && init?.method === 'POST').length, 1);
});

test('un ID de comentario no se agrega otra vez con otro ID de entrega', async (t) => {
  const banco = await escenario(t);
  const id = await banco.crearBorrador();
  assert.equal((await banco.solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  const evento = {
    action: 'created', issue: { number: 123, state: 'open' },
    comment: { id: 456, user: { type: 'User' }, body: 'Mensaje humano único.' },
  };
  for (const entrega of ['00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000002']) {
    assert.equal((await banco.enviarEventoGitHub('issue_comment', evento, entrega)).status, 200);
  }
  const humanas = (await banco.detalle(id)).respuestas?.filter(r => r.autor === 'equipo');
  assert.equal(humanas?.length, 1);
  assert.equal(Object.hasOwn(humanas![0], 'github_comment_id'), false);
});

test('recupera tras reinicio un alta incierta solo con el marcador exacto del repo', async (t) => {
  const banco = await escenario(t);
  const id = await banco.crearBorrador();
  let issue: { number: number; body: string; url: string } | undefined;
  let coincidencia = false;
  let posts = 0;
  const fetchLocal = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const ruta = new URL(url);
    if (!ruta.pathname.endsWith('/issues')) return fetchLocal(url, init);
    if (init.method === 'POST') {
      posts++;
      issue = { number: 87, body: JSON.parse(String(init.body)).body, url: `${ruta.origin}${ruta.pathname}/87` };
      throw new Error('Transporte interrumpido después del POST sintético');
    }
    return Response.json(coincidencia ? [issue] : [{ ...issue, url: 'https://api.github.com/repos/otro/repo/issues/87' }]);
  });
  const pedir = () => banco.solicitar('/tickets/confirm', { ticket_id: id, titulo: 'Edición original' });
  assert.equal((await pedir()).status, 503);
  assert.match(issue!.body, new RegExp(`<!-- livestock-ticket:${id} -->$`));
  banco.reiniciarCoordinador(id);
  assert.equal((await pedir()).status, 503);
  coincidencia = true;
  assert.equal((await pedir()).status, 200);
  assert.equal(await banco.kv.get('issue:87'), id);
  assert.equal((await banco.detalle(id)).titulo, 'Edición original');
  assert.equal(await new Almacen(banco.env.TICKETS_KV).contarTicketsDelDia(userId), 0);
  assert.equal(posts, 1);
  // El contenido solo vive en la copia temporal; los recibos permanentes no lo llevan.
  const permanentes = [...banco.recibos.get(id)!].filter(([clave]) => clave !== 'ficha-copia');
  assert.ok(!JSON.stringify(permanentes).includes('Edición original'));
});

test('un PUT rechazado no bloquea el ticket ni pierde el comentario, y KV se repara después', async (t) => {
  const banco = await escenario(t);
  const id = await banco.crearBorrador();
  assert.equal((await banco.solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(banco.pendientes);
  const ficha = `ticket:${id}`;
  const guardar = banco.kv.put;
  let caido = true;
  t.mock.method(banco.kv, 'put', async (clave: string, valor: string) => {
    if (caido && clave === ficha) throw new Error('KV PUT failed: 503');
    return guardar(clave, valor);
  });
  const evento = (n: number) => ({ action: 'created', issue: { number: 123, state: 'open' },
    comment: { id: n, user: { type: 'User' }, body: `Comentario sintético ${n}` } });
  assert.equal((await banco.enviarEventoGitHub('issue_comment', evento(11))).status, 200);
  banco.reiniciarCoordinador(id);
  assert.equal((await banco.enviarEventoGitHub('issue_comment', evento(11))).status, 200);
  assert.equal((await banco.enviarEventoGitHub('issue_comment', evento(12))).status, 200);
  assert.equal((await banco.solicitar(`/tickets/${id}/responder`, { texto: 'Respondo con KV caído.' })).status, 200);
  await Promise.all(banco.pendientes);
  const esperados = ['Comentario sintético 11', 'Comentario sintético 12', 'Respondo con KV caído.'];
  const hilo = async () => (await banco.detalle(id)).respuestas?.filter(r => r.autor !== 'ia').map(r => r.texto);
  assert.deepEqual(await hilo(), esperados);

  assert.equal((await banco.kv.get(ficha, 'json')).respuestas, undefined, 'KV sigue atrasado');
  await banco.sonarAlarma(id);
  assert.ok(banco.alarmas.get(id)! > Date.now(), 'si KV sigue caído, se vuelve a intentar');
  caido = false;
  await banco.sonarAlarma(id);
  assert.deepEqual((await banco.kv.get(ficha, 'json')).respuestas.map((r: { texto: string }) => r.texto), esperados);
});

test('la copia de la ficha se retira del coordinador cuando KV ya la tiene', async (t) => {
  const banco = await escenario(t);
  const id = await banco.crearBorrador();
  assert.equal((await banco.solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(banco.pendientes);
  await banco.sonarAlarma(id);
  assert.ok(banco.recibos.get(id)!.has('ficha-copia'), 'se conserva mientras se propaga');
  const despues = Date.now() + 11 * 60_000;
  t.mock.method(Date, 'now', () => despues);
  await banco.sonarAlarma(id);
  assert.equal(banco.recibos.get(id)!.has('ficha-copia'), false);
  assert.equal((await banco.detalle(id)).ticket_id, id);
});

test('responder tras un cierre reabre el issue aunque KV aún no liste ese cierre', async (t) => {
  const banco = await escenario(t);
  const id = await banco.crearBorrador();
  assert.equal((await banco.solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(banco.pendientes);
  const listar = banco.kv.list;
  t.mock.method(banco.kv, 'list', async (opciones: Parameters<typeof listar>[0]) =>
    opciones?.prefix?.startsWith('estado-inicial:') ? { keys: [], list_complete: true } : listar(opciones));
  assert.equal((await banco.enviarEventoGitHub('issues', {
    action: 'closed', issue: { number: 123, state: 'closed', closed_at: new Date().toISOString() }, sender: { type: 'User' },
  })).status, 200);
  assert.equal((await banco.detalle(id)).estado, 'resuelta');
  const respuesta = await banco.solicitar(`/tickets/${id}/responder`, { texto: 'Sigue fallando.' });
  assert.equal((await respuesta.json()).estado, 'revision');
  const cambios = banco.github.mock.calls.filter(({ arguments: [url, init] }) =>
    String(url).endsWith('/issues/123') && init?.method === 'PATCH');
  assert.deepEqual(cambios.map(({ arguments: [, init] }) => JSON.parse(String(init?.body)).state), ['open']);
  await Promise.all(banco.pendientes);
  assert.equal((await banco.detalle(id)).estado, 'revision');
});

for (const caso of ['rechazo de GitHub', 'creado sin respuesta', 'no creado sin respuesta'] as const) {
  test(`reenviar el mismo mensaje tras ${caso} no lo bloquea ni lo duplica`, async (t) => {
    const banco = await escenario(t);
    const id = await banco.crearBorrador();
    assert.equal((await banco.solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
    await Promise.all(banco.pendientes);
    const fetchLocal = globalThis.fetch;
    const comentarios: { body: string; created_at: string; user: { type: string } }[] = [];
    let fallar = true;
    let posts = 0;
    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      if (!new URL(url).pathname.endsWith('/comments')) return fetchLocal(url, init);
      if (init?.method !== 'POST') return Response.json(comentarios);
      const { body } = JSON.parse(String(init.body));
      if (!body.includes('Mensaje único')) return fetchLocal(url, init);
      posts++;
      if (fallar && caso === 'rechazo de GitHub') return new Response(null, { status: 403 });
      if (!fallar || caso === 'creado sin respuesta') {
        comentarios.push({ body: body.replaceAll('\n', '\r\n'), created_at: new Date().toISOString(), user: { type: 'Bot' } });
      }
      if (fallar) throw new Error('Transporte interrumpido');
      return Response.json({}, { status: 201 });
    });
    const enviar = () => banco.solicitar(`/tickets/${id}/responder`, { texto: 'Mensaje único' });
    assert.equal((await enviar()).status, 502);
    fallar = false;
    if (caso === 'no creado sin respuesta') {
      assert.equal((await enviar()).status, 503, 'GitHub aún podría estar creándolo');
      assert.equal(posts, 1);
      const despues = Date.now() + 61_000;
      t.mock.method(Date, 'now', () => despues);
    }
    assert.equal((await enviar()).status, 200);
    assert.equal(comentarios.length, 1);
    assert.equal(posts, caso === 'creado sin respuesta' ? 1 : 2);
    assert.equal((await banco.detalle(id)).respuestas?.filter(r => r.texto === 'Mensaje único').length, 1);
    await Promise.all(banco.pendientes);
  });
}

test('el recibo de aceptación sobrevive al reinicio y bloquea una réplica anterior al cierre', async (t) => {
  const banco = await escenario(t);
  const { id } = await prepararCierreHistorico(banco, 'revision');
  const evento = { action: 'created', issue: { number: 123, state: 'closed', closed_at: cierreHistorico },
    comment: { id: 13, user: { type: 'User' }, body: 'Comentario anterior a la aceptación' } };
  await banco.enviarEventoGitHub('issue_comment', evento);
  const acuse = await banco.solicitar(`/tickets/${id}/confirmar`, {});
  assert.equal(acuse.status, 200);
  banco.reiniciarCoordinador(id);
  const leer = banco.kv.get;
  const listar = banco.kv.list;
  t.mock.method(banco.kv, 'get', async (clave: string | string[], tipo?: string) =>
    Array.isArray(clave) && clave.some(k => k.startsWith('resolucion-confirmada:')) ? new Map() : leer(clave, tipo));
  t.mock.method(banco.kv, 'list', async (opciones: Parameters<typeof listar>[0]) =>
    opciones?.prefix?.startsWith('estado-inicial:') ? { keys: [], list_complete: true } : listar(opciones));
  const repetida = await banco.enviarEventoGitHub('issue_comment', evento);
  assert.equal(repetida.status, 200);
  assert.equal(Object.hasOwn(await repetida.json(), 'estado'), false);
  const llamadas = banco.github.mock.callCount();
  assert.equal((await banco.solicitar(`/tickets/${id}/responder`, { texto: 'Mensaje bloqueado' })).status, 409);
  assert.equal(banco.github.mock.callCount(), llamadas);
});

test('el fallo de autenticación de GitHub anterior al POST permite reintentar', async (t) => {
  const banco = await escenario(t);
  banco.env.GITHUB_APP_INSTALLATION_ID = '2';
  const id = await banco.crearBorrador();
  const fetchLocal = globalThis.fetch;
  let permite = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (String(url).endsWith('/2/access_tokens')) {
      return permite ? Response.json({ token: 'sintetico', expires_at: '2099-01-01T00:00:00Z' })
        : new Response(null, { status: 503 });
    }
    return fetchLocal(url, init);
  });
  const pedir = () => banco.solicitar('/tickets/confirm', { ticket_id: id });
  assert.equal((await pedir()).status, 502);
  assert.equal(banco.github.mock.calls.filter(({ arguments: [url] }) => String(url).endsWith('/issues')).length, 0);
  permite = true;
  assert.equal((await pedir()).status, 200);
  assert.equal(banco.github.mock.calls.filter(({ arguments: [url] }) => String(url).endsWith('/issues')).length, 1);
});

test('responder tras aceptar el cierre no publica, reabre ni gasta cuota', async (t) => {
  const banco = await escenario(t);
  const { id } = await prepararCierreHistorico(banco, 'revision');
  assert.equal((await banco.solicitar(`/tickets/${id}/confirmar`, {})).status, 200);
  const llamadas = banco.github.mock.callCount();
  assert.equal((await banco.solicitar(`/tickets/${id}/responder`, { texto: 'Mensaje de prueba' })).status, 409);
  assert.equal(banco.github.mock.callCount(), llamadas);
  assert.equal(await banco.kv.get(`reabiertas:${id}`), null);
  assert.equal(await new Almacen(banco.env.TICKETS_KV).contarMensajesDelDia(userId), 0);
});

test('un ticket ajeno no revela su existencia al responder o aceptar', async (t) => {
  const banco = await escenario(t);
  const id = 'ticket-de-otra-identidad';
  await banco.kv.put(`ticket:${id}`, JSON.stringify({ ...registroLegado(id), user_id: 'otro', estado: 'resuelta' }));
  const llamadas = banco.github.mock.callCount();
  assert.equal((await banco.solicitar(`/tickets/${id}/responder`, { texto: 'Mensaje sintético' })).status, 404);
  assert.equal((await banco.solicitar(`/tickets/${id}/confirmar`, {})).status, 404);
  assert.equal(banco.github.mock.callCount(), llamadas);
});

test('una firma válida de otro repo y una edición no incorporan comentarios', async (t) => {
  const banco = await escenario(t);
  const { id } = await prepararCierreHistorico(banco, 'revision');
  const base = (await banco.detalle(id)).respuestas;
  const evento = comentarioEnCierre('No debe aparecer', cierreHistorico);
  assert.equal((await banco.enviarEventoGitHub('issue_comment', { ...evento, repository: { full_name: 'otro/repo' } })).status, 200);
  assert.equal((await banco.enviarEventoGitHub('issue_comment', { ...evento, action: 'edited' })).status, 200);
  assert.deepEqual((await banco.detalle(id)).respuestas, base);
});

test('el fallo confirmado del cierre externo no anula ni repite la aceptación', async (t) => {
  const banco = await escenario(t);
  const { id } = await prepararCierreHistorico(banco, 'revision');
  const fetchLocal = globalThis.fetch;
  let cierres = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (String(url).endsWith('/issues/123') && init.method === 'PATCH') {
      cierres++;
      return new Response(null, { status: 502 });
    }
    return fetchLocal(url, init);
  });
  const pedir = () => banco.solicitar(`/tickets/${id}/confirmar`, {});
  const primero = await pedir();
  assert.equal(primero.status, 200);
  const aceptacion = await primero.json();
  assert.ok(aceptacion.confirmada_at);
  assert.deepEqual(await (await pedir()).json(), aceptacion);
  assert.equal((await banco.detalle(id)).confirmada_at, aceptacion.confirmada_at);
  assert.equal(cierres, 1);
});

test('el contador de reaperturas está separado y pasa a curso desde la tercera', async (t) => {
  const { solicitar, kv, valores, pendientes } = await escenario(t);
  const id = 'reapertura-contador';
  const cerrado = { ...registroLegado(id), estado: 'resuelta' as const, cerrada_at: fecha };
  await kv.put(`ticket:${id}`, JSON.stringify(cerrado));
  await kv.put('issue:20', id);

  for (const esperado of ['revision', 'revision', 'curso']) {
    // Simula una nueva resolución humana; el contador separado permanece.
    const actual = await kv.get(`ticket:${id}`, 'json');
    await kv.put(`ticket:${id}`, JSON.stringify({ ...actual, estado: cerrado.estado, cerrada_at: fecha }));
    const respuesta = await solicitar(`/tickets/${id}/responder`, { texto: 'Sigue ocurriendo.' });
    assert.equal(respuesta.status, 200);
    assert.equal((await respuesta.json()).estado, esperado);
  }
  assert.equal(valores.get(`reabiertas:${id}`), '3');
  await Promise.all(pendientes);
  const respuestas = (await kv.get(`ticket:${id}`, 'json')).respuestas;
  assert.ok(respuestas.some((respuesta: { autor?: string; texto: string }) =>
    respuesta.autor === 'usuario' && respuesta.texto === 'Sigue ocurriendo.'));
});

test('los tickets de Entra comparten cupo por IP y la hora UTC', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-25T23:59:59.000Z') });
  const { env, valores } = await escenario(t);
  const ip = '203.0.113.10';
  const pedir = (ruta: string) => app.request(ruta, {
    method: 'POST', headers: { 'CF-Connecting-IP': ip },
  }, env);

  assert.equal((await pedir('/auth/ms/ticket')).status, 200);
  assert.equal(valores.get(`ratelimit:msticket:${ip}:2026-11-25T23`), '1');
  assert.equal((await pedir('/auth/ms/ticket-compras')).status, 429);
  t.mock.timers.tick(1_000);
  assert.equal((await pedir('/auth/ms/ticket-compras')).status, 200);
  assert.equal(valores.get(`ratelimit:msticket:${ip}:2026-11-26T00`), '1');
});

test('las cinco claves temporales usan TTL y ventanas UTC del contrato', async (t) => {
  const { kv, valores, expiraciones, ttlEscrituras, expirar } = await escenario(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-25T23:59:59.000Z') });
  const almacen = new Almacen(kv as unknown as KVNamespace);
  const borrador = {
    ticket_id: 'ttl-borrador', titulo: 'Título', descripcion: 'Descripción',
    pasos_reproduccion: [], severidad: 'media' as const,
  };
  await almacen.guardarBorrador(borrador, userId);
  assert.equal(expiraciones.get(`borrador:${borrador.ticket_id}`), 1_800);

  const ticket = {
    ...registroLegado('ttl-confirmacion'), github_issue_number: 123,
    descripcion: 'Descripción', pasos_reproduccion: [],
  };
  await almacen.guardarConfirmacionPendiente({ ticket, contexto: { plataforma: 'android' } });
  assert.equal(expiraciones.get(`confirmacion:${ticket.ticket_id}`), 86_400);
  assert.equal(ttlEscrituras.get(`confirmacion:${ticket.ticket_id}`)?.at(-1), 86_400);

  await almacen.incrementarContadorDelDia(userId);
  await almacen.incrementarAcunadosDeLaHora('192.0.2.10');
  await almacen.incrementarMensajesDelDia(userId);
  assert.equal(expiraciones.get(`ratelimit:${userId}:2026-11-25`), 93_600);
  assert.equal(expiraciones.get('ratelimit:msticket:192.0.2.10:2026-11-25T23'), 10_800);
  assert.equal(expiraciones.get(`msgs:${userId}:2026-11-25`), 93_600);

  t.mock.timers.tick(1_000);
  await almacen.incrementarContadorDelDia(userId);
  await almacen.incrementarAcunadosDeLaHora('192.0.2.10');
  await almacen.incrementarMensajesDelDia(userId);
  assert.equal(valores.get(`ratelimit:${userId}:2026-11-26`), '1');
  assert.equal(valores.get('ratelimit:msticket:192.0.2.10:2026-11-26T00'), '1');
  assert.equal(valores.get(`msgs:${userId}:2026-11-26`), '1');

  expirar(`borrador:${borrador.ticket_id}`);
  assert.equal(await kv.get(`borrador:${borrador.ticket_id}`), null);
  assert.equal(expiraciones.has(`borrador:${borrador.ticket_id}`), false);
});

test('la conversación retiene las 50 respuestas más recientes en orden cronológico', async (t) => {
  const { kv, detalle } = await escenario(t);
  const id = 'ticket-conversacion-larga';
  const inicio = Date.parse('2026-11-01T00:00:00.000Z');
  const respuestas = Array.from({ length: 52 }, (_, i) => ({
    fecha: new Date(inicio + i * 1_000).toISOString(), texto: `Respuesta ${i}`, autor: 'equipo' as const,
  }));
  const ticket = { ...registroLegado(id), respuestas };
  await kv.put(`ticket:${id}`, JSON.stringify(ticket));
  const nueva = { fecha: new Date(inicio + 52_000).toISOString(), texto: 'Respuesta nueva', autor: 'usuario' as const };
  await new Almacen(kv as unknown as KVNamespace).anadirRespuesta(id, nueva);

  const actual = await detalle(id);
  assert.equal(actual.respuestas?.length, 50);
  assert.deepEqual(actual.respuestas?.map(respuesta => respuesta.texto), [
    ...Array.from({ length: 49 }, (_, i) => `Respuesta ${i + 3}`), 'Respuesta nueva',
  ]);
});

test('un borrador vencido devuelve 404 y exige volver a describir la incidencia', async (t) => {
  const { crearBorrador, solicitar, expirar, github } = await escenario(t);
  const id = await crearBorrador();
  expirar(`borrador:${id}`);
  const respuesta = await solicitar('/tickets/confirm', { ticket_id: id });
  assert.equal(respuesta.status, 404);
  assert.match((await respuesta.json()).error, /ha caducado/i);
  assert.equal(github.mock.calls.some(({ arguments: [url] }) => String(url).endsWith('/issues')), false);
});

test('el cupo de altas devuelve 429 y se renueva en medianoche UTC', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-25T23:59:59.000Z') });
  const { crearBorrador, solicitar, pendientes, valores } = await escenario(t, { maximoTickets: '1' });
  const primero = await crearBorrador();
  const segundo = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: primero })).status, 200);
  await Promise.all(pendientes);
  const limite = await solicitar('/tickets/confirm', { ticket_id: segundo });
  assert.equal(limite.status, 429);
  assert.equal(valores.get(`ratelimit:${userId}:2026-11-25`), '1');

  t.mock.timers.tick(1_000);
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: segundo })).status, 200);
  await Promise.all(pendientes);
  assert.equal(valores.get(`ratelimit:${userId}:2026-11-26`), '1');
});

test('el cupo de mensajes es independiente y se renueva en medianoche UTC', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-25T23:59:59.000Z') });
  const { crearBorrador, solicitar, pendientes, valores } = await escenario(t);
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  for (let i = 0; i < 10; i++) {
    assert.equal((await solicitar(`/tickets/${id}/responder`, { texto: `Mensaje ${i + 1}` })).status, 200);
  }
  assert.equal(valores.get(`msgs:${userId}:2026-11-25`), '10');
  assert.equal((await solicitar(`/tickets/${id}/responder`, { texto: 'Exceso' })).status, 429);
  t.mock.timers.tick(1_000);
  assert.equal((await solicitar(`/tickets/${id}/responder`, { texto: 'Nuevo día UTC' })).status, 200);
  assert.equal(valores.get(`msgs:${userId}:2026-11-26`), '1');
  await Promise.all(pendientes);
});

test('un comentario humano rechazado no consume el cupo de mensajes', async (t) => {
  const { crearBorrador, solicitar, valores, pendientes } = await escenario(t, { rechazarComentario: true });
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  assert.equal((await solicitar(`/tickets/${id}/responder`, { texto: 'Mensaje de prueba' })).status, 502);
  const dia = new Date().toISOString().slice(0, 10);
  assert.equal(valores.has(`msgs:${userId}:${dia}`), false);
});

test('el listado combina índices y devuelve los 50 tickets propios más recientes en orden', async (t) => {
  const { solicitar, kv } = await escenario(t);
  const base = Date.parse('2026-10-01T00:00:00.000Z');
  const ids = Array.from({ length: 55 }, (_, i) => `ticket-propio-${String(i).padStart(2, '0')}`);
  for (const [i, id] of ids.entries()) {
    const ticket = {
      ...registroLegado(id),
      created_at: new Date(base + i * 60_000).toISOString(),
    };
    await kv.put(`ticket:${id}`, JSON.stringify(ticket));
    const orden = String(Number.MAX_SAFE_INTEGER - Date.parse(ticket.created_at)).padStart(16, '0');
    await kv.put(`ticket-usuario:${encodeURIComponent(userId)}:${orden}:${id}`, id);
  }
  const ajeno = { ...registroLegado('ticket-ajeno'), user_id: 'otro-usuario', created_at: new Date(base + 56 * 60_000).toISOString() };
  await kv.put(`ticket:${ajeno.ticket_id}`, JSON.stringify(ajeno));
  await kv.put(`ticket-usuario:${encodeURIComponent(ajeno.user_id)}:0000000000000001:${ajeno.ticket_id}`, ajeno.ticket_id);
  // La copia legada se deduplica frente a la entrada individual y no se migra.
  await kv.put(`tickets-usuario:${userId}`, JSON.stringify([ids[54], ids[0]]));

  const respuesta = await solicitar('/tickets');
  assert.equal(respuesta.status, 200);
  const { tickets } = await respuesta.json();
  assert.deepEqual(tickets.map((ticket: Ticket) => ticket.ticket_id), ids.slice(5).reverse());
  assert.equal(tickets.some((ticket: Ticket) => ticket.ticket_id === ajeno.ticket_id), false);
  assert.deepEqual(JSON.parse((await kv.get(`tickets-usuario:${userId}`))!), [ids[54], ids[0]]);
});

test('me, alta de borrador y confirmación comparten la frontera exacta de caducidad', async (t) => {
  const { solicitar, valores, crearBorrador } = await escenario(t);
  const expira = '2030-01-01T00:00:00.000Z';
  valores.set(`usuario:${userId}`, JSON.stringify({
    user_id: userId,
    email: 'pruebas@example.test',
    plataforma: 'android',
    licencia_soporte_activa: true,
    licencia_expira: expira,
  }));
  const borradorId = await crearBorrador();

  t.mock.method(Date, 'now', () => Date.parse(expira));
  const me = await solicitar('/auth/me');
  assert.equal(me.status, 200);
  assert.equal((await me.json()).licencia.activa, false);

  const alta = await solicitar('/tickets', { descripcion: 'Incidencia de prueba' });
  assert.equal(alta.status, 403);
  assert.equal((await alta.json()).codigo, 'LICENCIA_CADUCADA');

  const confirmacion = await solicitar('/tickets/confirm', { ticket_id: borradorId });
  assert.equal(confirmacion.status, 403);
  assert.equal((await confirmacion.json()).codigo, 'LICENCIA_CADUCADA');
});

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

test('el límite de 4.000 unidades UTF-16 conserva emoji literal y rechaza 4.001 sin efectos', async (t) => {
  const { solicitar, kv, valores, llamarIA, github } = await escenario(t);
  const exacto = `${'a'.repeat(3_998)}🐄`;
  const excedido = `${exacto}x`;
  assert.equal(LIMITES.descripcion, 4_000);
  assert.equal(exacto.length, 4_000, 'el emoji ocupa dos unidades UTF-16');
  assert.equal(excedido.length, 4_001);

  const aceptado = await solicitar('/tickets', { descripcion: exacto });
  assert.equal(aceptado.status, 200);
  const { borrador } = await aceptado.json();
  const original = await kv.get(`borrador:${borrador.ticket_id}`, 'json');
  assert.equal(original.descripcion_original, exacto);
  assert.equal(original.descripcion_original.length, 4_000);
  assert.equal(original.descripcion_original.endsWith('🐄'), true);
  assert.equal(llamarIA.mock.callCount(), 1);

  const valoresAntesDelRechazo = new Map(valores);
  const respuestaRechazada = await solicitar('/tickets', { descripcion: excedido });
  assert.equal(respuestaRechazada.status, 400);
  assert.equal(llamarIA.mock.callCount(), 1, 'no invoca IA para el texto excedido');
  assert.deepEqual([...valores], [...valoresAntesDelRechazo], 'no escribe en KV al rechazar');
  assert.equal(github.mock.callCount(), 0, 'no publica en GitHub');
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
  const primeraRespuesta = Promise.withResolvers<unknown>();
  // La inspección del estado inicial se hace con el proveedor todavía ejecutándose.
  t.after(() => primeraRespuesta.resolve({ response: JSON.stringify(datosRespuesta) }));
  const { solicitar, kv, github, issueCreado } = await escenario(t, { ejecutarIA: () => primeraRespuesta.promise });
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

function capturarLogs(t: TestContext) {
  const logs: unknown[][] = [];
  for (const nivel of ['info', 'warn', 'error'] as const) {
    t.mock.method(console, nivel, (...argumentos: unknown[]) => logs.push(argumentos));
  }
  return {
    eventos: () => logs.map(([, evento]) => evento),
    verificarPrivacidad() {
      const texto = JSON.stringify(logs);
      assert.equal(texto.includes(detallePrivado), false, 'los logs omiten el texto reportado');
      assert.equal(texto.includes(credencialPrivada), false, 'los logs omiten la credencial');
    },
  };
}

test('una primera respuesta útil completa el análisis y solo se guarda una vez', async (t) => {
  const logs = capturarLogs(t);
  const { crearBorrador, solicitar, detalle, enviarWebhook, github, pendientes } = await escenario(t);
  const id = await crearBorrador();
  const confirmacion = await solicitar('/tickets/confirm', { ticket_id: id });
  assert.equal(confirmacion.status, 200);
  await Promise.all(pendientes);

  const ticket = await detalle(id);
  assert.equal(ticket.estado, 'analizada');
  assert.equal(ticket.analisis_estado, 'completado');
  assert.equal(ticket.respuestas?.length, 1);
  assert.equal(ticket.respuestas?.[0]?.autor, 'ia');
  assert.match(ticket.respuestas?.[0]?.texto ?? '', /desaparece al guardar el registro < 10/);
  assert.match(ticket.respuestas?.[0]?.texto ?? '', /1\. Vuelve a abrir el registro/);
  assert.match(ticket.respuestas?.[0]?.texto ?? '', /- Indica si se muestra algún aviso/);
  const comentario = github.mock.calls.filter(({ arguments: [url] }) => String(url).endsWith('/comments')).at(-1);
  assert.ok(comentario);
  const cuerpo = JSON.parse(String(comentario.arguments[1]?.body)).body as string;
  const webhook = await enviarWebhook(cuerpo);
  assert.equal(webhook.status, 200);
  assert.equal((await enviarWebhook(null)).status, 200);
  const releido = await detalle(id);
  assert.equal(releido.respuestas?.length, 1);
  assert.equal(releido.estado, 'analizada');
  const etiquetado = github.mock.calls.find(({ arguments: [url] }) => String(url).endsWith('/labels'));
  assert.ok(etiquetado);
  assert.deepEqual(JSON.parse(String(etiquetado.arguments[1]?.body)), { labels: ['estado:analizada'] });
  assert.ok(logs.eventos().some((evento) => (
    JSON.stringify(evento) === JSON.stringify({ ticket_id: id, fase: 'primera_respuesta', resultado: 'completado' })
  )));
  logs.verificarPrivacidad();
});

test('una primera respuesta vacía en JSON se reintenta y la segunda respuesta útil completa el análisis', async (t) => {
  let intentos = 0;
  const { crearBorrador, solicitar, detalle, pendientes } = await escenario(t, {
    async ejecutarIA() {
      intentos++;
      return intentos === 1
        ? { response: JSON.stringify({ resumen: ' ', comprobaciones: [' '], datos_que_faltan: [] }) }
        : { response: JSON.stringify(datosRespuesta) };
    },
  });
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  assert.equal(intentos, 2);
  assert.equal((await detalle(id)).analisis_estado, 'completado');
});

for (const { caso, categoria, ejecutarIA } of [
  { caso: 'respuesta vacía', categoria: 'respuesta_vacia', async ejecutarIA() { return { response: ' ' }; } },
  { caso: 'solo un acuse genérico', categoria: 'sin_analisis_util', async ejecutarIA() {
    return { response: JSON.stringify({ resumen: 'Hemos recibido tu incidencia.', comprobaciones: [] }) };
  } },
  { caso: 'JSON inválido', categoria: 'json_invalido', async ejecutarIA() {
    return { response: `{ "${detallePrivado}": ${credencialPrivada} }` };
  } },
  { caso: 'timeout', categoria: 'timeout', async ejecutarIA(senal?: AbortSignal) {
    if (!senal) throw new Error('No se aplicó un límite de tiempo al proveedor');
    return new Promise((_, rechazar) => {
      senal.addEventListener('abort', () => rechazar(senal.reason), { once: true });
    });
  } },
  { caso: 'proveedor caído', categoria: 'proveedor_no_disponible', async ejecutarIA() {
    throw new Error(`503 Service unavailable: ${detallePrivado} ${credencialPrivada}`);
  } },
]) {
  test(`el análisis agotado por ${caso} conserva la incidencia enviada y explica el fallo`, async (t) => {
    const logs = capturarLogs(t);
    let intentos = 0;
    const { crearBorrador, solicitar, detalle, enviarWebhook, pendientes, github } = await escenario(t, {
      async ejecutarIA(senal) {
        intentos++;
        return ejecutarIA(senal);
      },
    });
    const id = await crearBorrador();
    if (categoria === 'timeout') {
      t.mock.method(AbortSignal, 'timeout', () => {
        const controlador = new AbortController();
        queueMicrotask(() => controlador.abort(new DOMException(`Tiempo agotado ${credencialPrivada}`, 'TimeoutError')));
        return controlador.signal;
      });
    }
    assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
    await Promise.all(pendientes);
    logs.verificarPrivacidad();
    const ticket = await detalle(id);
    assert.equal(intentos, 2);
    assert.equal(ticket.estado, 'enviada');
    assert.equal(ticket.analisis_estado, 'fallido');
    assert.equal(ticket.respuestas?.length, 1);
    assert.match(ticket.respuestas?.[0]?.texto ?? '', /Hemos recibido tu incidencia.*el asistente no ha podido analizarla/is);
    assert.ok(logs.eventos().some((evento) => (
      JSON.stringify(evento) === JSON.stringify({ ticket_id: id, fase: 'primera_respuesta', resultado: 'fallido', categoria })
    )));
    const comentario = github.mock.calls.filter(({ arguments: [url] }) => String(url).endsWith('/comments')).at(-1);
    assert.ok(comentario);
    const cuerpo = JSON.parse(String(comentario.arguments[1]?.body)).body as string;
    assert.match(cuerpo, /el asistente no ha podido analizarla/i);
    assert.equal((await enviarWebhook(cuerpo)).status, 200);
    const releido = await detalle(id);
    assert.equal(releido.estado, 'enviada');
    assert.equal(releido.respuestas?.length, 1);
    assert.equal(github.mock.calls.some(({ arguments: [url] }) => String(url).includes('/labels')), false);
  });
}

test('la app conserva el acuse aunque GitHub no acepte el comentario', async (t) => {
  const logs = capturarLogs(t);
  const { crearBorrador, solicitar, detalle, pendientes } = await escenario(t, {
    async ejecutarIA() { return { response: '' }; },
    rechazarComentario: true,
  });
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  const ticket = await detalle(id);
  assert.equal(ticket.analisis_estado, 'fallido');
  assert.match(ticket.respuestas?.[0]?.texto ?? '', /el asistente no ha podido analizarla/i);
  logs.verificarPrivacidad();
});

test('un comentario de seguimiento no convierte un primer análisis fallido en analizada', async (t) => {
  const { crearBorrador, solicitar, detalle, enviarWebhook, pendientes } = await escenario(t, {
    async ejecutarIA() { return { response: '' }; },
  });
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  const seguimiento = '¿Qué versión de la aplicación tienes instalada?';
  assert.equal((await enviarWebhook(`<!-- livestock:respuesta-agente -->\n${seguimiento}`)).status, 200);
  const ticket = await detalle(id);
  assert.equal(ticket.estado, 'enviada');
  assert.equal(ticket.analisis_estado, 'fallido');
  assert.ok(ticket.respuestas?.some(r => r.texto === seguimiento && r.autor === 'ia'));
});

test('el análisis terminado no hace retroceder un ticket atendido por el equipo', async (t) => {
  const respuestaIA = Promise.withResolvers<unknown>();
  t.after(() => respuestaIA.resolve({ response: JSON.stringify(datosRespuesta) }));
  const { crearBorrador, solicitar, detalle, pendientes, github, kv } = await escenario(t, {
    ejecutarIA: () => respuestaIA.promise,
  });
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  const ticketPendiente = await kv.get(`ticket:${id}`, 'json');
  const respuestaEquipo = { texto: 'Estamos comprobando el registro.', autor: 'equipo', fecha };
  await kv.put(`ticket:${id}`, JSON.stringify({
    ...ticketPendiente,
    estado: 'curso',
    respuestas: [respuestaEquipo],
  }));
  respuestaIA.resolve({ response: JSON.stringify(datosRespuesta) });
  await Promise.all(pendientes);
  const ticket = await detalle(id);
  assert.equal(ticket.estado, 'curso');
  assert.equal(ticket.analisis_estado, 'completado');
  assert.equal(ticket.respuestas?.length, 2);
  assert.deepEqual(ticket.respuestas?.[0], respuestaEquipo);
  assert.equal(github.mock.calls.some(({ arguments: [url] }) => String(url).includes('/labels')), false);
});

test('el límite temporal de una escritura de KV no deja el análisis de reserva pendiente', async (t) => {
  const { crearBorrador, solicitar, detalle, pendientes } = await escenario(t, {
    async ejecutarIA() { return { response: '' }; },
    fallosAnalisis: 1,
  });
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  const ticket = await detalle(id);
  assert.equal(ticket.estado, 'enviada');
  assert.equal(ticket.analisis_estado, 'fallido');
  assert.equal(ticket.respuestas?.length, 1);
});

test('el fallo de GitHub al crear el issue devuelve 503 sin registrar su cuerpo', async (t) => {
  const logs = capturarLogs(t);
  const { crearBorrador, solicitar } = await escenario(t, { rechazarIssue: true });
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 503);
  logs.verificarPrivacidad();
});

test('un webhook de etiqueta con una lectura anterior al análisis conserva la primera respuesta', async (t) => {
  const resultado = Promise.withResolvers<unknown>();
  t.after(() => resultado.resolve({ response: JSON.stringify(datosRespuesta) }));
  const { crearBorrador, solicitar, detalle, enviarEventoGitHub, kv, pendientes } = await escenario(t, {
    ejecutarIA: () => resultado.promise,
  });
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  const fotografia = await kv.get(`ticket:${id}`, 'json');
  resultado.resolve({ response: JSON.stringify(datosRespuesta) });
  await Promise.all(pendientes);
  assert.equal((await detalle(id)).analisis_estado, 'completado');

  const leer = kv.get;
  let lecturaObsoleta = true;
  t.mock.method(kv, 'get', async (clave: string | string[], tipo?: string) => {
    if (clave === `ticket:${id}` && lecturaObsoleta) {
      lecturaObsoleta = false;
      return structuredClone(fotografia);
    }
    return leer(clave, tipo);
  });
  const respuesta = await enviarEventoGitHub('issues', {
    action: 'labeled',
    issue: { number: 123, state: 'open', labels: [{ name: 'estado:analizada' }] },
    label: { name: 'estado:analizada' },
    sender: { type: 'Bot' },
  });
  assert.equal(respuesta.status, 200);
  const ticket = await detalle(id);
  assert.equal(ticket.estado, 'analizada');
  assert.equal(ticket.analisis_estado, 'completado');
  assert.equal(ticket.respuestas?.length, 1);
});

test('el eco de las etiquetas del alta no devuelve a enviada una incidencia ya analizada', async (t) => {
  const { crearBorrador, solicitar, detalle, enviarEventoGitHub, pendientes } = await escenario(t);
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  assert.equal((await detalle(id)).estado, 'analizada');
  // GitHub notifica una entrega por cada etiqueta puesta al crear el issue.
  const issue = { number: 123, state: 'open', labels: [{ name: 'estado:enviada' }, { name: 'severidad:baja' }] };
  for (const [action, etiqueta, sender] of [
    ['labeled', 'estado:enviada', 'Bot'], ['labeled', 'severidad:baja', 'Bot'], ['labeled', 'duplicada', 'User'],
    ['unlabeled', 'severidad:baja', 'User'], ['unlabeled', 'severidad:baja', 'Bot'],
  ]) {
    const eco = await enviarEventoGitHub('issues', {
      action, issue: { ...issue, updated_at: new Date(Date.now() + 5_000).toISOString() },
      label: { name: etiqueta }, sender: { type: sender },
    });
    assert.equal(eco.status, 200);
    assert.equal((await detalle(id)).estado, 'analizada', etiqueta);
    assert.equal((await (await solicitar('/tickets')).json()).tickets[0].estado, 'analizada', etiqueta);
  }
});

test('el detalle sirve la última ficha escrita y refleja la aceptación aunque KV vaya atrasado', async (t) => {
  const { crearBorrador, solicitar, detalle, enviarEventoGitHub, kv, pendientes } = await escenario(t);
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  const atrasada = await kv.get(`ticket:${id}`, 'json');
  assert.equal((await solicitar(`/tickets/${id}/responder`, { texto: 'Sigue fallando al exportar.' })).status, 200);
  await Promise.all(pendientes);

  const leer = kv.get;
  let confirmacionInvisible = false;
  let recienCreada = true;
  t.mock.method(kv, 'get', async (clave: string | string[], tipo?: string) => {
    if (clave === `ticket:${id}`) return recienCreada ? null : structuredClone(atrasada);
    if (confirmacionInvisible && Array.isArray(clave) && clave.some(k => k.startsWith('resolucion-confirmada:'))) {
      return new Map(clave.map(k => [k, null]));
    }
    return leer(clave, tipo);
  });
  for (recienCreada of [true, false]) {
    assert.ok((await detalle(id)).respuestas?.some(r => r.texto === 'Sigue fallando al exportar.'));
  }

  const cierre = new Date(Date.now() + 1_000).toISOString();
  assert.equal((await enviarEventoGitHub('issues', {
    action: 'closed', issue: { number: 123, state: 'closed', closed_at: cierre }, sender: { type: 'User' },
  })).status, 200);
  const aceptacion = await solicitar(`/tickets/${id}/confirmar`, {});
  assert.equal(aceptacion.status, 200);
  const { confirmada_at } = await aceptacion.json();
  confirmacionInvisible = true;
  assert.equal((await detalle(id)).confirmada_at, confirmada_at);
});

test('el detalle se sirve sin esperar a una operación en curso y sigue disponible sin coordinador', async (t) => {
  const { crearBorrador, solicitar, detalle, env, pendientes } = await escenario(t);
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  const liberar = Promise.withResolvers<void>();
  const fetchLocal = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (String(url).endsWith('/comments')) await liberar.promise;
    return fetchLocal(url, init);
  });
  const respuesta = solicitar(`/tickets/${id}/responder`, { texto: 'Mensaje con GitHub lento.' });
  assert.equal((await detalle(id)).ticket_id, id);
  liberar.resolve();
  assert.equal((await respuesta).status, 200);

  const coordinador = env.COORDINACION_TICKET;
  env.COORDINACION_TICKET = undefined;
  assert.equal((await detalle(id)).ticket_id, id);
  env.COORDINACION_TICKET = { idFromName: (x: string) => x, get: () => ({ fetch: async () => { throw new Error('sin objeto'); } }) } as unknown as DurableObjectNamespace;
  assert.equal((await detalle(id)).ticket_id, id);
  env.COORDINACION_TICKET = coordinador;
  assert.equal((await solicitar('/tickets/no-existe')).status, 404);
});

test('el equipo puede devolver un ticket a enviada y a analizada con un análisis completado', async (t) => {
  const { crearBorrador, solicitar, detalle, enviarEventoGitHub, pendientes } = await escenario(t);
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  assert.equal((await detalle(id)).estado, 'analizada');
  const evento = await enviarEventoGitHub('issues', {
    action: 'labeled',
    issue: { number: 123, state: 'open', labels: [{ name: 'estado:enviada' }] },
    label: { name: 'estado:enviada' },
    sender: { type: 'User' },
  });
  assert.equal(evento.status, 200);
  const ticket = await detalle(id);
  assert.equal(ticket.estado, 'enviada');
  assert.equal(ticket.analisis_estado, 'completado');
  assert.equal(ticket.respuestas?.length, 1);
  const vuelveAnalizada = await enviarEventoGitHub('issues', {
    action: 'labeled',
    issue: { number: 123, state: 'open', labels: [{ name: 'estado:enviada' }, { name: 'estado:analizada' }] },
    label: { name: 'estado:analizada' },
    sender: { type: 'User' },
  });
  assert.equal(vuelveAnalizada.status, 200);
  assert.equal((await detalle(id)).estado, 'analizada');
});

test('una lectura fallida del análisis completado da 503 sin anunciar un fallo del análisis', async (t) => {
  const logs = capturarLogs(t);
  const { crearBorrador, solicitar, detalle, kv, pendientes } = await escenario(t);
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  assert.equal((await detalle(id)).analisis_estado, 'completado');
  const futuro = Date.now() + 121_000;
  t.mock.method(Date, 'now', () => futuro);
  const leer = kv.get;
  let sinLectura = true;
  t.mock.method(kv, 'get', async (clave: string | string[], tipo?: string) => {
    const claves = typeof clave === 'string' ? [clave] : clave;
    if (sinLectura && claves.includes(`analisis:${id}`)) {
      throw new Error(`KV GET failed: 503 ${detallePrivado} ${credencialPrivada}`);
    }
    return leer(clave, tipo);
  });
  for (const ruta of [`/tickets/${id}`, '/tickets']) {
    const respuesta = await solicitar(ruta);
    assert.equal(respuesta.status, 503);
    const cuerpo = await respuesta.json();
    assert.equal(cuerpo.analisis_estado, undefined);
    assert.match(cuerpo.error, /temporalmente/i);
  }
  sinLectura = false;
  const recuperado = await detalle(id);
  assert.equal(recuperado.estado, 'analizada');
  assert.equal(recuperado.analisis_estado, 'completado');
  assert.equal(recuperado.respuestas?.length, 1);
  assert.equal(await kv.get(`analisis-reserva:${id}`), null);
  logs.verificarPrivacidad();
});

test('una escritura de análisis retrasada conserva el mensaje y el estado del equipo', async (t) => {
  const escrituraAlcanzada = Promise.withResolvers<void>();
  const permitirEscritura = Promise.withResolvers<void>();
  t.after(() => permitirEscritura.resolve());
  const { crearBorrador, solicitar, detalle, enviarWebhook, pendientes } = await escenario(t, {
    async antesDeGuardarAnalisis() {
      escrituraAlcanzada.resolve();
      await permitirEscritura.promise;
    },
  });
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await escrituraAlcanzada.promise;
  const comentario = 'El equipo está intentando reproducir el fallo.';
  assert.equal((await enviarWebhook(comentario, 'User')).status, 200);
  permitirEscritura.resolve();
  await Promise.all(pendientes);
  const ticket = await detalle(id);
  assert.equal(ticket.estado, 'revision');
  assert.equal(ticket.analisis_estado, 'completado');
  assert.equal(ticket.respuestas?.length, 2);
  assert.ok(ticket.respuestas?.some(respuesta => respuesta.autor === 'equipo' && respuesta.texto === comentario));
  assert.ok(ticket.respuestas?.some(respuesta => respuesta.autor === 'ia'));
});

test('dos rechazos consecutivos de KV permiten guardar el resultado en el tercer intento', async (t) => {
  const { crearBorrador, solicitar, detalle, pendientes } = await escenario(t, { fallosAnalisis: 2 });
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  const ticket = await detalle(id);
  assert.equal(ticket.analisis_estado, 'completado');
  assert.equal(ticket.respuestas?.length, 1);
});

test('agotadas tres escrituras del análisis se guarda un resultado fallido de reserva', async (t) => {
  const { crearBorrador, solicitar, detalle, pendientes, kv } = await escenario(t, { fallosAnalisis: 3 });
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  assert.equal(await kv.get(`analisis:${id}`), null);
  const reserva = await kv.get(`analisis-reserva:${id}`, 'json');
  assert.equal(reserva?.analisis_estado, 'fallido');
  assert.equal((await detalle(id)).analisis_estado, 'fallido');
  assert.equal((await detalle(id)).estado, 'enviada');

  // Si KV aceptó el resultado anterior y lo hizo visible después de la
  // reserva, el historial vuelve a mostrar ese resultado con una sola respuesta.
  await kv.put(`analisis:${id}`, JSON.stringify({
    analisis_estado: 'completado',
    respuesta: { fecha, autor: 'ia', texto: datosRespuesta.resumen },
  }));
  const ticket = await detalle(id);
  assert.equal(ticket.analisis_estado, 'completado');
  assert.equal(ticket.estado, 'analizada');
  assert.equal(ticket.respuestas?.length, 1);
  assert.equal(ticket.respuestas?.[0].texto, datosRespuesta.resumen);
});

test('una caída de escritura impide confirmar el resultado hasta recuperar KV y guardar la reserva', async (t) => {
  const logs = capturarLogs(t);
  let escrituraBloqueada = true;
  const { crearBorrador, solicitar, detalle, pendientes, kv } = await escenario(t, {
    async antesDeGuardarAnalisis() {
      if (escrituraBloqueada) {
        throw new Error(`KV PUT failed: 503 Service unavailable ${detallePrivado} ${credencialPrivada}`);
      }
    },
  });
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  assert.equal((await detalle(id)).analisis_estado, 'pendiente');
  const futuro = Date.now() + 121_000;
  t.mock.method(Date, 'now', () => futuro);
  assert.equal((await solicitar(`/tickets/${id}`)).status, 503);
  assert.equal((await solicitar('/tickets')).status, 503);
  escrituraBloqueada = false;
  const ticket = await detalle(id);
  assert.equal(ticket.estado, 'enviada');
  assert.equal(ticket.analisis_estado, 'fallido');
  assert.match(ticket.respuestas?.[0]?.texto ?? '', /resultado del análisis automático no está disponible/i);
  assert.equal((await kv.get(`analisis-reserva:${id}`, 'json'))?.analisis_estado, 'fallido');
  const listado = await (await solicitar('/tickets')).json();
  assert.equal(listado.tickets[0].respuestas, 1);
  assert.ok(logs.eventos().some((evento) => (
    JSON.stringify(evento) === JSON.stringify({
      ticket_id: id, fase: 'primera_respuesta', resultado: 'fallido', categoria: 'persistencia',
    })
  )));
  logs.verificarPrivacidad();
});

test('el resultado se guarda aunque la primera lectura del ticket todavía no lo vea', async (t) => {
  const logs = capturarLogs(t);
  const resultado = Promise.withResolvers<unknown>();
  t.after(() => resultado.resolve({ response: JSON.stringify(datosRespuesta) }));
  const { crearBorrador, solicitar, detalle, kv, pendientes } = await escenario(t, {
    ejecutarIA: () => resultado.promise,
  });
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  const leer = kv.get;
  let noVisible = true;
  t.mock.method(kv, 'get', async (clave: string | string[], tipo?: string) => {
    if (clave === `ticket:${id}` && noVisible) {
      noVisible = false;
      return null;
    }
    return leer(clave, tipo);
  });
  resultado.resolve({ response: JSON.stringify(datosRespuesta) });
  await Promise.all(pendientes);
  assert.equal((await detalle(id)).analisis_estado, 'completado');
  assert.ok(logs.eventos().some((evento) => (
    JSON.stringify(evento) === JSON.stringify({
      ticket_id: id, fase: 'primera_respuesta', resultado: 'sincronizacion_omitida', categoria: 'ticket_no_visible',
    })
  )));
});

for (const fallo of ['contador', 'borrador', 'indice'] as const) {
  test(`la confirmación recupera el mismo ticket y ejecuta el análisis si falla el ${fallo}`, async (t) => {
    const logs = capturarLogs(t);
    const { crearBorrador, solicitar, detalle, pendientes, github } = await escenario(t, {
      fallarConfirmacion: fallo, maximoTickets: '1',
    });
    const id = await crearBorrador();
    const confirmacion = await solicitar('/tickets/confirm', { ticket_id: id });
    assert.equal(confirmacion.status, 200);
    const creado = await confirmacion.json();
    assert.equal(creado.ticket_id, id);
    const reintento = await solicitar('/tickets/confirm', { ticket_id: id });
    assert.equal(reintento.status, 200);
    assert.equal((await reintento.json()).ticket_id, id);
    await Promise.all(pendientes);
    const ticket = await detalle(id);
    assert.equal(ticket.analisis_estado, 'completado');
    assert.equal(ticket.respuestas?.length, 1);
    assert.equal(github.mock.calls.filter(({ arguments: [url] }) => String(url).endsWith('/issues')).length, 1);
    const listado = await (await solicitar('/tickets')).json();
    assert.equal(listado.tickets[0].ticket_id, id);
    logs.verificarPrivacidad();
  });
}

for (const indice of ['issue', 'tickets-usuario'] as const) {
  test(`la falta persistente del índice ${indice} devuelve 503 y conserva el borrador para reintentar`, async (t) => {
    const logs = capturarLogs(t);
    const { crearBorrador, solicitar, detalle, pendientes, github, kv, enviarWebhook } = await escenario(t, {
      maximoTickets: '1',
    });
    const id = await crearBorrador();
    const guardar = kv.put;
    let indiceBloqueado = true;
    t.mock.method(kv, 'put', async (clave: string, valor: string) => {
      const esIndice = clave.startsWith(`${indice}:`) ||
        (indice === 'tickets-usuario' && clave.startsWith('ticket-usuario:'));
      if (indiceBloqueado && esIndice) throw new Error('KV PUT failed: 503');
      return guardar(clave, valor);
    });
    const confirmacion = await solicitar('/tickets/confirm', { ticket_id: id });
    assert.equal(confirmacion.status, 503);
    assert.equal((await confirmacion.json()).codigo, 'CONFIRMACION_PENDIENTE');
    assert.ok(await kv.get(`borrador:${id}`, 'json'));
    assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 503);
    await Promise.all(pendientes);
    assert.equal((await detalle(id)).analisis_estado, 'completado');
    indiceBloqueado = false;
    const reintento = await solicitar('/tickets/confirm', { ticket_id: id });
    assert.equal(reintento.status, 200);
    assert.equal((await reintento.json()).ticket_id, id);
    assert.equal(await kv.get(`borrador:${id}`), null);
    assert.equal(github.mock.calls.filter(({ arguments: [url] }) => String(url).endsWith('/issues')).length, 1);
    const listado = await (await solicitar('/tickets')).json();
    assert.equal(listado.tickets[0].ticket_id, id);
    assert.equal((await enviarWebhook('Mensaje del equipo tras reintentar.', 'User')).status, 200);
    assert.equal((await detalle(id)).respuestas?.length, 2);
    logs.verificarPrivacidad();
  });
}

test('la primera escritura transitoria de la ficha conserva un solo issue creado', async (t) => {
  const logs = capturarLogs(t);
  const { crearBorrador, solicitar, detalle, pendientes, github, kv } = await escenario(t);
  const id = await crearBorrador();
  const guardar = kv.put;
  let rechazarPrimera = true;
  t.mock.method(kv, 'put', async (clave: string, valor: string) => {
    if (clave === `ticket:${id}` && rechazarPrimera) {
      rechazarPrimera = false;
      throw new Error('KV PUT failed: 503');
    }
    return guardar(clave, valor);
  });
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  assert.equal((await detalle(id)).analisis_estado, 'completado');
  assert.equal(github.mock.calls.filter(({ arguments: [url] }) => String(url).endsWith('/issues')).length, 1);
  logs.verificarPrivacidad();
});

test('la etiqueta humana analizada se aplica cuando el resultado antes invisible se propaga', async (t) => {
  const { crearBorrador, solicitar, detalle, enviarEventoGitHub, kv, pendientes } = await escenario(t);
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  assert.equal((await detalle(id)).estado, 'analizada');

  const etiquetar = (estado: string) => enviarEventoGitHub('issues', {
    action: 'labeled',
    issue: { number: 123, state: 'open', labels: [{ name: `estado:${estado}` }] },
    label: { name: `estado:${estado}` },
    sender: { type: 'User' },
  });
  assert.equal((await etiquetar('enviada')).status, 200);
  assert.equal((await detalle(id)).estado, 'enviada');

  const leer = kv.get;
  let resultadoInvisible = true;
  t.mock.method(kv, 'get', async (clave: string | string[], tipo?: string) => (
    resultadoInvisible && clave === `analisis:${id}` ? null : leer(clave, tipo)
  ));
  assert.equal((await etiquetar('analizada')).status, 200);
  assert.equal((await detalle(id)).estado, 'enviada');
  resultadoInvisible = false;
  const ticket = await detalle(id);
  assert.equal(ticket.estado, 'analizada');
  assert.equal(ticket.analisis_estado, 'completado');
  assert.equal(ticket.respuestas?.length, 1);
});

test('una etiqueta humana analizada tardía no deshace revisión, curso ni resolución', async (t) => {
  const { crearBorrador, solicitar, detalle, enviarEventoGitHub, pendientes } = await escenario(t);
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);

  for (const estado of ['revision', 'curso', 'resuelta']) {
    assert.equal((await enviarEventoGitHub('issues', {
      action: 'labeled',
      issue: { number: 123, state: 'open', labels: [{ name: `estado:${estado}` }] },
      label: { name: `estado:${estado}` },
      sender: { type: 'User' },
    })).status, 200);
    const actual = await detalle(id);
    assert.equal(actual.estado, estado);
    assert.equal((await enviarEventoGitHub('issues', {
      action: 'labeled',
      issue: { number: 123, state: 'open', labels: [{ name: 'estado:analizada' }] },
      label: { name: 'estado:analizada' },
      sender: { type: 'User' },
    })).status, 200);
    const posterior = await detalle(id);
    assert.equal(posterior.estado, estado);
    assert.equal(posterior.cerrada_at, actual.cerrada_at);
    assert.equal(posterior.respuestas?.length, 1);
  }
});

test('dos confirmaciones simultáneas conservan los dos tickets y las entradas del índice legado', async (t) => {
  const { crearBorrador, solicitar, kv, pendientes } = await escenario(t);
  const legada = {
    ...registroLegado('legado'),
    created_at: new Date(Date.now() - 60_000).toISOString(),
  };
  const indiceLegado = `tickets-usuario:${userId}`;
  await kv.put(`ticket:${legada.ticket_id}`, JSON.stringify(legada));
  await kv.put(indiceLegado, JSON.stringify([legada.ticket_id]));
  const ids = [await crearBorrador(), await crearBorrador()];

  // Fuerza que dos lecturas del índice antiguo vean la misma instantánea.
  const releer = kv.get;
  const ambasLecturas = Promise.withResolvers<void>();
  t.after(() => ambasLecturas.resolve());
  let confirmando = true;
  let lecturas = 0;
  t.mock.method(kv, 'get', async (clave: string | string[], tipo?: string) => {
    const valor = await releer(clave, tipo);
    if (confirmando && clave === indiceLegado && tipo === 'json') {
      if (++lecturas === 2) ambasLecturas.resolve();
      await ambasLecturas.promise;
    }
    return valor;
  });
  const confirmaciones = await Promise.all(ids.map(ticket_id => solicitar('/tickets/confirm', { ticket_id })));
  confirmando = false;
  assert.deepEqual(confirmaciones.map(respuesta => respuesta.status), [200, 200]);
  await Promise.all(pendientes);
  const respuesta = await solicitar('/tickets');
  assert.equal(respuesta.status, 200);
  const { tickets } = await respuesta.json();
  assert.deepEqual(tickets.map((ticket: Ticket) => ticket.ticket_id).sort(), [...ids, legada.ticket_id].sort());
  assert.equal(tickets.at(-1).ticket_id, legada.ticket_id);

  // Una entrada existente en las dos versiones del índice se muestra una vez.
  await kv.put(indiceLegado, JSON.stringify([...ids.slice(0, 1), legada.ticket_id]));
  const listar = kv.list;
  t.mock.method(kv, 'list', (opciones: Parameters<typeof listar>[0]) => listar({ ...opciones, limit: 1 }));
  const listadoMigrado = await (await solicitar('/tickets')).json();
  assert.equal(listadoMigrado.tickets.length, 3);
});

test('el reintento recupera el issue si se guardó la confirmación y no la ficha', async (t) => {
  const logs = capturarLogs(t);
  const { crearBorrador, solicitar, detalle, pendientes, github, kv } = await escenario(t);
  const id = await crearBorrador();
  const guardar = kv.put;
  let fichaBloqueada = true;
  t.mock.method(kv, 'put', async (clave: string, valor: string) => {
    if (clave === `ticket:${id}` && fichaBloqueada) throw new Error('KV PUT failed: 503');
    return guardar(clave, valor);
  });
  const titulo = 'Edición confirmada al crear el issue';
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id, titulo })).status, 503);
  fichaBloqueada = false;
  const reintento = await solicitar('/tickets/confirm', { ticket_id: id, titulo: 'Otra edición posterior' });
  assert.equal(reintento.status, 200);
  assert.equal((await reintento.json()).titulo, titulo);
  await Promise.all(pendientes);
  assert.equal((await detalle(id)).analisis_estado, 'completado');
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  assert.equal(pendientes.length, 1);
  const dia = new Date().toISOString().slice(0, 10);
  assert.equal(await kv.get(`ratelimit:${userId}:${dia}`), '1');
  assert.equal(github.mock.calls.filter(({ arguments: [url] }) => String(url).endsWith('/issues')).length, 1);
  logs.verificarPrivacidad();
});

function datosEtiquetaHumana(estado: string, updated_at?: string) {
  return {
    action: 'labeled',
    issue: { number: 123, state: 'open', updated_at, labels: [{ name: `estado:${estado}` }] },
    label: { name: `estado:${estado}` },
    sender: { type: 'User' },
  };
}

test('una etiqueta analizada con ficha obsoleta no borra la respuesta del equipo ni la revisión', async (t) => {
  const { crearBorrador, solicitar, detalle, enviarEventoGitHub, enviarWebhook, kv, pendientes } = await escenario(t);
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  const ficha = `ticket:${id}`;
  assert.equal((await enviarEventoGitHub('issues', datosEtiquetaHumana('enviada', '2026-11-21T10:00:00Z'))).status, 200);
  const fotoAnterior = await kv.get(ficha, 'json');

  const mensaje = 'El equipo está revisando el registro con los datos aportados.';
  assert.equal((await enviarWebhook(mensaje, 'User')).status, 200);
  const fichaConRespuesta = await kv.get(ficha, 'json');
  assert.equal(fichaConRespuesta.estado, 'revision');
  const leer = kv.get;
  let replicaObsoleta = true;
  t.mock.method(kv, 'get', async (clave: string | string[], tipo?: string) => {
    if (replicaObsoleta) {
      if (clave === ficha) return structuredClone(fotoAnterior);
      if (clave === `analisis:${id}`) return null;
    }
    return leer(clave, tipo);
  });
  assert.equal((await enviarEventoGitHub('issues', datosEtiquetaHumana('analizada', '2026-11-21T10:00:01Z'))).status, 200);
  replicaObsoleta = false;

  const ticket = await detalle(id);
  assert.equal(ticket.estado, 'revision');
  assert.deepEqual(await kv.get(ficha, 'json'), fichaConRespuesta);
  assert.equal(ticket.analisis_estado, 'completado');
  assert.equal(ticket.respuestas?.length, 2);
  assert.ok(ticket.respuestas?.some(respuesta => respuesta.autor === 'equipo' && respuesta.texto === mensaje));
});

test('una etiqueta analizada persiste aunque la réplica aún no lea la enviada manual', async (t) => {
  const { crearBorrador, solicitar, detalle, enviarEventoGitHub, kv, pendientes } = await escenario(t);
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  const ficha = `ticket:${id}`;
  const fotoAnterior = await kv.get(ficha, 'json');
  assert.equal((await enviarEventoGitHub('issues', datosEtiquetaHumana('enviada', '2026-11-21T10:00:00Z'))).status, 200);
  assert.equal((await detalle(id)).estado, 'enviada');
  assert.equal((await solicitar(`/tickets/${id}/responder`, { texto: 'Más datos de la incidencia.' })).status, 200);

  const leer = kv.get;
  let replicaObsoleta = true;
  t.mock.method(kv, 'get', async (clave: string | string[], tipo?: string) => {
    if (replicaObsoleta) {
      if (clave === ficha) return structuredClone(fotoAnterior);
      if (clave === `analisis:${id}`) return null;
    }
    return leer(clave, tipo);
  });
  assert.equal((await enviarEventoGitHub('issues', datosEtiquetaHumana('analizada', '2026-11-21T10:00:01Z'))).status, 200);
  replicaObsoleta = false;

  const ticket = await detalle(id);
  assert.equal(ticket.estado, 'analizada');
  assert.equal(ticket.analisis_estado, 'completado');
  assert.equal(ticket.respuestas?.length, 2);
  assert.ok(ticket.respuestas?.some(respuesta => respuesta.autor === 'usuario'));
  const listado = await (await solicitar('/tickets')).json();
  assert.equal(listado.tickets[0].estado, 'analizada');
});

test('una entrega antigua o repetida no tapa la etiqueta humana más reciente', async (t) => {
  const { crearBorrador, solicitar, detalle, enviarEventoGitHub, kv, valores, pendientes } = await escenario(t);
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  const ficha = `ticket:${id}`;
  const anterior = datosEtiquetaHumana('enviada', '2026-11-21T10:00:00Z');
  const posterior = datosEtiquetaHumana('analizada', '2026-11-21T10:00:01Z');
  const base = await kv.get(ficha, 'json');
  const entregaAnterior = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const entregaPosterior = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
  assert.equal((await enviarEventoGitHub('issues', posterior, entregaPosterior)).status, 200);
  assert.equal((await enviarEventoGitHub('issues', anterior, entregaAnterior)).status, 200);
  assert.equal((await detalle(id)).estado, 'analizada');
  assert.equal((await enviarEventoGitHub('issues', posterior, entregaPosterior)).status, 200);
  assert.deepEqual(await kv.get(ficha, 'json'), base);
  assert.equal((await detalle(id)).estado, 'analizada');
  assert.equal([...valores.keys()].filter(clave => clave.startsWith('estado-inicial:')).length, 2);

  const otroId = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: otroId })).status, 200);
  await Promise.all(pendientes);
  const otraEtiqueta = datosEtiquetaHumana('enviada', '2026-11-21T10:00:00Z');
  otraEtiqueta.issue.number = 124;
  assert.equal((await enviarEventoGitHub('issues', otraEtiqueta, entregaAnterior)).status, 200);
  const listar = t.mock.method(kv, 'list');
  const { tickets } = await (await solicitar('/tickets')).json();
  assert.deepEqual(new Map(tickets.map((ticket: Ticket) => [ticket.ticket_id, ticket.estado])),
    new Map([[id, 'analizada'], [otroId, 'enviada']]));
  assert.equal(listar.mock.calls.filter(({ arguments: [opciones] }) =>
    opciones?.prefix?.startsWith('estado-inicial:')).length, 1);
});

test('una enviada humana posterior vuelve desde revisión o curso y respeta las decisiones más recientes', async (t) => {
  const { crearBorrador, solicitar, detalle, enviarEventoGitHub, kv, pendientes } = await escenario(t);
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  const ficha = `ticket:${id}`;
  const desde = Date.parse('2026-11-21T10:00:00Z');
  const fechaEvento = (desplazamiento: number) => new Date(desde + desplazamiento * 1_000).toISOString();
  async function etiquetar(estado: string, desplazamiento: number, etiquetaPrevia?: string) {
    const datos = datosEtiquetaHumana(estado, fechaEvento(desplazamiento));
    if (etiquetaPrevia) datos.issue.labels.unshift({ name: `estado:${etiquetaPrevia}` });
    assert.equal((await enviarEventoGitHub('issues', datos)).status, 200);
  }

  const mensaje = 'El equipo ha comprobado el caso.';
  const revision = await enviarEventoGitHub('issue_comment', {
    action: 'created',
    issue: { number: 123, state: 'open', updated_at: fechaEvento(1), labels: [{ name: 'estado:enviada' }] },
    comment: { user: { type: 'User' }, body: mensaje },
  });
  assert.equal(revision.status, 200);
  const fichaConRevision = await kv.get(ficha, 'json');
  await etiquetar('enviada', 0);
  assert.equal((await detalle(id)).estado, 'revision');
  await etiquetar('enviada', 2);
  assert.equal((await detalle(id)).estado, 'enviada');
  assert.deepEqual(await kv.get(ficha, 'json'), fichaConRevision);

  await etiquetar('revision', 3, 'enviada');
  assert.equal((await detalle(id)).estado, 'revision');
  await etiquetar('curso', 4, 'revision');
  await etiquetar('enviada', 4);
  assert.equal((await detalle(id)).estado, 'curso');
  await etiquetar('enviada', 5);
  assert.equal((await detalle(id)).estado, 'enviada');
  const listado = await (await solicitar('/tickets')).json();
  assert.equal(listado.tickets[0].estado, 'enviada');
  assert.ok((await detalle(id)).respuestas?.some(respuesta => respuesta.autor === 'equipo' && respuesta.texto === mensaje));

  await etiquetar('resuelta', 6);
  const cerrada = (await detalle(id)).cerrada_at;
  await etiquetar('enviada', 7);
  const resuelta = await detalle(id);
  assert.equal(resuelta.estado, 'resuelta');
  assert.ok(cerrada);
  assert.equal(resuelta.cerrada_at, cerrada);
});

test('un empate de hora conserva el análisis útil aunque el ID menor sea de enviada', async (t) => {
  const { crearBorrador, solicitar, detalle, enviarEventoGitHub, pendientes } = await escenario(t);
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  const mismaHora = '2026-11-21T10:00:00Z';
  assert.equal((await enviarEventoGitHub('issues', datosEtiquetaHumana('enviada', mismaHora),
    'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa')).status, 200);
  assert.equal((await enviarEventoGitHub('issues', datosEtiquetaHumana('analizada', mismaHora),
    'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb')).status, 200);
  assert.equal((await detalle(id)).estado, 'analizada');
  const { tickets } = await (await solicitar('/tickets')).json();
  assert.equal(tickets[0].estado, 'analizada');
});

test('un reenvío sin fecha conserva su clave y no desplaza una decisión fechada', async (t) => {
  const { crearBorrador, solicitar, detalle, enviarEventoGitHub, valores, pendientes } = await escenario(t);
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  let reloj = Date.now();
  t.mock.method(Date, 'now', () => reloj);
  const enviada = datosEtiquetaHumana('enviada');
  const entrega = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  assert.equal((await enviarEventoGitHub('issues', enviada, entrega)).status, 200);
  assert.equal((await detalle(id)).estado, 'enviada');
  assert.equal((await enviarEventoGitHub('issues', datosEtiquetaHumana('analizada',
    new Date(reloj + 1_000).toISOString()))).status, 200);
  assert.equal((await detalle(id)).estado, 'analizada');
  reloj += 2_000;
  assert.equal((await enviarEventoGitHub('issues', enviada, entrega)).status, 200);
  assert.equal((await detalle(id)).estado, 'analizada');
  assert.equal([...valores.keys()].filter(clave => clave.startsWith('estado-inicial:')).length, 2);
});

test('reafirmar revisión desde una réplica obsoleta conserva el mensaje concurrente', async (t) => {
  const { crearBorrador, solicitar, detalle, enviarEventoGitHub, kv, pendientes } = await escenario(t);
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  const ficha = `ticket:${id}`;
  assert.equal((await enviarEventoGitHub('issues', datosEtiquetaHumana('revision', '2026-11-21T10:00:01Z'))).status, 200);
  assert.equal((await detalle(id)).estado, 'revision');
  const fotoAnterior = await kv.get(ficha, 'json');
  const mensaje = 'Datos aportados mientras se revisaba.';
  assert.equal((await solicitar(`/tickets/${id}/responder`, { texto: mensaje })).status, 200);
  const fichaConRespuesta = await kv.get(ficha, 'json');
  const leer = kv.get;
  let replicaObsoleta = true;
  t.mock.method(kv, 'get', async (clave: string | string[], tipo?: string) =>
    replicaObsoleta && clave === ficha ? structuredClone(fotoAnterior) : leer(clave, tipo));

  assert.equal((await enviarEventoGitHub('issues', datosEtiquetaHumana('revision', '2026-11-21T10:00:03Z'))).status, 200);
  replicaObsoleta = false;
  assert.deepEqual(await kv.get(ficha, 'json'), fichaConRespuesta);
  const ticket = await detalle(id);
  assert.equal(ticket.estado, 'revision');
  assert.ok(ticket.respuestas?.some(respuesta => respuesta.autor === 'usuario' && respuesta.texto === mensaje));
});

test('la secuencia revisión, enviada y analizada aplica el análisis ya completado', async (t) => {
  const { crearBorrador, solicitar, detalle, enviarEventoGitHub, pendientes } = await escenario(t);
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  const secuencia = [
    datosEtiquetaHumana('revision', '2026-11-21T10:00:01Z'),
    datosEtiquetaHumana('enviada', '2026-11-21T10:00:02Z'),
    datosEtiquetaHumana('analizada', '2026-11-21T10:00:03Z'),
  ];
  for (const datos of secuencia) {
    assert.equal((await enviarEventoGitHub('issues', datos)).status, 200);
    assert.equal((await detalle(id)).estado, datos.label.name.slice('estado:'.length));
    if (datos.label.name === 'estado:enviada') {
      const eco = datosEtiquetaHumana('analizada', '2026-11-21T10:00:04Z');
      eco.sender.type = 'Bot';
      assert.equal((await enviarEventoGitHub('issues', eco)).status, 200);
      assert.equal((await detalle(id)).estado, 'enviada');
    }
  }
  const { tickets } = await (await solicitar('/tickets')).json();
  assert.equal(tickets[0].estado, 'analizada');
  assert.equal(tickets[0].respuestas, 1);
});

test('las etiquetas avanzadas concurrentes conservan la conversación y el cierre ante entregas tardías', async (t) => {
  const { crearBorrador, solicitar, detalle, enviarEventoGitHub, kv, pendientes } = await escenario(t);
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  const ficha = `ticket:${id}`;
  const fotoAnterior = await kv.get(ficha, 'json');
  const mensaje = 'Respuesta del usuario antes de recibir las etiquetas.';
  assert.equal((await solicitar(`/tickets/${id}/responder`, { texto: mensaje })).status, 200);
  const fichaConRespuesta = await kv.get(ficha, 'json');
  const leer = kv.get;
  let replicaObsoleta = false;
  t.mock.method(kv, 'get', async (clave: string | string[], tipo?: string) =>
    replicaObsoleta && clave === ficha ? structuredClone(fotoAnterior) : leer(clave, tipo));

  const estados = ['revision', 'curso', 'resuelta'];
  for (const [i, estado] of estados.entries()) {
    replicaObsoleta = true;
    const datos = datosEtiquetaHumana(estado, `2026-11-21T10:00:0${i + 1}Z`);
    assert.equal((await enviarEventoGitHub('issues', datos)).status, 200);
    replicaObsoleta = false;
    assert.equal((await detalle(id)).estado, estado);
    assert.deepEqual(await kv.get(ficha, 'json'), fichaConRespuesta);
  }
  const cerrada = (await detalle(id)).cerrada_at;
  assert.ok(cerrada);
  for (const [estado, fechaEvento] of [
    ['revision', '2026-11-21T10:00:01Z'],
    ['curso', '2026-11-21T10:00:03Z'],
    ['revision', undefined],
  ] as const) {
    assert.equal((await enviarEventoGitHub('issues', datosEtiquetaHumana(estado, fechaEvento))).status, 200);
  }
  const ticket = await detalle(id);
  assert.equal(ticket.estado, 'resuelta');
  assert.equal(ticket.cerrada_at, cerrada);
  assert.ok(ticket.respuestas?.some(respuesta => respuesta.autor === 'usuario' && respuesta.texto === mensaje));
  assert.equal((await solicitar(`/tickets/${id}/confirmar`, {})).status, 200);
  const confirmada = await detalle(id);
  assert.ok(confirmada.confirmada_at);
  assert.equal(confirmada.cerrada_at, cerrada);

  const reabierta = await solicitar(`/tickets/${id}/responder`, { texto: 'El problema sigue ocurriendo.' });
  assert.equal(reabierta.status, 409);
  const trasReintentar = await detalle(id);
  assert.equal(trasReintentar.estado, 'resuelta');
  assert.equal(trasReintentar.cerrada_at, cerrada);
  assert.equal(trasReintentar.confirmada_at, confirmada.confirmada_at);
  assert.equal(trasReintentar.respuestas?.length, 2);
});

test('una revisión sin fecha o reenviada no desplaza enviada fechada', async (t) => {
  const { crearBorrador, solicitar, detalle, enviarEventoGitHub, pendientes } = await escenario(t);
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  assert.equal((await enviarEventoGitHub('issues', datosEtiquetaHumana('revision', '2026-11-21T10:00:01Z'))).status, 200);
  assert.equal((await enviarEventoGitHub('issues', datosEtiquetaHumana('enviada', '2026-11-21T10:00:02Z'))).status, 200);
  const sinFecha = datosEtiquetaHumana('revision');
  const entrega = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  assert.equal((await enviarEventoGitHub('issues', sinFecha, entrega)).status, 200);
  assert.equal((await detalle(id)).estado, 'enviada');
  assert.equal((await enviarEventoGitHub('issues', sinFecha, entrega)).status, 200);
  assert.equal((await detalle(id)).estado, 'enviada');
});

const cierreHistorico = '2026-11-21T10:15:02.000Z';

async function prepararCierreHistorico(
  { kv, enviarEventoGitHub }: Awaited<ReturnType<typeof escenario>>, estado: 'revision' | 'curso',
) {
  const id = `historico-${estado}`;
  const ficha = `ticket:${id}`;
  const historico = {
    ...registroLegado(id),
    estado,
    github_issue_number: 123,
    updated_at: '2026-11-21T10:15:01.000Z',
  };
  assert.equal(Object.hasOwn(historico, 'estado_desde'), false);
  await kv.put(ficha, JSON.stringify(historico));
  await kv.put('issue:123', id);
  await kv.put(`tickets-usuario:${userId}`, JSON.stringify([id]));
  assert.equal((await enviarEventoGitHub('issues', {
    action: 'closed',
    issue: {
      number: 123, state: 'closed', closed_at: cierreHistorico, updated_at: cierreHistorico, labels: [],
    },
  })).status, 200);
  return { id, ficha, historico };
}

function comentarioEnCierre(texto: string, fechaCierre?: string) {
  return {
    action: 'created',
    issue: {
      number: 123, state: 'closed', closed_at: fechaCierre, updated_at: '2026-11-21T10:15:03.000Z', labels: [],
    },
    comment: { user: { type: 'User' }, body: texto, created_at: '2026-11-21T10:15:03.000Z' },
  };
}

for (const estado of ['revision', 'curso'] as const) {
  test(`confirmar un cierre histórico desde ${estado} conserva el estado y la fecha original`, async (t) => {
    const recursos = await escenario(t);
    const { solicitar, detalle, kv, github, enviarEventoGitHub } = recursos;
    const { id, ficha, historico } = await prepararCierreHistorico(recursos, estado);
    assert.equal((await detalle(id)).estado, 'resuelta');
    assert.equal((await detalle(id)).cerrada_at, cierreHistorico);
    const respuesta = await solicitar(`/tickets/${id}/confirmar`, {});
    assert.equal(respuesta.status, 200);
    const confirmacion = (await respuesta.json()).confirmada_at;
    assert.ok(confirmacion);
    const confirmada = await detalle(id);
    assert.equal(confirmada.estado, 'resuelta');
    assert.equal(confirmada.cerrada_at, cierreHistorico);
    assert.equal(confirmada.confirmada_at, confirmacion);
    assert.deepEqual(await kv.get(ficha, 'json'), historico);
    const publicaciones = github.mock.callCount();
    const reintento = await solicitar(`/tickets/${id}/confirmar`, {});
    assert.equal(reintento.status, 200);
    assert.equal((await reintento.json()).confirmada_at, confirmacion);
    assert.equal(github.mock.callCount(), publicaciones);
    const { tickets } = await (await solicitar('/tickets')).json();
    assert.equal(tickets[0].estado, 'resuelta');
    assert.equal(tickets[0].cerrada_at, cierreHistorico);

    const reapertura = new Date(Date.now() + 500).toISOString();
    assert.equal((await enviarEventoGitHub('issues', {
      action: 'reopened', issue: { number: 123, state: 'open', updated_at: reapertura, labels: [] },
    })).status, 200);
    assert.equal((await detalle(id)).estado, 'curso');
    const nuevoCierre = new Date(Date.now() + 1_000).toISOString();
    assert.equal((await enviarEventoGitHub('issues', {
      action: 'closed',
      issue: { number: 123, state: 'closed', closed_at: nuevoCierre, updated_at: nuevoCierre, labels: [] },
    })).status, 200);
    const resueltaOtraVez = await detalle(id);
    assert.equal(resueltaOtraVez.estado, 'resuelta');
    assert.equal(resueltaOtraVez.cerrada_at, nuevoCierre);
    assert.equal(resueltaOtraVez.confirmada_at, null);
  });
}

test('los comentarios tardíos del equipo respetan la fecha de cierre histórica', async (t) => {
  const recursos = await escenario(t);
  const { detalle, enviarEventoGitHub } = recursos;
  const { id } = await prepararCierreHistorico(recursos, 'revision');
  for (const [mensaje, fechaCierre] of [
    ['Nota posterior con fecha de cierre.', cierreHistorico],
    ['Nota posterior sin fecha de cierre.', undefined],
  ] as const) {
    const evento = await enviarEventoGitHub('issue_comment', comentarioEnCierre(mensaje, fechaCierre));
    assert.equal(evento.status, 200);
    const ticket = await detalle(id);
    assert.equal(ticket.estado, 'resuelta');
    assert.equal(ticket.cerrada_at, cierreHistorico);
    assert.ok(ticket.respuestas?.some(r => r.autor === 'equipo' && r.texto === mensaje && r.cierre));
  }
});

test('confirmar un cierre histórico desde una réplica obsoleta conserva el mensaje humano concurrente', async (t) => {
  const recursos = await escenario(t);
  const { solicitar, detalle, kv, enviarEventoGitHub } = recursos;
  const { id, ficha, historico } = await prepararCierreHistorico(recursos, 'curso');
  const mensaje = 'Nota del equipo mientras el usuario confirma el cierre.';
  const leer = kv.get;
  let replicaObsoleta = false;
  t.mock.method(kv, 'get', async (clave: string | string[], tipo?: string) =>
    replicaObsoleta && clave === ficha ? structuredClone(historico) : leer(clave, tipo));
  const github = globalThis.fetch;
  let fichaConRespuesta: unknown;
  let entregaConcurrente: Promise<Response> | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string, opciones: RequestInit) => {
    if (String(url).endsWith('/comments') && String(opciones.body).includes('Confirmo que la solucion funciona.')) {
      entregaConcurrente = enviarEventoGitHub('issue_comment', comentarioEnCierre(mensaje, cierreHistorico));
      replicaObsoleta = true;
    }
    return github(url, opciones);
  });

  const respuesta = await solicitar(`/tickets/${id}/confirmar`, {});
  replicaObsoleta = false;
  assert.equal((await entregaConcurrente)?.status, 200);
  fichaConRespuesta = await leer(ficha, 'json');
  assert.ok(fichaConRespuesta);
  assert.equal(respuesta.status, 200);
  assert.deepEqual(await kv.get(ficha, 'json'), fichaConRespuesta);
  assert.ok((await respuesta.json()).confirmada_at);
  const confirmada = await detalle(id);
  assert.equal(confirmada.estado, 'resuelta');
  assert.equal(confirmada.cerrada_at, cierreHistorico);
  assert.ok(confirmada.confirmada_at);
  assert.ok(confirmada.respuestas?.some(r => r.autor === 'equipo' && r.texto === mensaje));
});

test('la confirmación provisional se conserva al llegar la fecha de cierre y no pasa a un cierre tras reabrir', async (t) => {
  const { crearBorrador, solicitar, detalle, enviarEventoGitHub, github, kv, pendientes } = await escenario(t);
  const id = await crearBorrador();
  assert.equal((await solicitar('/tickets/confirm', { ticket_id: id })).status, 200);
  await Promise.all(pendientes);
  const mensaje = 'Información aportada antes del cierre.';
  assert.equal((await solicitar(`/tickets/${id}/responder`, { texto: mensaje })).status, 200);
  await Promise.all(pendientes);
  const ficha = await kv.get(`ticket:${id}`, 'json');

  assert.equal((await enviarEventoGitHub('issues', datosEtiquetaHumana('resuelta'))).status, 200);
  assert.equal((await detalle(id)).estado, 'resuelta');
  assert.equal((await detalle(id)).cerrada_at, null);
  const confirmar = () => solicitar(`/tickets/${id}/confirmar`, {});
  const primera = await confirmar();
  assert.equal(primera.status, 200);
  const confirmacion = (await primera.json()).confirmada_at;
  assert.ok(confirmacion);
  const confirmadaDesde = Date.parse(confirmacion);
  const fecha = (segundos: number) => new Date(confirmadaDesde + segundos * 1_000).toISOString();
  const entregarCierre = (cerrada: string) => enviarEventoGitHub('issues', {
    action: 'closed',
    issue: { number: 123, state: 'closed', closed_at: cerrada, updated_at: cerrada, labels: [] },
  });

  assert.equal((await entregarCierre(fecha(1))).status, 200);
  const conFecha = await detalle(id);
  assert.equal(conFecha.estado, 'resuelta');
  assert.equal(conFecha.cerrada_at, fecha(1));
  assert.equal(conFecha.confirmada_at, confirmacion);
  assert.ok(conFecha.respuestas?.some(r => r.autor === 'usuario' && r.texto === mensaje));
  assert.deepEqual(await kv.get(`ticket:${id}`, 'json'), ficha);
  const publicaciones = github.mock.callCount();
  const repetida = await confirmar();
  assert.equal(repetida.status, 200);
  assert.equal((await repetida.json()).confirmada_at, confirmacion);
  assert.equal(github.mock.callCount(), publicaciones);

  assert.equal((await enviarEventoGitHub('issues', {
    action: 'reopened',
    issue: { number: 123, state: 'open', updated_at: fecha(2), labels: [] },
  })).status, 200);
  assert.equal((await detalle(id)).estado, 'curso');
  assert.equal((await entregarCierre(fecha(3))).status, 200);
  const otroCierre = await detalle(id);
  assert.equal(otroCierre.estado, 'resuelta');
  assert.equal(otroCierre.cerrada_at, fecha(3));
  assert.equal(otroCierre.confirmada_at, null);
  assert.deepEqual(await kv.get(`ticket:${id}`, 'json'), ficha);
});

for (const [elegida, esperada] of [
  ['alta', 'alta'],
  ['media', 'media'],
  ['baja', 'baja'],
  [undefined, 'alta'],
] as const) {
  test(`la confirmación guarda la severidad ${elegida ?? 'sugerida'} en el ticket y en GitHub`, async (t) => {
    const { crearBorrador, solicitar, detalle, issueCreado, kv } = await escenario(t);
    const id = await crearBorrador();
    const confirmacion = await solicitar('/tickets/confirm', { ticket_id: id, severidad: elegida });
    assert.equal(confirmacion.status, 200);
    assert.equal((await kv.get(`ticket:${id}`, 'json')).severidad, esperada);
    assert.equal((await detalle(id)).severidad, esperada);
    assert.deepEqual(issueCreado().labels, ['estado:enviada', `severidad:${esperada}`]);
  });
}

test('la confirmación rechaza severidades inválidas sin escribir en KV ni crear un issue', async (t) => {
  const { crearBorrador, solicitar, valores, github, pendientes } = await escenario(t);
  const id = await crearBorrador();
  const antes = [...valores];

  for (const severidad of ['crítica', 'ALTA', '', 1, null, ['alta']]) {
    const respuesta = await solicitar('/tickets/confirm', { ticket_id: id, severidad });
    assert.equal(respuesta.status, 400);
    assert.match((await respuesta.json()).error, /severidad/i);
  }
  assert.deepEqual([...valores], antes);
  assert.equal(github.mock.callCount(), 0);
  assert.equal(pendientes.length, 0);
});
