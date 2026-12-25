// Paydays (Cloudflare Worker): serves the page in public/ and a small API over the Coingecko API, so the key stays
// here as a secret. D1 keeps the hourly price history in 88-day chunks: a chunk that has ended never changes, so
// it is fetched from Coingecko once and then served to everyone.
//
// Solana reads are made by the page and relayed through /api/rpc (src/rpc.js): a short list of read-only calls,
// forwarded to SOLANA_RPC_URL, with finished epochs' rewards and block times kept in D1. The Worker keeps no
// record of which address anyone looked up: D1 holds public chain data keyed by stake account, nothing else.

import { BudgetError, Coingecko, CoingeckoError, DEMO_MONTH_CREDITS, Ledger, WorkersCache } from "./coingecko.js";
import { FIAT, fiatName } from "./fiat.js";
import { marketOf, solPoolsOf } from "./market.js";
import { PUBLIC_RPC, RelayError, redact, relay } from "./rpc.js";

export const VERSION = "1.0.0";
export const PRICE_CHUNK_SEC = 88 * 86400; // the API returns hourly points for windows up to 90 days
const COINS = new Set(["solana"]);
const WARM_CURRENCIES = ["usd", "eur", "try"];
// How old the open chunk may get before it is fetched again: on a visit, and by the cron. The free plan's credits
// are few (see DEMO_MONTH_CREDITS), and its points are hourly, so there a visit refreshes it hourly at most.
const MAX_AGE_MS = { paid: { visit: 10 * 60e3, cron: 10 * 60e3 }, free: { visit: 60 * 60e3, cron: 6 * 3600e3 } };

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) return handle(request, context(env, ctx));
    return env.ASSETS.fetch(request);
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(tick(context(env, ctx)).catch((e) => console.error("tick", e?.message || e)));
  },
};

/** Everything a handler needs. Tests and the local runner pass their own cache, clock and fetch. */
export function context(env) {
  const cache = env.__cache || new WorkersCache(caches.default);
  const fetchImpl = env.__fetch || ((...a) => fetch(...a));
  return {
    env,
    db: env.DB,
    cache,
    fetchImpl,
    now: env.__now ? env.__now() : Date.now(),
    rpcUrl: env.SOLANA_RPC_URL || PUBLIC_RPC,
    // "custom" = a keyed endpoint with its own (higher) limits; the public one paces reward reads
    rpcCustom: !!env.SOLANA_RPC_URL && env.SOLANA_RPC_URL.replace(/\/+$/, "") !== PUBLIC_RPC,
    cg: new Coingecko({
      key: env.COINGECKO_API_KEY,
      plan: env.COINGECKO_PLAN || "pro",
      demoKey: env.COINGECKO_DEMO_KEY,
      cache,
      ledger: new Ledger(env.DB),
      now: env.__now ? env.__now() : Date.now(),
      fetchImpl,
    }),
  };
}

export async function handle(request, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  const q = url.searchParams;
  try {
    if (path === "/api/rpc" && request.method === "POST") return rpcCall(ctx, request);
    if (request.method !== "GET" && request.method !== "HEAD") throw new HttpError(405, "method-not-allowed");
    let m;
    if (path === "/api/health") return json(await health(ctx));
    if (path === "/api/currencies") return json(await currencies(ctx), 200, 86400);
    if (path === "/api/now") return json(await now(ctx, currency(q.get("currency"))), 200, 60);
    if (path === "/api/market") return json(await market(ctx, q.get("mints"), currency(q.get("currency")), q.get("pools")), 200, 60);
    if ((m = /^\/api\/prices\/([a-z0-9-]+)\/([a-z]+)\/(\d+)$/.exec(path))) {
      const out = await priceChunk(ctx, m[1], currency(m[2]), Number(m[3]));
      return json(out, 200, out.closed ? 31536000 : 600);
    }
    throw new HttpError(404, "not-found");
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.code, message: e.message }, e.status);
    if (e instanceof CoingeckoError) return json({ error: "coingecko", message: e.message, status: e.status }, 502);
    console.error(redact(e?.stack || e, ctx.rpcUrl));
    return json({ error: "internal", message: redact(e?.message || e, ctx.rpcUrl) }, 500);
  }
}

// ---- helpers ----

function json(body, status = 200, maxAge = 0) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": status === 200 && maxAge ? `public, max-age=${maxAge}` : "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function currency(v) {
  const c = String(v || "usd").toLowerCase();
  if (!FIAT.has(c)) throw new HttpError(400, "bad-currency", `Unsupported currency: ${c}`);
  return c;
}

const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

// ---- Solana relay ----

/** POST /api/rpc with one JSON-RPC request; answers like the RPC itself (HTTP 429 when the endpoint is busy). */
async function rpcCall(ctx, request) {
  const body = await request.json().catch(() => null);
  const id = body?.id ?? 1;
  if (!body || typeof body.method !== "string") return json({ jsonrpc: "2.0", id, error: { code: -32600, message: "invalid request" } }, 400);
  try {
    // the visitor's address is used only to count their reads in memory (see src/rpc.js), never stored
    const out = await relay({ ...ctx, visitor: request.headers.get("cf-connecting-ip") }, body.method, body.params || []);
    return json({ jsonrpc: "2.0", id, ...out });
  } catch (e) {
    if (e instanceof RelayError) return json({ jsonrpc: "2.0", id, error: { code: e.status === 429 ? 429 : -32000, message: e.message, reason: e.code } }, e.status);
    throw e;
  }
}

// ---- prices ----

/**
 * Hourly prices of a coin in one currency for one 88-day chunk (chunk k covers [k, k+1) x 88 days since 1970).
 * One Coingecko call per chunk, kept in D1; a chunk that has ended is never fetched again.
 *
 * Without a paid plan Coingecko's history is shorter, so for an old chunk that isn't in D1 yet:
 *   - prices reach back 365 days: `missingBefore` (unix seconds) says from when on there are any;
 *   - hourly ones reach back about three months: before that the points can be daily.
 * Such a chunk is kept as open, so a paid key completes it, but the free plan doesn't ask for it again. And what is
 * kept is only added to, never replaced: a later answer of the free plan can be shorter or coarser.
 */
export async function priceChunk(ctx, coin, cur, k, reader = "visit") {
  if (!COINS.has(coin)) throw new HttpError(400, "bad-coin");
  const nowSec = Math.floor(ctx.now / 1000);
  const start = k * PRICE_CHUNK_SEC;
  const end = start + PRICE_CHUNK_SEC;
  if (start > nowSec || start < Date.UTC(2020, 0, 1) / 1000) throw new HttpError(400, "bad-chunk");
  const from = start - 3600;
  const to = Math.min(end + 3600, nowSec);
  const settledAt = end + 4 * 3600; // from here on the chunk's last hour is in
  const ended = nowSec > settledAt;
  const free = async () => (await ctx.cg.plan()) !== "pro";
  const answer = (points, closed, fetchedAt, calls) => {
    const first = points[0]?.[0] ?? end;
    return { coin, currency: cur, chunk: k, from: start, to: end, closed, ...(!closed && ended && first > start + 3600 ? { missingBefore: first } : {}), fetchedAt, points, calls };
  };
  let row = null;
  let stored = null;
  if (ctx.db) {
    row = await ctx.db.prepare("SELECT points, closed, fetched_at FROM prices WHERE coin = ? AND currency = ? AND chunk = ?").bind(coin, cur, k).first();
    if (row) stored = () => answer(JSON.parse(row.points), !!row.closed, row.fetched_at, [{ endpoint: "/coins/{id}/market_chart/range", live: 0, cached: 1 }]);
    const final = async () => ended && (from < ctx.cg.freeHistoryFrom || row.fetched_at > settledAt * 1000); // all the free plan has
    if (row && (row.closed || row.fetched_at > ctx.now - MAX_AGE_MS[(await free()) ? "free" : "paid"][reader] || ((await free()) && (await final())))) return stored();
  }
  let raw;
  try {
    raw = await ctx.cg.marketChartRange(coin, cur, from, to, { ttl: 0 });
  } catch (e) {
    if (e instanceof BudgetError && stored) return stored();
    throw e;
  }
  let points = raw.filter((p) => Number.isFinite(p[1])).map(([ms, p]) => [Math.round(ms / 1000), Number(p.toPrecision(8))]);
  let closed = ended && points.length > 0;
  if (await free()) {
    if (row) {
      const kept = JSON.parse(row.points).slice(0, -1); // the last one was the price at that moment, not an hour's
      points = [...kept, ...points.filter((p) => !kept.length || p[0] > kept[kept.length - 1][0])];
    }
    const hourly = points.every((p, i) => !i || p[0] - points[i - 1][0] < 12 * 3600);
    closed = closed && hourly && points[0][0] <= start + 3600;
  }
  if (ctx.db && points.length) {
    await ctx.db
      .prepare("INSERT OR REPLACE INTO prices (coin, currency, chunk, points, closed, fetched_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(coin, cur, k, JSON.stringify(points), closed ? 1 : 0, ctx.now)
      .run();
  }
  return answer(points, closed, ctx.now, ctx.cg.calls());
}

/** SOL now, in the user's currency and in USD. */
export async function now(ctx, cur) {
  const px = await ctx.cg.simplePrice(["solana"], [...new Set(["usd", cur])], { ttl: 60 });
  const s = px?.solana || {};
  return { currency: cur, sol: { [cur]: s[cur] ?? null, usd: s.usd ?? null, updatedAt: s.last_updated_at || null }, calls: ctx.cg.calls() };
}

export async function currencies(ctx) {
  const list = await ctx.cg.supportedCurrencies();
  return { currencies: (list || []).filter((c) => FIAT.has(c)).map((code) => ({ code, name: fiatName(code) })), calls: ctx.cg.calls() };
}

// ---- LSTs ----

/** Market data for up to 30 LST mints, and the SOL-paired pools of the first few (`pools`, at most 6). */
export async function market(ctx, mintsParam, cur, poolsParam) {
  const mints = [...new Set(String(mintsParam || "").split(",").filter((m) => MINT.test(m)))].slice(0, 30);
  if (!mints.length) throw new HttpError(400, "no-mints");
  const poolMints = String(poolsParam || "").split(",").filter((m) => mints.includes(m)).slice(0, 6);
  const [mk, solPx] = await Promise.all([marketOf(ctx.cg, mints, cur, Math.floor(ctx.now / 1000)), ctx.cg.simplePrice(["solana"], [...new Set(["usd", cur])], { ttl: 60 })]);
  const pools = {};
  for (const mint of poolMints) {
    try {
      pools[mint] = await solPoolsOf(ctx.cg, mint);
    } catch {
      pools[mint] = null;
    }
  }
  return {
    currency: cur,
    sol: { [cur]: solPx?.solana?.[cur] ?? null, usd: solPx?.solana?.usd ?? null },
    tokens: Object.fromEntries(mints.map((m) => [m, mk.get(m) || null])),
    pools,
    calls: ctx.cg.calls(),
  };
}

// ---- health ----

async function health(ctx) {
  let stored = null;
  if (ctx.db) stored = await ctx.db.prepare("SELECT (SELECT COUNT(*) FROM prices) AS priceChunks, (SELECT COUNT(*) FROM rewards) AS rewards, (SELECT COUNT(*) FROM block_times) AS blockTimes").first();
  // which plan answers now, and whether a Demo key is there to take over; never a key
  const demo = { key: !!ctx.cg.keys.demo, creditsThisMonth: ctx.db ? await ctx.cg.demoCreditsUsed() : null, limit: DEMO_MONTH_CREDITS };
  return { ok: true, version: VERSION, coingecko: await ctx.cg.plan(), coingeckoDemo: demo, solana: ctx.rpcCustom ? "custom" : "public", stored };
}

// ---- cron ----

/** Every 30 minutes: keep the newest price chunk of the most used currencies fresh, so first visits are quick. On the
 * free plan a chunk is only fetched again once it is six hours old: about 370 credits a month instead of 4,500. */
export async function tick(ctx) {
  const k = Math.floor(ctx.now / 1000 / PRICE_CHUNK_SEC);
  for (const cur of WARM_CURRENCIES) {
    try {
      await priceChunk(ctx, "solana", cur, k, "cron");
    } catch (e) {
      console.error("warm", cur, e?.message || e);
    }
  }
}
