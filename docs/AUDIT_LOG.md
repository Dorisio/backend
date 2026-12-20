# User activity audit trail

The HTTP application passes one audited Prisma client to every route module. Each
scalar model create, update, upsert, or delete records an `AuditLog` entry in the
same database transaction. Bulk updates/deletes produce one entry per affected
row. Existing team and moderation logs remain available; their writes also appear
in the general trail. Reads, rejected requests, and idempotent replays that perform
no write do not add entries.

## Recorded data

- `userId`: the verified request actor; `null` for anonymous/provider operations.
  User creation uses the newly created user's ID when there is no request actor.
  Email verification uses the user established by the valid verification token.
- `action`: `user.register`, `password.change`, `email.change`, `tip.create`,
  `payout.request`, or `<snake_case_model>.<create|update|delete>`.
- `resource` / `resourceId`: model name and primary key. Compound keys are encoded
  as a JSON object string in schema field order.
- `changes`: `{ before, after }`. Creates have `before: null`; deletes have
  `after: null`. Updates retain only changed scalar fields, including changes
  made by the database (for example, `updatedAt`).
- `timestamp`: database insertion time; `ipAddress` and `requestId`: Fastify's
  request metadata. AsyncLocalStorage isolates concurrent requests.

Snapshots redact passwords, secrets, tokens, credentials, private/API keys,
recovery material, headers, payloads, uploaded content, free-text messages and
other sensitive fields before storage. Redaction also applies to nested JSON and
legacy entries returned by the admin endpoint. Strings, array lengths, and depth
are bounded. The log still contains personal/business data such as user IDs,
email changes, public wallet addresses and amounts; restrict database access and
apply the existing retention policy.

The existing actor contract accepts `request.user.id`, or `x-user-id` from a
trusted gateway. The gateway must strip client-supplied identity headers and set
them only after authentication. Roles are always loaded from the database. This
feature does not introduce an authentication plugin. Never expose this header
contract directly to untrusted clients. Request body IDs do not establish actors.

## Admin API

`GET /api/v1/admin/audit-log` requires the admin role and returns `Cache-Control:
no-store`. Missing/unknown actors receive 401; non-admins receive 403.

Supported query parameters:

| Parameter                                    | Meaning                                            |
| -------------------------------------------- | -------------------------------------------------- |
| `userId`, `action`, `resource`, `resourceId` | Exact match (1–200 characters)                     |
| `from`, `to`                                 | Inclusive UTC ISO timestamp range                  |
| `limit`                                      | Page size, 1–100; defaults to 50                   |
| `cursor`                                     | Opaque `nextCursor` returned by the preceding page |

Example: `/api/v1/admin/audit-log?userId=user_123&action=tip.create&limit=25`.
The standard success envelope contains `{ entries, nextCursor }` in `data`.
Keep the filters unchanged when following `nextCursor`; `null` means no more
results. Rows sort by timestamp descending, then ID descending, so equal
timestamps do not skip or repeat rows. Invalid filters/cursors return 400.
There is no public log-editing/deletion endpoint.

## Adding mutations

Use the injected audited client, including inside callback `$transaction` calls.
Do not instantiate a separate client in an HTTP route. The existing AuditLog
schema and indexes are reused; no migration is needed. Signup and password-change
routes are not currently mounted in upstream `main`; user model writes already
produce the corresponding semantic events when those routes are added.

The adapter uses serializable transactions so before/after snapshots describe the
same committed mutation. Audit insertion failure rolls back that mutation. It
preserves existing callback transaction boundaries, but does not make an entire
HTTP request atomic across multiple independent writes or external side effects.
Serialization conflicts surface as Prisma errors; retry the entire business
transaction according to its idempotency contract. Do not perform external
network calls inside these transactions.

Use explicit scalar model writes inside callback transactions instead of nested
relation writes, `createMany`, raw SQL, or array-form transactions. These APIs are
not supported by the adapter. Do not construct an array of writes and then pass
it to `$transaction`: individual calls start their own transactions. Primary key
updates are rejected. Bulk operations are bounded to 1,000 rows; split larger
operations into explicit batches. Database cascades are not independently audited;
use explicit child-row mutations when a child-level trail is required.

For events outside model writes, use
`auditLog(client, userId, action, resource, resourceId, changes, ipAddress)`.
Pass a transaction client if the event must commit with other database writes.
Background callers can use `withAuditContext` to supply an explicit actor/context.
Profiler snapshot/start/stop endpoints use explicit events after their operation
succeeds. Files and profiler state cannot be rolled back if audit storage then
fails; the endpoint returns an error instead of silently dropping the audit error.
Retention/maintenance clients remain separate from the append-only application
client; retention scheduling is outside this change.

## Verification

`pnpm exec vitest run src/lib/audit-log.test.ts src/routes/audit-log.test.ts
src/routes/profiling.test.ts` covers snapshots, redaction, transaction failure,
request attribution, tip/profile/payout actions, idempotent replay, authorization,
filtering, and cursor pagination. HTTP tests exercise the real Fastify routes
against an in-memory transaction/delegate fixture. They do not establish actual
PostgreSQL isolation or constraint behavior; validate those in a PostgreSQL test
environment before deployment.
