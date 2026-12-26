import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyBaseLogger, type FastifyReply } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { clientErrorHandler } from './client-errors.ts';
import { AppError, describeError, errorBody } from './errors.ts';
import { authRoutes } from './modules/auth/routes.ts';
import { dispatchRoutes } from './modules/dispatch/routes.ts';
import { createDispatcher, type DispatchSettings } from './modules/dispatch/worker.ts';
import { evalRoutes } from './modules/eval/routes.ts';
import { healthRoutes, type HealthChecks } from './modules/health/routes.ts';
import { locationRoutes } from './modules/locations/routes.ts';
import { orderRoutes } from './modules/orders/routes.ts';
import { paymentRoutes } from './modules/payments/routes.ts';
import type { LlmSettings } from './modules/support/llm.ts';
import { supportRoutes } from './modules/support/routes.ts';
import { publisher } from './modules/tracking/publish.ts';
import { trackingRoutes } from './modules/tracking/routes.ts';
import { registerAuth } from './plugins/auth.ts';
import { registerDocs } from './plugins/docs.ts';
import { registerRateLimit } from './plugins/rate-limit.ts';

export interface AppDeps {
  logger: FastifyBaseLogger;
  checks: HealthChecks;
  jwtSecret: string;
  /** Signs payment webhooks. */
  webhookSecret: string;
  db: pg.Pool;
  /** Rider positions. Without it the location routes are not registered. */
  redis?: Redis;
  /** Offers orders to riders. Runs only if Redis is given. */
  dispatch?: Partial<DispatchSettings>;
  /** How often silent riders are taken offline. */
  sweepMs?: number;
  /** How often live streams are checked against the database, and sent a heartbeat. */
  trackMs?: number;
  heartbeatMs?: number;
  /** Per-caller request limits. Off unless asked for, and needs Redis. */
  rateLimit?: { clientIpHeader?: string };
  /** Exposes the unauthenticated test hooks. Off unless asked for. */
  evalHooks?: boolean;
  /** How long a caller has to send a whole request. Does not limit how long a response takes. */
  requestTimeoutMs?: number;
  /** How long shutdown waits for open connections before cutting them. Keep below the exit limit. */
  shutdownGraceMs?: number;
  /** Order support. Redis defaults to the one above; without "llm" every answer is a template. */
  support?: { redis?: Redis; llm?: LlmSettings };
  /** Releases database and Redis connections after in-flight requests finish. */
  close?: () => Promise<void>;
}

export async function buildApp(deps: AppDeps) {
  const requestTimeout = deps.requestTimeoutMs ?? 10_000;
  const app = Fastify({
    requestTimeout,
    http: {
      // Must not exceed requestTimeout: Fastify sets that one late, and Node then swaps the two limits,
      // leaving a stalled body with the 60 s headers default.
      headersTimeout: requestTimeout,
      // Node only looks for late requests this often (30 s unless told otherwise).
      connectionsCheckingInterval: Math.min(requestTimeout, 1_000),
    },
    loggerInstance: deps.logger,
    genReqId: () => randomUUID(),
    bodyLimit: 64 * 1024,
    // Fastify's own answers for these two have a different error shape.
    clientErrorHandler: clientErrorHandler(deps.logger),
    return503OnClosing: false,
    // Errors raised before routing (such as a malformed URL) skip the error handler.
    frameworkErrors: (error, _request, reply) => {
      const { status, code, message } = describeError(error);
      void (reply as unknown as FastifyReply).code(status).send(errorBody(code, message));
    },
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Set before any plugin so every module inherits them.
  app.setErrorHandler((error, request, reply) => {
    const { status, code, message } = describeError(error);
    if (status >= 500) request.log.error({ err: error }, 'request failed');
    else request.log.info({ code, reason: message }, 'request rejected');
    if (error instanceof AppError) reply.headers(error.headers);
    if (status === 401) reply.header('www-authenticate', 'Bearer');
    return reply.code(status).send(errorBody(code, message));
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send(errorBody('NOT_FOUND', 'Route not found')));

  // Some clients send "Content-Type: application/json" with no body (e.g. accepting an offer).
  const parseJson = app.getDefaultJsonParser('error', 'error');
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    if (body.length === 0) return done(null, {});
    parseJson(request, body as string, done);
  });

  app.addHook('onSend', async (_request, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cache-control', 'no-store');
    // Browsers ignore this over plain HTTP, so local development is unaffected.
    reply.header('strict-transport-security', 'max-age=31536000');
  });
  let draining = false;
  app.addHook('onRequest', async () => {
    if (draining) throw new AppError(503, 'UNAVAILABLE', 'Shutting down, try again');
  });
  // Closing stops Node's timeout checks and waits for every open connection, so cut what is left.
  app.addHook('preClose', async () => {
    draining = true;
    setTimeout(() => app.server.closeAllConnections(), deps.shutdownGraceMs ?? 5_000).unref();
  });
  const close = deps.close;
  if (close) app.addHook('onClose', close);

  await registerDocs(app);
  await registerAuth(app, deps.jwtSecret);
  // For someone who opens the bare address in a browser.
  app.get('/', { config: { access: 'public' }, schema: { hide: true } }, (_request, reply) => reply.redirect('/docs'));
  if (deps.redis && deps.rateLimit) registerRateLimit(app, deps.redis, deps.rateLimit);
  await app.register(healthRoutes, { checks: deps.checks });
  await app.register(authRoutes, { db: deps.db });
  const dispatcher = deps.redis
    ? createDispatcher(deps.db, deps.redis, { radiusKm: 5, maxAgeMinutes: 15, ...deps.dispatch }, deps.logger)
    : undefined;
  // Before onClose, which ends the database pool the worker uses.
  if (dispatcher) app.addHook('preClose', dispatcher.close);
  const publish = deps.redis ? publisher(deps.redis, app.log) : undefined;
  await app.register(orderRoutes, { db: deps.db, onFreed: dispatcher?.trigger, publish });
  await app.register(paymentRoutes, { db: deps.db, secret: deps.webhookSecret, publish });
  await app.register(dispatchRoutes, { db: deps.db, publish });
  if (deps.redis) {
    await app.register(trackingRoutes, {
      db: deps.db,
      redis: deps.redis,
      refreshMs: deps.trackMs,
      heartbeatMs: deps.heartbeatMs,
    });
    await app.register(locationRoutes, {
      db: deps.db,
      redis: deps.redis,
      sweepMs: deps.sweepMs,
      onOnline: dispatcher?.trigger,
    });
  }
  await app.register(supportRoutes, { db: deps.db, redis: deps.redis, ...deps.support });
  if (deps.evalHooks) await app.register(evalRoutes, { db: deps.db });

  return app;
}
