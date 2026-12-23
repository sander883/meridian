// Unit tests for the bid-ask flip decision helpers. Run: npm run test:flip
import assert from "node:assert/strict";
import { resolveFlipPlan, dropFromEntryPct, shouldFlip, flipInflation } from "../flip.js";

const cfg = { bidAskFlipEnabled: true, flipRangeDownsidePct: 70, flipTriggerDropPct: 35 };

// Plan
assert.deepEqual(resolveFlipPlan({ strategyConfig: cfg, strategy: "bid_ask" }), { triggerDropPct: 35, rangeDownsidePct: 70 });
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

console.log("flip tests passed");
