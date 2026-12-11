// The Worker's API and the Solana relay, against fake upstreams (no network, no key).
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryCache } from "../src/coingecko.js";
import { checkCall, redact, RelayError, VISITOR_CREDITS } from "../src/rpc.js";
import { context, handle, PRICE_CHUNK_SEC } from "../src/worker.js";
import { openD1 } from "../local/d1.mjs";

const NOW = Date.UTC(2026, 11, 11, 12) ; // ms
const A = "7tH9W4SvVXxWfGUD41sGMAwuFbXdUMfsFkvvHrTxVZ4f";
const B = "JECzmc2XbPgS4U8h3ASEw7uytc3p4uFyj2Nw1u4DeBEM";

/** Fake upstreams: Solana JSON-RPC and the Coingecko API, routed by URL. Records every call. */
function upstreams({ rewards = {}, epoch = { epoch: 1111, slotIndex: 50000, slotsInEpoch: 432000, absoluteSlot: 1111 * 432000 + 50000 }, coins = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (init.method === "POST") {
      const { method, params } = JSON.parse(init.body);
      calls.push(`rpc:${method}`);
      let result = null;
      if (method === "getEpochInfo") result = epoch;
      if (method === "getInflationReward") result = params[0].map((a) => rewards[params[1].epoch]?.[a] ?? null);
      if (method === "getBlockTime") result = 1796900000;
      return Response.json({ jsonrpc: "2.0", id: 1, result });
    }
    calls.push(`cg:${u.pathname}`);
    if (u.pathname.endsWith("/market_chart/range")) {
      const from = Number(u.searchParams.get("from"));
      const to = Number(u.searchParams.get("to"));
      const prices = [];
      for (let t = Math.ceil(from / 3600) * 3600; t <= to; t += 3600) prices.push([t * 1000, 100 + (t % 7)]);
      return Response.json({ prices });
    }
    if (u.pathname.endsWith("/simple/price")) {
      const out = {};
      for (const id of u.searchParams.get("ids").split(",")) if (coins[id]) out[id] = coins[id];
      return Response.json(out);
    }
    if (u.pathname.includes("/onchain/networks/solana/tokens/multi/")) {
      const mints = u.pathname.split("/").pop().split(",");
      return Response.json({
        data: mints.map((m) => ({
          attributes: m.startsWith("So111")
            ? { address: m, price_usd: "60" }
            : { address: m, symbol: "tSOL", name: "Test Staked SOL", price_usd: "72", coingecko_coin_id: "test-staked-sol", total_reserve_in_usd: "1000000" },
        })),
      });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetchImpl, calls };
}

function makeCtx(up, extra = {}) {
  const env = { DB: openD1(), __cache: new MemoryCache(), __fetch: up.fetchImpl, __now: () => NOW, COINGECKO_API_KEY: "test", COINGECKO_PLAN: "pro", ...extra };
  return { env, ctx: () => context(env) };
}

const get = async (ctx, path) => {
  const res = await handle(new Request(`https://paydays.test${path}`), ctx);
  return { status: res.status, cache: res.headers.get("cache-control"), body: await res.json() };
};
const rpc = async (ctx, method, params) => {
  const res = await handle(new Request("https://paydays.test/api/rpc", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }) }), ctx);
  return { status: res.status, body: await res.json() };
};

test("the relay only forwards the reads Paydays makes", () => {
  const ok = [
    ["getEpochInfo", []],
    ["getAccountInfo", [A, { encoding: "jsonParsed" }]],
    ["getMultipleAccounts", [[A, B], { encoding: "base64" }]],
    ["getTokenAccountsByOwner", [A, { programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" }, { encoding: "jsonParsed" }]],
    ["getProgramAccounts", ["Stake11111111111111111111111111111111111111", { filters: [{ dataSize: 200 }, { memcmp: { offset: 44, bytes: A } }] }]],
    ["getInflationReward", [[A, B], { epoch: 1100 }]],
    ["getBlockTime", [479952232]],
  ];
  for (const [m, p] of ok) assert.doesNotThrow(() => checkCall(m, p), m);
  const bad = [
    ["sendTransaction", ["AAAA"]],
    ["requestAirdrop", [A, 1]],
    ["getProgramAccounts", ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", { filters: [{ memcmp: { offset: 32, bytes: A } }] }]],
    ["getProgramAccounts", ["Stake11111111111111111111111111111111111111", {}]],
    ["getInflationReward", [[A], {}]],
    ["getInflationReward", [Array(91).fill(A), { epoch: 1 }]],
    ["getTokenAccountsByOwner", [A, { mint: B }]],
    ["getAccountInfo", ["not an address"]],
  ];
  for (const [m, p] of bad) assert.throws(() => checkCall(m, p), RelayError, m);
});

test("POST /api/rpc refuses other methods with HTTP 400 and a JSON-RPC error", async () => {
  const up = upstreams();
  const { ctx } = makeCtx(up);
  const r = await rpc(ctx(), "sendTransaction", ["AAAA"]);
  assert.equal(r.status, 400);
  assert.equal(r.body.id, 7);
  assert.equal(r.body.error.reason, "rpc-not-allowed");
  assert.equal(up.calls.length, 0);
});

test("finished rewards are kept in D1 and served from there; only missing accounts go upstream", async () => {
  const rewards = { 1100: { [A]: { epoch: 1100, amount: 193175841, postBalance: 1328883689436, effectiveSlot: 475200100, commission: null } } };
  const up = upstreams({ rewards });
  const { ctx } = makeCtx(up);
  const first = await rpc(ctx(), "getInflationReward", [[A, B], { epoch: 1100 }]);
  assert.equal(first.status, 200);
  assert.equal(first.body.result[0].amount, 193175841);
  assert.equal(first.body.result[1], null);
  assert.equal(first.body.cached, false);
  const rewardCalls = () => up.calls.filter((c) => c === "rpc:getInflationReward").length;
  assert.equal(rewardCalls(), 1);

  const again = await rpc(ctx(), "getInflationReward", [[B, A], { epoch: 1100 }]);
  assert.equal(again.body.cached, true);
  assert.equal(again.body.result[0], null);
  assert.equal(again.body.result[1].effectiveSlot, 475200100);
  assert.equal(rewardCalls(), 1, "second read came from D1");
});

test("'no reward' for the epoch that just ended is not stored while payouts may still land", async () => {
  const up = upstreams({ epoch: { epoch: 1111, slotIndex: 100, slotsInEpoch: 432000, absoluteSlot: 0 } });
  const { ctx } = makeCtx(up);
  await rpc(ctx(), "getInflationReward", [[A], { epoch: 1110 }]);
  await rpc(ctx(), "getInflationReward", [[A], { epoch: 1110 }]);
  assert.equal(up.calls.filter((c) => c === "rpc:getInflationReward").length, 2);
});

test("block times are kept in D1", async () => {
  const up = upstreams();
  const { ctx } = makeCtx(up);
  const a = await rpc(ctx(), "getBlockTime", [479952232]);
  const b = await rpc(ctx(), "getBlockTime", [479952232]);
  assert.equal(a.body.result, 1796900000);
  assert.equal(b.body.cached, true);
  assert.equal(up.calls.filter((c) => c === "rpc:getBlockTime").length, 1);
});

test("a closed price chunk is fetched once, kept, and cached for a year", async () => {
  const up = upstreams();
  const { ctx } = makeCtx(up);
  const k = Math.floor(NOW / 1000 / PRICE_CHUNK_SEC) - 2;
  const a = await get(ctx(), `/api/prices/solana/eur/${k}`);
  assert.equal(a.status, 200);
  assert.equal(a.body.closed, true);
  assert.ok(a.body.points.length > 88 * 24, `${a.body.points.length} hourly points`);
  assert.match(a.cache, /max-age=31536000/);
  const b = await get(ctx(), `/api/prices/solana/eur/${k}`);
  assert.deepEqual(b.body.points, a.body.points);
  assert.equal(b.body.calls[0].cached, 1);
  assert.equal(up.calls.filter((c) => c.endsWith("/market_chart/range")).length, 1);
});

test("the current price chunk stays open and is refreshed", async () => {
  const up = upstreams();
  const { ctx } = makeCtx(up);
  const k = Math.floor(NOW / 1000 / PRICE_CHUNK_SEC);
  const a = await get(ctx(), `/api/prices/solana/usd/${k}`);
  assert.equal(a.body.closed, false);
  assert.match(a.cache, /max-age=600/);
  const bad = await get(ctx(), `/api/prices/solana/xyz/${k}`);
  assert.equal(bad.status, 400);
  const future = await get(ctx(), `/api/prices/solana/usd/${k + 5}`);
  assert.equal(future.status, 400);
});

test("an LST's coin price that stopped updating is set aside for its onchain pool price", async () => {
  const mint = "Dso1bDeDjCQxTrWHqUUi63oBvV7Mdm6WaobLbQ7gnPQ";
  const staleAt = NOW / 1000 - 50 * 86400;
  const up = upstreams({ coins: { "test-staked-sol": { sol: 2.2, usd: 130, eur: 120, last_updated_at: staleAt }, solana: { usd: 60, eur: 55, last_updated_at: NOW / 1000 } } });
  const { ctx } = makeCtx(up);
  const r = await get(ctx(), `/api/market?mints=${mint}&currency=eur`);
  const t = r.body.tokens[mint];
  assert.equal(t.priceSource, "onchain");
  assert.equal(t.priceSol, 72 / 60);
  assert.deepEqual(t.staleCoin, { priceSol: 2.2, at: staleAt });

  const fresh = upstreams({ coins: { "test-staked-sol": { sol: 1.21, usd: 72.6, eur: 66.5, last_updated_at: NOW / 1000 - 60 }, solana: { usd: 60, eur: 55 } } });
  const r2 = await get(makeCtx(fresh).ctx(), `/api/market?mints=${mint}&currency=eur`);
  assert.equal(r2.body.tokens[mint].priceSource, "coin");
  assert.equal(r2.body.tokens[mint].priceSol, 1.21);
});

test("health says which Solana endpoint is in use without showing it", async () => {
  const { ctx } = makeCtx(upstreams(), { SOLANA_RPC_URL: "https://example-rpc.test/?api-key=secret" });
  const h = await get(ctx(), "/api/health");
  assert.equal(h.body.solana, "custom");
  assert.ok(!JSON.stringify(h.body).includes("secret"));
  const pub = await get(makeCtx(upstreams(), { SOLANA_RPC_URL: "https://api.mainnet-beta.solana.com" }).ctx(), "/api/health");
  assert.equal(pub.body.solana, "public");
});

// ---- the keyed endpoint: its URL stays secret, its allowance is rationed ----

const KEYED = "https://mainnet.rpc-provider.test/?api-key=k3y-0f-the-f0under";
const rpcFrom = async (ctx, method, params, ip) => {
  const headers = ip ? { "cf-connecting-ip": ip } : {};
  const res = await handle(new Request("https://paydays.test/api/rpc", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), ctx);
  return { status: res.status, text: await res.text() };
};

test("redact() cuts the endpoint, its key and key-like values out of any text", () => {
  const msg = `request to ${KEYED} failed; key k3y-0f-the-f0under; see https://mainnet.rpc-provider.test/?api-key=k3y-0f-the-f0under&x=1`;
  const out = redact(msg, KEYED);
  assert.ok(!out.includes("k3y-0f-the-f0under"), out);
  assert.match(out, /[endpoint]/);
  const path = "https://solana-mainnet.provider.test/a1b2c3d4e5f6a7b8c9d0/";
  assert.ok(!redact(`POST ${path.slice(0, -1)} -> 401`, path).includes("a1b2c3d4e5f6a7b8c9d0"));
  assert.equal(redact("token=abc&api_key=def", null), "token=[hidden]&api_key=[hidden]");
  assert.equal(redact("getInflationReward: too many requests", KEYED), "getInflationReward: too many requests");
});

test("no answer from the relay shows the endpoint's URL or key, whatever the endpoint says", async () => {
  const secret = "k3y-0f-the-f0under";
  const answers = [
    () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: `invalid params for ${KEYED}`, data: { url: KEYED } } }),
    () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32401, message: `Unauthorized: api-key=${secret}` } }, { status: 401 }),
    () => {
      throw new TypeError(`fetch failed: ${KEYED}`);
    },
    () => new Response(`<html>${KEYED}</html>`, { status: 500 }),
  ];
  for (const answer of answers) {
    const env = { DB: openD1(), __cache: new MemoryCache(), __fetch: async () => answer(), __now: () => NOW, SOLANA_RPC_URL: KEYED };
    const r = await rpcFrom(context(env), "getAccountInfo", [A]);
    assert.ok(r.status >= 400 || /error/.test(r.text), r.text);
    assert.ok(!r.text.includes(secret) && !r.text.includes("rpc-provider.test"), r.text);
  }
});

test("a day's reads of the keyed endpoint stop at RPC_DAILY_CREDITS; stored and cached reads don't count", async () => {
  const up = upstreams({ rewards: { 1100: { [A]: { epoch: 1100, amount: 5, postBalance: 10, effectiveSlot: 475200000, commission: 0 } } } });
  const env = { DB: openD1(), __cache: new MemoryCache(), __fetch: up.fetchImpl, __now: () => NOW, SOLANA_RPC_URL: KEYED, RPC_DAILY_CREDITS: "3" };
  const ctx = () => context(env);
  assert.equal((await rpcFrom(ctx(), "getInflationReward", [[A], { epoch: 1100 }])).status, 200); // reward + epoch clock: 2
  assert.equal((await rpcFrom(ctx(), "getInflationReward", [[A], { epoch: 1100 }])).status, 200); // from D1: free
  assert.equal((await rpcFrom(ctx(), "getAccountInfo", [A])).status, 200); // 3
  assert.equal((await rpcFrom(ctx(), "getAccountInfo", [A])).status, 200); // cached for a minute: free
  const over = await rpcFrom(ctx(), "getAccountInfo", [B]);
  assert.equal(over.status, 503);
  assert.equal(JSON.parse(over.text).error.reason, "rpc-budget");
  assert.equal(up.calls.filter((c) => c.startsWith("rpc:")).length, 3);
  const row = await env.DB.prepare("SELECT day, credits FROM rpc_daily").first();
  assert.deepEqual(row, { day: "2026-12-11", credits: 4 });
});

test("one visitor's reads are limited per ten minutes, in memory; getProgramAccounts costs 10", async () => {
  const up = upstreams();
  const env = { DB: openD1(), __cache: new MemoryCache(), __fetch: up.fetchImpl, __now: () => NOW, SOLANA_RPC_URL: KEYED };
  const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const gpa = (i) => ["Stake11111111111111111111111111111111111111", { encoding: "base64", filters: [{ memcmp: { offset: 12, bytes: A.slice(0, 42) + B58[Math.floor(i / 58)] + B58[i % 58] } }] }];
  const n = VISITOR_CREDITS / 10;
  for (let i = 0; i < n; i++) assert.equal((await rpcFrom(context(env), "getProgramAccounts", gpa(i), "198.51.100.7")).status, 200);
  const over = await rpcFrom(context(env), "getProgramAccounts", gpa(n), "198.51.100.7");
  assert.equal(over.status, 503);
  assert.equal(JSON.parse(over.text).error.reason, "rpc-limit");
  assert.equal((await rpcFrom(context(env), "getProgramAccounts", gpa(n), "198.51.100.8")).status, 200); // someone else
  const tables = env.DB.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  for (const t of tables) assert.ok(!JSON.stringify(env.DB.raw.prepare(`SELECT * FROM ${t}`).all()).includes("198.51.100"), t);
});

test("the public endpoint is not rationed", async () => {
  const up = upstreams();
  const env = { DB: openD1(), __cache: new MemoryCache(), __fetch: up.fetchImpl, __now: () => NOW, RPC_DAILY_CREDITS: "1" };
  for (const who of [A, B]) assert.equal((await rpcFrom(context(env), "getAccountInfo", [who])).status, 200);
  assert.equal(await env.DB.prepare("SELECT credits FROM rpc_daily").first().catch(() => null), null);
});
