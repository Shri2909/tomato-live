import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type pg from 'pg';
import { z } from 'zod';
import { AppError, errorSchema } from '../../errors.ts';
import { ROLES } from '../../plugins/auth.ts';
import { createCredentialCheck } from './service.ts';

const loginBody = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .min(1)
    .max(254)
    .refine((value) => !/\p{Cc}/u.test(value), 'must not contain control characters')
    .meta({ examples: ['customer@tomato.test'] }),
  password: z.string().min(1).max(128).meta({ examples: ['tomato-demo-customer-2026'] }),
});

const loginResponse = z.object({ token: z.string(), user: z.object({ id: z.string(), role: z.enum(ROLES) }) });

export const authRoutes: FastifyPluginAsyncZod<{ db: pg.Pool }> = async (app, { db }) => {
  const checkCredentials = await createCredentialCheck(db);

  app.post(
    '/api/auth/login',
    {
      config: { access: 'public', rateLimit: 'login' },
      schema: {
        summary: 'Exchange email and password for a token',
        body: loginBody,
        response: { 200: loginResponse, 400: errorSchema, 401: errorSchema, 429: errorSchema, 503: errorSchema },
      },
    },
    async (request) => {
      const { userId, user } = await checkCredentials(request.body.email, request.body.password);
      if (!user) {
        request.log.warn({ userId }, 'login failed');
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
      }
      request.log.info({ userId: user.id, role: user.role }, 'login succeeded');
      return { token: app.jwt.sign({ sub: user.id, role: user.role }), user: { id: user.id, role: user.role } };
    },
  );
};
