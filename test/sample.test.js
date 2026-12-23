import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { buildPaydays, reportYear, savedResult, totals, valuePaydays } from "../public/lib/paydays.js";
import { REGION_CUR, currencyDisplay, guessCurrency, pageLocale } from "../public/lib/locale.js";
import { SAMPLE_STAKE } from "../public/lib/samples.js";
import { FIAT } from "../src/fiat.js";

const read = (p) => JSON.parse(readFileSync(new URL(`../public/data/${p}`, import.meta.url), "utf8"));

test("the page sums up the year that just ended until the end of March", () => {
  const at = (...a) => Date.UTC(...a) / 1000;
  assert.equal(reportYear(at(2026, 11, 31, 23)), 2026);
  assert.equal(reportYear(at(2027, 0, 1)), 2026);
  assert.equal(reportYear(at(2027, 2, 31, 23)), 2026);
  assert.equal(reportYear(at(2027, 3, 1)), 2027);
  const mk = (time, sol) => ({ time, sol, value: sol * 10 });
  const t = totals([mk(at(2027, 0, 4), 1), mk(at(2026, 11, 31), 2), mk(at(2026, 0, 2), 3), mk(at(2025, 11, 31), 4)], at(2027, 0, 5));
  assert.deepEqual([t.year.count, t.year.sol, t.year.value], [2, 5, 50]); // 2026 only
  assert.deepEqual([t.month.count, t.month.sol], [1, 1]); // January 2027
});

test("the saved sample stands on its own: every payday priced, in every currency on offer", () => {
  const snap = read("sample.json");
  assert.equal(snap.account, SAMPLE_STAKE);
  assert.deepEqual(readdirSync(new URL("../public/data/sample-prices/", import.meta.url)).sort(), [...FIAT].map((c) => `${c}.json`).sort());
  for (const cur of FIAT) {
    const s = savedResult(snap, read(`sample-prices/${cur}.json`));
    const paydays = valuePaydays(buildPaydays(s.epochs), s.points);
    assert.ok(paydays.length > 200, cur);
    assert.ok(paydays.every((p) => p.value > 0 && Math.abs(p.priceAt - p.time) <= 3 * 3600), cur);
    const t = totals(paydays, s.at);
    assert.ok(t.year.count > 200 && t.year.value > 0 && t.week.count > 0, cur);
    assert.ok(s.nowPx[cur] > 0, cur);
  }
});

test("without its prices or its snapshot there is no saved result to show", () => {
  const snap = read("sample.json");
  assert.equal(savedResult(null, read("sample-prices/usd.json")), null);
  assert.equal(savedResult(snap, null), null);
  assert.equal(savedResult(snap, { currency: "usd", savedAt: snap.readAt, now: 0, points: [[1, 1]] }), null);
});

test("dates and numbers are written in English whatever the browser's language", () => {
  assert.equal(pageLocale(["tr-TR", "en-GB"]), "en-US");
  assert.equal(pageLocale(["en-SG", "zh"]), "en-SG");
  assert.equal(pageLocale(["en"]), "en");
  assert.equal(pageLocale([undefined]), "en-US");
  assert.equal(pageLocale([]), "en-US");
});

test("the currency follows the visitor's region, and its sign can't be mistaken for US dollars", () => {
  assert.equal(guessCurrency(["en-US", "en"]), "usd");
  assert.equal(guessCurrency(["en-MY"]), "myr");
  assert.equal(guessCurrency(["en", "de-DE"]), "eur");
  assert.equal(guessCurrency(["zh-Hant-TW"]), "twd");
  assert.equal(guessCurrency(["xx", undefined]), "usd");
  for (const c of Object.values(REGION_CUR)) assert.ok(FIAT.has(c), c);
  const write = (locale, code) => new Intl.NumberFormat(locale, { style: "currency", currency: code, currencyDisplay: currencyDisplay(locale, code), maximumFractionDigits: 0 }).format(7218);
  assert.equal(write("en-US", "USD"), "$7,218");
  assert.equal(write("en-US", "TRY"), "₺7,218");
  assert.match(write("en-US", "CAD"), /^CA\$/);
  assert.match(write("en-US", "ARS"), /^ARS/);
});
