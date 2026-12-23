/**
 * Bid-ask flip — pure decision helpers (no I/O, unit-tested in test/test-flip.js).
 *
 * A flip-enabled position opens as single-side SOL bid_ask covering
 * `flipRangeDownsidePct` below entry. Once price has dropped `flipTriggerDropPct`
 * from entry, the tokens bought so far are re-placed as bid_ask ABOVE the active
 * bin (heaviest at the top). The unused SOL below price is left untouched.
 * The on-chain part lives in tools/dlmm.js → flipPosition().
 */

const RETRY_BASE_MS = 15_000;
const RETRY_MAX_MS = 5 * 60_000;

/** Flip settings to attach to a new deploy, or null when the deploy should not flip. */
export function resolveFlipPlan({ strategyConfig, strategy, downsidePct = null }) {
  if (!strategyConfig?.bidAskFlipEnabled || strategy !== "bid_ask") return null;
  const triggerDropPct = Number(strategyConfig.flipTriggerDropPct);
  const rangeDownsidePct = Number(downsidePct ?? strategyConfig.flipRangeDownsidePct);
  if (!(triggerDropPct > 0) || !(rangeDownsidePct > triggerDropPct) || !(rangeDownsidePct < 100)) return null;
  return { triggerDropPct, rangeDownsidePct };
}

/** Price change from entry in percent (negative = drop), derived from bin ids only. */
export function dropFromEntryPct({ entryBin, activeBin, binStep }) {
  if (![entryBin, activeBin, binStep].every((n) => Number.isFinite(n)) || binStep <= 0) return null;
  return ((1 + binStep / 10_000) ** (activeBin - entryBin) - 1) * 100;
}

/** Decide whether a tracked position should flip right now. */
export function shouldFlip(tracked, activeBin, now = Date.now()) {
  const flip = tracked?.flip;
  if (!flip || tracked.closed || flip.flipped_at) return { flip: false };
  const dropPct = dropFromEntryPct({
    entryBin: tracked.active_bin_at_deploy,
    activeBin,
    binStep: flip.bin_step,
  });
  if (dropPct == null || dropPct > -flip.trigger_drop_pct) return { flip: false, dropPct };
  if (flip.attempts > 0 && flip.last_attempt_at) {
    const wait = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * flip.attempts);
    if (now - new Date(flip.last_attempt_at).getTime() < wait) return { flip: false, dropPct, waiting: true };
  }
  return { flip: true, dropPct };
}

/**
 * Amount that flipping added to Meteora's all-time deposit AND withdrawal totals.
 * Subtract it from both, otherwise PnL % is diluted and stop loss fires late.
 */
export function flipInflation(tracked, reportedDeposits, unit) {
  const basis = Number(tracked?.flip?.basis?.[unit]);
  const deposits = Number(reportedDeposits);
  if (!(basis > 0) || !(deposits > basis)) return 0;
  return deposits - basis;
}
