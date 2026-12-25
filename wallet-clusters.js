/**
 * Holder checks from GMGN data: tokens handed out from one wallet to many
 * ("flower" on a bubble map) and supply held by fresh wallets. Pure, no I/O.
 * Unit-tested in test/test-wallet-clusters.js.
 */

/**
 * Biggest group (by supply) of holders that got the token from the same wallet and
 * never bought it. Holders that also bought are left out: trading apps move tokens
 * between a user's own wallets, so on good tokens dozens of real buyers share one
 * sender. Pools (addr_type) and named senders (exchanges) are left out too.
 * @returns {{ sender, wallets, pct } | null} pct is 0-100 of supply
 */
export function biggestHandoutGroup(holders, minWallets = 1) {
  const groups = new Map();
  for (const h of holders) {
    if (Number(h.addr_type ?? 0) !== 0 || Number(h.buy_tx_count_cur ?? 0) > 0) continue;
    const { address: sender, name } = h.token_transfer_in ?? {};
    const pct = Number(h.amount_percentage) * 100;
    if (!sender || name || !(pct > 0)) continue;
    const group = groups.get(sender) ?? { sender, wallets: 0, pct: 0 };
    group.wallets += 1;
    group.pct += pct;
    groups.set(sender, group);
  }
  return [...groups.values()]
    .filter((g) => g.wallets >= minWallets)
    .sort((a, b) => b.pct - a.pct)[0] ?? null;
}

/**
 * Why a token should be refused, or null. A limit of 0 turns that check off.
 * Missing data refuses: a check that is on must not pass silently.
 * @param holders        GMGN token_top_holders list
 * @param freshWalletPct 0-100 of supply held by fresh wallets, null when unknown
 */
export function holderSkipReason({ holders, freshWalletPct }, { maxHandoutPct, minHandoutWallets, maxFreshWalletPct }) {
  if (maxFreshWalletPct > 0) {
    if (!Number.isFinite(freshWalletPct)) return "GMGN has no fresh wallet data";
    if (freshWalletPct > maxFreshWalletPct) {
      return `fresh wallets hold ${freshWalletPct.toFixed(1)}%, above maximum ${maxFreshWalletPct}%`;
    }
  }
  if (maxHandoutPct > 0) {
    if (!holders?.length) return "GMGN has no holder data";
    const group = biggestHandoutGroup(holders, minHandoutWallets);
    if (group && group.pct > maxHandoutPct) {
      return `${group.wallets} wallets were sent ${group.pct.toFixed(1)}% by one wallet (${group.sender.slice(0, 6)}) without buying, above maximum ${maxHandoutPct}%`;
    }
  }
  return null;
}
