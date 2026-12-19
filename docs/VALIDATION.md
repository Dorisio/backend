# Request Validation & Sanitization

All input is validated and sanitized **at the request boundary**, before any
service or database call, using schema-based validation (Zod).

## Path parameter ID validation (implemented)

Resource identifiers in URL parameters (`:id`, `:memberId`, `:mediaId`,
`:webhookId`, …) are validated by the `validateIdParams` preHandler hook in
`src/middleware/validation.ts`. It is registered globally in `src/index.ts` and
inside every route plugin that declares ID path parameters (teams, moderation,
platform, incoming webhooks, creator operations), so malformed IDs are rejected
on every method — GET, PUT, PATCH, POST and any future DELETE routes — before
the route handler, auth checks, or any database call runs.

Identifiers must match the formats Prisma generates for this schema:
`uuid()` (`8-4-4-4-12` hex) or `cuid()` (`c`-prefixed alphanumeric). Anything
else returns **400** with code `VALIDATION_ERROR` and field-level details:

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Invalid id format",
    "details": {
      "issues": [{ "path": "id", "message": "id must be a valid resource identifier (UUID or cuid)", "code": "invalid_string_format" }]
    }
  },
  "timestamp": "2026-09-24T12:00:00.000Z"
}
```

Well-formed but unknown IDs still produce **404** from the route handler.
Non-ID params such as `:username` or `:slug` are validated by their own
handlers. Tests live in `src/middleware/validation.test.ts` plus route-level
cases in `src/routes/teams.test.ts` and `src/routes/moderation.test.ts`.

## Body/query schema middleware (planned)

```ts
import { validateRequest } from '../middleware/validation';

app.post('/api/v1/example', {
  preHandler: [authMiddleware, validateRequest({ body: ExampleSchema })],
  schema: { body: exampleJsonSchema }, // derived from the same Zod schema
}, handler);
```

`validateRequest` accepts a schema per request location (`body`, `query`,
`params`). It:

1. Sanitizes string values (recursively for objects/arrays).
2. Parses the input with the Zod schema.
3. Writes the parsed, sanitized values back onto the request so downstream code
   only ever sees trusted data.
4. Throws a `RequestValidationError` (HTTP 400, code `VALIDATION_ERROR`) with
   field-level `details.issues` on failure.

Fastify route `schema` objects are **derived from the same Zod schemas**
(`zodToJsonSchema`), so OpenAPI documentation can never drift from enforcement.

## Sanitization

`sanitizeString` removes control characters and, by default, strips HTML tags and
dangerous URL schemes (`javascript:`, `vbscript:`, `data:`) and trims
surrounding whitespace. It is intentionally an *allowlist-oriented normalization*
step — the schema remains the authority on what is valid.

## Error shape

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "The request data is invalid",
    "details": {
      "issues": [{ "path": "body.amount", "message": "Number must be greater than 0", "code": "too_small" }]
    }
  },
  "timestamp": "2026-09-24T12:00:00.000Z"
}
```

Schema internals are never echoed to clients.

## Stellar rules

| Rule             | Constraint                                              |
| ---------------- | ------------------------------------------------------- |
| Public key       | `StrKey.isValidEd25519PublicKey()`                      |
| Asset code       | 1–12 alphanumeric characters                            |
| Memo             | ≤ 28 UTF-8 bytes (validated before transaction building)|
| Amount           | Positive, ≤ 1,000,000, at most 7 decimal places         |
| Tip message      | Sanitized, ≤ 500 characters                             |

## Abuse protection

Repeated validation failures from the same client/route are counted in a
sliding window (`src/lib/failure-limiter.ts`). Once the threshold
(default: 20 failures / 15 minutes) is crossed the client receives a 429 and
further requests are short-circuited before validation. Every failure is logged
with the route, target, offending field paths and a flag for suspicious
injection patterns.
