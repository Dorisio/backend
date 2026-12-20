/**
 * Circuit breaker for calls to external services (issues #22, #399).
 *
 * CLOSED    calls pass through; outcomes are recorded in a rolling window.
 *           Once the window holds at least `volumeThreshold` calls and the
 *           failure rate reaches `failureThreshold`, the circuit OPENs.
 * OPEN      calls are rejected immediately with {@link CircuitOpenError}
 *           until `resetTimeoutMs` has passed, then the circuit is HALF_OPEN.
 * HALF_OPEN a limited number of trial calls go through. `successThreshold`
 *           consecutive successes CLOSE the circuit; any failure re-OPENs it.
 *
 * Calls slower than `timeoutMs` count as failures. Errors for which
 * `isFailure` returns false (e.g. a 404 lookup, or a transaction Horizon
 * rejected on its merits) are passed to the caller without counting against
 * the service, because they say nothing about its health.
 */
import { Counter, Gauge } from 'prom-client';
import { logger } from '../../utils/logger';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitBreakerOptions {
  name: string;
  /** Failure rate (0–1) in the rolling window that trips the circuit. */
  failureThreshold: number;
  /** Consecutive HALF_OPEN successes needed to close the circuit. */
  successThreshold: number;
  /** How long the circuit stays OPEN before allowing trial calls. */
  resetTimeoutMs: number;
  /** Per-call timeout; slower calls count as failures. 0 disables it. */
  timeoutMs: number;
  /** Length of the rolling window of recorded outcomes. */
  rollingWindowMs: number;
  /** Calls the window must hold before the failure rate is evaluated. */
  volumeThreshold: number;
  /** Decides whether an error counts against the service. Default: every error does. */
  isFailure?: (error: unknown) => boolean;
  now?: () => number;
}

export class CircuitOpenError extends Error {
  readonly code = 'CIRCUIT_OPEN';

  constructor(
    readonly circuit: string,
    readonly retryAfterMs: number
  ) {
    super(`Circuit "${circuit}" is open; retry in ${Math.ceil(retryAfterMs / 1_000)}s`);
    this.name = 'CircuitOpenError';
  }
}

export class CircuitTimeoutError extends Error {
  readonly code = 'CIRCUIT_TIMEOUT';

  constructor(
    readonly circuit: string,
    readonly timeoutMs: number
  ) {
    super(`Call through circuit "${circuit}" timed out after ${timeoutMs}ms`);
    this.name = 'CircuitTimeoutError';
  }
}

const STATE_VALUE: Record<CircuitState, number> = { CLOSED: 0, HALF_OPEN: 1, OPEN: 2 };

export const circuitStateGauge = new Gauge({
  name: 'dorisio_circuit_breaker_state',
  help: 'Circuit breaker state (0 = closed, 1 = half-open, 2 = open)',
  labelNames: ['circuit'] as const,
});

export const circuitTransitions = new Counter({
  name: 'dorisio_circuit_breaker_transitions_total',
  help: 'Circuit breaker state transitions',
  labelNames: ['circuit', 'from', 'to'] as const,
});

export const circuitRejections = new Counter({
  name: 'dorisio_circuit_breaker_rejections_total',
  help: 'Calls rejected because the circuit was open',
  labelNames: ['circuit'] as const,
});

export const circuitCalls = new Counter({
  name: 'dorisio_circuit_breaker_calls_total',
  help: 'Calls made through a circuit breaker, by outcome',
  labelNames: ['circuit', 'outcome'] as const,
});

interface Outcome {
  at: number;
  failed: boolean;
}

export interface CircuitSnapshot {
  name: string;
  state: CircuitState;
  failureRate: number;
  calls: number;
  openedAt: number | null;
  retryAfterMs: number;
}

export class CircuitBreaker {
  private state: CircuitState = 'CLOSED';
  private outcomes: Outcome[] = [];
  private openedAt: number | null = null;
  private halfOpenSuccesses = 0;
  private halfOpenInFlight = 0;
  private readonly now: () => number;

  constructor(readonly options: CircuitBreakerOptions) {
    this.now = options.now ?? Date.now;
    circuitStateGauge.set({ circuit: options.name }, STATE_VALUE.CLOSED);
  }

  get currentState(): CircuitState {
    this.refreshState();
    return this.state;
  }

  snapshot(): CircuitSnapshot {
    this.refreshState();
    const { rate, calls } = this.failureRate();
    return {
      name: this.options.name,
      state: this.state,
      failureRate: rate,
      calls,
      openedAt: this.openedAt,
      retryAfterMs: this.retryAfterMs(),
    };
  }

  /** Runs `fn` through the breaker, or throws {@link CircuitOpenError} without calling it. */
  async execute<T>(fn: () => Promise<T>): Promise<T> {
    this.refreshState();

    if (this.state === 'OPEN') return this.reject();
    if (this.state === 'HALF_OPEN') {
      // Only as many trial calls as are needed to close the circuit.
      if (this.halfOpenInFlight >= this.options.successThreshold) return this.reject();
      this.halfOpenInFlight += 1;
    }
    const trial = this.state === 'HALF_OPEN';

    try {
      const result = await this.withTimeout(fn);
      this.onSuccess();
      return result;
    } catch (error) {
      if (this.countsAsFailure(error)) {
        this.onFailure();
      } else {
        // The service answered; the error is about the request, not its health.
        this.onSuccess();
      }
      throw error;
    } finally {
      if (trial) this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
    }
  }

  /** Forces the circuit closed and forgets recorded outcomes (operators, tests). */
  reset(): void {
    this.outcomes = [];
    this.halfOpenSuccesses = 0;
    this.halfOpenInFlight = 0;
    this.transition('CLOSED');
    this.openedAt = null;
  }

  private reject(): never {
    circuitRejections.inc({ circuit: this.options.name });
    circuitCalls.inc({ circuit: this.options.name, outcome: 'rejected' });
    throw new CircuitOpenError(this.options.name, this.retryAfterMs());
  }

  private retryAfterMs(): number {
    if (this.state !== 'OPEN' || this.openedAt === null) return 0;
    return Math.max(0, this.openedAt + this.options.resetTimeoutMs - this.now());
  }

  private countsAsFailure(error: unknown): boolean {
    if (error instanceof CircuitTimeoutError) return true;
    return this.options.isFailure ? this.options.isFailure(error) : true;
  }

  private async withTimeout<T>(fn: () => Promise<T>): Promise<T> {
    const { timeoutMs, name } = this.options;
    if (!timeoutMs || timeoutMs <= 0) return fn();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        fn(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new CircuitTimeoutError(name, timeoutMs)), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private onSuccess(): void {
    circuitCalls.inc({ circuit: this.options.name, outcome: 'success' });
    if (this.state === 'HALF_OPEN') {
      this.halfOpenSuccesses += 1;
      if (this.halfOpenSuccesses >= this.options.successThreshold) {
        this.outcomes = [];
        this.openedAt = null;
        this.transition('CLOSED');
      }
      return;
    }
    this.record(false);
  }

  private onFailure(): void {
    circuitCalls.inc({ circuit: this.options.name, outcome: 'failure' });
    if (this.state === 'HALF_OPEN') {
      this.open();
      return;
    }
    if (this.state === 'OPEN') return;
    this.record(true);
    const { rate, calls } = this.failureRate();
    if (calls >= this.options.volumeThreshold && rate >= this.options.failureThreshold) {
      this.open();
    }
  }

  private open(): void {
    this.openedAt = this.now();
    this.halfOpenSuccesses = 0;
    const { rate, calls } = this.failureRate();
    this.transition('OPEN');
    logger.error(
      {
        circuit: this.options.name,
        failureRate: Math.round(rate * 1_000) / 1_000,
        calls,
        resetTimeoutMs: this.options.resetTimeoutMs,
      },
      'Circuit breaker opened'
    );
  }

  private refreshState(): void {
    if (
      this.state === 'OPEN' &&
      this.openedAt !== null &&
      this.now() - this.openedAt >= this.options.resetTimeoutMs
    ) {
      this.halfOpenSuccesses = 0;
      this.halfOpenInFlight = 0;
      this.transition('HALF_OPEN');
    }
  }

  private record(failed: boolean): void {
    const now = this.now();
    this.outcomes.push({ at: now, failed });
    this.prune(now);
  }

  private prune(now: number): void {
    const oldest = now - this.options.rollingWindowMs;
    let drop = 0;
    while (drop < this.outcomes.length && this.outcomes[drop].at <= oldest) drop += 1;
    if (drop > 0) this.outcomes.splice(0, drop);
  }

  private failureRate(): { rate: number; calls: number } {
    this.prune(this.now());
    const calls = this.outcomes.length;
    if (calls === 0) return { rate: 0, calls };
    const failures = this.outcomes.filter((outcome) => outcome.failed).length;
    return { rate: failures / calls, calls };
  }

  private transition(to: CircuitState): void {
    const from = this.state;
    if (from === to) return;
    this.state = to;
    circuitStateGauge.set({ circuit: this.options.name }, STATE_VALUE[to]);
    circuitTransitions.inc({ circuit: this.options.name, from, to });
    if (to !== 'OPEN') {
      logger.info({ circuit: this.options.name, from, to }, 'Circuit breaker state changed');
    }
  }
}
