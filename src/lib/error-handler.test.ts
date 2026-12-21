import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { registerErrorHandler, resolveErrorResponse } from './error-handler';
import {
  ErrorCodes,
  NotFoundError,
  InternalServerError,
  ValidationError,
} from '../utils/errors';

function buildApp() {
  const warn = vi.fn();
  const error = vi.fn();
  const app = Fastify();
  registerErrorHandler(app, { warn, error });
  return { app, warn, error };
}

describe('resolveErrorResponse', () => {
  it('maps AppError through its status, code, and expose flag', () => {
    const notFound = resolveErrorResponse(new NotFoundError('User'));
    expect(notFound.statusCode).toBe(404);
    expect(notFound.code).toBe(ErrorCodes.NOT_FOUND);
    expect(notFound.message).toBe('User not found');
    expect(notFound.logLevel).toBe('warn');

    const internal = resolveErrorResponse(new InternalServerError());
    expect(internal.statusCode).toBe(500);
    expect(internal.code).toBe(ErrorCodes.INTERNAL_ERROR);
    expect(internal.message).toBe('An unexpected error occurred');
    expect(internal.logLevel).toBe('error');
  });

  it('never exposes non-operational AppError messages', () => {
    const err = new InternalServerError('DB password is wrong');
    const resolved = resolveErrorResponse(err);
    expect(resolved.message).not.toContain('DB password');
    expect(resolved.details).toBeUndefined();
  });

  it('maps ZodError to VALIDATION_ERROR with field-level details', () => {
    const schema = z.object({ email: z.string().email() });
    const result = schema.safeParse({ email: 'nope' });
    expect(result.success).toBe(false);
    if (result.success) return;

    const resolved = resolveErrorResponse(result.error);
    expect(resolved.statusCode).toBe(400);
    expect(resolved.code).toBe(ErrorCodes.VALIDATION_ERROR);
    expect(resolved.details).toMatchObject({
      issues: [{ path: 'email', message: expect.any(String) }],
    });
  });

  it('maps unknown errors to INTERNAL_ERROR without leaking details', () => {
    const resolved = resolveErrorResponse(new Error('connection string postgres://user:pass@db'));
    expect(resolved.statusCode).toBe(500);
    expect(resolved.code).toBe(ErrorCodes.INTERNAL_ERROR);
    expect(resolved.message).toBe('An unexpected error occurred');
    expect(resolved.logLevel).toBe('error');
  });
});

describe('registerErrorHandler HTTP behavior', () => {
  it('returns the standard envelope for thrown AppError', async () => {
    const { app, warn } = buildApp();
    app.get('/boom', async () => {
      throw new NotFoundError('Thing');
    });
    await app.ready();

    const res = await app.inject({ method: 'GET', url: '/boom' });
    expect(res.statusCode).toBe(404);
    const body = res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe(ErrorCodes.NOT_FOUND);
    expect(body.error.message).toBe('Thing not found');
    expect(typeof body.timestamp).toBe('string');
    expect(warn).toHaveBeenCalled();

    await app.close();
  });

  it('returns 400 with field details for ZodError', async () => {
    const { app } = buildApp();
    const schema = z.object({ age: z.coerce.number().int().min(0) });
    app.post('/age', async (request) => {
      schema.parse(request.body);
      return { ok: true };
    });
    await app.ready();

    const res = await app.inject({ method: 'POST', url: '/age', payload: { age: 'abc' } });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error.code).toBe(ErrorCodes.VALIDATION_ERROR);
    expect(body.error.details.issues[0].path).toBe('age');

    await app.close();
  });

  it('returns 404 standard envelope for unknown routes', async () => {
    const { app, warn } = buildApp();
    await app.ready();

    const res = await app.inject({ method: 'GET', url: '/does-not-exist' });
    expect(res.statusCode).toBe(404);
    const body = res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe(ErrorCodes.NOT_FOUND);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ url: '/does-not-exist' }),
      'Route not found'
    );

    await app.close();
  });

  it('logs unexpected errors at error level without exposing the stack to clients', async () => {
    const { app, error } = buildApp();
    app.get('/explode', async () => {
      throw new Error('secret internal detail');
    });
    await app.ready();

    const res = await app.inject({ method: 'GET', url: '/explode' });
    expect(res.statusCode).toBe(500);
    const body = res.json();
    expect(body.error.code).toBe(ErrorCodes.INTERNAL_ERROR);
    expect(body.error.message).toBe('An unexpected error occurred');
    expect(res.payload).not.toContain('secret internal detail');
    expect(res.payload).not.toContain('at ');
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 500, stack: expect.any(String) }),
      expect.stringContaining(ErrorCodes.INTERNAL_ERROR)
    );

    await app.close();
  });

  it('keeps ValidationError details on 400 responses', async () => {
    const { app } = buildApp();
    app.get('/invalid', async () => {
      throw new ValidationError('The request data is invalid', {
        issues: [{ path: 'email', message: 'Invalid email address' }],
      });
    });
    await app.ready();

    const res = await app.inject({ method: 'GET', url: '/invalid' });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error.code).toBe(ErrorCodes.VALIDATION_ERROR);
    expect(body.error.details.issues).toEqual([
      { path: 'email', message: 'Invalid email address' },
    ]);

    await app.close();
  });
});
