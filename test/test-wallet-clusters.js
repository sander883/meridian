import assert from "assert";
import { biggestHandoutGroup, holderSkipReason } from "../wallet-clusters.js";

const h = (sender, pct, extra = {}) => ({
  addr_type: 0, amount_percentage: pct / 100, buy_tx_count_cur: 0,
  token_transfer_in: { address: sender, name: null }, ...extra,
});
const limits = { maxHandoutPct: 5, minHandoutWallets: 4, maxFreshWalletPct: 10 };
const off = { maxHandoutPct: 0, minHandoutWallets: 4, maxFreshWalletPct: 0 };

// One wallet handed 6% to five wallets that never bought.
const flower = [1, 1, 1, 1, 2].map((p) => h("HUB", p));
assert.deepEqual(biggestHandoutGroup(flower), { sender: "HUB", wallets: 5, pct: 6 });
assert.match(holderSkipReason({ holders: flower, freshWalletPct: 3 }, limits), /5 wallets were sent 6\.0%/);

// Same sender, but the holders bought: a trading app moving wallets, not a handout.
const app = flower.map((x) => ({ ...x, buy_tx_count_cur: 3 }));
assert.equal(biggestHandoutGroup(app), null);
assert.equal(holderSkipReason({ holders: app, freshWalletPct: 3 }, limits), null);

// Exchange withdrawals and pools do not count.
assert.equal(biggestHandoutGroup(flower.map((x) => ({ ...x, token_transfer_in: { address: "HUB", name: "Binance" } }))), null);
assert.equal(biggestHandoutGroup(flower.map((x) => ({ ...x, addr_type: 2 }))), null);
assert.equal(biggestHandoutGroup([h("", 5), h(undefined, 5), { addr_type: 0, amount_percentage: 0.05 }]), null);

// Too few wallets or too little supply passes.
assert.equal(holderSkipReason({ holders: [h("A", 4), h("A", 4), h("A", 4)], freshWalletPct: 0 }, limits), null);
assert.equal(holderSkipReason({ holders: [1, 1, 1, 1].map((p) => h("A", p)), freshWalletPct: 0 }, limits), null);
// A big single transfer must not hide a real group behind it.
assert.match(holderSkipReason({ holders: [h("ONE", 20), ...flower], freshWalletPct: 0 }, limits), /5 wallets/);

// Fresh wallets.
assert.match(holderSkipReason({ holders: app, freshWalletPct: 10.4 }, limits), /fresh wallets hold 10\.4%/);
assert.equal(holderSkipReason({ holders: app, freshWalletPct: 10 }, limits), null);

// A check that is on refuses when its data is missing; off checks need nothing.
assert.match(holderSkipReason({ holders: app, freshWalletPct: null }, limits), /no fresh wallet data/);
assert.match(holderSkipReason({ holders: [], freshWalletPct: 1 }, limits), /no holder data/);
assert.equal(holderSkipReason({ holders: null, freshWalletPct: null }, off), null);
assert.equal(holderSkipReason({ holders: flower, freshWalletPct: 90 }, off), null);
assert.equal(holderSkipReason({ holders: null, freshWalletPct: 3 }, { ...off, maxFreshWalletPct: 10 }), null);

console.log("wallet-clusters: all tests passed");
