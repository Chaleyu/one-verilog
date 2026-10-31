import { ToolRunError } from "../core/ToolRunner";

interface GateWaiter {
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  readonly signal?: AbortSignal;
  onAbort?: () => void;
}

const MAX_CONCURRENT_FORMATS = 2;

/**
 * Bounds short-lived formatting work. A waiter inherits the released slot
 * directly, and its timeout includes the time spent queued.
 */
export class FormatTaskGate {
  private active = 0;
  private readonly waiters: GateWaiter[] = [];

  public async run<T>(
    signal: AbortSignal | undefined,
    timeoutMs: number,
    task: (operationSignal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    let acquired = false;
    let timedOut = false;
    const onAbort = (): void => controller.abort();
    if (signal !== undefined) {
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        controller.abort();
      }
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref();

    try {
      await this.acquire(controller.signal);
      acquired = true;
      if (controller.signal.aborted) {
        throw new ToolRunError(
          timedOut ? "timeout" : "aborted",
          timedOut
            ? `Formatting exceeded ${String(timeoutMs)} ms including queue time.`
            : "Formatting was cancelled.",
        );
      }
      return await task(controller.signal);
    } catch (error) {
      if (
        timedOut
        && (!(error instanceof ToolRunError) || error.code !== "timeout")
      ) {
        throw new ToolRunError(
          "timeout",
          `Formatting exceeded ${String(timeoutMs)} ms including queue time.`,
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (signal !== undefined) {
        signal.removeEventListener("abort", onAbort);
      }
      if (acquired) {
        this.release();
      }
    }
  }

  private async acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      throw new ToolRunError("aborted", "Formatting was cancelled.");
    }
    if (this.active < MAX_CONCURRENT_FORMATS) {
      this.active += 1;
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const waiter: GateWaiter = { resolve, reject, signal };
      this.waiters.push(waiter);
      const onAbort = (): void => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) {
          this.waiters.splice(index, 1);
        }
        reject(new ToolRunError("aborted", "Formatting was cancelled."));
      };
      waiter.onAbort = onAbort;
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private release(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (next === undefined) {
        break;
      }
      if (next.signal !== undefined && next.onAbort !== undefined) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      if (next.signal?.aborted) {
        next.reject(new ToolRunError("aborted", "Formatting was cancelled."));
        continue;
      }
      // Keep the slot counted while transferring it directly to this waiter.
      next.resolve();
      return;
    }
    this.active -= 1;
  }
}
