// A narrow, read-only Solana JSON-RPC relay for the page (POST /api/rpc).
//
// Why a relay: the public mainnet endpoint, the one that keeps reward history, refuses requests from browsers
// (any request with an Origin header) and from cloud providers. So the page sends its reads here, and the Worker
// forwards them to SOLANA_RPC_URL (a keyed endpoint, set as a secret). Run locally with Node, it forwards to the
// public endpoint, which serves plain server requests.
//
// Only the reads Paydays needs are allowed, each with its shape checked. What can never change once it happened
// is kept in D1 and served from there: a stake account's reward for a finished epoch, and the time of a block.
// Current account state is kept for a minute, so a sample opened many times costs one read.
//
// A keyed endpoint has a monthly allowance (Helius free: 1M credits; getProgramAccounts costs 10, other reads 1).
// So upstream reads are counted: per visitor in this Worker's memory (never stored), and per UTC day in D1 (a
// count, nothing else). Past either limit the relay answers 503 and the page offers its saved sample.
// The endpoint URL can carry a key, so it never appears in an answer or a log: see redact().

export const PUBLIC_RPC = "https://api.mainnet-beta.solana.com";
export const DAILY_CREDITS = 25000; // about 775k a month at most, under the 1M allowance; RPC_DAILY_CREDITS overrides
export const VISITOR_CREDITS = 1500; // per visitor per 10 minutes: a new address since January costs about 250
const VISITOR_WINDOW_MS = 10 * 60e3;
const CREDITS = { getProgramAccounts: 10 };
const STATE_TTL = 60; // seconds: account state reads served from the cache
const STATE_READS = new Set(["getAccountInfo", "getMultipleAccounts", "getTokenAccountsByOwner", "getProgramAccounts"]);
const STAKE = "Stake11111111111111111111111111111111111111";
const TOKEN_PROGRAMS = new Set(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]);
const ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const isAddr = (v) => typeof v === "string" && ADDR.test(v);
const isInt = (v) => Number.isInteger(v) && v >= 0;

export class RelayError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

/** Throws RelayError(400) unless the call is one of the reads Paydays makes. */
export function checkCall(method, params) {
  const p = Array.isArray(params) ? params : [];
  const cfg = p[p.length - 1] && typeof p[p.length - 1] === "object" && !Array.isArray(p[p.length - 1]) ? p[p.length - 1] : {};
  const bad = (why) => {
    throw new RelayError(400, "rpc-not-allowed", `${method}: ${why}`);
  };
  switch (method) {
    case "getEpochInfo":
      return;
    case "getAccountInfo":
      if (!isAddr(p[0])) bad("needs an address");
      return;
    case "getMultipleAccounts":
      if (!Array.isArray(p[0]) || !p[0].length || p[0].length > 100 || !p[0].every(isAddr)) bad("needs 1 to 100 addresses");
      return;
    case "getTokenAccountsByOwner":
      if (!isAddr(p[0]) || !TOKEN_PROGRAMS.has(p[1]?.programId)) bad("needs an owner and a token program");
      return;
    case "getProgramAccounts": {
      // only stake accounts filtered by their staker or withdrawer
      const f = cfg.filters || [];
      const memcmp = f.find((x) => x.memcmp)?.memcmp;
      if (p[0] !== STAKE || !memcmp || ![12, 44].includes(memcmp.offset) || !isAddr(memcmp.bytes)) bad("only stake accounts of one staker or withdrawer");
      return;
    }
    case "getInflationReward":
      if (!Array.isArray(p[0]) || !p[0].length || p[0].length > 90 || !p[0].every(isAddr) || !isInt(cfg.epoch)) bad("needs 1 to 90 addresses and an epoch");
      return;
    case "getBlockTime":
      if (!isInt(p[0])) bad("needs a slot");
      return;
    default:
      bad("not a read Paydays makes");
  }
}

/**
 * Text that may reach the page or a log, without the endpoint: its URL, its path and every query value are cut
 * out, and so is anything that looks like a key (`api-key=...`).
 */
export function redact(text, url) {
  let s = String(text ?? "");
  if (url) {
    const parts = [url, url.replace(/\/+$/, "")];
    try {
      const u = new URL(url);
      parts.push(u.href, `${u.origin}${u.pathname}`, u.search.slice(1), ...u.searchParams.values(), ...u.pathname.split("/").filter((p) => p.length >= 12));
    } catch {
      // not a URL: the whole string is cut out
    }
    for (const p of parts.filter((x) => x && x.length >= 6).sort((a, b) => b.length - a.length)) s = s.split(p).join("[endpoint]");
  }
  return s.replace(/((?:api[-_]?)?key|token|secret)=[^&\s"'<>]+/gi, "$1=[hidden]");
}

const visitors = new Map(); // visitor -> { start, credits }; this Worker instance's memory only
const dailyTable = new WeakSet(); // databases where the daily count table is known to exist

/** Counts an upstream read against the visitor's and the day's allowance; throws RelayError(503) past either. */
async function spend(ctx, method) {
  if (!ctx.rpcCustom) return; // the public endpoint has its own limits and no allowance to use up
  const credits = CREDITS[method] || 1;
  if (ctx.visitor) {
    let v = visitors.get(ctx.visitor);
    if (!v || ctx.now - v.start > VISITOR_WINDOW_MS) {
      if (visitors.size > 10000) visitors.clear();
      v = { start: ctx.now, credits: 0 };
      visitors.set(ctx.visitor, v);
    }
    if (v.credits + credits > VISITOR_CREDITS) throw new RelayError(503, "rpc-limit", "You've made a lot of Solana reads in the last few minutes. Please try again in ten minutes, or see the sample.");
    v.credits += credits;
  }
  if (!ctx.db) return;
  if (!dailyTable.has(ctx.db)) {
    await ctx.db.prepare("CREATE TABLE IF NOT EXISTS rpc_daily (day TEXT PRIMARY KEY, credits INTEGER NOT NULL)").run();
    dailyTable.add(ctx.db);
  }
  const day = new Date(ctx.now).toISOString().slice(0, 10);
  const limit = Number(ctx.env?.RPC_DAILY_CREDITS) || DAILY_CREDITS;
  const row = await ctx.db
    .prepare("INSERT INTO rpc_daily (day, credits) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET credits = credits + excluded.credits RETURNING credits")
    .bind(day, credits)
    .first();
  if (row && row.credits > limit) throw new RelayError(503, "rpc-budget", "Paydays has used today's share of Solana reads. Please try again tomorrow (from 00:00 UTC), or see the sample.");
}

async function upstream(ctx, method, params) {
  const url = ctx.rpcUrl;
  await spend(ctx, method);
  let res;
  try {
    res = await ctx.fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  } catch (e) {
    throw new RelayError(502, "rpc-unreachable", `Solana RPC unreachable: ${redact(e?.message || e, url)}`);
  }
  if (res.status === 429) throw new RelayError(429, "rpc-busy", "The Solana endpoint asks us to slow down.");
  const body = await res.json().catch(() => null);
  if (!body) throw new RelayError(502, "rpc-bad-answer", `Solana RPC answered HTTP ${res.status}`);
  if (body.error) {
    const msg = redact(body.error.message || body.error.code, url);
    if (body.error.code === 429 || /too many/i.test(msg)) throw new RelayError(429, "rpc-busy", msg);
    if (res.status === 401 || res.status === 403 || /blocked|forbidden|unauthori[sz]ed|api key/i.test(msg)) throw new RelayError(503, "rpc-refused", `The Solana endpoint refused this server (${msg}). Set SOLANA_RPC_URL to a keyed endpoint.`);
    return { error: { code: body.error.code, message: msg } };
  }
  return { result: body.result };
}

/** Account state: the same read within a minute is answered from the cache (key: a hash of the call). */
async function stateRead(ctx, method, params) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([method, params])));
  const key = `rpc/state/${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  const hit = await ctx.cache.get(key);
  if (hit) return { result: hit.result, cached: true };
  const out = await upstream(ctx, method, params);
  if (!out.error) await ctx.cache.put(key, { result: out.result }, STATE_TTL);
  return out;
}

async function currentEpoch(ctx) {
  const hit = await ctx.cache.get("rpc/epoch");
  if (hit) return hit;
  const { result } = await upstream(ctx, "getEpochInfo", [{ commitment: "confirmed" }]);
  if (result) await ctx.cache.put("rpc/epoch", result, 15);
  return result;
}

/** One JSON-RPC call through the relay: { result } or { error } like the RPC itself. */
export async function relay(ctx, method, params) {
  checkCall(method, params);
  if (method === "getEpochInfo") {
    const r = await currentEpoch(ctx);
    return { result: r };
  }
  if (method === "getInflationReward" && ctx.db) return inflationReward(ctx, params);
  if (method === "getBlockTime" && ctx.db) {
    const slot = params[0];
    const row = await ctx.db.prepare("SELECT time FROM block_times WHERE slot = ?").bind(slot).first();
    if (row) return { result: row.time, cached: true };
    const out = await upstream(ctx, method, params);
    if (out.result != null) await ctx.db.prepare("INSERT OR IGNORE INTO block_times (slot, time) VALUES (?, ?)").bind(slot, out.result).run();
    return out;
  }
  if (STATE_READS.has(method)) return stateRead(ctx, method, params);
  return upstream(ctx, method, params);
}

/** getInflationReward with finished epochs served from D1; only the accounts not stored yet go upstream. */
async function inflationReward(ctx, params) {
  const addrs = params[0];
  const cfg = params[1];
  const epoch = cfg.epoch;
  const rows = await ctx.db
    .prepare(`SELECT account, amount, post_balance, effective_slot, commission FROM rewards WHERE epoch = ? AND account IN (${addrs.map(() => "?").join(",")})`)
    .bind(epoch, ...addrs)
    .all();
  const have = new Map((rows.results || []).map((r) => [r.account, r]));
  const missing = addrs.filter((a) => !have.has(a));
  if (missing.length) {
    const out = await upstream(ctx, "getInflationReward", [missing, cfg]);
    if (out.error) return out;
    const clock = await currentEpoch(ctx).catch(() => null);
    // "no reward" is final once the epoch is well behind; right after a boundary payouts may still be landing
    const settled = clock && (epoch < clock.epoch - 1 || (epoch === clock.epoch - 1 && clock.slotIndex > 20000));
    const fresh = [];
    missing.forEach((a, i) => {
      const r = out.result?.[i];
      const row = r ? { account: a, amount: r.amount, post_balance: r.postBalance, effective_slot: r.effectiveSlot, commission: r.commission ?? null } : { account: a, amount: null };
      have.set(a, row);
      if (r || settled) fresh.push(row);
    });
    if (fresh.length) {
      const st = ctx.db.prepare("INSERT OR REPLACE INTO rewards (account, epoch, amount, post_balance, effective_slot, commission) VALUES (?, ?, ?, ?, ?, ?)");
      await ctx.db.batch(fresh.map((r) => st.bind(r.account, epoch, r.amount, r.post_balance ?? null, r.effective_slot ?? null, r.commission ?? null)));
    }
  }
  return {
    cached: !missing.length,
    result: addrs.map((a) => {
      const r = have.get(a);
      return r && r.amount != null ? { epoch, amount: r.amount, postBalance: r.post_balance, effectiveSlot: r.effective_slot, commission: r.commission } : null;
    }),
  };
}
