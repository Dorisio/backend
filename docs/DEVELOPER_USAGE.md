# Developer API usage tracking

## Overview

Integrations authenticate with developer API keys and get per-key visibility
into their API usage: call counts, error counts split into 4xx and 5xx, and
server-side latency. Usage is stored as one row per authenticated request
(the `ApiKeyUsageEvent` time-series), which both the dashboard endpoint and
the billing export read.

## API keys

- `POST /api/v1/developers/keys` — body `{ name, permissions?, expiresAt? }`.
  Creates a key and returns the raw value exactly once; only its SHA-256 hash
  and a display prefix are stored. Audited as `developer.api_key_created`.
- `GET /api/v1/developers/keys` — lists the caller's keys (metadata only).
- `POST /api/v1/developers/keys/:id/revoke` — revokes a key; attributed
  traffic stops immediately. Audited as `developer.api_key_revoked`.

Integrations present the key with the `x-api-key` header. Revoked and expired
keys never authenticate.

## Usage tracking

The `apiKeyUsageTracking` hooks installed in `src/index.ts` attribute traffic:

- `onRequest` timestamps the request and resolves the presented key (also
  exposing it as `request.apiKey` to handlers) and refreshes `lastUsedAt`.
- `onResponse` writes one `ApiKeyUsageEvent` with `method`, `path`, `ip`,
  `statusCode`, `latencyMs` and `success` (status < 400). Persist failures are
  logged and never fail the response.

Requests without a valid API key are not attributed and write no rows.

## Usage endpoints

`GET /api/v1/developers/usage?from=YYYY-MM-DD&to=YYYY-MM-DD&keyId=<id>`

- Defaults to the last 30 UTC days; `from` must be on or before `to`, and the
  window is capped at 366 days.
- Response: `{ from, to, totals, series, perKey }`
  - `totals`: `{ calls, errors, errors4xx, errors5xx, avgLatencyMs, p95LatencyMs }`
  - `series`: the same fields per UTC day, zero-filled so trend charts keep a
    continuous x-axis.
  - `perKey`: per-key totals plus the key's own daily series, so dashboards can
    break usage down per integration.

`GET /api/v1/developers/usage/export?from=…&to=…&keyId=…`

- Same parameters and report; responds `text/csv` with
  `Content-Disposition: attachment; filename="api-usage_<from>_<to>.csv"`.
- One row per key per day, one `TOTAL` row per key, and a final grand-total
  row (`ALL_KEYS`), with columns
  `apiKeyId,keyName,date,calls,errors,errors4xx,errors5xx,avgLatencyMs,p95LatencyMs`.
  Names containing commas or quotes are CSV-escaped.

Both endpoints localize their error messages for the caller (user preference
first, then `Accept-Language`), like every other user-facing string.

## Data model

- `ApiKey` — hashed integration keys owned by a user (see
  `prisma/schema.prisma`). Migration `20260930130000_add_developer_api_keys`
  created the table; the Prisma model previously did not exist.
- `ApiKeyUsageEvent` — one row per attributed request. Migration
  `20261221140000_add_api_key_usage_tracking` adds the `statusCode` and
  `latencyMs` columns the analytics depend on.

## Tests

- `src/lib/api-usage.test.ts` covers day bucketing, zero-filled series, 4xx/5xx
  splitting, average and nearest-rank p95 latency, per-key breakdowns, window
  filtering, and CSV shape/escaping.
- `src/routes/developers.test.ts` covers key lifecycle with audits, live
  per-request tracking (including revoked/unknown keys writing no events), the
  usage report endpoint, key filtering, localized range validation errors, and
  the CSV billing export end to end.
