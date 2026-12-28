import { Connection, PublicKey } from "@solana/web3.js";
import { config } from "../config.js";
import { log } from "../logger.js";
import { createFailoverConnection } from "../rpc.js";
import {
  getTrackedPosition,
  getTrackedPositions,
  markOutOfRange,
  markInRange,
  minutesOutOfRange,
} from "../state.js";
import { flipInflation } from "../flip.js";
import { completeDeposits } from "../deposits.js";

// ─── Public-infra PnL engine ───────────────────────────────────
// Live position value (current liquidity + claimable fees) is read ON-CHAIN
// via the Meteora DLMM SDK on a public RPC (pump.helius). Deposit history
// (cost basis, withdrawals, claimed fees) comes ONLY from the Meteora /pnl
// API — its precomputed live pnl/balances are intentionally ignored. Token
// USD prices come from Jupiter. No LPAgent / agentmeridian dependency, so the
// poller can run aggressively on fully public resources.

const JUP_SEARCH = "https://datapi.jup.ag/v1/assets/search";
const METEORA_PNL = "https://dlmm.datapi.meteora.ag/positions";

// Lazy SDK load — mirrors tools/dlmm.js (CJS dir-imports break in ESM at import time).
let _DLMM = null;
async function loadDlmmSdk() {
  if (!_DLMM) {
    const mod = await import("@meteora-ag/dlmm");
    _DLMM = mod.default;
  }
  return _DLMM;
}

let _pnlConnection = null;
export function getPnlConnection() {
  if (!_pnlConnection) {
    _pnlConnection = createFailoverConnection(config.pnl.rpcUrl);
  }
  return _pnlConnection;
}

function safeNum(value) {
  const n = parseFloat(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}
function maybeNum(value) {
  if (value == null || value === "") return null;
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : null;
}
function round(value, decimals = 4) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}
function unique(arr) {
  return [...new Set(arr.filter(Boolean))];
}

// ─── Meteora /pnl per pool (deposit history) ────────────────────
// Exported because tools/dlmm.js (getPositionPnl + the Meteora fallback path)
// also reads it.
export async function fetchDlmmPnlForPool(poolAddress, walletAddress) {
  const url = `${METEORA_PNL}/${poolAddress}/pnl?user=${walletAddress}&status=open&pageSize=100&page=1`;
  try {
    const res = await fetch(url);
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      log("pnl_api", `HTTP ${res.status} for pool ${poolAddress.slice(0, 8)}: ${body.slice(0, 120)}`);
      return {};
    }
    const data = await res.json();
    const positions = data.positions || data.data || [];
    const byAddress = {};
    for (const p of positions) {
      const addr = p.positionAddress || p.address || p.position;
      if (addr) byAddress[addr] = p;
    }
    return byAddress;
  } catch (e) {
    log("pnl_api", `Fetch error for pool ${poolAddress.slice(0, 8)}: ${e.message}`);
    return {};
  }
}

// ─── Jupiter prices (never cached) ──────────────────────────────
async function getJupiterPrices(mints) {
  const list = unique(mints.map((m) => String(m).trim()));
  if (!list.length) return {};
  try {
    const res = await fetch(`${JUP_SEARCH}?query=${list.join(",")}`, { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`Jupiter ${res.status}`);
    const assets = await res.json();
    const out = {};
    for (const a of assets) out[a.id] = maybeNum(a.usdPrice);
    return out;
  } catch (e) {
    log("pnl_price", `Jupiter price fetch failed: ${e.message}`);
    return {};
  }
}

// ─── Deposit-history cache (sig-invalidated + TTL) ──────────────
// Deposits/withdrawals/claimed fees change only on a position tx; feePerTvl24h
// is a slow 24h pool stat. Cache per pool, refetch when any position's latest
// signature changes or the TTL lapses.
const _meteoraCache = new Map(); // pool -> { at, byPosition, sigByPosition }

// The latest signature is only a backstop: every deposit, withdrawal or claim
// already changes the position's on-chain stamp, which each poll reads anyway.
const SIG_CHECK_MS = 120_000;
const _sigCache = new Map(); // position -> { at, sig }
async function getLatestSig(conn, addr) {
  const cached = _sigCache.get(addr);
  if (cached && Date.now() - cached.at < SIG_CHECK_MS) return cached.sig;
  try {
    const sigs = await conn.getSignaturesForAddress(new PublicKey(addr), { limit: 1 });
    const sig = sigs?.[0]?.signature ?? null;
    _sigCache.set(addr, { at: Date.now(), sig });
    return sig;
  } catch {
    return cached?.sig ?? null;
  }
}

// ─── Settling window ────────────────────────────────────────────
// Any transaction on a position (a flip, or the owner adding/withdrawing by hand)
// reaches Meteora's deposit and withdrawal totals one record at a time. Between
// records PnL is wrong: a withdrawal without its re-deposit reads as a big profit.
// So after a position's on-chain stamp or its recorded totals change, its PnL is
// flagged suspicious for a while and the totals are refetched often.
const SETTLING_REFETCH_MS = 10_000;
const _lastStamp = new Map();   // position -> on-chain stamp
const _lastTotals = new Map();  // position -> "deposits|withdrawals"
const _changedAt = new Map();   // position -> ms

function settleMs() {
  return Math.max(0, Number(config.pnl.settleSec ?? 180)) * 1000;
}
function noteChange(map, position, value, what) {
  if (value == null) return;
  const prev = map.get(position);
  map.set(position, value);
  if (prev != null && prev !== value) {
    if (!isSettling(position)) log("pnl_warn", `${position.slice(0, 8)} ${what} changed — PnL exits paused for ${settleMs() / 1000}s while Meteora's records settle`);
    _changedAt.set(position, Date.now());
  }
}
export function isSettling(position) {
  const at = _changedAt.get(position);
  return at != null && Date.now() - at < settleMs();
}

async function getMeteoraData(conn, walletAddress, flat) {
  const ttlMs = Math.max(0, Number(config.pnl.depositCacheTtlSec ?? 300)) * 1000;
  const positionsByPool = new Map();
  const stampOf = {};
  for (const f of flat) {
    if (!positionsByPool.has(f.pool)) positionsByPool.set(f.pool, []);
    positionsByPool.get(f.pool).push(f.position);
    stampOf[f.position] = f.stamp ?? null;
    noteChange(_lastStamp, f.position, f.stamp ?? null, "position");
  }

  const byPosition = {};
  await Promise.all([...positionsByPool.entries()].map(async ([pool, positionAddrs]) => {
    const cached = _meteoraCache.get(pool);
    const sigByPosition = {};
    await Promise.all(positionAddrs.map(async (addr) => {
      sigByPosition[addr] = `${stampOf[addr]}|${await getLatestSig(conn, addr)}`;
    }));

    const poolTtlMs = positionAddrs.some(isSettling) ? Math.min(ttlMs, SETTLING_REFETCH_MS) : ttlMs;
    const ageOk = cached && Date.now() - cached.at < poolTtlMs;
    const sigsMatch = cached && positionAddrs.every((a) => cached.sigByPosition?.[a] === sigByPosition[a]);

    let data;
    if (ageOk && sigsMatch) {
      data = cached.byPosition;
    } else {
      data = await fetchDlmmPnlForPool(pool, walletAddress);
      _meteoraCache.set(pool, { at: Date.now(), byPosition: data, sigByPosition });
      for (const addr of positionAddrs) {
        const m = data[addr];
        if (m) noteChange(_lastTotals, addr, `${m.allTimeDeposits?.total?.sol}|${m.allTimeWithdrawals?.total?.sol}`, "deposit/withdrawal record");
      }
    }
    for (const addr of positionAddrs) byPosition[addr] = data[addr] || null;
  }));

  return byPosition;
}

function mapEntries(map) {
  return map instanceof Map ? [...map.entries()] : Object.entries(map || {});
}

// ─── Build the shaped position object (matches getMyPositions output) ──
export function buildPosition(f, prices, solUsd, meteora, solMode) {
  const priceX = f.baseMint ? (prices[f.baseMint] ?? 0) : 0;

  const xHuman = safeNum(f.xRaw) / 10 ** f.decX;
  const yHuman = safeNum(f.yRaw) / 10 ** f.decY;
  const balancesUsd = xHuman * priceX + yHuman * (solUsd ?? 0);
  const balancesSol = solUsd ? balancesUsd / solUsd : yHuman;

  const feeXHuman = safeNum(f.feeXRaw) / 10 ** f.decX;
  const feeYHuman = safeNum(f.feeYRaw) / 10 ** f.decY;
  const claimableUsd = feeXHuman * priceX + feeYHuman * (solUsd ?? 0);
  const claimableSol = solUsd ? claimableUsd / solUsd : feeYHuman;

  const tracked = getTrackedPosition(f.position);
  const { sol: depositsSol, usd: depositsUsd } = completeDeposits({
    sol: safeNum(meteora?.allTimeDeposits?.total?.sol),
    usd: safeNum(meteora?.allTimeDeposits?.total?.usd),
  }, tracked);
  const withdrawUsd = safeNum(meteora?.allTimeWithdrawals?.total?.usd);
  const withdrawSol = safeNum(meteora?.allTimeWithdrawals?.total?.sol);
  const claimedUsd = safeNum(meteora?.allTimeFees?.total?.usd);
  const claimedSol = safeNum(meteora?.allTimeFees?.total?.sol);

  const pnlUsd = balancesUsd + withdrawUsd + claimableUsd + claimedUsd - depositsUsd;
  const pnlSol = balancesSol + withdrawSol + claimableSol + claimedSol - depositsSol;
  // A bid-ask flip re-deposits withdrawn tokens; keep PnL % relative to the original capital.
  const basisUsd = depositsUsd - flipInflation(tracked, depositsUsd, "usd");
  const basisSol = depositsSol - flipInflation(tracked, depositsSol, "sol");
  const pctUsd = basisUsd > 0 ? (pnlUsd / basisUsd) * 100 : 0;
  const pctSol = basisSol > 0 ? (pnlSol / basisSol) * 100 : 0;

  const ourPct = solMode ? pctSol : pctUsd;

  // pnl_pct_diff is the gap vs Meteora's precomputed pct — kept ONLY as a logged
  // diagnostic. It is NOT used to gate exits: Meteora's pct comes from the
  // deposit cache (stale up to depositCacheTtlSec) while ourPct is fresh every
  // poll, so on a fast move the gap inflates and would falsely suppress
  // STOP_LOSS / TRAILING_TP exactly when they matter.
  const reportedPct = solMode ? maybeNum(meteora?.pnlSolPctChange) : maybeNum(meteora?.pnlPctChange);
  const pnlPctDiff = reportedPct != null ? Math.abs(ourPct - reportedPct) : null;

  // On-chain amounts are authoritative; a tick is "suspicious" (don't act on it)
  // only when we couldn't price it. Guards against:
  //  - Jupiter outage → solUsd/priceX missing → balances collapse → false STOP_LOSS
  //  - missing Meteora deposits → 0 cost basis → garbage pnl / inflated value
  const holdsTokenX = xHuman > 0 || feeXHuman > 0;
  const priceMissing = !(solUsd > 0) || (holdsTokenX && !!f.baseMint && !(priceX > 0));
  const depositsMissing = (solMode ? depositsSol : depositsUsd) <= 0;
  const settling = isSettling(f.position);
  const pnlPctSuspicious = priceMissing || depositsMissing || settling;
  if (priceMissing || depositsMissing) {
    log("pnl_warn", `${f.position.slice(0, 8)} suspicious tick — priceMissing=${priceMissing} depositsMissing=${depositsMissing} (solUsd=${solUsd}, priceX=${priceX})`);
  }

  const inRange = f.active != null && f.lower != null && f.upper != null
    ? f.active >= f.lower && f.active <= f.upper
    : (meteora ? !meteora.isOutOfRange : true);

  if (inRange) markInRange(f.position);
  else markOutOfRange(f.position);

  const ageFromState = tracked?.deployed_at
    ? Math.floor((Date.now() - new Date(tracked.deployed_at).getTime()) / 60000)
    : null;
  const ageMinutes = meteora?.createdAt ? Math.floor((Date.now() - meteora.createdAt * 1000) / 60000) : ageFromState;

  return {
    position:           f.position,
    pool:               f.pool,
    pair:               tracked?.pool_name || (meteora ? `${meteora.tokenX ?? "?"}/${meteora.tokenY ?? "SOL"}` : "?/SOL"),
    base_mint:          f.baseMint,
    lower_bin:          f.lower ?? tracked?.bin_range?.min ?? null,
    upper_bin:          f.upper ?? tracked?.bin_range?.max ?? null,
    active_bin:         f.active ?? tracked?.bin_range?.active ?? null,
    in_range:           inRange,
    unclaimed_fees_usd: round(solMode ? claimableSol : claimableUsd),
    unclaimed_fees_true_usd: round(claimableUsd),
    total_value_usd:    round(solMode ? balancesSol : balancesUsd),
    total_value_true_usd: round(balancesUsd),
    collected_fees_usd: round(solMode ? claimedSol : claimedUsd),
    collected_fees_true_usd: round(claimedUsd),
    pnl_usd:            round(solMode ? pnlSol : pnlUsd),
    pnl_true_usd:       round(pnlUsd),
    pnl_pct:            round(ourPct, 2),
    pnl_pct_derived:    round(ourPct, 2),
    pnl_pct_diff:       pnlPctDiff != null ? round(pnlPctDiff, 2) : null,
    pnl_pct_suspicious: !!pnlPctSuspicious,
    fee_per_tvl_24h:    meteora ? Math.round(safeNum(meteora.feePerTvl24h) * 100) / 100 : null,
    age_minutes:        ageMinutes,
    minutes_out_of_range: minutesOutOfRange(f.position),
    instruction:        tracked?.instruction ?? null,
  };
}

// ─── Reading positions from chain ───────────────────────────────
// A full scan (getAllLbPairPositionsByUser) searches every position on the
// program and is expensive on metered RPCs. It runs when the position list
// may have changed; between scans each known position is read directly.
const _known = { wallet: null, at: 0, entries: [] }; // entries: { position, pool, baseMint, decX, decY }
const _pools = new Map(); // pool -> Promise<DLMM>
let _pollCount = 0;

function positionStamp(d) {
  return [d.lastUpdatedAt, d.totalClaimedFeeXAmount, d.totalClaimedFeeYAmount].map((v) => v?.toString?.() ?? "").join(":");
}

function flatEntry(base, active, d) {
  return {
    ...base,
    active,
    lower: d.lowerBinId ?? null,
    upper: d.upperBinId ?? null,
    xRaw: d.totalXAmount,
    yRaw: d.totalYAmount,
    feeXRaw: d.feeX?.toString?.() ?? d.feeX ?? 0,
    feeYRaw: d.feeY?.toString?.() ?? d.feeY ?? 0,
    stamp: positionStamp(d),
  };
}

async function scanPositions(conn, DLMM, walletAddress) {
  const map = await DLMM.getAllLbPairPositionsByUser(conn, new PublicKey(walletAddress));
  const flat = [];
  for (const [lbPairKey, info] of mapEntries(map)) {
    const base = {
      pool: lbPairKey,
      baseMint: info?.tokenX?.mint?.address?.toString?.() ?? null,
      decX: info?.tokenX?.mint?.decimals ?? 9,
      decY: info?.tokenY?.mint?.decimals ?? 9,
    };
    for (const p of info?.lbPairPositionsData || []) {
      flat.push(flatEntry({ position: p.publicKey.toString(), ...base }, info?.lbPair?.activeId ?? null, p.positionData || {}));
    }
  }
  _known.wallet = walletAddress;
  _known.at = Date.now();
  _wanted.clear(); // relearned from the next direct read
  _known.entries = flat.map(({ position, pool, baseMint, decX, decY }) => ({ position, pool, baseMint, decX, decY }));
  return flat;
}

function scanDue(walletAddress) {
  const ttlMs = Math.max(0, Number(config.pnl.fullScanSec ?? 300)) * 1000;
  if (_known.wallet !== walletAddress || Date.now() - _known.at >= ttlMs) return true;
  // A position the bot opened since the last scan.
  const known = new Set(_known.entries.map((e) => e.position));
  return getTrackedPositions(true).some((p) => !known.has(p.position));
}

// Connection for direct reads. It remembers which accounts a read asks for and, on
// the next read, fetches them all in one request and answers from that. Anything
// not prefetched goes to the RPC as usual, so a miss costs a request, never a wrong value.
const _wanted = new Set();
let _prefetched = new Map();
let _batchConn = null;
function getBatchConnection(conn) {
  if (_batchConn) return _batchConn;
  const lookup = async (keys, fetchMissing) => {
    const ids = keys.map((k) => k.toBase58());
    ids.forEach((id) => _wanted.add(id));
    if (ids.every((id) => _prefetched.has(id))) return ids.map((id) => _prefetched.get(id));
    return fetchMissing();
  };
  _batchConn = new Proxy(conn, {
    get(target, prop) {
      if (prop === "getAccountInfo") {
        return (key) => lookup([key], async () => [await target.getAccountInfo(key)]).then((r) => r[0]);
      }
      if (prop === "getMultipleAccountsInfo") {
        return (keys) => lookup(keys, () => target.getMultipleAccountsInfo(keys));
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return _batchConn;
}

async function prefetchWanted(conn) {
  const ids = [..._wanted];
  const next = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const infos = await conn.getMultipleAccountsInfo(chunk.map((id) => new PublicKey(id)));
    chunk.forEach((id, n) => next.set(id, infos[n]));
  }
  _prefetched = next;
}

function getPool(conn, DLMM, pool) {
  if (!_pools.has(pool)) {
    const created = DLMM.create(getBatchConnection(conn), new PublicKey(pool));
    created.catch(() => _pools.delete(pool));
    _pools.set(pool, created);
  }
  return _pools.get(pool);
}

/** Read the known positions directly. Throws when one is gone, so the caller rescans. */
async function readKnownPositions(conn, DLMM) {
  const pools = [...new Set(_known.entries.map((e) => e.pool))];
  const activeByPool = {};
  const batch = getBatchConnection(conn);
  const dlmms = await Promise.all(pools.map((pool) => getPool(conn, DLMM, pool)));
  if (_wanted.size > 0) await prefetchWanted(conn);
  await Promise.all(pools.map(async (pool, i) => {
    const dlmm = dlmms[i];
    const info = await batch.getAccountInfo(new PublicKey(pool));
    if (!info) throw new Error(`pool ${pool} not found`);
    dlmm.lbPair = dlmm.program.coder.accounts.decode("lbPair", info.data);
    activeByPool[pool] = dlmm.lbPair.activeId;
  }));
  try {
    return await Promise.all(_known.entries.map(async (e) => {
      const dlmm = await getPool(conn, DLMM, e.pool);
      const p = await dlmm.getPosition(new PublicKey(e.position));
      return flatEntry(e, activeByPool[e.pool], p.positionData || {});
    }));
  } finally {
    _prefetched = new Map(); // never answer a later read from this one's data
  }
}

// fast = the PnL poller. Every other caller gets a full scan, so a position the bot
// does not know about (a deploy that landed but was not recorded) is never missed.
async function loadFlatPositions(conn, DLMM, walletAddress, fast) {
  if (fast && !scanDue(walletAddress)) {
    if (_known.entries.length === 0) return [];
    try {
      return await readKnownPositions(conn, DLMM);
    } catch (error) {
      log("pnl_tick", `direct read failed (${error.message}) — rescanning`);
    }
  }
  return scanPositions(conn, DLMM, walletAddress);
}

// ─── Main entry: compute positions from public infra ────────────
// Returns the same shape as getMyPositions, or throws so the caller can
// fall back to the Meteora-API path.
export async function computePositions(walletAddress, { fast = false } = {}) {
  const solMode = !!config.management?.solMode;
  const SOL_MINT = config.tokens.SOL;
  const conn = getPnlConnection();
  const DLMM = await loadDlmmSdk();

  const flat = await loadFlatPositions(conn, DLMM, walletAddress, fast);
  _pollCount++;
  if (_pollCount % 20 === 1) {
    log("pnl_tick", `poller alive — ${flat.length} position(s) tracked (tick #${_pollCount})`);
  }

  if (flat.length === 0) {
    return { wallet: walletAddress, total_positions: 0, positions: [], source: "rpc" };
  }

  const [prices, meteoraByPosition] = await Promise.all([
    getJupiterPrices([SOL_MINT, ...flat.map((f) => f.baseMint)]),
    getMeteoraData(conn, walletAddress, flat),
  ]);
  const solUsd = prices[SOL_MINT] ?? null;

  const positions = flat.map((f) => buildPosition(f, prices, solUsd, meteoraByPosition[f.position], solMode));

  return { wallet: walletAddress, total_positions: positions.length, positions, source: "rpc" };
}
