# Runbook: backend unavailable

## Symptoms

- `DorisioBackendTargetMissing` (metrics scrape failing) — critical
- `DorisioHighHttpErrorRate` (5xx above 5%) — critical
- Diagnostics report: health/readiness probe failed, fatal log lines, or the
  metrics endpoint missing the `dorisio_` series

## Automated first pass

Run `pnpm diagnostics` (or open the report Alertmanager already posted). Note
which of `health`, `readiness`, and `metrics` failed — total failure means the
process or pod is gone; only `/metrics` failing usually means an overloaded
event loop or a crashed collector route.

## Immediate actions

1. Check the pod/process state (`kubectl get pods`, `docker compose ps`,
   container logs). Restart only if the process is gone — restarting hides
   root causes otherwise.
2. If `/health` passes but 5xx are spiking, capture the top error codes from
   the diagnostics report and the last deployment (`git log`, rollout history).
3. Roll back to the last known good deployment when symptoms began with a
   release; prefer rollback over debugging live.
4. Scale out only when host CPU/memory findings accompany the outage (see the
   host-capacity alerts; their runbook link is the index).

## Escalation

Backend-down with customer impact is at least SEV-2; total unavailability is
SEV-1. Follow steps 2 then 5 of the escalation ladder in
[./index.md](./index.md). Page the service owner after 15 minutes without
mitigation and keep the incident record updated at the cadence in
[../INCIDENT_RESPONSE.md](../INCIDENT_RESPONSE.md).

## Verification and recovery

- `/health` and `/readiness` both return 2xx and `up{job="dorisio-backend"}`
  is 1 again.
- Re-run `pnpm diagnostics` until it reports no critical findings.
- Confirm a safe end-to-end transaction before closing (see
  [./payment-processing.md](./payment-processing.md)).
