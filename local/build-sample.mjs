// Saves the sample stake account's result to public/data, so the page opens on it at once and never empty:
//   sample.json              its paydays, read from mainnet (rewards and the time each one landed)
//   sample-prices/<cur>.json the Coingecko hourly point each payday is valued at, and the SOL price at saving time
// The page dates this result, shows it first, and replaces it with a live reading when both services answer.
// Usage: npm run sample   (reads .env for COINGECKO_API_KEY; the last 30 epochs, about 3 to 15 seconds for each new
// one on the public Solana endpoint, then about 6 price calls per currency)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { RPC_DEFAULT, epochInfo, parseStakeAccount, rpc } from "../public/lib/solana.js";
import { MemoryStore, RewardReader } from "../public/lib/rewards.js";
import { chunksFor, mergePoints, nearestPrice } from "../public/lib/paydays.js";
import { SAMPLE_STAKE } from "../public/lib/samples.js";
import { Coingecko, MemoryCache } from "../src/coingecko.js";
import { FIAT } from "../src/fiat.js";
import { priceChunk } from "../src/worker.js";

const back = Number(process.argv[2] || 30);
const file = new URL("../public/data/sample.json", import.meta.url);
const seed = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
const store = new MemoryStore(seed);
const url = process.env.SOLANA_RPC_URL || RPC_DEFAULT;

// ---- paydays ----
const clock = { ...(await epochInfo(url)), at: Date.now() };
const top = clock.epoch - 1;
const settled = (e) => e < top || clock.slotIndex > 20000;
const epochs = Array.from({ length: back }, (_, i) => top - i);
const reader = new RewardReader({ url, store });
const acc = await rpc(url, "getAccountInfo", [SAMPLE_STAKE, { encoding: "jsonParsed", commitment: "confirmed" }]);
const info = parseStakeAccount(SAMPLE_STAKE, acc.value);
await reader.read([SAMPLE_STAKE], epochs, { settled });
console.log(`paydays: through epoch ${top}, ${reader.calls.getInflationReward} reward calls, ${reader.calls.getBlockTime} time calls`);

// ---- prices ----
const nowMs = Date.now();
const landed = Object.keys(store.rewards[SAMPLE_STAKE] || {}).filter((e) => store.rewards[SAMPLE_STAKE][e]).map((e) => store.times[e]?.[1]);
if (landed.some((t) => !t)) throw new Error("a payday has no time yet; run again");
const ctx = { now: nowMs, db: null, cg: new Coingecko({ key: process.env.COINGECKO_API_KEY, plan: process.env.COINGECKO_PLAN || "pro", cache: new MemoryCache() }) };
const curs = [...FIAT];
const px = (await ctx.cg.simplePrice(["solana"], curs, { ttl: 0 })).solana;
const dir = new URL("../public/data/sample-prices/", import.meta.url);
mkdirSync(dir, { recursive: true });
const savedAt = new Date(nowMs).toISOString();
for (const cur of curs) {
  const chunks = [];
  for (const k of chunksFor(landed)) chunks.push(await priceChunk(ctx, "solana", cur, k));
  const points = mergePoints(chunks);
  const used = new Map();
  for (const t of landed) {
    const p = nearestPrice(points, t);
    if (!p || p.daily) throw new Error(`no hourly ${cur} price near ${new Date(t * 1000).toISOString()}`);
    used.set(p.at, p.price);
  }
  if (!(px[cur] > 0)) throw new Error(`no ${cur} price now`);
  writeFileSync(new URL(`${cur}.json`, dir), JSON.stringify({ currency: cur, savedAt, now: px[cur], points: [...used].sort((a, b) => a[0] - b[0]) }));
}
writeFileSync(file, JSON.stringify({ account: SAMPLE_STAKE, readAt: savedAt, clock, info, through: top, ...store.snapshot() }));
console.log(`prices: ${landed.length} paydays in ${curs.length} currencies, saved ${savedAt}`);
