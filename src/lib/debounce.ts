/**
 * A trailing-edge debouncer: each `schedule` replaces the pending call, which
 * runs `ms` after the last one. `cancel` drops a pending call.
 *
 * With `maxWait`, a steady stream of `schedule` calls can no longer postpone
 * the call forever: it runs at most `maxWait` ms after the first `schedule`
 * of the pending burst (and still `ms` after the last one when things go
 * quiet sooner).
 */
export interface Debouncer {
  schedule(fn: () => unknown): void;
  cancel(): void;
}

export interface DebouncerOptions {
  /** Upper bound, in ms, between the first `schedule` of a burst and the call. */
  maxWait?: number;
}

export function createDebouncer(ms: number, opts: DebouncerOptions = {}): Debouncer {
  const { maxWait } = opts;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // When the pending burst started; undefined while nothing is pending.
  let burstStartedAt: number | undefined;
  return {
    schedule(fn) {
      clearTimeout(timer);
      const now = Date.now();
      burstStartedAt ??= now;
      const delay = maxWait === undefined ? ms : Math.max(0, Math.min(ms, burstStartedAt + maxWait - now));
      timer = setTimeout(() => {
        timer = undefined;
        burstStartedAt = undefined;
        fn();
      }, delay);
    },
    cancel() {
      clearTimeout(timer);
      timer = undefined;
      burstStartedAt = undefined;
    },
  };
}
