// RPC failover. One Connection per primary URL, whose HTTP requests move to the next URL
// in the list when the current one is out of quota, rejects the key, or is unreachable.
// Fallbacks: RPC_FALLBACK_URLS (comma separated) or "rpcFallbackUrls" in user-config.json.
import { Connection } from "@solana/web3.js";
import { log } from "./logger.js";

const QUOTA_BLOCK_MS = 6 * 3_600_000; // out of credits: try this URL again in 6 hours
const AUTH_BLOCK_MS = 3_600_000;
const RATE_BLOCK_MS = 10 * 60_000;
const DOWN_BLOCK_MS = 60_000;
const RATE_LIMIT_STRIKES = 4; // plain 429s in a row before moving on (web3.js retries 429 itself)
const QUOTA_TEXT = /max usage|quota|credits?\b|monthly|daily|capacity/i;

const _blockedUntil = new Map();
const _strikes = new Map();
const _connections = new Map();
let _onSwitch = null;

/** Called with { from, to, reason } (host names only) when requests move to another RPC. */
export function onRpcSwitch(callback) {
  _onSwitch = callback;
}

function fallbackUrls() {
  return String(process.env.RPC_FALLBACK_URLS || "").split(",").map((s) => s.trim()).filter(Boolean);
}

export function rpcUrlList(primary = process.env.RPC_URL) {
  return [...new Set([primary, ...fallbackUrls()].filter(Boolean))];
}

/** Host name only: RPC URLs carry API keys and must never be logged. */
export function rpcHost(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "invalid-url";
  }
}

const isBlocked = (url, now) => (_blockedUntil.get(url) || 0) > now;

/** Usable URLs first, in configured order; then blocked ones, soonest to recover first. */
export function orderedUrls(list, now = Date.now()) {
  const open = list.filter((url) => !isBlocked(url, now));
  const blocked = list.filter((url) => isBlocked(url, now)).sort((a, b) => _blockedUntil.get(a) - _blockedUntil.get(b));
  return [...open, ...blocked];
}

function block(url, ms, reason, list) {
  const before = orderedUrls(list)[0];
  _blockedUntil.set(url, Date.now() + ms);
  _strikes.delete(url);
  const after = orderedUrls(list)[0];
  log("rpc_warn", `RPC ${rpcHost(url)} (#${list.indexOf(url) + 1}/${list.length}): ${reason} — paused ${Math.round(ms / 60_000)}m`);
  if (list.length > 1 && before === url && after !== url) {
    log("rpc_warn", `Switched RPC to ${rpcHost(after)} (#${list.indexOf(after) + 1}/${list.length})`);
    try {
      _onSwitch?.({ from: rpcHost(url), to: rpcHost(after), reason });
    } catch { /* notification only */ }
  }
}

/** Why this response means "stop using this URL for a while", or null. */
async function failureOf(url, res) {
  if (res.status === 401 || res.status === 403) return { ms: AUTH_BLOCK_MS, reason: `HTTP ${res.status} (key rejected)` };
  if (res.status !== 429) {
    _strikes.delete(url);
    return null;
  }
  const text = await res.clone().text().catch(() => "");
  if (QUOTA_TEXT.test(text)) return { ms: QUOTA_BLOCK_MS, reason: "quota used up" };
  const strikes = (_strikes.get(url) || 0) + 1;
  _strikes.set(url, strikes);
  return strikes >= RATE_LIMIT_STRIKES ? { ms: RATE_BLOCK_MS, reason: "rate limited repeatedly" } : null;
}

export function failoverFetch(list, baseFetch = (...args) => globalThis.fetch(...args)) {
  return async (_input, init) => {
    const urls = orderedUrls(list);
    let lastError;
    for (let i = 0; i < urls.length; i++) {
      const url = urls[i];
      const last = i === urls.length - 1;
      let res;
      try {
        res = await baseFetch(url, init);
      } catch (error) {
        lastError = error;
        if (list.length > 1) block(url, DOWN_BLOCK_MS, `unreachable (${error.message})`, list);
        continue;
      }
      const failure = await failureOf(url, res);
      if (!failure) return res;
      if (list.length > 1) block(url, failure.ms, failure.reason, list);
      if (last) return res;
    }
    throw lastError;
  };
}

/** A Connection that never changes: for callers that cache objects bound to it and send no transactions. */
export function createFailoverConnection(primary = process.env.RPC_URL) {
  const list = rpcUrlList(primary);
  return new Connection(orderedUrls(list)[0], { commitment: "confirmed", fetch: failoverFetch(list) });
}

/**
 * The Connection to use right now. Rebuilt when the active URL changes, so the websocket used
 * to confirm transactions follows the HTTP requests to the new RPC.
 */
export function getRpcConnection(primary = process.env.RPC_URL) {
  const list = rpcUrlList(primary);
  const active = orderedUrls(list)[0];
  const cached = _connections.get(primary);
  if (cached?.url === active) return cached.connection;
  const connection = new Connection(active, { commitment: "confirmed", fetch: failoverFetch(list) });
  _connections.set(primary, { url: active, connection });
  return connection;
}

/** Test helper. */
export function _resetRpcState() {
  _blockedUntil.clear();
  _strikes.clear();
  _connections.clear();
}
