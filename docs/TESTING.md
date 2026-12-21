# Testing Guide

This project uses a lightweight, minimal testing scaffold. Tests are organized by feature and kept simple to allow fast feedback and clear maintenance.

## Quick Start

Run tests:

```bash
pnpm test:run              # Run once
pnpm test:watch           # Watch mode
```

## Test Structure

```
src/
├── utils/errors.test.ts         # Utility tests
├── routes/health.test.ts        # Route/integration tests
└── [domain]/[feature].test.ts   # Feature tests (as needed)
```

## Writing Tests

Minimal example:

```typescript
import { describe, it, expect } from 'vitest';

describe('Feature Name', () => {
  it('does something', () => {
    expect(true).toBe(true);
  });
});
```

## Conventions

- **File naming**: `*.test.ts` (Vitest discovers these automatically)
- **Location**: Colocate with the code or in the same directory
- **Scope**: One logical operation per test
- **Assertions**: Use `expect()` from Vitest
- **No async complexity**: Keep tests simple; use real services in integration tests only

## CI Integration

Tests run as part of GitHub Actions CI:

- `pnpm test:run` runs all tests
- Coverage reports are generated and uploaded
- Tests must pass before merge

## Chaos and recovery testing

Circuit-breaker recovery scenarios for database, Redis, and Stellar failures
live in `src/lib/chaos-resilience.test.ts` and
`src/lib/stellar/submit-transaction.test.ts`. Failure modes, operator recovery
steps, and reset behavior are documented in [CHAOS_TESTING.md](./CHAOS_TESTING.md).

## Integration tests

End-to-end flows that exercise several routes together live in
`src/__tests__/integration/`:

- `auth-flow.test.ts` — register → token issuance → profile read → refresh → logout
- `tips-flow.test.ts` — tip creation, Stellar job enqueue, confirmation polling, freeze enforcement
- `creators-flow.test.ts` — creator registration, duplicate/invalid input handling
- `webhooks-flow.test.ts` — webhook registration, signed delivery, rejection paths

They share an in-memory Prisma stand-in (`helpers.ts`) so no test database is
required; CI runs them as part of `pnpm test:run`.

## Growing the Test Suite

As the backend grows:

1. Add tests near the code they verify
2. Keep tests focused on behavior, not implementation
3. Remove tests that no longer add value
4. Use fixtures or factories only if truly needed

For more information, see [Vitest docs](https://vitest.dev/).
