/**
 * Persistencia en Cloudflare KV.
 *
 * Claves:
 *   usuario:<user_id>         -> Usuario
 *   email:<email>             -> user_id            (para el login)
 *   ticket:<ticket_id>        -> Ticket (incluye las respuestas del equipo)
 *   analisis:<ticket_id>      -> resultado y primera respuesta automáticos
 *   analisis-reserva:<id>     -> fallo de persistencia de la primera respuesta
 *   estado-inicial:<usuario>:<id>:<orden>:<entrega>:<estado> -> cambio de estado sin respuesta
 *   resolucion-confirmada:<id>:<cierre> -> fecha de aceptación del cierre
 *   confirmacion:<ticket_id>  -> comprobante si GitHub abrió el issue pero falló la ficha
 *   issue:<numero>            -> ticket_id          (para el webhook)
 *   ticket-usuario:<usuario>:<orden>:<id> -> índice de historial por ticket
 *   tickets-usuario:<user_id> -> índice de historial legado, solo lectura
 *   borrador:<ticket_id>      -> BorradorTicket     (TTL corto)
 *   ratelimit:<user_id>:<dia> -> contador
 *   ratelimit:msticket:<ip>:<hora> -> contador
 *
 * KV es de consistencia eventual: sirve para el mapeo, pero como contador de
 * rate limiting puede burlarse con peticiones en paralelo. Si eso llega a
 * importar, el contador deberia moverse a Durable Objects o D1.
 */

import { RANGO_ESTADO } from '../types';
import { ACUSE_SIN_RESULTADO } from '../utils/agente';
import type {
  BorradorTicket,
  ContextoApp,
  EstadoAnalisis,
  EstadoTicket,
  RespuestaTicket,
  Ticket,
  Usuario,
} from '../types';

/** El borrador solo tiene que sobrevivir a la confirmacion del usuario. */
const TTL_BORRADOR_SEGUNDOS = 60 * 30;
const TTL_CONFIRMACION_SEGUNDOS = 60 * 60 * 24;

// Margen para que termine waitUntil y se propague el resultado de KV.
const PLAZO_RESULTADO_MS = 120_000;
const MAX_CLAVES_POR_LECTURA = 100;

interface ResultadoAnalisis {
  analisis_estado: Exclude<EstadoAnalisis, 'pendiente'>;
  respuesta: RespuestaTicket;
}

export type TicketBase = Ticket & { mutacion_id?: string; enviada_manual?: true; analisis_desde?: string; estado_desde?: number };
export type CambioDeEstado = { estado: EstadoTicket; fecha: number };

/**
 * Memoria fuerte de un ticket, que aporta su coordinador. KV puede devolver
 * durante un rato la versión anterior; quien muta un ticket decide con esto.
 */
export interface RegistroDeTicket {
  fichaVigente(enKv: TicketBase | null): Promise<TicketBase | null>;
  guardarFicha(ficha: TicketBase, recibos?: Record<string, string>): Promise<void>;
  cambiosDeEstado(): Promise<CambioDeEstado[]>;
  anotarCambioDeEstado(cambio: CambioDeEstado): Promise<void>;
}

/** Une los cambios ya visibles en KV con los que conoce el coordinador. */
function unirCambios(enKv: CambioDeEstado[], propios: CambioDeEstado[]): CambioDeEstado[] {
  const porFecha = new Map<number, EstadoTicket>();
  for (const { estado, fecha } of [...enKv, ...propios]) {
    const previo = porFecha.get(fecha);
    // Igual que en KV: una fecha idéntica conserva el estado más avanzado.
    if (!previo || RANGO_ESTADO[estado] > RANGO_ESTADO[previo]) porFecha.set(fecha, estado);
  }
  return [...porFecha].map(([fecha, estado]) => ({ estado, fecha })).sort((a, b) => b.fecha - a.fecha);
}

export interface ConfirmacionPendiente {
  ticket: Ticket & { github_issue_number: number; descripcion: string; pasos_reproduccion: string[] };
  contexto: ContextoApp;
}

function prefijoIndiceUsuario(userId: string): string {
  return `ticket-usuario:${encodeURIComponent(userId)}:`;
}

function claveIndiceUsuario(ticket: Ticket): string {
  const orden = ordenCronologicoInverso(Date.parse(ticket.created_at));
  return `${prefijoIndiceUsuario(ticket.user_id)}${orden}:${ticket.ticket_id}`;
}

function ordenCronologicoInverso(fecha: number): string {
  // KV lista por nombre. El tiempo invertido deja lo más reciente primero.
  return String(Number.MAX_SAFE_INTEGER - Math.max(0, fecha || 0)).padStart(16, '0');
}

function prefijoCambiosDeEstado(userId: string): string {
  return `estado-inicial:${encodeURIComponent(userId)}:`;
}

function fechaEstadoEnFicha(ticket: TicketBase): number | undefined {
  return ticket.estado_desde ?? (RANGO_ESTADO[ticket.estado] > RANGO_ESTADO.analizada
    ? Date.parse(ticket.updated_at) || 0
    : undefined);
}

function proyectarEstado(
  ticket: TicketBase, analisis: EstadoAnalisis | undefined, cambios: CambioDeEstado[],
): Pick<Ticket, 'estado' | 'cerrada_at' | 'confirmada_at' | 'updated_at'> {
  let estado = ticket.estado === 'enviada' && !ticket.enviada_manual && analisis === 'completado'
    ? 'analizada'
    : ticket.estado;
  let cerrada_at = ticket.estado === 'resuelta' ? ticket.cerrada_at : null;
  let updated_at = ticket.updated_at;
  const desde = fechaEstadoEnFicha(ticket);
  const hayFecha = cambios.some(cambio => cambio.fecha > 0);
  // El registro permite aplicar toda la secuencia, incluido un regreso
  // explícito a enviada seguido de analizada.
  for (const cambio of [...cambios].sort((a, b) => a.fecha - b.fecha)) {
    if (cambio.fecha === 0 && (hayFecha || desde !== undefined)) continue;
    if (desde !== undefined && (cambio.fecha < desde ||
      (cambio.fecha === desde && RANGO_ESTADO[cambio.estado] <= RANGO_ESTADO[estado]))) continue;
    if (cambio.estado === 'analizada' && (RANGO_ESTADO[estado] > RANGO_ESTADO.analizada ||
      (analisis !== 'completado' && analisis !== undefined))) continue;
    if (cambio.estado === 'enviada' && estado === 'resuelta') continue;
    const fecha = cambio.fecha ? new Date(cambio.fecha).toISOString() : null;
    cerrada_at = cambio.estado === 'resuelta' ? cerrada_at ?? fecha : null;
    estado = cambio.estado;
    if (fecha && fecha > updated_at) updated_at = fecha;
  }
  return {
    estado,
    cerrada_at,
    confirmada_at: estado === 'resuelta' && ticket.confirmada_at &&
      (!cerrada_at || ticket.confirmada_at >= cerrada_at)
      ? ticket.confirmada_at
      : null,
    updated_at,
  };
}

function claveConfirmacionResolucion(ticketId: string, cerradaAt?: string | null): string {
  const cierre = Date.parse(cerradaAt ?? '');
  return `resolucion-confirmada:${ticketId}:${Number.isFinite(cierre) ? cierre : 'sin-fecha'}`;
}

function clavesConfirmacionResolucion(ticket: Ticket): string[] {
  if (ticket.estado !== 'resuelta' || ticket.confirmada_at) return [];
  return [...new Set([
    claveConfirmacionResolucion(ticket.ticket_id, ticket.cerrada_at),
    claveConfirmacionResolucion(ticket.ticket_id),
  ])];
}

function fechaUltimaApertura(ticket: TicketBase, cambios: CambioDeEstado[]): number {
  const abiertaEnFicha = ticket.estado === 'revision' || ticket.estado === 'curso';
  return cambios.reduce(
    (fecha, cambio) => cambio.estado === 'revision' || cambio.estado === 'curso'
      ? Math.max(fecha, cambio.fecha)
      : fecha,
    abiertaEnFicha ? fechaEstadoEnFicha(ticket) ?? 0 : 0,
  );
}

function aplicarConfirmacionResolucion(
  ticket: Ticket, confirmaciones: Map<string, string | null>, ultimaApertura: number,
): Ticket {
  if (ticket.confirmada_at || ticket.estado !== 'resuelta') return ticket;
  const confirmacionExacta = ticket.cerrada_at
    ? confirmaciones.get(claveConfirmacionResolucion(ticket.ticket_id, ticket.cerrada_at))
    : null;
  // La confirmación sin fecha sigue perteneciendo al cierre cuando GitHub
  // aporta la fecha más tarde, siempre que no haya una reapertura intermedia.
  const provisional = confirmaciones.get(claveConfirmacionResolucion(ticket.ticket_id));
  const fecha = confirmacionExacta ?? (provisional && Date.parse(provisional) > ultimaApertura ? provisional : null);
  if (!fecha) return ticket;
  return {
    ...ticket,
    confirmada_at: fecha,
    updated_at: fecha > ticket.updated_at ? fecha : ticket.updated_at,
  };
}

function componerTicket(
  ticket: TicketBase,
  resultado: ResultadoAnalisis | null,
  cambios: CambioDeEstado[],
): Ticket {
  const estado = proyectarEstado(ticket, resultado?.analisis_estado ?? ticket.analisis_estado, cambios);
  if (!resultado) return { ...ticket, ...estado };
  const { analisis_estado, respuesta } = resultado;
  const respuestas = [...(ticket.respuestas ?? []), respuesta]
    .sort((a, b) => a.fecha.localeCompare(b.fecha))
    .slice(-50);
  return {
    ...ticket,
    ...estado,
    analisis_estado,
    updated_at: respuesta.fecha > estado.updated_at ? respuesta.fecha : estado.updated_at,
    respuestas,
  };
}

async function reintentarEscritura(escribir: () => Promise<void>): Promise<void> {
  for (let intento = 1; intento <= 3; intento++) {
    try {
      await escribir();
      return;
    } catch (error) {
      if (intento === 3) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, 1_100));
    }
  }
}

export class Almacen {
  constructor(private kv: KVNamespace, private registro?: RegistroDeTicket) {}

  // --- Usuarios -------------------------------------------------------------

  async obtenerUsuario(userId: string): Promise<Usuario | null> {
    return this.kv.get<Usuario>(`usuario:${userId}`, 'json');
  }

  async obtenerUsuarioPorEmail(email: string): Promise<Usuario | null> {
    const userId = await this.kv.get(`email:${email.toLowerCase()}`, 'text');
    return userId ? this.obtenerUsuario(userId) : null;
  }

  async guardarUsuario(usuario: Usuario): Promise<void> {
    await this.kv.put(`usuario:${usuario.user_id}`, JSON.stringify(usuario));
    // Sin este guardia, los usuarios sin correo compartian todos la clave
    // `email:` y el ultimo en registrarse se llevaba la de los demas.
    if (usuario.email) {
      await this.kv.put(`email:${usuario.email.toLowerCase()}`, usuario.user_id);
    }
  }

  /**
   * Retira el indice `email:` de un correo que ya no es el del usuario.
   *
   * Sin esto, cambiar el correo dejaba el indice viejo apuntando al mismo
   * user_id: buscar por la direccion anterior lo seguiria encontrando, que es
   * justo lo contrario de lo que quiere quien la ha cambiado.
   */
  async retirarIndiceEmail(email: string, userId: string): Promise<void> {
    const clave = `email:${email.toLowerCase()}`;
    // Solo se borra si de verdad apunta a este usuario: si otro se ha
    // registrado despues con ese correo, su indice no se toca.
    const actual = await this.kv.get(clave, 'text');
    if (actual === userId) await this.kv.delete(clave);
  }

  /**
   * user_id al que quedo vinculada una instalacion de la app. Es lo que permite
   * reconocer al mismo ganadero cuando Google le da un purchase_token nuevo.
   */
  async obtenerUsuarioPorInstalacion(instalacionId: string): Promise<string | null> {
    return this.kv.get(`instalacion:${instalacionId}`, 'text');
  }

  async vincularInstalacion(instalacionId: string, userId: string): Promise<void> {
    await this.kv.put(`instalacion:${instalacionId}`, userId);
  }

  // --- Borradores (previos a la confirmacion del usuario) -------------------

  async guardarBorrador(borrador: BorradorTicket, userId: string): Promise<void> {
    await this.kv.put(
      `borrador:${borrador.ticket_id}`,
      JSON.stringify({ ...borrador, user_id: userId }),
      { expirationTtl: TTL_BORRADOR_SEGUNDOS },
    );
  }

  async obtenerBorrador(
    ticketId: string,
  ): Promise<(BorradorTicket & { user_id: string }) | null> {
    return this.kv.get(`borrador:${ticketId}`, 'json');
  }

  async borrarBorrador(ticketId: string): Promise<void> {
    await this.kv.delete(`borrador:${ticketId}`);
  }

  // --- Tickets --------------------------------------------------------------

  async guardarTicket(ticket: Ticket): Promise<void> {
    const ficha: TicketBase = { ...ticket, analisis_desde: new Date().toISOString() };
    if (this.registro) ficha.mutacion_id = crypto.randomUUID();
    await reintentarEscritura(() => this.kv.put(`ticket:${ticket.ticket_id}`, JSON.stringify(ficha)));
    await this.registro?.guardarFicha(ficha);
  }

  /**
   * Con registro, la ficha queda a salvo antes de tocar KV: si KV falla, la
   * mutación no se pierde ni bloquea las siguientes, y el coordinador la repite.
   */
  private async escribirFicha(ticket: TicketBase, recibos?: Record<string, string>): Promise<void> {
    const escribir = () => this.kv.put(`ticket:${ticket.ticket_id}`, JSON.stringify(ticket));
    if (!this.registro) return escribir();
    ticket.mutacion_id = crypto.randomUUID();
    await this.registro.guardarFicha(ticket, recibos);
    await escribir().catch(() => undefined);
  }

  async guardarConfirmacionPendiente(confirmacion: ConfirmacionPendiente): Promise<void> {
    await this.kv.put(
      `confirmacion:${confirmacion.ticket.ticket_id}`,
      JSON.stringify(confirmacion),
      { expirationTtl: TTL_CONFIRMACION_SEGUNDOS },
    );
  }

  obtenerConfirmacionPendiente(ticketId: string): Promise<ConfirmacionPendiente | null> {
    return this.kv.get<ConfirmacionPendiente>(`confirmacion:${ticketId}`, 'json');
  }

  async indexarTicket(ticket: Ticket): Promise<void> {
    const clave = claveIndiceUsuario(ticket);
    await reintentarEscritura(async () => {
      if (ticket.github_issue_number !== null) {
        const indiceIssue = `issue:${ticket.github_issue_number}`;
        if ((await this.kv.get(indiceIssue, 'text')) !== ticket.ticket_id) {
          await this.kv.put(indiceIssue, ticket.ticket_id);
        }
      }
      if ((await this.kv.get(clave, 'text')) !== ticket.ticket_id) {
        await this.kv.put(clave, ticket.ticket_id);
      }
    });
  }

  async obtenerTicketBase(ticketId: string): Promise<TicketBase | null> {
    const leer = () => this.kv.get<TicketBase>(`ticket:${ticketId}`, 'json');
    if (!this.registro) return leer();
    try {
      return await this.registro.fichaVigente(await leer());
    } catch (error) {
      const propia = await this.registro.fichaVigente(null);
      if (propia) return propia;
      throw error;
    }
  }

  private async guardarReservaVencida(ticket: TicketBase): Promise<ResultadoAnalisis | null> {
    const limite = Date.parse(ticket.analisis_desde ?? ticket.created_at) + PLAZO_RESULTADO_MS;
    if (!(Date.now() >= limite)) return null;
    return this.guardarReservaAnalisis(ticket.ticket_id, new Date(limite).toISOString());
  }

  private async leerResultadoAnalisis(ticket: TicketBase): Promise<ResultadoAnalisis | null> {
    if (ticket.analisis_estado !== 'pendiente') return null;
    const id = ticket.ticket_id;
    return await this.kv.get<ResultadoAnalisis>(`analisis:${id}`, 'json') ??
      await this.kv.get<ResultadoAnalisis>(`analisis-reserva:${id}`, 'json') ??
      this.guardarReservaVencida(ticket);
  }

  private async guardarCambioDeEstado(ticket: TicketBase, cambio: CambioDeEstado, entrega: string): Promise<void> {
    const orden = ordenCronologicoInverso(cambio.fecha);
    const prefijo = prefijoCambiosDeEstado(ticket.user_id);
    const id = encodeURIComponent(ticket.ticket_id);
    const clave = `${prefijo}${id}:${orden}:${entrega}:${cambio.estado}`;
    await this.registro?.anotarCambioDeEstado(cambio);
    // Repetir una entrega escribe la misma clave y nunca el valor de la ficha.
    await reintentarEscritura(async () => {
      if ((await this.kv.get(clave, 'text')) !== '1') await this.kv.put(clave, '1');
    });
  }

  private async leerCambiosDeEstado(
    userId: string, tickets: TicketBase[],
  ): Promise<Map<string, CambioDeEstado[]>> {
    const prefijoUsuario = prefijoCambiosDeEstado(userId);
    const pendientes = new Map(tickets.map(ticket => [encodeURIComponent(ticket.ticket_id), ticket]));
    const porTicket = new Map<string, CambioDeEstado[]>();
    const unico = pendientes.size === 1 ? pendientes.keys().next().value : undefined;
    const prefix = unico === undefined ? prefijoUsuario : `${prefijoUsuario}${unico}:`;
    let cursor: string | undefined;
    let grupoAnterior: string | undefined;
    while (pendientes.size) {
      const pagina = await this.kv.list({ prefix, limit: 1_000, cursor });
      for (const { name } of pagina.keys) {
        const [id, orden, , estado] = name.slice(prefijoUsuario.length).split(':');
        if (!id || !estado || !Object.hasOwn(RANGO_ESTADO, estado)) continue;
        // Las claves agrupan cada ticket y ordenan por fecha descendente.
        if (grupoAnterior !== id && grupoAnterior) pendientes.delete(grupoAnterior);
        grupoAnterior = id;
        const ticket = pendientes.get(id);
        const fecha = Number.MAX_SAFE_INTEGER - Number(orden);
        if (!ticket || !Number.isFinite(fecha)) continue;
        const desde = fechaEstadoEnFicha(ticket);
        if (desde !== undefined && fecha < desde) {
          pendientes.delete(id);
          continue;
        }
        const estadoValido = estado as EstadoTicket;
        const cambios = porTicket.get(ticket.ticket_id) ?? [];
        const anterior = cambios.at(-1);
        // Una fecha idéntica no establece orden. Conservamos el estado más avanzado.
        if (!anterior || anterior.fecha !== fecha) cambios.push({ estado: estadoValido, fecha });
        else if (RANGO_ESTADO[estadoValido] > RANGO_ESTADO[anterior.estado]) anterior.estado = estadoValido;
        porTicket.set(ticket.ticket_id, cambios);
      }
      if (pagina.list_complete) break;
      cursor = pagina.cursor;
    }
    return porTicket;
  }

  private async leerCambiosDelTicket(ticket: TicketBase): Promise<CambioDeEstado[]> {
    const cambios = await this.leerCambiosDeEstado(ticket.user_id, [ticket]);
    const enKv = cambios.get(ticket.ticket_id) ?? [];
    return this.registro ? unirCambios(enKv, await this.registro.cambiosDeEstado()) : enKv;
  }

  private async agregarResultadoAnalisis(ticket: TicketBase): Promise<Ticket> {
    const [resultado, cambios] = await Promise.all([
      this.leerResultadoAnalisis(ticket),
      this.leerCambiosDelTicket(ticket),
    ]);
    return this.agregarConfirmacionResolucion(componerTicket(ticket, resultado, cambios), fechaUltimaApertura(ticket, cambios));
  }

  private async agregarConfirmacionResolucion(ticket: Ticket, ultimaApertura: number): Promise<Ticket> {
    const confirmaciones = await this.leerRegistros<string>(clavesConfirmacionResolucion(ticket));
    return aplicarConfirmacionResolucion(ticket, confirmaciones, ultimaApertura);
  }

  async confirmarResolucion(ticket: Ticket, fecha = new Date().toISOString()): Promise<string> {
    const clave = claveConfirmacionResolucion(ticket.ticket_id, ticket.cerrada_at);
    const existente = ticket.cerrada_at ? await this.kv.get<string>(clave, 'json') : null;
    if (existente) return existente;
    await reintentarEscritura(() => this.kv.put(clave, JSON.stringify(fecha)));
    return fecha;
  }

  async admiteEtiquetaAnalizada(ticketId: string): Promise<boolean | null> {
    const ticket = await this.obtenerTicketBase(ticketId);
    if (!ticket) return null;
    return ticket.estado === 'enviada' &&
      proyectarEstado(ticket, 'completado', await this.leerCambiosDelTicket(ticket)).estado === 'analizada';
  }

  async obtenerTicket(ticketId: string, userId: string): Promise<Ticket | null> {
    const ticket = await this.obtenerTicketBase(ticketId);
    return ticket?.user_id === userId ? this.agregarResultadoAnalisis(ticket) : null;
  }

  /** Añade análisis, cambios de estado y confirmación a una ficha ya leída. */
  completarTicket(ticket: TicketBase): Promise<Ticket> {
    return this.agregarResultadoAnalisis(ticket);
  }

  /** Cerrar o reabrir depende del estado, aunque no se pueda leer la IA. */
  async obtenerTicketConEstado(ticketId: string, userId: string): Promise<Ticket | null> {
    const ticket = await this.obtenerTicketBase(ticketId);
    if (ticket?.user_id !== userId) return null;
    return this.proyectarTicketConEstado(ticket);
  }

  async proyectarTicketConEstado(ticket: TicketBase): Promise<Ticket> {
    const cambios = await this.leerCambiosDelTicket(ticket);
    return this.agregarConfirmacionResolucion(componerTicket(ticket, null, cambios), fechaUltimaApertura(ticket, cambios));
  }

  private async leerRegistros<T>(claves: string[]): Promise<Map<string, T | null>> {
    const lotes = await Promise.all(
      Array.from({ length: Math.ceil(claves.length / MAX_CLAVES_POR_LECTURA) }, (_, i) => {
        const inicio = i * MAX_CLAVES_POR_LECTURA;
        return this.kv.get<T>(claves.slice(inicio, inicio + MAX_CLAVES_POR_LECTURA), 'json');
      }),
    );
    return new Map(lotes.flatMap(lote => [...lote]));
  }

  private async listarIdsIndexados(userId: string, limite: number): Promise<string[]> {
    const prefix = prefijoIndiceUsuario(userId);
    const ids: string[] = [];
    let cursor: string | undefined;
    while (ids.length < limite) {
      const pagina = await this.kv.list({ prefix, limit: Math.min(limite - ids.length, 1_000), cursor });
      for (const { name } of pagina.keys) {
        const separador = name.indexOf(':', prefix.length);
        if (separador >= 0) ids.push(name.slice(separador + 1));
      }
      if (pagina.list_complete) break;
      cursor = pagina.cursor;
    }
    return ids;
  }

  async listarTicketsDeUsuario(userId: string, limite = 50): Promise<Ticket[]> {
    const [indexados, legados] = await Promise.all([
      this.listarIdsIndexados(userId, limite),
      this.kv.get<string[]>(`tickets-usuario:${userId}`, 'json'),
    ]);
    const ids = new Set([...indexados, ...(legados ?? []).slice(0, limite)]);
    const fichas = await this.leerRegistros<TicketBase>(Array.from(ids, id => `ticket:${id}`));
    const tickets = [...fichas.values()]
      .filter((ticket): ticket is TicketBase => ticket?.user_id === userId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || a.ticket_id.localeCompare(b.ticket_id))
      .slice(0, limite);
    const pendientes = tickets.filter(ticket => ticket.analisis_estado === 'pendiente');
    const resultados = await this.leerRegistros<ResultadoAnalisis>(pendientes.map(ticket => `analisis:${ticket.ticket_id}`));
    const sinResultado = pendientes.filter(ticket => !resultados.get(`analisis:${ticket.ticket_id}`));
    const reservas = await this.leerRegistros<ResultadoAnalisis>(
      sinResultado.map(ticket => `analisis-reserva:${ticket.ticket_id}`),
    );
    const cambios = await this.leerCambiosDeEstado(userId, tickets);

    const proyectados = await Promise.all(tickets.map(async (ticket) => {
      const resultado = ticket.analisis_estado === 'pendiente' ?
        resultados.get(`analisis:${ticket.ticket_id}`) ??
          reservas.get(`analisis-reserva:${ticket.ticket_id}`) ??
          await this.guardarReservaVencida(ticket) : null;
      const cambiosDelTicket = cambios.get(ticket.ticket_id) ?? [];
      return {
        ticket: componerTicket(ticket, resultado, cambiosDelTicket),
        ultimaApertura: fechaUltimaApertura(ticket, cambiosDelTicket),
      };
    }));
    const clavesConfirmacion = proyectados.flatMap(({ ticket }) => clavesConfirmacionResolucion(ticket));
    const confirmaciones = await this.leerRegistros<string>(clavesConfirmacion);
    return proyectados.map(({ ticket, ultimaApertura }) =>
      aplicarConfirmacionResolucion(ticket, confirmaciones, ultimaApertura));
  }

  /**
   * Lo usa el webhook: aplica a un ticket lo que ha pasado en su issue.
   *
   * Una entrega que solo cambia el estado va al historial de cambios.
   * Un comentario real puede actualizar el estado junto con su respuesta.
   *
   * Devuelve null si el issue no tiene ticket asociado: pasa con los issues
   * creados a mano en el repo, y no es un error.
   */
  obtenerIdPorIssue(numeroIssue: number): Promise<string | null> {
    return this.kv.get(`issue:${numeroIssue}`, 'text');
  }

  async aplicarEventoDeIssue(
    numeroIssue: number,
    cambios: {
      estado?: EstadoTicket;
      fechaEstado?: number;
      fechaCierre?: number;
      entrega: string;
      analizadaExplicita?: boolean;
      respuesta?: RespuestaTicket;
    },
    base?: TicketBase,
    recibos?: Record<string, string>,
  ): Promise<Ticket | null> {
    const ticketId = base?.ticket_id ?? await this.obtenerIdPorIssue(numeroIssue);
    if (!ticketId) return null;
    const ticket = base ?? await this.obtenerTicketBase(ticketId);
    if (!ticket) return null;
    if (!cambios.respuesta) {
      // La primera respuesta ya determina analizada. El eco de GitHub no
      // puede sustituir una etiqueta humana posterior a ese análisis.
      const ecoDelAnalisis = cambios.estado === 'analizada' && !cambios.analizadaExplicita &&
        ticket.analisis_estado !== undefined;
      if (cambios.estado && !ecoDelAnalisis) {
        await this.guardarCambioDeEstado(ticket, { estado: cambios.estado, fecha: cambios.fechaEstado ?? 0 }, cambios.entrega);
      }
      return this.agregarResultadoAnalisis(ticket).catch(() => ticket);
    }

    const ignorarEstadoAnalizada =
      cambios.estado === 'analizada' &&
      (ticket.analisis_estado === 'pendiente' || ticket.analisis_estado === 'fallido' ||
        RANGO_ESTADO[ticket.estado] > RANGO_ESTADO.analizada);
    const fechaEstado = cambios.fechaEstado ?? Date.now();
    const desde = fechaEstadoEnFicha(ticket);
    if (desde !== undefined) ticket.estado_desde = desde;
    // Un comentario sobre un issue cerrado aporta una respuesta. Su fecha
    // no sustituye al cierre, que solo se registra con el dato de GitHub.
    if (cambios.estado === 'resuelta' && cambios.fechaCierre !== undefined) {
      await this.guardarCambioDeEstado(ticket, { estado: 'resuelta', fecha: cambios.fechaCierre }, '');
    }
    const estado = cambios.estado === 'resuelta' ? undefined : cambios.estado;
    const modificaEstado = estado && !ignorarEstadoAnalizada &&
      (desde === undefined || fechaEstado > desde ||
        (fechaEstado === desde && RANGO_ESTADO[estado] >= RANGO_ESTADO[ticket.estado]));

    if (estado && modificaEstado) {
      ticket.estado = estado;
      ticket.estado_desde = fechaEstado;
      ticket.cerrada_at = null;
      ticket.confirmada_at = null;
    }

    ticket.respuestas = [...(ticket.respuestas ?? []), cambios.respuesta].slice(-50);

    ticket.updated_at = new Date().toISOString();
    await this.escribirFicha(ticket, recibos);
    // La lectura del análisis no invalida un webhook ya aplicado.
    return this.agregarResultadoAnalisis(ticket).catch(() => ticket);
  }

  /**
   * Anade una respuesta a un ticket identificado por su id (no por el numero
   * de issue). La usa el endpoint con el que el usuario contesta desde la app,
   * donde ya se sabe cual es el ticket y quien es su dueno, en lugar de
   * esperar a que el webhook devuelva el comentario: el webhook ignora los
   * mensajes del propio usuario para no duplicarlos.
   */
  async anadirRespuesta(
    ticketId: string,
    respuesta: RespuestaTicket,
    cambios: { estado?: EstadoTicket } = {},
    base?: TicketBase,
  ): Promise<Ticket | null> {
    const ticket = base ?? await this.obtenerTicketBase(ticketId);
    if (!ticket) return null;
    const desde = fechaEstadoEnFicha(ticket);
    if (desde !== undefined) ticket.estado_desde = desde;
    ticket.respuestas = [...(ticket.respuestas ?? []), respuesta].slice(-50);
    // El estado y la respuesta se escriben juntos por lo mismo que en
    // `aplicarEventoDeIssue`: separarlos deja una ventana en la que el usuario
    // ve su mensaje con el estado viejo, o el estado nuevo sin el mensaje.
    if (cambios.estado) {
      ticket.estado = cambios.estado;
      ticket.estado_desde = Date.now();
      if (cambios.estado !== 'resuelta') {
        ticket.cerrada_at = null;
        ticket.confirmada_at = null;
      }
    }
    ticket.updated_at = new Date().toISOString();
    await this.escribirFicha(ticket);
    return this.agregarResultadoAnalisis(ticket).catch(() => ticket);
  }

  async guardarPrimeraRespuesta(
    ticketId: string,
    respuesta: RespuestaTicket,
    analisis_estado: ResultadoAnalisis['analisis_estado'],
  ): Promise<void> {
    const resultado: ResultadoAnalisis = { analisis_estado, respuesta };
    // Los webhooks y el análisis escriben en claves independientes.
    await reintentarEscritura(() => this.kv.put(`analisis:${ticketId}`, JSON.stringify(resultado)));
  }

  async guardarReservaAnalisis(ticketId: string, fecha: string): Promise<ResultadoAnalisis> {
    const reserva: ResultadoAnalisis = {
      analisis_estado: 'fallido',
      respuesta: { autor: 'ia', fecha, texto: ACUSE_SIN_RESULTADO },
    };
    // La reserva tiene su propia clave porque una lectura obsoleta podría
    // desconocer un resultado real cuya escritura ya fue aceptada.
    await this.kv.put(`analisis-reserva:${ticketId}`, JSON.stringify(reserva));
    return reserva;
  }

  /**
   * Cuantas veces el usuario ha respondido «sigue sin funcionar» reabriendo la
   * incidencia desde `resuelta`. Vive en su propia clave a proposito: la toca
   * solo `/responder`; el webhook guarda el ticket completo leyendo una copia
   * que puede ser vieja y, si el contador estuviera dentro del ticket, lo
   * devolveria atras. En clave aparte no corre ese riesgo.
   */
  async contarReabiertas(ticketId: string): Promise<number> {
    const valor = await this.kv.get(`reabiertas:${ticketId}`, 'text');
    return valor ? parseInt(valor, 10) || 0 : 0;
  }

  async incrementarReabiertas(ticketId: string): Promise<number> {
    const siguiente = (await this.contarReabiertas(ticketId)) + 1;
    await this.kv.put(`reabiertas:${ticketId}`, String(siguiente));
    return siguiente;
  }

  // --- Rate limiting --------------------------------------------------------

  /** Devuelve el numero de tickets creados hoy por el usuario (UTC). */
  async contarTicketsDelDia(userId: string): Promise<number> {
    const dia = new Date().toISOString().slice(0, 10);
    const valor = await this.kv.get(`ratelimit:${userId}:${dia}`, 'text');
    return valor ? parseInt(valor, 10) || 0 : 0;
  }

  async incrementarContadorDelDia(userId: string): Promise<void> {
    const dia = new Date().toISOString().slice(0, 10);
    const clave = `ratelimit:${userId}:${dia}`;
    const actual = await this.contarTicketsDelDia(userId);
    // 26h de TTL: cubre el dia (UTC) en curso con margen para husos horarios
    // y evita que el contador viejo se mantenga dos dias completos en KV.
    await this.kv.put(clave, String(actual + 1), { expirationTtl: 60 * 60 * 26 });
  }

  /**
   * Contador por IP y hora para el acunado de claves de Microsoft Store, que es
   * anonimo por necesidad: WinRT necesita el ticket antes de que exista sesion,
   * asi que no hay user_id con el que limitar. Ventana horaria en vez de diaria
   * porque una IP compartida (oficina, NAT de operador) agrupa a mucha gente y
   * un cupo diario la dejaria fuera todo el dia.
   */
  async contarAcunadosDeLaHora(ip: string): Promise<number> {
    const hora = new Date().toISOString().slice(0, 13);
    const valor = await this.kv.get(`ratelimit:msticket:${ip}:${hora}`, 'text');
    return valor ? parseInt(valor, 10) || 0 : 0;
  }

  async incrementarAcunadosDeLaHora(ip: string): Promise<void> {
    const hora = new Date().toISOString().slice(0, 13);
    const clave = `ratelimit:msticket:${ip}:${hora}`;
    const actual = await this.contarAcunadosDeLaHora(ip);
    await this.kv.put(clave, String(actual + 1), { expirationTtl: 60 * 60 * 3 });
  }

  /**
   * Contador aparte para los mensajes que el usuario escribe en incidencias ya
   * abiertas. No comparte cupo con la creacion de tickets: agotar el limite
   * respondiendo a soporte no debe impedirte reportar un fallo nuevo.
   */
  async contarMensajesDelDia(userId: string): Promise<number> {
    const dia = new Date().toISOString().slice(0, 10);
    const valor = await this.kv.get('msgs:' + userId + ':' + dia, 'text');
    return valor ? parseInt(valor, 10) || 0 : 0;
  }

  async incrementarMensajesDelDia(userId: string): Promise<void> {
    const dia = new Date().toISOString().slice(0, 10);
    const actual = await this.contarMensajesDelDia(userId);
    // 26h de TTL: cubre el dia con margen para husos horarios.
    await this.kv.put('msgs:' + userId + ':' + dia, String(actual + 1), {
      expirationTtl: 60 * 60 * 26,
    });
  }
}
