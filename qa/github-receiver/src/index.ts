/**
 * Receptor público mínimo de GitHub para QA.
 *
 * Solo autentica y filtra. La entrega atraviesa el service binding privado
 * SOPORTE_QA y llega a POST /webhooks/github del Worker de soporte de QA.
 */

const RUTA_PUBLICA = '/webhooks/github';
const URL_INTERNA_QA = 'https://soporte-qa.internal/webhooks/github';
// GitHub permite payloads mayores, pero issues/comentarios no necesitan más.
// 1 MiB se enforce al leer el stream; Content-Length es solo un corte temprano.
const MAXIMO_CUERPO_BYTES = 1_048_576;

type EventoPermitido = 'issues' | 'issue_comment';

class CuerpoExcedido extends Error {}

function respuestaVacia(status: number): Response {
  return new Response(null, { status });
}

function eventoPermitido(evento: string | null): evento is EventoPermitido {
  return evento === 'issues' || evento === 'issue_comment';
}

function entregaSaneada(entrega: string | null): string | null {
  return entrega && /^[0-9a-f-]{36}$/i.test(entrega) ? entrega.toLowerCase() : null;
}

/** Nunca registra payload, cabeceras, firma, secreto ni detalles del destino. */
function registrar(entrega: string | null, evento: string, status: number): void {
  console.log(JSON.stringify({
    nombre: 'github_receiver_entrega',
    entrega: entregaSaneada(entrega),
    evento,
    status,
  }));
}

function hexABytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
  const bytes = new Uint8Array(32);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function firmaValida(
  cuerpo: Uint8Array,
  cabecera: string | null,
  secreto: string,
): Promise<boolean> {
  if (!cabecera?.startsWith('sha256=') || !secreto) return false;
  const firma = hexABytes(cabecera.slice('sha256='.length));
  if (!firma) return false;

  const clave = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secreto),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  return crypto.subtle.verify('HMAC', clave, firma, cuerpo);
}

async function leerCuerpoLimitado(request: Request): Promise<Uint8Array> {
  const declarado = request.headers.get('Content-Length');
  if (declarado && /^\d+$/.test(declarado) && Number(declarado) > MAXIMO_CUERPO_BYTES) {
    throw new CuerpoExcedido();
  }
  if (!request.body) return new Uint8Array();

  const lector = request.body.getReader();
  const partes: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await lector.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAXIMO_CUERPO_BYTES) {
      await lector.cancel().catch(() => undefined);
      throw new CuerpoExcedido();
    }
    partes.push(value);
  }

  const cuerpo = new Uint8Array(total);
  let desplazamiento = 0;
  for (const parte of partes) {
    cuerpo.set(parte, desplazamiento);
    desplazamiento += parte.byteLength;
  }
  return cuerpo;
}

function esRegistro(valor: unknown): valor is Record<string, unknown> {
  return typeof valor === 'object' && valor !== null && !Array.isArray(valor);
}

function repositorioAutorizado(payload: unknown, env: Env): boolean {
  if (!esRegistro(payload) || !esRegistro(payload.repository)) return false;
  return payload.repository.id === Number(env.GITHUB_REPO_ID)
    && payload.repository.full_name === env.GITHUB_REPO_FULL_NAME;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== 'POST' || new URL(request.url).pathname !== RUTA_PUBLICA) {
      return respuestaVacia(404);
    }

    const cabeceraFirma = request.headers.get('X-Hub-Signature-256');
    if (!env.GITHUB_WEBHOOK_SECRET || !cabeceraFirma) return respuestaVacia(401);

    let cuerpo: Uint8Array;
    try {
      cuerpo = await leerCuerpoLimitado(request);
    } catch (error) {
      if (error instanceof CuerpoExcedido) return respuestaVacia(413);
      console.warn(JSON.stringify({ nombre: 'github_receiver_rechazo', motivo: 'lectura' }));
      return respuestaVacia(400);
    }

    let valida: boolean;
    try {
      valida = await firmaValida(cuerpo, cabeceraFirma, env.GITHUB_WEBHOOK_SECRET);
    } catch {
      valida = false;
    }
    if (!valida) {
      // Antes de verificar no se confía ni siquiera en evento o ID de entrega.
      console.warn(JSON.stringify({ nombre: 'github_receiver_rechazo', motivo: 'firma' }));
      return respuestaVacia(401);
    }

    const eventoRecibido = request.headers.get('X-GitHub-Event');
    const entrega = request.headers.get('X-GitHub-Delivery');
    if (eventoRecibido === 'ping') {
      // Decisión explícita: ping autenticado se reconoce localmente; no prueba
      // que el service binding ni la ruta real de entregas estén operativos.
      registrar(entrega, 'ping', 204);
      return respuestaVacia(204);
    }
    if (!eventoPermitido(eventoRecibido)) {
      registrar(entrega, 'otro', 204);
      return respuestaVacia(204);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(cuerpo));
    } catch {
      registrar(entrega, eventoRecibido, 400);
      return respuestaVacia(400);
    }
    if (!repositorioAutorizado(payload, env)) {
      registrar(entrega, eventoRecibido, 403);
      return respuestaVacia(403);
    }

    const cabeceras = new Headers({
      'Content-Type': request.headers.get('Content-Type') ?? 'application/json',
      'X-Hub-Signature-256': cabeceraFirma,
      'X-GitHub-Event': eventoRecibido,
      'X-GitHub-Delivery': entrega ?? '',
    });

    try {
      const destino = await env.SOPORTE_QA.fetch(URL_INTERNA_QA, {
        method: 'POST',
        headers: cabeceras,
        body: cuerpo,
        redirect: 'manual',
      });
      if (destino.body) await destino.body.cancel().catch(() => undefined);
      const status = destino.status >= 200 && destino.status <= 299
        ? destino.status
        : destino.status >= 400 && destino.status <= 599 ? destino.status : 502;
      registrar(entrega, eventoRecibido, status);
      return respuestaVacia(status);
    } catch {
      registrar(entrega, eventoRecibido, 502);
      return respuestaVacia(502);
    }
  },
} satisfies ExportedHandler<Env>;
