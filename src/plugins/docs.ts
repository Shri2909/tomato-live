import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { FastifyInstance } from 'fastify';
import { jsonSchemaTransform } from 'fastify-type-provider-zod';
import { addExamples, API_DESCRIPTION } from './docs-content.ts';

/** Must be awaited before any route is declared, or the route is left out of the spec. */
export async function registerDocs(app: FastifyInstance): Promise<void> {
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live',
        description: API_DESCRIPTION,
        version: '0.1.0',
      },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
    transform: jsonSchemaTransform,
    transformObject: (input) => ('openapiObject' in input ? addExamples(input.openapiObject) : input.swaggerObject),
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
}
