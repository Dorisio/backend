import type { FastifyReply, FastifyRequest } from 'fastify';
import { Counter, Gauge } from 'prom-client';
import {
  RATE_LIMIT_EXEMPTIONS,
  RATE_LIMIT_POLICIES,
  RATE_LIMIT_RULES,
  routeMatches,
} from '../config/rate-limit';

/**
 * Rate limit observability (#256).
 *
 * Every response is classified with the central route-class tables from
 * `config/rate-limit.ts` and counted into Prometheus series that the
 * `/metrics` endpoint already exposes:
 *
 * - `dorisio_rate_limit_requests_total{class,route,outcome}` — usage by
 *   endpoint, split into allowed and rejected (HTTP 429) requests.
 * - `dorisio_rate_limit_client_requests_total{client,route,class}` — per
 *   client usage, so dashboards can estimate how close a client is to its
 *   budget.
 * - `dorisio_rate_limit_client_rejections_total{client,route}` — clients
 *   that have exceeded their limit.
 * - `dorisio_rate_limit_configured_max{class}` /
 *   `dorisio_rate_limit_configured_window_seconds{class}` — the configured
 *   budgets themselves, so the dashboard can compute usage ratios.
 */

export type RateLimitOutcome = 'allowed' | 'rejected';

export const rateLimitRequests = new Counter({
  name: 'dorisio_rate_limit_requests_total',
  help: 'Requests classified by rate-limit class and route, split by allowed/rejected outcome',
  labelNames: ['class', 'route', 'outcome'],
});

export const rateLimitClientRequests = new Counter({
  name: 'dorisio_rate_limit_client_requests_total',
  help: 'Requests per client, route and rate-limit class',
  labelNames: ['client', 'route', 'class'],
});

export const rateLimitClientRejections = new Counter({
  name: 'dorisio_rate_limit_client_rejections_total',
  help: 'Rejected (HTTP 429) responses per client and route',
  labelNames: ['client', 'route'],
});

export const rateLimitConfiguredMax = new Gauge({
  name: 'dorisio_rate_limit_configured_max',
  help: 'Configured request budget per rate-limit class',
  labelNames: ['class'],
});

export const rateLimitConfiguredWindow = new Gauge({
  name: 'dorisio_rate_limit_configured_window_seconds',
  help: 'Configured rate-limit window per class, in seconds',
  labelNames: ['class'],
});

for (const [rateClass, policy] of Object.entries(RATE_LIMIT_POLICIES)) {
  rateLimitConfiguredMax.set({ class: rateClass }, policy.max);
  rateLimitConfiguredWindow.set({ class: rateClass }, policy.timeWindowMs / 1000);
}

function stripQuery(url: string): string {
  const index = url.indexOf('?');
  return index === -1 ? url : url.slice(0, index);
}

/**
 * The registered URL pattern (e.g. `/api/v1/creators/:username`) when
 * Fastify has matched a route, so metric cardinality stays bounded;
 * unmatched requests fall back to their concrete path.
 */
function routePattern(request: FastifyRequest): string {
  const pattern = request.routeOptions?.url;
  return typeof pattern === 'string' && pattern.length > 0 ? pattern : stripQuery(request.url);
}

/** Classifies a route with the central exemption/rule tables; default is `public`. */
export function classifyRoute(method: string, route: string): string {
  if (RATE_LIMIT_EXEMPTIONS.some((matcher) => routeMatches(matcher, method, route))) {
    return 'exempt';
  }
  const rule = RATE_LIMIT_RULES.find((matcher) => routeMatches(matcher, method, route));
  return rule ? rule.class : 'public';
}

/**
 * onResponse: count one request against its class, route and client.
 * A 429 response is recorded as `rejected`, which is what the dashboard's
 * "clients over limit" panels and the abuse alerts key on.
 */
export function rateLimitMetricsHook(request: FastifyRequest, reply: FastifyReply): void {
  const route = routePattern(request);
  const rateClass = classifyRoute(request.method, route);
  const outcome: RateLimitOutcome = reply.statusCode === 429 ? 'rejected' : 'allowed';
  const client = request.ip || 'unknown';

  rateLimitRequests.inc({ class: rateClass, route, outcome });
  rateLimitClientRequests.inc({ client, route, class: rateClass });
  if (outcome === 'rejected') {
    rateLimitClientRejections.inc({ client, route });
  }
}
