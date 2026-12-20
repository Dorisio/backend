# Personal data export

Issue #400. Users can download a copy of their data from the API. The code is
in `src/lib/data-export.ts` (generation, storage, signed links) and
`src/routes/data-export.ts` (HTTP).

## Flow

```text
GET /api/v1/export/data?format=json        (authenticated)
  → 202 { exportId, status: "pending", statusUrl, downloadUrl: null }

GET /api/v1/export/data/:exportId          (authenticated, owner only)
  → 200 { status: "ready", downloadUrl, expiresAt, sizeBytes, sha256, truncated }

GET /api/v1/export/data/:exportId/download?expires=…&signature=…
  → 200 application/zip                    (the signed link; no session needed)
  → 410 EXPORT_EXPIRED                     (after expiresAt)
```

* `format` is `json` (default) or `csv`.
* Generation runs in the background after the 202 response. While a user's
  export is still pending, another request returns that same export instead
  of starting a new one.
* The status endpoint answers 404 for an export that belongs to someone else.
* `status` is `pending`, `ready`, `failed` or `expired`. A failed export
  records only "Export failed"; the cause is in the server log.

## Contents

The archive is a deflate-compressed ZIP (level 9) holding a `README.txt` and:

| Section | JSON (`data.json`) | CSV |
|---------|--------------------|-----|
| Account profile (no password hash) | `profile` | `profile.csv` |
| Creator profile, if the user is a creator | `creator` | `creator.csv` |
| Tips the user sent | `tipsSent` | `tips_sent.csv` |
| Tips the user received as a creator | `tipsReceived` | `tips_received.csv` |
| Payouts | `payouts` | `payouts.csv` |
| Counts and totals by asset and status | `analytics` | `analytics.csv` |

Tips received leave out the sender's user id, because that is the supporter's
personal data and not the creator's. Internal fields such as fee overrides and
payout error messages are not exported either.

Each list holds at most `DATA_EXPORT_MAX_ROWS` rows (default 50,000). A
section that reaches the cap is listed in `truncated` and in `README.txt`. The
analytics figures are computed by aggregate queries, so they cover all rows
even when a list is truncated. Those aggregates go through the query cache,
and tip and payout writes invalidate them (see
[QUERY_PERFORMANCE.md](./QUERY_PERFORMANCE.md)).

CSV files follow RFC 4180. Text cells that start with `=`, `+`, `-`, `@`, tab
or carriage return get a leading `'`, so spreadsheet software does not run them
as formulas.

## Storage, links and expiry

* Archives and their JSON manifests are written to `DATA_EXPORT_DIRECTORY`
  (default `./private/exports`; manifests are mode `0600`). The directory must
  be shared by all API instances, for example a mounted volume. S3 storage is
  not implemented yet.
* Download links are signed with HMAC-SHA256 over the export id and expiry,
  using a key derived from `JWT_SECRET`. A tampered or mismatched link answers
  404.
* Links and archives expire `DATA_EXPORT_LINK_TTL_MS` after the export finishes
  (7 days by default). The hourly `data-export-cleanup` cron job deletes
  expired archives, and failed exports older than the same TTL.
* The response carries `x-content-sha256`, and the status payload carries
  `sha256`, so the download can be checked.

Exports are delivered by link only; nothing is emailed.
