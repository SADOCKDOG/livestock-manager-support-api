/**
 * Worker de soporte de Livestock Manager.
 *
 * Recibe incidencias desde la app, las estructura con IA y crea issues en el
 * repo de soporte. Nunca genera commits, ramas ni pull requests: el mantenedor
 * no tiene nada que aprobar, solo lee y responde.
 *
 * Rutas:
 *   POST /auth/verify-purchase    verifica la compra y emite sesion
 *   GET  /auth/me                 estado de la licencia
 *   POST /auth/ms/ticket-compras  ticket de Entra ID con audiencia de COMPRAS
 *                                 (la que usa la compra de support_unlock)
 *   POST /auth/ms/ticket          igual, pero audiencia de COLECCIONES
 *   POST /tickets                 estructura el reporte (devuelve borrador)
 *   POST /tickets/confirm         crea el issue tras validarlo el usuario
 *   GET  /tickets                 incidencias propias
 *   GET  /tickets/:id             detalle de una incidencia
 *   POST /tickets/:id/responder   mensaje del usuario (puede disparar el agente)
 *   POST /tickets/:id/confirmar   el usuario acepta la resolucion
 *   POST /webhooks/github         cambios de estado desde GitHub (HMAC)
 */

import { Hono, type MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';
import auth from './routes/auth';
import tickets from './routes/tickets';
import webhooks from './routes/webhooks';
import type { Env, Variables } from './types';
import {
  crearMiddlewareAccessQa,
  verificarAccessQa,
} from './middleware/access-qa';

export function crearApp(verificarAccess = verificarAccessQa) {
  const app = new Hono<{ Bindings: Env; Variables: Variables }>();
  const middlewareAccessQa = crearMiddlewareAccessQa(verificarAccess);

  /**
   * Origenes permitidos. La app Android usa https://localhost (Capacitor) y la
   * PWA su dominio de Pages. El webhook de GitHub no pasa por CORS.
   */
  const ORIGENES = [
    'https://localhost',
    'capacitor://localhost',
    'http://localhost:8080',
    'http://localhost:8088',
    'https://sadockdog.github.io',
    // La app de escritorio (Tauri 2) sirve el frontend desde su propio origen.
    'tauri://localhost',
    'http://tauri.localhost',
    'https://tauri.localhost',
  ];

  const metodosCors = ['POST', 'GET', 'OPTIONS'];
  const cabecerasCors = ['Authorization', 'Content-Type'];
  const corsQa = cors({
    origin: ORIGENES,
    allowMethods: metodosCors,
    allowHeaders: cabecerasCors,
    credentials: true,
  });

  type Middleware = MiddlewareHandler<{ Bindings: Env; Variables: Variables }>;
  function conCorsQa(corsHabitual: Middleware): Middleware {
    return (c, next) => {
      const origen = c.req.header('Origin');
      return c.env?.ENTORNO === 'qa' && origen && ORIGENES.includes(origen)
        ? corsQa(c, next)
        : corsHabitual(c, next);
    };
  }

  // Access se valida antes de CORS. En OAuth QA, OPTIONS sin aserción se deniega;
  // con aserción válida el middleware responde 405 y no publica preflight.
  app.use('/', middlewareAccessQa);
  app.use('/auth/*', middlewareAccessQa);
  app.use('/tickets/*', middlewareAccessQa);

  app.use(
    '/auth/*',
    conCorsQa(cors({ origin: ORIGENES, allowMethods: metodosCors })),
  );
  app.use(
    '/tickets/*',
    conCorsQa(
      cors({
        origin: ORIGENES,
        allowMethods: metodosCors,
        allowHeaders: cabecerasCors,
      }),
    ),
  );

  app.route('/auth', auth);
  app.route('/tickets', tickets);
  app.route('/webhooks', webhooks);

  app.get('/', (c) =>
    c.json({ servicio: 'livestock-manager-support-api', ok: true }),
  );

  app.notFound((c) => c.json({ error: 'Ruta no encontrada' }, 404));

  app.onError((err, c) => {
    // El detalle va al log; al cliente solo un mensaje generico, para no filtrar
    // como esta montado el backend.
    console.error('[error]', err);
    return c.json({ error: 'Error interno' }, 500);
  });

  return app;
}

export { CoordinacionTicket } from './services/coordinacion-ticket';
const app = crearApp();
export default app;
