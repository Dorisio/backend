/**
 * Tax calculation layer.
 *
 * Liability is computed per transaction through a `TaxCalculator`. The
 * production calculator integrates with Stripe Tax (`/v1/tax/calculations`)
 * when `STRIPE_TAX_API_KEY` is configured; without a key a deterministic
 * local rate table keeps liability capture working (and testable) offline.
 */

export interface TaxLineInput {
  /** Gross amount of the transaction, major units. */
  amount: number;
  /** ISO currency code of the transaction (e.g. `usd`). */
  currency: string;
  /** Two-letter buyer country code, when known. */
  country?: string;
  /** Region/state code within the country, when known. */
  region?: string;
  postalCode?: string;
}

export interface TaxLineResult {
  /** Tax liability for the transaction, major units, rounded to cents. */
  taxAmount: number;
  /** Effective rate in basis points of the gross amount. */
  rateBps: number;
  /** Canonical jurisdiction key: `CC` or `CC-RR`, or `unknown`. */
  jurisdiction: string;
  /** Identifier of the external calculation, when one exists. */
  calculationRef?: string;
}

export interface TaxCalculator {
  readonly name: 'stripe-tax' | 'local-table';
  calculate(input: TaxLineInput): Promise<TaxLineResult>;
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function canonicalJurisdiction(country?: string, region?: string): string {
  const cc = country?.trim().toUpperCase();
  if (!cc || !/^[A-Z]{2}$/.test(cc)) return 'unknown';
  const rr = region?.trim().toUpperCase();
  return rr && rr.length > 0 ? `${cc}-${rr}` : cc;
}

export { localTaxCalculator, localRateBps } from './local-table';
export { StripeTaxCalculator, stripeTaxCalculatorFromEnv } from './stripe-tax';
import { localTaxCalculator } from './local-table';
import { stripeTaxCalculatorFromEnv } from './stripe-tax';

/** Picks the Stripe Tax adapter when configured, otherwise the local table. */
export function resolveTaxCalculator(
  env: Record<string, string | undefined> = process.env
): TaxCalculator {
  return stripeTaxCalculatorFromEnv(env) ?? localTaxCalculator();
}
