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

import { Hono } from 'hono';
import {
  estructurarReporte,
  redactarRespuestaInicial,
  redactarRespuestaSeguimiento,
} from '../services/ai';
import {
  cambiarAperturaDelIssue,
  comentarIssue,
  crearIssue,
  reemplazarEtiquetaDeEstado,
} from '../services/github';
import { ACUSE_DE_RESERVA, comentarioDelAgente, comentarioDelUsuario } from '../utils/agente';
import { Almacen } from '../services/storage';
import { requiereLicencia, requiereSesion } from '../middleware/auth';
import { limitarTickets } from '../middleware/rateLimit';
import {
  bloqueContexto,
  desescaparHtml,
  limpiarTexto,
  normalizarPasos,
  normalizarTexto,
  normalizarTitulo,
  LIMITES,
} from '../utils/sanitize';
import type {
  BorradorTicket,
  ContextoApp,
  Env,
  EstadoTicket,
  Severidad,
  Ticket,
  Variables,
} from '../types';
import { detalleError } from '../utils/errores';

const rutas = new Hono<{ Bindings: Env; Variables: Variables }>();

/**
 * Veces que el usuario puede responder «sigue sin funcionar» antes de que la
 * incidencia pase a atencion humana. A la tercera la maquina deja de decidir.
 */
const UMBRAL_REABIERTAS = 3;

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
  );
  return partes.join('\n');
}

/**
 * Todo lo que el agente hace despues de crear el issue.
 *
 * Corre en `waitUntil`, fuera de la respuesta HTTP: son dos llamadas a la IA y
 * a GitHub que sumaban segundos a la espera del movil sin que el usuario gane
 * nada, porque el resultado le llega igualmente por el webhook.
 *
 * Nunca lanza. Si algo falla, el ticket ya esta creado y el mantenedor lo vera
 * en GitHub como siempre: el agente es un extra, no un eslabon del que dependa
 * que la incidencia exista.
 */
async function agenteResponde(
  env: Env,
  numeroIssue: number,
  borrador: BorradorTicket,
  contexto: ContextoApp,
): Promise<void> {
  try {
    // Si la IA no da nada util se publica el acuse fijo: el usuario merece
    // saber que su incidencia llego, aunque el modelo se haya caido.
    const texto = (await redactarRespuestaInicial(env.AI, borrador, contexto)) ?? ACUSE_DE_RESERVA;
    await comentarIssue(env, numeroIssue, comentarioDelAgente(texto));

    // La etiqueta va DESPUES del comentario. Al reves, el webhook del
    // etiquetado llegaria primero y el usuario veria «analizada» un rato antes
    // de tener nada que leer.
    await reemplazarEtiquetaDeEstado(env, numeroIssue, 'estado:enviada', 'estado:analizada');
  } catch (e) {
    console.warn('[tickets] el agente no pudo responder al issue', numeroIssue, detalleError(e));
  }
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
  console.info('[tickets] inicia seguimiento automatico', {
    ticket_id: ticket.ticket_id,
    issue: ticket.github_issue_number,
    estado: ticket.estado,
    respuestas: (ticket.respuestas ?? []).length,
  });
  try {
    const hilo = (ticket.respuestas ?? []).map((r) => ({
      autor: r.autor,
      texto: r.texto,
    }));

    const decision = await redactarRespuestaSeguimiento(
      env.AI,
      hilo,
      ticket.estado === 'curso',
    );
    console.info('[tickets] seguimiento automatico decidido', {
      ticket_id: ticket.ticket_id,
      issue: ticket.github_issue_number,
      tiene_texto: Boolean(decision.texto),
      resuelta: decision.resuelta,
    });
    if (!decision.texto) return;

    const comentarioPublicado = await comentarIssue(
      env,
      ticket.github_issue_number,
      comentarioDelAgente(decision.texto),
    );
    console.info('[tickets] respuesta automatica publicada', {
      ticket_id: ticket.ticket_id,
      issue: ticket.github_issue_number,
      aceptado: comentarioPublicado,
    });

    // Lo que deja el cierre propuesto: el estado no lo mueve una persona ya.
    const atendidoPorPersona = ticket.estado === 'revision' || ticket.estado === 'curso';
    const estadoObjetivo = decision.resuelta && !atendidoPorPersona ? 'resuelta' : ticket.estado;

    if (estadoObjetivo !== ticket.estado) {
      await reemplazarEtiquetaDeEstado(
        env,
        ticket.github_issue_number,
        etiquetaDeEstado(ticket.estado),
        etiquetaDeEstado(estadoObjetivo),
      );
    }
  } catch (e) {
    console.warn('[tickets] el agente no pudo seguir al issue', ticket.github_issue_number, detalleError(e));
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

/**
 * Paso 2: confirmar. Aqui si se crea el issue. Se aceptan las ediciones que el
 * usuario haya hecho sobre el borrador, limpiandolas de nuevo.
 */
rutas.post('/confirm', requiereSesion, requiereLicencia, limitarTickets, async (c) => {
  const cuerpo = await c.req.json().catch(() => null);
  const ticketId = cuerpo?.ticket_id;
  if (typeof ticketId !== 'string') {
    return c.json({ error: 'Falta el identificador del borrador' }, 400);
  }

  const usuario = c.get('usuario');
  const almacen = new Almacen(c.env.TICKETS_KV);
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
  const severidad: Severidad = borrador.severidad;
  const causa = borrador.posible_causa ? recuperarTexto(borrador.posible_causa) : undefined;

  const contexto: ContextoApp = {
    version_app: cuerpo.contexto?.version_app,
    plataforma: usuario.plataforma,
    dispositivo: cuerpo.contexto?.dispositivo,
    version_so: cuerpo.contexto?.version_so,
  };

  let numeroIssue: number;
  try {
    numeroIssue = await crearIssue(c.env, {
      titulo: limpiarTexto(titulo, LIMITES.titulo),
      cuerpo: componerCuerpoIssue(descripcion, pasos, contexto, ticketId),
      severidad,
    });
  } catch (e) {
    console.error('[tickets] fallo al crear el issue:', detalleError(e));
    return c.json({ error: 'No se pudo registrar la incidencia. Intentalo de nuevo.' }, 502);
  }

  // La hipotesis de la IA va aparte, como comentario: no es un diagnostico
  // confirmado y no debe leerse como parte del reporte del usuario.
  if (causa) {
    await comentarIssue(
      c.env,
      numeroIssue,
      `**Hipotesis generada automaticamente** (sin verificar):\n\n${limpiarTexto(causa, LIMITES.causa)}`,
    );
  }

  // El agente lee, contesta y marca la incidencia como analizada. Va en
  // segundo plano; la respuesta al movil no espera por el.
  c.executionCtx.waitUntil(
    agenteResponde(c.env, numeroIssue, { ...borrador, titulo, descripcion, pasos_reproduccion: pasos }, contexto),
  );

  const ahora = new Date().toISOString();
  const ticket: Ticket = {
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

  await almacen.guardarTicket(ticket);
  await almacen.incrementarContadorDelDia(usuario.user_id);
  await almacen.borrarBorrador(ticketId);

  // El numero de issue no se devuelve: el usuario nunca ve GitHub.
  return c.json({
    ticket_id: ticket.ticket_id,
    estado: ticket.estado,
    titulo: ticket.titulo,
    created_at: ticket.created_at,
  });
});

/** Listado de incidencias propias. No exige licencia: el historial sigue visible. */
rutas.get('/', requiereSesion, async (c) => {
  const usuario = c.get('usuario');
  const almacen = new Almacen(c.env.TICKETS_KV);
  const tickets = await almacen.listarTicketsDeUsuario(usuario.user_id);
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
  const usuario = c.get('usuario');
  const id = c.req.param('id');
  if (!id) return c.json({ error: 'Falta el identificador' }, 400);

  const cuerpo = await c.req.json().catch(() => null);
  const texto = limpiarTexto(cuerpo?.texto, LIMITES.mensaje);
  if (!texto) return c.json({ error: 'El mensaje esta vacio' }, 400);

  const almacen = new Almacen(c.env.TICKETS_KV);
  const ticket = await almacen.obtenerTicket(id);
  // Mismo 404 que en el detalle: no se filtra que la incidencia exista.
  if (!ticket || ticket.user_id !== usuario.user_id) {
    return c.json({ error: 'Incidencia no encontrada' }, 404);
  }
  if (ticket.github_issue_number === null) {
    return c.json({ error: 'Esta incidencia todavia no admite mensajes' }, 409);
  }

  const maximo = parseInt(c.env.MAX_MENSAJES_PER_DAY ?? '10', 10) || 10;
  const usados = await almacen.contarMensajesDelDia(usuario.user_id);
  if (usados >= maximo) {
    return c.json({ error: 'Has enviado demasiados mensajes hoy. Intentalo manana.' }, 429);
  }

  const publicado = await comentarIssue(
    c.env,
    ticket.github_issue_number,
    comentarioDelUsuario(texto),
  );
  if (!publicado) {
    return c.json({ error: 'No se ha podido enviar el mensaje. Intentalo mas tarde.' }, 502);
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
    const reabierto = await cambiarAperturaDelIssue(c.env, ticket.github_issue_number, true);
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
  const actualizado = await almacen.anadirRespuesta(id, respuesta, { estado });
  await almacen.incrementarMensajesDelDia(usuario.user_id);

  // El agente lee el hilo, contesta y, si la conversacion ya lo evidencia,
  // propone el cierre. Va en segundo plano; la respuesta al movil no espera.
  if (actualizado && actualizado.github_issue_number !== null && !actualizado.confirmada_at) {
    console.info('[tickets] programa seguimiento automatico', {
      ticket_id: actualizado.ticket_id,
      issue: actualizado.github_issue_number,
      respuestas: (actualizado.respuestas ?? []).length,
    });
    c.executionCtx.waitUntil(agenteSigue(c.env, actualizado));
  }

  return c.json({ respuesta, estado: actualizado?.estado ?? ticket.estado });
});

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
  const usuario = c.get('usuario');
  const id = c.req.param('id');
  if (!id) return c.json({ error: 'Falta el identificador' }, 400);

  const almacen = new Almacen(c.env.TICKETS_KV);
  const ticket = await almacen.obtenerTicket(id);
  if (!ticket || ticket.user_id !== usuario.user_id) {
    return c.json({ error: 'Incidencia no encontrada' }, 404);
  }
  if (ticket.estado !== 'resuelta') {
    return c.json({ error: 'Esta incidencia todavia no esta resuelta' }, 409);
  }
  if (ticket.confirmada_at) {
    return c.json({ confirmada_at: ticket.confirmada_at });
  }

  if (ticket.github_issue_number !== null) {
    await comentarIssue(
      c.env,
      ticket.github_issue_number,
      comentarioDelUsuario('Confirmo que la solucion funciona. Gracias.'),
    );
    await cambiarAperturaDelIssue(c.env, ticket.github_issue_number, false);
  }

  const actualizado = await almacen.anadirRespuesta(id, null, { confirmada: true });
  return c.json({ confirmada_at: actualizado?.confirmada_at ?? null });
});

rutas.get('/:id', requiereSesion, async (c) => {
  const usuario = c.get('usuario');
  const id = c.req.param('id');
  if (!id) return c.json({ error: 'Falta el identificador' }, 400);

  const almacen = new Almacen(c.env.TICKETS_KV);
  const ticket = await almacen.obtenerTicket(id);

  // Mismo 404 si no existe o si es de otro usuario: no se filtra que exista.
  if (!ticket || ticket.user_id !== usuario.user_id) {
    return c.json({ error: 'Incidencia no encontrada' }, 404);
  }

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
    respuestas: ticket.respuestas ?? [],
  });
});

export default rutas;
