// Solana reads for Paydays: plain JSON-RPC over fetch, no SDK. Runs in the Worker, in Node and in the browser.
//
// What we read, all from mainnet and read-only:
//   - stake accounts a wallet controls      getProgramAccounts on the Stake program (staker or withdrawer filter)
//   - each payday of each stake account     getInflationReward (one call per epoch covers many accounts)
//   - when that payday landed               getBlockTime of the reward's slot
//   - the epoch clock                       getEpochInfo
//   - LST balances                          getTokenAccountsByOwner (SPL Token and Token-2022)
//   - what one LST token is backed by       SPL stake pool accounts: total_lamports / pool_token_supply

export const STAKE_PROGRAM = "Stake11111111111111111111111111111111111111";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
// SPL stake pool program and the two deployments of the same code that Sanctum uses for its LSTs.
export const STAKE_POOL_PROGRAMS = {
  SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy: "SPL Stake Pool",
  SP12tWFxD9oJsVWNavTTBZvMbA6gkAmxtVgxdqvyvhY: "Sanctum single-validator pool",
  SPMBzsVUuoHA4Jm6KunbsotaahvVikZs1JyTW6iJvbn: "Sanctum multi-validator pool",
};
export const SLOTS_PER_EPOCH = 432000; // mainnet-beta: no warmup, every epoch is 432,000 slots
export const DEFAULT_SLOT_MS = 400;
const U64_MAX = "18446744073709551615";

export const RPC_DEFAULT = "https://api.mainnet-beta.solana.com";

export class RpcError extends Error {
  constructor(method, status, message, reason) {
    super(`${method}: ${message}`);
    this.method = method;
    this.status = status;
    this.detail = message; // the message alone, without the method
    this.reason = reason; // the Paydays relay's reason code, if it sent one (rpc-limit, rpc-budget, ...)
  }
}

/** One JSON-RPC call. Throws RpcError; status 429 means "slow down", callers decide whether to wait. */
export async function rpc(url, method, params = [], { fetchImpl = (...a) => fetch(...a), signal, onMeta } = {}) {
  let res;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal,
    });
  } catch (e) {
    throw new RpcError(method, 0, `network error: ${e?.message || e}`);
  }
  if (res.status === 429) throw new RpcError(method, 429, "rate limited");
  let body;
  try {
    body = await res.json();
  } catch {
    throw new RpcError(method, res.status, `HTTP ${res.status}`);
  }
  if (body.error) {
    const code = body.error.code;
    throw new RpcError(method, code === 429 || /too many/i.test(body.error.message || "") ? 429 : res.status || 500, body.error.message || String(code), body.error.reason);
  }
  onMeta?.(body);
  return body.result;
}

// ---- base58 ----

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const INDEX = Object.fromEntries([...ALPHABET].map((c, i) => [c, i]));

export function b58encode(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) + BigInt(b);
  let s = "";
  while (n > 0n) {
    s = ALPHABET[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = "1" + s;
  }
  return s;
}

export function b58decode(str) {
  let n = 0n;
  for (const c of str) {
    const v = INDEX[c];
    if (v === undefined) throw new Error("not base58");
    n = n * 58n + BigInt(v);
  }
  const out = [];
  while (n > 0n) {
    out.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of str) {
    if (c !== "1") break;
    out.unshift(0);
  }
  return Uint8Array.from(out);
}

/** A Solana address (32 bytes in base58), or null. */
export function parseAddress(s) {
  const t = String(s || "").trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(t)) return null;
  try {
    return b58decode(t).length === 32 ? t : null;
  } catch {
    return null;
  }
}

export function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---- epochs ----

export const epochStartSlot = (epoch) => epoch * SLOTS_PER_EPOCH;
export const epochOfSlot = (slot) => Math.floor(slot / SLOTS_PER_EPOCH);

export async function epochInfo(url, opts) {
  const r = await rpc(url, "getEpochInfo", [{ commitment: "confirmed" }], opts);
  return { epoch: r.epoch, slotIndex: r.slotIndex, slotsInEpoch: r.slotsInEpoch, absoluteSlot: r.absoluteSlot };
}

/** Unix seconds of a block, or null when the slot was skipped. */
export async function blockTime(url, slot, opts = {}) {
  try {
    return await rpc(url, "getBlockTime", [slot], opts);
  } catch (e) {
    if (e.status === 429 || e.status === 0) throw e;
    return null;
  }
}

/** The first produced block at or after a slot, and its time. Two calls. */
export async function firstBlockFrom(url, slot, opts) {
  const blocks = await rpc(url, "getBlocksWithLimit", [slot, 1, { commitment: "finalized" }], opts);
  if (!blocks?.length) return null;
  const t = await blockTime(url, blocks[0], opts);
  return t == null ? null : { slot: blocks[0], time: t };
}

// ---- stake accounts ----

/**
 * Stake accounts a wallet controls: those where it is the withdrawer or the staker (wallet apps set both).
 * jsonParsed gives the delegation. Two calls.
 */
export async function stakeAccountsOf(url, owner, opts) {
  const query = (offset) =>
    rpc(
      url,
      "getProgramAccounts",
      [STAKE_PROGRAM, { encoding: "jsonParsed", commitment: "confirmed", filters: [{ dataSize: 200 }, { memcmp: { offset, bytes: owner } }] }],
      opts,
    );
  const [byWithdrawer, byStaker] = await Promise.all([query(44), query(12)]);
  const seen = new Map();
  for (const a of [...byWithdrawer, ...byStaker]) if (!seen.has(a.pubkey)) seen.set(a.pubkey, parseStakeAccount(a.pubkey, a.account));
  return [...seen.values()].filter(Boolean);
}

/** A jsonParsed stake account, flattened. Null for anything that is not a stake account. */
export function parseStakeAccount(address, account) {
  if (!account || account.owner !== STAKE_PROGRAM) return null;
  const parsed = account.data?.parsed;
  if (!parsed) return null;
  const info = parsed.info || {};
  const meta = info.meta || {};
  const del = info.stake?.delegation;
  return {
    address,
    lamports: Number(account.lamports),
    type: parsed.type, // "delegated" | "initialized" | ...
    staker: meta.authorized?.staker || null,
    withdrawer: meta.authorized?.withdrawer || null,
    rentExempt: Number(meta.rentExemptReserve || 0),
    voter: del?.voter || null,
    delegated: del ? Number(del.stake) : 0,
    activationEpoch: del ? epochNum(del.activationEpoch) : null,
    deactivationEpoch: del ? epochNum(del.deactivationEpoch) : null,
  };
}

const epochNum = (v) => (v == null || String(v) === U64_MAX ? null : Number(v));

/**
 * Where a stake account stands in the current epoch. The cluster limits how much stake can warm up or cool down
 * per epoch, so "activating" and "deactivating" usually, not always, finish at the next epoch boundary.
 */
export function stakeState(acc, currentEpoch) {
  if (acc.type !== "delegated") return "inactive";
  if (acc.deactivationEpoch != null) return acc.deactivationEpoch >= currentEpoch ? "deactivating" : "inactive";
  if (acc.activationEpoch != null && acc.activationEpoch >= currentEpoch) return "activating";
  return "active";
}

/**
 * Rewards of many stake accounts for one epoch. Each entry: { amount, postBalance, effectiveSlot, commission } in
 * lamports, or null when the account earned nothing that epoch. Paid in the first blocks of the next epoch.
 */
export async function inflationRewards(url, addresses, epoch, opts = {}) {
  const res = await rpc(url, "getInflationReward", [addresses, { epoch, commitment: "finalized" }], opts);
  return addresses.map((_, i) => {
    const r = res?.[i];
    if (!r) return null;
    return { amount: Number(r.amount), postBalance: Number(r.postBalance), effectiveSlot: Number(r.effectiveSlot), commission: r.commission ?? null };
  });
}

// ---- tokens ----

/** Token balances of an owner across SPL Token and Token-2022, summed per mint (raw units as strings). */
export async function tokenBalances(url, owner, opts) {
  const query = (programId) => rpc(url, "getTokenAccountsByOwner", [owner, { programId }, { encoding: "jsonParsed", commitment: "confirmed" }], opts);
  const [a, b] = await Promise.all([query(TOKEN_PROGRAM), query(TOKEN_2022_PROGRAM).catch(() => ({ value: [] }))]);
  const byMint = new Map();
  for (const acc of [...(a?.value || []), ...(b?.value || [])]) {
    const info = acc.account?.data?.parsed?.info;
    const ta = info?.tokenAmount;
    if (!info?.mint || !ta || ta.amount === "0") continue;
    const cur = byMint.get(info.mint) || { mint: info.mint, raw: 0n, decimals: ta.decimals };
    cur.raw += BigInt(ta.amount);
    byMint.set(info.mint, cur);
  }
  return [...byMint.values()].map((t) => ({ mint: t.mint, raw: t.raw.toString(), decimals: t.decimals, amount: Number(t.raw) / 10 ** t.decimals }));
}

// ---- SPL stake pools (JitoSOL, jupSOL, hSOL, bSOL and hundreds of small LSTs) ----

class Reader {
  constructor(bytes) {
    this.b = bytes;
    this.v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.o = 0;
  }
  u8() {
    return this.b[this.o++];
  }
  u64() {
    const v = this.v.getBigUint64(this.o, true);
    this.o += 8;
    return v;
  }
  key() {
    const k = b58encode(this.b.subarray(this.o, this.o + 32));
    this.o += 32;
    return k;
  }
  skip(n) {
    this.o += n;
  }
  fee() {
    const denominator = this.u64();
    const numerator = this.u64();
    return denominator === 0n ? 0 : Number(numerator) / Number(denominator);
  }
  futureFee() {
    const tag = this.u8();
    return tag === 0 ? null : this.fee();
  }
  optionKey() {
    return this.u8() === 0 ? null : this.key();
  }
}

/**
 * Decodes an SPL stake pool account (borsh, account type 1). Fees are fractions (0.001 = 0.1%).
 * total_lamports / pool_token_supply is what one pool token is backed by, in SOL, as of last_update_epoch.
 */
export function decodeStakePool(bytes) {
  const r = new Reader(bytes);
  const accountType = r.u8();
  if (accountType !== 1) throw new Error("not a stake pool account");
  const p = {
    manager: r.key(),
    staker: r.key(),
    stakeDepositAuthority: r.key(),
  };
  r.skip(1); // withdraw bump seed
  p.validatorList = r.key();
  p.reserveStake = r.key();
  p.mint = r.key();
  p.managerFeeAccount = r.key();
  p.tokenProgram = r.key();
  p.totalLamports = r.u64();
  p.poolTokenSupply = r.u64();
  p.lastUpdateEpoch = Number(r.u64());
  r.skip(48); // lockup
  p.epochFee = r.fee();
  r.futureFee(); // next epoch fee
  r.optionKey(); // preferred deposit validator
  r.optionKey(); // preferred withdraw validator
  p.stakeDepositFee = r.fee();
  p.stakeWithdrawalFee = r.fee();
  r.futureFee(); // next stake withdrawal fee
  r.u8(); // stake referral fee
  p.solDepositAuthority = r.optionKey();
  p.solDepositFee = r.fee();
  r.u8(); // sol referral fee
  p.solWithdrawAuthority = r.optionKey();
  p.solWithdrawalFee = r.fee();
  r.futureFee(); // next sol withdrawal fee
  p.lastEpochPoolTokenSupply = r.u64();
  p.lastEpochTotalLamports = r.u64();
  return p;
}

/** SOL behind one pool token now, and at the end of the previous epoch. */
export function poolRates(p) {
  const rate = p.poolTokenSupply > 0n ? Number(p.totalLamports) / Number(p.poolTokenSupply) : null;
  const prevRate = p.lastEpochPoolTokenSupply > 0n ? Number(p.lastEpochTotalLamports) / Number(p.lastEpochPoolTokenSupply) : null;
  return { rate, prevRate };
}

/** Every stake pool of the three programs. Three calls; about 1,900 accounts of 611 bytes in late 2026. */
export async function allStakePools(url, opts) {
  const out = [];
  for (const program of Object.keys(STAKE_POOL_PROGRAMS)) {
    const accounts = await rpc(url, "getProgramAccounts", [program, { encoding: "base64", commitment: "confirmed", filters: [{ memcmp: { offset: 0, bytes: "2" } }] }], opts);
    for (const a of accounts) {
      try {
        const p = decodeStakePool(base64ToBytes(a.account.data[0]));
        if (p.poolTokenSupply === 0n) continue;
        out.push({ address: a.pubkey, program, ...p });
      } catch {
        /* not a pool account */
      }
    }
  }
  return out;
}

/** Fresh state of a few stake pools and their reserve stake accounts (lamports). One call each. */
export async function stakePoolsNow(url, poolAddresses, opts) {
  if (!poolAddresses.length) return [];
  const res = await rpc(url, "getMultipleAccounts", [poolAddresses, { encoding: "base64", commitment: "confirmed" }], opts);
  const pools = res.value.map((a, i) => {
    if (!a) return null;
    try {
      return { address: poolAddresses[i], program: a.owner, ...decodeStakePool(base64ToBytes(a.data[0])) };
    } catch {
      return null;
    }
  });
  const reserves = pools.filter(Boolean).map((p) => p.reserveStake);
  if (reserves.length) {
    const rr = await rpc(url, "getMultipleAccounts", [reserves, { encoding: "jsonParsed", commitment: "confirmed" }], opts);
    const byKey = new Map(reserves.map((k, i) => [k, rr.value[i]]));
    for (const p of pools) {
      if (!p) continue;
      const acc = byKey.get(p.reserveStake);
      const rent = Number(acc?.data?.parsed?.info?.meta?.rentExemptReserve || 0);
      p.reserveLamports = acc ? Math.max(0, Number(acc.lamports) - rent) : null;
    }
  }
  return pools;
}
