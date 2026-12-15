# Esquema KV — livestock-manager-support-api

Esquema completo del almacenamiento en Cloudflare KV (`TICKETS_KV`) del Worker de soporte. Todos los valores se serializan como JSON salvo que se indique lo contrario como texto.

> **Nota:** KV es de consistencia eventual. Sirve para el mapeo, pero como contador de rate limiting puede burlarse con peticiones en paralelo. Si eso llega a importar, el contador debería moverse a Durable Objects o D1.
>
> Para los tickets, el coordinador (`COORDINACION_TICKET`, un Durable Object por incidencia) es la memoria fuerte: guarda recibos, los últimos cambios de estado y, mientras KV se propaga, una copia de la última ficha (`ficha-copia`). Si una escritura en KV falla, la repite cada minuto; cuando KV ya la tiene y han pasado diez minutos, borra la copia. Al eliminar los datos de un usuario hay que contar también con esa copia.

## Claves de usuario

| Clave | Valor | TTL | Descripción |
|---|---|---|---|
| `usuario:<user_id>` | `Usuario` (JSON) | — | Ficha completa: correo, plataforma, token de compra, licencia |
| `email:<email>` | `user_id` (texto) | — | Índice inverso para login por correo. Solo si el usuario tiene correo |
| `instalacion:<id>` | `user_id` (texto) | — | Puentes la compra nueva con la misma instalación (IndexedDB, viaja en copia de seguridad) |

### Tipo `Usuario`

```typescript
interface Usuario {
  user_id: string;
  email: string;
  plataforma: 'android' | 'web' | 'windows';
  purchase_token?: string;      // Android: purchase_token de Google Play; Windows: orderId de MS Store
  instalacion_id?: string | null;
  licencia_soporte_activa: boolean;
  licencia_expira: string | null; // ISO 8601; null = compra única sin caducidad
}
```

## Claves de ticket

| Clave | Valor | TTL | Descripción |
|---|---|---|---|
| `ticket:<ticket_id>` | `Ticket` (JSON) | — | Ficha base con estado y mensajes del equipo y del usuario |
| `analisis:<ticket_id>` | `ResultadoAnalisis` (JSON) | — | Resultado final y primera respuesta automática |
| `analisis-reserva:<ticket_id>` | `ResultadoAnalisis` (JSON) | — | Acuse persistente y `fallido` cuando falta el resultado principal |
| `estado-inicial:<usuario>:<ticket_id>:<orden>:<entrega>:<estado>` | `1` (texto) | — | Cambio de estado recibido en una entrega sin respuesta |
| `resolucion-confirmada:<ticket_id>:<cierre>` | fecha ISO (cadena JSON) | — | Aceptación del cierre vigente, separada de la ficha |
| `confirmacion:<ticket_id>` | `ConfirmacionPendiente` (JSON) | 86400 s (24 h) | Ficha y contexto confirmados si GitHub ya abrió el issue y falló la escritura de la ficha |
| `issue:<numero>` | `ticket_id` (texto) | — | Mapeo número de issue GitHub → ticket (para el webhook) |
| `ticket-usuario:<user_id_codificado>:<orden>:<ticket_id>` | `ticket_id` (texto) | — | Entrada de historial independiente, orden lexicográfico de más reciente a más antigua |
| `tickets-usuario:<user_id>` | `string[]` (JSON) | — | Índice legado por usuario, de solo lectura |
| `borrador:<ticket_id>` | `BorradorTicket + user_id` (JSON) | 1800 s (30 min) | Borrador pre-confirmación con el reporte original |
| `reabiertas:<ticket_id>` | `number` (texto) | — | Cuántas veces el usuario ha reabierto desde `resuelta` |

### Tipo `Ticket`

```typescript
interface Ticket {
  ticket_id: string;
  github_issue_number: number | null;
  user_id: string;
  estado: 'enviada' | 'analizada' | 'revision' | 'curso' | 'resuelta';
  titulo: string;
  severidad: 'alta' | 'media' | 'baja'; // elección confirmada o sugerencia del borrador
  descripcion_original?: string;  // texto íntegro recibido en POST /tickets
  descripcion?: string;           // descripción estructurada confirmada
  pasos_reproduccion?: string[];  // pasos confirmados
  posible_causa?: string;         // hipótesis opcional de la IA
  analisis_estado?: 'pendiente' | 'completado' | 'fallido';
  created_at: string;   // ISO 8601
  updated_at: string;   // ISO 8601
  respuestas?: RespuestaTicket[];  // más antigua → más reciente (máx. 50)
  cerrada_at?: string | null;      // primera vez que pasa a resuelta
  confirmada_at?: string | null;   // cuando el usuario confirma que funciona
}

interface RespuestaTicket {
  fecha: string;    // ISO 8601
  texto: string;
  cierre?: boolean;
  autor?: 'ia' | 'equipo' | 'usuario';
}

interface ResultadoAnalisis {
  analisis_estado: 'completado' | 'fallido';
  respuesta: RespuestaTicket;
}
```

Los campos añadidos a la ficha son opcionales en KV por compatibilidad con los
registros anteriores. `GET /tickets/:id` devuelve `null` para la descripción
original, la descripción estructurada, la posible causa y el estado de análisis
si faltan, y `[]` para los pasos ausentes. El listado propio conserva sus campos
de resumen.

Al confirmar un borrador, la ficha base guarda `analisis_estado: 'pendiente'`.
El Worker escribe el resultado y la primera respuesta juntos en
`analisis:<ticket_id>` y los combina con la ficha al consultar la incidencia.
Así, los webhooks pueden modificar la ficha sin sobrescribir la primera
respuesta. Una respuesta útil muestra `completado` y `analizada` si el ticket
sigue en su estado inicial. Las entregas de GitHub que solo cambian estado
escriben una entrada separada de la ficha. La API aplica esas entradas
cronológicamente a partir del estado base. Así puede proyectar
`revision → enviada → analizada` y proteger la resolución ante una
etiqueta antigua. El espejo automático de `analizada` en GitHub conserva
la decisión humana posterior. Las rutas de responder y confirmar resolución
consultan también el estado proyectado.

`estado_desde` recoge en milisegundos la fecha del estado escrito con un
comentario o una reapertura desde la app. La consulta usa `updated_at`
como referencia en fichas antiguas avanzadas que carecen del campo. Al
añadir un mensaje sin cambiar de estado se conserva esa referencia antes
de actualizar la ficha. Para entregas sin respuesta se usa la fecha de GitHub,
con `issue.closed_at` cuando está disponible. Los comentarios en issues
cerrados conservan el cierre original, incluso si el comentario omite esa fecha.
Una entrega sin fecha usa una clave
estable y queda por detrás de cualquier estado fechado. El identificador de
entrega evita duplicar claves al reenviar un evento. En empate se conserva el
estado de mayor rango. Esta preferencia no indica el orden real de GitHub.
El listado agrupa las lecturas por usuario y conserva las claves del esquema
anterior y el indicador `enviada_manual` de fichas antiguas.

La confirmación de resolución se guarda por ticket y fecha de cierre en
milisegundos. Las fichas cerradas sin fecha usan el sufijo `sin-fecha`. Leer el
ticket combina esa confirmación con la ficha y el cierre proyectado. Si
GitHub aporta la fecha más tarde, la API conserva la confirmación provisional
si es posterior al último estado abierto registrado. Una confirmación del
cierre fechado tiene prioridad. Un reintento devuelve la fecha ya guardada.
Una reapertura registrada después de la confirmación separa el siguiente
cierre. Los valores `confirmada_at` embebidos en fichas antiguas siguen siendo
válidos para el cierre correspondiente.

El resultado `fallido` conserva el estado del ticket y aporta un acuse. Si
las tres escrituras del resultado fallan, el Worker intenta dejar ese acuse en
`analisis-reserva:<ticket_id>`. Si dos minutos después de `analisis_desde`
(o `created_at` en fichas sin ese campo) ambas claves siguen ausentes, la API
intenta guardar la reserva con fecha del vencimiento. Si
falla una lectura o la escritura de esa reserva, devuelve HTTP 503. Un
resultado principal que se haga visible después prevalece sobre la reserva,
y solo se muestra la respuesta del resultado vigente.

La compatibilidad es aditiva. Las fichas antiguas con análisis terminal ya
incluido se leen de la propia ficha, y la ausencia de `analisis_estado` sigue
devolviendo `null`. Las fichas con análisis pendiente y las claves creadas en
la ronda anterior se leen sin migración previa.

Para el historial, el Worker lista por prefijo las claves nuevas y combina
sus identificadores con los de la lista heredada. Ordena la unión por fecha
de creación y elimina duplicados. El campo `orden` de la clave usa la marca
temporal invertida, de 16 cifras, para que KV entregue primero las altas
recientes. No se necesita migrar el índice legado para actualizar el Worker.
Una vuelta a una versión que solo lee el índice legado requiere reconstruir
la lista antigua a partir de las entradas individuales que se hayan creado.

El comprobante de confirmación guarda `{ ticket, contexto }` con el número
de issue ya asignado. Solo lo usa un reintento del propietario cuando la ficha
principal no es visible. El comprobante conserva la fecha de creación y las
ediciones confirmadas. La ventana de análisis empieza al escribir la ficha
recuperada.

### Tipo `BorradorTicket`

```typescript
interface BorradorTicket {
  ticket_id: string;
  titulo: string;
  descripcion: string;
  pasos_reproduccion: string[];
  severidad: 'alta' | 'media' | 'baja';
  posible_causa?: string;   // hipótesis técnica de la IA, nunca código
  descripcion_original?: string; // añadido al persistir, ausente en borradores antiguos
  formato_texto?: 'plano'; // añadido al persistir, ausente en borradores con escape HTML antiguo
}
```

El servidor guarda `descripcion_original` como texto plano, con un máximo de
4.000 unidades UTF-16 en `POST /tickets`. Al confirmar un borrador propio, copia
el valor de KV al ticket. Los campos estructurados se conservan como texto
plano en KV y en las respuestas de la API. Los borradores anteriores que sigan
activos pueden confirmarse durante su TTL y el servidor recupera su texto plano.

## Claves de rate limiting

| Clave | Valor | TTL | Descripción |
|---|---|---|---|
| `ratelimit:<user_id>:<dia>` | contador (texto) | 93600 s (26 h) | Tickets creados hoy por usuario (UTC) |
| `ratelimit:msticket:<ip>:<hora>` | contador (texto) | 10800 s (3 h) | Acunados de clave Microsoft Store por IP y hora (anónimo) |
| `msgs:<user_id>:<dia>` | contador (texto) | 93600 s (26 h) | Mensajes del usuario en tickets abiertos hoy (UTC) |

### Cupos (valores por defecto en código)

- `MAX_TICKETS_PER_DAY` = 5 tickets por usuario y día
- `MAX_MENSAJES_PER_DAY` = 10 mensajes por usuario y día
- `MAX_TICKETS_MS_POR_HORA` = 30 acunados por IP y hora (ruta `/auth/ms/ticket-compras`)

## Reglas críticas

1. **El borrador solo tiene que sobrevivir a la confirmación del usuario.** TTL de 30 minutos. Si caduca, el usuario debe volver a describir la incidencia.
2. **El índice `email:` solo se escribe si existe el correo.** Sin este guardia, todos los usuarios sin correo compartían la clave y el último se la llevaba.
3. **Al cambiar el correo de un usuario, se retira el índice anterior** (`retirarIndiceEmail`). Solo si el índice apunta todavía a ese `user_id`.
4. **El contador de reabiertas vive en clave aparte**, no dentro del ticket. El webhook guarda una copia a veces vieja del ticket; si el contador estuviera dentro, lo devolvería atrás.
5. **KV no tiene escrituras condicionales y sus lecturas van con retraso.** `aplicarEventoDeIssue` lee, modifica y guarda sobre una foto que puede ser vieja; si guarda igual, machaca lo escrito entre medias.
6. **Cada nueva entrada del historial usa su propia clave.** Dos altas pueden escribirse a la vez sin reescribir el índice legado. El listado entrega por defecto los 50 tickets más recientes.
7. **Las respuestas de un ticket se cortan a 50.** Un hilo eterno no aporta nada al usuario y engorda cada lectura del listado.

## Ejemplos de contenido

```json
// usuario:<user_id>
{
  "user_id": "a1b2c3d4",
  "email": "ganadero@ejemplo.com",
  "plataforma": "android",
  "purchase_token": "abc123...",
  "instalacion_id": "inst-xyz789",
  "licencia_soporte_activa": true,
  "licencia_expira": "2026-11-01T00:00:00.000Z"
}
```

```json
// ticket:<ticket_id>
{
  "ticket_id": "tic-550e8400-e29b-41d4-a716-446655440000",
  "github_issue_number": 42,
  "user_id": "a1b2c3d4",
  "estado": "enviada",
  "titulo": "La pantalla de pesajes no guarda",
  "severidad": "alta",
  "descripcion_original": "Introduzco el peso y pulso Guardar.\nLa pantalla se queda abierta.",
  "descripcion": "La pantalla de pesajes no guarda el peso introducido.",
  "pasos_reproduccion": ["Introducir un peso", "Pulsar Guardar"],
  "analisis_estado": "pendiente",
  "created_at": "2026-10-15T09:30:00.000Z",
  "updated_at": "2026-10-15T09:30:00.000Z",
  "respuestas": [],
  "cerrada_at": null,
  "confirmada_at": null
}
```

```text
// email:<correo>   (texto plano)
a1b2c3d4

// instalacion:<id>   (texto plano)
a1b2c3d4

// tickets-usuario:<user_id>   (JSON, legado)
["tic-550e8400...", "tic-11111111..."]

// ticket-usuario:<user_id_codificado>:<orden>:tic-550e8400... (texto)
tic-550e8400...

// borrador:<ticket_id>   (JSON)
{ "ticket_id": "...", "user_id": "a1b2c3d4", "titulo": "...", "descripcion": "...", "descripcion_original": "...", "pasos_reproduccion": [], "severidad": "media", "formato_texto": "plano" }
```

## Cómo se usa desde el código

Toda la lectura/escritura está encapsulada en `src/services/storage.ts` (clase `Almacen`). No se accede al KV directamente desde las rutas. Los métodos públicos son:

- `obtenerUsuario / guardarUsuario / obtenerUsuarioPorEmail / retirarIndiceEmail`
- `obtenerUsuarioPorInstalacion / vincularInstalacion`
- `guardarBorrador / obtenerBorrador / borrarBorrador`
- `guardarTicket / obtenerTicket / listarTicketsDeUsuario / aplicarEventoDeIssue / anadirRespuesta`
- `contarReabiertas / incrementarReabiertas`
- `contarTicketsDelDia / incrementarContadorDelDia`
- `contarAcunadosDeLaHora / incrementarAcunadosDeLaHora`
- `contarMensajesDelDia / incrementarMensajesDelDia`
