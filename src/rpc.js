// A narrow, read-only Solana JSON-RPC relay for the page (POST /api/rpc).
//
// Why a relay: the public mainnet endpoint, the one that keeps reward history, refuses requests from browsers
// (any request with an Origin header) and from cloud providers. So the page sends its reads here, and the Worker
// forwards them to SOLANA_RPC_URL (a keyed endpoint, set as a secret). Run locally with Node, it forwards to the
// public endpoint, which serves plain server requests.
//
// Only the reads Paydays needs are allowed, each with its shape checked. What can never change once it happened
// is kept in D1 and served from there: a stake account's reward for a finished epoch, and the time of a block.

export const PUBLIC_RPC = "https://api.mainnet-beta.solana.com";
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

async function upstream(ctx, method, params) {
  const url = ctx.rpcUrl;
  let res;
  try {
    res = await ctx.fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  } catch (e) {
    throw new RelayError(502, "rpc-unreachable", `Solana RPC unreachable: ${e?.message || e}`);
  }
  if (res.status === 429) throw new RelayError(429, "rpc-busy", "The Solana endpoint asks us to slow down.");
  const body = await res.json().catch(() => null);
  if (!body) throw new RelayError(502, "rpc-bad-answer", `Solana RPC answered HTTP ${res.status}`);
  if (body.error) {
    const msg = String(body.error.message || body.error.code);
    if (body.error.code === 429 || /too many/i.test(msg)) throw new RelayError(429, "rpc-busy", msg);
    if (res.status === 403 || /blocked|forbidden/i.test(msg)) throw new RelayError(503, "rpc-refused", `The Solana endpoint refused this server (${msg}). Set SOLANA_RPC_URL to a keyed endpoint.`);
    return { error: body.error };
  }
  return { result: body.result };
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
