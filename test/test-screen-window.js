import assert from "node:assert/strict";
import { screeningDelayMs } from "../screen-window.js";

const at = (min, sec) => Date.UTC(2026, 0, 1, 10, min, sec);
const s = { timeframe: "5m", source: "meteora" };
assert.equal(screeningDelayMs(s, at(0, 0)), 210_000, "cron mark waits for the bucket to fill");
assert.equal(screeningDelayMs(s, at(25, 30)), 180_000);
assert.equal(screeningDelayMs(s, at(3, 30)), 0);
assert.equal(screeningDelayMs(s, at(4, 25)), 0);
assert.equal(screeningDelayMs(s, at(4, 40)), 230_000, "too close to the reset: use the next bucket");
for (let t = at(0, 0); t < at(10, 0); t += 1000) assert.equal(screeningDelayMs(s, t + screeningDelayMs(s, t)), 0);
assert.equal(screeningDelayMs({ ...s, timeframe: "30m" }, at(0, 0)), 0);
assert.equal(screeningDelayMs({ ...s, source: "gmgn" }, at(0, 0)), 0);
console.log("screen window tests passed");
