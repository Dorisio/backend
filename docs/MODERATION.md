# Report and Appeal Moderation

Implements the moderation workflow for the `Report`, `ReportAppeal` and
`ModerationAction` models (`prisma/schema.prisma`). Routes live in
`src/routes/moderation.ts`.

## Caller identity

There is no authentication plugin yet. The caller is taken from `request.user.id`
when an auth layer sets it, otherwise from the **`x-user-id`** header (see
`src/utils/actor.ts`). The header must be set by a trusted gateway and stripped
from public traffic. The caller's role is always loaded from the `User` row, so
admin rights cannot be claimed through the request.

## Report lifecycle

| From | Action | To (`status` / `decision`) |
| --- | --- | --- |
| `reported` | admin claims it (`review`) | `investigating` / `none` |
| `reported` or `investigating` | admin approves (`resolve`, `approve`) | `resolved` / `approved` |
| `reported` or `investigating` | admin rejects (`resolve`, `reject`) | `dismissed` / `denied` |
| `resolved` or `dismissed` | appeal accepted | `investigating` / `none` (re-opened) |

The issue's "submitted → reviewed → resolved" maps to
`reported → investigating → resolved | dismissed`.

## Appeal lifecycle

`pending` → `accepted` | `rejected`. Only the reporter can appeal, only once per
report, and only after the report is closed.

## Endpoints

| Method & path | Who | Notes |
| --- | --- | --- |
| `GET /api/v1/moderation/reports` | admin | Open reports, ordered by `priorityRank` desc, then `createdAt` asc. Query: `status` (`reported`, `investigating`), `page`, `pageSize` (max 100). |
| `POST /api/v1/moderation/reports/:id/review` | admin | Claim a `reported` report; sets `assignedTo`. 409 if it is not `reported`. |
| `POST /api/v1/moderation/reports/:id/resolve` | admin | Body `{ decision: "approve" \| "reject", resolution?: string }`. 409 if already closed. |
| `POST /api/v1/reports/:id/appeals` | reporter | Body `{ message: string }` (1–2000 chars). 403 for non-reporters, 409 if the report is open or already appealed. |
| `GET /api/v1/moderation/appeals` | admin | Query: `status` (`pending` default, `accepted`, `rejected`), `page`, `pageSize`. |
| `POST /api/v1/moderation/appeals/:id/resolve` | admin | Body `{ decision: "accept" \| "reject", notes?: string }`. Accepting re-opens the report. 409 if already decided. |

Responses use the standard `{ success, data | error, timestamp }` envelope.
Status changes use conditional updates inside a transaction, so two moderators
acting on the same report or appeal cannot both succeed: the second gets 409.

## Audit trail

Every transition writes a `ModerationAction` row: `report.claimed`,
`report.resolved`, `report.dismissed`, `appeal.filed` or `appeal.resolved`, with
the actor, reason and previous state in `metadata`.
