#!/usr/bin/env node
/**
 * Genera el índice de conocimiento del agente de soporte.
 *
 *   node scripts/indexar-conocimiento.mjs              genera .conocimiento/indice.json
 *   node scripts/indexar-conocimiento.mjs --publicar      y lo sube a KV de producción
 *   node scripts/indexar-conocimiento.mjs --publicar-qa   y lo sube al KV aislado de QA
 *
 * Fuentes: los manuales de la app (origin/master del maestro) para contestar al
 * usuario, y docs/dev para la nota interna al equipo. Rutas por defecto dentro de
 * ~/repo; se cambian con LIVESTOCK_MAESTRO y LIVESTOCK_DOCS_DEV.
 *
 * Los vectores se calculan con Workers AI a través de un `wrangler dev` temporal,
 * así que solo hace falta tener sesión en wrangler. El índice no se versiona.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { partir } from './segmentar-conocimiento.mjs';

const RAIZ = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const publicarProduccion = process.argv.includes('--publicar');
const publicarQA = process.argv.includes('--publicar-qa');
const soloManuales = process.argv.includes('--solo-manuales');
if (publicarProduccion && publicarQA) {
  throw new Error('Elige un único destino: --publicar o --publicar-qa.');
}
const MAESTRO = process.env.LIVESTOCK_MAESTRO ?? join(homedir(), 'repo', 'LIVESTOCK-MANAGER');
const DOCS = process.env.LIVESTOCK_DOCS_DEV ?? join(homedir(), 'repo', 'docs', 'dev');
const MODELO = '@cf/baai/bge-m3';
const CLAVE = 'conocimiento:indice';
const SIN_MANUAL = new Set(['manual/changelog.html', 'manual/manual_testers.html', 'manual/index.html']);
const SIN_DOC = new Set(['validar-en-local-con-sesion.md']);

const ENTIDADES = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', ntilde: 'ñ', uuml: 'ü', Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Ntilde: 'Ñ', laquo: '«', raquo: '»', mdash: '—', iquest: '¿', ordm: 'º', ordf: 'ª' };
const plano = (html) => html
  .replace(/<(style|script|svg|nav)\b[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&([a-zA-Z]+);/g, (m, n) => ENTIDADES[n] ?? m)
  // Los manuales llevan nombres de fichero y de funciones que a un ganadero no le dicen nada.
  .replace(/\[CAPTURA\]\s+\S+/g, ' ')
  .replace(/\b(js|css)\/[\w./-]+/g, ' ')
  .replace(/\b(window|App)\.[\w.]+(\([^)]*\))?/g, ' ')
  .replace(/#\/[\w?=&/-]+/g, ' ')
  .replace(/var\(--[\w-]+\)/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

const trozos = [];
const git = (...a) => execFileSync('git', ['-C', MAESTRO, '-c', 'core.quotepath=false', ...a], { encoding: 'utf8', maxBuffer: 64e6 });
for (const ruta of git('ls-tree', '-r', '--name-only', 'origin/master', 'manual/').split('\n')) {
  if (!/^manual\/[^/]+\.html$/.test(ruta) || SIN_MANUAL.has(ruta)) continue;
  const html = git('show', `origin/master:${ruta}`);
  const titulo = plano(html.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? ruta).split(/ [—·] /)[0];
  const cuerpo = html.match(/<body[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? html;
  for (const seccion of cuerpo.split(/(?=<h[23]\b)/i)) {
    const apartado = plano(seccion.match(/^<h[23][^>]*>([\s\S]*?)<\/h[23]>/i)?.[1] ?? '');
    for (const x of partir(plano(seccion))) {
      trozos.push({ a: 'usuario', t: apartado ? `${titulo} · ${apartado}` : titulo, x });
    }
  }
}
if (!soloManuales) {
  for (const nombre of readdirSync(DOCS).sort()) {
    if (!nombre.endsWith('.md') || SIN_DOC.has(nombre)) continue;
    const md = readFileSync(join(DOCS, nombre), 'utf8').replace(/\r\n/g, '\n');
    const titulo = md.match(/^# (.+)$/m)?.[1] ?? nombre;
    for (const seccion of md.split(/(?=^#{2,3} )/m)) {
      const apartado = seccion.match(/^#{2,3} (.+)$/m)?.[1];
      for (const x of partir(seccion.replace(/\s+/g, ' ').trim())) {
        trozos.push({ a: 'equipo', t: apartado ? `${titulo} · ${apartado}` : titulo, x });
      }
    }
  }
}
const cuenta = (a) => trozos.filter((t) => t.a === a).length;
console.log(`${trozos.length} fragmentos: ${cuenta('usuario')} de manuales, ${cuenta('equipo')} de documentación técnica`);
if (!cuenta('usuario') || (!soloManuales && !cuenta('equipo'))) throw new Error('Falta una de las dos fuentes; no se genera un índice a medias.');

const tmp = mkdtempSync(join(tmpdir(), 'indice-soporte-'));
writeFileSync(join(tmp, 'worker.js'), `export default { async fetch(req, env) {
  if (req.method !== 'POST') return new Response('ok');
  return Response.json(await env.AI.run('${MODELO}', { text: await req.json() }));
} };`);
writeFileSync(join(tmp, 'wrangler.toml'), 'name = "indexador-local"\nmain = "worker.js"\ncompatibility_date = "2026-09-01"\n[ai]\nbinding = "AI"\n');
const wrangler = join(RAIZ, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const puerto = 8791;
const dev = spawn(process.execPath, [wrangler, 'dev', '--config', join(tmp, 'wrangler.toml'), '--port', String(puerto), '--ip', '127.0.0.1', '--show-interactive-dev-session=false'], { stdio: 'ignore' });
const url = `http://127.0.0.1:${puerto}/`;
try {
  for (let i = 0; ; i++) {
    if (await fetch(url).then((r) => r.ok, () => false)) break;
    if (i > 60) throw new Error('wrangler dev no arranca. ¿Tienes sesión? (npx wrangler login)');
    await new Promise((r) => setTimeout(r, 1000));
  }
  for (let i = 0; i < trozos.length; i += 24) {
    const lote = trozos.slice(i, i + 24);
    const r = await fetch(url, { method: 'POST', body: JSON.stringify(lote.map((t) => `${t.t}\n${t.x}`)) });
    const { data } = await r.json();
    if (!r.ok || data?.length !== lote.length) throw new Error(`Workers AI no devolvió los vectores (${r.status})`);
    lote.forEach((t, k) => {
      const n = Math.hypot(...data[k]);
      t.v = Buffer.from(Int8Array.from(data[k], (c) => Math.round((c / n) * 127)).buffer).toString('base64');
    });
  }
} finally {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(dev.pid), '/T', '/F'], { stdio: 'ignore' });
  else dev.kill();
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* wrangler puede tardar en soltar la carpeta */ }
}

function resolverNamespace(esQA) {
  const config = readFileSync(join(RAIZ, esQA ? 'qa/wrangler.qa.toml' : 'wrangler.toml'), 'utf8');
  const seccion = config.match(
    esQA
      ? /\[\[kv_namespaces\]\][\s\S]*?(?=\n\[\[|\n\[|$)/
      : /\[\[env\.production\.kv_namespaces\]\][\s\S]*?(?=\n\[\[|\n\[|$)/,
  )?.[0];
  const namespace = seccion?.match(/binding = "TICKETS_KV"[\s\S]*?id = "([0-9a-f]+)"/)?.[1];
  if (!namespace) {
    throw new Error(`No encuentro el namespace ${esQA ? 'de QA en qa/wrangler.qa.toml' : 'de producción en wrangler.toml'}`);
  }
  return namespace;
}

if (soloManuales && (publicarProduccion || publicarQA)) {
  const namespace = resolverNamespace(publicarQA);
  const prev = spawnSync(process.execPath, [wrangler, 'kv', 'key', 'get', CLAVE, '--namespace-id', namespace, '--remote'], {
    cwd: RAIZ,
    encoding: 'utf8',
    maxBuffer: 64e6,
  });
  if (prev.status === 0 && prev.stdout) {
    try {
      const previo = JSON.parse(prev.stdout);
      if (previo?.modelo === MODELO && Array.isArray(previo.trozos)) {
        const equipoPrevio = previo.trozos.filter((t) => t.a === 'equipo');
        trozos.push(...equipoPrevio);
        console.log(`Preservados ${equipoPrevio.length} fragmentos de documentación técnica desde KV.`);
      }
    } catch { /* si el valor previo no es JSON válido, seguimos solo con manuales */ }
  }
}

mkdirSync(join(RAIZ, '.conocimiento'), { recursive: true });
const salida = join(RAIZ, '.conocimiento', 'indice.json');
const json = JSON.stringify({ modelo: MODELO, trozos });
writeFileSync(salida, json);
console.log(`Índice generado: ${salida} (${Math.round(json.length / 1024)} KB)`);

if (publicarProduccion || publicarQA) {
  const esQA = publicarQA;
  const namespace = resolverNamespace(esQA);
  const destino = esQA ? 'QA' : 'producción';
  console.log(`Publicando el índice en KV de ${destino}.`);
  const p = spawnSync(process.execPath, [wrangler, 'kv', 'key', 'put', CLAVE, '--path', salida, '--namespace-id', namespace, '--remote'], { cwd: RAIZ, stdio: 'inherit' });
  process.exit(p.status ?? 1);
}
