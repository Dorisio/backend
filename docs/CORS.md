# CORS & Security Headers

Issue #28.

## Configuration

| Variable | Default | Meaning |
|----------|---------|---------|
| `CORS_ORIGINS` | Dev: `http://localhost:3000,http://localhost:5173`; Prod: empty (fail-closed) | Comma-separated origin allow-list. Wildcard `*` is rejected when `CORS_CREDENTIALS=true`. |
| `CORS_CREDENTIALS` | `true` | Reflect `Access-Control-Allow-Credentials`. |
| `CORS_MAX_AGE` | `600` (max `86400`) | Preflight cache (seconds). |

Implemented in `src/lib/cors.ts` via `@fastify/cors` and registered in `src/index.ts`.

## Strict Origin Validation Policy

- Allowed origins are normalized via `new URL()` (`http:` / `https:` only) and stored in a `Set<string>` for exact matching.
- Wildcard `*` is disallowed when `CORS_CREDENTIALS` is `true` (throws at startup).
- Unauthorized `Origin` headers (including preflight `OPTIONS` requests) are rejected in `onRequest` with HTTP **`403 Forbidden`** and **no** `Access-Control-Allow-Origin` or `Access-Control-Allow-Credentials` headers.
- Requests without an `Origin` header (same-origin, health checks, server-to-server) pass through normally.

## Headers

- **CSP** (production): `default-src 'self'`; `frame-ancestors 'none'`
- **X-Frame-Options**: `DENY` (clickjacking)
- **X-Content-Type-Options**: `nosniff`
- **Referrer-Policy**: `no-referrer`
- **HSTS**: enabled in production (`max-age=31536000; includeSubDomains; preload`)

## Preflight rate limiting

`OPTIONS` requests are limited to **60/IP/minute** to reduce preflight abuse.

## Allowed methods / headers

- Methods: `GET, POST, PUT, DELETE, PATCH, OPTIONS`
- Request headers: `Content-Type, Authorization, X-Requested-With`
