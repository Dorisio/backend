import { describe, expect, it, vi } from 'vitest';
import { CircuitBreaker, CircuitOpenError, CircuitTimeoutError, type CircuitBreakerOptions } from './circuit-breaker';
import { isHorizonOutage, withHorizonCircuitBreaker } from './horizon';

function breaker(overrides: Partial<CircuitBreakerOptions> = {}) {
  let clock = 0;
  const instance = new CircuitBreaker({
    name: `test-${Math.random().toString(36).slice(2)}`,
    failureThreshold: 0.5,
    successThreshold: 2,
    resetTimeoutMs: 30_000,
    timeoutMs: 0,
    rollingWindowMs: 60_000,
    volumeThreshold: 4,
    now: () => clock,
    ...overrides,
  });
  return {
    breaker: instance,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const ok = () => Promise.resolve('ok');
const boom = () => Promise.reject(Object.assign(new Error('503'), { response: { status: 503 } }));

describe('CircuitBreaker', () => {
  it('stays closed below the failure rate and volume threshold', async () => {
    const { breaker: cb } = breaker();
    await expect(cb.execute(boom)).rejects.toThrow('503');
    await expect(cb.execute(boom)).rejects.toThrow('503');
    await cb.execute(ok);
    expect(cb.currentState).toBe('CLOSED'); // only 3 calls in the window
    await cb.execute(ok);
    expect(cb.currentState).toBe('CLOSED'); // 2/4 = 50% opens only on a failure
  });

  it('opens at a 50% failure rate and rejects without calling the service', async () => {
    const { breaker: cb } = breaker();
    await cb.execute(ok);
    await cb.execute(ok);
    await expect(cb.execute(boom)).rejects.toThrow();
    await expect(cb.execute(boom)).rejects.toThrow();
    expect(cb.currentState).toBe('OPEN');

    const service = vi.fn(ok);
    const rejected = cb.execute(service);
    await expect(rejected).rejects.toBeInstanceOf(CircuitOpenError);
    await expect(rejected).rejects.toMatchObject({ retryAfterMs: 30_000 });
    expect(service).not.toHaveBeenCalled();
  });

  it('goes half-open after the reset timeout and closes after 2 successes', async () => {
    const { breaker: cb, advance } = breaker();
    for (let i = 0; i < 4; i += 1) await expect(cb.execute(boom)).rejects.toThrow();
    expect(cb.currentState).toBe('OPEN');

    advance(29_999);
    expect(cb.currentState).toBe('OPEN');
    advance(1);
    expect(cb.currentState).toBe('HALF_OPEN');

    await cb.execute(ok);
    expect(cb.currentState).toBe('HALF_OPEN');
    await cb.execute(ok);
    expect(cb.currentState).toBe('CLOSED');
    expect(cb.snapshot()).toMatchObject({ state: 'CLOSED', calls: 0, failureRate: 0 });
  });

  it('re-opens on a failure while half-open', async () => {
    const { breaker: cb, advance } = breaker();
    for (let i = 0; i < 4; i += 1) await expect(cb.execute(boom)).rejects.toThrow();
    advance(30_000);
    await cb.execute(ok);
    await expect(cb.execute(boom)).rejects.toThrow('503');
    expect(cb.currentState).toBe('OPEN');
    await expect(cb.execute(ok)).rejects.toBeInstanceOf(CircuitOpenError);
  });

  it('limits concurrent trial calls while half-open', async () => {
    const { breaker: cb, advance } = breaker({ successThreshold: 1 });
    for (let i = 0; i < 4; i += 1) await expect(cb.execute(boom)).rejects.toThrow();
    advance(30_000);

    let release!: () => void;
    const slow = cb.execute(() => new Promise<string>((resolve) => (release = () => resolve('done'))));
    await expect(cb.execute(ok)).rejects.toBeInstanceOf(CircuitOpenError);
    release();
    await expect(slow).resolves.toBe('done');
    expect(cb.currentState).toBe('CLOSED');
  });

  it('forgets failures outside the rolling window', async () => {
    const { breaker: cb, advance } = breaker();
    await expect(cb.execute(boom)).rejects.toThrow();
    await expect(cb.execute(boom)).rejects.toThrow();
    await expect(cb.execute(boom)).rejects.toThrow();
    advance(60_001);
    await expect(cb.execute(boom)).rejects.toThrow();
    expect(cb.currentState).toBe('CLOSED');
  });

  it('does not count errors that say nothing about service health', async () => {
    const { breaker: cb } = breaker({ isFailure: isHorizonOutage });
    const notFound = () => Promise.reject(Object.assign(new Error('404'), { response: { status: 404 } }));
    for (let i = 0; i < 6; i += 1) await expect(cb.execute(notFound)).rejects.toThrow('404');
    expect(cb.currentState).toBe('CLOSED');
  });

  it('counts calls slower than the timeout as failures', async () => {
    const { breaker: cb } = breaker({ timeoutMs: 5, volumeThreshold: 1 });
    const hang = () => new Promise<string>((resolve) => setTimeout(() => resolve('late'), 50));
    await expect(cb.execute(hang)).rejects.toBeInstanceOf(CircuitTimeoutError);
    expect(cb.currentState).toBe('OPEN');
  });
});

describe('isHorizonOutage', () => {
  it('treats network errors, 429 and 5xx as outages, other 4xx as answers', () => {
    expect(isHorizonOutage(new Error('ECONNRESET'))).toBe(true);
    expect(isHorizonOutage({ response: { status: 503 } })).toBe(true);
    expect(isHorizonOutage({ response: { status: 429 } })).toBe(true);
    expect(isHorizonOutage({ response: { status: 404 } })).toBe(false);
    expect(isHorizonOutage({ response: { status: 400, data: { extras: { result_codes: { transaction: 'tx_failed' } } } } })).toBe(false);
  });
});

describe('Horizon behind the breaker', () => {
  function fakeHorizon() {
    const state = { down: true };
    const fail = () => Promise.reject(Object.assign(new Error('Horizon 503'), { response: { status: 503 } }));
    const horizon = {
      serverURL: 'https://horizon.example',
      loadAccount: vi.fn(async (id: string) => (state.down ? fail() : { id, sequence: '1' })),
      fetchBaseFee: vi.fn(async () => (state.down ? fail() : 100)),
      submitTransaction: vi.fn(async () => (state.down ? fail() : { hash: 'abc' })),
      // Like the SDK's TransactionCallBuilder: a builder with call() whose
      // transaction(hash) returns another builder.
      transactions: vi.fn(() => ({
        call: vi.fn(async () => (state.down ? fail() : { records: [] })),
        transaction: (hash: string) => ({
          call: vi.fn(async () => (state.down ? fail() : { hash, successful: true })),
        }),
      })),
    };
    return { horizon, state };
  }

  it('opens when Stellar fails, fails fast while open, and recovers', async () => {
    const { horizon, state } = fakeHorizon();
    const { breaker: cb, advance } = breaker({ isFailure: isHorizonOutage });
    const protectedHorizon = withHorizonCircuitBreaker(horizon, cb);

    // Stellar is down: every call fails and the circuit opens.
    await expect(protectedHorizon.loadAccount('GABC')).rejects.toThrow('Horizon 503');
    await expect(protectedHorizon.fetchBaseFee()).rejects.toThrow('Horizon 503');
    await expect(protectedHorizon.transactions().transaction('h1').call()).rejects.toThrow('Horizon 503');
    await expect(protectedHorizon.submitTransaction()).rejects.toThrow('Horizon 503');
    expect(cb.currentState).toBe('OPEN');

    // While open, requests are rejected without reaching Horizon.
    const calls = horizon.loadAccount.mock.calls.length;
    await expect(protectedHorizon.loadAccount('GABC')).rejects.toBeInstanceOf(CircuitOpenError);
    await expect(protectedHorizon.transactions().transaction('h2').call()).rejects.toBeInstanceOf(CircuitOpenError);
    expect(horizon.loadAccount.mock.calls.length).toBe(calls);

    // Stellar recovers; after the reset timeout two trial calls close the circuit.
    state.down = false;
    advance(30_000);
    await expect(protectedHorizon.fetchBaseFee()).resolves.toBe(100);
    await expect(protectedHorizon.transactions().transaction('h3').call()).resolves.toMatchObject({ successful: true });
    expect(cb.currentState).toBe('CLOSED');
    await expect(protectedHorizon.loadAccount('GABC')).resolves.toMatchObject({ id: 'GABC' });
    expect(protectedHorizon.serverURL).toBe('https://horizon.example');
  });
});
