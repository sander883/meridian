// Unit tests for LLM-free pool selection. Run: npm run test:score
import assert from "node:assert/strict";
import { rankByScore, deployFirstAllowed } from "../score-picker.js";

const mk = (name, score, flag = null) => ({ pool: { name }, score, flag });
const opts = { scoreOf: (e) => e.score, skipReasonOf: (e) => e.flag, minScore: 50 };
const names = (list) => list.map((x) => x.entry.pool.name);

const { eligible, rejected } = rankByScore(
  [mk("low", 49.9), mk("mid", 60), mk("wash", 95, "wash trading was flagged"), mk("top", 80), mk("edge", 50), mk("nan", NaN)], opts);
assert.deepEqual(names(eligible), ["top", "mid", "edge"]);
assert.deepEqual(names(rejected), ["wash", "low", "nan"]);
assert.match(rejected[1].reason, /49\.9 below minimum 50/);

const run = async (results) => {
  const calls = [];
  const out = await deployFirstAllowed(eligible, async (e) => { calls.push(e.pool.name); return results[e.pool.name]; });
  return { out, calls };
};
let r = await run({ top: { success: true } });
assert.deepEqual(r.calls, ["top"], "one deploy per cycle");
r = await run({ top: { blocked: true, reason: "x" }, mid: { success: true } });
assert.equal(r.out.pick.entry.pool.name, "mid");
assert.equal(r.out.blocked[0].reason, "x");
r = await run({ top: { error: "tx timeout" }, mid: { success: true } });
assert.deepEqual(r.calls, ["top"], "never try another pool after a failed transaction");
assert.equal(r.out.error, "tx timeout");
r = await run({ top: { blocked: true }, mid: { blocked: true }, edge: { blocked: true } });
assert.equal(r.out.pick, null);
assert.equal((await deployFirstAllowed([], async () => assert.fail())).pick, null);
console.log("score picker tests passed");
