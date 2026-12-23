import { describe, expect, it, vi } from 'vitest';
import {
  StripeTaxCalculator,
  canonicalJurisdiction,
  localRateBps,
  localTaxCalculator,
  resolveTaxCalculator,
  round2,
} from './index';

describe('local rate table calculator', () => {
  const calc = localTaxCalculator();

  it('applies US state combined rates and rounds to cents', async () => {
    const result = await calc.calculate({ amount: 25, currency: 'usd', country: 'US', region: 'CA' });
    expect(result).toMatchObject({
      taxAmount: 2.19,
      rateBps: 875,
      jurisdiction: 'US-CA',
      calculationRef: 'local:US-CA:875',
    });
  });

  it('applies country rates without a region', async () => {
    const de = await calc.calculate({ amount: 25, currency: 'usd', country: 'DE' });
    expect(de).toMatchObject({ taxAmount: 4.75, rateBps: 1900, jurisdiction: 'DE' });

    const usBase = await calc.calculate({ amount: 100, currency: 'usd', country: 'US' });
    expect(usBase).toMatchObject({ taxAmount: 0, rateBps: 0, jurisdiction: 'US' });
  });

  it('does not tax unknown jurisdictions', async () => {
    const unknown = await calc.calculate({ amount: 25, currency: 'usd', country: 'ZZ' });
    expect(unknown).toMatchObject({ taxAmount: 0, rateBps: 0, jurisdiction: 'unknown' });
  });

  it('normalizes case and whitespace before lookup', () => {
    expect(localRateBps(' us ', ' ca ')).toBe(875);
    expect(canonicalJurisdiction(' dE ', ' By ')).toBe('DE-BY');
    expect(canonicalJurisdiction(undefined, 'XY')).toBe('unknown');
    expect(round2(2.1875)).toBe(2.19);
  });
});

describe('Stripe Tax adapter', () => {
  const stripeResponse = {
    data: {
      id: 'calc_123',
      currency: 'usd',
      tax_amount_exclusive: 219,
      line_items: [
        {
          tax_breakdown: [
            { jurisdiction: { display_name: 'California' }, tax_rate: { percentage_decimal: '0.0875' } },
          ],
        },
      ],
    },
  };

  it('posts form-encoded line items and maps the response back to major units', async () => {
    const post = vi.fn().mockResolvedValue(stripeResponse);
    const calc = new StripeTaxCalculator({ apiKey: 'sk_test_key', baseUrl: 'https://tax.example', post });

    const result = await calc.calculate({
      amount: 25,
      currency: 'USD',
      country: 'us',
      region: 'ca',
      postalCode: '94105',
    });

    expect(post).toHaveBeenCalledTimes(1);
    const [url, body, headers] = post.mock.calls[0]!;
    expect(url).toBe('https://tax.example/v1/tax/calculations');
    expect(headers.authorization).toBe('Bearer sk_test_key');
    expect(headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(body.get('currency')).toBe('usd');
    expect(body.get('line_items[0][amount]')).toBe('2500');
    expect(body.get('customer_details[address][country]')).toBe('US');
    expect(body.get('customer_details[address][state]')).toBe('CA');
    expect(body.get('customer_details[address][postal_code]')).toBe('94105');

    expect(result).toMatchObject({
      taxAmount: 2.19,
      rateBps: 875,
      jurisdiction: 'California',
      calculationRef: 'calc_123',
    });
  });

  it('uses zero-decimal minor units for currencies like JPY', async () => {
    const post = vi.fn().mockResolvedValue({
      data: { id: 'calc_jpy', tax_amount_exclusive: 200, currency: 'jpy' },
    });
    const calc = new StripeTaxCalculator({ apiKey: 'k', post });
    const result = await calc.calculate({ amount: 1000, currency: 'JPY', country: 'JP' });
    expect(post.mock.calls[0]![1].get('line_items[0][amount]')).toBe('1000');
    expect(result.taxAmount).toBe(200);
  });

  it('falls back to the request-derived jurisdiction when no breakdown is present', async () => {
    const post = vi.fn().mockResolvedValue({ data: { id: 'c1', tax_amount_exclusive: 475 } });
    const calc = new StripeTaxCalculator({ apiKey: 'k', post });
    const result = await calc.calculate({ amount: 25, currency: 'usd', country: 'DE' });
    expect(result.jurisdiction).toBe('DE');
    expect(result.rateBps).toBe(1900);
  });

  it('rejects malformed responses and propagates transport failures', async () => {
    const malformed = new StripeTaxCalculator({
      apiKey: 'k',
      post: vi.fn().mockResolvedValue({ data: { id: 'c1' } }),
    });
    await expect(malformed.calculate({ amount: 1, currency: 'usd', country: 'DE' })).rejects.toThrow(
      /malformed/i
    );

    const failing = new StripeTaxCalculator({
      apiKey: 'k',
      post: vi.fn().mockRejectedValue(new Error('stripe down')),
    });
    await expect(failing.calculate({ amount: 1, currency: 'usd', country: 'DE' })).rejects.toThrow(
      /stripe down/i
    );
  });
});

describe('resolveTaxCalculator', () => {
  it('prefers Stripe Tax when an API key is configured', () => {
    expect(resolveTaxCalculator({ STRIPE_TAX_API_KEY: 'sk_live_x' }).name).toBe('stripe-tax');
    expect(resolveTaxCalculator({}).name).toBe('local-table');
  });
});
