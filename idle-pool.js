/**
 * Dead-pool rules — pure decision helpers (unit-tested in test/test-idle-pool.js).
 *
 * A single-side SOL bid_ask has almost no liquidity near its entry price, so it earns
 * nothing while a quiet pool sits still, and it blocks a position slot.
 */

// Up to this drop from entry only a few percent of the SOL has become tokens. Deeper
// positions are left to the flip and stop loss.
const MAX_DROP_PCT = 20;

/** Is this position old enough, and still mostly unused, so pool activity should be checked? */
export function idleCheckDue({ settings, ageMinutes, dropPct, flipped }) {
  const wait = Number(settings?.idleExitMinutes);
  if (!(wait > 0) || flipped) return false;
  if (!Number.isFinite(dropPct) || dropPct < -MAX_DROP_PCT) return false;
  return Number(ageMinutes) >= wait;
}

/** Unknown volume never closes a position. */
export function isPoolIdle(volume1h, settings) {
  return volume1h != null && Number.isFinite(Number(volume1h)) && Number(volume1h) < Number(settings.idleExitMinVolume1h);
}
