// Unit tests for the bid-ask flip decision helpers. Run: npm run test:flip
import assert from "node:assert/strict";
import { resolveFlipPlan, dropFromEntryPct, shouldFlip, flipInflation, bounceTouch, flipHoldActive, hasFlipLeft } from "../flip.js";

const cfg = { bidAskFlipEnabled: true, flipRangeDownsidePct: 70, flipTriggerDropPct: 35 };

// Plan
assert.deepEqual(resolveFlipPlan({ strategyConfig: cfg, strategy: "bid_ask" }), { triggerDropPct: 35, rangeDownsidePct: 70, atRangeBottom: false });
assert.equal(resolveFlipPlan({ strategyConfig: { ...cfg, bidAskFlipEnabled: false }, strategy: "bid_ask" }), null);
assert.equal(resolveFlipPlan({ strategyConfig: cfg, strategy: "spot" }), null);
assert.equal(resolveFlipPlan({ strategyConfig: cfg, strategy: "bid_ask", downsidePct: 30 }), null, "range must be deeper than trigger");
assert.equal(resolveFlipPlan({ strategyConfig: cfg, strategy: "bid_ask", downsidePct: 60 }).rangeDownsidePct, 60);

// Drop: 1.01^-43 = -34.8%, 1.01^-44 = -35.5%
assert.ok(dropFromEntryPct({ entryBin: 0, activeBin: -43, binStep: 100 }) > -35);
assert.ok(dropFromEntryPct({ entryBin: 0, activeBin: -44, binStep: 100 }) < -35);
assert.equal(dropFromEntryPct({ entryBin: 0, activeBin: null, binStep: 100 }), null);

// Trigger
const now = Date.now();
const pos = (flip = {}, extra = {}) => ({
  active_bin_at_deploy: -463,
  flip: { trigger_drop_pct: 35, bin_step: 100, attempts: 0, last_attempt_at: null, flipped_at: null, ...flip },
  ...extra,
});
assert.equal(shouldFlip(pos(), -463 - 43, now).flip, false);
assert.equal(shouldFlip(pos(), -463 - 44, now).flip, true);
assert.equal(shouldFlip(pos(), -463 + 50, now).flip, false, "pump must not flip");
assert.equal(shouldFlip(pos(), null, now).flip, false, "missing active bin must not flip");
assert.equal(shouldFlip({ active_bin_at_deploy: -463 }, -600, now).flip, false, "position without a plan never flips");
assert.equal(shouldFlip(pos({ flipped_at: new Date().toISOString() }), -600, now).flip, false, "flips once");
assert.equal(shouldFlip(pos({}, { closed: true }), -600, now).flip, false);
const failed = (attempts, agoMs) => pos({ attempts, last_attempt_at: new Date(now - agoMs).toISOString() });
assert.equal(shouldFlip(failed(1, 5_000), -520, now).flip, false, "backs off after a failure");
assert.equal(shouldFlip(failed(1, 16_000), -520, now).flip, true);
assert.equal(shouldFlip(failed(100, 301_000), -520, now).flip, true, "backoff is capped at 5 minutes");

// PnL basis: deposit 1 SOL, flip re-deposits 0.3
const flipped = pos({ basis: { sol: 1, usd: 200 } });
assert.ok(Math.abs(flipInflation(flipped, 1.3, "sol") - 0.3) < 1e-9);
assert.equal(flipInflation(flipped, 1, "sol"), 0);
assert.equal(flipInflation(pos(), 1.3, "sol"), 0);
assert.equal(flipInflation(pos({ basis: { sol: 1, usd: null } }), 260, "usd"), 0);

// Second flip: range -583..-463
const two = (flip = {}, extra = {}) => pos({ at_bottom: true, ...flip }, { bin_range: { min: -583, max: -463 }, ...extra });
const done = new Date(now - 60_000).toISOString();
assert.equal(shouldFlip(two(), -510, now).stage, "drop");
assert.equal(shouldFlip(two({ flipped_at: done }), -560, now).flip, false, "no flip between trigger and range bottom");
assert.equal(shouldFlip(two({ flipped_at: done }), -583, now).flip, false, "lowest bin is still in range");
assert.equal(shouldFlip(two({ flipped_at: done }), -584, now).stage, "bottom");
assert.equal(shouldFlip(two(), -600, now).stage, "bottom", "a crash straight through does one flip");
assert.equal(shouldFlip(two({ flipped_at: done, bottom_flipped_at: done }), -600, now).flip, false, "never a third flip");
assert.equal(shouldFlip(two({ flipped_at: done, at_bottom: false }), -600, now).flip, false, "opt-in only");
assert.equal(hasFlipLeft(two({ flipped_at: done })), true);
assert.equal(hasFlipLeft(pos({ flipped_at: done })), false);
assert.equal(hasFlipLeft(two({ bottom_flipped_at: done })), false);

// Exit pause
const ago = (min) => new Date(now - min * 60_000).toISOString();
assert.equal(flipHoldActive(two({ flipped_at: done }), -560, 240, now), false, "in range: normal exits");
assert.equal(flipHoldActive(two({ flipped_at: done }, { out_of_range_since: ago(40) }), -600, 240, now), true);
assert.equal(flipHoldActive(two({ flipped_at: done }, { out_of_range_since: ago(241) }), -600, 240, now), false, "never paused forever");
assert.equal(flipHoldActive(two({ bottom_flipped_at: ago(200) }), -570, 240, now), true);
assert.equal(flipHoldActive(two({ bottom_flipped_at: ago(241) }), -600, 240, now), false);
assert.equal(flipHoldActive(pos({ flipped_at: done }), -600, 240, now), false, "single-flip positions are unaffected");

// Bounce levels
const candle = (close, low, extra) => ({ candle: { close, low }, bollinger: { lower: 90 }, supertrend: { value: 80, direction: "bullish" }, ...extra });
assert.equal(bounceTouch(candle(100, 95)).touched, false);
assert.match(bounceTouch(candle(95, 89)).reason, /Bollinger/, "a wick through the band counts");
assert.match(bounceTouch(candle(95, 92, { supertrend: { value: 91.5, direction: "bullish" } })).reason, /support/);
assert.equal(bounceTouch(candle(95, 92, { supertrend: { value: 95.5, direction: "bearish" } })).touched, false, "bearish Supertrend is resistance");
assert.equal(bounceTouch(candle(100, 95, { states: { supertrendBreakUp: true } })).touched, true);
assert.equal(bounceTouch(null).available, false);
assert.equal(bounceTouch({ candle: { close: 5 } }).available, false);
assert.equal(bounceTouch({ candle: { close: "95", low: "89" }, bollinger: { lower: "90" } }).touched, true, "numeric strings");

console.log("flip tests passed");
