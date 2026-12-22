import type { FastifyInstance } from 'fastify';
import helmet from '@fastify/helmet';

export async function securityHeadersPlugin(app: FastifyInstance) {
  await app.register(helmet, {
    hsts: {
      maxAge: 31_536_000,
      includeSubDomains: true,
    },
  });
}
