/**
 * Stellar Horizon behind a circuit breaker (issue #399).
 *
 * {@link withHorizonCircuitBreaker} returns a proxy of a `Horizon.Server` with
 * the same interface: request methods (`loadAccount`, `fetchBaseFee`,
 * `submitTransaction`, …) and call builders (`transactions().transaction(h)
 * .call()`) run through the breaker, so while Horizon is down every caller
 * fails fast with `CircuitOpenError` instead of waiting on a dead network.
 */
import { getConfig } from '../../config/loader';
import { horizonErrorInfo, isHorizonNotFound } from '../stellar/horizon-errors';
import { CircuitBreaker, type CircuitBreakerOptions } from './circuit-breaker';

/** `Horizon.Server` methods that perform a request and return a promise. */
const REQUEST_METHODS = new Set([
  'loadAccount',
  'fetchBaseFee',
  'fetchTimebounds',
  'feeStats',
  'root',
  'submitTransaction',
  'submitAsyncTransaction',
  'checkMemoRequired',
]);

/**
 * Whether a Horizon error says something about Horizon's health. A 404 (the
 * account or transaction does not exist yet) or another 4xx (the request or
 * transaction was rejected on its merits) means Horizon answered correctly.
 * Timeouts, connection errors, 429 and 5xx count as failures.
 */
export function isHorizonOutage(error: unknown): boolean {
  if (isHorizonNotFound(error)) return false;
  const { status } = horizonErrorInfo(error);
  if (status === undefined) return true;
  if (status === 429) return true;
  return status >= 500;
}

export function stellarCircuitBreakerOptions(): CircuitBreakerOptions {
  const cfg = getConfig();
  return {
    name: 'stellar-horizon',
    failureThreshold: cfg.CIRCUIT_BREAKER_FAILURE_THRESHOLD,
    successThreshold: cfg.CIRCUIT_BREAKER_SUCCESS_THRESHOLD,
    resetTimeoutMs: cfg.CIRCUIT_BREAKER_RESET_TIMEOUT_MS,
    timeoutMs: cfg.CIRCUIT_BREAKER_TIMEOUT_MS,
    rollingWindowMs: cfg.CIRCUIT_BREAKER_ROLLING_WINDOW_MS,
    volumeThreshold: Math.max(cfg.CIRCUIT_BREAKER_MIN_REQUESTS, cfg.CIRCUIT_BREAKER_VOLUME_THRESHOLD),
    isFailure: isHorizonOutage,
  };
}

let stellarBreaker: CircuitBreaker | null = null;

/** The process-wide Horizon breaker, or `null` when `STELLAR_CIRCUIT_BREAKER_ENABLED=false`. */
export function getStellarCircuitBreaker(): CircuitBreaker | null {
  if (!getConfig().STELLAR_CIRCUIT_BREAKER_ENABLED) return null;
  if (!stellarBreaker) stellarBreaker = new CircuitBreaker(stellarCircuitBreakerOptions());
  return stellarBreaker;
}

function isCallBuilder(value: unknown): value is { call: (...args: unknown[]) => Promise<unknown> } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { call?: unknown }).call === 'function'
  );
}

/** Proxies a call builder so chained methods keep the proxy and `call()` uses the breaker. */
function wrapCallBuilder<T extends object>(builder: T, breaker: CircuitBreaker): T {
  return new Proxy(builder, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      if (prop === 'call') {
        return (...args: unknown[]) =>
          breaker.execute(() => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args));
      }
      if (prop === 'stream') return value.bind(target);
      return (...args: unknown[]) => {
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        return isCallBuilder(result) ? wrapCallBuilder(result, breaker) : result;
      };
    },
  });
}

/**
 * Wraps a Horizon server (or any object with the same shape, e.g. a test
 * double) so its network calls go through `breaker`.
 */
export function withHorizonCircuitBreaker<T extends object>(horizon: T, breaker: CircuitBreaker): T {
  return new Proxy(horizon, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      if (typeof prop === 'string' && REQUEST_METHODS.has(prop)) {
        return (...args: unknown[]) =>
          breaker.execute(() => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args));
      }
      return (...args: unknown[]) => {
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        return isCallBuilder(result) ? wrapCallBuilder(result, breaker) : result;
      };
    },
  });
}

/** Applies the shared breaker when enabled; otherwise returns `horizon` unchanged. */
export function protectHorizon<T extends object>(horizon: T): T {
  const breaker = getStellarCircuitBreaker();
  return breaker ? withHorizonCircuitBreaker(horizon, breaker) : horizon;
}
