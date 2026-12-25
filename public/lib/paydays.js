// The arithmetic of Paydays, with no I/O, shared by the page and the tests.

export const LAMPORTS_PER_SOL = 1e9;
export const PRICE_CHUNK_SEC = 88 * 86400; // must match the Worker
export const DAY = 86400;

export const chunkOf = (sec) => Math.floor(sec / PRICE_CHUNK_SEC);

/** Chunks needed to price every time in `secs`. */
export function chunksFor(secs) {
  return [...new Set(secs.map(chunkOf))].sort((a, b) => a - b);
}

/** Merges price chunks into one sorted list of [sec, price], dropping duplicates. */
export function mergePoints(chunks) {
  const all = chunks.flatMap((c) => c.points || []);
  all.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const p of all) if (!out.length || out[out.length - 1][0] !== p[0]) out.push(p);
  return out;
}

/** The price point nearest to `sec` (binary search): { at, price, gap } or null if there is none within 3 hours.
 * Where the points around it are a day apart (the free Coingecko plan has no hourly ones that old), it is the nearest
 * daily one, marked `daily`. */
export function nearestPrice(points, sec, maxGap = 3 * 3600) {
  if (!points.length) return null;
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid][0] < sec) lo = mid + 1;
    else hi = mid;
  }
  let best = points[lo];
  if (lo > 0 && Math.abs(points[lo - 1][0] - sec) <= Math.abs(best[0] - sec)) best = points[lo - 1];
  const gap = Math.abs(best[0] - sec);
  if (gap <= maxGap) return { at: best[0], price: best[1], gap };
  const between = lo > 0 && points[lo][0] >= sec && points[lo][0] - points[lo - 1][0] <= 25 * 3600;
  return between ? { at: best[0], price: best[1], gap, daily: true } : null;
}

/**
 * When a reward landed. `anchor` is [slot, unixSec] of a block in which that epoch's rewards were paid; rewards
 * are spread over the first blocks of the next epoch, so other slots are placed by the slot time.
 */
export function rewardTime(anchor, slot, slotMs = 400) {
  if (!anchor) return null;
  return Math.round(anchor[1] + ((slot - anchor[0]) * slotMs) / 1000);
}

/**
 * One payday per epoch with at least one reward.
 * epochs: Map(epoch -> { results: { [account]: [amount, postBalance, effectiveSlot, commission] | null }, time })
 */
export function buildPaydays(epochs, slotMs = 400) {
  const out = [];
  for (const [epoch, { results, time }] of epochs) {
    const accounts = [];
    for (const [account, r] of Object.entries(results || {})) {
      if (!r || !r[0]) continue;
      accounts.push({ account, lamports: r[0], postBalance: r[1], slot: r[2], commission: r[3] ?? null, time: rewardTime(time, r[2], slotMs) });
    }
    if (!accounts.length) continue;
    const lamports = accounts.reduce((s, a) => s + a.lamports, 0);
    const t = accounts.map((a) => a.time).filter((x) => x != null);
    out.push({
      epoch,
      time: t.length ? Math.min(...t) : null,
      lamports,
      sol: lamports / LAMPORTS_PER_SOL,
      balanceAfter: accounts.reduce((s, a) => s + a.postBalance, 0) / LAMPORTS_PER_SOL,
      accounts,
    });
  }
  return out.sort((a, b) => b.epoch - a.epoch);
}

/** Adds the price of SOL in the hour each payday landed, and its value then. */
export function valuePaydays(paydays, points) {
  return paydays.map((p) => {
    const px = p.time != null ? nearestPrice(points, p.time) : null;
    return { ...p, price: px?.price ?? null, priceAt: px?.at ?? null, daily: !!px?.daily, value: px ? p.sol * px.price : null };
  });
}

const utc = (sec) => new Date(sec * 1000);

/** The year the page sums up (UTC): this one, or from January to March the one that just ended, for its statement. */
export function reportYear(nowSec) {
  const d = utc(nowSec);
  return d.getUTCMonth() < 3 ? d.getUTCFullYear() - 1 : d.getUTCFullYear();
}

/** Totals for the last 7 days, this calendar month and the reported year (UTC), and everything loaded. */
export function totals(paydays, nowSec) {
  const now = utc(nowSec);
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000;
  const sum = (list) => ({
    count: list.length,
    sol: list.reduce((s, p) => s + p.sol, 0),
    value: list.every((p) => p.value != null) ? list.reduce((s, p) => s + p.value, 0) : null,
    partial: list.reduce((s, p) => s + (p.value ?? 0), 0), // of the priced ones only
    priced: list.filter((p) => p.value != null).length,
  });
  const timed = paydays.filter((p) => p.time != null);
  return {
    week: sum(timed.filter((p) => p.time >= nowSec - 7 * DAY)),
    month: sum(timed.filter((p) => p.time >= monthStart)),
    year: sum(paydaysInYear(timed, reportYear(nowSec))),
    all: sum(paydays),
  };
}

/** The saved result of the sample (public/data), as the page's state: its paydays, their prices and the SOL price then. */
export function savedResult(snap, prices) {
  if (!snap?.info || !prices?.points?.length || !(prices.now > 0)) return null;
  const rows = snap.rewards[snap.account] || {};
  return {
    at: Date.parse(prices.savedAt) / 1000,
    info: snap.info,
    clock: snap.clock,
    epochs: new Map(Object.keys(rows).map(Number).filter((e) => e <= snap.through).map((e) => [e, { results: { [snap.account]: rows[e] }, time: snap.times[e] || null }])),
    points: prices.points,
    nowPx: { [prices.currency]: prices.now },
  };
}

/** Paydays whose reward landed in a calendar year (UTC). */
export function paydaysInYear(paydays, year) {
  const a = Date.UTC(year, 0, 1) / 1000;
  const b = Date.UTC(year + 1, 0, 1) / 1000;
  return paydays.filter((p) => p.time != null && p.time >= a && p.time < b);
}

/**
 * Where the change in value came from over a run of paydays (newest first, all priced), up to a price `p1` now:
 *   start      what the stake was worth before the first payday in the run, at that payday's price
 *   income     each payday at its own price: what staking paid
 *   priceStart the price move since then on the stake you started with
 *   priceNew   the price move since each payday on the SOL that payday added
 *   end        start + income + priceStart + priceNew = the stake now at today's price
 * The starting balance is each account's balance just before its first payday in the run, so stake added or
 * taken out in between (rare for one account) is not separated out.
 */
export function decompose(paydays, p1) {
  const run = [...paydays].filter((p) => p.price != null).sort((a, b) => a.epoch - b.epoch);
  if (!run.length || p1 == null) return null;
  const first = new Map();
  for (const p of run) for (const a of p.accounts) if (!first.has(a.account)) first.set(a.account, { before: (a.postBalance - a.lamports) / LAMPORTS_PER_SOL, price: p.price });
  let startSol = 0;
  let start = 0;
  let priceStart = 0;
  for (const { before, price } of first.values()) {
    startSol += before;
    start += before * price;
    priceStart += before * (p1 - price);
  }
  let earnedSol = 0;
  let income = 0;
  let priceNew = 0;
  for (const p of run) {
    earnedSol += p.sol;
    income += p.sol * p.price;
    priceNew += p.sol * (p1 - p.price);
  }
  return {
    from: run[0].time,
    fromEpoch: run[0].epoch,
    toEpoch: run[run.length - 1].epoch,
    count: run.length,
    startSol,
    earnedSol,
    start,
    income,
    priceStart,
    priceNew,
    end: start + income + priceStart + priceNew,
    p0: run[0].price,
    p1,
  };
}

const iso = (sec) => (sec == null ? "" : new Date(sec * 1000).toISOString().replace(".000Z", "Z"));

/** The year-end statement as CSV: one line per payday, oldest first. */
export function statementCsv(paydays, currency, year) {
  const cur = currency.toUpperCase();
  const rows = [...paydaysInYear(paydays, year)].sort((a, b) => a.epoch - b.epoch);
  const lines = [`paid_at_utc,epoch,sol_received,sol_price_${cur},price_time_utc,value_${cur},stake_accounts`];
  for (const p of rows) {
    lines.push([iso(p.time), p.epoch, p.sol.toFixed(9), p.price ?? "", iso(p.priceAt), p.value == null ? "" : p.value.toFixed(2), p.accounts.map((a) => a.account).join(" ")].join(","));
  }
  const total = rows.reduce((s, p) => s + p.sol, 0);
  const value = rows.reduce((s, p) => s + (p.value ?? 0), 0);
  lines.push(`total,,${total.toFixed(9)},,,${value.toFixed(2)},`);
  return lines.join("\n") + "\n";
}

/** Where a stake account stands, in words for the page. */
export function stakeStateText(state) {
  return (
    {
      active: "Earning",
      activating: "Starts earning at the next payday",
      deactivating: "Unstaking: free to withdraw after the next payday",
      inactive: "Not earning: can be withdrawn",
    }[state] || state
  );
}

/**
 * Ways to turn an LST into SOL today, each with what you would get. Facts only: no route is ranked.
 *   amount    tokens held
 *   backing   { rate, solWithdrawalFee, stakeWithdrawalFee, solWithdrawRestricted, reserveSol } (SPL pools)
 *   market    { priceSol }
 */
export function lstExits(amount, backing, market) {
  const routes = [];
  if (market?.priceSol != null) routes.push({ id: "market", sol: amount * market.priceSol, when: "now" });
  if (backing?.kind === "spl" && backing.rate != null) {
    const full = amount * backing.rate;
    routes.push({
      id: "pool-sol",
      sol: full * (1 - (backing.solWithdrawalFee || 0)),
      fee: backing.solWithdrawalFee || 0,
      when: "now",
      restricted: !!backing.solWithdrawRestricted,
      enoughReserve: backing.reserveSol == null ? null : backing.reserveSol >= full,
      reserveSol: backing.reserveSol,
    });
    routes.push({ id: "pool-stake", sol: full * (1 - (backing.stakeWithdrawalFee || 0)), fee: backing.stakeWithdrawalFee || 0, when: "next-payday" });
  }
  return routes;
}

/** Market price against backing: -0.0014 means the market pays 0.14% less than what backs the token. */
export function marketGap(backing, market) {
  if (backing?.rate == null || market?.priceSol == null) return null;
  return market.priceSol / backing.rate - 1;
}

/** What an LST holding earned in the latest payday: the backing grew from prevRate to rate. */
export function lstPayday(amount, backing) {
  if (backing?.rate == null || backing?.prevRate == null) return null;
  return amount * (backing.rate - backing.prevRate);
}

/**
 * One entry per LST holding, largest first, from what was read on chain (backing: Map mint -> backing) and the
 * market data from Coingecko ({ tokens, pools }). market may be null when Coingecko didn't answer: the backing, the
 * latest payday and the stake pool's ways out still stand; only the market price, the gap and the sale route are
 * missing (and `priced` says so).
 */
export function lstItems(holdings, backing, market) {
  const tokens = market?.tokens || {};
  const pools = market?.pools || {};
  return holdings
    .map((h) => {
      const b = backing.get(h.mint) || null;
      const m = tokens[h.mint] || null;
      return {
        ...h,
        backing: b,
        market: m,
        priced: m?.priceSol != null,
        pools: pools[h.mint] || null,
        solValue: h.amount * (b?.rate ?? m?.priceSol ?? 0),
        payday: lstPayday(h.amount, b),
        gap: marketGap(b, m),
        routes: lstExits(h.amount, b, m),
      };
    })
    .sort((a, b) => b.solValue - a.solValue);
}
