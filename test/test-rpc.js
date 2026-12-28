// RPC failover against local HTTP servers. No external network. Run: npm run test:rpc
import assert from "node:assert/strict";
import http from "node:http";
import { PublicKey } from "@solana/web3.js";

const serve = (handler) => new Promise((resolve) => {
  const hits = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const rpc = JSON.parse(body);
      hits.push(rpc.method);
      const { status = 200, json } = handler(rpc);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(json));
    });
  });
  server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}/?api-key=SECRET`, hits, server, set: (h) => (handler = h) }));
});
const balance = (lamports) => (rpc) => ({ json: { jsonrpc: "2.0", id: rpc.id, result: { context: { slot: 1 }, value: lamports } } });
const quota = () => ({ status: 429, json: { jsonrpc: "2.0", error: { code: -32429, message: "max usage reached" } } });
const rateLimited = () => ({ status: 429, json: { jsonrpc: "2.0", error: { code: -32005, message: "Too many requests" } } });

const a = await serve(quota);
const b = await serve(balance(2_000_000_000));
const c = await serve(balance(3_000_000_000));
process.env.RPC_URL = a.url;
process.env.RPC_FALLBACK_URLS = `${b.url}, ${c.url}`;

const { getRpcConnection, createFailoverConnection, onRpcSwitch, rpcUrlList, _resetRpcState } = await import("../rpc.js");
const key = new PublicKey("11111111111111111111111111111111");
const switches = [];
onRpcSwitch((s) => switches.push(s));

assert.equal(rpcUrlList().length, 3);

// Out of quota: the same request is answered by the next RPC
const first = getRpcConnection();
assert.equal(await first.getBalance(key), 2_000_000_000);
assert.deepEqual([a.hits.length, b.hits.length, c.hits.length], [1, 1, 0]);
assert.equal(switches.length, 1);
assert.ok(!JSON.stringify(switches).includes("SECRET"), "API key never leaves in a notification");

// Later requests skip the exhausted RPC, and the Connection now points at the backup (websocket follows)
const second = getRpcConnection();
assert.notEqual(second, first);
assert.equal(second.rpcEndpoint, b.url);
assert.equal(await second.getBalance(key), 2_000_000_000);
assert.equal(a.hits.length, 1, "exhausted RPC is not called again");
assert.equal(await first.getBalance(key), 2_000_000_000, "objects holding the old Connection keep working");
assert.equal(a.hits.length, 1);

// Second RPC runs out too: third takes over
b.set(quota);
assert.equal(await getRpcConnection().getBalance(key), 3_000_000_000);
assert.equal(getRpcConnection().rpcEndpoint, c.url);
assert.equal(switches.length, 2);

// Everything exhausted: the error comes back instead of hanging
c.set(quota);
await assert.rejects(getRpcConnection().getBalance(key), /429|max usage/);

// Unreachable RPC
_resetRpcState();
switches.length = 0;
a.server.close();
b.set(balance(2_000_000_000));
assert.equal(await getRpcConnection().getBalance(key), 2_000_000_000);
assert.equal(switches.length, 1);

// A single plain rate limit is not a reason to switch: web3.js retries it on the same RPC
_resetRpcState();
switches.length = 0;
let calls = 0;
b.set((rpc) => (++calls === 1 ? rateLimited() : balance(2_000_000_000)(rpc)));
process.env.RPC_URL = b.url;
process.env.RPC_FALLBACK_URLS = c.url;
c.set(balance(3_000_000_000));
assert.equal(await getRpcConnection().getBalance(key), 2_000_000_000);
assert.equal(switches.length, 0);

// Rate limited every time: give up on it and move on
b.set(rateLimited);
assert.equal(await getRpcConnection().getBalance(key), 3_000_000_000);
assert.equal(switches.length, 1);

// Fixed connection (PnL): own primary first, shared fallbacks after
_resetRpcState();
b.set(quota);
process.env.RPC_FALLBACK_URLS = c.url;
const pnl = createFailoverConnection(b.url);
assert.equal(await pnl.getBalance(key), 3_000_000_000);

// No fallbacks configured: behaves like a plain Connection
_resetRpcState();
delete process.env.RPC_FALLBACK_URLS;
process.env.RPC_URL = c.url;
c.set(balance(5));
assert.equal(await getRpcConnection().getBalance(key), 5);
c.set(quota);
await assert.rejects(getRpcConnection().getBalance(key));

console.log("rpc failover tests passed");
process.exit(0);
