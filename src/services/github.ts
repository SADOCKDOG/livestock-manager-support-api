/**
 * Creacion de issues via GitHub App.
 *
 * PRINCIPIO NO NEGOCIABLE: este servicio solo sabe crear y comentar issues.
 * No expone ninguna funcion para crear ramas, commits ni pull requests, y la
 * GitHub App debe estar instalada con permiso `Issues: write` unicamente. Si
 * alguna vez hiciera falta mas, la decision se toma fuera de aqui.
 *
 * Se usa jose + fetch en vez de @octokit: en Workers pesa mucho menos y evita
 * las dependencias de Node que octokit arrastra.
 */

import { SignJWT, importPKCS8 } from 'jose';
import type { Env, Severidad } from '../types';

const API = 'https://api.github.com';
const UA = 'livestock-manager-support-api';

/** Cache del installation token en memoria del isolate (expira a la hora). */
let instalacionCacheada: string | undefined;
let tokenCacheado: { token: string; expira: number } | null = null;

/** Longitud en formato DER: corta si cabe en un byte, larga si no. */
function longitudDER(n: number): number[] {
  if (n < 0x80) return [n];
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>>= 8) bytes.unshift(v & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

/**
 * Envuelve un RSAPrivateKey (PKCS#1) en un PrivateKeyInfo (PKCS#8).
 *
 * Es puro empaquetado ASN.1: la clave no se toca, solo se le antepone la
 * cabecera que declara «esto es RSA». Los 15 bytes fijos son el
 * AlgorithmIdentifier de rsaEncryption (OID 1.2.840.113549.1.1.1 + NULL).
 */
function pkcs1APkcs8(der: Uint8Array): Uint8Array {
  const algoritmo = [
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86,
    0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  ];
  const octetString = [0x04, ...longitudDER(der.length)];
  const version = [0x02, 0x01, 0x00];
  const cuerpo = version.length + algoritmo.length + octetString.length + der.length;
  const cabecera = [0x30, ...longitudDER(cuerpo), ...version, ...algoritmo, ...octetString];

  const salida = new Uint8Array(cabecera.length + der.length);
  salida.set(cabecera, 0);
  salida.set(der, cabecera.length);
  return salida;
}

/** DER -> PEM en lineas de 64 columnas, que es lo que espera cualquier parser. */
function aPEM(der: Uint8Array, etiqueta: string): string {
  let binario = '';
  for (const b of der) binario += String.fromCharCode(b);
  const b64 = (btoa(binario).match(/.{1,64}/g) ?? []).join('\n');
  return '-----BEGIN ' + etiqueta + '-----\n' + b64 + '\n-----END ' + etiqueta + '-----\n';
}

/**
 * Deja la clave privada de la App en PKCS#8, el unico formato que acepta
 * `importPKCS8`.
 *
 * GitHub entrega las claves de las Apps en PKCS#1 («BEGIN RSA PRIVATE KEY»).
 * Pasarsela tal cual a jose lanzaba un TypeError seco que el catch de
 * `/tickets/confirm` convertia en un 502 generico: el usuario veia «no se pudo
 * registrar la incidencia» y en el log solo quedaba un stack sin mensaje. Por
 * esto no se llego a crear ni un solo issue.
 *
 * Tambien se deshacen los saltos de linea escapados, que es como queda el
 * secreto si se pega en la consola de Cloudflare en vez de darlo por stdin.
 */
function normalizarClave(clave: string): string {
  const limpia = clave.trim();

  if (limpia.startsWith('-----BEGIN PRIVATE KEY-----')) return limpia;

  if (limpia.startsWith('-----BEGIN RSA PRIVATE KEY-----')) {
    const b64 = limpia.replace(/-----(BEGIN|END) RSA PRIVATE KEY-----/g, '').replace(/\s/g, '');
    const binario = atob(b64);
    const der = new Uint8Array(binario.length);
    for (let i = 0; i < binario.length; i++) der[i] = binario.charCodeAt(i);
    return aPEM(pkcs1APkcs8(der), 'PRIVATE KEY');
  }

  throw new Error('GITHUB_APP_PRIVATE_KEY no parece una clave PEM');
}

/** JWT firmado con la clave privada de la App (valido 10 min como maximo). */
async function jwtDeApp(env: Env): Promise<string> {
  const clave = await importPKCS8(normalizarClave(env.GITHUB_APP_PRIVATE_KEY), 'RS256');
  const ahora = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuedAt(ahora - 60)
    .setExpirationTime(ahora + 9 * 60)
    .setIssuer(env.GITHUB_APP_ID)
    .sign(clave);
}

/** Token de instalacion, de corta duracion. Se cachea hasta 5 min antes de caducar. */
async function tokenDeInstalacion(env: Env): Promise<string> {
  const instalacion = `${env.GITHUB_APP_ID}:${env.GITHUB_APP_INSTALLATION_ID}`;
  if (instalacionCacheada === instalacion && tokenCacheado && tokenCacheado.expira > Date.now() + 5 * 60 * 1000) {
    return tokenCacheado.token;
  }
  const jwt = await jwtDeApp(env);
  const respuesta = await fetch(
    `${API}/app/installations/${env.GITHUB_APP_INSTALLATION_ID}/access_tokens`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': UA,
      },
    },
  );
  if (!respuesta.ok) {
    throw new Error(`No se pudo obtener el installation token (${respuesta.status})`);
  }
  const datos = (await respuesta.json()) as { token: string; expires_at: string };
  if (typeof datos.token !== 'string' || !datos.token) throw new Error('Token de instalación no disponible');
  instalacionCacheada = instalacion;
  tokenCacheado = { token: datos.token, expira: Date.parse(datos.expires_at) };
  return datos.token;
}

async function peticionGitHub(
  env: Env,
  ruta: string,
  init: RequestInit = {},
  tokenPreparado?: string,
): Promise<Response> {
  const token = tokenPreparado ?? await tokenDeInstalacion(env);
  return fetch(`${API}${ruta}`, {
    ...init,
    headers: {
      ...(init.headers ?? {}),
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': UA,
    },
  });
}

export interface DatosIssue {
  titulo: string;
  cuerpo: string;
  severidad: Severidad;
}

/** Solo una excepción anterior a la llamada de creación autoriza otro POST. */
export class FalloAntesDeCrearIssue extends Error {}

function rutaIssues(env: Env): string {
  return `/repos/${env.GITHUB_REPO_OWNER}/${env.GITHUB_REPO_NAME}/issues`;
}

export const marcadorTicket = (id: string) => `<!-- livestock-ticket:${encodeURIComponent(id)} -->`;

/** Crea el issue en el repo de soporte. Devuelve el número asignado. */
export async function crearIssue(env: Env, datos: DatosIssue): Promise<number> {
  const token = await tokenDeInstalacion(env).catch(() => { throw new FalloAntesDeCrearIssue(); });
  const respuesta = await peticionGitHub(env, rutaIssues(env), {
    method: 'POST', redirect: 'manual',
    body: JSON.stringify({
      title: datos.titulo,
      body: datos.cuerpo,
      labels: ['estado:enviada', `severidad:${datos.severidad}`],
    }),
  }, token);
  if (!respuesta.ok) throw new Error('Resultado de alta no verificable');
  const issue = (await respuesta.json()) as { number?: number };
  if (!numeroGitHubValido(issue.number)) throw new Error('Issue sin número verificable');
  return issue.number;
}

export function numeroGitHubValido(numero: unknown): numero is number {
  return typeof numero === 'number' && Number.isSafeInteger(numero) && numero > 0;
}

/** Consulta acotada, solo al repo designado. No encontrarlo no habilita un POST. */
export async function reconciliarIssue(env: Env, id: string): Promise<number | undefined> {
  const respuesta = await peticionGitHub(env, `${rutaIssues(env)}?state=all&per_page=100`, { redirect: 'manual' });
  if (!respuesta.ok) return;
  const issues = (await respuesta.json()) as { number?: number; body?: string; pull_request?: unknown; url?: string }[];
  if (!Array.isArray(issues)) return;
  const marcador = marcadorTicket(id);
  const coincidencias = issues.filter(issue => issue && !issue.pull_request &&
    numeroGitHubValido(issue.number) && issue.url === `${API}${rutaIssues(env)}/${issue.number}` &&
    typeof issue.body === 'string' && issue.body.endsWith(String.fromCharCode(10) + marcador));
  if (coincidencias.length === 1) return coincidencias[0]?.number;
}

/**
 * Cambia la etiqueta de estado del issue: quita la anterior y pone la nueva.
 */
export async function reemplazarEtiquetaDeEstado(
  env: Env,
  numero: number,
  anterior: string,
  nueva: string,
): Promise<boolean> {
  const base = `/repos/${env.GITHUB_REPO_OWNER}/${env.GITHUB_REPO_NAME}/issues/${numero}`;

  await peticionGitHub(env, `${base}/labels/${encodeURIComponent(anterior)}`, {
    method: 'DELETE',
  }).catch(() => undefined);

  const respuesta = await peticionGitHub(env, `${base}/labels`, {
    method: 'POST',
    body: JSON.stringify({ labels: [nueva] }),
  });
  return respuesta.ok;
}

/**
 * Anade un comentario al issue.
 */
export async function comentarIssue(env: Env, numero: number, texto: string): Promise<boolean> {
  return (await enviarComentario(env, numero, texto)).ok;
}

function enviarComentario(env: Env, numero: number, texto: string, token?: string): Promise<Response> {
  return peticionGitHub(env, `${rutaIssues(env)}/${numero}/comments`,
    { method: 'POST', body: JSON.stringify({ body: texto }), redirect: 'manual' }, token);
}

/**
 * Publica un mensaje que no se puede repetir a ciegas. «rechazado» garantiza que
 * GitHub no lo creó; «incierto», que pudo crearlo y hay que comprobarlo antes.
 */
export async function publicarComentario(
  env: Env, numero: number, texto: string, antesDelPost: () => Promise<void>,
): Promise<'publicado' | 'rechazado' | 'incierto'> {
  const token = await tokenDeInstalacion(env).catch(() => null);
  if (!token) return 'rechazado';
  await antesDelPost();
  try {
    const { ok, status } = await enviarComentario(env, numero, texto, token);
    return ok ? 'publicado' : status < 500 ? 'rechazado' : 'incierto';
  } catch {
    return 'incierto';
  }
}

/** Busca un comentario propio idéntico desde una fecha. Lanza si no puede comprobarlo. */
export async function existeComentario(env: Env, numero: number, texto: string, desde: string): Promise<boolean> {
  const igualar = (cuerpo: string) => cuerpo.replace(/\r\n/g, '\n').trim();
  // Margen por la diferencia de reloj con GitHub, que además redondea a segundos.
  const limite = Math.max(0, Date.parse(desde) - 5_000);
  const respuesta = await peticionGitHub(env,
    `${rutaIssues(env)}/${numero}/comments?per_page=100&since=${new Date(limite).toISOString()}`, { redirect: 'manual' });
  if (!respuesta.ok) throw new Error('No se pudieron comprobar los comentarios');
  const comentarios = (await respuesta.json()) as { body?: string; created_at?: string; user?: { type?: string } }[];
  return comentarios.some(c => c.user?.type === 'Bot' && typeof c.body === 'string' &&
    igualar(c.body) === igualar(texto) && Date.parse(c.created_at ?? '') >= limite);
}

/**
 * Abre o cierra el issue.
 */
export async function cambiarAperturaDelIssue(
  env: Env,
  numero: number,
  abierto: boolean,
): Promise<boolean> {
  const respuesta = await peticionGitHub(
    env,
    `/repos/${env.GITHUB_REPO_OWNER}/${env.GITHUB_REPO_NAME}/issues/${numero}`,
    { method: 'PATCH', body: JSON.stringify({ state: abierto ? 'open' : 'closed' }) },
  );
  if (!respuesta.ok) {
    console.warn('[github] no se pudo cambiar la apertura del issue', numero, respuesta.status);
    return false;
  }
  return true;
}
