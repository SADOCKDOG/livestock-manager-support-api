# livestock-manager-support-api

Backend de soporte con IA para Livestock Manager. Recibe incidencias desde la app, las estructura con IA, y crea issues en un repositorio de soporte dedicado vía GitHub App — sin exponer nunca credenciales al cliente.

Repo independiente de `LIVESTOCK-MANAGER` y `livestock-desktop`: no comparte historial git ni build. El ciclo de vida completo de una incidencia está más abajo, en «Cómo funciona una incidencia».

> **Disponibilidad:** el soporte con IA es un complemento opcional de Livestock Manager, con suscripción mensual renovable; la app funciona completa sin él. Cada usuario tiene un máximo diario de incidencias y de mensajes (`MAX_TICKETS_PER_DAY` y `MAX_MENSAJES_PER_DAY`). Este backend lo consumen la versión de Android `4.10.13 (535)` (prueba cerrada) y la versión nativa de Windows `4.11.30.0 (554)` (Microsoft Store).

## CI, Gobernanza y Reindexado Automático (AI-GRC v2)

- **Branch Protection (`main`) + CI obligatorio (`.github/workflows/ci.yml`):** ejecuta tests (`npm test`) y typecheck (`tsc --noEmit`) en cada PR.
- **Environment protegido `production`:** revisión obligatoria del propietario para despliegues a producción.
- **Reindexado automático de la base de conocimiento (`.github/workflows/reindex-kv.yml`):** se dispara automáticamente por evento `repository_dispatch` (`manuals-updated`) cuando cambian manuales en `LIVESTOCK-MANAGER` (o manualmente vía `workflow_dispatch`), ejecutando `scripts/indexar-conocimiento.mjs --solo-manuales --subir` y preservando los chunks de equipo en Cloudflare KV (`conocimiento:indice`).

## Stack

- **Runtime**: Cloudflare Workers
- **Almacenamiento**: Cloudflare KV (mapeo tickets) — migrar a D1 si se necesita consulta relacional más adelante
- **IA**: Workers AI (`env.AI`), modelo `@cf/mistralai/mistral-small-3.1-24b-instruct` (Mistral Small 3.1) — sin API key propia ni proveedor externo
- **GitHub**: GitHub App (permisos `Issues: Read & Write` únicamente)
- **Verificación de compra**: Google Play Developer API (Android) y Microsoft Store
  Collection API vía Entra ID (Windows)

## Estructura del proyecto

```
livestock-manager-support-api/
├── src/
│   ├── index.ts                     # Entry point, router de rutas
│   ├── types.ts                     # Ticket, EstadoTicket, RANGO_ESTADO, Env
│   ├── routes/
│   │   ├── tickets.ts               # Alta, listado, detalle, /responder, /confirmar
│   │   ├── auth.ts                  # POST /auth/verify-purchase
│   │   └── webhooks.ts              # POST /webhooks/github
│   ├── services/
│   │   ├── ai.ts                    # Estructuración del reporte y respuesta del agente
│   │   ├── github.ts                # Auth de GitHub App, issues, etiquetas y apertura
│   │   ├── identidad.ts             # A quién pertenece la compra (adopción y enlace)
│   │   ├── playBilling.ts           # Verificación de compra Google Play
│   │   ├── msStoreBilling.ts        # Verificación de compra Microsoft Store (Entra ID)
│   │   └── storage.ts               # Lectura/escritura en KV
│   ├── middleware/
│   │   ├── auth.ts                  # Validación de JWT de sesión
│   │   └── rateLimit.ts             # Límite de tickets por usuario/día
│   └── utils/
│       ├── agente.ts                # Marcadores de comentario y textos del agente
│       ├── errores.ts               # detalleError() — console.error se come e.message
│       ├── sanitize.ts              # Limpieza de contenido antes de publicar
│       └── verifyWebhookSignature.ts # Verificación HMAC del webhook
├── test/
│   └── identidad.test.ts            # node --test, con el borrado de tipos de Node
├── wrangler.toml                    # Configuración de Cloudflare Workers
├── package.json
├── tsconfig.json
└── README.md
```



## Requisitos previos

- Node.js v18+
- Cuenta de Cloudflare (capa gratuita)
- [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/): `npm install -g wrangler`
- GitHub App creada (ver sección abajo)
- Repo privado de soporte dedicado (ej. `livestock-manager-support-tickets`)

## Configuración inicial

### 1. Clonar e instalar

```bash
git clone https://github.com/SADOCKDOG/livestock-manager-support-api.git
cd livestock-manager-support-api
npm install
```

### 2. Crear la GitHub App

1. `Settings → Developer settings → GitHub Apps → New GitHub App`
2. Permisos: **Issues → Read & Write** (nada más)
3. Suscribirse a eventos: `Issues`, `Issue comment`
4. Generar y descargar la clave privada
5. Instalar la App únicamente en el repo de soporte dedicado
6. Anotar: `App ID`, `Installation ID`, contenido de la clave privada

### 3. Configurar secretos en Cloudflare

```bash
wrangler secret put GITHUB_APP_ID
wrangler secret put GITHUB_APP_PRIVATE_KEY
wrangler secret put GITHUB_APP_INSTALLATION_ID
wrangler secret put GITHUB_WEBHOOK_SECRET
wrangler secret put GOOGLE_PLAY_SERVICE_ACCOUNT_JSON
wrangler secret put JWT_SECRET
```

Y, para la compra en Microsoft Store (app de escritorio), los tres de la
aplicación registrada en Entra ID:

```bash
wrangler secret put MS_ENTRA_TENANT_ID
wrangler secret put MS_ENTRA_CLIENT_ID
wrangler secret put MS_ENTRA_CLIENT_SECRET
```

Van como **secretos**, nunca como `[vars]` de `wrangler.toml`: una var vacía
pisa al secreto del mismo nombre y deja el servicio sin verificar compras. Si
falta cualquiera de los tres, las rutas de Windows responden `501
MS_STORE_NO_CONFIGURADO` en vez de fallar a ciegas.

### 4. Configurar `wrangler.toml`

```toml
name = "livestock-manager-support-api"
main = "src/index.ts"
compatibility_date = "2026-01-01"

[[kv_namespaces]]
binding = "TICKETS_KV"
id = "<generar con: wrangler kv:namespace create TICKETS_KV>"
```

### 5. Desarrollo local

```bash
npm run dev
```

### 6. Comprobaciones antes de desplegar

```bash
npm run typecheck
npm test
```

Las pruebas usan `node --test` con Node 22.18 o posterior. Tras `npm ci`, se
ejecutan sin compilar previamente el Worker. Las pruebas de contrato de
tickets simulan KV, Workers AI y GitHub de forma local.

### 7. Despliegue

```bash
npm run deploy
```

### 8. Configurar el webhook en GitHub

En el repo de soporte dedicado: `Settings → Webhooks → Add webhook`
- URL: `https://<tu-worker>.workers.dev/webhooks/github`
- Secret: el mismo valor que `GITHUB_WEBHOOK_SECRET`
- Eventos: `Issues`, `Issue comments`

## Endpoints

| Método | Ruta | Auth requerida | Para qué |
|---|---|---|---|
| `POST` | `/tickets` | JWT + licencia activa | Estructura el reporte con IA y devuelve un borrador |
| `POST` | `/tickets/confirm` | JWT + licencia activa | Crea el issue en GitHub y lanza el agente |
| `GET` | `/tickets` | JWT | Listado propio, con estado y número de respuestas |
| `GET` | `/tickets/:id` | JWT | Reporte original, ficha confirmada y conversación de una incidencia propia |
| `POST` | `/tickets/:id/responder` | JWT | Mensaje del usuario en una incidencia abierta |
| `POST` | `/tickets/:id/confirmar` | JWT | El usuario acepta la resolución y se cierra el issue |
| `POST` | `/auth/verify-purchase` | No | Verifica la compra y devuelve el JWT de sesión. El campo `plataforma` decide contra quién: `android` → Google Play, `windows` → Microsoft Store |
| `POST` | `/auth/ms/ticket-compras` | No | Acuña el ticket de Entra ID que WinRT necesita para pedir la Store ID key. **Usar esta para `support_unlock`**: el soporte es una suscripción y se compra contra la audiencia de compras. Abierta por necesidad (aún no hay sesión), limitada por IP: `429 LIMITE_TICKETS_MS` al superar `MAX_TICKETS_MS_POR_HORA` (30/hora por defecto) |
| `POST` | `/auth/ms/ticket` | No | Igual que la anterior pero con la audiencia de **colecciones**, no de compras. Reservada a consultas que no son de compra; **no** usarla para `support_unlock`, o el token valdrá contra la audiencia equivocada y WinRT fallará con `IDX10205` |
| `GET` | `/auth/me` | JWT | Estado de la sesión y de la licencia |
| `POST` | `/webhooks/github` | Firma HMAC | Etiquetas, comentarios y cierre del issue |
| `GET` | `/` | No | Sonda de vida: devuelve `{servicio, ok}`. No forma parte de la API |

Las rutas de lectura y de mensaje **no exigen licencia activa**, a propósito: quien
ya abrió una incidencia puede seguir hablando de ella aunque su licencia caduque.

### Contenido de la incidencia

`POST /tickets` acepta hasta 4.000 unidades UTF-16 en `descripcion`, medidas antes
de limpiar el texto. Si se supera el límite, devuelve HTTP 400 con un mensaje de
validación. El Worker guarda el texto recibido íntegro como `descripcion_original`
en el borrador temporal. Para la IA normaliza los espacios, los saltos y los
caracteres de control en una copia sujeta al mismo límite.

`POST /tickets/confirm` copia `descripcion_original` del borrador asociado al
usuario e ignora el campo homónimo del cliente. Guarda también el título, la
descripción y los pasos confirmados, la posible causa sugerida por la IA y el
estado de análisis inicial `pendiente`.

El cuerpo de la confirmación admite `severidad` con `alta`, `media` o `baja`.
El valor elegido se guarda en la ficha y determina la etiqueta del issue. Si
se omite, el Worker usa la sugerencia del borrador. Cualquier otro valor
devuelve HTTP 400 antes de registrar el ticket. Si el proveedor de IA no
sugiere una severidad válida, el borrador propone `media`.

El borrador y la ficha usan texto plano en los campos estructurados. El Worker
escapa el texto al construir la publicación en GitHub. `GET /tickets/:id`
devuelve `descripcion_original` íntegra y los campos
`descripcion`, `pasos_reproduccion`, `severidad`, `posible_causa`, `analisis_estado`
y `respuestas`. El cliente debe renderizar el texto como texto plano. Si el
registro anterior carece de `descripcion_original`, el detalle devuelve `null`.
`descripcion`, `posible_causa` y `analisis_estado` también devuelven `null` si faltan,
y los pasos ausentes se devuelven como `[]`. `GET /tickets` mantiene el resumen
con el número y la fecha de la última respuesta ajena.

## Identidad del usuario

No hay cuentas ni contraseñas. En **Android** el `user_id` son los 16 primeros
bytes del `SHA-256("usuario:" + purchase_token)`, así que un borrado de datos o
un móvil nuevo no pierden el historial: Google Play restaura el token y sale el
mismo id.

En **Windows** no existe un token de compra equivalente: lo que viaja en
`purchase_token` es la *Store ID key*, que caduca a los 30 días y por tanto no
puede anclar una identidad. El id se deriva del `order_id` que devuelve la
Collection API de Microsoft —`hashUserIdWindows(licencia.order_id)`—, que sí es
estable para la misma compra. El mecanismo de id de instalación descrito abajo
funciona igual en las dos plataformas.

El `purchase_token` sí cambia en una **recompra** (la suscripción caduca y se
vuelve a contratar, o se cambia de plan). Para no dejar huérfano el historial,
la app manda además un **id de instalación** — generado en el dispositivo,
guardado en el almacén `meta` de su IndexedDB, y por tanto incluido en la copia
de seguridad. El Worker lo indexa como `instalacion:<id> → user_id`.

Cuando llega un token desconocido con un id de instalación ya visto, el Worker
**no adopta la identidad anterior sin comprobarla**. Por orden:

1. Si Google encadena la compra nueva con la anterior (`linkedPurchaseToken`),
   es el mismo comprador y se adopta. Es la única prueba server-side de que dos
   tokens distintos son la misma persona, y cubre el caso normal: recomprar
   antes de que caduque la anterior, con las dos licencias vivas a la vez.
2. Si no hay encadenamiento, se consulta a Google el token viejo. Caducado, se
   adopta. Todavía activo, se rechaza: son dos personas — alguien ha restaurado
   una copia ajena — y antes que enseñar un historial ajeno, historial vacío.
3. Si la consulta falla, se rechaza también: un historial enseñado a quien no es
   no se deshace.

**Rechazar la adopción no puede tocar `instalacion:<id>`.** El enlace es el
único camino de vuelta al historial: si se reescribe apuntando al usuario nuevo
y vacío, la pérdida es permanente y ni restaurar la copia de seguridad la
arregla, porque el id restaurado vuelve a llevar al mismo usuario vacío. Pasó en
producción el 2026-09-03. Por eso la decisión vive aislada del KV en
`src/services/identidad.ts`, con pruebas (`npm test`), y devuelve por separado
la identidad y el permiso para escribir el enlace. Por la misma razón, un
usuario ya conocido tampoco se queda con el enlace si apunta a otro.

El `email` es opcional y solo sirve de último recurso manual. Se indexa como
`email:<correo> → user_id` **solo si existe**; sin ese guardia todos los
usuarios sin correo compartían la clave `email:` y el último se la llevaba.

**El correo no concede licencia ni decide el historial.** Solo es un índice
inverso para encontrar al usuario. La licencia se ancla al `order_id`, de modo que
un correo equivocado o ficticio no la invalida; comprobado en producción el
2026-10-16.

### Flujo de identidad (Mermaid)

```mermaid
flowchart TD
    subgraph Entrada
        A[App envía purchase_token o orderId]
        B[Worker recibe POST /auth/verify-purchase]
    end

    subgraph Resolución
        C[resolverIdentidad(src/services/identidad.ts)]
        D[lectura.obtenerUsuario(userIdDelToken)]
        E[lectura.obtenerUsuarioPorInstalacion(instalacion)]
        F[¿Existe identidad previa?]
    end

    subgraph Resultados
        G[usuario-conocido: adoptar identidad, enlazar si libre]
        H[instalación-nueva: crear nuevo vínculo]
        I[enlace-de-otro-intacto: mantener enlace anterior]
        J[misma-compra: reutilizar enlace previo]
        K[recompra-encadenada: adopción por linkedPurchaseToken]
        L[dos-licencias-vivas: rechazar, historial vacío]
        M[comprobación-fallida: usuario nuevo, no reescribir instalación]
        N[licencia-anterior-caducada: mantener enlace anterior]
    end

    A --> B
    B --> C
    C --> D
    C --> E
    C --> F
    F -- Sí -- G
    F -- No -- H
    H -- Enlaza -- I
    I -- Es propio -- J
    I -- Otro usuario -- K
    F -- No y enlazado vacío -- H
    D -- Existente -- L
    E -- No encontrada -- M
    D -- Comprobar licencia anterior -- N
```

### Cómo funciona paso a paso

1. **Compra Android:** El `user_id` se hashea del `purchase_token` (`SHA-256("usuario:" + purchaseToken)`). Si hay id de instalación, se indexa como `instalacion:<id> → user_id`.
2. **Compra Windows:** El `user_id` se deriva del `order_id` (`hashUserIdWindows(licencia.order_id)`). El `purchase_token` en KV es el `orderId` (no el token de Digital Goods).
3. **Recompra:** Cuando Google emite un `purchase_token` nuevo, el `user_id` cambia. El id de instalación permite reencontrar al usuario y adoptar la identidad anterior (`usuario-conocido`), preservando el historial.
4. **Excepción crítica:** Si se reescribe `instalacion:<id>` apuntando al usuario nuevo y vacíoborrando el enlace, la pérdida es permanente: ni restaurar la copia de seguridad recupera el historial (`bug 2026-09-03`).
5. **Email:** Índice inverso opcional (`email:<correo> → user_id`). No concede licencia ni decide el historial. En Windows, la cuenta de la Store con sesión en el equipo decide la compra, no el correo de Ajustes.

### Reglas de adopción (identidad.ts)

- Sin instalación → adoptar identidad sin enlazar.
- Con instalación existente:
  - Si está libre → enlazar.
  - Si apunta a otro usuario → no reescribir (otro lo necesita para su historial).
  - Si apunta al mismo usuario → mantener (no reescribir).
  - Si apunta a otro y ese otro ya no existe → nuevo vínculo.
- **Nunca reescribir `instalacion:<id>`** si apunta a otro usuario.
- `tokenEncadenado`: si Google encadena la compra nueva con la anterior, es el mismo comprador (`recompra-encadenada`).
- Si el token viejo está caducado → adoptar nueva identidad.
- Si el token viejo sigue activo → rechazar (dos personas).
- Verificar licencia anterior como último recurso.

### Datos que se guardan en KV

| Clave | Contenido |
|---|---|
| `usuario:<user_id>` | Ficha completa: correo, plataforma, token, licencia |
| `instalacion:<id>` | `user_id` al que quedó vinculada esa instalación |
| `email:<correo>` | `user_id`, solo si existe |

Lo que se guarda como `purchase_token` en `usuario:<user_id>` **no es el paso 3**:
es el `order_id` del paso 4. Por eso tiene forma `mdr:0:<…>:<…>` y no parece una
Store ID key.

#### Quién es el comprador: la cuenta de la Store en ese equipo

El paso 2 es el único donde aparece una persona, y es donde de verdad se decide
todo lo demás. `GetCustomerPurchaseIdAsync` no recibe un identificador de
comprador: la Store usa **la cuenta de Microsoft con sesión iniciada en el equipo
donde corre la app**. La clave que devuelve es una credencial de *ese* comprador,
no de quien escribió su correo en Ajustes.

De ahí se siguen tres cosas, y ninguna tiene arreglo desde el backend:

- Si en ese equipo **no hay ninguna cuenta** iniciada en la Store, la clave sale
  vacía y la app no puede validar. Es el caso que ya contempla
  `store_winrt.rs::obtener_clave` con su mensaje explícito ("Inicia sesion en la
  Store con la cuenta que compro el soporte", líneas 164-172).
- Si hay sesión iniciada pero **es otra cuenta** —la de otro equipo, la de otro
  usuario, la que se haya añadido sin querer— la clave es de esa otra persona y
  la consulta de suscripciones no devuelve el `support_unlock`. El resultado es
  una licencia rechazada, no un error de red ni un fallo de compra.
- El **correo de Ajustes no viaja nunca a Microsoft** en este camino: no entra en
  la Store ID key ni se usa para elegir cuenta. Solo se envía a
  `POST /auth/verify-purchase`, donde el Worker lo usa para indexar al usuario ya
  verificado (`email:<correo>`). Por eso puede ser erróneo —incluso ficticio— sin
  invalidar nada, y a la vez no sirve para recuperar una licencia.

Matiz importante: **la Store no concede directamente la licencia**. Solo devuelve
la clave (`Store ID key`); quien la concede o la deniega es el backend Worker al
canjearla en `POST /auth/verify-purchase`. En una máquina compartida o en pruebas,
hay que iniciar sesión en la Store con la cuenta que compró el soporte antes de
esperar que la licencia valide. Cambiar el correo de la aplicación no cambia nada
de esto.

Dos distinciones que se confunden y de las que depende que el historial sobreviva:

- **Renovar no crea suscripción nueva.** Se renueva el mismo `id` y solo cambia
  `expirationTime`. Mismo `order_id`, mismo `user_id`, historial intacto. Es lo
  que pasó el 2026-10-16: la suscripción estaba caducada, se renovó y el
  `purchase_token` almacenado no se movió.
- **Cancelar y volver a contratar sí crea suscripción nueva**, con `id` nuevo. Ahí
  el `user_id` cambia y el historial se recupera por el id de instalación, según
  las reglas de `src/services/identidad.ts` de más arriba.

Para el complemento de pago único (`premium_unlock`) el ancla es el `orderId` de
la **colección**, que sí cambia en cada compra; el mismo mecanismo no aplica.

El **id de instalación** viaja además como `publisherUserId` en el paso 2, de modo
que Microsoft lo firma dentro de la Store ID key y el Worker lo recibe como
`licencia.instalacion_declarada`. Ese es el enlace criptográfico entre la
identidad de la Store y el `instalacion:<id>` de KV.

Por qué la Store ID key no se puede reproducir en local: la firma la hace
Microsoft y solo dentro de una app instalada desde la Store. En `tauri dev` no
hay identidad de paquete, así que WinRT no la emite. La validación de licencia
real solo es posible en el MSIX firmado; para probar el resto en local,
`.dev.vars` con `ENTORNO=development` más un usuario sembrado en el KV.

| Clave en KV | Contenido |
|---|---|
| `usuario:<user_id>` | Ficha completa: correo, plataforma, token, licencia |
| `instalacion:<id>` | `user_id` al que quedó vinculada esa instalación |
| `email:<correo>` | `user_id`, solo para usuarios que hayan dado correo |

## Seguridad

- Ningún token de GitHub llega nunca al cliente.
- Rate limiting por usuario (por defecto: 5 tickets/día, configurable).
- Todo el contenido generado por IA se sanitiza antes de publicarse como issue.
- Las propuestas de fix de la IA nunca se aplican automáticamente — quedan como comentario/draft PR pendiente de revisión manual.
- Verificación de compra siempre server-side: Google Play Developer API en
  Android, Microsoft Store Collection API en Windows. El cliente nunca decide si
  su licencia es válida.

## Cómo funciona una incidencia

### Estados

| Estado | Quién lo pone | Qué significa para el usuario |
|---|---|---|
| `enviada` | El Worker, al crear el issue | Registrada, nadie la ha mirado |
| `analizada` | El agente de IA | El asistente la ha analizado y ha respondido |
| `revision` | Un mantenedor (etiqueta o comentario) | Una persona la está mirando |
| `curso` | Un mantenedor | Confirmada como fallo, se trabaja en ella |
| `resuelta` | Un mantenedor | El equipo la da por resuelta — **propuesta, no cierre** |

Los eventos de GitHub pueden llegar fuera de orden. El Worker guarda las
etiquetas y los cambios de apertura o cierre en claves de entrega separadas de
la conversación. Al leer el ticket, aplica sus cambios por fecha. Una etiqueta
humana `enviada` puede volver desde `revision` o `curso` si es posterior. Tras
esa vuelta, una etiqueta humana `analizada` recupera el análisis completado
cuando está visible. Las etiquetas tempranas `enviada` y `analizada` preservan
`resuelta`.

### El agente

Al confirmar el borrador se registra el ticket como `enviada` y el análisis como
`pendiente`. El Worker prepara la primera respuesta en segundo plano, con hasta
dos intentos de inferencia de 10 segundos cada uno. Una respuesta útil recoge
lo que el asistente ha entendido, propone al menos una comprobación concreta
y pide los datos que falten cuando proceda. El Worker guarda la respuesta y
marca el análisis como `completado`. El estado pasa de `enviada` a `analizada`
si el equipo aún no lo ha avanzado.

Si se agotan los intentos, `analisis_estado` pasa a `fallido` y el ticket sigue
`enviada` si el equipo aún no lo ha avanzado. El historial muestra un acuse que
confirma la recepción y explica que el asistente no pudo analizar la incidencia.
Tanto la respuesta inicial como el acuse se guardan en KV antes de copiarse en
GitHub. El Worker guarda ese resultado en una clave independiente de la ficha
que actualizan los webhooks. Si KV rechaza las tres escrituras del resultado,
el Worker intenta guardar un acuse con estado `fallido` en una clave de
reserva. Si al cabo de dos minutos ambas claves siguen ausentes, el historial
intenta registrar ese acuse antes de mostrarlo. Devuelve HTTP 503 si falla la
lectura del resultado o la escritura de la reserva. Los registros de diagnóstico
incluyen el identificador del ticket, la fase, el resultado y la categoría de
error cuando procede.

La confirmación solo devuelve HTTP 200 si la ficha está guardada y el Worker ha
asegurado los índices de historial y webhook. Si falla el indexado, devuelve
HTTP 503 con `CONFIRMACION_PENDIENTE` y conserva el borrador. Repetir la
confirmación con el mismo identificador y usuario repara los índices de la
ficha ya visible en KV sin crear otro issue. El análisis se inicia al persistir
la ficha. Si GitHub confirma la creación del issue y se agotan las escrituras
de la ficha, el Worker intenta dejar un comprobante durante 24 horas. Un
reintento con ese comprobante recupera el mismo issue y la edición ya enviada.

Cada ticket tiene su propia clave de índice de historial. El listado combina
esas claves con el índice heredado por usuario, ordena por fecha y presenta
una sola entrada por ticket.

### Marcadores

La GitHub App publica con una sola identidad, así que el Worker distingue los
comentarios con un marcador HTML en la primera línea
(`src/utils/agente.ts`):

| Marcador | Qué es | Llega a la app |
|---|---|---|
| *(ninguno)* | Hipótesis técnica de la IA | No |
| `<!-- livestock:primera-respuesta -->` | Copia de la primera respuesta o del acuse | Sí, desde KV |
| `<!-- livestock:respuesta-agente -->` | Respuesta de seguimiento o primera respuesta antigua | Sí, por webhook |
| `<!-- livestock:mensaje-usuario -->` | Mensaje escrito desde la app | No — ya está en KV |

El Worker escapa el HTML que escriben el usuario y la IA antes de anteponer un
marcador al comentario de GitHub.

### Confirmación de la resolución

`resuelta` la marca el equipo, que no puede saber si al usuario le ha servido.
Hasta que llega su confirmación es una propuesta, y la app se lo pregunta:

- **Sí** → `POST /tickets/:id/confirmar` registra `confirmada_at` para el cierre
  vigente, comenta y cierra el issue. La fecha del cierre original y el hilo
  se conservan.
- **No** → un mensaje normal por `/responder`: reabre el issue y devuelve la
  incidencia a `revision` (no a `curso`: vuelve a la cola, nadie está con ella).

El «no» no es un botón aparte, es el de enviar el mensaje: rechazar una
solución obliga a contar qué sigue fallando.

Las dos degradaciones ante un fallo de GitHub van a propósito en sentidos
opuestos. Al **reabrir**, si GitHub no acepta, no se toca el estado local: una
incidencia «en revisión» con el issue cerrado no la ve nadie. Al **confirmar**,
si GitHub falla se guarda igual: para el usuario el asunto está zanjado, y un
issue abierto de más solo cuesta una revisión.

### Límites

Dos cupos diarios **separados**, por usuario y en UTC: `MAX_TICKETS_PER_DAY`
(5) y `MAX_MENSAJES_PER_DAY` (10). Agotar el de mensajes respondiendo a soporte
no debe impedirte reportar un fallo nuevo.

## Notas de operación

- **KV es eventualmente consistente en lectura**: `wrangler kv key get` puede
  devolver un valor viejo hasta ~60 s después de que el Worker haya escrito. Para
  comprobar si un webhook se aplicó, mira la respuesta de la entrega en GitHub,
  no KV.
- **Wrangler no hereda bindings ni vars por entorno**: todo lo que esté en
  `[vars]` hay que repetirlo en `[env.production.vars]`.
- Un `var` vacío **pisa** al secreto del mismo nombre.
- Las etiquetas `estado:*` las crea GitHub sola al asignarlas, pero conviene
  tenerlas creadas en el repo de soporte para que salgan con color en el tablero.

## Gobernanza con la Factoría (Software Factory) y Autorización de Propietario

El backend de soporte técnico con IA se desarrolla dentro de la **Sdog Farm Software Factory** (`SADOCKDOG/Autonomous-AI-Dev-Infrastructure`), que actúa como fuente de verdad para gobernanza, identidades y operaciones de desarrollo:

- La orquestación multiagente, la máquina de estados y la barrera de firma humana auditada corresponden al repositorio Factory.
- **Gobernanza conceptual de Factory (no comportamiento de este API):** el modelo previsto para autorizar merges de Pull Requests separa Owner (FIDO) → App Exec → GitHub merge, con el DOI como intermediario de desarrollo aún previsto. Esto no describe la identidad ni el comportamiento de la GitHub App de soporte: este backend gestiona incidencias/issues y no ejecuta merges de PR ni actúa como DOI/App Exec (`src/types.ts`, `src/services/github.ts`).
- **Permisos de la GitHub App:** el apartado «Stack» y «Configuración inicial → Crear la GitHub App» de este README describen `Issues: Read & Write`, mientras que un comentario en `src/services/github.ts` prescribe `Issues: write` únicamente. No hay en el repositorio un manifiesto de la App ni evidencia de sus permisos actualmente instalados; por tanto, el conjunto real de permisos queda **no verificado**.
- Fuentes de verdad del diseño: `docs/OWNER_AUTHORIZATION.md`, `docs/security/DEV_OPERATIONS_INTERMEDIARY.md` y `docs/specifications/doi/` del repositorio Factory.

**Estado:** Owner Authorization/DOI es diseño documentado; integración del desarrollo pendiente de revisión; validación operativa pendiente. Esta PR es solo documental: no implementa ni corrige capacidades ni valida la seguridad de Console. El gap de comportamiento específico está documentado en [Console #1](https://github.com/SADOCKDOG/Console-AI-Dev-Infrastructure/pull/1).

> **Estado de capacidades (fase D2-C, documentación):** este cambio es exclusivamente de documentación. No constituye DOI operativo, activación de Apps, credenciales, permisos, autorización operativa del propietario ni capacidad operativa de integración. El estado operativo del proyecto se reporta en «Estado del proyecto».

---

## Estado del proyecto

✅ **En producción.** Ciclo completo verificado de punta a punta: creación,
respuesta del agente, mensajes en las dos direcciones, los cinco estados y el
cierre con `cerrada_at`.

Pendiente: notificaciones push al usuario cuando llega una respuesta (hoy la app
solo consulta al abrirse y al volver del segundo plano) y aviso al equipo cuando
el usuario escribe (se resuelve con los ajustes de watch del repo de soporte, sin
código).

## Licencia

Todos los derechos reservados. La aplicación Livestock Manager puede usarse gratuitamente según las condiciones de la Microsoft Store; el código de este backend no se distribuye bajo licencia de código abierto.


