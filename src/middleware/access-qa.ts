import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify } from 'jose';
import type { Context, MiddlewareHandler, Next } from 'hono';
import type { Env, Variables } from '../types';

/**
 * La segunda credencial solo existe cuando el Worker se ejecuta en QA y la
 * bandera está habilitada expresamente. No habilitar en la configuración base.
 */
export function esOAuthQa(env: Env): boolean {
  if (!env) return false;
  return env.ENTORNO === 'qa' && env.QA_ACCESS_OAUTH === '1';
}

export const EMISOR_ACCESS_QA =
  'https://livestock-desktop.cloudflareaccess.com';

type ResolverJwks = ReturnType<typeof createRemoteJWKSet>;

/** Crea el resolver solo para el emisor canónico fijado por el diseño. */
export function crearResolverAccessQa(
  issuer: string,
  crear: (url: URL) => ResolverJwks = createRemoteJWKSet,
): ResolverJwks | null {
  if (issuer !== EMISOR_ACCESS_QA) return null;
  return crear(new URL('/cdn-cgi/access/certs', EMISOR_ACCESS_QA));
}

/**
 * Valida firma y claims con un resolver de claves ya fijado. Se expone como
 * seam para pruebas offline con JWKS efímero; producción usa el emisor canónico.
 */
export async function verificarAccessQaConResolver(
  asercion: string,
  env: Env,
  resolver: ResolverJwks,
): Promise<boolean> {
  const issuer = env.QA_ACCESS_ISSUER;
  const audience = env.QA_ACCESS_AUDIENCE;
  if (issuer !== EMISOR_ACCESS_QA || !audience || !asercion) return false;

  try {
    const header = decodeProtectedHeader(asercion);
    if (header.jku !== undefined) return false;

    const { payload } = await jwtVerify(asercion, resolver, {
      algorithms: ['RS256'],
      issuer,
      audience,
      requiredClaims: ['exp', 'sub'],
    });
    return typeof payload.sub === 'string' && payload.sub.trim().length > 0;
  } catch {
    return false;
  }
}

/** Valida la aserción de Cloudflare Access contra el emisor QA configurado. */
export async function verificarAccessQa(
  asercion: string,
  env: Env,
): Promise<boolean> {
  const issuer = env.QA_ACCESS_ISSUER;
  const audience = env.QA_ACCESS_AUDIENCE;
  if (issuer !== EMISOR_ACCESS_QA || !audience || !asercion) return false;

  try {
    const jwks = crearResolverAccessQa(issuer);
    if (!jwks) return false;
    return await verificarAccessQaConResolver(asercion, env, jwks);
  } catch {
    return false;
  }
}

/** Guardia situada antes de los manejadores y de sus efectos laterales. */
export function crearMiddlewareAccessQa(
  verificar: typeof verificarAccessQa = verificarAccessQa,
): MiddlewareHandler<{ Bindings: Env; Variables: Variables }> {
  return async (
    c: Context<{ Bindings: Env; Variables: Variables }>,
    next: Next,
  ) => {
    if (!esOAuthQa(c.env)) {
      await next();
      return;
    }

    const asercion = c.req.header('Cf-Access-Jwt-Assertion') ?? '';
    if (!(await verificar(asercion, c.env))) {
      return c.json({ codigo: 'ACCESS_QA_REQUERIDO' }, 401);
    }
    if (c.req.method === 'OPTIONS') return c.body(null, 405);
    await next();
  };
}

export const middlewareAccessQa = crearMiddlewareAccessQa();
