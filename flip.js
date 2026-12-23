/**
 * Bid-ask flip — pure decision helpers (no I/O, unit-tested in test/test-flip.js).
 *
 * A flip-enabled position opens as single-side SOL bid_ask covering
 * `flipRangeDownsidePct` below entry. Once price has dropped `flipTriggerDropPct`
 * from entry, the tokens bought so far are re-placed as bid_ask ABOVE the active
 * bin (heaviest at the top). The unused SOL below price is left untouched.
 *
 * With `flipAtRangeBottom` a second flip runs once price falls out of the bottom of
 * the range: by then all SOL has become tokens, which are re-placed across the whole range.
 * With `flipIndicatorEnabled` a due flip waits for price to touch a bounce level
 * (lower Bollinger band or Supertrend support), up to `flipIndicatorMaxWaitMin`.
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
  return { triggerDropPct, rangeDownsidePct, atRangeBottom: !!strategyConfig.flipAtRangeBottom };
}

/** Price change from entry in percent (negative = drop), derived from bin ids only. */
export function dropFromEntryPct({ entryBin, activeBin, binStep }) {
  if (![entryBin, activeBin, binStep].every((n) => Number.isFinite(n)) || binStep <= 0) return null;
  return ((1 + binStep / 10_000) ** (activeBin - entryBin) - 1) * 100;
}

/** True when price is under the lowest bin of the position (everything is tokens). */
export function isBelowRange(tracked, activeBin) {
  const min = tracked?.bin_range?.min;
  return Number.isFinite(min) && Number.isFinite(activeBin) && activeBin < min;
}

/** Which flip is still open at this price: "drop", "bottom" or null. */
export function pendingFlipStage(tracked, activeBin) {
  const flip = tracked?.flip;
  if (!flip || tracked.closed || flip.bottom_flipped_at) return null;
  if (flip.at_bottom && isBelowRange(tracked, activeBin)) return "bottom";
  return flip.flipped_at ? null : "drop";
}

/** True while a position may still need a flip, whatever the current price. */
export function hasFlipLeft(tracked) {
  const flip = tracked?.flip;
  if (!flip || tracked.closed || flip.bottom_flipped_at) return false;
  return !flip.flipped_at || !!flip.at_bottom;
}

/** Decide whether a tracked position should flip right now. */
export function shouldFlip(tracked, activeBin, now = Date.now()) {
  const flip = tracked?.flip;
  const stage = pendingFlipStage(tracked, activeBin);
  if (!stage) return { flip: false };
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
  return { flip: true, dropPct, stage };
}

/**
 * Did price touch a level it tends to bounce from? Takes the `latest` block of the chart
 * indicators payload. Supertrend only counts as support while bullish (line under price)
 * or when it just turned bullish: a bearish Supertrend is above price, i.e. resistance.
 */
export function bounceTouch(latest, tolerancePct = 1) {
  const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) || Number(v) <= 0 ? null : Number(v));
  const close = num(latest?.candle?.close);
  if (close == null) return { available: false, touched: false, reason: "no candle data" };
  const low = Math.min(close, num(latest?.candle?.low) ?? close);
  const lowerBand = num(latest?.bollinger?.lower);
  const supertrend = num(latest?.supertrend?.value);
  if (lowerBand == null && supertrend == null) return { available: false, touched: false, reason: "no BB/Supertrend data" };

  if (lowerBand != null && low <= lowerBand) return { available: true, touched: true, reason: "touched lower Bollinger band" };
  if (latest?.states?.supertrendBreakUp) return { available: true, touched: true, reason: "Supertrend turned bullish" };
  const bullish = String(latest?.supertrend?.direction || "").toLowerCase() === "bullish";
  if (bullish && supertrend != null && low <= supertrend * (1 + tolerancePct / 100)) {
    return { available: true, touched: true, reason: "touched Supertrend support" };
  }
  return { available: true, touched: false, reason: "no BB/Supertrend touch yet" };
}

/**
 * Should the out-of-range and low-yield exits be paused? A two-flip position under its range
 * earns nothing by design while it waits for the second flip and then for the rebound.
 * Stop loss, take profit and trailing exits are never paused.
 */
export function flipHoldActive(tracked, activeBin, holdMinutes, now = Date.now()) {
  const flip = tracked?.flip;
  if (!flip?.at_bottom || tracked.closed || !(holdMinutes > 0)) return false;
  const within = (iso) => now - new Date(iso).getTime() < holdMinutes * 60_000;
  if (flip.bottom_flipped_at) return within(flip.bottom_flipped_at);
  if (!isBelowRange(tracked, activeBin)) return false;
  return !tracked.out_of_range_since || within(tracked.out_of_range_since);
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
