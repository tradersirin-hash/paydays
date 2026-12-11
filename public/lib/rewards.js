// Reads paydays from Solana, newest first, at the pace the free public endpoint allows.
//
// getInflationReward is the only way to read a stake account's reward for a past epoch, and it is a slow call:
// the public endpoint (api.mainnet-beta.solana.com, which keeps reward history) answers about one every two to
// three seconds after a short burst; a keyed endpoint answers several a second. So the reader asks for the newest
// epochs first, hands each result to the page as soon as it lands, and keeps every finished epoch in a store so
// it is never read twice. Calls the server's relay answers from its own store don't count against the pace.

import { RpcError, blockTime, inflationRewards } from "./solana.js";

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new DOMException("aborted", "AbortError"));
    });
  });

/** A token bucket: `burst` calls at once, then one every `gapMs`. */
export class Pacer {
  constructor(burst, gapMs, now = () => Date.now()) {
    this.tokens = burst;
    this.burst = burst;
    this.gapMs = gapMs;
    this.now = now;
    this.last = now();
  }
  refill() {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + (t - this.last) / this.gapMs);
    this.last = t;
  }
  /** ms to wait before the next call (0 = go now); takes the token when it returns 0. */
  take() {
    this.refill();
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return 0;
    }
    return Math.ceil((1 - this.tokens) * this.gapMs);
  }
  /** A call that never reached the chain (served from the relay's store) gives its token back. */
  refund() {
    this.tokens = Math.min(this.burst, this.tokens + 1);
  }
  /** After a 429: empty the bucket so the next call waits a while. */
  penalise(ms) {
    this.tokens = -ms / this.gapMs;
    this.last = this.now();
  }
}

/**
 * store: { reward(account, epoch) -> row | null (no reward) | undefined (unknown),
 *          putReward(account, epoch, row|null), time(epoch) -> [slot, unixSec] | undefined, putTime(epoch, [slot, t]) }
 * row: [amountLamports, postBalanceLamports, effectiveSlot, commission]
 */
export class RewardReader {
  constructor({ url, store, fetchImpl, rewardPacer = new Pacer(4, 2600), timePacer = new Pacer(8, 1100) }) {
    this.url = url;
    this.store = store;
    this.opts = fetchImpl ? { fetchImpl } : {};
    this.rewardPacer = rewardPacer;
    this.timePacer = timePacer;
    this.calls = { getInflationReward: 0, getBlockTime: 0 };
  }

  async paced(pacer, fn, signal) {
    for (let attempt = 0; ; attempt++) {
      const wait = pacer.take();
      if (wait > 0) {
        await sleep(wait, signal);
        continue;
      }
      try {
        return await fn();
      } catch (e) {
        // 503: the server can't reach Solana at all (no endpoint set up); waiting won't help
        if (!(e instanceof RpcError) || e.status === 503 || attempt >= 6) throw e;
        // 429: the endpoint wants a pause; a network error: try again a little later
        pacer.penalise(e.status === 429 ? 8000 + attempt * 4000 : 2000 * (attempt + 1));
      }
    }
  }

  /**
   * Reads `epochs` (newest first) for `accounts`. Calls onEpoch(epoch, { [account]: row|null }, time) for every
   * epoch, cached or fresh, in order. `settled(epoch)` says whether "no reward" is final for that epoch yet.
   */
  async read(accounts, epochs, { onEpoch, settled = () => true, signal, concurrency = 1 } = {}) {
    // up to `concurrency` epochs in flight; onEpoch still sees them in the order given
    const done = new Map();
    let next = 0;
    let shown = 0;
    let failed = false;
    const worker = async () => {
      while (next < epochs.length && !failed) {
        const i = next++;
        try {
          done.set(i, await this.readEpoch(accounts, epochs[i], settled, signal));
        } catch (e) {
          failed = true;
          throw e;
        }
        for (; done.has(shown); shown++) {
          const [e, result, time] = done.get(shown);
          done.delete(shown);
          onEpoch?.(e, result, time);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, epochs.length)) }, worker));
  }

  /** One epoch: [epoch, { [account]: row|null }, [slot, unixSec] | null]. */
  async readEpoch(accounts, e, settled, signal) {
    if (signal?.aborted) throw new DOMException("aborted", "AbortError");
    const result = {};
    const missing = [];
    for (const a of accounts) {
      const r = this.store.reward(a, e);
      if (r === undefined) missing.push(a);
      else result[a] = r;
    }
    if (missing.length) {
      let cached = false;
      const res = await this.paced(this.rewardPacer, () => inflationRewards(this.url, missing, e, { ...this.opts, onMeta: (b) => (cached = !!b.cached) }), signal);
      this.calls.getInflationReward++;
      if (cached) this.rewardPacer.refund();
      missing.forEach((a, i) => {
        const r = res[i];
        const row = r ? [r.amount, r.postBalance, r.effectiveSlot, r.commission] : null;
        result[a] = row;
        if (r || settled(e)) this.store.putReward(a, e, row);
      });
    }
    let time = this.store.time(e);
    const paid = Object.values(result).find((r) => r);
    if (!time && paid) {
      try {
        let cached = false;
        const t = await this.paced(this.timePacer, () => blockTime(this.url, paid[2], { ...this.opts, onMeta: (b) => (cached = !!b.cached) }), signal);
        this.calls.getBlockTime++;
        if (cached) this.timePacer.refund();
        if (t != null) {
          time = [paid[2], t];
          this.store.putTime(e, time);
        }
      } catch (err) {
        if (err?.name === "AbortError") throw err;
      }
    }
    return [e, result, time || null];
  }
}

/** A store in memory, optionally seeded from a saved snapshot ({ rewards: {account: {epoch: row}}, times }). */
export class MemoryStore {
  constructor(seed = {}) {
    this.rewards = seed.rewards || {};
    this.times = seed.times || {};
  }
  reward(a, e) {
    const m = this.rewards[a];
    return m && e in m ? m[e] : undefined;
  }
  putReward(a, e, row) {
    (this.rewards[a] ||= {})[e] = row;
  }
  time(e) {
    return this.times[e];
  }
  putTime(e, t) {
    this.times[e] = t;
  }
  snapshot() {
    return { rewards: this.rewards, times: this.times };
  }
}
