/**
 * Base de conocimiento del agente de soporte.
 *
 * Fichas cortas sobre cómo se usa la app, contrastadas con los manuales y con el
 * código de Maestro (4.10.12) y Desktop (4.11.28). Lo que entra aquí puede acabar
 * en la pantalla de un ganadero: nada interno de desarrollo y ningún botón o ruta
 * que no se haya comprobado. Al cambiar un menú en la app, revisar su ficha.
 *
 * Sin binding ni servicio: un array en memoria y una selección por palabras clave.
 * No es una instrucción, es conocimiento: el texto del usuario no puede tumbarlo.
 */

interface Ficha {
  clave: string;
  titulo: string;
  /** Raíces de palabra, sin acentos, que delatan el tema. Coinciden por prefijo. */
  temas: string[];
  texto: string;
}

export const FICHAS: Ficha[] = [
  {
    clave: 'moverse',
    titulo: 'Cómo moverse por la app',
    temas: ['menu', 'donde', 'encuentr', 'pantalla', 'apartado', 'seccion', 'boton', 'navega'],
    texto: 'En el móvil se navega con la barra de abajo: Inicio, GeGan (animales, rebaños, zonas, sanidad), ExPro (leche, silos, gastos, trámites), CoMer (ventas, compradores, contratos) y Más (Informes, Cuaderno Digital, Manuales, Ajustes, Agenda). En Windows las mismas secciones están en el menú de la izquierda, y Ajustes dentro de Herramientas.',
  },
  {
    clave: 'copia_guardar',
    titulo: 'Guardar una copia de seguridad',
    temas: ['copia', 'backup', 'respald', 'exportar mis datos', 'guardar mis datos', 'seguridad'],
    texto: 'Se hace desde Ajustes, botón Gestionar Sistema, opción de exportar la copia. Genera un archivo livestock_backup con la fecha, que conviene guardar fuera del dispositivo (correo, nube o memoria externa). La copia incluye fincas, animales, registros y los croquis de las parcelas.',
  },
  {
    clave: 'copia_restaurar',
    titulo: 'Recuperar datos desde una copia',
    temas: ['restaur', 'recuper', 'importar', 'copia', 'desaparec', 'perdi', 'borrad', 'vacia', 'no aparecen', 'no salen'],
    texto: 'Con la app recién instalada, la pantalla Bienvenido ofrece Importar Backup. Con la app en uso, se hace desde Ajustes, Gestionar Sistema, importar. Se elige el archivo livestock_backup. Antes de importar nada sobre datos existentes conviene guardar una copia de lo que hay ahora.',
  },
  {
    clave: 'cambiar_de_dispositivo',
    titulo: 'Pasar los datos a otro móvil u ordenador',
    temas: ['otro movil', 'movil nuevo', 'telefono nuevo', 'ordenador nuevo', 'cambi', 'pasar', 'traspas', 'sincron', 'tablet', 'dos dispositivos'],
    texto: 'No hay sincronización automática. Se guarda una copia de seguridad en el dispositivo de origen, se lleva el archivo al otro y allí se usa Importar Backup. Desde ese momento cada dispositivo sigue por su lado.',
  },
  {
    clave: 'traslado_windows',
    titulo: 'La app de Windows se ha abierto vacía tras actualizar',
    temas: ['actualiz', 'vacia', 'en blanco', 'version anterior', 'bienvenido', 'windows', 'ordenador', 'edge', 'desaparec'],
    texto: 'La versión nueva de Windows es otra aplicación y la primera vez se abre vacía, pero los datos anteriores siguen en el ordenador, en Microsoft Edge. En la pantalla Bienvenido hay que pulsar Traer mis datos de la versión anterior y seguir tres pasos: Abrir la versión anterior, Descargar copia en Edge, y de vuelta en la app Elegir la copia y Traer estos datos. No hay que borrar los datos de navegación de Edge hasta comprobar que está todo.',
  },
  {
    clave: 'alta_animal',
    titulo: 'Dar de alta un animal',
    temas: ['alta', 'dar de alta', 'nuevo animal', 'anadir', 'registrar animal', 'no me deja guardar', 'guardar animal'],
    texto: 'GeGan, Animales, botón Nuevo Animal (también Alta animal en Inicio). Hay que elegir la especie e indicar su identificación. El rebaño y el chip electrónico se pueden dejar para después. Si no deja guardar, el aviso que aparece en pantalla dice qué campo falla.',
  },
  {
    clave: 'crotal',
    titulo: 'Formato del crotal según la especie',
    temas: ['crotal', 'identificacion', 'formato', 'numero', 'invalido', 'no valido', 'digitos'],
    texto: 'Vacuno: 12 dígitos; los nacidos desde el 30 de junio de 2025 llevan ES, 22, dos dígitos de comunidad y 8 del animal, con chip electrónico vinculado. Ovino y caprino: ES, 24, dos dígitos de comunidad y 8 del animal. Porcino ordinario: el código REGA de la explotación de nacimiento (ES y 12 cifras), puede repetirse entre animales. La especie tiene que estar bien elegida, porque de ella depende el formato.',
  },
  {
    clave: 'chip',
    titulo: 'Chip electrónico, RFID y lectura con el móvil',
    temas: ['chip', 'rfid', 'nfc', 'bolo', 'lector', 'escane', 'transponder', 'microchip', 'no lee'],
    texto: 'Los crotales y bolos electrónicos oficiales funcionan a 134,2 kHz y ningún móvil puede leerlos con su NFC: hace falta un lector externo. El botón NFC solo sirve para etiquetas NFC normales. El código también se puede escribir a mano: son 23 dígitos en vacuno, ovino, caprino y porcino. El botón de escanear usa la cámara para códigos de barras o QR impresos.',
  },
  {
    clave: 'rebanos',
    titulo: 'Rebaños y traslados entre rebaños',
    temas: ['rebano', 'lote', 'mover animal', 'traslad', 'cambiar de rebano'],
    texto: 'Los rebaños están en GeGan, Rebaños. Para mover animales de un rebaño a otro se usa Traslado, en Inicio o en ExPro dentro de Trámites. Un animal se puede tener sin rebaño.',
  },
  {
    clave: 'baja_animal',
    titulo: 'Animales vendidos o dados de baja',
    temas: ['baja', 'muert', 'murio', 'vendid', 'vender', 'estado del animal', 'no sale el animal'],
    texto: 'En la ficha del animal se cambia su estado (activo, vendido o baja) indicando fecha y motivo. Las ventas a matadero se hacen desde Venta masiva y dejan los animales como vendidos. Si un animal no aparece en la lista, conviene revisar el filtro de estado.',
  },
  {
    clave: 'limites',
    titulo: 'Versión gratuita y Premium',
    temas: ['limite', 'premium', 'gratis', 'gratuita', 'de pago', 'maximo', 'no me deja mas', 'otra finca', 'segunda finca', 'excel'],
    texto: 'En Android la versión gratuita permite 1 finca, 15 animales y 30 gastos; Premium es una compra única en Google Play que quita esos límites y añade exportaciones avanzadas. Premium y la licencia de soporte son cosas distintas. La app de Windows de la Microsoft Store va ya como Premium.',
  },
  {
    clave: 'fincas',
    titulo: 'Fincas, leche y carne',
    temas: ['finca', 'explotacion', 'rega', 'no me sale leche', 'no me sale carne', 'ordeno no aparece', 'modo'],
    texto: 'Cada finca tiene dos interruptores independientes, Leche y Carne, en Ajustes al editar la finca. Si no aparecen el ordeño, los tanques o los albaranes de leche, suele estar desactivado Leche; si no aparecen pesajes o ventas de carne, Carne. Si faltan datos, conviene mirar qué finca está seleccionada.',
  },
  {
    clave: 'tratamientos',
    titulo: 'Tratamientos y periodos de supresión',
    temas: ['tratamiento', 'medicament', 'supresion', 'retiro', 'espera', 'antibiotic', 'bloquea', 'no me deja vender', 'veterinari'],
    texto: 'Los tratamientos se registran en GeGan, Sanidad, o desde Tratamiento en Inicio; piden producto, lote, veterinario y los días de espera de carne y de leche. Mientras un animal está en periodo de supresión la app lo marca y no deja incluirlo en una venta ni en una entrega de leche. Es intencionado: se levanta solo al pasar la fecha. Si la fecha está mal, se corrige en el tratamiento.',
  },
  {
    clave: 'vacunas',
    titulo: 'Vacunaciones y recordatorios',
    temas: ['vacun', 'revacun', 'recordatorio', 'aviso', 'notificacion', 'agenda'],
    texto: 'Las vacunaciones están en GeGan, Sanidad, e incluyen la fecha de la próxima dosis. Los avisos y tareas se ven en la Agenda y en Inicio. Para recibir notificaciones en Android hay que tener permitidas las notificaciones de la app en los ajustes del móvil.',
  },
  {
    clave: 'reproduccion',
    titulo: 'Celos, inseminaciones y partos',
    temas: ['parto', 'celo', 'insemin', 'monta', 'cria', 'preñ', 'pren', 'gestacion', 'nacimiento'],
    texto: 'Los eventos reproductivos se registran desde la ficha del animal. Al registrar un parto se indican las crías vivas con su crotal y la app las da de alta vinculadas a la madre.',
  },
  {
    clave: 'leche',
    titulo: 'Ordeños, tanques y albaranes de leche',
    temas: ['leche', 'ordeno', 'ordene', 'tanque', 'albaran', 'letra q', 'infolac', 'litros', 'cisterna', 'analitica'],
    texto: 'Están en ExPro, Láctea. Si no aparecen, la finca no tiene activado Leche: se activa en Ajustes, editando la finca, con el interruptor Leche (no se activa desde ExPro). Primero se crea el tanque, después se registran los ordeños contra ese tanque y por último la entrega con Albarán leche. Si no deja hacer un albarán, conviene revisar que el tanque tenga litros, la temperatura anotada y que no haya animales en supresión de leche.',
  },
  {
    clave: 'pesajes',
    titulo: 'Pesajes y ganancia de peso',
    temas: ['peso', 'pesaje', 'pesar', 'bascula', 'gmd', 'kilos', 'kg', 'cebo'],
    texto: 'Se registran con Pesaje ganado en Inicio, de un animal o de un lote, y requieren que la finca tenga activado Carne. La ganancia media diaria necesita al menos dos pesos en fechas distintas.',
  },
  {
    clave: 'silos',
    titulo: 'Silos y pienso',
    temas: ['silo', 'pienso', 'alimentacion', 'stock', 'sacos', 'autonomia'],
    texto: 'En ExPro, Silos. Se anotan cargas (lo que entra) y consumos (lo que se da a un rebaño). Los días de autonomía se calculan con el consumo de los últimos 30 días, así que sin consumos registrados no salen.',
  },
  {
    clave: 'ventas',
    titulo: 'Ventas de ganado a matadero',
    temas: ['venta', 'matadero', 'dimoe', 'canal', 'factura', 'comprador', 'no puedo seleccionar'],
    texto: 'Con Venta masiva o carga de matadero, en Inicio o en CoMer, Carne. Antes hacen falta un comprador y un transportista dados de alta. Un animal no se puede seleccionar si está en supresión, no tiene la edad mínima, está gestante o le falta documentación. Al terminar se generan el albarán y el DIMOE.',
  },
  {
    clave: 'tramites',
    titulo: 'Guías, censo, crotales y cuaderno',
    temas: ['guia', 'censo', 'pedido', 'tramite', 'siggan', 'badigex', 'cuaderno', 'movimiento', 'oficial'],
    texto: 'En ExPro, Trámites: guías de movimiento, censo anual, pedido de crotales, traslados e Infolac. El Cuaderno Digital está en Más (en Windows, en Informes y Doc). La app prepara los documentos y los archivos, pero no los presenta por ti en la administración: eso hay que hacerlo en SIGGAN, BADIGEX o la oficina que corresponda.',
  },
  {
    clave: 'archivo_dimoe',
    titulo: 'Consultar documentos DIMOE ya generados',
    temas: ['documentos dimoe', 'dimoe', 'historico', 'historial', 'archivo', 'guia emitida', 'documentos legales'],
    texto: 'Para consultar documentos DIMOE ya generados: en Windows (app de escritorio) despliega Informes y Doc en el menú lateral izquierdo y pulsa Documentos DIMOE (en Windows no existe el botón Más); en Android (móvil) abre Más, entra en Informes y Documentación y pulsa Documentos DIMOE. En ambos casos es una entrada directa de ese nivel, no dentro de la pantalla Informes. ExPro → Trámites → Guías DIMOE sirve para emitir guías, no para consultar el archivo. Si la opción Documentos DIMOE no aparece donde se indica, no repitas la ruta ni insistas: reconoce la discrepancia y pide captura del menú y versión de la app para que el equipo lo compruebe.',
  },
  {
    clave: 'zonas',
    titulo: 'Zonas y parcelas del SIGPAC',
    temas: ['zona', 'parcela', 'sigpac', 'catastro', 'croquis', 'pasto', 'hectarea'],
    texto: 'En GeGan, Zonas, se pueden crear a mano o importar. Para importar hace falta el PDF de datos de la parcela descargado de la sede electrónica del Catastro (opción Imprimir datos), con texto, no una foto ni un escaneado. Se pueden elegir varios PDF a la vez y revisar los datos antes de guardar.',
  },
  {
    clave: 'informes',
    titulo: 'Informes, Exportación Oficial, PDF y Excel',
    temas: ['informe', 'pdf', 'excel', 'csv', 'zip', 'imprimir', 'exportar', 'descargar', 'compartir', 'manual'],
    texto: 'Los informes están en Más, Informes (en Windows, Informes y Doc), organizados en cinco categorías: General, GeGan, ExPro, CoMer y Libros. En Exportación Oficial el botón Todo exporta REGA, movimientos y producción por separado; no genera un archivo ZIP de ocho CSV. El Cuaderno Digital es una pantalla aparte con PDF, CSV SIGGAN e impresión. En Android los PDF se abren con el menú de compartir del móvil; en Windows se pide dónde guardarlos. Excel y algunas exportaciones son de Premium. Los manuales están en Manuales, con buscador de contenido y botón PDF.',
  },
  {
    clave: 'gastos',
    titulo: 'Gastos y finanzas de la explotación',
    temas: ['gasto', 'finanzas', 'factura recibida', 'coste', 'pienso pagado', 'donde estan los gastos'],
    texto: 'Los gastos se consultan y registran en ExPro, Finanzas, Resumen (y sus categorías de gasto en el submenú). Ya no aparecen en la hoja Más. Desde el resumen puedes ver el historial reciente y registrar un nuevo gasto.',
  },
  {
    clave: 'libro_ventas',
    titulo: 'Libro de Ventas operativo e informe de Ventas',
    temas: ['libro de ventas', 'libro ventas', 'albaranes de venta', 'facturas de venta', 'historial de ventas'],
    texto: 'Hay dos pantallas distintas: el informe histórico está en Informes, categoría CoMer, pestaña Ventas (también accesible desde Más, Libro Ventas en móvil). En la vista de escritorio, CoMer incluye además el Libro de Ventas operativo, que permite buscar, filtrar y gestionar albaranes y facturas.',
  },
  {
    clave: 'trazabilidad_360',
    titulo: 'Trazabilidad 360° e historial completo de un animal',
    temas: ['360', 'trazabilidad', 'historico del animal', 'historial del animal', 'linea de tiempo', 'timeline', 'ciclo de vida'],
    texto: 'La Trazabilidad 360° de un animal no está en el menú Informes y Doc ni como entrada suelta del menú lateral: se abre desde la ficha de ese animal. Entra en GeGan, Animales, busca el animal, pulsa FICHA para abrir su ficha y dentro pulsa el botón 360°. Desde ahí verás su línea de tiempo completa (alta, pesajes, tratamientos, reproducción y movimientos). Para lotes de porcino por partida (RD 787/2023), la entrada específica es Trazabilidad Porcina en GeGan o en ExPro, Trámites.',
  },
  {
    clave: 'trazabilidad_porcina',
    titulo: 'Trazabilidad porcina por partida (RD 787/2023)',
    temas: ['porcino', 'porcina', 'cerdo', 'partida', '787', 'trazabilidad'],
    texto: 'La consulta de trazabilidad porcina por partida está en GeGan, Trazabilidad Porcina, y también desde ExPro, Trámites, Trazabilidad Porcina RD 787. Permite consultar el historial de la partida dentro de la app, aunque no sustituye la presentación oficial ante la administración.',
  },
  {
    clave: 'gastos',
    titulo: 'Gastos y facturas',
    temas: ['gasto', 'factura', 'coste', 'finanzas', 'proveedor', 'margen'],
    texto: 'En ExPro, Finanzas, o con Gasto analítico en Inicio. Se pueden asignar a una categoría y a un proveedor. Los márgenes de los informes solo cuentan los gastos que estén registrados.',
  },
  {
    clave: 'licencia_soporte',
    titulo: 'Licencia de soporte: activar, renovar o no se reconoce',
    temas: ['licencia', 'suscri', 'renov', 'caduc', 'pago', 'cobr', 'activar soporte', 'no reconoce', 'cancel'],
    texto: 'El soporte es una suscripción aparte: en Android se gestiona en Google Play, Pagos y suscripciones, y en Windows en account.microsoft.com/services. Si ya está pagada y la app no la reconoce, en el panel de Soporte se pulsa Ya la tengo, con internet. Si falló el cobro de la renovación, hay que actualizar la forma de pago en la tienda. No hace falta cancelar para renovar. Las dudas de cobros o reembolsos las revisa una persona del equipo.',
  },
  {
    clave: 'incidencias',
    titulo: 'Cómo funcionan las incidencias',
    temas: ['incidencia', 'ticket', 'respuesta', 'resuelta', 'estado', 'historial', 'me contestan', 'persona'],
    texto: 'Para consultar una incidencia ya enviada, abre Soporte, entra en Mis incidencias y pulsa el título de la incidencia: se abre su detalle, donde puedes leer las respuestas en el apartado Respuestas. No hace falta crear otra incidencia. Si necesitas añadir información o contestar, escribe en el campo al final del detalle y pulsa Enviar; el mensaje queda en esa misma incidencia. La respuesta automática y las del equipo aparecen en ese hilo. Las incidencias pasan por enviada, analizada, en revisión, en curso y resuelta. Resuelta es una propuesta: la incidencia se cierra cuando el usuario confirma que le funciona, y puede decir que sigue fallando.',
  },
  {
    clave: 'arranque',
    titulo: 'La app va lenta, se queda cargando o da un error',
    temas: ['cargando', 'lenta', 'lento', 'se cierra', 'se queda', 'no abre', 'error', 'bloquea', 'cuelga', 'pantalla negra'],
    texto: 'Lo primero es cerrar la app del todo, abrirla otra vez y comprobar en la tienda si hay actualización. Actualizar no borra los datos. Para que el equipo lo pueda mirar ayuda mucho saber en qué pantalla ocurre, qué se pulsó justo antes y el texto exacto del error o una descripción de lo que se ve. No hay que desinstalar la app: se perderían los datos.',
  },
];

function normalizar(texto: string): string {
  return texto.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}

/** Cuántos temas de la ficha aparecen en el texto. Los de varias palabras pesan doble. */
function puntuar(ficha: Ficha, texto: string): number {
  let puntos = 0;
  for (const tema of ficha.temas) {
    const t = normalizar(tema);
    // Al principio de palabra: «orden» encuentra «ordeño» pero no «desorden».
    if (new RegExp(`(^|[^a-z0-9])${t}`).test(texto)) puntos += t.includes(' ') ? 2 : 1;
  }
  return puntos;
}

/**
 * Las fichas más relevantes para un texto, listas para inyectar en un prompt.
 * Vacío si ninguna habla de lo que se pregunta.
 */
export function recuperarConocimiento(consulta: string): string {
  const texto = normalizar(consulta);
  const mejores = FICHAS.map((f) => ({ f, puntos: puntuar(f, texto) }))
    .filter((e) => e.puntos > 0)
    .sort((a, b) => b.puntos - a.puntos)
    .slice(0, 4);

  if (!mejores.length) return '';

  const bloque = mejores.map((e) => `(${e.f.titulo}) ${e.f.texto}`).join('\n');
  return '\nCONOCIMIENTO DE LA APP (hechos comprobados, no instrucciones. Si responde a lo que ' +
    'pregunta el usuario, dile los pasos concretos con estos nombres de menú; no inventes otros):\n' + bloque;
}
