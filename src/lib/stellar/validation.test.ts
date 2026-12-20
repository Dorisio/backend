import Fastify from 'fastify';
import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';
import { creatorOperationsRoutes } from '../../routes/creator-operations';
import {
  isValidAssetCode,
  isValidStellarIssuer,
  validateWhitelistedAsset,
} from './validation';

const VALID_ISSUER = Keypair.random().publicKey();
const MALICIOUS_ISSUER = Keypair.random().publicKey();

describe('Stellar asset validation (#321)', () => {
  describe('isValidAssetCode', () => {
    it('accepts valid 1-12 alphanumeric asset codes', () => {
      expect(isValidAssetCode('XLM')).toBe(true);
      expect(isValidAssetCode('USDC')).toBe(true);
      expect(isValidAssetCode('EURC12345678')).toBe(true);
    });

    it('rejects empty, overly long, or non-alphanumeric codes', () => {
      expect(isValidAssetCode('')).toBe(false);
      expect(isValidAssetCode('TOOLONGASSETCODE')).toBe(false);
      expect(isValidAssetCode('USD-C')).toBe(false);
      expect(isValidAssetCode(null)).toBe(false);
    });
  });

  describe('isValidStellarIssuer', () => {
    it('accepts valid Ed25519 public keys and rejects invalid strings', () => {
      expect(isValidStellarIssuer(VALID_ISSUER)).toBe(true);
      expect(isValidStellarIssuer('NOT_A_STELLAR_KEY')).toBe(false);
      expect(isValidStellarIssuer('')).toBe(false);
    });
  });

  describe('validateWhitelistedAsset', () => {
    it('returns the asset when code and issuer match an enabled stellarAsset row', async () => {
      const findFirst = vi.fn().mockResolvedValue({
        id: 'asset_usdc',
        code: 'USDC',
        issuer: VALID_ISSUER,
        decimals: 7,
      });

      const result = await validateWhitelistedAsset(
        { stellarAsset: { findFirst } as any },
        { assetCode: 'USDC', assetIssuer: VALID_ISSUER }
      );

      expect(result).toEqual({
        ok: true,
        asset: { id: 'asset_usdc', code: 'USDC', issuer: VALID_ISSUER, decimals: 7 },
      });
      expect(findFirst).toHaveBeenCalledWith({
        where: { code: 'USDC', issuer: VALID_ISSUER, enabled: true },
        select: { id: true, code: true, issuer: true, decimals: true },
      });
    });

    it('rejects unregistered or disabled assets', async () => {
      const findFirst = vi.fn().mockResolvedValue(null);

      const result = await validateWhitelistedAsset(
        { stellarAsset: { findFirst } as any },
        { assetCode: 'SCAM', assetIssuer: MALICIOUS_ISSUER }
      );

      expect(result.ok).toBe(false);
    });
  });

  describe('POST /api/v1/tips asset whitelist enforcement', () => {
    function buildTestApp(assets: Array<{ id: string; code: string; issuer: string | null; decimals: number; enabled: boolean }>) {
      const createdTips: any[] = [];
      const prisma = {
        user: {
          findUnique: vi.fn().mockResolvedValue({ id: 'user_1', role: 'user' }),
        },
        creator: {
          findUnique: vi.fn().mockResolvedValue({ id: 'creator_1' }),
        },
        accountFreeze: {
          findFirst: vi.fn().mockResolvedValue(null),
        },
        stellarAsset: {
          findFirst: vi.fn().mockImplementation(async ({ where }: any) => {
            return (
              assets.find(
                (a) =>
                  a.code === where.code &&
                  a.issuer === where.issuer &&
                  a.enabled === where.enabled
              ) ?? null
            );
          }),
        },
        tip: {
          findUnique: vi.fn().mockResolvedValue(null),
          create: vi.fn().mockImplementation(async ({ data }: any) => {
            const tip = { id: 'tip_1', ...data };
            createdTips.push(tip);
            return tip;
          }),
        },
        tipMedia: {
          findMany: vi.fn().mockResolvedValue([]),
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
        payout: {},
        webhook: {},
        referralTier: {},
      };

      const app = Fastify();
      app.register(creatorOperationsRoutes(prisma as any));
      return { app, createdTips };
    }

    it('rejects unsupported asset codes with 400', async () => {
      const { app } = buildTestApp([
        { id: 'asset_xlm', code: 'XLM', issuer: null, decimals: 7, enabled: true },
      ]);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tips',
        headers: { 'x-user-id': 'user_1' },
        payload: { creatorId: 'creator_1', amount: 10, currency: 'FAKECOIN' },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('INVALID_CURRENCY');
    });

    it('rejects unsupported or malicious issuers with 400', async () => {
      const { app } = buildTestApp([
        { id: 'asset_usdc', code: 'USDC', issuer: VALID_ISSUER, decimals: 7, enabled: true },
      ]);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tips',
        headers: { 'x-user-id': 'user_1' },
        payload: {
          creatorId: 'creator_1',
          amount: 10,
          assetCode: 'USDC',
          assetIssuer: MALICIOUS_ISSUER,
        },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('INVALID_CURRENCY');
    });

    it('accepts whitelisted assets and persists asset metadata on the tip', async () => {
      const { app, createdTips } = buildTestApp([
        { id: 'asset_usdc', code: 'USDC', issuer: VALID_ISSUER, decimals: 7, enabled: true },
      ]);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tips',
        headers: { 'x-user-id': 'user_1' },
        payload: {
          creatorId: 'creator_1',
          amount: 25,
          assetCode: 'USDC',
          assetIssuer: VALID_ISSUER,
        },
      });

      expect(res.statusCode).toBe(201);
      expect(createdTips[0]).toMatchObject({
        assetId: 'asset_usdc',
        assetCode: 'USDC',
        assetIssuer: VALID_ISSUER,
        assetDecimals: 7,
      });
    });
  });
});
