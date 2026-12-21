import { canonicalJurisdiction, round2, type TaxCalculator, type TaxLineInput, type TaxLineResult } from './index';

/**
 * Deterministic offline calculator used when Stripe Tax is not configured and
 * in tests. Rates are illustrative combined rates in basis points; unknown
 * jurisdictions are not taxed (zero liability) rather than guessed.
 */
const COUNTRY_RATES_BPS: Record<string, number> = {
  US: 0,
  CA: 500,
  GB: 2000,
  DE: 1900,
  FR: 2000,
  ES: 2100,
  IT: 2200,
  NL: 2100,
  PT: 2300,
  JP: 1000,
  BR: 1700,
  AU: 1000,
  MX: 1600,
};

/** US state overrides (combined rate, basis points); missing states use the 0 base. */
const US_REGION_RATES_BPS: Record<string, number> = {
  CA: 875,
  NY: 888,
  TX: 825,
  FL: 700,
  WA: 1025,
  IL: 1125,
  MA: 625,
  CO: 770,
  GA: 760,
  AZ: 860,
  PA: 630,
  OH: 725,
};

export function localRateBps(country?: string, region?: string): number {
  const cc = country?.trim().toUpperCase();
  if (!cc || !(cc in COUNTRY_RATES_BPS)) return 0;
  if (cc === 'US') {
    const rr = region?.trim().toUpperCase();
    return (rr && US_REGION_RATES_BPS[rr]) ?? 0;
  }
  return COUNTRY_RATES_BPS[cc]!;
}

export function localTaxCalculator(): TaxCalculator {
  return {
    name: 'local-table',
    async calculate(input: TaxLineInput): Promise<TaxLineResult> {
      const cc = input.country?.trim().toUpperCase() ?? '';
      const recognized = cc in COUNTRY_RATES_BPS;
      // Unrecognized countries are reported as `unknown` so jurisdiction
      // reports never invent buckets for countries we have no rate for.
      const jurisdiction = recognized
        ? canonicalJurisdiction(input.country, input.region)
        : 'unknown';
      const rateBps = jurisdiction === 'unknown' ? 0 : localRateBps(input.country, input.region);
      const taxAmount = round2((input.amount * rateBps) / 10_000);
      return {
        taxAmount,
        rateBps,
        jurisdiction,
        calculationRef: `local:${jurisdiction}:${rateBps}`,
      };
    },
  };
}
