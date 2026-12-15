import { Hono, type Context } from 'hono';
import { aceptarResolucion, confirmarAlta, leerDetalle, responderTicket } from '../routes/tickets';
import { aplicarEventoCoordinado } from '../routes/webhooks';
import { crearIssue, FalloAntesDeCrearIssue, reconciliarIssue, type DatosIssue } from './github';
import type { Env, Plataforma, Ticket, Variables } from '../types';

export type ResultadoAlta = { tipo: 'creada' | 'existente'; numeroIssue: number } | { tipo: 'pendiente' };
type ReciboAlta = { tipo: 'creando' | 'pendiente' | 'registrada'; edicion: string; fecha: string; numeroIssue?: number };
type Aceptacion = { fecha: string; cierre: string | null };
type Operacion = 'alta' | 'respuesta' | 'aceptacion' | 'evento' | 'detalle';
type Origen = { user_id: string; plataforma: Plataforma };
type DatosInternos = { id: string; usuario: Origen; cuerpo: Record<string, any> };
type ContextoInterno = { Bindings: Env; Variables: Variables & { operacion: DatosInternos; coord: CoordinacionTicket } };
export type ContextoCoordinado = Context<ContextoInterno>;
const noDisponible = () => Response.json({ error: 'El seguimiento no está disponible temporalmente.' }, { status: 503 });

export async function coordinar(env: Env, id: string, operacion: Operacion, datos: object): Promise<Response> {
  const binding = env.COORDINACION_TICKET;
  if (!binding) return noDisponible();
  try {
    const stub = binding.get(binding.idFromName(id));
    return await stub.fetch(`https://coordinacion.invalid/${operacion}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...datos, id }),
    });
  } catch {
    return noDisponible();
  }
}

export async function huella(valor: unknown): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(valor)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Un objeto privado por ticket. Solo persiste recibos, fechas, huellas e identificadores. */
export class CoordinacionTicket {
  private cola: Promise<void> = Promise.resolve();
  private estado: Pick<DurableObjectState, 'storage' | 'waitUntil'>;
  private env: Env;
  private app = new Hono<ContextoInterno>();

  constructor(estado: Pick<DurableObjectState, 'storage' | 'waitUntil'>, env: Env) {
    this.estado = estado;
    this.env = env;
    this.app.use('*', async (c, next) => {
      c.set('coord', this);
      c.set('operacion', await c.req.json<DatosInternos>());
      await next();
    });
    this.app.post('/alta', confirmarAlta);
    this.app.post('/respuesta', responderTicket);
    this.app.post('/aceptacion', aceptarResolucion);
    this.app.post('/evento', aplicarEventoCoordinado);
    this.app.post('/detalle', leerDetalle);
    this.app.onError(() => noDisponible());
  }

  fetch(request: Request): Promise<Response> {
    // Serialización de las mutaciones de este objeto, no un bloqueo global de Cloudflare.
    // Los recibos sobreviven a una evicción; la cola solo ordena las peticiones vivas.
    const atender = async () => this.app.fetch(request, this.env, {
      waitUntil: (tarea: Promise<unknown>) => this.estado.waitUntil(tarea),
      passThroughOnException() {},
      props: {},
    });
    // Una lectura no muta nada: no espera a que termine una llamada a GitHub.
    if (new URL(request.url).pathname === '/detalle') return atender();
    const resultado = this.cola.then(atender);
    this.cola = resultado.then(() => undefined, () => undefined);
    return resultado;
  }

  async reservar(clave: string): Promise<boolean> {
    const almacen = this.estado.storage;
    if (await almacen.get(clave)) return false;
    await almacen.put(clave, true);
    return true;
  }

  async tieneRecibo(clave: string): Promise<boolean> {
    return !!await this.estado.storage.get(clave);
  }

  async hayAlta(): Promise<boolean> {
    return this.tieneRecibo('alta');
  }

  async fechaAlta(): Promise<string> {
    return (await this.estado.storage.get<ReciboAlta>('alta'))?.fecha ?? new Date().toISOString();
  }

  async alta(id: string, edicion: string, fecha: string, datos: DatosIssue): Promise<ResultadoAlta> {
    const almacen = this.estado.storage;
    const previo = await almacen.get<ReciboAlta>('alta');
    if (previo) {
      if (previo.edicion !== edicion) return { tipo: 'pendiente' };
      const numeroIssue = previo.numeroIssue ?? await reconciliarIssue(this.env, id).catch(() => undefined);
      if (numeroIssue === undefined) return { tipo: 'pendiente' };
      if (previo.numeroIssue === undefined) await almacen.put('alta', { ...previo, tipo: 'registrada', numeroIssue });
      return { tipo: 'existente', numeroIssue };
    }
    await almacen.put('alta', { tipo: 'creando', edicion, fecha } satisfies ReciboAlta);
    let numeroIssue: number;
    try {
      numeroIssue = await crearIssue(this.env, datos);
    } catch (error) {
      if (error instanceof FalloAntesDeCrearIssue) {
        await almacen.delete('alta');
        throw error;
      }
      await almacen.put('alta', { tipo: 'pendiente', edicion, fecha } satisfies ReciboAlta);
      return { tipo: 'pendiente' };
    }
    await almacen.put('alta', { tipo: 'registrada', edicion, fecha, numeroIssue } satisfies ReciboAlta);
    return { tipo: 'creada', numeroIssue };
  }

  async fichaActual(ficha: { ticket_id: string; mutacion_id?: string }): Promise<boolean> {
    const marca = await this.estado.storage.get<string>('ficha');
    return !marca || ficha.mutacion_id === marca;
  }

  async marcarEscritura(): Promise<string> {
    const marca = crypto.randomUUID();
    await this.estado.storage.put('ficha', marca);
    return marca;
  }

  async prepararRespuesta(texto: string): Promise<string | null> {
    const clave = `respuesta:${await huella(texto)}`;
    return await this.reservar(clave) ? clave : null;
  }

  async terminarRespuesta(clave: string): Promise<void> {
    await this.estado.storage.delete(clave);
  }

  async estadoComentario(id: number): Promise<'pendiente' | 'aplicado' | undefined> {
    return this.estado.storage.get(`comentario:${id}`);
  }

  async reservarComentario(id: number): Promise<string> {
    const marca = crypto.randomUUID();
    await this.estado.storage.put({ ficha: marca, [`comentario:${id}`]: 'pendiente' });
    return marca;
  }

  async terminarComentario(id: number): Promise<void> {
    await this.estado.storage.put(`comentario:${id}`, 'aplicado');
  }

  async entregaAplicada(entrega: string): Promise<boolean> {
    return !!entrega && !!await this.estado.storage.get(`entrega:${entrega}`);
  }

  async terminarEntrega(entrega: string, reapertura?: number): Promise<void> {
    if (reapertura && reapertura > (await this.estado.storage.get<number>('apertura') ?? 0)) {
      await this.estado.storage.put('apertura', reapertura);
    }
    if (entrega) await this.estado.storage.put(`entrega:${entrega}`, true);
  }

  async guardarAceptacion(ticket: Ticket): Promise<Aceptacion> {
    const cierre = Date.parse(ticket.cerrada_at ?? '');
    const recibo = { fecha: new Date().toISOString(), cierre: Number.isFinite(cierre) ? new Date(cierre).toISOString() : null };
    await this.estado.storage.put({ aceptacion: recibo, [`aceptacion:${recibo.cierre ?? 'sin-fecha'}`]: recibo });
    return recibo;
  }

  async aceptacionVigente(ticket: Ticket): Promise<Aceptacion | undefined> {
    if (ticket.confirmada_at) return { fecha: ticket.confirmada_at, cierre: ticket.cerrada_at ?? null };
    const almacen = this.estado.storage;
    const cierre = Date.parse(ticket.cerrada_at ?? '');
    if (Number.isFinite(cierre)) {
      const exacta = await almacen.get<Aceptacion>(`aceptacion:${new Date(cierre).toISOString()}`);
      if (exacta) return exacta;
    }
    const ultima = await almacen.get<Aceptacion>('aceptacion');
    if (!ultima) return;
    const apertura = await almacen.get<number>('apertura') ?? 0;
    if (apertura <= Date.parse(ultima.fecha) || Date.parse(ticket.updated_at) < apertura ||
        (ticket.cerrada_at && Date.parse(ticket.cerrada_at) < apertura)) return ultima;
  }
}
