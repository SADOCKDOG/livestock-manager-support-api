/**
 * Endpoints de tickets.
 *
 * El flujo tiene dos pasos a proposito:
 *   POST /tickets          -> la IA estructura el reporte y devuelve un BORRADOR.
 *                             No se crea nada en GitHub todavia.
 *   POST /tickets/confirm  -> el usuario ha revisado (y quiza editado) el
 *                             borrador; ahora si se crea el issue.
 *
 * Ese segundo paso es el human-in-the-loop del diseno: quien valida es el
 * propio usuario que reporta, no el mantenedor. El mantenedor no aprueba nada.
 */

import { Hono, type Context } from 'hono';
import {
  estructurarReporte,
  redactarRespuestaInicial,
  redactarNotaTecnica,
  redactarRespuestaSeguimiento,
  registrarResultadoIA,
} from '../services/ai';
import {
  cambiarAperturaDelIssue,
  comentarIssue,
  existeComentario,
  publicarComentario,
  marcadorTicket,
  FalloAntesDeCrearIssue,
  reemplazarEtiquetaDeEstado,
} from '../services/github';
import {
  ACUSE_DE_RESERVA,
  comentarioDelAgente,
  comentarioDelUsuario,
  comentarioPrimeraRespuesta,
} from '../utils/agente';
import { Almacen, type ConfirmacionPendiente } from '../services/storage';
import { coordinar, huella, type ContextoCoordinado, type CoordinacionTicket } from '../services/coordinacion-ticket';
import { requiereLicencia, requiereSesion } from '../middleware/auth';
import { limitarTickets, respuestaLimiteTickets } from '../middleware/rateLimit';
import {
  bloqueContexto,
  desescaparHtml,
  limpiarTexto,
  normalizarPasos,
  normalizarTexto,
  normalizarTitulo,
  LIMITES,
} from '../utils/sanitize';
import { esSeveridad } from '../types';
import type {
  BorradorTicket,
  ContextoApp,
  Env,
  EstadoTicket,
  Ticket,
  Variables,
} from '../types';

const rutas = new Hono<{ Bindings: Env; Variables: Variables }>();

const INCIDENCIAS_NO_DISPONIBLES = {
  error: 'La información de incidencias no está disponible temporalmente. Inténtalo de nuevo.',
};
const CONFIRMACION_PENDIENTE = {
  error: 'La incidencia está registrada. El seguimiento todavía no está disponible. Reintenta la confirmación.',
  codigo: 'CONFIRMACION_PENDIENTE',
};

/**
 * Veces que el usuario puede responder «sigue sin funcionar» antes de que la
 * incidencia pase a atencion humana. A la tercera la maquina deja de decidir.
 */
const UMBRAL_REABIERTAS = 3;

/** Tras este margen, un comentario que GitHub no lista es que no llegó a crearse. */
const MARGEN_ENVIO_INCIERTO_MS = 60_000;

/** Monta el cuerpo del issue a partir del borrador ya validado. */
function componerCuerpoIssue(
  descripcion: string,
  pasos: string[],
  contexto: ContextoApp,
  ticketId: string,
): string {
  const partes = [limpiarTexto(descripcion, LIMITES.descripcion)];

  if (pasos.length) {
    partes.push(
      '',
      '## Pasos para reproducirlo',
      ...pasos.map((p, i) => `${i + 1}. ${limpiarTexto(p, LIMITES.paso)}`),
    );
  }

  const bloque = bloqueContexto({
    'Version de la app': contexto.version_app,
    Plataforma: contexto.plataforma,
    Dispositivo: contexto.dispositivo,
    'Version del sistema': contexto.version_so,
    'Ticket interno': ticketId,
  });
  if (bloque) partes.push('', '## Contexto', bloque);

  partes.push(
    '',
    '---',
    '_Incidencia enviada desde la app y validada por la persona que la reporta._',
    marcadorTicket(ticketId),
  );
  return partes.join('\n');
}

/**
 * Termina el análisis en segundo plano. El estado y la respuesta se escriben
 * juntos en KV antes de reflejarlos en GitHub.
 */
async function agenteResponde(
  env: Env,
  numeroIssue: number,
  borrador: BorradorTicket,
  contexto: ContextoApp,
): Promise<void> {
  const id = borrador.ticket_id;
  const resultado = await redactarRespuestaInicial(env.AI, borrador, contexto, env.TICKETS_KV)
    .catch(() => ({ categoria: 'interno' } as const));
  const categoria = 'categoria' in resultado ? resultado.categoria : undefined;
  const texto = 'valor' in resultado ? resultado.valor : ACUSE_DE_RESERVA;
  const analisis = categoria ? 'fallido' : 'completado';

  const almacen = new Almacen(env.TICKETS_KV);
  try {
    await almacen.guardarPrimeraRespuesta(
      id, { autor: 'ia', texto, fecha: new Date().toISOString() }, analisis,
    );
  } catch {
    registrarResultadoIA(id, 'primera_respuesta', 'fallido', 'persistencia');
    await almacen.guardarReservaAnalisis(id, new Date().toISOString()).catch(() => undefined);
    return;
  }

  registrarResultadoIA(id, 'primera_respuesta', analisis, categoria);
  // Despues de que el usuario ya tenga su respuesta: la nota es solo para el equipo.
  const nota = redactarNotaTecnica(env.AI, env.TICKETS_KV, borrador, contexto)
    .then((texto) => (texto ? comentarIssue(env, numeroIssue, texto) : false))
    .catch(() => false);
  try {
    const comentario = comentarioPrimeraRespuesta(limpiarTexto(texto, 20_000));
    const publicado = await comentarIssue(env, numeroIssue, comentario);
    if (publicado) {
      if (analisis === 'fallido') return;
      const admiteEtiqueta = await almacen.admiteEtiquetaAnalizada(id).catch(() => null);
      if (admiteEtiqueta === null) {
        registrarResultadoIA(id, 'primera_respuesta', 'sincronizacion_omitida', 'ticket_no_visible');
        return;
      }
      if (!admiteEtiqueta ||
          await reemplazarEtiquetaDeEstado(env, numeroIssue, 'estado:enviada', 'estado:analizada')) return;
    }
  } catch {
    // El resultado ya está disponible en la app aunque falle la copia en GitHub.
  } finally {
    // También se espera la nota interna si alguna rama termina con return.
    await nota;
  }
  registrarResultadoIA(id, 'primera_respuesta', 'fallido', 'github');
}

/**
 * Etiqueta correspondiente al estado de un ticket. Sirve para saber que
 * etiqueta quitar al pasar el agente a otro estado.
 */
function etiquetaDeEstado(estado: EstadoTicket): string {
  return `estado:${estado}`;
}

/**
 * El agente contesta a un mensaje nuevo del usuario dentro de una incidencia
 * abierta y, si la conversacion ya evidencia la resolucion, la propone poniendo
 * `estado:resuelta`. Quien cierra de verdad es el usuario con el SI/NO de la
 * app (`/confirmar` reabre si responde que sigue fallando).
 *
 * Reglas de prudencia:
 *  - Solo propone el cierre si el ticket no lo esta atendiendo ya una persona
 *    (estado `revision` o `curso`): ahi el agente responde pero no toca el
 *    estado, para no pisar al equipo.
 *  - Devuelve el hilo en KV, no lo lee de GitHub: menos llamadas y menos
 *    superficie. La respuesta del usuario ya se guardo al confirmar, asi que
 *    el hilo de devolver es la conversacion completa en KV.
 *
 * Corre en `waitUntil`, fuera de la respuesta HTTP. Nunca lanza; si falla el
 * mensaje ya existe en el issue y el equipo lo vera igual que siempre.
 */
async function agenteSigue(
  env: Env,
  ticket: Ticket,
): Promise<void> {
  if (ticket.github_issue_number === null) return;
  try {
    const hilo = (ticket.respuestas ?? []).map((r) => ({
      autor: r.autor,
      texto: r.texto,
    }));

    const decision = await redactarRespuestaSeguimiento(
      env.AI,
      ticket.ticket_id,
      hilo,
      ticket.estado === 'curso',
      env.TICKETS_KV,
    );
    if (!decision.texto) return;

    const comentarioPublicado = await comentarIssue(
      env,
      ticket.github_issue_number,
      comentarioDelAgente(decision.texto),
    );

    // Lo que deja el cierre propuesto: el estado no lo mueve una persona ya.
    const atendidoPorPersona = ticket.estado === 'revision' || ticket.estado === 'curso';
    const estadoObjetivo = decision.resuelta && !atendidoPorPersona ? 'resuelta' : ticket.estado;

    if (estadoObjetivo !== ticket.estado) {
      const etiquetada = await reemplazarEtiquetaDeEstado(
        env,
        ticket.github_issue_number,
        etiquetaDeEstado(ticket.estado),
        etiquetaDeEstado(estadoObjetivo),
      );
      if (!etiquetada) {
        registrarResultadoIA(ticket.ticket_id, 'seguimiento', 'fallido', 'github');
        return;
      }
    }
    registrarResultadoIA(ticket.ticket_id, 'seguimiento', comentarioPublicado ? 'completado' : 'fallido',
      comentarioPublicado ? undefined : 'github');
  } catch {
    registrarResultadoIA(ticket.ticket_id, 'seguimiento', 'fallido', 'github');
  }
}

/**
 * Paso 1: estructurar. Gasta IA, asi que exige licencia y pasa por rate limit.
 * No crea nada en GitHub.
 */
rutas.post('/', requiereSesion, requiereLicencia, limitarTickets, async (c) => {
  const cuerpo = await c.req.json().catch(() => null);
  if (!cuerpo || typeof cuerpo.descripcion !== 'string') {
    return c.json({ error: 'Falta la descripcion de la incidencia' }, 400);
  }

  const descripcionOriginal = cuerpo.descripcion;
  if (descripcionOriginal.length > LIMITES.descripcion) {
    return c.json({
      error: `La descripción original supera el límite de ${LIMITES.descripcion} unidades UTF-16`,
    }, 400);
  }

  const descripcion = normalizarTexto(descripcionOriginal, LIMITES.descripcion);
  if (descripcion.length < 10) {
    return c.json({ error: 'Describe el problema con algo mas de detalle' }, 400);
  }

  const usuario = c.get('usuario');
  const ticketId = crypto.randomUUID();
  const contexto: ContextoApp = {
    version_app: cuerpo.contexto?.version_app,
    plataforma: usuario.plataforma,
    dispositivo: cuerpo.contexto?.dispositivo,
    version_so: cuerpo.contexto?.version_so,
  };

  const borrador = await estructurarReporte(
    c.env.AI,
    ticketId,
    descripcion,
    contexto,
  );

  const almacen = new Almacen(c.env.TICKETS_KV);
  await almacen.guardarBorrador({
    ...borrador,
    descripcion_original: descripcionOriginal,
    formato_texto: 'plano',
  }, usuario.user_id);

  return c.json({ borrador, contexto });
});

function resumenConfirmacion(ticket: Ticket) {
  return {
    ticket_id: ticket.ticket_id,
    estado: ticket.estado,
    titulo: ticket.titulo,
    created_at: ticket.created_at,
  };
}

async function asegurarSeguimiento(almacen: Almacen, ticket: Ticket): Promise<boolean> {
  const id = ticket.ticket_id;
  try {
    await almacen.indexarTicket(ticket);
  } catch {
    registrarResultadoIA(id, 'confirmacion', 'fallido', 'indices');
    return false;
  }
  await almacen.borrarBorrador(id).catch(() => {
    registrarResultadoIA(id, 'confirmacion', 'fallido', 'limpieza_borrador');
  });
  return true;
}

async function registrarConfirmacion(
  c: ContextoCoordinado,
  almacen: Almacen,
  confirmacion: ConfirmacionPendiente,
  coord: CoordinacionTicket,
): Promise<Response> {
  const { ticket, contexto } = confirmacion;
  const id = ticket.ticket_id;
  try {
    await almacen.guardarTicket(ticket);
    await coord.reservar('ficha-alta');
  } catch {
    registrarResultadoIA(id, 'confirmacion', 'fallido', 'persistencia');
    await almacen.guardarConfirmacionPendiente(confirmacion).catch(() => {
      registrarResultadoIA(id, 'confirmacion', 'fallido', 'comprobante');
    });
    return c.json({ error: 'No se ha podido guardar la confirmación de la incidencia.' }, 503);
  }

  const borrador: BorradorTicket = {
    ticket_id: id,
    titulo: ticket.titulo,
    descripcion: ticket.descripcion,
    pasos_reproduccion: ticket.pasos_reproduccion,
    severidad: ticket.severidad,
  };
  if (await coord.reservar('analisis')) {
    c.executionCtx.waitUntil(agenteResponde(c.env, ticket.github_issue_number, borrador, contexto));
  }
  const seguimientoDisponible = await asegurarSeguimiento(almacen, ticket);
  if (!seguimientoDisponible) return c.json(CONFIRMACION_PENDIENTE, 503);
  return c.json(resumenConfirmacion(ticket));
}

/**
 * Paso 2: confirmar. Aqui si se crea el issue. Se aceptan las ediciones que el
 * usuario haya hecho sobre el borrador, limpiandolas de nuevo.
 */
rutas.post('/confirm', requiereSesion, requiereLicencia, async (c) => {
  const cuerpo = await c.req.json().catch(() => null);
  const ticketId = cuerpo?.ticket_id;
  if (typeof ticketId !== 'string') {
    return c.json({ error: 'Falta el identificador del borrador' }, 400);
  }
  const severidadElegida: unknown = cuerpo.severidad;
  if (severidadElegida !== undefined && !esSeveridad(severidadElegida)) {
    return c.json({ error: 'La severidad debe ser alta, media o baja.' }, 400);
  }

  return coordinar(c.env, ticketId, 'alta', { usuario: origen(c), cuerpo });
});

function origen(c: Context<{ Bindings: Env; Variables: Variables }>) {
  const { user_id, plataforma } = c.get('usuario');
  return { user_id, plataforma };
}

export async function confirmarAlta(c: ContextoCoordinado) {
  const { id: ticketId, cuerpo, usuario } = c.get('operacion');
  const coord = c.get('coord');
  const severidadElegida = cuerpo.severidad;
  if (severidadElegida !== undefined && !esSeveridad(severidadElegida)) return c.json({}, 400);
  const almacen = new Almacen(c.env.TICKETS_KV, coord);
  const confirmado = await almacen.obtenerTicketBase(ticketId).catch(() => undefined);
  if (confirmado === undefined) return c.json(INCIDENCIAS_NO_DISPONIBLES, 503);
  if (confirmado) {
    if (confirmado.user_id !== usuario.user_id) return c.json({ error: 'Ese borrador no es tuyo' }, 403);
    if (!await asegurarSeguimiento(almacen, confirmado)) return c.json(CONFIRMACION_PENDIENTE, 503);
    const proyectado = await almacen.proyectarTicketConEstado(confirmado);
    const aceptada = await coord.aceptacionVigente(proyectado);
    return c.json(resumenConfirmacion(aceptada ? { ...proyectado, estado: 'resuelta' } : proyectado));
  }

  if (await coord.tieneRecibo('ficha-alta')) return c.json(CONFIRMACION_PENDIENTE, 503);
  const pendiente = await almacen.obtenerConfirmacionPendiente(ticketId).catch(() => undefined);
  if (pendiente === undefined) return c.json(INCIDENCIAS_NO_DISPONIBLES, 503);
  if (pendiente) {
    if (pendiente.ticket.user_id !== usuario.user_id) return c.json({ error: 'Ese borrador no es tuyo' }, 403);
    return registrarConfirmacion(c, almacen, pendiente, coord);
  }

  if (!await coord.hayAlta()) {
    const limite = await respuestaLimiteTickets(c, usuario.user_id);
    if (limite) return limite;
  }
  const borrador = await almacen.obtenerBorrador(ticketId);

  if (!borrador) {
    return c.json({ error: 'El borrador ha caducado; vuelve a describir la incidencia' }, 404);
  }
  // Un borrador solo lo puede confirmar quien lo creo.
  if (borrador.user_id !== usuario.user_id) {
    return c.json({ error: 'Ese borrador no es tuyo' }, 403);
  }

  // Los borradores anteriores pueden seguir activos durante su TTL. Si se
  // reenvía su contenido sin editar, se recupera el texto antes del escape.
  const recuperarTexto = borrador.formato_texto === 'plano' ? (texto: string) => texto : desescaparHtml;
  const tituloEditado = normalizarTitulo(cuerpo.titulo);
  const titulo = tituloEditado && tituloEditado !== borrador.titulo
    ? tituloEditado
    : recuperarTexto(borrador.titulo);
  const descripcionEditada = normalizarTexto(cuerpo.descripcion, LIMITES.descripcion);
  const descripcion = descripcionEditada && descripcionEditada !== borrador.descripcion
    ? descripcionEditada
    : recuperarTexto(borrador.descripcion);
  const pasos = cuerpo.pasos_reproduccion
    ? normalizarPasos(cuerpo.pasos_reproduccion).map((paso) => (
      borrador.pasos_reproduccion.includes(paso) ? recuperarTexto(paso) : paso
    ))
    : borrador.pasos_reproduccion.map(recuperarTexto);
  const severidad = severidadElegida ?? borrador.severidad;
  const causa = borrador.posible_causa ? recuperarTexto(borrador.posible_causa) : undefined;

  const contexto: ContextoApp = {
    version_app: cuerpo.contexto?.version_app,
    plataforma: usuario.plataforma,
    dispositivo: cuerpo.contexto?.dispositivo,
    version_so: cuerpo.contexto?.version_so,
  };

  const ahora = await coord.fechaAlta();
  const datos = {
    titulo: limpiarTexto(titulo, LIMITES.titulo),
    cuerpo: componerCuerpoIssue(descripcion, pasos, contexto, ticketId),
    severidad,
  };
  const edicion = await huella({ titulo, descripcion, pasos, severidad, contexto });
  let resultado;
  try {
    resultado = await coord.alta(ticketId, edicion, ahora, datos);
  } catch (error) {
    if (!(error instanceof FalloAntesDeCrearIssue)) throw error;
    registrarResultadoIA(ticketId, 'primera_respuesta', 'fallido', 'github');
    return c.json({ error: 'No se pudo registrar la incidencia. Intentalo de nuevo.' }, 502);
  }
  if (resultado.tipo === 'pendiente') return c.json(CONFIRMACION_PENDIENTE, 503);
  const numeroIssue = resultado.numeroIssue;

  const ticket: ConfirmacionPendiente['ticket'] = {
    ticket_id: ticketId,
    github_issue_number: numeroIssue,
    user_id: usuario.user_id,
    estado: 'enviada',
    titulo,
    severidad,
    descripcion_original: borrador.descripcion_original,
    descripcion,
    pasos_reproduccion: pasos,
    posible_causa: causa,
    analisis_estado: 'pendiente',
    created_at: ahora,
    updated_at: ahora,
  };

  const confirmacion = { ticket, contexto };
  if (resultado.tipo === 'creada') {
    await almacen.incrementarContadorDelDia(ticket.user_id).catch(() => {
      registrarResultadoIA(ticketId, 'confirmacion', 'fallido', 'cuota');
    });
    if (causa) {
      const publicada = await comentarIssue(c.env, numeroIssue,
        `**Hipotesis generada automaticamente** (sin verificar):

${limpiarTexto(causa, LIMITES.causa)}`,
      ).catch(() => false);
      if (!publicada) registrarResultadoIA(ticketId, 'borrador', 'fallido', 'github');
    }
  }
  return registrarConfirmacion(c, almacen, confirmacion, coord);
}

/** Listado de incidencias propias. No exige licencia: el historial sigue visible. */
rutas.get('/', requiereSesion, async (c) => {
  const usuario = c.get('usuario');
  const almacen = new Almacen(c.env.TICKETS_KV);
  const tickets = await almacen.listarTicketsDeUsuario(usuario.user_id).catch(() => null);
  if (!tickets) return c.json(INCIDENCIAS_NO_DISPONIBLES, 503);
  return c.json({
    tickets: tickets.map((t) => {
      const respuestas = t.respuestas ?? [];
      // Los mensajes del propio usuario no cuentan como respuesta: la app usa
      // estos dos campos para decir «tienes respuesta nueva» y para avisar por
      // notificacion, y anunciarle a alguien lo que acaba de escribir el
      // mismo es ruido. Se cuenta y se fecha solo lo que viene de fuera.
      const ajenas = respuestas.filter((r) => r.autor !== 'usuario');
      const ultima = ajenas[ajenas.length - 1];
      return {
        ticket_id: t.ticket_id,
        titulo: t.titulo,
        estado: t.estado,
        severidad: t.severidad,
        created_at: t.created_at,
        updated_at: t.updated_at,
        cerrada_at: t.cerrada_at ?? null,
        // El listado no manda el texto de las respuestas, solo cuantas hay y
        // la fecha de la ultima: con eso la app marca las no leidas sin
        // arrastrar el hilo entero de cada incidencia en cada carga.
        respuestas: ajenas.length,
        ultima_respuesta_at: ultima ? ultima.fecha : null,
      };
    }),
  });
});

/**
 * Mensaje del usuario en una incidencia ya abierta.
 *
 * Sin esto el canal era de una sola direccion, y el agente automatico pide
 * datos («cuentanos tambien...») que el usuario no tenia forma de dar.
 *
 * Se publica en GitHub ANTES de guardarlo en KV, a proposito: si GitHub falla
 * y se hubiera guardado primero, el usuario veria su mensaje en la app
 * creyendolo enviado cuando nadie del equipo va a leerlo nunca. Al reves la
 * degradacion es benigna: el equipo lo lee aunque la app no lo muestre.
 *
 * No exige licencia, igual que el listado: quien ya ha abierto una incidencia
 * puede seguir hablando de ella aunque su licencia caduque.
 */
rutas.post('/:id/responder', requiereSesion, async (c) => {
  const id = c.req.param('id');
  if (!id) return c.json({ error: 'Falta el identificador' }, 400);
  const cuerpo = await c.req.json().catch(() => null);
  const texto = limpiarTexto(cuerpo?.texto, LIMITES.mensaje);
  if (!texto) return c.json({ error: 'El mensaje esta vacio' }, 400);
  return coordinar(c.env, id, 'respuesta', { usuario: origen(c), cuerpo: { texto } });
});

export async function responderTicket(c: ContextoCoordinado) {
  const { id, usuario, cuerpo: { texto } } = c.get('operacion');
  const coord = c.get('coord');
  const almacen = new Almacen(c.env.TICKETS_KV, coord);
  const base = await almacen.obtenerTicketBase(id);
  if (base?.user_id !== usuario.user_id) return c.json({ error: 'Incidencia no encontrada' }, 404);
  const ticket = await almacen.proyectarTicketConEstado(base);
  if (await coord.aceptacionVigente(ticket)) return c.json({ error: 'Esta resolución ya fue aceptada' }, 409);
  if (ticket.github_issue_number === null) {
    return c.json({ error: 'Esta incidencia todavia no admite mensajes' }, 409);
  }

  const maximo = parseInt(c.env.MAX_MENSAJES_PER_DAY ?? '10', 10) || 10;
  const usados = await almacen.contarMensajesDelDia(usuario.user_id);
  if (usados >= maximo) {
    return c.json({ error: 'Has enviado demasiados mensajes hoy. Intentalo manana.' }, 429);
  }

  const comentario = comentarioDelUsuario(texto);
  const { clave, desde } = await coord.intentoDeRespuesta(texto);
  let publicado = false;
  if (desde) {
    // Un envío anterior quedó sin respuesta de GitHub: se comprueba antes de repetirlo.
    const existe = await existeComentario(c.env, ticket.github_issue_number, comentario, desde).catch(() => undefined);
    if (existe === undefined || (!existe && Date.now() - Date.parse(desde) < MARGEN_ENVIO_INCIERTO_MS)) {
      return c.json(INCIDENCIAS_NO_DISPONIBLES, 503);
    }
    publicado = existe;
  }
  if (!publicado) {
    const resultado = await publicarComentario(
      c.env, ticket.github_issue_number, comentario, () => coord.anotarIntento(clave),
    );
    if (resultado === 'rechazado') await coord.terminarRespuesta(clave);
    if (resultado !== 'publicado') {
      return c.json({ error: 'No se ha podido enviar el mensaje. Intentalo mas tarde.' }, 502);
    }
  }

  // Escribir en una incidencia dada por resuelta es decir «no, esto sigue
  // pasando»: se reabre el issue. A la primera suele bastar con volver a la
  // cola del equipo (`revision`). Pero si el mismo usuario lleva varias veces
  // diciendo que sigue fallando, la maquina ya no aporta: la incidencia pasa a
  // `curso`, que es como el equipo la reconoce como atencion humana de verdad.
  // Si GitHub no acepta la reapertura no se toca el estado local: una
  // incidencia «en curso» con el issue cerrado no la ve nadie.
  let estado: EstadoTicket | undefined;
  if (ticket.estado === 'resuelta') {
    const reabierto = await cambiarAperturaDelIssue(c.env, ticket.github_issue_number, true).catch(() => false);
    if (reabierto) {
      // El contador vive en su propia clave (no dentro del ticket) para que el
      // webhook, que guarda una copia a veces vieja, no lo devuelva atras.
      const reabiertas = await almacen.incrementarReabiertas(id);
      estado = reabiertas >= UMBRAL_REABIERTAS ? 'curso' : 'revision';
      await reemplazarEtiquetaDeEstado(
        c.env, ticket.github_issue_number, 'estado:resuelta', etiquetaDeEstado(estado),
      );
    }
  }

  const respuesta = { fecha: new Date().toISOString(), texto, autor: 'usuario' as const };
  const actualizado = await almacen.anadirRespuesta(id, respuesta, { estado }, base);
  await coord.terminarRespuesta(clave);
  await almacen.incrementarMensajesDelDia(usuario.user_id);

  // El agente lee el hilo, contesta y, si la conversacion ya lo evidencia,
  // propone el cierre. Va en segundo plano; la respuesta al movil no espera.
  if (actualizado && actualizado.github_issue_number !== null && !actualizado.confirmada_at) {
    c.executionCtx.waitUntil(agenteSigue(c.env, actualizado));
  }

  return c.json({ respuesta, estado: actualizado?.estado ?? ticket.estado });
}

/**
 * El usuario confirma que la solucion le funciona.
 *
 * `estado:resuelta` lo pone el equipo, que no puede saber si al usuario le
 * sirvio: hasta que llega esta confirmacion es una propuesta de resolucion, y
 * la app la presenta como una pregunta («ya funciona?») con dos salidas. El
 * «no» no pasa por aqui, es un mensaje normal en /responder, que reabre.
 *
 * Cierra el issue en GitHub porque es el cierre real de la incidencia. Si
 * GitHub falla se guarda igualmente la confirmacion: para el usuario el
 * asunto esta zanjado, y un issue abierto de mas solo cuesta una revision al
 * equipo. Es la degradacion contraria a la de /responder, y a proposito.
 */
rutas.post('/:id/confirmar', requiereSesion, async (c) => {
  const id = c.req.param('id');
  if (!id) return c.json({ error: 'Falta el identificador' }, 400);
  return coordinar(c.env, id, 'aceptacion', { usuario: origen(c) });
});

export async function aceptarResolucion(c: ContextoCoordinado) {
  const { id, usuario } = c.get('operacion');
  const coord = c.get('coord');
  const almacen = new Almacen(c.env.TICKETS_KV, coord);
  const base = await almacen.obtenerTicketBase(id);
  if (base?.user_id !== usuario.user_id) return c.json({ error: 'Incidencia no encontrada' }, 404);
  const ticket = await almacen.proyectarTicketConEstado(base);
  if (ticket.confirmada_at) return c.json({ confirmada_at: ticket.confirmada_at });
  const vigente = await coord.aceptacionVigente(ticket);
  if (ticket.estado !== 'resuelta') {
    if (vigente) return c.json(INCIDENCIAS_NO_DISPONIBLES, 503);
    return c.json({ error: 'Esta incidencia todavia no esta resuelta' }, 409);
  }
  const aceptacion = vigente ?? await coord.guardarAceptacion(ticket);
  // El comprobante está vinculado al cierre que se aceptó, no al que devuelva una réplica posterior.
  const fecha = await almacen.confirmarResolucion({ ...ticket, cerrada_at: aceptacion.cierre }, aceptacion.fecha);
  if (ticket.github_issue_number !== null && await coord.reservar(`cierre:${aceptacion.fecha}`)) {
    await comentarIssue(c.env, ticket.github_issue_number,
      comentarioDelUsuario('Confirmo que la solucion funciona. Gracias.')).catch(() => false);
    await cambiarAperturaDelIssue(c.env, ticket.github_issue_number, false).catch(() => false);
  }
  return c.json({ confirmada_at: fecha });
}

/**
 * KV puede tardar hasta un minuto en propagar una escritura. El detalle se lee
 * desde el coordinador, que es quien escribió la ficha y sabe cuál es la última:
 * así el usuario ve su propio mensaje o su confirmación nada más enviarlos.
 * Si el coordinador no está disponible se lee KV directamente; es preferible un
 * detalle atrasado a ninguno.
 */
rutas.get('/:id', requiereSesion, async (c) => {
  const usuario = c.get('usuario');
  const id = c.req.param('id');
  if (!id) return c.json({ error: 'Falta el identificador' }, 400);

  if (c.env.COORDINACION_TICKET) {
    const respuesta = await coordinar(c.env, id, 'detalle', { usuario: origen(c) });
    if (respuesta.status !== 503) return respuesta;
  }
  const ticket = await new Almacen(c.env.TICKETS_KV).obtenerTicket(id, usuario.user_id).catch(() => undefined);
  return responderDetalle(c, ticket);
});

export async function leerDetalle(c: ContextoCoordinado) {
  const { id, usuario } = c.get('operacion');
  const coord = c.get('coord');
  const almacen = new Almacen(c.env.TICKETS_KV, coord);
  try {
    const base = await almacen.obtenerTicketBase(id);
    // El alta ya se registró: que aún no se lea no significa que no exista.
    if (!base && await coord.tieneRecibo('ficha-alta')) return responderDetalle(c, undefined);
    if (base?.user_id !== usuario.user_id) return responderDetalle(c, null);
    const ticket = await almacen.completarTicket(base);
    if (ticket.estado === 'resuelta' && !ticket.confirmada_at) {
      const aceptacion = await coord.aceptacionVigente(ticket);
      if (aceptacion) ticket.confirmada_at = aceptacion.fecha;
    }
    return responderDetalle(c, ticket);
  } catch {
    return responderDetalle(c, undefined);
  }
}

function responderDetalle(c: Pick<Context, 'json'>, ticket: Ticket | null | undefined) {
  if (ticket === undefined) return c.json(INCIDENCIAS_NO_DISPONIBLES, 503);
  // Mismo 404 si no existe o si es de otro usuario: no se filtra que exista.
  if (!ticket) return c.json({ error: 'Incidencia no encontrada' }, 404);

  return c.json({
    ticket_id: ticket.ticket_id,
    titulo: ticket.titulo,
    estado: ticket.estado,
    severidad: ticket.severidad,
    descripcion_original: ticket.descripcion_original ?? null,
    descripcion: ticket.descripcion ?? null,
    pasos_reproduccion: ticket.pasos_reproduccion ?? [],
    posible_causa: ticket.posible_causa ?? null,
    analisis_estado: ticket.analisis_estado ?? null,
    created_at: ticket.created_at,
    updated_at: ticket.updated_at,
    cerrada_at: ticket.cerrada_at ?? null,
    confirmada_at: ticket.confirmada_at ?? null,
    // Aqui si va el hilo completo: es la pantalla donde el usuario lee lo que
    // le ha contestado el equipo.
    respuestas: (ticket.respuestas ?? []).map(({ github_comment_id: _interno, ...respuesta }) => respuesta),
  });
}

export default rutas;
