# Incident record template

Copy this file's headings into the incident channel or tracker entry. Never
put credentials, wallet secrets, or personal data in the record.

- **Incident ID / title:**
- **Severity:** SEV-1 | SEV-2 | SEV-3
- **Runbook(s) used:** (link each `docs/runbooks/*.md` applied)
- **Detected at (UTC):** (source: alert name, customer report, diagnostics run)
- **Commander / technical lead / communications lead:**
- **Symptoms and affected service/route:**
- **Automated diagnostics report:** (paste `pnpm diagnostics --json` output or
  link the Alertmanager-triggered report)
- **Last known good deployment:**
- **Timeline:** (timestamped decisions, commands, dashboards, deploys)
- **Mitigation chosen and why it was the smallest reversible step:**
- **Customer impact and stakeholder updates sent:** (times + audience)
- **Escalations:** (who was paged, when, why)
- **Recovery verified at (UTC):** (health checks, safe end-to-end transaction)
- **Post-incident review:** (scheduled date, owner)
- **Follow-up actions:** (issue links with owners and due dates)
