// Reads the sample stake account's paydays from mainnet and saves them to public/data/sample.json, so the
// sample opens at once instead of waiting on the public endpoint's pace. The page still reads any newer epochs
// live. Usage: node local/build-sample.mjs [epochs-back=200]   (about 3 seconds per epoch)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { RPC_DEFAULT, epochInfo, parseStakeAccount, rpc } from "../public/lib/solana.js";
import { MemoryStore, RewardReader } from "../public/lib/rewards.js";
import { SAMPLE_STAKE } from "../public/lib/samples.js";

const back = Number(process.argv[2] || 200);
const file = new URL("../public/data/sample.json", import.meta.url);
const seed = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
const store = new MemoryStore(seed);
const url = process.env.SOLANA_RPC_URL || RPC_DEFAULT;
const clock = await epochInfo(url);
const top = clock.epoch - 1;
const epochs = [];
for (let e = top; e > top - back; e--) epochs.push(e);
const reader = new RewardReader({ url, store });
let n = 0;
const acc = await rpc(url, "getAccountInfo", [SAMPLE_STAKE, { encoding: "jsonParsed", commitment: "confirmed" }]);
const info = parseStakeAccount(SAMPLE_STAKE, acc.value);
const save = () => writeFileSync(file, JSON.stringify({ account: SAMPLE_STAKE, readAt: new Date().toISOString(), clock: { ...clock, at: Date.now() }, info, through: top, ...store.snapshot() }));
await reader.read([SAMPLE_STAKE], epochs, {
  settled: (e) => e < top || clock.slotIndex > 20000,
  onEpoch: (e, res) => {
    if (++n % 10 === 0) {
      save();
      console.log(`${n}/${epochs.length} epoch ${e}`);
    }
  },
});
save();
console.log(`done: ${n} epochs, ${reader.calls.getInflationReward} reward calls, ${reader.calls.getBlockTime} time calls`);
