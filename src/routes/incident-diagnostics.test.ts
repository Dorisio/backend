import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { incidentDiagnosticsRoutes } from './incident-diagnostics';

function createPrisma() {
  return {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === 'admin_1' ? { id: 'admin_1', role: 'admin' } : null,
    },
  };
}

async function build() {
  const app = Fastify();
  await app.register(incidentDiagnosticsRoutes(createPrisma() as never));
  return app;
}

describe('POST /api/v1/admin/incidents/diagnose', () => {
  const previousToken = process.env.INCIDENT_DIAGNOSTICS_TOKEN;
  const previousBaseUrl = process.env.DIAGNOSTICS_BASE_URL;

  beforeEach(() => {
    process.env.INCIDENT_DIAGNOSTICS_TOKEN = 'tok-123';
    // Unreachable port keeps the route test hermetic: probes fail fast and the
    // report deterministically contains the backend-down finding.
    process.env.DIAGNOSTICS_BASE_URL = 'http://127.0.0.1:9';
  });

  afterEach(() => {
    if (previousToken === undefined) delete process.env.INCIDENT_DIAGNOSTICS_TOKEN;
    else process.env.INCIDENT_DIAGNOSTICS_TOKEN = previousToken;
    if (previousBaseUrl === undefined) delete process.env.DIAGNOSTICS_BASE_URL;
    else process.env.DIAGNOSTICS_BASE_URL = previousBaseUrl;
  });

  it('runs diagnostics for a valid alertmanager token and returns runbook-linked findings', async () => {
    const app = await build();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/incidents/diagnose',
      headers: { 'x-diagnostics-token': 'tok-123' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.success).toBe(true);
    expect(Array.isArray(body.data.findings)).toBe(true);
    expect(body.data.findings.length).toBeGreaterThan(0);
    for (const finding of body.data.findings) {
      expect(finding.runbook.url).toContain('docs/runbooks/');
    }
    expect(body.data.findings.some((finding: { runbook: { slug: string } }) => finding.runbook.slug === 'backend-down')).toBe(true);
  });

  it('runs diagnostics for an authenticated admin without the token header', async () => {
    const app = await build();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/incidents/diagnose',
      headers: { 'x-user-id': 'admin_1' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.baseUrl).toBe('http://127.0.0.1:9');
  });

  it('rejects bad tokens and unauthenticated callers', async () => {
    const app = await build();
    const badToken = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/incidents/diagnose',
      headers: { 'x-diagnostics-token': 'wrong' },
    });
    const anon = await app.inject({ method: 'POST', url: '/api/v1/admin/incidents/diagnose' });
    const nonAdmin = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/incidents/diagnose',
      headers: { 'x-user-id': 'user_1' },
    });
    expect(badToken.statusCode).toBe(401);
    expect(anon.statusCode).toBe(401);
    expect(nonAdmin.statusCode).toBe(401);
  });
});
