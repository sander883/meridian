import assert from "node:assert/strict";
import { completeDeposits } from "../deposits.js";

const t = { amount_sol: 0.1, amount_x: 0 };
const pct = (d) => (0.1 / d.sol - 1) * 100;
// Bid-ask over 122 bins is funded as 70 + 52 bins; these are the totals with one part indexed.
for (const [sol, falsePct] of [[0.0816, 22.5], [0.01837, 444]]) {
  assert.ok(Math.abs(pct({ sol }) - falsePct) < 1);
  const d = completeDeposits({ sol, usd: sol * 100 }, t);
  assert.equal(d.incomplete, true);
  assert.ok(Math.abs(pct(d)) < 1e-9 && Math.abs(d.usd - 10) < 1e-9);
}
const same = (d, tracked) => assert.deepEqual(completeDeposits(d, tracked), { ...d, incomplete: false });
same({ sol: 0.1, usd: 10 }, t);
same({ sol: 0.0999, usd: 10 }, t);
same({ sol: 0.17, usd: 17 }, t); // after a flip re-deposit
same({ sol: 0, usd: 0 }, t); // nothing indexed yet: handled as missing deposits
same({ sol: 0.05, usd: 5 }, null);
same({ sol: 0.05, usd: 5 }, { amount_sol: 0.1, amount_x: 3 });
console.log("deposit tests passed");
