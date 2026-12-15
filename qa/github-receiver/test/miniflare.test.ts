import { strict as assert } from 'node:assert';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';

const SECRETO = 'secreto-sintetico-miniflare';
const ENTREGA = '11234567-89ab-cdef-8123-456789abcdef';
const CUERPO = '{\n "repository": {"id":1471785510,"full_name":"SADOCKDOG/livestock-support-qa"},\n "action":"labeled", "valor":"🐄"\n}\n';

test('Miniflare ejecuta el receptor y entrega por el service binding sin fugar cabeceras', async (t) => {
  const fuente = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
  const { outputText: script } = transpileModule(fuente, {
    compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
  });
  const mf = new Miniflare({
    telemetry: { enabled: false },
    logRequests: false,
    workers: [
      {
        config: {
          name: 'receptor',
          compatibilityDate: '2026-09-30',
          manifest: {
            mainModule: 'index.js',
            modules: { 'index.js': { type: 'esm', contents: script } },
          },
          env: {
            GITHUB_WEBHOOK_SECRET: { type: 'text', value: SECRETO },
            GITHUB_REPO_ID: { type: 'text', value: '1471785510' },
            GITHUB_REPO_FULL_NAME: { type: 'text', value: 'SADOCKDOG/livestock-support-qa' },
            SOPORTE_QA: { type: 'worker', worker: 'destino-qa-local' },
          },
        },
      },
      {
        config: {
          name: 'destino-qa-local',
          compatibilityDate: '2026-09-30',
          manifest: {
            mainModule: 'index.js',
            modules: {
              'index.js': {
                type: 'esm',
                contents: `
                  let recibidas = [];
                  export default {
                    async fetch(request) {
                      if (new URL(request.url).pathname === '/__inspeccion_local') {
                        return Response.json(recibidas);
                      }
                      recibidas.push({
                        url: request.url,
                        metodo: request.method,
                        cabeceras: Object.fromEntries(request.headers),
                        bytes: Array.from(new Uint8Array(await request.arrayBuffer())),
                      });
                      return new Response('detalle interno', {
                        status: 202,
                        headers: { 'X-Interno': 'no exponer' },
                      });
                    },
                  };
                `,
              },
            },
          },
        },
      },
    ],
  });
  t.after(() => mf.dispose());

  const signature = `sha256=${createHmac('sha256', SECRETO).update(CUERPO).digest('hex')}`;
  const respuesta = await mf.dispatchFetch('http://receptor.local/webhooks/github', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Hub-Signature-256': signature,
      'X-GitHub-Event': 'issues',
      'X-GitHub-Delivery': ENTREGA,
      Authorization: 'Bearer no-reeenviar',
      Cookie: 'cookie=no-reeenviar',
      'Cf-Access-Jwt-Assertion': 'access-no-reeenviar',
      'X-Forwarded-Host': 'host-no-reeenviar.invalid',
    },
    body: CUERPO,
  });
  assert.equal(respuesta.status, 202);
  assert.equal(await respuesta.text(), '');
  assert.equal(respuesta.headers.get('X-Interno'), null);

  const destino = await mf.getWorker('destino-qa-local');
  const inspeccion = await destino.fetch('https://destino.local/__inspeccion_local');
  const recibidas = await inspeccion.json();
  assert.equal(recibidas.length, 1, 'una entrega, sin reintentos');
  const [recibida] = recibidas;
  assert.equal(recibida.url, 'https://soporte-qa.internal/webhooks/github');
  assert.equal(recibida.metodo, 'POST');
  assert.deepEqual(new Uint8Array(recibida.bytes), new TextEncoder().encode(CUERPO));
  assert.equal(recibida.cabeceras['content-type'], 'application/json');
  assert.equal(recibida.cabeceras['x-hub-signature-256'], signature);
  assert.equal(recibida.cabeceras['x-github-event'], 'issues');
  assert.equal(recibida.cabeceras['x-github-delivery'], ENTREGA);
  for (const prohibida of ['authorization', 'cookie', 'cf-access-jwt-assertion', 'x-forwarded-host']) {
    assert.equal(recibida.cabeceras[prohibida], undefined, prohibida);
  }
});
