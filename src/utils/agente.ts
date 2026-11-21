/**
 * Identidad del agente de IA en los comentarios del issue.
 *
 * EL PROBLEMA. El Worker publica dos cosas muy distintas con la MISMA identidad
 * de GitHub (la App): la hipotesis tecnica sin verificar, que el usuario no debe
 * ver nunca, y la respuesta del agente, que si. El webhook filtra por autor
 * (`esDelBot`), asi que por autor son indistinguibles.
 *
 * LA SOLUCION. Un marcador en el propio cuerpo del comentario. Se descarto una
 * segunda identidad de GitHub (otra App, otra clave privada, otro secreto que
 * rotar) porque el coste de operacion no compensa, y tambien enrutar por
 * etiquetas, que obliga a un segundo evento y deja el estado inconsistente
 * entre medias.
 *
 * POR QUE NO SE PUEDE FALSIFICAR. `limpiarTexto()` borra los comentarios HTML
 * de todo lo que escriben el usuario y la IA antes de publicarlo. Un reporte
 * que traiga este marcador escrito a mano llega a GitHub sin el. Solo puede
 * ponerlo el Worker, que es quien lo anade despues de limpiar.
 *
 * Va como comentario HTML porque en GitHub no se ve: el mantenedor lee la
 * respuesta tal cual, sin ruido.
 */

/** Primera linea de todo comentario del agente. Invisible en GitHub. */
export const MARCADOR_AGENTE = '<!-- livestock:respuesta-agente -->';

/** La primera respuesta ya se guardó en KV antes de publicar el comentario. */
const MARCADOR_PRIMERA_RESPUESTA = '<!-- livestock:primera-respuesta -->';

/**
 * Encabezado visible. La app tambien rotula el autor, pero el comentario tiene
 * que decir lo que es tambien en GitHub, donde no hay rotulo que valga.
 */
const ENCABEZADO =
  'Respuesta automatica del asistente de soporte (todavia no la ha visto una persona):';

/**
 * Acuse cuando la IA falla. Es corto y no afirma nada que no sea cierto: es
 * preferible a dejar la incidencia sin ninguna senal de vida.
 */
export const ACUSE_DE_RESERVA =
  'Hemos recibido tu incidencia. El asistente no ha podido analizarla automáticamente. El equipo la revisará y te responderá por aquí.';

/** Acuse cuando no hay un resultado persistido una vez vencido el plazo. */
export const ACUSE_SIN_RESULTADO =
  'Hemos recibido tu incidencia. El resultado del análisis automático no está disponible. El equipo la revisará y te responderá por aquí.';

/** Cuerpo del comentario listo para publicar. */
export function comentarioDelAgente(texto: string): string {
  return [MARCADOR_AGENTE, ENCABEZADO, '', texto].join('\n');
}

export function comentarioPrimeraRespuesta(texto: string): string {
  return [MARCADOR_PRIMERA_RESPUESTA, ENCABEZADO, '', texto].join('\n');
}

export function esPrimeraRespuesta(cuerpo: string | undefined): boolean {
  return (cuerpo ?? '').trimStart().startsWith(MARCADOR_PRIMERA_RESPUESTA);
}

/** True si el comentario lo escribio el agente (y no la hipotesis del bot). */
export function esDelAgente(cuerpo: string | undefined): boolean {
  return (cuerpo ?? '').trimStart().startsWith(MARCADOR_AGENTE);
}

/**
 * Texto que ve el usuario: sin el marcador y sin el encabezado, porque la app
 * ya rotula quien responde y repetirlo en pantalla sobra.
 *
 * Se quitan por comparacion literal, linea a linea, en vez de con una expresion
 * regular construida a partir del encabezado: el texto lleva parentesis y dos
 * puntos, y escaparlos para meterlos en una regex es una fuente de errores que
 * aqui no compra nada.
 */
export function textoSinMarcador(cuerpo: string): string {
  const lineas = cuerpo.trimStart().split('\n');
  if (lineas[0]?.trim() === MARCADOR_AGENTE) lineas.shift();
  if (lineas[0]?.trim() === ENCABEZADO) lineas.shift();
  return lineas.join('\n').trim();
}

/**
 * Marcador de los mensajes que el propio usuario escribe desde la app.
 *
 * Existe por la misma razon que MARCADOR_AGENTE: la App de GitHub publica con
 * una sola identidad, asi que sin marcador un mensaje del usuario seria
 * indistinguible de una respuesta del equipo y volveria a la app como si se lo
 * hubiera contestado alguien. El texto ya se guarda en KV al enviarlo, de modo
 * que el webhook debe ignorar este comentario cuando le llegue de vuelta.
 */
export const MARCADOR_USUARIO = '<!-- livestock:mensaje-usuario -->';

const ENCABEZADO_USUARIO = 'Mensaje de la persona que reporto la incidencia:';

/** Envuelve el mensaje del usuario para publicarlo como comentario del issue. */
export function comentarioDelUsuario(texto: string): string {
  return [MARCADOR_USUARIO, ENCABEZADO_USUARIO, '', texto].join('\n');
}
