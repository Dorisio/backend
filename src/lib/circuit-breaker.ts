export type CircuitBreakerState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerOptions {
  failureThreshold: number;
  resetTimeoutMs: number;
  successThreshold?: number;
  timeoutMs?: number;
  now?: () => number;
}

export interface CircuitBreakerExecuteOptions {
  shouldRecordFailure?: (error: unknown) => boolean;
}

export class CircuitBreakerOpenError extends Error {
  constructor(public readonly nameOfBreaker: string) {
    super(`Circuit breaker "${nameOfBreaker}" is open`);
    this.name = 'CircuitBreakerOpenError';
  }
}

export class CircuitBreaker {
  private state: CircuitBreakerState = 'closed';
  private failures = 0;
  private successes = 0;
  private openedAt = 0;
  private trialInFlight = false;
  private readonly successThreshold: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(
    private readonly name: string,
    private readonly options: CircuitBreakerOptions
  ) {
    if (options.failureThreshold < 1) {
      throw new Error('Circuit breaker failureThreshold must be at least 1');
    }
    if (options.resetTimeoutMs < 1) {
      throw new Error('Circuit breaker resetTimeoutMs must be at least 1');
    }
    this.successThreshold = options.successThreshold ?? 2;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  get currentState(): CircuitBreakerState {
    if (this.state === 'open' && this.now() - this.openedAt >= this.options.resetTimeoutMs) {
      this.state = 'half-open';
      this.successes = 0;
    }
    return this.state;
  }

  async execute<T>(
    operation: () => Promise<T>,
    executeOptions: CircuitBreakerExecuteOptions = {}
  ): Promise<T> {
    const state = this.currentState;
    if (state === 'open') {
      throw new CircuitBreakerOpenError(this.name);
    }
    if (state === 'half-open' && this.trialInFlight) {
      throw new CircuitBreakerOpenError(this.name);
    }

    if (state === 'half-open') this.trialInFlight = true;

    try {
      const result = await this.withTimeout(operation());
      if (state === 'half-open') {
        this.successes++;
        if (this.successes >= this.successThreshold) {
          this.close();
        }
      }
      return result;
    } catch (error) {
      if (executeOptions.shouldRecordFailure?.(error) === false) {
        throw error;
      }
      if (state === 'half-open') {
        this.open();
      } else {
        this.failures++;
        if (this.failures >= this.options.failureThreshold) {
          this.open();
        }
      }
      throw error;
    } finally {
      if (state === 'half-open') this.trialInFlight = false;
    }
  }

  private async withTimeout<T>(operation: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Circuit breaker "${this.name}" timed out`)),
            this.timeoutMs
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private open(): void {
    this.state = 'open';
    this.openedAt = this.now();
    this.successes = 0;
  }

  private close(): void {
    this.state = 'closed';
    this.failures = 0;
    this.successes = 0;
    this.openedAt = 0;
  }
}
