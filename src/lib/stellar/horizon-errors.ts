import { NotFoundError } from '@stellar/stellar-sdk';

export interface HorizonErrorInfo {
  status?: number;
  transactionCode?: string;
  operationCodes?: string[];
}

/** Extracts the HTTP status and Horizon result codes from a failed SDK call. */
export function horizonErrorInfo(error: unknown): HorizonErrorInfo {
  if (typeof error !== 'object' || error === null) return {};
  const response = (error as { response?: { status?: unknown; data?: unknown } }).response;
  const status = typeof response?.status === 'number' ? response.status : undefined;
  const data = response?.data as
    | {
        status?: unknown;
        extras?: { result_codes?: { transaction?: unknown; operations?: unknown } };
      }
    | undefined;
  const codes = data?.extras?.result_codes;
  return {
    status: status ?? (typeof data?.status === 'number' ? data.status : undefined),
    transactionCode: typeof codes?.transaction === 'string' ? codes.transaction : undefined,
    operationCodes: Array.isArray(codes?.operations) ? codes.operations.map(String) : undefined,
  };
}

export function isHorizonNotFound(error: unknown): boolean {
  return error instanceof NotFoundError || horizonErrorInfo(error).status === 404;
}

/** Transaction result codes where rebuilding and resubmitting can succeed. */
const RETRYABLE_TRANSACTION_CODES = new Set([
  'tx_bad_seq',
  'tx_insufficient_fee',
  'tx_too_late',
  'tx_internal_error',
]);

/**
 * A 400 from Horizon means the transaction itself was rejected (bad destination,
 * missing trustline, underfunded). Retrying the same payment cannot fix that,
 * except for the sequence/fee/timeout codes above. Everything else (timeouts,
 * 5xx, connection errors) is treated as a transient network error.
 */
export function isPermanentSubmissionError(error: unknown): boolean {
  const { status, transactionCode } = horizonErrorInfo(error);
  if (status !== 400) return false;
  return !transactionCode || !RETRYABLE_TRANSACTION_CODES.has(transactionCode);
}
