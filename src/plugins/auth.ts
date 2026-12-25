import fastifyJwt from '@fastify/jwt';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError, errorSchema } from '../errors.ts';

export const ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type Role = (typeof ROLES)[number];

/** 'public' needs no token; a list names the roles allowed in. */
export type Access = 'public' | readonly Role[];

/** A token carries only who and which role: anyone holding it can read it. */
export interface Identity {
  sub: string;
  role: Role;
}

declare module 'fastify' {
  interface FastifyContextConfig {
    access?: Access;
    /** Also takes the token as ?token=, for clients that cannot set a header. */
    queryToken?: boolean;
  }
}
declare module 'fastify' {
  interface FastifyInstance {
    /** Every route that needs no token, as "METHOD /path". The docs pages are not listed. */
    publicRoutes: string[];
  }
}
declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: Identity;
    user: Identity;
  }
}

const claims = z.object({ sub: z.uuid(), role: z.enum(ROLES) });
const isDocs = (url = '') => url === '/docs' || url.startsWith('/docs/');

async function authenticate(request: FastifyRequest): Promise<Identity> {
  try {
    await request.jwtVerify();
    return claims.parse(request.user);
  } catch (error) {
    // Every failure means "not authenticated". The plugin would turn some (a wrong algorithm) into 500.
    request.log.warn({ reason: (error as { code?: string }).code ?? 'bad claims' }, 'token rejected');
    throw new AppError(401, 'UNAUTHENTICATED', 'A valid bearer token is required');
  }
}

/** One check for every request. A route that declares nothing is closed to everyone. */
export async function registerAuth(app: FastifyInstance, secret: string): Promise<void> {
  await app.register(fastifyJwt, {
    secret,
    sign: { algorithm: 'HS256', expiresIn: '7d' },
    // Only our own algorithm: the token header never chooses. "exp" is optional unless required here.
    verify: { algorithms: ['HS256'], requiredClaims: ['sub', 'role', 'exp'] },
  });

  app.decorate('publicRoutes', [] as string[]);

  // The docs show a padlock on exactly the routes this file protects.
  app.addHook('onRoute', (route) => {
    if (route.config?.access === 'public') {
      for (const method of [route.method].flat()) app.publicRoutes.push(`${method} ${route.url}`);
    }
    if (!Array.isArray(route.config?.access)) return;
    const schema = route.schema ?? {};
    route.schema = {
      ...schema,
      security: [{ bearerAuth: [] }],
      response: { 401: errorSchema, 403: errorSchema, ...(schema.response as object | undefined) },
    };
  });

  app.addHook('onRequest', async (request) => {
    if (request.is404) return;
    const { url, config } = request.routeOptions;
    if (config.access === 'public' || isDocs(url)) return;

    const { token } = (request.query ?? {}) as { token?: unknown };
    if (config.queryToken && !request.headers.authorization && typeof token === 'string') {
      request.headers.authorization = `Bearer ${token}`;
    }
    const { sub, role } = await authenticate(request);
    if (!config.access?.includes(role)) {
      request.log.warn({ userId: sub, role, route: url }, 'access denied');
      throw new AppError(403, 'FORBIDDEN', 'Your role cannot do this');
    }
  });
}
