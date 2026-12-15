import { Hono, type Context } from 'hono';
import { aceptarResolucion, confirmarAlta, leerDetalle, responderTicket } from '../routes/tickets';
import { aplicarEventoCoordinado } from '../routes/webhooks';
import { crearIssue, FalloAntesDeCrearIssue, reconciliarIssue, type DatosIssue } from './github';
import type { CambioDeEstado, RegistroDeTicket, TicketBase } from './storage';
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

const REPARAR_MS = 60_000;
const CONSERVAR_COPIA_MS = 10 * 60_000;
const MAX_CAMBIOS = 50;

/**
 * Un objeto privado por ticket. Persiste recibos, fechas, huellas e
 * identificadores y, solo mientras KV se propaga, una copia de la última ficha.
 */
export class CoordinacionTicket implements RegistroDeTicket {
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

  /** La ficha que devuelve KV, salvo que sea anterior a la última escrita aquí. */
  async fichaVigente(enKv: TicketBase | null): Promise<TicketBase | null> {
    const marca = await this.estado.storage.get<string>('ficha');
    if (!marca || enKv?.mutacion_id === marca) return enKv;
    return await this.estado.storage.get<TicketBase>('ficha-copia') ?? enKv;
  }

  /** La ficha y los recibos de su operación se guardan juntos o no se guardan. */
  async guardarFicha(ficha: TicketBase, recibos: Record<string, string> = {}): Promise<void> {
    await this.estado.storage.put({ ...recibos, ficha: ficha.mutacion_id, 'ficha-copia': ficha });
    await this.estado.storage.setAlarm(Date.now() + REPARAR_MS);
  }

  async cambiosDeEstado(): Promise<CambioDeEstado[]> {
    return await this.estado.storage.get<CambioDeEstado[]>('cambios') ?? [];
  }

  async anotarCambioDeEstado(cambio: CambioDeEstado): Promise<void> {
    const cambios = await this.cambiosDeEstado();
    if (cambios.some(c => c.fecha === cambio.fecha && c.estado === cambio.estado)) return;
    await this.estado.storage.put('cambios', [...cambios, cambio].sort((x, y) => x.fecha - y.fecha).slice(-MAX_CAMBIOS));
  }

  /** Repite en KV una ficha que no llegó y retira la copia cuando ya no hace falta. */
  alarm(): Promise<void> {
    const tarea = this.cola.then(async () => {
      const almacen = this.estado.storage;
      const copia = await almacen.get<TicketBase>('ficha-copia');
      if (!copia) return;
      const clave = `ticket:${copia.ticket_id}`;
      const enKv = await this.env.TICKETS_KV.get<TicketBase>(clave, 'json').catch(() => null);
      const retirar = Date.parse(copia.updated_at) + CONSERVAR_COPIA_MS;
      if (enKv?.mutacion_id === copia.mutacion_id) {
        if (Date.now() >= retirar) await almacen.delete('ficha-copia');
        else await almacen.setAlarm(retirar);
        return;
      }
      await this.env.TICKETS_KV.put(clave, JSON.stringify(copia)).catch(() => undefined);
      await almacen.setAlarm(Date.now() + REPARAR_MS);
    });
    this.cola = tarea.catch(() => undefined);
    return tarea;
  }

  /** Momento en que se intentó publicar este texto sin conocer aún el resultado. */
  async intentoDeRespuesta(texto: string): Promise<{ clave: string; desde?: string }> {
    const clave = `respuesta:${await huella(texto)}`;
    const desde = await this.estado.storage.get<string | true>(clave);
    return { clave, desde: desde === true ? new Date(0).toISOString() : desde };
  }

  async anotarIntento(clave: string): Promise<void> {
    await this.estado.storage.put(clave, new Date().toISOString());
  }

  async terminarRespuesta(clave: string): Promise<void> {
    await this.estado.storage.delete(clave);
  }

  async comentarioAplicado(id: number): Promise<boolean> {
    return await this.estado.storage.get(`comentario:${id}`) === 'aplicado';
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
