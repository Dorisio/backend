import type { PrismaClient } from '@prisma/client';
import PDFDocument from 'pdfkit';

const INVOICE_ID_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/;
const CUSTOM_NUMBER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9\-_]{0,47}$/;

export interface InvoiceCreatorInfo {
  id: string;
  userId: string;
  displayName: string;
  email: string | null;
}

export interface InvoiceLineItem {
  tipId: string;
  createdAt: Date;
  assetCode: string;
  amount: number;
  status: string;
  message: string | null;
}

export interface InvoiceSummary {
  id: string;
  invoiceNumber: string;
  periodStart: string;
  periodEnd: string;
  issuedAt: string;
  tipCount: number;
  totalsByAsset: Record<string, number>;
}

export interface InvoiceDetail extends InvoiceSummary {
  creator: InvoiceCreatorInfo;
  lineItems: InvoiceLineItem[];
}

/**
 * Validate an invoice period identifier (`YYYY-MM`) and return its UTC bounds.
 * Returns `null` for malformed IDs.
 */
export function parseInvoicePeriod(
  invoiceId: string,
): { year: number; month: number; start: Date; end: Date } | null {
  const match = INVOICE_ID_PATTERN.exec(invoiceId);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const start = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0));

  return { year, month, start, end };
}

/**
 * Format or validate an invoice number.
 * Ensures the resulting identifier is safe for HTTP Content-Disposition headers.
 */
export function formatInvoiceNumber(
  invoiceId: string,
  options: { prefix?: string; customNumber?: string } = {},
): string {
  if (options.customNumber) {
    const trimmed = options.customNumber.trim();
    if (!CUSTOM_NUMBER_PATTERN.test(trimmed)) {
      throw new Error(
        'Invalid custom invoice number: use 1-48 alphanumeric, hyphen, or underscore characters.',
      );
    }
    return trimmed;
  }

  const rawPrefix = (options.prefix ?? 'INV').trim();
  if (!CUSTOM_NUMBER_PATTERN.test(rawPrefix)) {
    throw new Error(
      'Invalid invoice prefix: use 1-48 alphanumeric, hyphen, or underscore characters.',
    );
  }
  return `${rawPrefix}-${invoiceId}`;
}

function toMonthKey(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

/**
 * List monthly invoice summaries for a creator from their confirmed tips.
 * Uses a single O(T) pass with a Map<string, InvoiceSummary>.
 */
export async function listCreatorInvoices(
  prisma: PrismaClient,
  creatorId: string,
  options: { prefix?: string; limit?: number; offset?: number } = {},
): Promise<{ invoices: InvoiceSummary[]; total: number }> {
  const tips = await prisma.tip.findMany({
    where: { creatorId, status: 'confirmed' },
    select: { amount: true, assetCode: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
  });

  const grouped = new Map<string, InvoiceSummary>();

  for (const tip of tips) {
    const id = toMonthKey(tip.createdAt);
    let summary = grouped.get(id);

    if (!summary) {
      const period = parseInvoicePeriod(id)!;
      const periodEndDate = new Date(period.end.getTime() - 1);
      summary = {
        id,
        invoiceNumber: formatInvoiceNumber(id, { prefix: options.prefix }),
        periodStart: period.start.toISOString(),
        periodEnd: periodEndDate.toISOString(),
        issuedAt: period.end.toISOString(),
        tipCount: 0,
        totalsByAsset: {},
      };
      grouped.set(id, summary);
    }

    summary.tipCount += 1;
    const asset = tip.assetCode || 'USDC';
    summary.totalsByAsset[asset] = (summary.totalsByAsset[asset] ?? 0) + tip.amount;
  }

  const all = Array.from(grouped.values()).sort((a, b) => b.id.localeCompare(a.id));
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.max(1, Math.min(100, options.limit ?? 24));

  return {
    invoices: all.slice(offset, offset + limit),
    total: all.length,
  };
}

/**
 * Build a detailed invoice for a creator and `YYYY-MM` period.
 * Returns `null` if no confirmed tips exist in that period.
 */
export async function getCreatorInvoice(
  prisma: PrismaClient,
  creator: InvoiceCreatorInfo,
  invoiceId: string,
  options: { prefix?: string; customNumber?: string } = {},
): Promise<InvoiceDetail | null> {
  const period = parseInvoicePeriod(invoiceId);
  if (!period) return null;

  const tips = await prisma.tip.findMany({
    where: {
      creatorId: creator.id,
      status: 'confirmed',
      createdAt: { gte: period.start, lt: period.end },
    },
    select: {
      id: true,
      amount: true,
      assetCode: true,
      status: true,
      message: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'asc' },
  });

  if (tips.length === 0) return null;

  const totalsByAsset: Record<string, number> = {};
  const lineItems: InvoiceLineItem[] = tips.map((tip) => {
    const assetCode = tip.assetCode || 'USDC';
    totalsByAsset[assetCode] = (totalsByAsset[assetCode] ?? 0) + tip.amount;
    return {
      tipId: tip.id,
      createdAt: tip.createdAt,
      assetCode,
      amount: tip.amount,
      status: String(tip.status),
      message: tip.message,
    };
  });

  const periodEndDate = new Date(period.end.getTime() - 1);

  return {
    id: invoiceId,
    invoiceNumber: formatInvoiceNumber(invoiceId, options),
    periodStart: period.start.toISOString(),
    periodEnd: periodEndDate.toISOString(),
    issuedAt: period.end.toISOString(),
    tipCount: lineItems.length,
    totalsByAsset,
    creator,
    lineItems,
  };
}

/**
 * Generate a tax-ready PDF invoice buffer using pdfkit.
 */
export async function generateInvoicePdf(invoice: InvoiceDetail): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const chunks: Buffer[] = [];

    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // Header
    doc.fontSize(20).text('INVOICE', { align: 'left' });
    doc.fontSize(10).text('Issuer: Dorisio Platform', { align: 'left' });
    doc.moveDown(0.5);
    doc.text(`Invoice Number: ${invoice.invoiceNumber}`);
    doc.text(`Invoice Period: ${invoice.periodStart.slice(0, 10)} to ${invoice.periodEnd.slice(0, 10)}`);
    doc.text(`Issue Date: ${invoice.issuedAt.slice(0, 10)}`);
    doc.moveDown();

    // Creator (payee) details
    doc.fontSize(12).text('Creator Details', { underline: true });
    doc.fontSize(10);
    doc.text(`Name: ${invoice.creator.displayName}`);
    doc.text(`Creator ID: ${invoice.creator.id}`);
    if (invoice.creator.email) {
      doc.text(`Email: ${invoice.creator.email}`);
    }
    doc.moveDown();

    // Line items
    doc.fontSize(12).text('Confirmed Tips', { underline: true });
    doc.moveDown(0.25);
    doc.fontSize(9);

    for (const item of invoice.lineItems) {
      const dateStr = item.createdAt.toISOString().slice(0, 10);
      doc.text(
        `${dateStr}  |  ${item.tipId}  |  ${item.assetCode} ${item.amount.toFixed(2)}  |  ${item.status}`,
      );
    }

    doc.moveDown();

    // Totals by asset
    doc.fontSize(12).text('Summary Totals', { underline: true });
    doc.fontSize(10);
    for (const [asset, total] of Object.entries(invoice.totalsByAsset)) {
      doc.text(`${asset}: ${total.toFixed(2)}`);
    }
    doc.text(`Total Tips: ${invoice.tipCount}`);
    doc.moveDown(1.5);

    // Legal / tax notice
    doc.fontSize(8).text(
      'This document is a summary of confirmed creator earnings generated for tax and accounting purposes. Verify local tax reporting obligations with your accountant.',
      { align: 'left' },
    );

    doc.end();
  });
}
