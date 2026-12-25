// The market side of LSTs, from the Coingecko API: what the market pays for each token, in SOL and in the
// user's currency, and how much SOL-paired liquidity it has. The on-chain side (what each token is backed by)
// is read in the browser from the stake pool accounts (public/lib/lst.js).

export const WSOL_MINT = "So11111111111111111111111111111111111111112";

/** A coin price older than this is not used: some LSTs stop trading on the markets Coingecko aggregates, and their
 * coin price then stays where it was. The price from the token's onchain pools stands in, if they have one. */
export const STALE_SEC = 6 * 3600;

/** A number, or null for anything that isn't one: Coingecko sends null for a price it doesn't have, which isn't 0. */
export const num = (v) => {
  if (v == null || (typeof v === "string" && !v.trim())) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * Onchain token data (name, symbol, image, USD price, liquidity, volume) for every mint; for the ones Coingecko
 * also lists as coins, their price aggregated across markets in SOL and in the user's currency.
 */
export async function marketOf(cg, mints, currency, nowSec = Math.floor(Date.now() / 1000)) {
  const out = new Map();
  for (let i = 0; i < mints.length; i += 29) {
    const batch = mints.slice(i, i + 29);
    const res = await cg.tokensMulti([...batch, WSOL_MINT]);
    const wsol = (res?.data || []).find((d) => d.attributes?.address === WSOL_MINT);
    const solUsd = num(wsol?.attributes?.price_usd);
    for (const d of res?.data || []) {
      const a = d.attributes || {};
      if (!batch.includes(a.address)) continue;
      const priceUsd = num(a.price_usd);
      out.set(a.address, {
        symbol: a.symbol || null,
        name: a.name || null,
        image: a.image_url && a.image_url !== "missing.png" ? a.image_url : null,
        coinId: a.coingecko_coin_id || null,
        priceUsd,
        priceSol: priceUsd != null && solUsd ? priceUsd / solUsd : null,
        priceSource: "onchain",
        reserveUsd: num(a.total_reserve_in_usd),
        volume24hUsd: num(a.volume_usd?.h24),
      });
    }
  }
  const listed = [...out.values()].filter((m) => m.coinId);
  if (listed.length) {
    const ids = [...new Set(listed.map((m) => m.coinId))];
    const px = await cg.simplePrice(ids, [...new Set(["sol", "usd", currency])]);
    for (const m of out.values()) {
      const p = m.coinId && px?.[m.coinId];
      if (!p || !num(p.sol)) continue;
      const at = p.last_updated_at || null;
      if (at && nowSec - at > STALE_SEC) {
        m.staleCoin = { priceSol: num(p.sol), at };
        continue;
      }
      m.priceSol = num(p.sol);
      m.priceUsd = num(p.usd) ?? m.priceUsd;
      m.priceCur = num(p[currency]);
      m.priceSource = "coin";
      m.priceUpdatedAt = at;
    }
  }
  return out;
}

/** The SOL-paired pools of one LST with their liquidity, most liquid first (at most five). */
export async function solPoolsOf(cg, mint) {
  const res = await cg.tokenPools(mint);
  const included = new Map((res?.included || []).map((x) => [x.id, x]));
  const pools = [];
  for (const p of res?.data || []) {
    const a = p.attributes || {};
    const base = p.relationships?.base_token?.data?.id;
    const quote = p.relationships?.quote_token?.data?.id;
    const other = base === `solana_${mint}` ? quote : quote === `solana_${mint}` ? base : null;
    if (other !== `solana_${WSOL_MINT}`) continue;
    const dexId = p.relationships?.dex?.data?.id;
    const dex = included.get(dexId)?.attributes?.name || dexId || null;
    const priceInSol = base === `solana_${mint}` ? num(a.base_token_price_quote_token) : num(a.quote_token_price_base_token);
    pools.push({ address: a.address, name: a.name, dex, reserveUsd: num(a.reserve_in_usd), volume24hUsd: num(a.volume_usd?.h24), priceInSol });
  }
  return pools.sort((x, y) => (y.reserveUsd || 0) - (x.reserveUsd || 0)).slice(0, 5);
}
