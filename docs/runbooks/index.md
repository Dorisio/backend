# Runbook index

Every alert in `infra/monitoring/alerts.yml` carries a `runbook_url` pointing
at one of these documents, and the Slack notification shows that link
directly. When a critical alert fires, Alertmanager also calls the backend's
automated diagnostics endpoint, so the first-pass report is usually already
generated when you arrive.

## Runbooks

| Runbook | Use when |
| --- | --- |
| [backend-down.md](./backend-down.md) | Backend unreachable, 5xx spike, fatal process errors |
| [payment-processing.md](./payment-processing.md) | Payment/tip submissions failing or absent |
| [database-slow.md](./database-slow.md) | p99 latency high, pool waiting, cache hit ratio collapsed |
| [rate-limit-exhaustion.md](./rate-limit-exhaustion.md) | Sustained 429 responses or RATE_LIMIT_EXCEEDED errors |
| [database.md](./database.md) | Database outage, migration failure, exporter missing |
| [redis.md](./redis.md) | Cache or queue degradation from Redis |

## Automated first pass (always start here)

```bash
pnpm diagnostics            # or: make diagnose
pnpm diagnostics -- --json   # machine-readable report for the incident record
```

The command probes `/health`, `/readiness`, and `/metrics`, parses the current
request/5xx/429/payment/pool counters, scans `DIAGNOSTICS_LOG_FILE` for fatal
lines and recurring error codes, and prints findings — each with the runbook
link to open next. The same report is produced automatically by Alertmanager's
`incident-diagnostics` webhook receiver on every critical alert, and on demand
by `POST /api/v1/admin/incidents/diagnose` (admin user or
`X-Diagnostics-Token` matching `INCIDENT_DIAGNOSTICS_TOKEN`).

## Escalation ladder

| Step | When | Who |
| --- | --- | --- |
| 1 | Immediately on page | On-call engineer acknowledges (SEV-1 within 15 min, SEV-2 within 30 min) |
| 2 | +15 min without mitigation, or anytime impact is customer-visible | Service owner joins; incident commander opens the record from [../incident-template.md](../incident-template.md) |
| 3 | Database symptoms at any point | Database/operations owner joins (database-slow.md, database.md) |
| 4 | Payments, credentials, or wallet keys may be affected | Security contact from `SECURITY.md` joins; pause the affected worker or feature flag |
| 5 | +30 min SEV-1 without mitigation | Maintainer is paged; stakeholder update published with next update time |

Severity definitions, communication cadence, and closure criteria live in
[../INCIDENT_RESPONSE.md](../INCIDENT_RESPONSE.md).
