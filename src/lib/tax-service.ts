import type { PrismaClient } from '@prisma/client';
import { resolveRequestLocale, translate } from '../i18n';
import { round2, type TaxCalculator, type TaxLineResult } from './tax';
import { logger } from '../utils/logger';

/**
 * Tax compliance service: per-transaction liability capture, jurisdiction
 * report aggregation and obligation notifications for creators.
 */

export type TipTaxPrisma = Pick<PrismaClient, 'tip'>;

export interface TipTaxRow {
  amount: number;
  assetCode?: string | null;
  taxAmount?: number | null;
  taxRateBps?: number | null;
  taxJurisdiction?: string | null;
  status?: string | null;
  createdAt: Date | string;
}

export interface JurisdictionReportRow {
  jurisdiction: string;
  transactionCount: number;
  grossAmount: number;
  taxAmount: number;
  currency: string;
}

/** Tip statuses that represent an actual charge (money in flight or settled). */
export const TAXABLE_TIP_STATUSES: readonly string[] = [
  'pending',
  'processing',
  'confirmed',
  'completed',
  'succeeded',
];

/**
 * Computes and persists the tax liability of one tip. Failures never break
 * the tip flow: the row simply keeps its zero-tax defaults until a later
 * recalculation covers it.
 */
export async function applyTipTax(
  prisma: TipTaxPrisma,
  calculator: TaxCalculator,
  tipId: string,
  input: { amount: number; currency: string; country?: string | null; region?: string | null }
): Promise<TaxLineResult | null> {
  try {
    const result = await calculator.calculate({
      amount: input.amount,
      currency: input.currency,
      country: input.country ?? undefined,
      region: input.region ?? undefined,
    });
    await prisma.tip.update({
      where: { id: tipId },
      data: {
        taxAmount: result.taxAmount,
        taxRateBps: result.rateBps,
        taxJurisdiction: result.jurisdiction,
        ...(result.calculationRef ? { taxCalculationRef: result.calculationRef } : {}),
      },
    });
    return result;
  } catch (error) {
    logger.warn({ err: error, tipId }, 'Tax calculation failed; tip stored with zero tax');
    return null;
  }
}

/** Folds taxable tips into one report row per jurisdiction. */
export function buildJurisdictionReportRows(tips: TipTaxRow[]): JurisdictionReportRow[] {
  const groups = new Map<string, { gross: number; tax: number; count: number; currency: string }>();

  for (const tip of tips) {
    if (tip.status && !TAXABLE_TIP_STATUSES.includes(tip.status)) continue;
    const jurisdiction = tip.taxJurisdiction?.trim() || 'unknown';
    const bucket = groups.get(jurisdiction) ?? {
      gross: 0,
      tax: 0,
      count: 0,
      currency: tip.assetCode ?? 'USD',
    };
    bucket.gross += tip.amount;
    bucket.tax += tip.taxAmount ?? 0;
    bucket.count += 1;
    groups.set(jurisdiction, bucket);
  }

  return [...groups.entries()]
    .map(([jurisdiction, bucket]) => ({
      jurisdiction,
      transactionCount: bucket.count,
      grossAmount: round2(bucket.gross),
      taxAmount: round2(bucket.tax),
      currency: bucket.currency,
    }))
    .sort((a, b) => a.jurisdiction.localeCompare(b.jurisdiction));
}

export type TaxNotificationPrisma = Pick<PrismaClient, 'user' | 'notification'>;

export interface TaxNotificationArgs {
  userId: string;
  language?: string | null;
  period: { from: string; to: string };
  rows: JurisdictionReportRow[];
}

/**
 * Writes one in-app `tax.obligation` notification summarizing the creator's
 * liability for a period, localized in the creator's language.
 */
export async function notifyCreatorTaxObligations(
  prisma: TaxNotificationPrisma,
  args: TaxNotificationArgs
) {
  const locale = resolveRequestLocale(args.language);
  const totalTax = round2(args.rows.reduce((sum, row) => sum + row.taxAmount, 0));
  const currency = args.rows[0]?.currency ?? 'USD';

  const notification = await prisma.notification.create({
    data: {
      userId: args.userId,
      type: 'tax.obligation',
      channel: 'in_app',
      status: 'sent',
      sentAt: new Date(),
      title: translate(locale, 'tax.notification_title', {
        from: args.period.from,
        to: args.period.to,
      }),
      body: translate(locale, 'tax.notification_body', {
        count: args.rows.length,
        total: totalTax.toFixed(2),
        currency,
      }),
      data: {
        from: args.period.from,
        to: args.period.to,
        jurisdictions: args.rows.map((row) => row.jurisdiction),
        totalTax,
        currency,
      },
    },
  });
  return notification;
}

export type TaxObligationSweepPrisma = Pick<
  PrismaClient,
  'taxReport' | 'creator' | 'user' | 'notification'
>;

export interface TaxObligationSweepReport {
  id: string;
  creatorId: string;
  jurisdiction: string;
  currency: string;
  grossAmount: number;
  taxAmount: number;
  periodStart: Date | string;
  periodEnd: Date | string;
}

/**
 * Cron entry point: delivers obligation notices for every tax report that has
 * none yet (one notification per creator, covering all pending reports), then
 * marks the reports notified.
 */
export async function deliverTaxObligationNotifications(
  prisma: TaxObligationSweepPrisma
): Promise<{ notifiedCreators: number; notifications: number }> {
  const pending = await prisma.taxReport.findMany({ where: { notifiedAt: null } });
  if (pending.length === 0) return { notifiedCreators: 0, notifications: 0 };

  const byCreator = new Map<string, TaxObligationSweepReport[]>();
  for (const report of pending) {
    const rows = byCreator.get(report.creatorId) ?? [];
    rows.push({
      id: report.id,
      creatorId: report.creatorId,
      jurisdiction: report.jurisdiction,
      currency: report.currency,
      grossAmount: report.grossAmount,
      taxAmount: report.taxAmount,
      periodStart: report.periodStart,
      periodEnd: report.periodEnd,
    });
    byCreator.set(report.creatorId, rows);
  }

  let notifications = 0;
  for (const [creatorId, rows] of byCreator.entries()) {
    const creator = await prisma.creator.findUnique({
      where: { id: creatorId },
      select: { userId: true },
    });
    if (!creator) continue;
    const user = await prisma.user.findUnique({
      where: { id: creator.userId },
      select: { language: true },
    });

    const period = earliestAndLatestPeriod(rows);
    await notifyCreatorTaxObligations(prisma, {
      userId: creator.userId,
      language: user?.language,
      period,
      rows: rows.map((row) => ({
        jurisdiction: row.jurisdiction,
        transactionCount: 0,
        grossAmount: row.grossAmount,
        taxAmount: row.taxAmount,
        currency: row.currency,
      })),
    });
    notifications += 1;

    for (const row of rows) {
      await prisma.taxReport.update({ where: { id: row.id }, data: { notifiedAt: new Date() } });
    }
  }

  return { notifiedCreators: byCreator.size, notifications };
}

function earliestAndLatestPeriod(rows: TaxObligationSweepReport[]): { from: string; to: string } {
  const starts = rows.map((row) => new Date(row.periodStart).getTime());
  const ends = rows.map((row) => new Date(row.periodEnd).getTime());
  return {
    from: new Date(Math.min(...starts)).toISOString().slice(0, 10),
    to: new Date(Math.max(...ends)).toISOString().slice(0, 10),
  };
}
