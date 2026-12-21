import axios from 'axios';
import { canonicalJurisdiction, round2, type TaxCalculator, type TaxLineInput, type TaxLineResult } from './index';

/**
 * Stripe Tax adapter.
 *
 * Calls POST /v1/tax/calculations with form-encoded parameters for a single
 * service line item and the buyer's address, then maps the response back to
 * major units. The HTTP transport is injectable so the integration is tested
 * without network access or real credentials.
 */

export interface StripeTaxPost {
  (url: string, body: URLSearchParams, headers: Record<string, string>): Promise<{
    data: unknown;
  }>;
}

interface StripeCalculationResponse {
  id?: string;
  currency?: string;
  tax_amount_exclusive?: number;
  line_items?: Array<{
    tax_breakdown?: Array<{
      jurisdiction?: { display_name?: string };
      tax_rate?: { percentage_decimal?: string };
    }>;
  }>;
}

const ZERO_DECIMAL_CURRENCIES = new Set(['bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf']);

function currencyExponent(currency: string): number {
  return ZERO_DECIMAL_CURRENCIES.has(currency.toLowerCase()) ? 0 : 2;
}

async function defaultPost(
  url: string,
  body: URLSearchParams,
  headers: Record<string, string>
): Promise<{ data: unknown }> {
  const response = await axios.post(url, body.toString(), {
    headers,
    timeout: 10_000,
  });
  return { data: response.data };
}

export interface StripeTaxOptions {
  apiKey: string;
  baseUrl?: string;
  post?: StripeTaxPost;
}

export class StripeTaxCalculator implements TaxCalculator {
  readonly name = 'stripe-tax' as const;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly post: StripeTaxPost;

  constructor(options: StripeTaxOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? 'https://api.stripe.com').replace(/\/$/, '');
    this.post = options.post ?? defaultPost;
  }

  async calculate(input: TaxLineInput): Promise<TaxLineResult> {
    const currency = input.currency.trim().toLowerCase();
    const exponent = currencyExponent(currency);
    const minor = Math.round(input.amount * 10 ** exponent);

    const body = new URLSearchParams();
    body.set('currency', currency);
    body.set('line_items[0][amount]', String(minor));
    body.set('line_items[0][quantity]', '1');
    body.set('line_items[0][product_type]', 'service');
    body.set('customer_details[address][country]', (input.country ?? '').toUpperCase());
    if (input.region) body.set('customer_details[address][state]', input.region.toUpperCase());
    if (input.postalCode) body.set('customer_details[address][postal_code]', input.postalCode);

    const { data } = await this.post(`${this.baseUrl}/v1/tax/calculations`, body, {
      authorization: `Bearer ${this.apiKey}`,
      'content-type': 'application/x-www-form-urlencoded',
    });

    const calc = data as StripeCalculationResponse;
    if (typeof calc?.tax_amount_exclusive !== 'number') {
      throw new Error('Stripe Tax calculation response was malformed');
    }

    const taxAmount = round2(calc.tax_amount_exclusive / 10 ** exponent);
    const breakdown = calc.line_items?.[0]?.tax_breakdown?.[0];
    const decimalRate = Number.parseFloat(breakdown?.tax_rate?.percentage_decimal ?? '');
    const rateBps = Number.isFinite(decimalRate)
      ? Math.round(decimalRate * 10_000)
      : input.amount > 0
        ? Math.round((taxAmount / input.amount) * 10_000)
        : 0;
    const jurisdiction =
      breakdown?.jurisdiction?.display_name ??
      canonicalJurisdiction(input.country, input.region);

    return {
      taxAmount,
      rateBps,
      jurisdiction,
      ...(calc.id ? { calculationRef: calc.id } : {}),
    };
  }
}

/** Returns the Stripe adapter when an API key is configured, else `null`. */
export function stripeTaxCalculatorFromEnv(
  env: Record<string, string | undefined> = process.env
): StripeTaxCalculator | null {
  const apiKey = env.STRIPE_TAX_API_KEY?.trim();
  if (!apiKey) return null;
  return new StripeTaxCalculator({
    apiKey,
    baseUrl: env.STRIPE_TAX_API_BASE_URL,
  });
}
