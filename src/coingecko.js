// Coingecko API client for the Worker. The key lives only here (a Worker secret); the browser never sees it.
//   pro      COINGECKO_API_KEY + COINGECKO_PLAN=pro    -> pro-api.coingecko.com, x-cg-pro-api-key (Analyst and paid plans)
//   demo     COINGECKO_API_KEY + COINGECKO_PLAN=demo   -> api.coingecko.com, x-cg-demo-api-key (free Demo key)
//            With COINGECKO_DEMO_KEY set as well, a refused pro call is made again with it: see Coingecko.request().
//   keyless  no key                                    -> api.coingecko.com without a key; onchain paths through the
//            public GeckoTerminal API, which serves the same onchain data at a low rate
// Every call is logged by endpoint template, so each answer can say which calls produced it.
// Client code adapted from our earlier entry; the endpoint helpers below were written for Paydays.

const HOSTS = {
  pro: { base: "https://pro-api.coingecko.com/api/v3", header: "x-cg-pro-api-key" },
  demo: { base: "https://api.coingecko.com/api/v3", header: "x-cg-demo-api-key" },
  keyless: { base: "https://api.coingecko.com/api/v3", header: null },
  gtPublic: { base: "https://api.geckoterminal.com/api/v2", header: null },
};

/** Without a paid plan, price history reaches back 365 days, and a window that starts earlier is refused whole. */
const FREE_HISTORY_MS = 365 * 86400e3 - 3600e3; // an hour inside the limit
/** Its hourly points only reach back about three months; an older window comes in daily points, or is refused. */
const FREE_HOURLY_SEC = 89 * 86400;
/** After the paid key was refused, calls go straight to the Demo key; the paid one is tried again this much later. */
const RETRY_PAID_MS = 3600e3;
/** The Demo plan has 10,000 credits a month (one per answered call), shared with another project: at most half are
 * used here, and at most a tenth of that half in one UTC day, so a busy day can't use up the month. */
export const DEMO_MONTH_CREDITS = 5000;
export const DEMO_DAY_CREDITS = 500;

// Error codes that mean the key or its plan is refused, whatever the HTTP status: key missing or unknown, endpoint
// not in the plan, and a key sent to the other plan's address (both ways).
const REFUSED = new Set([10002, 10005, 10010, 10011]);

export class CoingeckoError extends Error {
  constructor(status, path, detail, code = null) {
    super(`Coingecko ${status} for ${path}${detail ? `: ${detail}` : ""}`);
    this.status = status;
    this.path = path;
    this.code = code; // Coingecko's own error code, when the answer has one
  }

  /** The key or its plan was refused, rather than the service being busy or down. */
  get refused() {
    return this.status === 401 || this.status === 403 || REFUSED.has(this.code);
  }
}

/** This project's share of the Demo plan is used up for the day or the month. */
export class BudgetError extends CoingeckoError {
  constructor(path) {
    super(429, path, "this site's share of the free Coingecko plan is used up for now");
  }
}

const ledgerTable = new WeakSet(); // databases where the table below is known to exist

/** What has to outlive one request: when the paid key was last refused, and the Demo credits used per UTC day and
 * month. Kept in D1 (a few numbers, nothing else), or in memory when there is no database. */
export class Ledger {
  constructor(db = null) {
    this.db = db;
    this.memory = new Map();
  }

  async table() {
    if (ledgerTable.has(this.db)) return;
    await this.db.prepare("CREATE TABLE IF NOT EXISTS coingecko_ledger (name TEXT PRIMARY KEY, value INTEGER NOT NULL)").run();
    ledgerTable.add(this.db);
  }

  async get(name) {
    if (!this.db) return this.memory.get(name) || 0;
    await this.table();
    return (await this.db.prepare("SELECT value FROM coingecko_ledger WHERE name = ?").bind(name).first())?.value || 0;
  }

  async set(name, value) {
    if (!this.db) return void this.memory.set(name, value);
    await this.table();
    await this.db.prepare("INSERT OR REPLACE INTO coingecko_ledger (name, value) VALUES (?, ?)").bind(name, value).run();
  }

  /** Adds one if that stays within the limit; false if it doesn't. */
  async add(name, limit) {
    if (!this.db) {
      const n = this.memory.get(name) || 0;
      if (n < limit) this.memory.set(name, n + 1);
      return n < limit;
    }
    await this.table();
    const row = await this.db
      .prepare("INSERT INTO coingecko_ledger (name, value) VALUES (?, 1) ON CONFLICT(name) DO UPDATE SET value = value + 1 WHERE value < ? RETURNING value")
      .bind(name, limit)
      .first();
    return !!row;
  }

  async takeBack(name) {
    if (!this.db) return void this.memory.set(name, (this.memory.get(name) || 1) - 1);
    await this.db.prepare("UPDATE coingecko_ledger SET value = value - 1 WHERE name = ? AND value > 0").bind(name).run();
  }
}

export class Coingecko {
  constructor({ key = "", plan = "pro", demoKey = "", cache = null, ledger = new Ledger(), now = Date.now(), fetchImpl = (...a) => fetch(...a) } = {}) {
    const main = String(key || "").trim();
    const demo = String(demoKey || "").trim() || (plan === "demo" ? main : "");
    this.keys = { pro: plan === "demo" ? "" : main, demo };
    this.mode = this.keys.pro ? "pro" : demo ? "demo" : "keyless"; // as configured; plan() is the one in use
    this.cache = cache;
    this.ledger = ledger;
    this.now = now;
    this.fetchImpl = fetchImpl;
    this.refusedAt = null; // when the paid key was last refused, 0 if it wasn't; read from the ledger when needed
    this.log = []; // { endpoint, cached }
  }

  /** The plan whose key is in use: "pro", "demo" (also when it stands in for a refused paid key) or "keyless". */
  async plan() {
    if (this.mode !== "pro" || !this.keys.demo) return this.mode;
    if (this.refusedAt == null) {
      const at = await this.ledger.get("pro-refused").catch((e) => (console.error("ledger", e?.message || e), 0));
      this.refusedAt ??= at;
    }
    return this.refusedAt ? "demo" : "pro";
  }

  async setRefusedAt(ms) {
    this.refusedAt = ms;
    await this.ledger.set("pro-refused", ms).catch((e) => console.error("ledger", e?.message || e));
  }

  /** The oldest moment (unix seconds) price history reaches without a paid plan. */
  get freeHistoryFrom() {
    return Math.ceil((this.now - FREE_HISTORY_MS) / 1000);
  }

  /** Analyst-only endpoints (wallet balances and transfers) need a paid key. */
  get analyst() {
    return this.mode === "pro";
  }

  route(plan, path) {
    if (plan === "keyless" && path.startsWith("/onchain/")) return { host: HOSTS.gtPublic, url: HOSTS.gtPublic.base + path.slice("/onchain".length) };
    const host = HOSTS[plan];
    return { host, url: host.base + path };
  }

  /**
   * GET a Coingecko API v3 path.
   * @param {string} path       e.g. "/coins/solana/market_chart/range"
   * @param {object|Function} params  query parameters, or a function of the plan in use that returns them (null: out
   *                            of that plan's reach, so nothing is asked and the answer is null)
   * @param {object} opts
   * @param {string} opts.tpl   endpoint template for the call log, e.g. "/coins/{id}/market_chart/range"
   * @param {number} opts.ttl   cache lifetime in seconds (0 = no cache)
   */
  async get(path, params = {}, { tpl = path, ttl = 300 } = {}) {
    const cacheKey = `cg${path}?${query(typeof params === "function" ? params("pro") : params)}`; // either plan's answer will do
    if (ttl > 0 && this.cache) {
      const hit = await this.cache.get(cacheKey);
      if (hit) {
        this.log.push({ endpoint: tpl, cached: true });
        return hit;
      }
    }
    const data = await this.request(path, params, tpl);
    if (ttl > 0 && this.cache && data) await this.cache.put(cacheKey, data, ttl);
    return data;
  }

  /**
   * One call with the key in use. When the paid key is refused (it ended, or its plan changed) and there is a Demo
   * key, the same call is made with that one, and the next calls go straight to it. The paid key is tried again an
   * hour later, and is back in use as soon as it is accepted.
   */
  async request(path, params, tpl) {
    const ask = typeof params === "function" ? params : () => params;
    let plan = await this.plan();
    const again = plan === "demo" && this.mode === "pro" && this.now - this.refusedAt >= RETRY_PAID_MS;
    if (plan === "pro" || again) {
      try {
        const data = await this.send("pro", path, ask("pro"), tpl);
        if (again) await this.setRefusedAt(0);
        return data;
      } catch (e) {
        if (!again && !(this.keys.demo && e?.refused)) throw e;
        await this.setRefusedAt(this.now);
        plan = "demo";
      }
    }
    const q = ask(plan);
    if (!q) return null;
    if (plan !== "demo") return this.send(plan, path, q, tpl);
    // a credit is taken before the call and given back if it wasn't answered: only answered calls cost one
    const day = new Date(this.now).toISOString().slice(0, 10);
    const names = [`demo ${day}`, `demo ${day.slice(0, 7)}`];
    if (!(await this.ledger.add(names[0], DEMO_DAY_CREDITS))) throw new BudgetError(tpl);
    if (!(await this.ledger.add(names[1], DEMO_MONTH_CREDITS))) throw new BudgetError(tpl);
    try {
      return await this.send("demo", path, q, tpl);
    } catch (e) {
      for (const n of names) await this.ledger.takeBack(n);
      throw e;
    }
  }

  /** Demo credits used this UTC month. */
  demoCreditsUsed() {
    return this.ledger.get(`demo ${new Date(this.now).toISOString().slice(0, 7)}`);
  }

  async send(plan, path, params, tpl) {
    const { host, url: base } = this.route(plan, path);
    const qs = query(params);
    const url = qs ? `${base}?${qs}` : base;
    // the keyless API asks clients to name themselves
    const headers = { accept: "application/json", "user-agent": "Paydays/1.0 (+https://paydays.tradersirin.workers.dev)" };
    if (host.header) headers[host.header] = this.keys[plan];
    let res;
    // the keyless API allows only a few calls a minute, so it gets longer pauses
    const waits = plan === "keyless" ? [3000, 8000, 20000] : [800, 1600];
    for (let attempt = 0; ; attempt++) {
      res = await this.fetchImpl(url, { headers });
      if ((res.status === 429 || res.status >= 500) && attempt < waits.length) {
        const after = Number(res.headers?.get?.("retry-after"));
        await new Promise((r) => setTimeout(r, after > 0 && after <= 60 ? after * 1000 : waits[attempt]));
        continue;
      }
      break;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new CoingeckoError(res.status, tpl, this.withoutKeys(body).slice(0, 160), errorCode(body));
    }
    this.log.push({ endpoint: tpl, cached: false });
    return res.json();
  }

  /** Text that may reach the page or a log, with our keys cut out should an answer ever repeat one. */
  withoutKeys(text) {
    return Object.values(this.keys).reduce((s, k) => (k ? s.split(k).join("[key]") : s), text);
  }

  /** Endpoints used so far, deduplicated, for the "calls behind this answer" panel. */
  calls() {
    const m = new Map();
    for (const { endpoint, cached } of this.log) {
      const c = m.get(endpoint) || { endpoint, live: 0, cached: 0 };
      c[cached ? "cached" : "live"]++;
      m.set(endpoint, c);
    }
    return [...m.values()];
  }

  // ---- coins ----

  supportedCurrencies() {
    return this.get("/simple/supported_vs_currencies", {}, { tpl: "/simple/supported_vs_currencies", ttl: 86400 });
  }

  /** Current prices: { [id]: { [cur]: price } }. */
  simplePrice(ids, currencies, { ttl = 60 } = {}) {
    return this.get("/simple/price", { ids: ids.join(","), vs_currencies: currencies.join(","), include_last_updated_at: true }, { tpl: "/simple/price", ttl });
  }

  /**
   * Price history of a coin in one currency. For a window of 2 to 90 days the API returns hourly points.
   * Returns [[ms, price], ...]. Without a paid plan the window starts at freeHistoryFrom at the earliest, and one
   * that starts more than three months ago can come in daily points (00:00 UTC) instead of hourly ones.
   */
  async marketChartRange(id, currency, fromSec, toSec, { ttl = 3600 } = {}) {
    const window = (plan) => {
      const from = plan === "pro" ? fromSec : Math.max(fromSec, this.freeHistoryFrom);
      return from < toSec ? { vs_currency: currency, from, to: toSec } : null;
    };
    const read = (params) => this.get(`/coins/${id}/market_chart/range`, params, { tpl: "/coins/{id}/market_chart/range", ttl });
    let res;
    try {
      res = await read(window);
    } catch (e) {
      if (!e?.refused || (await this.plan()) === "pro" || fromSec > this.now / 1000 - FREE_HOURLY_SEC) throw e;
      res = await read((plan) => window(plan) && { ...window(plan), interval: "daily" });
    }
    return res?.prices || [];
  }

  // ---- onchain ----

  /** Up to 30 tokens on Solana: name, symbol, image, USD price, reserve, volume, Coingecko coin id. */
  tokensMulti(mints, { ttl = 120 } = {}) {
    return this.get(`/onchain/networks/solana/tokens/multi/${mints.join(",")}`, { include: "top_pools" }, { tpl: "/onchain/networks/{network}/tokens/multi/{addresses}", ttl });
  }

  /** Pools of a token on Solana, most liquid first. */
  tokenPools(mint, { ttl = 600 } = {}) {
    return this.get(`/onchain/networks/solana/tokens/${mint}/pools`, { page: 1, include: "base_token,quote_token,dex" }, { tpl: "/onchain/networks/{network}/tokens/{address}/pools", ttl });
  }

  /** Daily candles of one pool, newest first: [[sec, o, h, l, c, v], ...]. */
  async poolOhlcvDay(pool, { limit = 365, token = "base", currency = "token", ttl = 3600 } = {}) {
    const res = await this.get(`/onchain/networks/solana/pools/${pool}/ohlcv/day`, { limit, token, currency }, { tpl: "/onchain/networks/{network}/pools/{pool_address}/ohlcv/{timeframe}", ttl });
    return res?.data?.attributes?.ohlcv_list || [];
  }

  /** Analyst: the token balances of a wallet on Solana, with USD values, in one call. */
  walletBalances(address, { ttl = 120 } = {}) {
    return this.get(`/onchain/wallets/${address}/balances`, { networks: "solana" }, { tpl: "/onchain/wallets/{address}/balances", ttl });
  }

  /** Analyst: SPL transfers into or out of a wallet, at most 30 days per window. */
  walletTransfers(address, { token, direction, from, to, ttl = 600 } = {}) {
    return this.get(`/onchain/networks/solana/wallets/${address}/transfers`, { token, direction, from, to }, { tpl: "/onchain/networks/{network}/wallets/{address}/transfers", ttl });
  }
}

const query = (params) =>
  new URLSearchParams(
    Object.entries(params)
      .filter(([, v]) => v !== undefined && v !== null && v !== "")
      .map(([k, v]) => [k, String(v)]),
  ).toString();

/** Coingecko's error code in an answer's body, which nests it as {status} or {error: {status}}; null without one. */
function errorCode(body) {
  try {
    const j = JSON.parse(body);
    return Number((j.status ?? j.error?.status)?.error_code) || null;
  } catch {
    return null;
  }
}

/** Memory cache with expiry, for local runs and tests. */
export class MemoryCache {
  constructor() {
    this.map = new Map();
  }
  async get(key) {
    const hit = this.map.get(key);
    if (!hit) return null;
    if (hit.expires < Date.now()) {
      this.map.delete(key);
      return null;
    }
    return hit.value;
  }
  async put(key, value, ttl) {
    this.map.set(key, { value, expires: Date.now() + ttl * 1000 });
  }
}

/** Workers Cache API adapter (per data centre). */
export class WorkersCache {
  constructor(cache) {
    this.cache = cache;
  }
  url(key) {
    return `https://cache.paydays.internal/${encodeURIComponent(key)}`;
  }
  async get(key) {
    const res = await this.cache.match(this.url(key));
    return res ? res.json() : null;
  }
  async put(key, value, ttl) {
    await this.cache.put(this.url(key), new Response(JSON.stringify(value), { headers: { "content-type": "application/json", "cache-control": `max-age=${ttl}` } }));
  }
}
