import { strict as assert } from 'node:assert';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createLocalJWKSet, SignJWT } from 'jose';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';
import type { Env } from '../src/types.ts';

const fuente = new URL('../src/', import.meta.url).href;
const hooks = registerHooks({
  resolve(especificador, contexto, resolver) {
    if (
      contexto.parentURL?.startsWith(fuente) &&
      /^\.\.?\//.test(especificador) &&
      !especificador.endsWith('.ts')
    ) {
      return resolver(`${especificador}.ts`);
    }
    return resolver(especificador);
  },
  load(url, contexto, cargar) {
    if (url === `${fuente}services/storage.ts`) {
      const { outputText } = transpileModule(
        readFileSync(new URL(url), 'utf8'),
        {
          compilerOptions: {
            module: ModuleKind.ESNext,
            target: ScriptTarget.ES2022,
          },
        },
      );
      return { source: outputText, format: 'module', shortCircuit: true };
    }
    return cargar(url, contexto);
  },
});
const { crearApp } = await import('../src/index.ts');
const { verificarAccessQaConResolver, crearResolverAccessQa } =
  await import('../src/middleware/access-qa.ts');
hooks.deregister();

const ISSUER_CANONICO = 'https://livestock-desktop.cloudflareaccess.com';
const ISSUER_ALTERNATIVO = 'https://access-alternativo.example.test';
const ISSUER = ISSUER_CANONICO;
const AUDIENCE = 'livestock-support-qa';
const JWT_SECRET = 'clave-sintetica-local-soporte';
const { privateKey: accessPrivateKey, publicKey: accessPublicKey } =
  generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = {
  ...accessPublicKey.export({ format: 'jwk' }),
  kid: 'qa-ephemeral-key',
  alg: 'RS256',
  use: 'sig',
};
const resolverJwksLocal = createLocalJWKSet({ keys: [jwk] });
const worker = crearApp((token, env) =>
  verificarAccessQaConResolver(token, env, resolverJwksLocal),
);
const usuario = {
  user_id: 'usuario-sintetico-kv',
  email: 'qa@example.test',
  plataforma: 'android',
  licencia_soporte_activa: true,
  licencia_expira: null,
};

test('el emisor alternativo se rechaza antes de crear un resolver de claves', () => {
  let creaciones = 0;
  const crear = (url: URL) => {
    creaciones++;
    assert.equal(url.href, `${ISSUER_CANONICO}/cdn-cgi/access/certs`);
    return resolverJwksLocal;
  };
  assert.equal(crearResolverAccessQa(ISSUER_ALTERNATIVO, crear), null);
  assert.equal(creaciones, 0);
  assert.ok(crearResolverAccessQa(ISSUER_CANONICO, crear));
  assert.equal(creaciones, 1);
});

function escenario(): { env: Env; lecturasKV: () => number } {
  let lecturas = 0;
  const kv = {
    async get(clave: string, tipo?: string) {
      lecturas++;
      if (clave === `usuario:${usuario.user_id}`)
        return tipo === 'json' ? usuario : JSON.stringify(usuario);
      return null;
    },
    async put() {},
    async delete() {},
    async list() {
      return { keys: [], list_complete: true, cursor: '' };
    },
  };
  return {
    env: {
      ENTORNO: 'qa',
      QA_ACCESS_OAUTH: '1',
      QA_ACCESS_ISSUER: ISSUER,
      QA_ACCESS_AUDIENCE: AUDIENCE,
      TICKETS_KV: kv as unknown as KVNamespace,
      JWT_SECRET,
      GITHUB_REPO_OWNER: 'fixture',
      GITHUB_REPO_NAME: 'fixture',
      MAX_TICKETS_PER_DAY: '5',
      AI: {} as Ai,
    } as Env,
    lecturasKV: () => lecturas,
  };
}

async function asercion(
  opciones: {
    iss?: string;
    aud?: string | string[];
    exp?: number | null;
    sub?: string | null;
    alg?: 'RS256' | 'HS256';
    firmarConOtraClave?: boolean;
    jku?: boolean;
  } = {},
) {
  const ahora = Math.floor(Date.now() / 1000);
  const claims: Record<string, unknown> = {
    iss: opciones.iss ?? ISSUER,
    aud: opciones.aud ?? AUDIENCE,
  };
  if (opciones.sub !== null)
    claims.sub = opciones.sub ?? 'sujeto-sintetico-access';
  if (opciones.exp !== null) claims.exp = opciones.exp ?? ahora + 300;
  const alg = opciones.alg ?? 'RS256';
  const jwt = new SignJWT(claims).setProtectedHeader({
    alg,
    kid: 'qa-ephemeral-key',
    ...(opciones.jku ? { jku: 'https://attacker.invalid/jwks' } : {}),
  });
  return alg === 'RS256'
    ? jwt.sign(
        opciones.firmarConOtraClave
          ? generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
          : accessPrivateKey,
      )
    : jwt.sign(new TextEncoder().encode('clave-de-firma-sintetica'));
}

async function tokenSoporte() {
  return new SignJWT({ email: usuario.email, plataforma: usuario.plataforma })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(usuario.user_id)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode(JWT_SECRET));
}

function headers(token?: string, access?: string): HeadersInit {
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(access ? { 'X-Support-Authorization': `Bearer ${access}` } : {}),
  };
}

test('sesión tradicional válida conserva precedencia e ignora la cabecera alternativa fuera de QA', async () => {
  const { env, lecturasKV } = escenario();
  env.ENTORNO = 'production';
  const respuesta = await worker.request(
    '/auth/me',
    {
      headers: headers(await tokenSoporte(), 'credencial-alternativa-invalida'),
    },
    env,
  );
  assert.equal(respuesta.status, 200);
  assert.equal(lecturasKV(), 1);
  assert.deepEqual(
    ((await respuesta.json()) as { licencia: unknown }).licencia,
    { activa: true, expira: null },
  );
});

test('QA con OAuth desactivado conserva el transporte y CORS tradicionales', async () => {
  const { env, lecturasKV } = escenario();
  delete env.QA_ACCESS_OAUTH;
  const respuesta = await worker.request(
    '/auth/me',
    {
      headers: headers(await tokenSoporte(), 'credencial-alternativa-invalida'),
    },
    env,
  );
  assert.equal(respuesta.status, 200);
  assert.equal(lecturasKV(), 1);

  const preflight = await worker.request(
    '/auth/me',
    {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://localhost',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization,content-type',
      },
    },
    env,
  );
  assert.equal(preflight.status, 204);
  assert.deepEqual(
    preflight.headers
      .get('Access-Control-Allow-Headers')
      ?.toLowerCase()
      .split(',')
      .sort(),
    ['authorization', 'content-type'],
  );
});

test('la cabecera alternativa sola se rechaza fuera de QA sin consultar KV', async () => {
  const { env, lecturasKV } = escenario();
  env.ENTORNO = 'production';
  const respuesta = await worker.request(
    '/auth/me',
    { headers: headers(undefined, await tokenSoporte()) },
    env,
  );
  assert.equal(respuesta.status, 401);
  assert.equal(lecturasKV(), 0);
});

test('Access QA invalida antes de KV firma, algoritmo, emisor, audiencia y claims', async (t) => {
  const { env, lecturasKV } = escenario();
  const casos: Array<[string, () => Promise<string>]> = [
    ['firma', () => asercion({ firmarConOtraClave: true })],
    ['jku', () => asercion({ jku: true })],
    ['algoritmo', () => asercion({ alg: 'HS256' })],
    ['emisor', () => asercion({ iss: 'https://otro-qa.example.test' })],
    ['audiencia', () => asercion({ aud: 'audiencia-ajena' })],
    ['exp ausente', () => asercion({ exp: null })],
    ['sub ausente', () => asercion({ sub: null })],
    ['sub vacío', () => asercion({ sub: '' })],
    [
      'exp caducado',
      () => asercion({ exp: Math.floor(Date.now() / 1000) - 60 }),
    ],
  ];
  for (const [nombre, crear] of casos) {
    await t.test(nombre, async () => {
      const respuesta = await worker.request(
        '/auth/me',
        {
          headers: {
            'Cf-Access-Jwt-Assertion': await crear(),
            Authorization: `Bearer ${await tokenSoporte()}`,
          },
        },
        env,
      );
      assert.equal(respuesta.status, 401);
      assert.deepEqual(await respuesta.json(), {
        codigo: 'ACCESS_QA_REQUERIDO',
      });
      assert.equal(
        lecturasKV(),
        0,
        'la aserción debe rechazarse antes de cualquier lectura KV',
      );
    });
  }
});

test('aserción Access válida sin JWT de Soporte llega al 401 normal de sesión', async () => {
  const { env, lecturasKV } = escenario();
  const respuesta = await worker.request(
    '/auth/me',
    {
      headers: { 'Cf-Access-Jwt-Assertion': await asercion() },
    },
    env,
  );
  assert.equal(respuesta.status, 401);
  assert.deepEqual(await respuesta.json(), {
    error: 'Falta el token de sesion',
  });
  assert.equal(lecturasKV(), 0);
});

test('en modo OAuth QA no se usa Authorization como fallback de Soporte', async () => {
  const { env, lecturasKV } = escenario();
  const respuesta = await worker.request(
    '/auth/me',
    {
      headers: {
        'Cf-Access-Jwt-Assertion': await asercion(),
        Authorization: `Bearer ${await tokenSoporte()}`,
      },
    },
    env,
  );
  assert.equal(respuesta.status, 401);
  assert.deepEqual(await respuesta.json(), {
    error: 'Falta el token de sesion',
  });
  assert.equal(lecturasKV(), 0);
});

test('ambas credenciales válidas mantienen la identidad y licencia de Soporte', async () => {
  const { env } = escenario();
  const respuesta = await worker.request(
    '/auth/me',
    {
      headers: {
        'Cf-Access-Jwt-Assertion': await asercion(),
        'X-Support-Authorization': `Bearer ${await tokenSoporte()}`,
      },
    },
    env,
  );
  assert.equal(respuesta.status, 200);
  assert.deepEqual(await respuesta.json(), {
    user_id: usuario.user_id,
    email: usuario.email,
    plataforma: usuario.plataforma,
    licencia: { activa: true, expira: null },
  });
});

test('salud del Worker requiere Access en QA; webhook conserva su guard HMAC independiente', async () => {
  const { env } = escenario();
  const salud = await worker.request('/', {}, env);
  assert.equal(salud.status, 401);
  assert.deepEqual(await salud.json(), { codigo: 'ACCESS_QA_REQUERIDO' });

  const webhook = await worker.request(
    '/webhooks/github',
    {
      method: 'POST',
      headers: { 'X-GitHub-Event': 'issues' },
      body: '{}',
    },
    env,
  );
  assert.equal(webhook.status, 401);
  assert.deepEqual(await webhook.json(), { error: 'Firma no valida' });
});

test('Access gestiona OPTIONS en OAuth QA; el Worker no publica preflight', async () => {
  const { env, lecturasKV } = escenario();
  for (const [ruta, metodo] of [
    ['/auth/me', 'GET'],
    ['/tickets', 'POST'],
  ] as const) {
    const sinAsercion = await worker.request(
      ruta,
      {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://localhost',
          'Access-Control-Request-Method': metodo,
          'Access-Control-Request-Headers': 'authorization,content-type',
        },
      },
      env,
    );
    assert.equal(sinAsercion.status, 401);
    assert.deepEqual(await sinAsercion.json(), {
      codigo: 'ACCESS_QA_REQUERIDO',
    });
    assert.equal(sinAsercion.headers.get('Access-Control-Allow-Origin'), null);

    const conAsercion = await worker.request(
      ruta,
      {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://localhost',
          'Access-Control-Request-Method': metodo,
          'Access-Control-Request-Headers': 'authorization,content-type',
          'Cf-Access-Jwt-Assertion': await asercion(),
        },
      },
      env,
    );
    assert.equal(conAsercion.status, 405);
    assert.equal(conAsercion.headers.get('Access-Control-Allow-Origin'), null);
    assert.equal(conAsercion.headers.get('Access-Control-Allow-Headers'), null);

    const real = await worker.request(
      ruta,
      {
        method: metodo,
        headers: {
          Origin: 'https://localhost',
          'Content-Type': 'application/json',
        },
        ...(metodo === 'POST' ? { body: '{}' } : {}),
      },
      env,
    );
    assert.equal(real.status, 401);
    assert.deepEqual(await real.json(), { codigo: 'ACCESS_QA_REQUERIDO' });
  }
  assert.equal(
    lecturasKV(),
    0,
    'las rutas protegidas deben cortar antes de cualquier consulta KV',
  );
});
