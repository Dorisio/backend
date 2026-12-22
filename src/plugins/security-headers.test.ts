import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { securityHeadersPlugin } from './security-headers';

describe('security headers', () => {
  it('sets HSTS with one-year max-age and subdomains', async () => {
    const app = Fastify();
    await app.register(securityHeadersPlugin);
    app.get('/health', async () => ({ ok: true }));
    await app.ready();

    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.headers['strict-transport-security']).toBe(
      'max-age=31536000; includeSubDomains'
    );
    await app.close();
  });
});
