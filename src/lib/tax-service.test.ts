import { describe, expect, it, vi } from 'vitest';
import { localTaxCalculator } from './tax';
import {
  applyTipTax,
  buildJurisdictionReportRows,
  deliverTaxObligationNotifications,
  notifyCreatorTaxObligations,
} from './tax-service';

const day = (d: string, h = 0) => new Date(`${d}T${String(h).padStart(2, '0')}:00:00.000Z`);

describe('applyTipTax', () => {
  it('persists the calculated liability on the tip row', async () => {
    const update = vi.fn().mockResolvedValue({});
    const prisma = { tip: { update } } as any;
    const calculator = localTaxCalculator();

    const result = await applyTipTax(prisma, calculator, 'tip_1', {
      amount: 25,
      currency: 'USDC',
      country: 'US',
      region: 'CA',
    });

    expect(result).toMatchObject({ taxAmount: 2.19, rateBps: 875, jurisdiction: 'US-CA' });
    expect(update).toHaveBeenCalledWith({
      where: { id: 'tip_1' },
      data: {
        taxAmount: 2.19,
        taxRateBps: 875,
        taxJurisdiction: 'US-CA',
        taxCalculationRef: 'local:US-CA:875',
      },
    });
  });

  it('returns null and leaves the row untouched when the calculator fails', async () => {
    const update = vi.fn();
    const prisma = { tip: { update } } as any;
    const calculator = {
      name: 'stripe-tax' as const,
      calculate: vi.fn().mockRejectedValue(new Error('stripe down')),
    };

    const result = await applyTipTax(prisma, calculator as any, 'tip_1', {
      amount: 25,
      currency: 'USDC',
      country: 'DE',
    });

    expect(result).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });
});

describe('buildJurisdictionReportRows', () => {
  const tips = [
    { amount: 25, assetCode: 'USDC', taxAmount: 2.19, taxJurisdiction: 'US-CA', status: 'confirmed', createdAt: day('2026-12-19') },
    { amount: 10.333, assetCode: 'USDC', taxAmount: 0.88, taxJurisdiction: 'US-CA', status: 'pending', createdAt: day('2026-12-19', 2) },
    { amount: 30, assetCode: 'USDC', taxAmount: 5.7, taxJurisdiction: 'DE', status: 'succeeded', createdAt: day('2026-12-19', 3) },
    { amount: 99, assetCode: 'USDC', taxAmount: 0, taxJurisdiction: 'US-CA', status: 'failed', createdAt: day('2026-12-19', 4) },
    { amount: 50, assetCode: 'USDC', taxAmount: 0, taxJurisdiction: 'US-CA', status: 'refunded', createdAt: day('2026-12-19', 5) },
    { amount: 12, assetCode: null, taxAmount: null, taxJurisdiction: null, status: 'completed', createdAt: day('2026-12-20') },
  ];

  it('groups taxable tips per jurisdiction and rounds sums', () => {
    const rows = buildJurisdictionReportRows(tips);
    expect(rows).toEqual([
      {
        jurisdiction: 'DE',
        transactionCount: 1,
        grossAmount: 30,
        taxAmount: 5.7,
        currency: 'USDC',
      },
      {
        jurisdiction: 'unknown',
        transactionCount: 1,
        grossAmount: 12,
        taxAmount: 0,
        currency: 'USD',
      },
      {
        jurisdiction: 'US-CA',
        transactionCount: 2,
        grossAmount: 35.33,
        taxAmount: 3.07,
        currency: 'USDC',
      },
    ]);
  });

  it('returns no rows when nothing is taxable', () => {
    expect(buildJurisdictionReportRows([{ ...tips[0]!, status: 'failed' }])).toEqual([]);
  });
});

describe('notifyCreatorTaxObligations', () => {
  it('writes a localized sent notification summarizing the period', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'notif_1' });
    const prisma = { notification: { create } } as any;

    const notification = await notifyCreatorTaxObligations(prisma, {
      userId: 'user_creator_1',
      language: 'es',
      period: { from: '2026-12-01', to: '2026-12-31' },
      rows: [
        { jurisdiction: 'DE', transactionCount: 1, grossAmount: 30, taxAmount: 5.7, currency: 'USDC' },
        { jurisdiction: 'US-CA', transactionCount: 2, grossAmount: 35.33, taxAmount: 3.07, currency: 'USDC' },
      ],
    });

    expect(notification).toEqual({ id: 'notif_1' });
    expect(create).toHaveBeenCalledTimes(1);
    const data = create.mock.calls[0]![0].data;
    expect(data).toMatchObject({
      userId: 'user_creator_1',
      type: 'tax.obligation',
      channel: 'in_app',
      status: 'sent',
    });
    expect(data.sentAt).toBeInstanceOf(Date);
    expect(data.title).toBe('Obligaciones fiscales del 2026-12-01 al 2026-12-31');
    expect(data.body).toContain('2 jurisdicción(es)');
    expect(data.body).toContain('8.77');
    expect(data.body).toContain('USDC');
    expect(JSON.stringify(data.data.jurisdictions)).toBe('["DE","US-CA"]');
  });
});

describe('deliverTaxObligationNotifications', () => {
  it('notifies each creator once and marks every report notified', async () => {
    const reports = [
      { id: 'r1', creatorId: 'creator_1', jurisdiction: 'US-CA', currency: 'USDC', grossAmount: 35.33, taxAmount: 3.07, periodStart: day('2026-12-01'), periodEnd: day('2026-12-31'), notifiedAt: null },
      { id: 'r2', creatorId: 'creator_1', jurisdiction: 'DE', currency: 'USDC', grossAmount: 30, taxAmount: 5.7, periodStart: day('2026-12-01'), periodEnd: day('2026-12-31'), notifiedAt: null },
      { id: 'r3', creatorId: 'creator_2', jurisdiction: 'FR', currency: 'USDC', grossAmount: 10, taxAmount: 2, periodStart: day('2026-11-01'), periodEnd: day('2026-11-30'), notifiedAt: null },
    ];
    const prisma = {
      taxReport: {
        findMany: vi.fn().mockResolvedValue(reports),
        update: vi.fn().mockResolvedValue({}),
      },
      creator: {
        findUnique: vi.fn().mockImplementation(async ({ where }: any) =>
          where.id === 'creator_1' ? { userId: 'user_creator_1' } : { userId: 'user_creator_2' }
        ),
      },
      user: {
        findUnique: vi.fn().mockImplementation(async ({ where }: any) =>
          where.id === 'user_creator_1' ? { language: 'fr' } : { language: 'ja' }
        ),
      },
      notification: { create: vi.fn().mockResolvedValue({ id: 'n' }) },
    } as any;

    const summary = await deliverTaxObligationNotifications(prisma);

    expect(summary).toEqual({ notifiedCreators: 2, notifications: 2 });
    expect(prisma.notification.create).toHaveBeenCalledTimes(2);

    const firstCall = prisma.notification.create.mock.calls[0]![0].data;
    expect(firstCall.userId).toBe('user_creator_1');
    expect(firstCall.title).toBe('Obligations fiscales du 2026-12-01 au 2026-12-31');
    expect(firstCall.body).toContain('8.77');

    const secondCall = prisma.notification.create.mock.calls[1]![0].data;
    expect(secondCall.userId).toBe('user_creator_2');
    expect(secondCall.title).toBe('2026-11-01 から 2026-11-30 までの税務義務');

    const updatedIds = prisma.taxReport.update.mock.calls.map((c: any[]) => c[0].where.id);
    expect(updatedIds.sort()).toEqual(['r1', 'r2', 'r3']);
    for (const call of prisma.taxReport.update.mock.calls as any[]) {
      expect(call[0].data.notifiedAt).toBeInstanceOf(Date);
    }
  });

  it('does nothing when every report is already notified', async () => {
    const prisma = {
      taxReport: { findMany: vi.fn().mockResolvedValue([]), update: vi.fn() },
      creator: { findUnique: vi.fn() },
      user: { findUnique: vi.fn() },
      notification: { create: vi.fn() },
    } as any;

    expect(await deliverTaxObligationNotifications(prisma)).toEqual({
      notifiedCreators: 0,
      notifications: 0,
    });
    expect(prisma.notification.create).not.toHaveBeenCalled();
  });
});
