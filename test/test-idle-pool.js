import assert from "node:assert/strict";
import { idleCheckDue, isPoolIdle } from "../idle-pool.js";

const settings = { idleExitMinutes: 60, idleExitMinVolume1h: 2000 };
const base = { settings, ageMinutes: 60, dropPct: 0, flipped: false };
assert.equal(idleCheckDue(base), true);
assert.equal(idleCheckDue({ ...base, dropPct: 12 }), true, "price above entry: SOL is unused");
assert.equal(idleCheckDue({ ...base, ageMinutes: 59 }), false);
assert.equal(idleCheckDue({ ...base, ageMinutes: null }), false);
assert.equal(idleCheckDue({ ...base, dropPct: -21 }), false, "holds tokens: leave it to the flip");
assert.equal(idleCheckDue({ ...base, dropPct: null }), false);
assert.equal(idleCheckDue({ ...base, flipped: true }), false);
assert.equal(idleCheckDue({ ...base, settings: { idleExitMinutes: 0 } }), false, "off by default");
assert.equal(isPoolIdle(1156, settings), true);
assert.equal(isPoolIdle(0, settings), true);
assert.equal(isPoolIdle(2000, settings), false);
for (const v of [null, undefined, NaN]) assert.equal(isPoolIdle(v, settings), false, "unknown volume");
console.log("idle pool tests passed");
