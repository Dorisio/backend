# Security scanning

Every commit and PR triggers three automated security checks. All three must
pass before merging to `main` or `develop`.

## 1. Dependency vulnerability scan (`dependency-scan`)

Runs `pnpm audit --audit-level high` against the installed lockfile.

- **Fails** when any direct or transitive dependency has a **high** or
  **critical** CVE.
- Always uploads a full JSON audit report as the `audit-report` artifact
  (retained 30 days) so findings are visible even on passing runs.

To triage locally:
```sh
pnpm audit             # all severities
pnpm audit --audit-level high   # match the CI threshold
```

To apply automatic fixes: `pnpm audit --fix` (review the diff before
committing).

## 2. SAST – Semgrep (`sast`)

Runs [Semgrep](https://semgrep.dev) with:
- `.semgrep.yml` — project-local rules (hardcoded secrets, SQL injection via
  interpolation, `eval`/`new Function`, JWT `none` algorithm, prototype
  pollution, weak hashes, path traversal, sensitive log fields).
- `p/typescript`, `p/nodejs`, `p/jwt`, `p/sql-injection`, `p/secrets` — Semgrep
  community rule-sets maintained by the Semgrep team.

The step uses
[semgrep/semgrep-action@v1](https://github.com/semgrep/semgrep-action), which
fails the job on any **ERROR**-severity finding. The SARIF output is uploaded
as the `semgrep-sarif` artifact (retained 30 days).

**Optional:** add `SEMGREP_APP_TOKEN` to repository secrets to enable dashboard
reporting, managed rule-set updates, and PR diff comments via
[Semgrep Cloud Platform](https://semgrep.dev/products/semgrep-cloud-platform).
Without the token the action still runs the community rules locally.

To run locally:
```sh
# Install semgrep (Python):
pip install semgrep
semgrep --config .semgrep.yml --config p/typescript src/
```

## 3. Custom security checks (`custom-security`)

Runs `pnpm security:check` (`scripts/security-check.mjs`), a lightweight
dependency-free Node.js script that enforces project-specific baselines:

| Rule | Severity | What it checks |
|---|---|---|
| `hardcoded-secret` | **ERROR** | Credential literals in non-test source files |
| `jwt-none-algorithm` | **ERROR** | JWT `algorithms: ["none"]` disabling verification |
| `env-outside-config` | WARNING | `process.env` access outside `src/config/` |
| `cookie-no-httponly` | WARNING | `reply.cookie()` without `httpOnly: true` in scope |
| `no-rate-limiting` | WARNING | `@fastify/rate-limit` absent from app bootstrap |
| `cors-wildcard-origin` | WARNING | CORS `origin: "*"` without a condition |
| `no-sensitive-query-audit` | WARNING | `installSensitiveQueryAudit` missing from bootstrap |

**ERROR** findings exit non-zero and fail the build. Warnings are reported in
the `security-report.json` artifact but do not block the build — they form the
security baseline backlog.

The script writes `security-report.json` (not committed; listed in
`.gitignore`) and the report artifact is retained 30 days.

To run locally:
```sh
pnpm security:check
# Output: security-report.json + console summary
```

## Security baseline

| Concern | Control |
|---|---|
| Known CVEs | `pnpm audit` in CI + `pnpm audit --fix` to remediate |
| App-layer SAST | Semgrep community rules + project-local `.semgrep.yml` |
| Supply-chain | Existing `malware-guard.yml` workflow (unchanged) |
| Project-specific rules | `scripts/security-check.mjs` |
| Artifact retention | 30 days per build |

Failed security jobs block the PR merge via GitHub branch protection rules.
To add a rule: **Settings → Branches → Require status checks to pass →** add
`Security / Dependency vulnerability scan`, `Security / SAST (Semgrep)`, and
`Security / Custom security checks`.
