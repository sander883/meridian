/**
 * Wide ranges are funded in several transactions. Until Meteora's API has indexed all of
 * them, its deposit total is too low and a fresh position looks like +22% or +444% profit.
 * For single-side SOL positions we know the real deposit, so use that instead.
 * Unit-tested in test/test-deposits.js.
 */
export function completeDeposits({ sol, usd }, tracked) {
  const expected = Number(tracked?.amount_sol);
  const known = expected > 0 && !(Number(tracked.amount_x) > 0);
  if (!known || !(sol > 0) || sol >= expected * 0.97) return { sol, usd, incomplete: false };
  return { sol: expected, usd: (usd * expected) / sol, incomplete: true };
}
