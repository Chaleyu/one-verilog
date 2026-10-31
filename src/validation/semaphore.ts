interface Waiter {
  readonly resolve: (release: () => void) => void;
  readonly reject: (error: Error) => void;
  readonly signal?: AbortSignal;
  readonly abortListener?: () => void;
}

export class AbortError extends Error {
  public override readonly name = "AbortError";
}

export class Semaphore {
  private active = 0;
  private readonly waiters: Waiter[] = [];

  public constructor(private readonly maximum: number) {
    if (!Number.isSafeInteger(maximum) || maximum <= 0) {
      throw new RangeError("Semaphore maximum must be a positive safe integer.");
    }
  }

  public acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(new AbortError("Validation queue was cancelled."));
    }
    if (this.active < this.maximum) {
      this.active += 1;
      return Promise.resolve(this.releaser());
    }
    return new Promise<() => void>((resolve, reject) => {
      let waiter: Waiter;
      const abortListener = signal === undefined
        ? undefined
        : () => {
            const index = this.waiters.indexOf(waiter);
            if (index >= 0) this.waiters.splice(index, 1);
            reject(new AbortError("Validation queue was cancelled."));
          };
      waiter = { resolve, reject, signal, abortListener };
      signal?.addEventListener("abort", () => abortListener?.(), {
        once: true,
      });
      this.waiters.push(waiter);
    });
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this.startNext();
    };
  }

  private startNext(): void {
    while (this.active < this.maximum && this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      if (waiter.signal?.aborted) {
        waiter.reject(new AbortError("Validation queue was cancelled."));
        continue;
      }
      if (waiter.abortListener && waiter.signal) {
        waiter.signal.removeEventListener("abort", waiter.abortListener);
      }
      this.active += 1;
      waiter.resolve(this.releaser());
    }
  }
}
