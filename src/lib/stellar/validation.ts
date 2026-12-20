import { StrKey } from '@stellar/stellar-sdk';
import type { PrismaClient } from '@prisma/client';

const ASSET_CODE_REGEX = /^[A-Za-z0-9]{1,12}$/;

/**
 * Validates that a Stellar asset code is 1–12 alphanumeric ASCII characters.
 */
export function isValidAssetCode(code: unknown): code is string {
  return typeof code === 'string' && ASSET_CODE_REGEX.test(code.trim());
}

/**
 * Validates that a Stellar asset issuer is a valid Ed25519 public key (G...).
 */
export function isValidStellarIssuer(issuer: unknown): issuer is string {
  return typeof issuer === 'string' && StrKey.isValidEd25519PublicKey(issuer.trim());
}

export interface WhitelistedAsset {
  id: string;
  code: string;
  issuer: string | null;
  decimals: number;
}

export type AssetValidationResult =
  | { ok: true; asset: WhitelistedAsset }
  | { ok: false; message: string };

/**
 * Validates asset code and issuer format, then verifies the exact (code, issuer)
 * pair is whitelisted and enabled in `prisma.stellarAsset`.
 */
export async function validateWhitelistedAsset(
  prisma: Pick<PrismaClient, 'stellarAsset'>,
  input: { assetCode?: unknown; currency?: unknown; assetIssuer?: unknown }
): Promise<AssetValidationResult> {
  const { assetCode, currency, assetIssuer } = input;

  if (assetCode !== undefined && typeof assetCode !== 'string') {
    return { ok: false, message: 'assetCode must be a string' };
  }
  if (currency !== undefined && typeof currency !== 'string') {
    return { ok: false, message: 'currency must be a string' };
  }
  const normalizedAssetCode = typeof assetCode === 'string' ? assetCode.trim() : undefined;
  const normalizedCurrency = typeof currency === 'string' ? currency.trim() : undefined;
  if (
    normalizedAssetCode !== undefined &&
    normalizedCurrency !== undefined &&
    normalizedAssetCode !== normalizedCurrency
  ) {
    return { ok: false, message: 'assetCode and currency must match when both are provided' };
  }

  const code = normalizedAssetCode ?? normalizedCurrency ?? 'USDC';
  if (!isValidAssetCode(code)) {
    return { ok: false, message: 'Invalid Stellar asset code' };
  }

  let issuer: string | null = null;
  if (assetIssuer !== undefined && assetIssuer !== null) {
    if (typeof assetIssuer !== 'string') {
      return { ok: false, message: 'assetIssuer must be a string or null' };
    }
    const trimmedIssuer = assetIssuer.trim();
    if (trimmedIssuer.length > 0) {
      if (!isValidStellarIssuer(trimmedIssuer)) {
        return { ok: false, message: 'Invalid Stellar asset issuer' };
      }
      issuer = trimmedIssuer;
    }
  }

  const asset = await prisma.stellarAsset.findFirst({
    where: {
      code,
      issuer,
      enabled: true,
    },
    select: {
      id: true,
      code: true,
      issuer: true,
      decimals: true,
    },
  });

  if (!asset) {
    return {
      ok: false,
      message: `Asset ${code}${issuer ? ` (${issuer})` : ''} is not supported or not whitelisted`,
    };
  }

  return { ok: true, asset };
}
