// Wallet balance reading with stubbed Helius, RPC and Jupiter responses. No network.
import assert from "node:assert/strict";
import { Connection, Keypair } from "@solana/web3.js";
import bs58 from "bs58";

const wallet = Keypair.generate();
const owner = wallet.publicKey.toString();
const SOL = "So11111111111111111111111111111111111111112";
const MINT = Keypair.generate().publicKey.toString();

let mode = "ok";
const heliusCalls = [];
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

globalThis.fetch = async (input, options) => {
  const url = String(input);
  if (url.includes("api.helius.xyz")) {
    heliusCalls.push(url);
    if (mode === "ok") return json({ balances: [{ mint: SOL, symbol: "SOL", balance: 0.3, pricePerToken: 100, usdValue: 30 }], totalUsdValue: 30 });
    if (mode === "nosol") return json({ balances: [] });
    return json({}, 401);
  }
  if (url.includes("/price/v3")) {
    return mode === "noprice" ? json({}, 500) : json({ [SOL]: { usdPrice: 100 }, [MINT]: { usdPrice: 0.004 } });
  }
  throw new Error(`unexpected request: ${url}`);
};

// web3.js does not use global fetch, so stub the two RPC reads directly.
Connection.prototype.getBalance = async () => {
  if (mode === "alldown") throw new Error("rpc down");
  return 300_000_000;
};
Connection.prototype.getParsedTokenAccountsByOwner = async (_owner, { programId }) => {
  if (!programId.toString().startsWith("Tokenkeg")) return { value: [] };
  return { value: [{ account: { data: { parsed: { info: { mint: MINT, tokenAmount: { uiAmountString: "5000" } } } } } }] };
};

const { getWalletBalances, getSolBalance } = await import("../tools/wallet.js");
// Set after import: config.js may load a local .env / user-config.json.
process.env.WALLET_PRIVATE_KEY = bs58.encode(wallet.secretKey);
process.env.RPC_URL = "https://mainnet.helius-rpc.com/?api-key=K1";
delete process.env.HELIUS_API_KEY;

let r = await getWalletBalances();
assert.equal(r.wallet, owner);
assert.equal(r.sol, 0.3);
assert.match(heliusCalls[0], /api-key=K1$/, "key taken from RPC_URL");

for (mode of ["nosol", "fail"]) {
  r = await getWalletBalances();
  assert.equal(r.sol, 0.3, mode);
  assert.equal(r.tokens.find((t) => t.mint === MINT).usd, 20, mode);
  assert.equal(r.error, undefined, mode);
}

mode = "noprice";
r = await getWalletBalances();
assert.equal(r.sol, 0.3);
assert.equal(r.tokens.find((t) => t.mint === MINT).usd, null, "unknown price is not zero");

mode = "fail";
heliusCalls.length = 0;
process.env.RPC_URL = "https://rpc.example.com/";
r = await getWalletBalances();
assert.equal(r.sol, 0.3, "works without any Helius key");
assert.equal(heliusCalls.length, 0);

// SOL-only read: plain RPC, never the 100-credit Helius wallet API
process.env.RPC_URL = "https://mainnet.helius-rpc.com/?api-key=K1";
mode = "ok";
heliusCalls.length = 0;
assert.equal(await getSolBalance(), 0.3);
assert.equal(heliusCalls.length, 0, "no Helius wallet API call");
mode = "alldown";
assert.equal(await getSolBalance(), null, "a failed read is null, not zero");

mode = "alldown";
r = await getWalletBalances();
assert.equal(r.sol, 0);
assert.ok(r.error, "a failed read is reported, not shown as an empty wallet");

console.log("wallet balance tests passed");
process.exit(0);
