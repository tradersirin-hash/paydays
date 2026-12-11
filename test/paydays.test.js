import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPaydays, chunkOf, chunksFor, decompose, lstExits, lstItems, lstPayday, marketGap, mergePoints, nearestPrice, paydaysInYear, PRICE_CHUNK_SEC, rewardTime, statementCsv, totals, valuePaydays } from "../public/lib/paydays.js";

const H = 3600;
const T0 = Date.UTC(2026, 0, 1) / 1000; // 1 Jan 2026 00:00 UTC

test("price chunks cover a time range and merge in order without duplicates", () => {
  assert.equal(chunkOf(PRICE_CHUNK_SEC * 3 + 5), 3);
  assert.deepEqual(chunksFor([PRICE_CHUNK_SEC * 2 + 1, PRICE_CHUNK_SEC * 2 + 9, PRICE_CHUNK_SEC * 4]), [2, 4]);
  const merged = mergePoints([{ points: [[3, 30], [4, 40]] }, { points: [[1, 10], [3, 30]] }]);
  assert.deepEqual(merged, [[1, 10], [3, 30], [4, 40]]);
});

test("nearestPrice picks the closest hourly point, and none when the gap is too wide", () => {
  const pts = [[T0, 100], [T0 + H, 110], [T0 + 2 * H, 120]];
  assert.equal(nearestPrice(pts, T0 + 20 * 60).price, 100);
  assert.equal(nearestPrice(pts, T0 + 40 * 60).price, 110);
  assert.equal(nearestPrice(pts, T0 + 2 * H + 10).price, 120);
  assert.equal(nearestPrice(pts, T0 + 6 * H), null);
  assert.equal(nearestPrice([], T0), null);
});

test("rewardTime places a reward by its slot relative to the epoch's anchor block", () => {
  assert.equal(rewardTime([1000, T0], 1000, 400), T0);
  assert.equal(rewardTime([1000, T0], 1250, 400), T0 + 100);
  assert.equal(rewardTime(null, 1250, 400), null);
});

// epoch -> { results: { account: [amount, postBalance, slot, commission] | null }, time: [slot, sec] }
function epochs() {
  return new Map([
    [10, { results: { A: [1e9, 101e9, 5000, 5], B: null }, time: [5000, T0 + 10 * H] }],
    [11, { results: { A: [2e9, 103e9, 9000, 5], B: [5e8, 10.5e9, 9010, 5] }, time: [9000, T0 + 40 * H] }],
    [12, { results: { A: null, B: null }, time: null }], // no reward: not a payday
  ]);
}

test("buildPaydays makes one payday per epoch with a reward, newest first, summing accounts", () => {
  const p = buildPaydays(epochs(), 400);
  assert.deepEqual(
    p.map((x) => [x.epoch, x.sol, x.accounts.length]),
    [
      [11, 2.5, 2],
      [10, 1, 1],
    ],
  );
  assert.equal(p[0].time, T0 + 40 * H);
  assert.equal(p[0].balanceAfter, 113.5);
});

test("valuePaydays prices each payday in the hour it landed", () => {
  const points = [[T0 + 10 * H, 100], [T0 + 40 * H, 200]];
  const v = valuePaydays(buildPaydays(epochs(), 400), points);
  assert.deepEqual(
    v.map((x) => [x.epoch, x.price, x.value]),
    [
      [11, 200, 500],
      [10, 100, 100],
    ],
  );
});

test("totals split the last 7 days, this month and this year (UTC)", () => {
  const mk = (epoch, time, sol, value) => ({ epoch, time, sol, value, accounts: [] });
  const now = Date.UTC(2026, 11, 11, 12) / 1000;
  const list = [mk(5, now - 2 * 86400, 1, 10), mk(4, now - 12 * 86400, 2, 20), mk(3, Date.UTC(2026, 0, 5) / 1000, 3, 30), mk(2, Date.UTC(2025, 11, 30) / 1000, 4, 40)];
  const t = totals(list, now);
  assert.deepEqual([t.week.count, t.week.sol, t.week.value], [1, 1, 10]);
  assert.deepEqual([t.month.count, t.month.sol], [1, 1]);
  assert.deepEqual([t.year.count, t.year.sol, t.year.value], [3, 6, 60]);
  assert.equal(t.all.count, 4);
  assert.equal(paydaysInYear(list, 2025).length, 1);
});

test("decompose: start + staking income + price effects = the stake now at today's price", () => {
  const points = [[T0 + 10 * H, 100], [T0 + 40 * H, 200]];
  const paydays = valuePaydays(buildPaydays(epochs(), 400), points);
  const p1 = 150;
  const d = decompose(paydays, p1);
  // A had 100 SOL before its first payday (at 100), B had 10 SOL before its first payday (at 200)
  assert.equal(d.startSol, 110);
  assert.equal(d.start, 100 * 100 + 10 * 200);
  assert.equal(d.earnedSol, 3.5);
  assert.equal(d.income, 1 * 100 + 2.5 * 200);
  const nowSol = d.startSol + d.earnedSol;
  assert.ok(Math.abs(d.end - nowSol * p1) < 1e-6);
  assert.equal(decompose(paydays, null), null);
});

test("statementCsv lists the year's paydays oldest first with a total line", () => {
  const points = [[T0 + 10 * H, 100], [T0 + 40 * H, 200]];
  const csv = statementCsv(valuePaydays(buildPaydays(epochs(), 400), points), "eur", 2026).trim().split("\n");
  assert.equal(csv[0], "paid_at_utc,epoch,sol_received,sol_price_EUR,price_time_utc,value_EUR,stake_accounts");
  assert.equal(csv[1], "2026-01-01T10:00:00Z,10,1.000000000,100,2026-01-01T10:00:00Z,100.00,A");
  assert.equal(csv[2], "2026-01-02T16:00:00Z,11,2.500000000,200,2026-01-02T16:00:00Z,500.00,A B");
  assert.equal(csv[3], "total,,3.500000000,,,600.00,");
});

test("LST exits: market, SOL from the pool and stake from the pool, each with its fee and limits", () => {
  const backing = { kind: "spl", rate: 1.3, prevRate: 1.2998, solWithdrawalFee: 0.001, stakeWithdrawalFee: 0.002, solWithdrawRestricted: false, reserveSol: 100 };
  const routes = lstExits(100, backing, { priceSol: 1.29 });
  assert.deepEqual(
    routes.map((r) => r.id),
    ["market", "pool-sol", "pool-stake"],
  );
  assert.ok(Math.abs(routes[0].sol - 129) < 1e-9);
  assert.ok(Math.abs(routes[1].sol - 130 * 0.999) < 1e-9);
  assert.equal(routes[1].enoughReserve, false);
  assert.ok(Math.abs(routes[2].sol - 130 * 0.998) < 1e-9);
  assert.ok(Math.abs(marketGap(backing, { priceSol: 1.29 }) - (1.29 / 1.3 - 1)) < 1e-12);
  assert.ok(Math.abs(lstPayday(100, backing) - 0.02) < 1e-9);
  assert.deepEqual(lstExits(5, { kind: "marinade", rate: 1.4 }, null), []);
});

test("without Coingecko's prices an LST still shows its backing, latest payday and the stake pool's ways out", () => {
  const bsol = "bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1";
  const jito = "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn";
  const holdings = [
    { mint: jito, amount: 2 },
    { mint: bsol, amount: 946.1244 },
  ];
  const backing = new Map([[bsol, { kind: "spl", rate: 1.330534, prevRate: 1.330352, solWithdrawalFee: 0.001, stakeWithdrawalFee: 0.001, reserveSol: 2788.7 }]]);

  const bare = lstItems(holdings, backing, null);
  assert.deepEqual(bare.map((x) => x.mint), [bsol, jito]); // largest first, by what backs it
  const b = bare[0];
  assert.equal(b.priced, false);
  assert.equal(b.gap, null);
  assert.ok(Math.abs(b.solValue - 946.1244 * 1.330534) < 1e-9);
  assert.ok(Math.abs(b.payday - 946.1244 * 0.000182) < 1e-9);
  assert.deepEqual(b.routes.map((r) => r.id), ["pool-sol", "pool-stake"]);
  assert.ok(Math.abs(b.routes[0].sol - 946.1244 * 1.330534 * 0.999) < 1e-9);
  assert.equal(b.routes[0].enoughReserve, true);
  assert.equal(bare[1].backing, null); // not read: no routes, no value, but still listed
  assert.deepEqual(bare[1].routes, []);

  const market = { tokens: { [bsol]: { priceSol: 1.329053, symbol: "bSOL" }, [jito]: { priceSol: 1.25, symbol: "JitoSOL" } }, pools: { [bsol]: [{ name: "bSOL / SOL", reserveUsd: 331040 }] } };
  const priced = lstItems(holdings, backing, market);
  assert.equal(priced[0].priced, true);
  assert.deepEqual(priced[0].routes.map((r) => r.id), ["market", "pool-sol", "pool-stake"]);
  assert.ok(Math.abs(priced[0].gap - (1.329053 / 1.330534 - 1)) < 1e-12);
  assert.equal(priced[0].pools.length, 1);
  assert.deepEqual(priced[1].routes.map((r) => r.id), ["market"]);
});
