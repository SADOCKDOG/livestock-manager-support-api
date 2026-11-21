/**
 * Persistencia en Cloudflare KV.
 *
 * Claves:
 *   usuario:<user_id>         -> Usuario
 *   email:<email>             -> user_id            (para el login)
 *   ticket:<ticket_id>        -> Ticket (incluye las respuestas del equipo)
 *   analisis:<ticket_id>      -> resultado y primera respuesta automáticos
 *   analisis-reserva:<id>     -> fallo de persistencia de la primera respuesta
 *   issue:<numero>            -> ticket_id          (para el webhook)
 *   tickets-usuario:<user_id> -> string[] (ticket_id, mas reciente primero)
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
  EstadoAnalisis,
  EstadoTicket,
  RespuestaTicket,
  Ticket,
  Usuario,
} from '../types';

/** El borrador solo tiene que sobrevivir a la confirmacion del usuario. */
const TTL_BORRADOR_SEGUNDOS = 60 * 30;

// Margen para que termine waitUntil y se propague el resultado de KV.
const PLAZO_RESULTADO_MS = 120_000;
const MAX_CLAVES_POR_LECTURA = 100;

interface ResultadoAnalisis {
  analisis_estado: Exclude<EstadoAnalisis, 'pendiente'>;
  respuesta: RespuestaTicket;
}

type TicketBase = Ticket & { enviada_manual?: true };

function incorporarResultado(ticket: TicketBase, resultado: ResultadoAnalisis | null): Ticket {
  if (ticket.analisis_estado !== 'pendiente' || !resultado) return ticket;

  const { analisis_estado, respuesta } = resultado;
  const respuestas = [...(ticket.respuestas ?? []), respuesta]
    .sort((a, b) => a.fecha.localeCompare(b.fecha))
    .slice(-50);
  return {
    ...ticket,
    analisis_estado,
    estado: analisis_estado === 'completado' && ticket.estado === 'enviada' && !ticket.enviada_manual
      ? 'analizada'
      : ticket.estado,
    updated_at: respuesta.fecha > ticket.updated_at ? respuesta.fecha : ticket.updated_at,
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
  constructor(private kv: KVNamespace) {}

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
    await reintentarEscritura(() => this.kv.put(`ticket:${ticket.ticket_id}`, JSON.stringify(ticket)));
  }

  async indexarTicket(ticket: Ticket): Promise<void> {
    const clave = `tickets-usuario:${ticket.user_id}`;
    await reintentarEscritura(async () => {
      if (ticket.github_issue_number !== null) {
        const indiceIssue = `issue:${ticket.github_issue_number}`;
        if ((await this.kv.get(indiceIssue, 'text')) !== ticket.ticket_id) {
          await this.kv.put(indiceIssue, ticket.ticket_id);
        }
      }
      const lista = (await this.kv.get<string[]>(clave, 'json')) ?? [];
      if (!lista.includes(ticket.ticket_id)) {
        lista.unshift(ticket.ticket_id);
        await this.kv.put(clave, JSON.stringify(lista.slice(0, 200)));
      }
    });
  }

  obtenerTicketBase(ticketId: string): Promise<TicketBase | null> {
    return this.kv.get<TicketBase>(`ticket:${ticketId}`, 'json');
  }

  private async guardarReservaVencida(ticket: TicketBase): Promise<ResultadoAnalisis | null> {
    const limite = Date.parse(ticket.created_at) + PLAZO_RESULTADO_MS;
    if (!(Date.now() >= limite)) return null;
    return this.guardarReservaAnalisis(ticket.ticket_id, new Date(limite).toISOString());
  }

  private async agregarResultadoAnalisis(ticket: TicketBase): Promise<Ticket> {
    if (ticket.analisis_estado !== 'pendiente') return ticket;
    const id = ticket.ticket_id;
    const resultado = await this.kv.get<ResultadoAnalisis>(`analisis:${id}`, 'json') ??
      await this.kv.get<ResultadoAnalisis>(`analisis-reserva:${id}`, 'json') ??
      await this.guardarReservaVencida(ticket);
    return incorporarResultado(ticket, resultado);
  }

  async admiteEtiquetaAnalizada(ticketId: string): Promise<boolean | null> {
    const ticket = await this.obtenerTicketBase(ticketId);
    return ticket ? ticket.estado === 'enviada' && !ticket.enviada_manual : null;
  }

  async obtenerTicket(ticketId: string, userId: string): Promise<Ticket | null> {
    const ticket = await this.obtenerTicketBase(ticketId);
    return ticket?.user_id === userId ? this.agregarResultadoAnalisis(ticket) : null;
  }

  private async leerResultadosAnalisis(claves: string[]): Promise<Map<string, ResultadoAnalisis | null>> {
    const lotes = await Promise.all(
      Array.from({ length: Math.ceil(claves.length / MAX_CLAVES_POR_LECTURA) }, (_, i) => {
        const inicio = i * MAX_CLAVES_POR_LECTURA;
        return this.kv.get<ResultadoAnalisis>(claves.slice(inicio, inicio + MAX_CLAVES_POR_LECTURA), 'json');
      }),
    );
    return new Map(lotes.flatMap(lote => [...lote]));
  }

  async listarTicketsDeUsuario(userId: string, limite = 50): Promise<Ticket[]> {
    const ids = (await this.kv.get<string[]>(`tickets-usuario:${userId}`, 'json')) ?? [];
    const tickets = (await Promise.all(ids.slice(0, limite).map(id => this.obtenerTicketBase(id))))
      .filter((ticket): ticket is TicketBase => ticket?.user_id === userId);
    const pendientes = tickets.filter(ticket => ticket.analisis_estado === 'pendiente');
    const resultados = await this.leerResultadosAnalisis(pendientes.map(ticket => `analisis:${ticket.ticket_id}`));
    const sinResultado = pendientes.filter(ticket => !resultados.get(`analisis:${ticket.ticket_id}`));
    const reservas = await this.leerResultadosAnalisis(sinResultado.map(ticket => `analisis-reserva:${ticket.ticket_id}`));

    return Promise.all(tickets.map(async (ticket) => {
      if (ticket.analisis_estado !== 'pendiente') return ticket;
      const resultado = resultados.get(`analisis:${ticket.ticket_id}`) ??
        reservas.get(`analisis-reserva:${ticket.ticket_id}`) ??
        await this.guardarReservaVencida(ticket);
      return incorporarResultado(ticket, resultado);
    }));
  }

  /**
   * Lo usa el webhook: aplica a un ticket lo que ha pasado en su issue.
   *
   * Estado y respuesta llegan juntos porque un mismo evento suele traer las
   * dos cosas (comentar mueve la incidencia a «en revision»), y separarlo en
   * dos escrituras de KV abriria una ventana en la que el usuario ve la
   * respuesta sin el estado nuevo, o al reves.
   *
   * Devuelve null si el issue no tiene ticket asociado: pasa con los issues
   * creados a mano en el repo, y no es un error.
   */
  async aplicarEventoDeIssue(
    numeroIssue: number,
    cambios: { estado?: EstadoTicket; respuesta?: RespuestaTicket; etiquetaManual?: 'enviada' | 'analizada' },
  ): Promise<Ticket | null> {
    const ticketId = await this.kv.get(`issue:${numeroIssue}`, 'text');
    if (!ticketId) return null;
    const ticket = await this.obtenerTicketBase(ticketId);
    if (!ticket) return null;

    // En tickets nuevos, la clave de análisis decide «analizada». Para los
    // anteriores, el eco de GitHub no debe deshacer un avance del equipo.
    const analizadaManual = cambios.etiquetaManual === 'analizada' && (
      ticket.analisis_estado === undefined || ticket.analisis_estado === 'completado' ||
      (ticket.analisis_estado === 'pendiente' &&
        (await this.kv.get<ResultadoAnalisis>(`analisis:${ticketId}`, 'json'))?.analisis_estado === 'completado')
    );
    const ignorarEstadoAutomatico =
      cambios.estado === 'analizada' && !analizadaManual &&
      (ticket.analisis_estado === 'pendiente' || ticket.analisis_estado === 'fallido' ||
        RANGO_ESTADO[ticket.estado] > RANGO_ESTADO.analizada);
    const fijaEnviada = cambios.etiquetaManual === 'enviada' && !ticket.enviada_manual;

    // Un evento que no aporta nada no debe escribir. KV no tiene escrituras
    // condicionales y sus lecturas van con retraso, asi que este metodo lee,
    // modifica y guarda sobre una foto que puede ser vieja: si guarda igual,
    // machaca lo que se haya escrito entre medias. Pasa de verdad. Al
    // responder en una incidencia resuelta, la app escribe el mensaje y luego
    // GitHub avisa de la reapertura y de la etiqueta; ese webhook llegaba con
    // el ticket de antes y devolvia el hilo sin el mensaje recien enviado.
    // Cuando el estado que trae el evento ya esta puesto y no hay respuesta
    // nueva, no hay nada que guardar.
    const sinCambios =
      !cambios.respuesta &&
      !fijaEnviada &&
      (!cambios.estado || ignorarEstadoAutomatico || cambios.estado === ticket.estado);
    if (sinCambios) return this.agregarResultadoAnalisis(ticket).catch(() => ticket);

    if (fijaEnviada) ticket.enviada_manual = true;
    if (analizadaManual) delete ticket.enviada_manual;

    if (cambios.estado && !ignorarEstadoAutomatico) {
      ticket.estado = cambios.estado;
      // La fecha de cierre se fija la primera vez y no se toca despues: si el
      // mantenedor reabre y vuelve a cerrar, interesa cuando quedo resuelta.
      if (cambios.estado === 'resuelta' && !ticket.cerrada_at) {
        ticket.cerrada_at = new Date().toISOString();
      }
      // Si el equipo la saca de `resuelta`, la confirmacion del usuario deja
      // de tener sentido: se referia a una solucion que ya no esta vigente.
      if (cambios.estado !== 'resuelta') {
        ticket.cerrada_at = null;
        ticket.confirmada_at = null;
      }
    }

    if (cambios.respuesta) {
      const respuestas = ticket.respuestas ?? [];
      // Tope defensivo: KV admite 25 MB por valor, pero un hilo eterno no
      // aporta nada al usuario y engorda cada lectura del listado.
      respuestas.push(cambios.respuesta);
      ticket.respuestas = respuestas.slice(-50);
    }

    ticket.updated_at = new Date().toISOString();
    await this.kv.put(`ticket:${ticketId}`, JSON.stringify(ticket));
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
    respuesta: RespuestaTicket | null,
    cambios: { estado?: EstadoTicket; confirmada?: boolean } = {},
  ): Promise<Ticket | null> {
    const ticket = await this.obtenerTicketBase(ticketId);
    if (!ticket) return null;
    if (respuesta) {
      const respuestas = ticket.respuestas ?? [];
      respuestas.push(respuesta);
      ticket.respuestas = respuestas.slice(-50);
    }
    // El estado y la respuesta se escriben juntos por lo mismo que en
    // `aplicarEventoDeIssue`: separarlos deja una ventana en la que el usuario
    // ve su mensaje con el estado viejo, o el estado nuevo sin el mensaje.
    if (cambios.estado) {
      ticket.estado = cambios.estado;
      if (cambios.estado !== 'resuelta') {
        ticket.cerrada_at = null;
        ticket.confirmada_at = null;
      }
    }
    if (cambios.confirmada) {
      ticket.confirmada_at = new Date().toISOString();
      if (!ticket.cerrada_at) ticket.cerrada_at = ticket.confirmada_at;
    }
    ticket.updated_at = new Date().toISOString();
    await this.kv.put('ticket:' + ticketId, JSON.stringify(ticket));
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
