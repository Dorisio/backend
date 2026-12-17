# Referral Code Management

Endpoints for the `ReferralCode` model (`prisma/schema.prisma`). Routes live in
`src/routes/referral-codes.ts`.

## Rules

- **One code per creator.** `ReferralCode.userId` is unique, so a creator
  generates their code once. A second request returns `409` with the existing
  code in `error.details.referralCode`.
- **Codes** are 8–12 characters (default 10) from the URL-safe alphabet
  `23456789ABCDEFGHJKMNPQRSTUVWXYZ`: digits and upper-case letters without the
  easily confused `0/O`, `1/I/L`. Codes are generated with `crypto.randomBytes`
  and rejection sampling, and a collision with an existing code is retried.
- **Tier:** the default `ReferralTier` (`isDefault = true`) is assigned. Creators
  cannot choose their own tier.
- **Ownership:** creators can only see their own codes. Admins can inspect any
  user's codes with `?userId=`.
- **Locking** is a soft fraud-lock: `isActive = false`, `lockedAt` and
  `lockReason` are set, and the referral history is kept.
- **Usage:** `usageCount` is returned with every code. Sign-up flows record a
  redemption with `recordReferralCodeUse(prisma, code)`. It increments the
  count atomically, only while the code is active and unlocked, and returns the
  code id (or `null`).

## Caller identity

As in `docs/MODERATION.md`, the caller is `request.user.id` if an auth layer sets
it, otherwise the `x-user-id` header from a trusted gateway. The role always comes
from the `User` row.

## Endpoints

| Method & path | Who | Notes |
| --- | --- | --- |
| `POST /api/v1/referral-codes` | creator | Body (optional) `{ length?: 8-12 }`. `201` with the code; `409` if the creator already has one; `400` if `tierId` is sent. |
| `GET /api/v1/referral-codes` | creator, admin | `{ referralCodes: [...] }`, newest first. Admins may add `?userId=`. |
| `POST /api/v1/referral-codes/:id/lock` | admin | Body `{ reason: string }` (1–500 chars). `409` if already locked, `404` if unknown. |

Each code is returned as `{ id, userId, code, tierId, tier: { id, name, commissionRate }, isActive, lockedAt, lockReason, usageCount, createdAt, updatedAt }`
inside the standard `{ success, data, timestamp }` envelope.
