# Testing Guide

This backend follows a lightweight, maintainable test scaffold approach inspired by Arcade. Tests focus on critical backend functionality: payments, Stellar transactions, authentication, authorization, database integrity, and security.

## Test Structure

```
src/
├── __tests__/                           # Root-level integration tests
│   ├── integration/                     # Full flow tests (health, admin, tips)
│   ├── issues-234-235-243-244.test.ts  # Critical issue regression tests
│   └── redis.pool.test.ts              # Infrastructure tests
├── config/__tests__/                    # Configuration validation
├── db/__tests__/                        # Database layer (migrations, queries)
├── lib/
│   ├── __tests__/                       # Utilities (cron, tracing, alerting)
│   ├── cache/__tests__/                 # Caching layer
│   ├── jobs/__tests__/                  # Job queue behavior
│   ├── payments/__tests__/              # Payment state machines
│   ├── stellar/__tests__/               # Blockchain integration
│   └── workers/__tests__/               # Async job workers
├── domains/                             # Feature domains
│   ├── admin/__tests__/                 # Admin operations & compliance
│   ├── auth/__tests__/                  # Auth & two-factor
│   ├── creators/__tests__/              # Creator analytics & payouts
│   ├── payments/__tests__/              # Payment flows & concurrency
│   ├── users/__tests__/                 # User management
│   └── ...                              # Other domains
├── middleware/__tests__/                # HTTP middleware
├── plugins/__tests__/                   # Fastify plugins
└── utils/__tests__/                     # Utilities & helpers
```

## Critical Coverage

### Core Payment Flow (11 tests)

- **charge.routes.test.ts** — Charge API endpoints
- **charge.service.test.ts** — Charge service logic
- **tip-concurrency.test.ts** — Concurrent tip creation & idempotency
- **tip-filters.test.ts** — Filtering & search
- **tip-media.test.ts** — Media handling in tips
- **payment.schemas.test.ts** — Validation rules
- **payment.service.test.ts** — Payment state machine
- **confirmation.test.ts** — Blockchain confirmation polling
- **currency-support.test.ts** — Multi-currency handling
- **minimum-amount.test.ts** — Amount validation

### Stellar Blockchain (4 tests)

- **transactions.test.ts** — Transaction construction & signing
- Validation, error handling, network-dependent operations

### Admin & Compliance (6 tests)

- **admin.routes.test.ts** — Admin endpoints
- **dispute.routes.integration.test.ts** — Dispute handling
- **reconciliation.routes.integration.test.ts** — Financial reconciliation
- **bulk-import.routes.test.ts** — Bulk operations
- **bulk-refund.test.ts** — Refund orchestration
- **admin.support.service.test.ts** — Support features

### Auth & Security (8 tests)

- **auth.ts** — Token generation, verification, JWT validation
- **two-factor.test.ts** — 2FA flows and backup codes
- **registration-concurrency.test.ts** — Race condition safety
- **email-verification.test.ts** — Email verification logic
- **phone-validation.test.ts** — Phone number validation
- **audit.routes.test.ts** — Audit trail completeness
- **csrf.test.ts** — CSRF protection
- **middleware tests** — Auth fallback, error handling

### Database Integrity (11 tests)

- **deadlock-retry.test.ts** — Deadlock recovery
- **database migrations** — Schema versioning
- **constraints** — Referential integrity checks
- **query-logger.test.ts** — Slow-query detection
- **performance tests** — Connection pooling, timeouts

### Infrastructure & Infrastructure (13+ tests)

- **cache.test.ts** — LRU cache behavior
- **job queue tests** — BullMQ, job deduplication
- **incident alerting** — Failure notifications
- **distributed tracing** — Request context propagation
- **cron jobs** — Scheduled execution
- **webhook dispatch** — Event delivery & retries

## Running Tests

### Full suite

```bash
pnpm test:run              # Run once, exit with coverage
pnpm test:watch           # Watch mode (Vitest)
```

### By domain

```bash
pnpm test -- src/domains/payments   # Payment tests only
pnpm test -- src/lib/stellar        # Stellar integration
pnpm test -- src/domains/auth       # Auth & security
```

### Single file

```bash
pnpm test -- src/domains/payments/__tests__/charge.service.test.ts
```

### With coverage

```bash
pnpm test:run -- --coverage

# Artifact: coverage/index.html
```

## Environment Setup

Tests run against:

- **PostgreSQL 16** — Served by GitHub Actions `postgres` service or local Docker
- **Redis 7** — For job queue testing
- **.env.test** — Located in `env/.env.test` (see `env/.env.example`)

Vitest is configured in `vitest.config.ts` to load `env/.env.test` automatically before running.

## Conventions

### Test Files

- **Naming**: `*.test.ts` only; watched by Vitest
- **Location**: Colocated with code or in `__tests__/` sibling directory
  - Single test: `src/lib/cache.test.ts`
  - Multiple tests: `src/lib/cache/__tests__/cache.test.ts`
- **Imports**: Use relative paths; TypeScript aliases are configured

### Test Utilities

- **Fakes** (`fake-*.ts`): In-memory implementations (e.g., `FakePrisma` in payments)
- **Factories**: Data builders for consistent test setup
- **Mocks**: Vitest `vi.fn()` and `vi.mock()` for external dependencies
- **Assertions**: Vitest `expect()` with standard matchers; no custom helpers

### Test Discipline

- ✅ **Keep them focused** — One logical operation per test
- ✅ **Assert behavior** — Not implementation details
- ✅ **Use descriptive names** — `'creates refund when tip is cancelled'` not `'test refund'`
- ✅ **Clean up** — `beforeEach`/`afterEach` for state, mocks, timers
- ✅ **Isolate** — No test should depend on the execution order of others
- ✅ **Fast** — < 100ms per test; > 30s overall suite for feedback
- ✅ **Deterministic** — No random data, flaky timing, or external service calls

### Avoid

- ❌ Skipping tests with `it.skip()` or `describe.skip()` — fix or remove instead
- ❌ Testing implementation details (private methods, internal state)
- ❌ Sleep/timeouts for synchronization (use proper async/await)
- ❌ Global state between tests (reset in `beforeEach`)
- ❌ Asserting log output directly (test behavior instead)

## Critical Tests — Do Not Remove

The following tests cover mission-critical functionality and must be retained and protected:

- Payment concurrency & idempotency (tip-concurrency.test.ts)
- Stellar transaction construction & signing (stellar/transactions.test.ts)
- Authentication & token validation (auth tests)
- Database deadlock recovery (db/**tests**/deadlock-retry.test.ts)
- Two-factor authentication (two-factor-backup-codes.test.ts)
- Admin dispute resolution (dispute.service.test.ts)
- Webhook delivery & retry logic (webhook dispatch tests)
- Balance verification after payouts (balance-verification.worker.test.ts)
- Scheduled payouts (scheduled-payout.worker.test.ts)

## Adding New Tests

When adding features or fixing bugs, add tests that:

1. Reproduce the bug (or test the happy path)
2. Fail before the fix, pass after
3. Cover edge cases (empty input, out-of-range values, concurrent access)
4. Document expected behavior in test names and comments

Example:

```typescript
import { describe, it, expect } from 'vitest';

describe('Charge Service', () => {
  it('creates a charge with valid amount and currency', async () => {
    const charge = await chargeService.create({
      amountCents: 1000,
      currency: 'USD',
      creatorId: 'creator-1',
    });
    expect(charge.id).toBeDefined();
    expect(charge.status).toBe('pending');
  });

  it('rejects charges below minimum amount', async () => {
    expect(() =>
      chargeService.create({
        amountCents: 10, // Below $0.50 minimum
        currency: 'USD',
        creatorId: 'creator-1',
      })
    ).rejects.toThrow('Amount below minimum');
  });
});
```

## CI Integration

The GitHub Actions workflow runs all five checks:

1. **pnpm type-check** — TypeScript compilation
2. **pnpm lint** — ESLint for code quality
3. **pnpm test:run** — Full test suite with services (PostgreSQL, Redis)
4. **pnpm build** — Production build
5. **pnpm sql:audit** — Unsafe SQL detection

Coverage reports are uploaded as artifacts per CI run. Coverage thresholds and enforcement can be adjusted in `vitest.config.ts`.

## Troubleshooting

### "Cannot find module" or import errors

- Run `pnpm prisma:generate` to regenerate Prisma client
- Verify TypeScript paths in `tsconfig.json`

### "Connection refused" (database tests)

- Ensure PostgreSQL is running: `docker-compose up -d postgres`
- Check `DATABASE_URL` in `.env.test` matches the service

### Flaky tests

- Review timing assumptions (remove `setTimeout`)
- Check for unresolved promises or mocks
- Run individually: `pnpm test -- <file>` to isolate

### Test timeout

- Increase `testTimeout` in `vitest.config.ts` if legitimately slow
- More likely: test is hanging (infinite loop, unresolved promise)
- Use `--inspect-brk` flag for debugging

## Performance Tips

- Tests run in parallel by default (Vitest)
- Slower tests (database, Stellar) run last to unblock others
- Use `vi.mock()` to avoid expensive operations in unit tests
- Create factories/fixtures to avoid repetitive data setup

For more information, see [vitest.dev](https://vitest.dev/).
