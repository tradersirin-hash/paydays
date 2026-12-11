import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore, Pacer, RewardReader } from "../public/lib/rewards.js";

test("Pacer lets a burst through, then one call per gap; refund gives a token back", () => {
  let t = 0;
  const p = new Pacer(2, 1000, () => t);
  assert.equal(p.take(), 0);
  assert.equal(p.take(), 0);
  assert.equal(p.take(), 1000);
  t = 500;
  assert.equal(p.take(), 500);
  t = 1000;
  assert.equal(p.take(), 0);
  p.refund();
  assert.equal(p.take(), 0);
  p.penalise(5000);
  assert.equal(p.take(), 6000);
});

/** A fake JSON-RPC endpoint: rewards[epoch][account] = { amount, postBalance, effectiveSlot }, times[slot] = sec. */
function fakeRpc({ rewards, times, cached = false }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const { method, params } = JSON.parse(init.body);
    calls.push(method);
    let result;
    if (method === "getInflationReward") result = params[0].map((a) => rewards[params[1].epoch]?.[a] ?? null);
    else if (method === "getBlockTime") result = times[params[0]] ?? null;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result, ...(cached ? { cached: true } : {}) }), { status: 200 });
  };
  return { fetchImpl, calls };
}

const fast = () => ({ rewardPacer: new Pacer(100, 1), timePacer: new Pacer(100, 1) });

test("RewardReader reads newest first, stores what it read and never reads it twice", async () => {
  const rewards = {
    11: { A: { amount: 2e9, postBalance: 103e9, effectiveSlot: 9000, commission: 5 } },
    10: { A: { amount: 1e9, postBalance: 101e9, effectiveSlot: 5000, commission: 5 } },
  };
  const { fetchImpl, calls } = fakeRpc({ rewards, times: { 9000: 1700000400, 5000: 1700000000 } });
  const store = new MemoryStore();
  const seen = [];
  const reader = new RewardReader({ url: "/api/rpc", store, fetchImpl, ...fast() });
  await reader.read(["A"], [11, 10, 9], { onEpoch: (e, res, time) => seen.push([e, res.A?.[0] ?? null, time?.[1] ?? null]) });
  assert.deepEqual(seen, [
    [11, 2e9, 1700000400],
    [10, 1e9, 1700000000],
    [9, null, null],
  ]);
  assert.equal(calls.filter((m) => m === "getInflationReward").length, 3);
  assert.equal(calls.filter((m) => m === "getBlockTime").length, 2);

  calls.length = 0;
  await new RewardReader({ url: "/api/rpc", store, fetchImpl, ...fast() }).read(["A"], [11, 10, 9]);
  assert.equal(calls.length, 0, "everything came from the store");
  assert.deepEqual(store.snapshot().times[11], [9000, 1700000400]);
});

test("RewardReader keeps 'no reward' only once the epoch is settled", async () => {
  const { fetchImpl, calls } = fakeRpc({ rewards: {}, times: {} });
  const store = new MemoryStore();
  const r = new RewardReader({ url: "/api/rpc", store, fetchImpl, ...fast() });
  await r.read(["A"], [20], { settled: () => false });
  assert.equal(store.reward("A", 20), undefined);
  await r.read(["A"], [20], { settled: () => true });
  assert.equal(store.reward("A", 20), null);
  assert.equal(calls.length, 2);
});

test("RewardReader gives the pacing token back when the relay answers from its store", async () => {
  const rewards = { 5: { A: { amount: 1, postBalance: 2, effectiveSlot: 3 } } };
  const { fetchImpl } = fakeRpc({ rewards, times: { 3: 100 }, cached: true });
  let t = 0;
  const rewardPacer = new Pacer(1, 10000, () => t);
  const reader = new RewardReader({ url: "/api/rpc", store: new MemoryStore(), fetchImpl, rewardPacer, timePacer: new Pacer(10, 1) });
  await reader.read(["A"], [5]);
  assert.equal(rewardPacer.take(), 0, "the token came back, so the next call needn't wait");
});

test("RewardReader reads several epochs at once but reports them in order", async () => {
  const rewards = {};
  for (let e = 1; e <= 12; e++) rewards[e] = { A: { amount: e, postBalance: 100 + e, effectiveSlot: e * 10 } };
  const base = fakeRpc({ rewards, times: {} });
  let inFlight = 0;
  let most = 0;
  const fetchImpl = async (url, init) => {
    inFlight++;
    most = Math.max(most, inFlight);
    await new Promise((r) => setTimeout(r, 5 + Math.random() * 15)); // answers come back out of order
    try {
      return await base.fetchImpl(url, init);
    } finally {
      inFlight--;
    }
  };
  const order = [];
  const reader = new RewardReader({ url: "/api/rpc", store: new MemoryStore(), fetchImpl, ...fast() });
  const epochs = [12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
  await reader.read(["A"], epochs, { concurrency: 3, onEpoch: (e) => order.push(e) });
  assert.deepEqual(order, epochs);
  assert.ok(most >= 2 && most <= 3, `at most 3 in flight, saw ${most}`);
});
