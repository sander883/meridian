/**
 * When to run a scheduled screening. Pure, no I/O. Unit-tested in test/test-screen-window.js.
 *
 * The pool discovery API counts "5m" volume/fees from the last 5-minute clock mark, not over
 * the previous 5 minutes. Cron fires exactly on those marks, when every pool shows ~0 volume
 * and gets filtered out. Longer timeframes roll and are not affected.
 */
const BUCKET_MS = 5 * 60_000;
const READY_MS = 210_000; // enough of the bucket has been counted
const LATEST_MS = 265_000; // leave time to deploy before the counters reset again

/** Milliseconds to wait before screening so the 5m counters are meaningful. */
export function screeningDelayMs({ timeframe, source }, now = Date.now()) {
  if (timeframe !== "5m" || String(source || "meteora").toLowerCase() !== "meteora") return 0;
  const elapsed = now % BUCKET_MS;
  if (elapsed < READY_MS) return READY_MS - elapsed;
  if (elapsed <= LATEST_MS) return 0;
  return BUCKET_MS - elapsed + READY_MS;
}
