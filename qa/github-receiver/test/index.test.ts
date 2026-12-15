import { strict as assert } from 'node:assert';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';

const RUTA = '/webhooks/github';
const URL_INTERNA = 'https://soporte-qa.internal/webhooks/github';
const SECRETO = 'secreto-sintetico-solo-pruebas-locales';
const ENTREGA = '01234567-89ab-cdef-8123-456789abcdef';
const MAXIMO = 1_048_576;

const CUERPO_LITERAL = `{
  "action": "created",
  "repository": {
    "id": 1471785510,
    "full_name": "SADOCKDOG/livestock-support-qa"
  },
  "issue": { "number": 42 },
  "comment": { "body": "Prueba sintética 🐄 con  espacios y \\n escape" }
}
`;

type OpcionesEntorno = {
  llamadas?: Array<{
    url: string;
    metodo: string;
    cabeceras: Record<string, string>;
    cuerpo: Buffer;
  }>;
  respuesta?: Response;
  error?: Error;
};

function crearEntorno(opciones: OpcionesEntorno = {}) {
  const llamadas = opciones.llamadas ?? [];
  return {
    entorno: {
      GITHUB_WEBHOOK_SECRET: SECRETO,
      GITHUB_REPO_ID: '1471785510',
      GITHUB_REPO_FULL_NAME: 'SADOCKDOG/livestock-support-qa',
      SOPORTE_QA: {
        async fetch(entrada: RequestInfo | URL, init?: RequestInit) {
          assert.equal(typeof entrada, 'string', 'el binding debe recibir la URL interna fija');
          assert.ok(init?.body, 'el evento permitido debe incluir cuerpo');
          llamadas.push({
            url: String(entrada),
            metodo: init?.method ?? 'GET',
            cabeceras: Object.fromEntries(new Headers(init?.headers).entries()),
            cuerpo: Buffer.from(init?.body as Uint8Array),
          });
          if (opciones.error) throw opciones.error;
          return opciones.respuesta ?? new Response('respuesta interna que no debe salir', {
            status: 200,
            headers: { 'X-Interno': 'no exponer' },
          });
        },
      },
    },
    llamadas,
  };
}

function firma(cuerpo: string | Uint8Array, secreto = SECRETO) {
  return `sha256=${createHmac('sha256', secreto).update(cuerpo).digest('hex')}`;
}

type OpcionesSolicitud = {
  metodo?: string;
  ruta?: string;
  cuerpo?: BodyInit | null;
  bytesFirmados?: Uint8Array;
  evento?: string | null;
  entrega?: string | null;
  firma?: string | null;
  cabeceras?: Record<string, string>;
};

async function ejecutar(
  entorno: ReturnType<typeof crearEntorno>['entorno'],
  opciones: OpcionesSolicitud = {},
) {
  const { default: worker } = await import('../src/index.ts');
  const cuerpo = opciones.cuerpo === undefined ? CUERPO_LITERAL : opciones.cuerpo;
  const bytesFirmados = opciones.bytesFirmados
    ?? (typeof cuerpo === 'string' || cuerpo instanceof Uint8Array ? cuerpo : new Uint8Array());
  const cabeceras: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'X-GitHub-Event': opciones.evento === undefined ? 'issue_comment' : opciones.evento ?? '',
    'X-GitHub-Delivery': opciones.entrega === undefined ? ENTREGA : opciones.entrega ?? '',
    'X-Hub-Signature-256': opciones.firma === undefined ? firma(bytesFirmados) : opciones.firma ?? '',
    ...opciones.cabeceras,
  };
  const metodo = opciones.metodo ?? 'POST';
  const solicitud = new Request(`https://receptor.invalid${opciones.ruta ?? RUTA}`, {
    method: metodo,
    headers: cabeceras,
    body: metodo === 'GET' || metodo === 'HEAD' ? undefined : cuerpo,
    ...(typeof ReadableStream !== 'undefined' && cuerpo instanceof ReadableStream ? { duplex: 'half' } : {}),
  });
  return worker.fetch(solicitud, entorno, {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  });
}

test('solo existe POST exacto en /webhooks/github', async () => {
  for (const [metodo, ruta] of [
    ['GET', RUTA],
    ['POST', `${RUTA}/`],
    ['POST', '/'],
    ['GET', '/tickets'],
  ]) {
    const { entorno, llamadas } = crearEntorno();
    const respuesta = await ejecutar(entorno, { metodo, ruta });
    assert.equal(respuesta.status, 404, `${metodo} ${ruta}`);
    assert.equal(await respuesta.text(), '');
    assert.equal(llamadas.length, 0);
  }
});

test('rechaza entrega sin firma o con firma inválida antes de usar el binding', async () => {
  for (const firmaRecibida of [null, 'sha256=00', `sha256=${'0'.repeat(64)}`]) {
    const { entorno, llamadas } = crearEntorno();
    const respuesta = await ejecutar(entorno, { firma: firmaRecibida });
    assert.equal(respuesta.status, 401);
    assert.equal(await respuesta.text(), '');
    assert.equal(llamadas.length, 0);
  }
});

test('rechaza todo si falta el secreto dedicado', async () => {
  const { entorno, llamadas } = crearEntorno();
  entorno.GITHUB_WEBHOOK_SECRET = '';
  const respuesta = await ejecutar(entorno);
  assert.equal(respuesta.status, 401);
  assert.equal(await respuesta.text(), '');
  assert.equal(llamadas.length, 0);
});

test('ping autenticado termina localmente con 204 sin parsear ni entregar', async () => {
  const { entorno, llamadas } = crearEntorno();
  const respuesta = await ejecutar(entorno, { evento: 'ping', cuerpo: 'no es JSON' });
  assert.equal(respuesta.status, 204);
  assert.equal(await respuesta.text(), '');
  assert.equal(llamadas.length, 0);
});

test('evento no permitido termina localmente con 204 sin parsear ni entregar', async () => {
  const { entorno, llamadas } = crearEntorno();
  const respuesta = await ejecutar(entorno, { evento: 'push', cuerpo: 'no es JSON' });
  assert.equal(respuesta.status, 204);
  assert.equal(await respuesta.text(), '');
  assert.equal(llamadas.length, 0);
});

test('JSON inválido en un evento permitido devuelve 400 después de verificar', async () => {
  const { entorno, llamadas } = crearEntorno();
  const respuesta = await ejecutar(entorno, { cuerpo: '{"repository":' });
  assert.equal(respuesta.status, 400);
  assert.equal(await respuesta.text(), '');
  assert.equal(llamadas.length, 0);
});

test('rechaza ID y full_name de repositorio no autorizados, incluido ID como string', async () => {
  const repositorios = [
    { id: 1, full_name: 'SADOCKDOG/livestock-support-qa' },
    { id: 1471785510, full_name: 'SADOCKDOG/otro-repo' },
    { id: '1471785510', full_name: 'SADOCKDOG/livestock-support-qa' },
    null,
  ];
  for (const repository of repositorios) {
    const { entorno, llamadas } = crearEntorno();
    const respuesta = await ejecutar(entorno, { cuerpo: JSON.stringify({ repository }) });
    assert.equal(respuesta.status, 403, JSON.stringify(repository));
    assert.equal(await respuesta.text(), '');
    assert.equal(llamadas.length, 0);
  }
});

test('issues e issue_comment son los únicos eventos reenviados', async () => {
  for (const evento of ['issues', 'issue_comment']) {
    const { entorno, llamadas } = crearEntorno();
    const respuesta = await ejecutar(entorno, { evento });
    assert.equal(respuesta.status, 200, evento);
    assert.equal(llamadas.length, 1, evento);
  }
});

test('reenvía bytes literales y solo las cuatro cabeceras autorizadas', async () => {
  const { entorno, llamadas } = crearEntorno();
  const respuesta = await ejecutar(entorno, {
    cabeceras: {
      Authorization: 'Bearer credencial-sintetica',
      Cookie: 'sesion=sintetica',
      'Cf-Access-Jwt-Assertion': 'token-sintetico',
      'Cf-Access-Authenticated-User-Email': 'nadie@example.invalid',
      'X-Forwarded-Host': 'host-manipulado.invalid',
      'User-Agent': 'cliente-que-no-debe-reeenviarse',
    },
  });
  assert.equal(respuesta.status, 200);
  assert.equal(await respuesta.text(), '');
  assert.equal(respuesta.headers.get('X-Interno'), null);
  assert.equal(llamadas.length, 1);

  const [llamada] = llamadas;
  assert.ok(llamada);
  assert.equal(llamada.url, URL_INTERNA);
  assert.equal(llamada.metodo, 'POST');
  assert.ok(llamada.cuerpo.equals(Buffer.from(CUERPO_LITERAL)), 'no se puede reserializar el JSON');
  assert.deepEqual(llamada.cabeceras, {
    'content-type': 'application/json; charset=utf-8',
    'x-github-delivery': ENTREGA,
    'x-github-event': 'issue_comment',
    'x-hub-signature-256': firma(CUERPO_LITERAL),
  });
});

test('conserva estados de éxito y fallo sin exponer cuerpo o cabeceras del destino', async () => {
  for (const status of [201, 204, 400, 429, 503]) {
    const { entorno, llamadas } = crearEntorno({
      respuesta: new Response(status === 204 ? null : 'detalle interno', {
        status,
        headers: { 'X-Interno': 'secreto' },
      }),
    });
    const respuesta = await ejecutar(entorno);
    assert.equal(respuesta.status, status);
    assert.equal(await respuesta.text(), '');
    assert.equal(respuesta.headers.get('X-Interno'), null);
    assert.equal(llamadas.length, 1, 'no hay reintento ciego');
  }
});

test('redirección del destino se trata como fallo cerrado y no se sigue', async () => {
  const { entorno, llamadas } = crearEntorno({
    respuesta: new Response(null, { status: 302, headers: { Location: 'https://no-seguir.invalid' } }),
  });
  const respuesta = await ejecutar(entorno);
  assert.equal(respuesta.status, 502);
  assert.equal(respuesta.headers.get('Location'), null);
  assert.equal(await respuesta.text(), '');
  assert.equal(llamadas.length, 1);
});

test('error del binding devuelve 502 vacío y no reintenta', async () => {
  const { entorno, llamadas } = crearEntorno({ error: new Error('fallo interno sintético') });
  const respuesta = await ejecutar(entorno);
  assert.equal(respuesta.status, 502);
  assert.equal(await respuesta.text(), '');
  assert.equal(llamadas.length, 1);
});

test('el tope de 1 MiB se enforce en lectura streaming sin Content-Length fiable', async () => {
  const bytes = new Uint8Array(MAXIMO + 1).fill(32);
  const flujo = new ReadableStream<Uint8Array>({
    start(controlador) {
      controlador.enqueue(bytes.subarray(0, 600_000));
      controlador.enqueue(bytes.subarray(600_000));
      controlador.close();
    },
  });
  const { entorno, llamadas } = crearEntorno();
  const respuesta = await ejecutar(entorno, {
    cuerpo: flujo,
    bytesFirmados: bytes,
    cabeceras: { 'Content-Length': '1' },
  });
  assert.equal(respuesta.status, 413);
  assert.equal(await respuesta.text(), '');
  assert.equal(llamadas.length, 0);
});

test('rechaza antes de leer si Content-Length ya supera 1 MiB', async () => {
  const { entorno, llamadas } = crearEntorno();
  const respuesta = await ejecutar(entorno, {
    cabeceras: { 'Content-Length': String(MAXIMO + 1) },
  });
  assert.equal(respuesta.status, 413);
  assert.equal(await respuesta.text(), '');
  assert.equal(llamadas.length, 0);
});
