# Creator tax compliance

## Overview

Creators get automated tax compliance support: liability is calculated per
transaction when a tip is created, jurisdiction reports summarize a period,
and obligation notices are delivered through the notification center. The tax
calculator is pluggable — Stripe Tax when configured, a deterministic local
rate table otherwise — so liability capture never depends on an external
service being reachable.

## Calculator integration (`src/lib/tax/`)

- `resolveTaxCalculator()` picks the `StripeTaxCalculator` when
  `STRIPE_TAX_API_KEY` is set (optional `STRIPE_TAX_API_BASE_URL` override for
  proxies/tests), otherwise the local table.
- The Stripe adapter calls `POST /v1/tax/calculations` with a single service
  line item and the buyer's address (country/region/postal code), maps minor
  units back to major units (zero-decimal currencies like JPY handled), and
  returns the tax amount, effective rate in basis points, jurisdiction display
  name and the calculation id as `calculationRef`. Its HTTP transport is
  injectable, so the integration is unit-tested without network or secrets.
- The local table applies illustrative combined rates (country defaults plus US
  state overrides) and leaves unknown jurisdictions untaxed rather than
  guessing.

## Per-transaction liability

`POST /api/v1/tips` and `POST /api/v1/tips/batch` accept optional
`taxCountry` (two letters) and `taxRegion` buyer-residence fields. After the
tip row is created, `applyTipTax` runs the calculator and writes
`taxAmount`, `taxRateBps`, `taxJurisdiction` (`CC` or `CC-RR`) and
`taxCalculationRef` onto the tip (columns added by migration
`20261221200000_add_creator_tax_support`). A calculator outage never fails the
tip: the row keeps zero-tax defaults until recalculated.

## Reports by jurisdiction

- `POST /api/v1/creators/me/tax/reports` with `{ from, to }` (YYYY-MM-DD,
  default window validation, inverted ranges rejected) aggregates the
  creator's taxable tips (statuses pending/processing/confirmed/completed/
  succeeded) into one `TaxReport` row per jurisdiction: transaction count,
  gross amount, tax amount and currency. Regenerating a period updates the
  stored rows. Every generation writes a `creator.tax_report_generated` audit
  entry and immediately sends the creator an obligation notification.
- `GET /api/v1/creators/me/tax/reports?from&to&jurisdiction` lists stored
  reports; `jurisdiction` narrows the result.

## Notifications

- `notifyCreatorTaxObligations` writes one in-app `tax.obligation`
  notification (channel `in_app`, status `sent`) titled and bodied in the
  creator's language, summarizing jurisdiction count and total liability.
- `POST /api/v1/creators/me/tax/notify` re-sends the notice for a period and
  marks the covered reports notified (audited as
  `creator.tax_notification_sent`).
- The `tax-obligation-notifications` cron job (daily 04:00 UTC) sweeps any
  `TaxReport` rows with `notifiedAt = null`, notifies each affected creator
  once and stamps the rows, so obligations are never left unnoticed.

## Data model

- `Tip` gains `taxAmount`, `taxRateBps`, `taxJurisdiction`, `taxCalculationRef`
  plus an index on `(creatorId, taxJurisdiction, createdAt)` for report scans.
- `TaxReport` is new (unique per creator/jurisdiction/period).
- `Notification` models the notification center table from migration
  `20260927160000_notification_center`, which previously had no Prisma model.

## Tests

- `src/lib/tax/tax.test.ts`: local rate application and rounding, Stripe Tax
  request mapping (form encoding, minor units, zero-decimal currencies),
  response mapping (amount, derived rate, jurisdiction, calculation id),
  malformed/failed transport rejection, and calculator resolution from env.
- `src/lib/tax-service.test.ts`: tip tax persistence, calculator-failure
  isolation, jurisdiction report aggregation (status filtering, rounding,
  unknown-jurisdiction bucket), localized notification content per locale, and
  the cron sweep behavior including already-notified no-ops.
- `src/routes/tax.test.ts`: end-to-end — tip creation stores liability (single
  and batch), report generation persists per-jurisdiction rows and sends the
  localized Spanish notification for a Spanish-preferring creator, listing and
  jurisdiction filtering, on-demand notify marking reports notified, localized
  range/notice errors, and creator-profile authorization.
