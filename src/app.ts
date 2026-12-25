import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyBaseLogger, type FastifyReply } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import type pg from 'pg';
import { AppError, describeError, errorBody } from './errors.ts';
import { authRoutes } from './modules/auth/routes.ts';
import { evalRoutes } from './modules/eval/routes.ts';
import { healthRoutes, type HealthChecks } from './modules/health/routes.ts';
import { registerAuth } from './plugins/auth.ts';
import { registerDocs } from './plugins/docs.ts';

export interface AppDeps {
  logger: FastifyBaseLogger;
  checks: HealthChecks;
  jwtSecret: string;
  db: pg.Pool;
  /** Exposes the unauthenticated test hooks. Off unless asked for. */
  evalHooks?: boolean;
  /** Releases database and Redis connections after in-flight requests finish. */
  close?: () => Promise<void>;
}

export async function buildApp(deps: AppDeps) {
  const app = Fastify({
    loggerInstance: deps.logger,
    genReqId: () => randomUUID(),
    bodyLimit: 64 * 1024,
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
  const close = deps.close;
  if (close) app.addHook('onClose', close);

  await registerDocs(app);
  await registerAuth(app, deps.jwtSecret);
  await app.register(healthRoutes, { checks: deps.checks });
  await app.register(authRoutes, { db: deps.db });
  if (deps.evalHooks) await app.register(evalRoutes, { db: deps.db });

  return app;
}
