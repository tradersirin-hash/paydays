// Fills a running site's D1 with the hourly prices of a whole year in every currency, so that they are there whatever
// Coingecko plan is in use later (the free one has hourly prices for recent months only, and none older than a year).
// It only opens the site's own /api/prices addresses, like a visitor would: a window that is stored costs nothing.
//
//   node local/fill-prices.mjs                          says what it would do
//   node local/fill-prices.mjs URL --run                does it, one window at a time
//   ... --year 2026   --currencies eur,inr   --ended    (--ended: leave out the window that is still open)
import { chunkOf } from "../public/lib/paydays.js";
import { FIAT } from "../src/fiat.js";

const args = process.argv.slice(2);
const arg = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);
const base = args.find((a) => /^https?:/.test(a))?.replace(/\/+$/, "");
const nowSec = Math.floor(Date.now() / 1000);
const year = Number(arg("--year", new Date().getUTCFullYear()));
const curs = arg("--currencies", [...FIAT].join(",")).split(",").filter((c) => FIAT.has(c));
const openChunk = chunkOf(nowSec);
const chunks = [];
for (let k = chunkOf(Date.UTC(year, 0, 1) / 1000 - 3 * 86400); k <= Math.min(chunkOf(Date.UTC(year + 1, 0, 1) / 1000 - 1), openChunk); k++) if (k < openChunk || !args.includes("--ended")) chunks.push(k);
console.log(`${year}: ${curs.length} currencies x ${chunks.length} windows (${chunks.join(", ")}) = at most ${curs.length * chunks.length} calls`);
if (!base || !args.includes("--run")) process.exit(0);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const health = async () => (await fetch(`${base}/api/health`)).json();
const before = await health();
if (before.coingecko !== "pro") throw new Error(`the site is on the ${before.coingecko} plan: this needs the paid one`);
const t0 = Date.now();
const n = { fetched: 0, stored: 0, failed: [] };
let inARow = 0;
for (const cur of curs)
  for (const k of chunks) {
    let why = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await wait(5000 * attempt);
      try {
        const res = await fetch(`${base}/api/prices/solana/${cur}/${k}`);
        const j = await res.json();
        const hourly = j.points?.length > 1 && j.points.every((p, i) => !i || p[0] - j.points[i - 1][0] < 12 * 3600);
        why = !res.ok ? `HTTP ${res.status}` : k < openChunk && !j.closed ? "not whole" : !hourly ? "not hourly" : "";
        if (!why) {
          n[j.calls?.[0]?.live ? "fetched" : "stored"]++;
          break;
        }
      } catch (e) {
        why = e.message;
      }
    }
    if (why) n.failed.push(`${cur} ${k}: ${why}`);
    inARow = why ? inARow + 1 : 0;
    if (inARow >= 3) throw new Error(`stopped, three failures in a row: ${n.failed.slice(-3).join("; ")}`);
    await wait(400);
  }
console.log(`${n.fetched} fetched from Coingecko, ${n.stored} already stored, ${n.failed.length} failed, ${Math.round((Date.now() - t0) / 1000)} s`);
for (const f of n.failed) console.log(`  ${f}`);
console.log(`windows stored: ${before.stored?.priceChunks} -> ${(await health()).stored?.priceChunks}`);
