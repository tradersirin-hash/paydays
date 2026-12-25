// What happens when the paid Coingecko key is refused: the Demo key takes over, within its credits and its shorter
// history. The fake upstream answers the way the real one was seen to (status codes, bodies), without a network or a key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEMO_DAY_CREDITS, DEMO_MONTH_CREDITS, MemoryCache } from "../src/coingecko.js";
import { buildPaydays, nearestPrice, valuePaydays } from "../public/lib/paydays.js";
import { marketOf, num } from "../src/market.js";
import { context, handle, PRICE_CHUNK_SEC, tick } from "../src/worker.js";
import { openD1 } from "../local/d1.mjs";

const T0 = Date.UTC(2027, 0, 5, 10); // the first days of January, when the page still sums up the year before
const HOUR = 3600e3;
const DAY = 86400;
const PRO = "test-paid-key";
const DEMO = "test-demo-key";
const DSOL = "Dso1bDeDjCQxTrWHqUUi63oBvV7Mdm6WaobLbQ7gnPQ";
const chunkOf = (ms) => Math.floor(ms / 1000 / PRICE_CHUNK_SEC);

const refusal = (status, code) => () => Response.json({ status: { error_code: code, error_message: "refused" } }, { status });

/** A site with both keys set, over a fake Coingecko. `pro` and `demo` answer instead of the plan when given. */
function site({ pro = refusal(401, 10002), demo = null, keys = {} } = {}) {
  const s = { nowMs: T0, pro, demo, calls: [], olderThan3Months: "hourly" }; // or "daily" points, or "refused"
  const serve = (u, free) => {
    if (u.pathname.endsWith("/market_chart/range")) {
      const from = Number(u.searchParams.get("from"));
      const to = Number(u.searchParams.get("to"));
      if (free && from < s.nowMs / 1000 - 365 * DAY) return Response.json({ error: { status: { error_code: 10012, error_message: "Your request exceeds the allowed time range." } } }, { status: 401 });
      const old = free && from < s.nowMs / 1000 - 90 * DAY;
      const daily = u.searchParams.get("interval") === "daily" || (old && s.olderThan3Months === "daily");
      if (old && !daily && s.olderThan3Months === "refused") return refusal(401, 10012)();
      const step = daily ? DAY : 3600;
      const prices = [];
      for (let t = Math.ceil(from / step) * step; t <= to; t += step) prices.push([t * 1000, (daily ? 500 : 100) + (t % 7)]);
      return Response.json({ prices });
    }
    if (u.pathname.endsWith("/simple/price")) return Response.json({ solana: { usd: 60, eur: 55, last_updated_at: Math.floor(s.nowMs / 1000) } });
    return new Response("not found", { status: 404 });
  };
  const env = {
    DB: openD1(),
    __now: () => s.nowMs,
    __fetch: async (url, { headers }) => {
      const u = new URL(url);
      const plan = u.host === "pro-api.coingecko.com" ? "pro" : "demo";
      assert.equal(headers["x-cg-pro-api-key"], plan === "pro" ? PRO : undefined, "the paid key only goes to the paid address");
      assert.equal(headers["x-cg-demo-api-key"], plan === "demo" ? DEMO : undefined, "the Demo key only goes to the Demo address");
      s.calls.push(`${plan} ${u.pathname.replace("/api/v3", "")}`);
      return s[plan] ? s[plan](u) : serve(u, plan === "demo");
    },
    COINGECKO_API_KEY: PRO,
    COINGECKO_PLAN: "pro",
    COINGECKO_DEMO_KEY: DEMO,
    ...keys,
  };
  // a new cache each time: every request is a new visitor somewhere else
  const ctx = () => context({ ...env, __cache: new MemoryCache() });
  const get = async (path) => {
    const res = await handle(new Request(`https://paydays.test${path}`), ctx());
    const text = await res.text();
    assert.ok(!text.includes(PRO) && !text.includes(DEMO), "no answer shows a key");
    return { status: res.status, body: JSON.parse(text) };
  };
  const took = () => s.calls.splice(0);
  return Object.assign(s, { env, ctx, get, took });
}

test("a refused paid key: the same call is made with the Demo key, and the next ones go straight to it", async () => {
  const refusals = { "key unknown or ended": [401, 10002], "blocked": [403, null], "endpoint not in the plan": [400, 10005], "a Demo key at the paid address": [400, 10011], "a paid key of another kind": [400, 10010] };
  for (const [why, [status, code]] of Object.entries(refusals)) {
    const s = site({ pro: refusal(status, code) });
    assert.equal((await s.get("/api/health")).body.coingecko, "pro", why);
    const first = await s.get("/api/now?currency=eur");
    assert.equal(first.status, 200, why);
    assert.equal(first.body.sol.eur, 55);
    assert.deepEqual(first.body.calls, [{ endpoint: "/simple/price", live: 1, cached: 0 }]);
    assert.deepEqual(s.took(), ["pro /simple/price", "demo /simple/price"]);
    await s.get("/api/now?currency=eur");
    assert.deepEqual(s.took(), ["demo /simple/price"], why);
    const h = (await s.get("/api/health")).body;
    assert.equal(h.coingecko, "demo");
    assert.deepEqual(h.coingeckoDemo, { key: true, creditsThisMonth: 2, limit: DEMO_MONTH_CREDITS });
  }
});

test("the paid key is tried again after an hour, and is back in use once it is accepted", async () => {
  const s = site();
  await s.get("/api/now?currency=eur");
  s.took();
  s.nowMs += HOUR - 1;
  await s.get("/api/now?currency=eur");
  assert.deepEqual(s.took(), ["demo /simple/price"]);
  s.nowMs += 1;
  await s.get("/api/now?currency=eur");
  await s.get("/api/now?currency=eur");
  assert.deepEqual(s.took(), ["pro /simple/price", "demo /simple/price", "demo /simple/price"], "still refused: one try, then an hour's rest");
  s.nowMs += HOUR;
  s.pro = null; // accepted again
  await s.get("/api/now?currency=eur");
  await s.get("/api/now?currency=eur");
  assert.deepEqual(s.took(), ["pro /simple/price", "pro /simple/price"]);
  assert.equal((await s.get("/api/health")).body.coingecko, "pro");
});

test("Demo refused too, or no Demo key: the error reaches the page as before, and no credit is counted", async () => {
  const both = site({ demo: () => Response.json({ status: { error_code: 10002, error_message: `no such key: ${DEMO}` } }, { status: 401 }) });
  const r = await both.get("/api/now?currency=eur"); // get() also checks that the key repeated above is cut out
  assert.equal(r.status, 502);
  assert.equal(r.body.error, "coingecko");
  assert.equal(r.body.status, 401);
  assert.equal((await both.get("/api/health")).body.coingeckoDemo.creditsThisMonth, 0);

  const none = site({ keys: { COINGECKO_DEMO_KEY: undefined } });
  assert.equal((await none.get("/api/now?currency=eur")).status, 502);
  assert.deepEqual(none.took(), ["pro /simple/price"]);
  const h = (await none.get("/api/health")).body;
  assert.equal(h.coingecko, "pro");
  assert.equal(h.coingeckoDemo.key, false);
});

test("a paid key that is accepted but gets another error doesn't switch plans", async () => {
  const s = site({ pro: () => new Response("not found", { status: 404 }) });
  assert.equal((await s.get("/api/now?currency=eur")).status, 502);
  assert.deepEqual(s.took(), ["pro /simple/price"]);
  assert.equal((await s.get("/api/health")).body.coingecko, "pro");
});

test("history older than the free plan's 365 days: the part in reach is served, and the answer says where it starts", async () => {
  const s = site();
  const k = chunkOf(Date.UTC(2026, 0, 2)); // 23 Nov 2025 to 19 Feb 2026
  const a = await s.get(`/api/prices/solana/eur/${k}`);
  assert.equal(a.status, 200);
  assert.deepEqual(s.took(), ["pro /coins/solana/market_chart/range", "demo /coins/solana/market_chart/range"]);
  const yearAgo = T0 / 1000 - 365 * DAY;
  assert.equal(a.body.missingBefore, a.body.points[0][0]);
  assert.ok(a.body.missingBefore >= yearAgo && a.body.missingBefore < yearAgo + 3 * 3600);
  assert.equal(a.body.closed, false, "not kept as the whole chunk");

  // later the free plan reaches less far: the longer part that was kept stays, and costs nothing
  s.nowMs += 20 * DAY * 1000;
  const b = await s.get(`/api/prices/solana/eur/${k}`);
  assert.deepEqual(b.body.points, a.body.points);
  assert.equal(b.body.missingBefore, a.body.missingBefore);
  assert.deepEqual(s.took(), []);

  // wholly out of reach and never kept: no prices, no call to the Demo plan
  const old = await s.get(`/api/prices/solana/eur/${k - 1}`);
  assert.deepEqual([old.status, old.body.points.length, old.body.missingBefore], [200, 0, k * PRICE_CHUNK_SEC]);
  assert.ok(!s.took().some((c) => c.startsWith("demo")));

  // with a paid key again the chunk is completed and closed
  s.pro = null;
  s.nowMs += HOUR;
  await s.get("/api/now?currency=eur");
  const c = await s.get(`/api/prices/solana/eur/${k}`);
  assert.equal(c.body.closed, true);
  assert.equal(c.body.missingBefore, undefined);
});

test("a chunk kept while the paid key worked is whole on the Demo plan too", async () => {
  const s = site({ pro: null });
  const k = chunkOf(Date.UTC(2026, 0, 2));
  await s.get(`/api/prices/solana/usd/${k}`);
  s.pro = refusal(401, 10002);
  await s.get("/api/now?currency=usd");
  s.took();
  const r = await s.get(`/api/prices/solana/usd/${k}`);
  assert.equal(r.body.closed, true);
  assert.equal(r.body.missingBefore, undefined);
  assert.deepEqual(s.took(), []);
});

const gaps = (points) => new Set(points.slice(1).map((p, i) => p[0] - points[i][0]));

test("hourly prices the free plan no longer has: daily ones instead, kept until a paid key brings the hourly ones", async () => {
  for (const how of ["daily", "refused"]) {
    const s = site();
    s.olderThan3Months = how;
    await s.get("/api/now?currency=eur");
    s.took();
    const k = chunkOf(Date.UTC(2026, 3, 1));
    const a = await s.get(`/api/prices/solana/eur/${k}`);
    assert.equal(a.status, 200, how);
    assert.deepEqual([...gaps(a.body.points)], [DAY]);
    assert.equal(a.body.points[0][0], k * PRICE_CHUNK_SEC);
    assert.equal(a.body.closed, false);
    assert.equal(a.body.missingBefore, undefined);
    assert.equal(s.took().length, how === "refused" ? 2 : 1);
    assert.equal((await s.get("/api/health")).body.coingeckoDemo.creditsThisMonth, 2, "the refused call costs nothing");
    s.nowMs += 5 * DAY * 1000;
    await s.get(`/api/prices/solana/eur/${k}`);
    assert.deepEqual(s.took(), [], "asked for once");
    s.pro = null;
    await s.get("/api/now?currency=eur");
    const b = await s.get(`/api/prices/solana/eur/${k}`);
    assert.equal(b.body.closed, true);
    assert.deepEqual([...gaps(b.body.points)], [3600]);
  }
});

test("hourly prices already kept are added to, never replaced by the free plan's daily ones", async () => {
  const s = site({ pro: null });
  const k = chunkOf(T0); // 11 Nov 2026 to 7 Feb 2027
  const before = await s.get(`/api/prices/solana/eur/${k}`);
  s.pro = refusal(401, 10002);
  s.olderThan3Months = "daily";
  s.nowMs = Date.UTC(2027, 2, 20);
  await s.get("/api/now?currency=eur");
  const after = await s.get(`/api/prices/solana/eur/${k}`);
  const kept = before.body.points.slice(0, -1);
  assert.deepEqual(after.body.points.slice(0, kept.length), kept);
  assert.ok(after.body.points.length > kept.length + 25, "daily ones up to the window's end");
  assert.deepEqual([...gaps(after.body.points.slice(kept.length + 1))], [DAY]);
  assert.equal(after.body.closed, false);
  s.took();
  s.nowMs += 10 * DAY * 1000;
  assert.deepEqual((await s.get(`/api/prices/solana/eur/${k}`)).body.points, after.body.points);
  assert.deepEqual(s.took(), []);
});

test("an open window grows on the free plan, and closes whole once it has ended", async () => {
  const s = site();
  const k = chunkOf(T0);
  await s.get(`/api/prices/solana/eur/${k}`);
  for (const day of [Date.UTC(2027, 0, 20, 7, 30), Date.UTC(2027, 1, 7, 12)]) {
    s.nowMs = day;
    const r = await s.get(`/api/prices/solana/eur/${k}`);
    assert.deepEqual([...gaps(r.body.points)], [3600], "no hour missing or doubled");
    assert.equal(r.body.points[0][0], k * PRICE_CHUNK_SEC - 3600);
    assert.equal(r.body.closed, day === Date.UTC(2027, 1, 7, 12));
  }
});

test("a payday among daily prices takes the nearest day's and says so; past the last price there is none", () => {
  const t = Date.UTC(2026, 3, 1) / 1000;
  const points = [[t, 80], [t + DAY, 84], [t + 2 * DAY, 88], [t + 2 * DAY + 3600, 89]];
  assert.deepEqual(nearestPrice(points, t + 10 * 3600), { at: t, price: 80, gap: 10 * 3600, daily: true });
  assert.equal(nearestPrice(points, t + 15 * 3600).price, 84);
  assert.equal(nearestPrice(points, t + DAY + 1800).daily, undefined, "within three hours it is as good as an hourly one");
  assert.equal(nearestPrice(points, t + 2 * DAY + 10 * 3600), null);
  assert.equal(nearestPrice(points, t - 10 * 3600), null);
  const [p] = valuePaydays(buildPaydays(new Map([[900, { results: { A: [2e9, 1e12, 1000, 0] }, time: [1000, t + 10 * 3600] }]]), 400), points);
  assert.deepEqual([p.price, p.daily, p.value], [80, true, 160]);
});

test("a month of the cron on the Demo plan costs under 400 credits; with the paid key it runs as before", async () => {
  const run = async (s, days) => {
    s.nowMs = Date.UTC(2027, 0, 1); // inside one 88-day chunk until 6 February
    for (let i = 0; i < days * 48; i++, s.nowMs += HOUR / 2) await tick(s.ctx());
    return s.took();
  };
  const demo = await run(site(), 31);
  const credits = demo.filter((c) => c.startsWith("demo")).length;
  assert.ok(credits > 300 && credits < 400, `${credits} credits`);
  assert.ok(demo.length - credits < 130, "and the paid key isn't tried more than once per refresh");
  assert.equal((await run(site({ pro: null }), 2)).length, 2 * 48 * 3);
});

test("this site's share of the Demo credits is a hard stop; prices already kept are still served", async () => {
  const month = new Date(T0).toISOString().slice(0, 7);
  for (const [name, limit] of [[`demo ${month}`, DEMO_MONTH_CREDITS], [`demo ${month}-05`, DEMO_DAY_CREDITS]]) {
    const s = site();
    const k = chunkOf(T0);
    const before = await s.get(`/api/prices/solana/eur/${k}`);
    s.env.DB.raw.prepare("INSERT OR REPLACE INTO coingecko_ledger (name, value) VALUES (?, ?)").run(name, limit - 1);
    s.took();
    assert.equal((await s.get("/api/now?currency=eur")).status, 200, "the last one");
    s.nowMs += 2 * HOUR;
    s.took();
    const r = await s.get("/api/now?currency=eur");
    assert.equal(r.status, 502);
    assert.match(r.body.message, /share of the free Coingecko plan/);
    const kept = await s.get(`/api/prices/solana/eur/${k}`);
    assert.equal(kept.status, 200);
    assert.deepEqual(kept.body.points, before.body.points);
    assert.ok(!s.took().some((c) => c.startsWith("demo")), name);
    assert.equal(s.env.DB.raw.prepare("SELECT value FROM coingecko_ledger WHERE name = ?").get(name).value, limit);
  }
});

test("num(): what isn't a number is null, and an empty price isn't 0", () => {
  for (const v of [null, undefined, "", "  ", "abc", NaN, Infinity, {}]) assert.equal(num(v), null, String(v));
  assert.equal(num("0.0"), 0);
  assert.equal(num(0), 0);
  assert.equal(num("1.25"), 1.25);
  assert.equal(num(-3), -3);
});

test("an LST with no onchain price has no market price, rather than 0 SOL or its months-old coin price", async () => {
  const nowSec = T0 / 1000;
  const at = nowSec - 60 * DAY;
  const cg = {
    tokensMulti: async (mints) => ({ data: mints.map((m) => ({ attributes: m === DSOL ? { address: m, symbol: "dSOL", price_usd: null, coingecko_coin_id: "drift-staked-sol", total_reserve_in_usd: "414576.3", volume_usd: { h24: "0.0" } } : { address: m, price_usd: "60" } })) }),
    simplePrice: async () => ({ "drift-staked-sol": { sol: 2.102627, usd: 126, last_updated_at: at } }),
  };
  const m = (await marketOf(cg, [DSOL], "usd", nowSec)).get(DSOL);
  assert.equal(m.priceUsd, null);
  assert.equal(m.priceSol, null);
  assert.equal(m.priceCur, undefined);
  assert.deepEqual(m.staleCoin, { priceSol: 2.102627, at });
  assert.equal(m.reserveUsd, 414576.3);

  // a coin price from the last hours is still the market price
  cg.simplePrice = async () => ({ "drift-staked-sol": { sol: 1.117, usd: 67, last_updated_at: nowSec - 600 } });
  assert.equal((await marketOf(cg, [DSOL], "usd", nowSec)).get(DSOL).priceSol, 1.117);
});
