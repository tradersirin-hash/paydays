// Coingecko API client for the Worker. The key lives only here (a Worker secret); the browser never sees it.
//   pro      COINGECKO_API_KEY + COINGECKO_PLAN=pro    -> pro-api.coingecko.com, x-cg-pro-api-key (Analyst and paid plans)
//   demo     COINGECKO_API_KEY + COINGECKO_PLAN=demo   -> api.coingecko.com, x-cg-demo-api-key (free Demo key)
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

export class CoingeckoError extends Error {
  constructor(status, path, detail) {
    super(`Coingecko ${status} for ${path}${detail ? `: ${detail}` : ""}`);
    this.status = status;
    this.path = path;
  }
}

export class Coingecko {
  constructor({ key = "", plan = "pro", cache = null, fetchImpl = (...a) => fetch(...a) } = {}) {
    this.key = String(key || "").trim();
    this.mode = this.key ? (plan === "demo" ? "demo" : "pro") : "keyless";
    this.cache = cache;
    this.fetchImpl = fetchImpl;
    this.log = []; // { endpoint, cached }
  }

  /** Analyst-only endpoints (wallet balances and transfers) need a paid key. */
  get analyst() {
    return this.mode === "pro";
  }

  route(path) {
    if (this.mode === "keyless" && path.startsWith("/onchain/")) return { host: HOSTS.gtPublic, url: HOSTS.gtPublic.base + path.slice("/onchain".length) };
    const host = HOSTS[this.mode];
    return { host, url: host.base + path };
  }

  /**
   * GET a Coingecko API v3 path.
   * @param {string} path       e.g. "/coins/solana/market_chart/range"
   * @param {object} params     query parameters
   * @param {object} opts
   * @param {string} opts.tpl   endpoint template for the call log, e.g. "/coins/{id}/market_chart/range"
   * @param {number} opts.ttl   cache lifetime in seconds (0 = no cache)
   */
  async get(path, params = {}, { tpl = path, ttl = 300 } = {}) {
    const qs = new URLSearchParams(
      Object.entries(params)
        .filter(([, v]) => v !== undefined && v !== null && v !== "")
        .map(([k, v]) => [k, String(v)]),
    ).toString();
    const { host, url: base } = this.route(path);
    const url = qs ? `${base}?${qs}` : base;
    const cacheKey = `cg/${this.mode}${path}${qs ? `?${qs}` : ""}`;
    if (ttl > 0 && this.cache) {
      const hit = await this.cache.get(cacheKey);
      if (hit) {
        this.log.push({ endpoint: tpl, cached: true });
        return hit;
      }
    }
    // the keyless API asks clients to name themselves
    const headers = { accept: "application/json", "user-agent": "Paydays/1.0 (+https://paydays.tradersirin.workers.dev)" };
    if (host.header) headers[host.header] = this.key;
    let res;
    // the keyless API allows only a few calls a minute, so it gets longer pauses
    const waits = this.mode === "keyless" ? [3000, 8000, 20000] : [800, 1600];
    for (let attempt = 0; ; attempt++) {
      res = await this.fetchImpl(url, { headers });
      if ((res.status === 429 || res.status >= 500) && attempt < waits.length) {
        const after = Number(res.headers?.get?.("retry-after"));
        await new Promise((r) => setTimeout(r, after > 0 && after <= 60 ? after * 1000 : waits[attempt]));
        continue;
      }
      break;
    }
    this.log.push({ endpoint: tpl, cached: false });
    if (!res.ok) {
      let detail = "";
      try {
        detail = (await res.text()).slice(0, 160);
      } catch {}
      throw new CoingeckoError(res.status, tpl, detail);
    }
    const data = await res.json();
    if (ttl > 0 && this.cache) await this.cache.put(cacheKey, data, ttl);
    return data;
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
   * Returns [[ms, price], ...].
   */
  async marketChartRange(id, currency, fromSec, toSec, { ttl = 3600 } = {}) {
    const res = await this.get(`/coins/${id}/market_chart/range`, { vs_currency: currency, from: fromSec, to: toSec }, { tpl: "/coins/{id}/market_chart/range", ttl });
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
