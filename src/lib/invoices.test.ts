import Fastify from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  formatInvoiceNumber,
  generateInvoicePdf,
  getCreatorInvoice,
  listCreatorInvoices,
  parseInvoicePeriod,
} from './invoices';
import { invoiceRoutes } from '../routes/invoices';

function createMockPrisma() {
  return {
    user: {
      findUnique: vi.fn(),
    },
    creator: {
      findFirst: vi.fn(),
    },
    tip: {
      findMany: vi.fn(),
    },
  } as unknown as PrismaClient & {
    user: { findUnique: ReturnType<typeof vi.fn> };
    creator: { findFirst: ReturnType<typeof vi.fn> };
    tip: { findMany: ReturnType<typeof vi.fn> };
  };
}

describe('parseInvoicePeriod', () => {
  it('parses valid YYYY-MM strings into UTC bounds', () => {
    const period = parseInvoicePeriod('2026-12');
    expect(period).not.toBeNull();
    expect(period?.start.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(period?.end.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });

  it('rejects invalid invoice IDs', () => {
    expect(parseInvoicePeriod('2026-13')).toBeNull();
    expect(parseInvoicePeriod('2026-00')).toBeNull();
    expect(parseInvoicePeriod('invalid')).toBeNull();
  });
});

describe('formatInvoiceNumber', () => {
  it('generates default and prefixed invoice numbers', () => {
    expect(formatInvoiceNumber('2026-12')).toBe('INV-2026-12');
    expect(formatInvoiceNumber('2026-12', { prefix: 'TAX' })).toBe('TAX-2026-12');
  });

  it('accepts safe custom invoice numbers and rejects unsafe ones', () => {
    expect(formatInvoiceNumber('2026-12', { customNumber: 'ACME-2026_001' })).toBe('ACME-2026_001');
    expect(() => formatInvoiceNumber('2026-12', { customNumber: 'INV\r\nEvil: header' })).toThrow();
    expect(() => formatInvoiceNumber('2026-12', { prefix: '../bad' })).toThrow();
  });
});

describe('listCreatorInvoices', () => {
  it('groups confirmed tips by month and sorts newest first', async () => {
    const prisma = createMockPrisma();
    prisma.tip.findMany.mockResolvedValue([
      { amount: 10, assetCode: 'USDC', createdAt: new Date('2026-12-10T10:00:00.000Z') },
      { amount: 25.5, assetCode: 'USDC', createdAt: new Date('2026-12-02T08:00:00.000Z') },
      { amount: 5, assetCode: 'XLM', createdAt: new Date('2026-11-15T12:00:00.000Z') },
    ]);

    const result = await listCreatorInvoices(prisma, 'creator-1', { prefix: 'INV' });
    expect(result.total).toBe(2);
    expect(result.invoices[0]).toMatchObject({
      id: '2026-12',
      invoiceNumber: 'INV-2026-12',
      tipCount: 2,
      totalsByAsset: { USDC: 35.5 },
    });
    expect(result.invoices[1]).toMatchObject({
      id: '2026-11',
      invoiceNumber: 'INV-2026-11',
      tipCount: 1,
      totalsByAsset: { XLM: 5 },
    });
  });
});

describe('getCreatorInvoice and generateInvoicePdf', () => {
  it('returns null when no confirmed tips exist in the period', async () => {
    const prisma = createMockPrisma();
    prisma.tip.findMany.mockResolvedValue([]);

    const invoice = await getCreatorInvoice(
      prisma,
      { id: 'creator-1', userId: 'user-1', displayName: 'Alice', email: 'alice@example.com' },
      '2026-12',
    );
    expect(invoice).toBeNull();
  });

  it('generates a valid PDF buffer starting with %PDF-', async () => {
    const prisma = createMockPrisma();
    prisma.tip.findMany.mockResolvedValue([
      {
        id: 'tip-1',
        amount: 42.5,
        assetCode: 'USDC',
        status: 'confirmed',
        message: 'Great work!',
        createdAt: new Date('2026-12-05T14:00:00.000Z'),
      },
    ]);

    const invoice = await getCreatorInvoice(
      prisma,
      { id: 'creator-1', userId: 'user-1', displayName: 'Alice', email: 'alice@example.com' },
      '2026-12',
      { customNumber: 'CUSTOM-001' },
    );

    expect(invoice).not.toBeNull();
    expect(invoice?.invoiceNumber).toBe('CUSTOM-001');

    const pdf = await generateInvoicePdf(invoice!);
    expect(pdf.length).toBeGreaterThan(100);
    expect(pdf.subarray(0, 5).toString('utf8')).toBe('%PDF-');
  });
});

describe('invoiceRoutes', () => {
  async function buildApp(prisma: PrismaClient) {
    const app = Fastify();
    await app.register(invoiceRoutes(prisma));
    await app.ready();
    return app;
  }

  it('returns 401 when unauthenticated on list and download endpoints', async () => {
    const prisma = createMockPrisma();
    const app = await buildApp(prisma);

    const listRes = await app.inject({ method: 'GET', url: '/api/creators/me/invoices' });
    expect(listRes.statusCode).toBe(401);

    const dlRes = await app.inject({ method: 'GET', url: '/api/creators/me/invoices/2026-12' });
    expect(dlRes.statusCode).toBe(401);

    await app.close();
  });

  it('lists invoices and downloads PDF with custom invoice number when authenticated', async () => {
    const prisma = createMockPrisma();
    prisma.user.findUnique.mockResolvedValue({ id: 'user-1', role: 'USER' });
    prisma.creator.findFirst.mockResolvedValue({
      id: 'creator-1',
      userId: 'user-1',
      displayName: 'Alice',
      user: { email: 'alice@example.com' },
    });
    prisma.tip.findMany.mockResolvedValue([
      {
        id: 'tip-1',
        amount: 20,
        assetCode: 'USDC',
        status: 'confirmed',
        message: null,
        createdAt: new Date('2026-12-05T14:00:00.000Z'),
      },
    ]);

    const app = await buildApp(prisma);

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/creators/me/invoices?prefix=TAX',
      headers: { 'x-user-id': 'user-1' },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().data.invoices[0].invoiceNumber).toBe('TAX-2026-12');

    const badIdRes = await app.inject({
      method: 'GET',
      url: '/api/creators/me/invoices/not-a-date',
      headers: { 'x-user-id': 'user-1' },
    });
    expect(badIdRes.statusCode).toBe(400);

    const pdfRes = await app.inject({
      method: 'GET',
      url: '/api/creators/me/invoices/2026-12?invoiceNumber=CUSTOM-2026',
      headers: { 'x-user-id': 'user-1' },
    });
    expect(pdfRes.statusCode).toBe(200);
    expect(pdfRes.headers['content-type']).toContain('application/pdf');
    expect(pdfRes.headers['content-disposition']).toBe('attachment; filename="invoice-CUSTOM-2026.pdf"');
    expect(pdfRes.rawPayload.subarray(0, 5).toString('utf8')).toBe('%PDF-');

    await app.close();
  });
});
