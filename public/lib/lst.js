// LSTs on chain: which tokens are liquid staking tokens, and what one token is backed by right now.
//   SPL stake pools (JitoSOL, jupSOL, hSOL, bSOL and about 1,750 smaller ones): total_lamports / pool_token_supply,
//     plus the pool's withdrawal fees, whether SOL withdrawals need its permission, and the SOL in its reserve.
//   mSOL: the msol_price field of Marinade's state account.
//   INF: a pool of many LSTs, so no single backing number; only its market price is shown.

import { base64ToBytes, rpc, stakePoolsNow, poolRates } from "./solana.js";

export const MSOL_MINT = "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So";
export const MARINADE_STATE = "8szGkuLTAux9XMgZ2vtY39jVSowEcpBfFfD8hXSEqdGC";
export const INF_MINT = "5oVNBeEEQvYi1cX3ir8Dx5n1P7pdxydbGF2X4TxVusJm";
const MSOL_PRICE_OFFSET = 512; // Marinade State.msol_price: u64, SOL per mSOL times 2^32

let registry = null;
let registryDate = null;

/** mint -> { kind, pool, program }. The pool list (160 KB) loads only when a wallet holds tokens. */
export async function lstRegistry() {
  if (registry) return registry;
  const { POOLS, PROGRAMS, REGISTRY_DATE } = await import("./lst-registry.js");
  const map = new Map();
  for (const row of POOLS.split("|")) {
    const [mint, pool, prog] = row.split(":");
    map.set(mint, { kind: "spl", pool, program: PROGRAMS[Number(prog)] });
  }
  map.set(MSOL_MINT, { kind: "marinade", pool: MARINADE_STATE, program: "MarBmsSgKXdrN1egZf5sqe1TMai9K1rChYNDJgjq7aD" });
  map.set(INF_MINT, { kind: "multi", pool: null, program: "5ocnV1qiCgaQR8Jb8xWnVbApfaygJ8tNoZfgPwsgx9kx" });
  registry = map;
  registryDate = REGISTRY_DATE;
  return registry;
}

export const registryInfo = () => ({ size: registry?.size ?? null, date: registryDate });

/** Backing of LSTs now: mint -> { kind, pool, rate (SOL per token), prevRate, fees, reserveSol, ... }. */
export async function backingOf(url, mints, opts) {
  const reg = await lstRegistry();
  const out = new Map();
  const spl = mints.filter((m) => reg.get(m)?.kind === "spl");
  for (let i = 0; i < spl.length; i += 50) {
    const part = spl.slice(i, i + 50);
    const pools = await stakePoolsNow(url, part.map((m) => reg.get(m).pool), opts);
    part.forEach((mint, j) => {
      const p = pools[j];
      if (!p || p.mint !== mint) return;
      const { rate, prevRate } = poolRates(p);
      out.set(mint, {
        kind: "spl",
        pool: p.address,
        program: p.program,
        rate,
        prevRate,
        epoch: p.lastUpdateEpoch,
        totalSol: Number(p.totalLamports) / 1e9,
        epochFee: p.epochFee,
        solWithdrawalFee: p.solWithdrawalFee,
        stakeWithdrawalFee: p.stakeWithdrawalFee,
        solWithdrawRestricted: !!p.solWithdrawAuthority,
        reserveSol: p.reserveLamports == null ? null : p.reserveLamports / 1e9,
      });
    });
  }
  if (mints.includes(MSOL_MINT)) {
    const acc = await rpc(url, "getAccountInfo", [MARINADE_STATE, { encoding: "base64", commitment: "confirmed" }], opts);
    const bytes = acc?.value ? base64ToBytes(acc.value.data[0]) : null;
    if (bytes && bytes.length >= MSOL_PRICE_OFFSET + 8) {
      const raw = new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(MSOL_PRICE_OFFSET, true);
      const rate = Number(raw) / 2 ** 32;
      // a check on the layout: one mSOL has always been worth between 1 and 3 SOL
      if (rate > 1 && rate < 3) out.set(MSOL_MINT, { kind: "marinade", pool: MARINADE_STATE, rate, prevRate: null, epoch: null });
    }
  }
  return out;
}
