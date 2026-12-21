import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { validateBody, validateParams, validateQuery } from './validation';
import { ErrorCodes } from '../utils/errors';

const bodySchema = z
  .object({
    email: z.string().trim().toLowerCase().email(),
    age: z.coerce.number().int().min(0).max(150),
    active: z.coerce.boolean().optional(),
  })
  .strict();

const querySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

const paramsSchema = z
  .object({
    id: z.string().uuid(),
  })
  .strict();

async function buildApp() {
  const app = Fastify();

  app.post(
    '/body',
    { preHandler: validateBody(bodySchema) },
    async (request) => ({ body: request.body })
  );
  app.get(
    '/query',
    { preHandler: validateQuery(querySchema) },
    async (request) => ({ query: request.query })
  );
  app.get(
    '/params/:id',
    { preHandler: validateParams(paramsSchema) },
    async (request) => ({ params: request.params })
  );

  await app.ready();
  return app;
}

describe('validateBody', () => {
  it('accepts valid input and replaces request.body with parsed data', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/body',
      payload: { email: '  User@Example.COM ', age: '30', active: 'true' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().body).toEqual({
      email: 'user@example.com',
      age: 30,
      active: true,
    });
    await app.close();
  });

  it('rejects invalid input with 400 and field-level details', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/body',
      payload: { email: 'not-an-email', age: -5 },
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe(ErrorCodes.VALIDATION_ERROR);
    const paths = body.error.details.issues.map((i: { path: string }) => i.path);
    expect(paths).toContain('email');
    expect(paths).toContain('age');
    await app.close();
  });

  it('rejects unknown fields when the schema is strict', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/body',
      payload: { email: 'a@b.co', age: 20, extra: 'nope' },
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error.details.issues.some((i: { path: string }) => i.path === 'extra')).toBe(true);
    await app.close();
  });

  it('coerces string query values to numbers', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/query?page=2&limit=50' });

    expect(res.statusCode).toBe(200);
    expect(res.json().query).toEqual({ page: 2, limit: 50 });
    await app.close();
  });

  it('applies query defaults when optional params are omitted', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/query' });

    expect(res.statusCode).toBe(200);
    expect(res.json().query).toEqual({ page: 1, limit: 20 });
    await app.close();
  });

  it('rejects non-numeric query values with 400', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/query?page=abc' });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe(ErrorCodes.VALIDATION_ERROR);
    await app.close();
  });

  it('validates path params', async () => {
    const app = await buildApp();

    const ok = await app.inject({
      method: 'GET',
      url: '/params/123e4567-e89b-12d3-a456-426614174000',
    });
    expect(ok.statusCode).toBe(200);

    const bad = await app.inject({ method: 'GET', url: '/params/not-a-uuid' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe(ErrorCodes.VALIDATION_ERROR);
    await app.close();
  });
});
