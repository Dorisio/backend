# Production deployment checklist

Use this checklist for every backend release.

## Pre-deploy

- Confirm `DATABASE_URL`, Redis, Stellar API, and signing configuration are present.
- Run database migrations in dry-run mode and review the generated plan.
- Verify `/health` and dependency connectivity from the release environment.

## Post-deploy

- Run the health and readiness probes.
- Exercise a smoke path: register a user, create a tip, and read the resulting status.
- Confirm error monitoring, metrics, and structured request logs are receiving events.

## Rollback

- Stop the new image and restore the last known-good image.
- Revert only migrations that are explicitly marked reversible.
- Re-run health checks and record the incident and recovery timestamps.
