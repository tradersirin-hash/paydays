// Paydays: the page. Solana mainnet is read through the Paydays server's read-only relay (/api/rpc), because the
// public endpoint refuses browsers; prices come from the Coingecko API through the same server, which keeps the key.

import { SLOTS_PER_EPOCH, STAKE_PROGRAM, epochInfo, parseAddress, parseStakeAccount, rpc, stakeAccountsOf, stakeState, tokenBalances } from "./lib/solana.js";
import { MemoryStore, Pacer, RewardReader } from "./lib/rewards.js";
import { backingOf, lstRegistry, registryInfo } from "./lib/lst.js";
import { chunksFor, decompose, lstItems, mergePoints, paydaysInYear, reportYear, savedResult, statementCsv, stakeStateText, totals, valuePaydays, buildPaydays, DAY } from "./lib/paydays.js";
import { currencyDisplay, guessCurrency, pageLocale } from "./lib/locale.js";
import { SAMPLE_LST, SAMPLE_STAKE } from "./lib/samples.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const short = (a) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "");
const explorer = (a) => `https://explorer.solana.com/address/${a}`;
const safeStorage = {
  get(k) {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, v);
    } catch {}
  },
};

const RPC_URL = "/api/rpc";
// the relay's own limits (src/rpc.js): its message says what happened and when to try again
const LIMITS = new Set(["rpc-limit", "rpc-budget"]);
let SERVER = { solana: "public" }; // from /api/health: "custom" = a keyed endpoint that answers fast
let serverReady = Promise.resolve();
const HISTORY_DAYS = 90; // at least this far back, and always back to 1 January
const MAX_EPOCHS = 330; // enough in March for all of last year at a payday a day

// ---------- formatting ----------

const LANGS = navigator.languages?.length ? navigator.languages : [navigator.language];
const LOCALE = pageLocale(LANGS);
let CUR = "usd";
const signs = {}; // currency -> how its sign is written
const curFormat = (opts) => new Intl.NumberFormat(LOCALE, { style: "currency", currency: CUR.toUpperCase(), currencyDisplay: (signs[CUR] ||= currencyDisplay(LOCALE, CUR.toUpperCase())), ...opts });
const fmtCur = (v, opts = {}) => {
  if (v == null || !Number.isFinite(v)) return "–";
  const abs = Math.abs(v);
  const digits = opts.digits ?? (abs >= 1000 ? 0 : abs >= 1 ? 2 : abs >= 0.01 ? 2 : 4);
  try {
    return curFormat({ maximumFractionDigits: digits, minimumFractionDigits: Math.min(digits, 2) }).format(v);
  } catch {
    return `${v.toFixed(digits)} ${CUR.toUpperCase()}`;
  }
};
const fmtCompact = (v) => {
  try {
    return curFormat({ notation: "compact", maximumFractionDigits: 1 }).format(v);
  } catch {
    return String(Math.round(v));
  }
};
const fmtSol = (v, d) => {
  if (v == null || !Number.isFinite(v)) return "–";
  const abs = Math.abs(v);
  const digits = d ?? (abs >= 1000 ? 2 : abs >= 10 ? 3 : abs >= 0.01 ? 4 : 6);
  return `${v.toLocaleString(LOCALE, { maximumFractionDigits: digits, minimumFractionDigits: Math.min(digits, 2) })} SOL`;
};
const fmtNum = (v, d = 6) => (v == null ? "–" : v.toLocaleString(LOCALE, { maximumFractionDigits: d }));
const fmtPct = (v, d = 2) => (v == null ? "–" : `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toLocaleString(LOCALE, { minimumFractionDigits: d, maximumFractionDigits: d })}%`);
const fmtUsd = (v) => (v == null ? "–" : new Intl.NumberFormat(LOCALE, { style: "currency", currency: "USD", notation: v >= 1e6 ? "compact" : "standard", maximumFractionDigits: v >= 1e6 ? 1 : 0 }).format(v));
const fmtDate = (sec, withTime = true, timeZone) => // the visitor's own time zone unless one is given
  sec == null ? "–" : new Intl.DateTimeFormat(LOCALE, withTime ? { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone } : { day: "numeric", month: "short", year: "numeric", timeZone }).format(new Date(sec * 1000));
const fmtUtcHour = (sec) => (sec == null ? "–" : `${new Date(sec * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`);
const fmtDur = (ms) => {
  if (ms == null || ms < 0) return "soon";
  const h = Math.floor(ms / 3600e3);
  const m = Math.floor((ms % 3600e3) / 60e3);
  return h >= 24 ? `${Math.floor(h / 24)} d ${h % 24} h` : h > 0 ? `${h} h ${m} min` : `${m} min`;
};

// ---------- state ----------

const S = {
  run: 0,
  abort: null,
  home: false, // the sample shown under the address box, before anyone has looked anything up
  saved: null, // { at, failed } while the sample is shown from its saved result rather than a live reading
  address: null,
  info: null,
  clock: null,
  slotMs: 400,
  epochs: new Map(),
  plan: [],
  read: 0,
  paused: null,
  points: [],
  chunks: new Map(),
  nowPx: null,
  lst: null,
  unit: "cur",
  selected: null,
  rpcCalls: {},
  cgCalls: new Map(),
};

const rpcOpts = {
  fetchImpl: (u, init) => {
    try {
      const m = JSON.parse(init.body).method;
      S.rpcCalls[m] = (S.rpcCalls[m] || 0) + 1;
    } catch {}
    return fetch(u, init);
  },
};

function noteCalls(calls) {
  for (const c of calls || []) {
    const cur = S.cgCalls.get(c.endpoint) || { live: 0, cached: 0 };
    cur.live += c.live || 0;
    cur.cached += c.cached || 0;
    S.cgCalls.set(c.endpoint, cur);
  }
}

async function api(path) {
  const r = await fetch(path);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.message || `HTTP ${r.status}`);
  noteCalls(j.calls);
  return j;
}

// ---------- store: finished epochs stay in this browser ----------

class LocalStore extends MemoryStore {
  constructor() {
    super();
    this.loaded = new Set();
    this.dirty = new Set();
    try {
      Object.assign(this.times, JSON.parse(safeStorage.get("pd1:t") || "{}"));
    } catch {}
  }
  load(a) {
    if (this.loaded.has(a)) return;
    this.loaded.add(a);
    try {
      const saved = JSON.parse(safeStorage.get(`pd1:r:${a}`) || "{}");
      this.rewards[a] = { ...saved, ...(this.rewards[a] || {}) };
    } catch {}
  }
  seed(snapshot) {
    for (const [a, m] of Object.entries(snapshot.rewards || {})) {
      this.load(a);
      this.rewards[a] = { ...m, ...this.rewards[a] };
    }
    for (const [e, t] of Object.entries(snapshot.times || {})) if (!this.times[e]) this.times[e] = t;
  }
  reward(a, e) {
    this.load(a);
    return super.reward(a, e);
  }
  putReward(a, e, row) {
    this.load(a);
    super.putReward(a, e, row);
    this.dirty.add(a);
    this.flush();
  }
  putTime(e, t) {
    super.putTime(e, t);
    this.dirty.add("#t");
    this.flush();
  }
  flush() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      for (const a of this.dirty) {
        if (a === "#t") safeStorage.set("pd1:t", JSON.stringify(this.times));
        else safeStorage.set(`pd1:r:${a}`, JSON.stringify(this.rewards[a] || {}));
      }
      this.dirty.clear();
    }, 800);
  }
}
const store = new LocalStore();
let sampleLoaded = null;
function loadSample() {
  sampleLoaded ||= fetch("/data/sample.json")
    .then((r) => (r.ok ? r.json() : null))
    .then((snap) => {
      if (snap) store.seed(snap);
      measureSlotMs();
      return snap;
    })
    .catch(() => null);
  return sampleLoaded;
}

/** Recent slot time from the newest epoch anchors we know. It changes: slots took about 400 ms until mid-2026
 * and about 214 ms since November 2026, so epochs went from about two days to about one. */
function measureSlotMs() {
  const anchors = Object.entries(store.times)
    .map(([e, t]) => [Number(e), t[0], t[1]])
    .sort((a, b) => b[0] - a[0]);
  if (anchors.length < 2) return;
  const a = anchors[Math.min(anchors.length - 1, 5)];
  const b = anchors[0];
  const ms = ((b[2] - a[2]) * 1000) / (b[1] - a[1]);
  if (ms > 100 && ms < 800) S.slotMs = ms;
  const hours = (SLOTS_PER_EPOCH * S.slotMs) / 3600e3;
  $("cadence").textContent = hours < 30 ? "about once a day" : hours < 42 ? `about every ${Math.round(hours)} hours` : "about every two days";
}

/** The first epoch paid at or after `sec`, from the payday times we know; older ones are estimated. */
function epochFrom(sec, lastPaid) {
  const known = Object.entries(store.times)
    .map(([e, t]) => [Number(e), t[1]])
    .sort((a, b) => a[0] - b[0]);
  const after = known.find(([, t]) => t >= sec);
  if (after && after !== known[0]) return after[0];
  const [e0, t0] = known[0] || [lastPaid, Date.now() / 1000];
  return e0 - Math.ceil((t0 - sec) / ((SLOTS_PER_EPOCH * (known.length ? 0.4 : S.slotMs / 1000)) || 1));
}

// ---------- currency ----------

async function loadCurrencies() {
  const sel = $("currency");
  try {
    const { currencies } = await api("/api/currencies");
    sel.innerHTML = currencies
      .sort((a, b) => a.code.localeCompare(b.code))
      .map((c) => `<option value="${esc(c.code)}">${esc(c.code.toUpperCase())} · ${esc(c.name)}</option>`)
      .join("");
  } catch {
    /* keep USD only */
  }
  if (![...sel.options].some((o) => o.value === CUR)) {
    const o = document.createElement("option");
    o.value = CUR;
    o.textContent = CUR.toUpperCase();
    sel.append(o);
  }
  sel.value = CUR;
}

// ---------- lookup ----------

function setHash() {
  const h = new URLSearchParams();
  if (S.address && !S.home) h.set("a", S.address);
  h.set("c", CUR);
  history.replaceState(null, "", `#${h}`);
}

function showError(msg) {
  const el = $("formError");
  el.textContent = msg;
  el.hidden = !msg;
}

/** Shows an address. `home`: the sample under the address box, as the page opens. */
async function lookup(raw, { home = false } = {}) {
  const address = parseAddress(raw);
  if (!address) return showError("That doesn't look like a Solana address. It is 32 to 44 letters and digits, like the one in your wallet's Receive screen.");
  showError("");
  S.abort?.abort();
  const run = ++S.run;
  const abort = new AbortController();
  Object.assign(S, { abort, address, home, saved: null, info: null, clock: null, epochs: new Map(), points: [], nowPx: null, plan: [], read: 0, paused: null, lst: null, selected: null, rpcCalls: {}, cgCalls: new Map() });
  if (!home) {
    $("addr").value = address;
    setHash();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  $("hero").hidden = !home;
  $("explain").hidden = !home;
  $("again").hidden = home;
  $("results").classList.toggle("home", home);
  $("results").hidden = false;
  $("whoAddr").textContent = address;
  const sample = { [SAMPLE_STAKE]: "A real stake account, owned by a stake pool program, not a person.", [SAMPLE_LST]: "A real DEX liquidity pool that holds bSOL, owned by a program, not a person." }[address];
  $("whoLabel").innerHTML = sample ? `<span class="badge">Sample</span> ${sample}` : `<span class="label">Address</span>`;
  for (const id of ["calendarCard", "whereCard", "cashCard", "statementCard", "emptyCard"]) $(id).hidden = true;
  $("lsts").innerHTML = "";
  $("headline").innerHTML = `<span class="soft">Reading this address on Solana…</span>`;
  $("tiles").innerHTML = "";
  $("next").innerHTML = "";
  $("progress").hidden = true;

  if (address === SAMPLE_STAKE) return showSample(run, abort.signal);
  await loadSample();
  const pricesReady = loadNowPrice();
  try {
    const [clock, acc] = await Promise.all([epochInfo(RPC_URL, rpcOpts), rpc(RPC_URL, "getAccountInfo", [address, { encoding: "jsonParsed", commitment: "confirmed" }], rpcOpts)]);
    if (run !== S.run) return;
    S.clock = { ...clock, at: Date.now() };
    const value = acc?.value || null;
    let stakeAccounts = [];
    let lsts = [];
    let kind = value ? "wallet" : "empty";
    if (value?.owner === STAKE_PROGRAM) {
      kind = "stake";
      const s = parseStakeAccount(address, value);
      if (s) stakeAccounts = [s];
    } else if (value?.owner === "Vote111111111111111111111111111111111111111") {
      kind = "vote";
    } else {
      const [st, tokens, reg] = await Promise.all([stakeAccountsOf(RPC_URL, address, rpcOpts), tokenBalances(RPC_URL, address, rpcOpts), lstRegistry()]);
      stakeAccounts = st;
      lsts = tokens.filter((t) => reg.has(t.mint)).map((t) => ({ ...t, kind: reg.get(t.mint).kind }));
    }
    if (run !== S.run) return;
    stakeAccounts.forEach((s) => (s.state = stakeState(s, clock.epoch)));
    stakeAccounts.sort((a, b) => b.lamports - a.lamports);
    S.info = { kind, stakeAccounts, lsts, solBalance: value && value.owner !== STAKE_PROGRAM ? value.lamports / 1e9 : null };
  } catch (e) {
    if (run === S.run) renderReadError(e);
    return;
  }

  const { stakeAccounts, lsts, kind } = S.info;
  if (!stakeAccounts.length && !lsts.length) {
    renderEmpty(kind);
    return;
  }
  if (lsts.length) loadLsts(run);
  // prices load alongside the Solana reads; whatever arrives first is shown first
  pricesReady.then(() => run === S.run && render());
  if (stakeAccounts.length) await readPaydays(run, abort.signal);
  else render();
}

function renderReadError(e) {
  $("headline").innerHTML =
    e?.status === 503
      ? `<span class="neg">${esc(LIMITS.has(e.reason) ? e.detail : "Live Solana reads are unavailable on this server right now.")}</span> <button class="btn" id="offlineSample" type="button">See the sample instead</button>`
      : `<span class="neg">Solana didn't answer (${esc(e.message)}). Please try again in a minute.</span>`;
  if ($("offlineSample")) $("offlineSample").onclick = () => lookup(SAMPLE_STAKE);
}

// ---------- the sample stake account ----------

const savedPrices = new Map(); // currency -> the prices saved with the sample
function loadSavedPrices(cur) {
  if (!savedPrices.has(cur))
    savedPrices.set(
      cur,
      fetch(`/data/sample-prices/${cur}.json`)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
    );
  return savedPrices.get(cur);
}

/** The sample's saved result is on screen at once, with its date. A live reading takes its place when Solana and
 * Coingecko have both answered; if either doesn't, the saved result stays, and the page says so. */
async function showSample(run, signal) {
  const saved = savedResult(...(await Promise.all([loadSample(), loadSavedPrices(CUR)])));
  if (run !== S.run) return;
  if (saved) {
    const idx = saved.clock.slotIndex + Math.floor((Date.now() - saved.clock.at) / S.slotMs); // until the live clock is read
    S.clock = { ...saved.clock, slotIndex: idx % SLOTS_PER_EPOCH, epoch: saved.clock.epoch + Math.floor(idx / SLOTS_PER_EPOCH), at: Date.now() };
    const from = historyStart(saved.at); // the same stretch a live reading covers
    const epochs = new Map([...saved.epochs].filter(([, x]) => x.time?.[1] >= from));
    Object.assign(S, { epochs, points: saved.points, nowPx: saved.nowPx, info: sampleInfo({ ...saved.info, state: "active" }), saved: { at: saved.at, failed: false } });
    render();
  }
  await serverReady;
  for (let attempt = 0; run === S.run; attempt++) {
    try {
      const live = await readSample(run, signal, saved?.points);
      if (run !== S.run) return;
      if (S.selected === Math.max(...S.epochs.keys())) S.selected = null; // the payslip moves on to the newest payday
      Object.assign(S, live, { saved: null });
      return render();
    } catch (e) {
      if (run !== S.run || e?.name === "AbortError") return;
      console.warn("sample, live reading", e.message);
      if (!saved) return renderReadError(e);
      S.saved.failed = true;
      render();
      if (attempt >= 3) return;
      await new Promise((ok) => setTimeout(ok, 10000 * 2 ** attempt));
    }
  }
}

const sampleInfo = (account) => ({ kind: "stake", stakeAccounts: [account], lsts: [], solBalance: null });

/** The sample read live from Solana and priced by Coingecko, or an error if any part of it is missing. The prices
 * saved with it fill in for paydays older than the history Coingecko's plan in use has. */
async function readSample(run, signal, savedPoints = []) {
  const nowSec = Math.floor(Date.now() / 1000);
  const start = historyStart(nowSec);
  const prices = Promise.all([api(`/api/now?currency=${CUR}`), loadChunks(start, nowSec, false)]);
  prices.catch(() => {}); // awaited below
  const [clock, acc] = await Promise.all([epochInfo(RPC_URL, rpcOpts), rpc(RPC_URL, "getAccountInfo", [SAMPLE_STAKE, { encoding: "jsonParsed", commitment: "confirmed" }], rpcOpts)]);
  const account = parseStakeAccount(SAMPLE_STAKE, acc?.value);
  if (!account) throw new Error("the sample stake account wasn't found");
  if (run !== S.run) throw new DOMException("aborted", "AbortError");
  S.clock = { ...clock, at: Date.now() }; // the next payday can be shown right away
  render();
  account.state = stakeState(account, clock.epoch);
  const epochs = new Map();
  await rewardReader().read([SAMPLE_STAKE], epochPlan(clock, [account], start), { signal, ...readPace(clock), onEpoch: (e, results, time) => epochs.set(e, { results, time }) });
  const [now, loaded] = await prices;
  const points = mergePoints([{ points: loaded }, { points: savedPoints }]);
  if (!(now.sol?.[CUR] > 0) || valuePaydays(buildPaydays(epochs, S.slotMs), points).some((p) => p.time >= start && p.value == null)) throw new Error("some prices are missing");
  return { epochs, points, nowPx: now.sol, info: sampleInfo(account) };
}

/** The page as it opens: the address box with the sample's result under it. */
function showHome() {
  return lookup(SAMPLE_STAKE, { home: true });
}

function renderEmpty(kind) {
  $("headline").innerHTML = "Nothing staked here yet.";
  $("emptyCard").hidden = false;
  const why =
    kind === "vote"
      ? "This is a validator's vote account. Paste the wallet that holds the stake, or a stake account address."
      : kind === "empty"
        ? "This address has no account on Solana mainnet yet."
        : "Paydays found no stake accounts that this address controls, and no liquid staking tokens (like JitoSOL, mSOL or jupSOL) in it.";
  $("empty").innerHTML = `<p>${why}</p><p class="hint">Staked SOL from a wallet app's "Stake" button lives in stake accounts that the wallet controls; Paydays finds those. If you staked with an exchange, the exchange holds the stake, not your wallet.</p><button class="btn" id="trySample" type="button">See a sample instead</button>`;
  $("trySample").onclick = () => lookup(SAMPLE_STAKE);
  renderHow();
}

// ---------- prices ----------

async function loadNowPrice() {
  const run = S.run;
  try {
    const j = await api(`/api/now?currency=${CUR}`);
    if (run === S.run) S.nowPx = j.sol;
  } catch {
    if (run !== S.run) return;
    S.nowPx = null;
    retryPrices();
  }
}

/** Coingecko answered "busy" or failed: try the missing prices again a little later, a few times. */
let priceRetry = { timer: null, n: 0, key: "" };
function retryPrices() {
  const key = `${S.run}:${CUR}`;
  if (priceRetry.key !== key) priceRetry = { timer: null, n: 0, key };
  if (priceRetry.timer || priceRetry.n >= 4) return;
  priceRetry.timer = setTimeout(async () => {
    priceRetry.timer = null;
    priceRetry.n++;
    if (`${S.run}:${CUR}` !== key || !S.info) return;
    if (!S.nowPx) await loadNowPrice();
    const nowSec = Math.floor(Date.now() / 1000);
    if (S.info.stakeAccounts.length) await loadChunks(historyStart(nowSec), nowSec);
    render();
  }, 6000 * 2 ** priceRetry.n);
}

const chunksLoading = new Set(); // "cur:chunk" being fetched now
async function loadChunks(fromSec, toSec, show = true) {
  const run = S.run;
  const need = chunksFor([fromSec, toSec]);
  const all = [];
  for (let k = need[0]; k <= need[need.length - 1]; k++) all.push(k);
  const missing = all.filter((k) => !S.chunks.has(`${CUR}:${k}`) && !chunksLoading.has(`${CUR}:${k}`));
  await Promise.all(
    missing.map(async (k) => {
      const id = `${CUR}:${k}`;
      chunksLoading.add(id);
      try {
        S.chunks.set(id, await api(`/api/prices/solana/${CUR}/${k}`));
      } catch (e) {
        console.warn("price chunk", k, e.message);
        if (show && run === S.run) retryPrices();
      } finally {
        chunksLoading.delete(id);
      }
    }),
  );
  const points = mergePoints(all.map((k) => S.chunks.get(`${CUR}:${k}`)).filter(Boolean));
  if (show && run === S.run) S.points = points;
  return points;
}

/** Without a paid plan Coingecko's prices reach back 365 days. When what's shown goes further back, this is the moment
 * (unix seconds) its prices start; otherwise 0. */
const pricesFrom = () => Math.max(0, ...[...S.chunks].map(([id, c]) => (id.startsWith(`${CUR}:`) && c.missingBefore) || 0));

/** How many of these paydays are too old for those prices, if that is all that's missing; otherwise 0. */
function tooOld(list) {
  const from = pricesFrom();
  const none = list.filter((p) => p.value == null);
  return none.length < list.length && none.every((p) => p.time != null && p.time < from) ? none.length : 0;
}

/** What a sum over these paydays doesn't say by itself: how many are at a day's price instead of the hour's, and how
 * many have no price, and why. Empty when every one has its hour's price. */
function priceNote(list) {
  const n = list.filter((p) => p.daily).length;
  const daily = n ? `${n} of ${list.length} paydays ${n === 1 ? "is" : "are"} valued at Coingecko's daily price (00:00 UTC), not the hour's: its free plan, in use now, has hourly prices for recent months only.` : "";
  const old = tooOld(list);
  if (daily && old) return `${daily} It has none older than 365 days, so ${old} payday${old === 1 ? "" : "s"} before ${fmtDate(pricesFrom(), false, "UTC")} ${old === 1 ? "isn't" : "aren't"} in that figure.`;
  return [daily, missingNote(list)].filter(Boolean).join(" ");
}

/** The paydays without a price, which aren't in the sum: how many, and why. */
function missingNote(list) {
  const old = tooOld(list);
  if (old) return `${old} payday${old === 1 ? "" : "s"} before ${fmtDate(pricesFrom(), false, "UTC")} ${old === 1 ? "isn't" : "aren't"} in that figure: Coingecko's free plan, in use now, has prices for the last 365 days only.`;
  const n = list.filter((p) => p.value == null).length;
  return n ? `${n} of ${list.length} paydays ${n === 1 ? "has" : "have"} no price from Coingecko right now and ${n === 1 ? "isn't" : "aren't"} in that figure.` : "";
}

// ---------- paydays ----------

function historyStart(nowSec) {
  return Math.min(Date.UTC(reportYear(nowSec), 0, 1) / 1000, nowSec - HISTORY_DAYS * DAY) - 3 * DAY;
}

/** The finished epochs to read, newest first, back to `startSec` or to when the first account started earning. */
function epochPlan(clock, stakeAccounts, startSec) {
  const lastPaid = clock.epoch - 1;
  const firstWanted = Math.min(lastPaid, epochFrom(startSec, lastPaid));
  const firstEarning = Math.min(...stakeAccounts.map((s) => (s.activationEpoch == null ? lastPaid : s.activationEpoch + 1)));
  const lowest = Math.max(firstWanted, firstEarning, lastPaid - MAX_EPOCHS + 1);
  return Array.from({ length: Math.max(0, lastPaid - lowest + 1) }, (_, i) => lastPaid - i);
}

// a keyed endpoint takes a few reads at once; the public one wants them one by one, a few seconds apart
const fastRpc = () => SERVER.solana === "custom";
const rewardReader = () => new RewardReader({ url: RPC_URL, store, fetchImpl: rpcOpts.fetchImpl, rewardPacer: fastRpc() ? new Pacer(5, 140) : new Pacer(4, 2600), timePacer: fastRpc() ? new Pacer(5, 250) : new Pacer(8, 1100) });
const readPace = (clock) => ({ concurrency: fastRpc() ? 3 : 1, settled: (e) => e < clock.epoch - 1 || clock.slotIndex > 20000 });

async function readPaydays(run, signal) {
  const { clock } = S;
  const nowSec = Math.floor(Date.now() / 1000);
  const startSec = historyStart(nowSec);
  const accounts = S.info.stakeAccounts.map((s) => s.address);
  S.plan = epochPlan(clock, S.info.stakeAccounts, startSec);
  S.read = 0;
  loadChunks(startSec, nowSec).then(() => run === S.run && render());
  render();
  try {
    await rewardReader().read(accounts, S.plan, {
      signal,
      ...readPace(clock),
      onEpoch: (e, results, time) => {
        if (run !== S.run) return;
        S.epochs.set(e, { results, time });
        S.read++;
        scheduleRender();
      },
    });
  } catch (e) {
    if (e?.name === "AbortError" || run !== S.run) return;
    S.paused = LIMITS.has(e?.reason) ? e.detail : fastRpc() ? "the Solana endpoint is busy." : "the public Solana endpoint is busy.";
  }
  if (run === S.run) render();
}

let renderTimer = null;
function scheduleRender() {
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    render();
  }, 250);
}

function currentPaydays() {
  return valuePaydays(buildPaydays(S.epochs, S.slotMs), S.points);
}

// ---------- render ----------

function render() {
  if (!S.info) return;
  const paydays = S.info.stakeAccounts.length ? currentPaydays() : [];
  renderSummary(paydays);
  if (S.info.stakeAccounts.length) {
    renderCalendar(paydays);
    renderWhere(paydays);
    renderStakeCash();
    renderStatement(paydays);
  }
  renderLsts();
  renderHow();
}

/** Now, or the moment the sample was saved when that is what's on screen: sums and labels are as of then. */
const shownSec = () => (S.saved ? S.saved.at : Math.floor(Date.now() / 1000));
const thisYear = () => reportYear(shownSec());
const priceDay = () => (S.saved ? fmtDate(S.saved.at, false) : "today");

function renderSummary(paydays) {
  const nowSec = shownSec();
  const t = totals(paydays, nowSec);
  const year = thisYear();
  const loading = S.plan.length && S.read < S.plan.length;
  const staked = S.info.stakeAccounts.reduce((s, a) => s + a.lamports, 0) / 1e9;
  const px = S.nowPx?.[CUR];
  if (S.info.stakeAccounts.length) {
    if (!paydays.length) {
      $("headline").innerHTML = loading ? `<span class="soft">Reading your paydays from Solana, newest first…</span>` : `${fmtSol(staked)} staked, but no paydays in this period yet.`;
    } else {
      const y = t.year;
      const list = y.count ? paydaysInYear(paydays, year) : paydays;
      const old = tooOld(list) > 0;
      const noPrices = (y.count ? y : t.all).value == null && !old;
      const said = noPrices ? "" : priceNote(list);
      const note = said ? `<span class="soft" style="display:block;font-size:15px;font-weight:400;margin-top:4px">${esc(said)}</span>` : "";
      $("headline").innerHTML = noPrices
        ? `Staking paid you <b>${fmtSol(y.count ? y.sol : t.all.sol)}</b> ${y.count ? `in ${year}${loading ? " so far" : ""}` : `over the last ${t.all.count} paydays`}. <span class="soft">${chunksLoading.size ? "Loading hourly prices from Coingecko…" : priceRetry.timer ? `Some hourly prices from Coingecko haven't loaded yet; trying again in a few seconds.` : `Prices from Coingecko didn't load just now, so values in ${esc(CUR.toUpperCase())} are missing; please try again in a minute.`}</span>`
        : y.count > 0
          ? `Staking paid you <b>${fmtSol(y.sol)}</b> in ${year}${loading ? " so far" : ""}: <b>${fmtCur(y.partial)}</b> at the price each payday landed.${note}`
          : `Staking paid you <b>${fmtSol(t.all.sol)}</b> over the last ${t.all.count} paydays: <b>${fmtCur(t.all.partial)}</b> when they landed.${note}`;
    }
    const tile = (k, x) => `<div class="tile"><div class="k">${k}</div><div class="v">${x.count ? fmtCur(x.value) : "–"}</div><div class="s">${x.count ? `${fmtSol(x.sol)} · ${x.count} payday${x.count === 1 ? "" : "s"}` : "no paydays"}</div></div>`;
    $("tiles").innerHTML = tile(S.saved ? `7 days to ${fmtDate(nowSec, false)}` : "Last 7 days", t.week) + tile(new Intl.DateTimeFormat(LOCALE, { month: "long", timeZone: "UTC" }).format(new Date(nowSec * 1000)), t.month) + tile(`${year}`, tooOld(paydaysInYear(paydays, year)) ? { ...t.year, value: t.year.partial } : t.year);
  } else {
    const lp = S.lst ? S.lst.items.reduce((s, x) => s + (x.payday ?? 0), 0) : null;
    $("headline").innerHTML = S.lst?.error
      ? `<span class="neg">Couldn't read your liquid staking tokens from Solana just now. Please try again in a minute.</span>`
      : S.lst
      ? `No native stake here; your ${S.info.lsts.length} liquid staking token${S.info.lsts.length === 1 ? "" : "s"} earned <b>${fmtSol(lp)}</b> at the latest payday${px ? `: <b>${fmtCur(lp * px)}</b>` : ""}. ${S.info.lsts.length === 1 ? "Its paydays are" : "Their paydays are"} built into the token's value.`
      : `<span class="soft">Reading your liquid staking tokens…</span>`;
    $("tiles").innerHTML = "";
  }
  // next payday
  if (S.clock) {
    const eta = S.clock.at + (S.clock.slotsInEpoch - S.clock.slotIndex) * S.slotMs;
    const saved = S.saved && `<span class="flag">Saved ${esc(fmtDate(S.saved.at, false))}</span> ${S.saved.failed ? "Live data didn't load just now, so this is the result saved that day." : "Newer paydays are being added from Solana now."}`;
    $("next").innerHTML = saved || `Next payday in <b>${fmtDur(eta - Date.now())}</b> · around ${esc(fmtDate(eta / 1000))} <span class="soft">(epoch ${S.clock.epoch} ends)</span>${staked && px ? ` · your stake: ${fmtSol(staked)} = ${fmtCur(staked * px)} now` : ""}`;
  }
  // progress
  const prog = $("progress");
  if (S.plan.length && (loading || S.paused)) {
    prog.hidden = false;
    const pct = Math.round((100 * S.read) / S.plan.length);
    $("progressBar").style.width = `${pct}%`;
    $("progressText").innerHTML = S.paused
      ? `Paused after ${S.read} of ${S.plan.length} epochs: ${esc(S.paused)} <button class="link" id="resume" type="button">Resume</button>`
      : `Reading paydays from Solana, newest first: ${S.read} of ${S.plan.length} epochs. ${SERVER.solana === "custom" ? "" : "The free public endpoint answers about one every 2–3 seconds; "}what's read is kept, so it's never read twice.`;
    if (S.paused) $("resume").onclick = () => lookup(S.address);
  } else prog.hidden = true;
}

function renderCalendar(paydays) {
  $("calendarCard").hidden = false;
  const list = [...paydays].filter((p) => p.time != null).sort((a, b) => a.time - b.time);
  const W = 900;
  const H = 210;
  const pad = { l: 56, r: 8, t: 10, b: 26 };
  const nowSec = shownSec();
  const from = Math.min(list[0]?.time ?? nowSec, nowSec - 30 * DAY);
  const to = nowSec + DAY;
  const x = (t) => pad.l + ((t - from) / (to - from)) * (W - pad.l - pad.r);
  const val = (p) => (S.unit === "sol" ? p.sol : p.value ?? 0);
  const max = Math.max(...list.map(val), 1e-12);
  const y = (v) => H - pad.b - (v / max) * (H - pad.t - pad.b);
  const bw = Math.max(2, Math.min(14, ((W - pad.l - pad.r) / Math.max(list.length, 1)) * 0.7));
  let g = "";
  for (let i = 1; i <= 3; i++) {
    const v = (max * i) / 3;
    g += `<line class="gl" x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}"/><text class="ax" x="${pad.l - 6}" y="${y(v) + 4}" text-anchor="end">${esc(S.unit === "sol" ? fmtNum(v, 3) : fmtCompact(v))}</text>`;
  }
  // month ticks
  const d = new Date(from * 1000);
  let m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
  let ticks = "";
  while (m.getTime() / 1000 < to) {
    const tx = x(m.getTime() / 1000);
    ticks += `<line class="gl" x1="${tx}" x2="${tx}" y1="${H - pad.b}" y2="${H - pad.b + 4}"/><text class="ax" x="${tx + 3}" y="${H - 8}">${esc(new Intl.DateTimeFormat(LOCALE, { month: "short", timeZone: "UTC" }).format(m))}</text>`;
    m = new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 1));
  }
  const bars = list
    .map((p) => {
      const v = val(p);
      const h = Math.max(1.5, H - pad.b - y(v));
      const cls = `b${p.value == null && S.unit === "cur" ? " dim" : ""}${S.selected === p.epoch ? " on" : ""}`;
      return `<rect class="${cls}" data-e="${p.epoch}" x="${x(p.time) - bw / 2}" y="${H - pad.b - h}" width="${bw}" height="${h}" rx="1.5"><title>${esc(fmtDate(p.time, false))}: ${esc(fmtSol(p.sol))}${p.value != null ? ` = ${esc(fmtCur(p.value))}` : ""}</title></rect>`;
    })
    .join("");
  $("chart").innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Paydays over time">${g}<line class="gl" x1="${pad.l}" x2="${W - pad.r}" y1="${H - pad.b}" y2="${H - pad.b}"/>${ticks}${bars}</svg>`;
  $("chart").querySelectorAll("rect.b").forEach((r) => (r.onclick = () => selectPayday(Number(r.dataset.e))));
  if (S.selected == null && paydays.length) S.selected = paydays[0].epoch;
  renderSlip(paydays);
  // list
  const rows = paydays
    .map((p) => `<tr data-e="${p.epoch}"><td>${esc(fmtDate(p.time, false))}</td><td class="r">${esc(fmtSol(p.sol))}</td><td class="r">${esc(p.price != null ? fmtCur(p.price) : "–")}</td><td class="r">${esc(fmtCur(p.value))}</td><td class="r soft">${p.epoch}</td></tr>`)
    .join("");
  $("list").innerHTML = `<div class="scroll"><table><thead><tr><th>Landed</th><th class="r">Received</th><th class="r">SOL price then</th><th class="r">Worth then</th><th class="r">Epoch</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  $("list").querySelectorAll("tr[data-e]").forEach((r) => (r.onclick = () => selectPayday(Number(r.dataset.e))));
}

function selectPayday(epoch) {
  S.selected = epoch;
  render();
  $("slip").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function renderSlip(paydays) {
  const p = paydays.find((x) => x.epoch === S.selected);
  const el = $("slip");
  if (!p) return (el.hidden = true);
  el.hidden = false;
  const px = S.nowPx?.[CUR];
  const accts = p.accounts
    .map((a) => `<a href="${explorer(a.account)}" target="_blank" rel="noopener" class="mono">${esc(short(a.account))}</a> +${esc(fmtSol(a.lamports / 1e9, 9))}${a.commission != null ? ` <span class="soft">(validator kept ${a.commission}%)</span>` : ""}`)
    .join("<br>");
  el.innerHTML = `<h3>Payslip · ${esc(fmtDate(p.time))}</h3>
  <dl class="kv">
    <dt>Received</dt><dd><b>+${esc(fmtSol(p.sol, 9))}</b></dd>
    <dt>SOL price that ${p.daily ? "day" : "hour"}</dt><dd>${p.price != null ? `${esc(fmtCur(p.price))} <span class="soft">(Coingecko ${p.daily ? "daily price, the nearest one it has:" : "hourly point at"} ${esc(fmtUtcHour(p.priceAt))})</span>` : p.time < pricesFrom() ? "older than the 365 days of prices Coingecko's free plan has" : "not loaded"}</dd>
    <dt>Worth when it landed</dt><dd><b>${esc(fmtCur(p.value))}</b></dd>
    <dt>Worth ${S.saved ? `on ${esc(priceDay())}` : "today"}</dt><dd>${px ? esc(fmtCur(p.sol * px)) : "–"}</dd>
    <dt>Stake after this payday</dt><dd>${esc(fmtSol(p.balanceAfter))}</dd>
    <dt>Paid for</dt><dd>Epoch ${p.epoch} <span class="soft">· landed in slot ${p.accounts[0].slot.toLocaleString(LOCALE)} (getInflationReward)</span></dd>
    <dt>Stake account${p.accounts.length > 1 ? "s" : ""}</dt><dd>${accts}</dd>
  </dl>`;
}

function renderWhere(paydays) {
  const year = thisYear();
  let run = paydays.filter((p) => p.time >= Date.UTC(year, 0, 1) / 1000); // up to now, so the parts add up to the stake now
  let label = `${year}`;
  if (run.length < 3) {
    run = paydays;
    label = `the last ${paydays.length} paydays`;
  }
  const px = S.nowPx?.[CUR];
  const d = decompose(run, px);
  if (!d) return ($("whereCard").hidden = true);
  const reading = !S.paused && S.read < S.plan.length;
  $("whereCard").hidden = false;
  const nowSol = S.info.stakeAccounts.reduce((s, a) => s + a.lamports, 0) / 1e9;
  const moved = nowSol - d.startSol - d.earnedSol; // stake added or taken out other than paydays
  const movedVal = moved * px;
  const endNow = nowSol * px;
  const sign = (v) => (v >= 0 ? "pos" : "neg");
  const plus = (v) => `${v >= 0 ? "+" : "−"}${fmtCur(Math.abs(v))}`;
  const priceMove = d.priceStart + d.priceNew;
  const rows = [
    [reading ? "Your stake at the oldest payday read so far" : d.from > run.at(-1).time ? "Your stake at the first payday with a price" : `Your stake at the first payday of ${label}`, `${fmtSol(d.startSol)} × ${fmtCur(d.p0)} on ${fmtDate(d.from, false, "UTC")}`, fmtCur(d.start), ""],
    [`Staking paid you`, `${fmtSol(d.earnedSol)} over ${d.count} paydays, each at the price the hour it landed`, plus(d.income), sign(d.income)],
    [`SOL's price moved`, `from ${fmtCur(d.p0)} to ${fmtCur(px)} per SOL, on your stake and on what staking added`, plus(priceMove), sign(priceMove)],
  ];
  if (Math.abs(moved) > 1e-6) rows.push([moved > 0 ? "Stake you added" : "Stake taken out", `${fmtSol(Math.abs(moved))} that didn't come from paydays, at ${S.saved ? `the price on ${priceDay()}` : "today's price"}`, plus(movedVal), sign(movedVal)]);
  const parts = [
    ["Staking", Math.max(0, d.income), "var(--accent)"],
    ["Price", Math.abs(priceMove), priceMove >= 0 ? "var(--bar-dim)" : "var(--neg)"],
  ];
  const tot = parts.reduce((s, p) => s + p[1], 0) || 1;
  $("where").innerHTML = `<p class="hint">In ${esc(CUR.toUpperCase())}, your stake changed for two reasons: staking paid you more SOL, and SOL's price moved. Here they are apart.${reading ? " <b>Still reading older paydays</b>, so this starts later than it will." : ""}</p>
  <div class="flow">${rows.map(([a, b, c, cls]) => `<div class="row"><div class="lbl">${esc(a)}<small>${esc(b)}</small></div><div class="amt ${cls}">${esc(c)}</div></div>`).join("")}
  <div class="row total"><div class="lbl">Your stake ${S.saved ? `on ${esc(priceDay())}` : "today"}<small>${esc(fmtSol(nowSol))} × ${esc(fmtCur(px))}</small></div><div class="amt">${esc(fmtCur(endNow))}</div></div></div>
  <div class="stack" aria-hidden="true">${parts.map(([, v, c]) => `<i style="width:${(100 * v) / tot}%;background:${c}"></i>`).join("")}</div>
  <p class="fine">Staking added ${esc(fmtCur(d.income))}; the price move ${priceMove >= 0 ? "added" : "took away"} ${esc(fmtCur(Math.abs(priceMove)))}. Paydays only count what landed in the stake accounts this address controls now.</p>`;
}

function renderStakeCash() {
  const accts = S.info.stakeAccounts;
  if (!accts.length) return;
  $("cashCard").hidden = false;
  const px = S.nowPx?.[CUR];
  const eta = S.clock.at + (S.clock.slotsInEpoch - S.clock.slotIndex) * S.slotMs;
  const by = (st) => accts.filter((a) => a.state === st).reduce((s, a) => s + a.lamports / 1e9, 0);
  const earning = by("active") + by("activating");
  const unstaking = by("deactivating");
  const free = by("inactive");
  const route = (t, when, sol, note) => `<div class="route"><div><div class="t">${t}</div><div class="when">${when}</div></div><div class="get">${esc(fmtSol(sol))}<small>${px ? esc(fmtCur(sol * px)) : ""}</small></div>${note ? `<div class="note">${note}</div>` : ""}</div>`;
  let html = `<h3 style="margin:8px 0 4px;font-size:16px">Natively staked SOL</h3><div class="routes">`;
  if (earning > 0)
    html += route(
      "Unstake, then withdraw",
      `Free to withdraw after the next payday: in about ${esc(fmtDur(eta - Date.now()))}, around ${esc(fmtDate(eta / 1000))}`,
      earning,
      "Staked SOL is not sold on a market: you unstake it (no fee from the network), and it stops earning at the epoch's end. The network lets at most about 9% of all stake stop per epoch, so in rare busy times it takes an epoch or two longer.",
    );
  if (unstaking > 0) html += route("Already unstaking", `Withdrawable after the next payday, around ${esc(fmtDate(eta / 1000))}`, unstaking, "");
  if (free > 0) html += route("Not staked any more", "Can be withdrawn to the wallet now", free, "");
  html += `</div><div class="scroll" style="margin-top:12px"><table><thead><tr><th>Stake account</th><th>Status</th><th class="r">SOL</th><th class="r">Worth now</th></tr></thead><tbody>${accts
    .map((a) => `<tr><td><a class="mono" href="${explorer(a.address)}" target="_blank" rel="noopener">${esc(short(a.address))}</a></td><td>${esc(stakeStateText(a.state))}</td><td class="r">${esc(fmtSol(a.lamports / 1e9))}</td><td class="r">${px ? esc(fmtCur((a.lamports / 1e9) * px)) : "–"}</td></tr>`)
    .join("")}</tbody></table></div>`;
  $("cash").innerHTML = html;
}

function renderStatement(paydays) {
  const year = thisYear();
  const rows = paydaysInYear(paydays, year);
  const until = S.saved ? priceDay() : year < new Date().getUTCFullYear() ? "31 December" : "today";
  $("statementCard").hidden = false;
  $("statementTitle").textContent = `${year} statement`;
  const loading = S.plan.length && S.read < S.plan.length;
  const px = S.nowPx?.[CUR];
  const months = new Map();
  for (const p of rows) {
    const k = new Date(p.time * 1000).getUTCMonth();
    const m = months.get(k) || { count: 0, sol: 0, value: 0 };
    m.count++;
    m.sol += p.sol;
    m.value += p.value ?? 0;
    months.set(k, m);
  }
  const sol = rows.reduce((s, p) => s + p.sol, 0);
  const value = rows.reduce((s, p) => s + (p.value ?? 0), 0);
  const note = loading ? "" : priceNote(rows);
  const mName = (k) => new Intl.DateTimeFormat(LOCALE, { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(year, k, 1)));
  $("statement").innerHTML = `<p>${rows.length} paydays from 1 January to ${esc(until)} (UTC): <b>${esc(fmtSol(sol))}</b>, worth <b>${esc(fmtCur(value))}</b> when they landed${px ? `, ${esc(fmtCur(sol * px))} at ${S.saved ? `the price on ${esc(priceDay())}` : "today's price"}` : ""}.${loading ? ` <span class="soft">Still reading older paydays: the statement fills in as they arrive.</span>` : ""}${note ? ` <span class="soft">${esc(note)}</span>` : ""}</p>
  <div class="scroll"><table><thead><tr><th>Month (UTC)</th><th class="r">Paydays</th><th class="r">SOL received</th><th class="r">Worth when received</th></tr></thead><tbody>${[...months.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([k, m]) => `<tr><td>${esc(mName(k))}</td><td class="r">${m.count}</td><td class="r">${esc(fmtSol(m.sol))}</td><td class="r">${esc(fmtCur(m.value))}</td></tr>`)
    .join("")}</tbody></table></div>
  <div class="btns"><button class="btn" id="csv" type="button">Download CSV</button><button class="btn" id="print" type="button">Print statement</button></div>`;
  $("csv").onclick = () => {
    const blob = new Blob([statementCsv(paydays, CUR, year)], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `paydays-${year}-${CUR}-${S.address.slice(0, 6)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };
  $("print").onclick = () => {
    printSheet(paydays, year);
    window.print();
  };
}

function printSheet(paydays, year) {
  const rows = [...paydaysInYear(paydays, year)].sort((a, b) => a.epoch - b.epoch);
  const sol = rows.reduce((s, p) => s + p.sol, 0);
  const value = rows.reduce((s, p) => s + (p.value ?? 0), 0);
  $("printSheet").innerHTML = `<h1>Staking income statement, ${year}</h1>
  <p>Address ${esc(S.address)} · ${rows.length} paydays · ${esc(fmtSol(sol, 9))} · ${esc(fmtCur(value))} (${esc(CUR.toUpperCase())}, at the SOL price in the hour each payday landed)${priceNote(rows) ? `. ${esc(priceNote(rows))}` : ""}</p>
  <table><thead><tr><th>Paid at (UTC)</th><th>Epoch</th><th>SOL received</th><th>SOL price (${esc(CUR.toUpperCase())})</th><th>Value (${esc(CUR.toUpperCase())})</th></tr></thead><tbody>${rows
    .map((p) => `<tr><td>${esc(new Date(p.time * 1000).toISOString().slice(0, 16).replace("T", " "))}</td><td>${p.epoch}</td><td>${p.sol.toFixed(9)}</td><td>${p.price ?? ""}</td><td>${p.value == null ? "" : p.value.toFixed(2)}</td></tr>`)
    .join("")}</tbody></table>
  <p>Rewards read from Solana mainnet (getInflationReward). Prices: Data by Coingecko API (hourly SOL price). Generated by Paydays on ${esc(new Date().toISOString().slice(0, 10))}. Not tax advice.</p>`;
}

// ---------- LSTs ----------

/** Market data of the held LSTs from Coingecko (through the server), or null if it didn't answer. */
async function lstMarket(mints) {
  try {
    const parts = await Promise.all(chunk(mints, 30).map((part) => api(`/api/market?mints=${part.join(",")}&currency=${CUR}&pools=${part.slice(0, 6).join(",")}`)));
    return { tokens: Object.assign({}, ...parts.map((m) => m.tokens)), pools: Object.assign({}, ...parts.map((m) => m.pools)), sol: parts[0]?.sol || {} };
  } catch (e) {
    console.warn("lst market", e.message);
    return null;
  }
}

// What backs a token is read on chain and stands on its own; prices from Coingecko are added when they come.
async function loadLsts(run) {
  const holdings = S.info.lsts;
  const mints = holdings.map((h) => h.mint);
  let priced; // set once Coingecko has answered (market data) or failed (null)
  const marketReady = lstMarket(mints).then((m) => (priced = m));
  let backing;
  try {
    backing = await backingOf(RPC_URL, mints, rpcOpts);
  } catch (e) {
    if (run !== S.run) return;
    S.lst = { items: [], error: e.message, solPx: {} };
    return render();
  }
  if (run !== S.run) return;
  // the backing is shown as soon as it is read; Coingecko can take a while (it retries when busy)
  if (priced === undefined) setLsts(holdings, backing, null, "loading");
  const market = await marketReady;
  if (run !== S.run) return;
  setLsts(holdings, backing, market, market ? null : "retrying");
  if (!market) retryLstMarket(run, holdings, backing, 0);
}

/** priceState: null (prices in), "loading" (first answer pending), "retrying" or "failed" (no prices). */
function setLsts(holdings, backing, market, priceState) {
  S.lst = { items: lstItems(holdings, backing, market), solPx: market?.sol || {}, priceState };
  render();
}

/** Coingecko didn't answer: try again after 15, 30 and 60 seconds, without reading the chain again. */
function retryLstMarket(run, holdings, backing, attempt) {
  setTimeout(async () => {
    if (run !== S.run) return;
    const market = await lstMarket(holdings.map((h) => h.mint));
    if (run !== S.run) return;
    if (market) return setLsts(holdings, backing, market, null);
    S.lst.priceState = attempt + 1 < 3 ? "retrying" : "failed";
    render();
    if (attempt + 1 < 3) retryLstMarket(run, holdings, backing, attempt + 1);
  }, 15000 * 2 ** attempt);
}

/** How a holding compares with the liquidity of the SOL pools, in plain words. */
function shareOf(holdingUsd, poolUsd, sym) {
  const r = holdingUsd / poolUsd;
  if (r >= 1.5) return `Your ${sym} is worth about ${fmtNum(r, r < 10 ? 1 : 0)} times all of that.`;
  if (r >= 0.01) return `Your ${sym} is ${fmtNum(100 * r, 0)}% of that.`;
  return `Your ${sym} is less than 1% of that.`;
}

const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

function renderLsts() {
  const box = $("lsts");
  if (!S.info?.lsts.length) return (box.innerHTML = "");
  if (!S.lst) return (box.innerHTML = `<article class="card"><p class="soft">Reading your liquid staking tokens: backing from their stake pool accounts, prices from Coingecko…</p></article>`);
  if (S.lst.error) return (box.innerHTML = `<article class="card"><p class="neg">Couldn't read the liquid staking tokens: ${esc(S.lst.error)}</p></article>`);
  const px = S.lst.solPx?.[CUR] ?? S.nowPx?.[CUR];
  const eta = S.clock.at + (S.clock.slotsInEpoch - S.clock.slotIndex) * S.slotMs;
  const shown = S.lst.items.slice(0, 8);
  const rest = S.lst.items.slice(8);
  const cards = shown.map((it) => lstCard(it, px, eta)).join("");
  const more = rest.length
    ? `<article class="card"><details><summary>${rest.length} more liquid staking token${rest.length === 1 ? "" : "s"} (smaller holdings)</summary><div class="scroll"><table><thead><tr><th>Token</th><th class="r">Amount</th><th class="r">Backing (SOL)</th><th class="r">Market (SOL)</th><th class="r">Difference</th></tr></thead><tbody>${rest
        .map((it) => `<tr><td>${esc(it.market?.symbol || short(it.mint))}</td><td class="r">${esc(fmtNum(it.amount, 4))}</td><td class="r">${esc(fmtNum(it.backing?.rate, 6))}</td><td class="r">${esc(fmtNum(it.market?.priceSol, 6))}</td><td class="r">${esc(fmtPct(it.gap))}</td></tr>`)
        .join("")}</tbody></table></div></details></article>`
    : "";
  box.innerHTML = cards + more;
}

function lstCard(it, px, eta) {
  const b = it.backing;
  const m = it.market;
  const sym = m?.symbol || short(it.mint);
  const valueSol = it.amount * (m?.priceSol ?? b?.rate ?? 0);
  const loadingPx = S.lst.priceState === "loading";
  const noneThere = !it.priced && !S.lst.priceState; // Coingecko answered, and has no current price for this token
  const money = (sol) => (px ? esc(fmtCur(sol * px)) : `<span class="soft">${loadingPx ? "price loading…" : "price unavailable"}</span>`);
  const logo = m?.image ? `<img src="${esc(m.image)}" alt="" referrerpolicy="no-referrer">` : `<img alt="">`;
  const gapTxt = !it.priced ? (loadingPx ? "loading the market price…" : noneThere ? "no market price to compare" : "needs the market price") : it.gap == null ? "–" : Math.abs(it.gap) < 0.00005 ? "same as backing" : `${fmtPct(it.gap)} ${it.gap < 0 ? "below" : "above"} backing`;
  const routes = it.routes;
  const solPools = it.pools || [];
  const poolUsd = solPools.reduce((s, p) => s + (p.reserveUsd || 0), 0);
  const holdingUsd = valueSol * (S.lst.solPx?.usd ?? 0);
  const routeHtml = routes
    .map((r) => {
      if (r.id === "market")
        return `<div class="route"><div><div class="t">Sell on the market now</div><div class="when">${m?.priceSource === "coin" ? "At the price Coingecko shows across markets" : "At the price in its onchain pools (Coingecko onchain data)"}, before any price impact</div></div><div class="get">${esc(fmtSol(r.sol))}<small>${money(r.sol)}</small></div><div class="note">${
          solPools.length
            ? `SOL pools for ${esc(sym)}: ${esc(fmtUsd(poolUsd))} of liquidity in the ${solPools.length} largest; the biggest is ${esc(solPools[0].name)} on ${esc(solPools[0].dex)} (${esc(fmtUsd(solPools[0].reserveUsd))}). ${poolUsd ? esc(shareOf(holdingUsd, poolUsd, sym)) : ""}`
            : m?.reserveUsd != null
              ? `Liquidity across its pools: ${esc(fmtUsd(m.reserveUsd))} (Coingecko).`
              : ""
        }</div></div>`;
      if (r.id === "pool-sol") {
        const note = r.restricted
          ? `<span class="flag">Needs the pool's approval</span> This pool only lets SOL out directly with its own sign-off, so this route may not be open to you.`
          : r.enoughReserve === false
            ? `<span class="flag">Reserve too small</span> The pool's reserve holds ${esc(fmtSol(r.reserveSol))} right now, less than your ${esc(sym)} is backed by.`
            : `The pool's reserve holds ${esc(fmtSol(r.reserveSol))} that can go out right away.`;
        return `<div class="route"><div><div class="t">Withdraw SOL from the stake pool now</div><div class="when">Full backing, less the pool's ${esc(fmtPct(r.fee, 2).replace("+", ""))} fee (read from the pool account)</div></div><div class="get">${esc(fmtSol(r.sol))}<small>${money(r.sol)}</small></div><div class="note">${note}</div></div>`;
      }
      return `<div class="route"><div><div class="t">Withdraw as a stake account, then unstake</div><div class="when">Full backing, less the pool's ${esc(fmtPct(r.fee, 2).replace("+", ""))} fee; free to withdraw after the next payday, in about ${esc(fmtDur(eta - Date.now()))}</div></div><div class="get">${esc(fmtSol(r.sol))}<small>${money(r.sol)}</small></div></div>`;
    })
    .join("");
  // no market price: the sale route can't be valued, but it is still a way out
  const noPrice = !it.priced
    ? `<div class="route"><div><div class="t">Sell on the market now</div><div class="when">${loadingPx ? "At the market price, loading from Coingecko…" : noneThere ? "Coingecko has no current price for it, so this can't be valued" : `At the market price, which didn't load from Coingecko just now${S.lst.priceState === "retrying" ? "; trying again shortly" : ""}`}</div></div><div class="get">–<small><span class="soft">${loadingPx ? "price loading…" : noneThere ? "no current price" : "price unavailable"}</span></small></div></div>`
    : "";
  const backingFact = b
    ? `<div class="fact"><div class="k">Backed by</div><div class="v">${esc(fmtNum(b.rate, 6))} SOL</div><div class="s">per ${esc(sym)}, on chain now</div></div>`
    : `<div class="fact"><div class="k">Backed by</div><div class="v">–</div><div class="s">${it.kind === "multi" ? "a pool of many LSTs: not one number" : "not read"}</div></div>`;
  const paydayLine =
    it.payday != null
      ? `<p>Latest payday: <b>+${esc(fmtSol(it.payday, 6))}</b>${px ? ` (${esc(fmtCur(it.payday * px))})` : ""}. An LST is paid by its backing growing: ${esc(fmtNum(b.prevRate, 6))} → ${esc(fmtNum(b.rate, 6))} SOL per token at the last epoch boundary.</p>`
      : it.kind === "marinade"
        ? `<p class="hint">mSOL is paid the same way, by its backing growing each epoch. Marinade's own ways out (instant with a fee, or delayed) aren't read by Paydays yet.</p>`
        : "";
  const src = b?.pool ? `Backing: <a href="${explorer(b.pool)}" target="_blank" rel="noopener">${b.kind === "marinade" ? "Marinade state account" : "stake pool account"} ${esc(short(b.pool))}</a>${b.epoch != null ? `, updated in epoch ${b.epoch}` : ""}. ` : "";
  return `<article class="card lst">
    <div class="lst-h">${logo}<div><div class="name">${esc(fmtNum(it.amount, 4))} ${esc(sym)}</div><div class="sub">${esc(m?.name || "Liquid staking token")} · worth ${esc(fmtSol(valueSol))}${b && !it.priced ? " at its backing" : ""} = ${money(valueSol)}</div></div></div>
    <div class="facts">
      ${backingFact}
      <div class="fact"><div class="k">Market pays</div><div class="v">${it.priced ? `${esc(fmtNum(m.priceSol, 6))} SOL` : "–"}</div><div class="s">${!it.priced ? (loadingPx ? "loading…" : noneThere ? "no current price" : "price unavailable right now") : m?.priceCur != null ? esc(fmtCur(m.priceCur)) : px ? esc(fmtCur(m.priceSol * px)) : m?.priceUsd != null ? esc(fmtUsd(m.priceUsd)) : ""} · Coingecko</div></div>
      <div class="fact"><div class="k">Difference</div><div class="v">${esc(it.gap == null ? "–" : fmtPct(it.gap, 2))}</div><div class="s">${esc(gapTxt)}</div></div>
    </div>
    ${m?.staleCoin ? `<p class="hint"><span class="flag">Old coin price</span> Coingecko's last aggregated price for ${esc(sym)} (${esc(fmtNum(m.staleCoin.priceSol, 6))} SOL) is from ${esc(fmtDate(m.staleCoin.at))}, ${it.priced ? "so the price from its onchain pools is used here" : "too old to use, and its onchain pools show none now"}.</p>` : ""}
    ${it.gap != null && Math.abs(it.gap) > 0.05 ? `<p class="hint"><span class="flag">Large gap</span> A gap this large usually means the token trades little${m?.reserveUsd != null ? ` (${esc(fmtUsd(m.reserveUsd))} of liquidity in its pools)` : ""}; a sale of any size would move the price.</p>` : ""}
    ${paydayLine}
    <h3 style="margin:14px 0 2px;font-size:16px">If you needed cash today</h3>
    <div class="routes">${noPrice}${routeHtml}${!noPrice && !routeHtml ? `<p class="hint">No price for this token right now.</p>` : ""}</div>
    <p class="src">${src}Price: ${!it.priced ? (loadingPx ? "loading from Coingecko" : noneThere ? "none on Coingecko right now" : "unavailable right now (Coingecko didn't answer)") : m?.priceSource === "coin" ? `Coingecko /simple/price${m.priceUpdatedAt ? `, updated ${esc(fmtDate(m.priceUpdatedAt))}` : ""}` : "Coingecko onchain token data (/onchain/networks/solana/tokens/multi)"}. Data by Coingecko API.</p>
  </article>`;
}

// ---------- how ----------

function renderHow() {
  const rpcRows = Object.entries(S.rpcCalls)
    .sort((a, b) => b[1] - a[1])
    .map(([m, n]) => `<tr><td class="mono">${esc(m)}</td><td class="r">${n}</td><td>${esc(RPC_WHY[m] || "")}</td></tr>`)
    .join("");
  const cgRows = [...S.cgCalls.entries()].map(([e, c]) => `<tr><td class="mono">${esc(e)}</td><td class="r">${c.live}</td><td class="r">${c.cached}</td><td>${esc(CG_WHY[e] || "")}</td></tr>`).join("");
  const reg = registryInfo();
  $("how").innerHTML = `<p>Everything on this page comes from two places, and this is every call that produced it.${S.saved ? ` The sample's result on screen was read the same way and saved on ${esc(fmtDate(S.saved.at))}; the calls below are for the live reading that replaces it.` : ""}</p>
  <h3>Solana mainnet</h3>
  <div class="scroll"><table><thead><tr><th>Method</th><th class="r">Calls</th><th>What for</th></tr></thead><tbody>${rpcRows || `<tr><td colspan="3" class="soft">none yet</td></tr>`}</tbody></table></div>
  <p class="hint">A payday is the reward getInflationReward reports for an epoch; its time is the block it landed in. Calls go through the Paydays server's read-only relay (the public Solana endpoint refuses browsers); finished epochs are kept by the server and in this browser, so nothing is read twice. Epochs currently last about ${esc(((SLOTS_PER_EPOCH * S.slotMs) / 3600e3).toFixed(0))} hours.${reg.size ? ` LSTs are recognised from a list of ${reg.size.toLocaleString(LOCALE)} stake pools read from the chain on ${esc(reg.date)}.` : ""}</p>
  <h3>Coingecko API, through the Paydays server (which keeps the key)</h3>
  <div class="scroll"><table><thead><tr><th>Endpoint</th><th class="r">Live</th><th class="r">Cached</th><th>What for</th></tr></thead><tbody>${cgRows || `<tr><td colspan="4" class="soft">none yet</td></tr>`}</tbody></table></div>
  <p class="hint">Hourly prices come in 88-day windows (the API returns hourly points for windows up to 90 days); a window that has ended never changes, so the server keeps it. Each payday uses the hourly point nearest to the time it landed.</p>
  <p class="attr"><a href="https://www.coingecko.com/en/api?utm_source=paydays&amp;utm_medium=referral" target="_blank" rel="noopener">Data by Coingecko API</a></p>`;
}

const RPC_WHY = {
  getEpochInfo: "Where the current epoch is: when the next payday comes",
  getAccountInfo: "What the address is (wallet or stake account); mSOL backing",
  getProgramAccounts: "Stake accounts this address controls (as staker or withdrawer)",
  getTokenAccountsByOwner: "Token balances, to find liquid staking tokens",
  getInflationReward: "The reward of each stake account for each epoch: the paydays",
  getBlockTime: "When the block that paid an epoch's rewards was made",
  getMultipleAccounts: "Stake pool accounts and their reserves: backing and fees",
};
const CG_WHY = {
  "/coins/{id}/market_chart/range": "Hourly SOL price in your currency, to value each payday",
  "/simple/price": "SOL and listed LSTs now, in SOL and your currency",
  "/simple/supported_vs_currencies": "The currencies you can pick",
  "/onchain/networks/{network}/tokens/multi/{addresses}": "LST names, logos, onchain prices and liquidity (the long tail too)",
  "/onchain/networks/{network}/tokens/{address}/pools": "SOL-paired pools of an LST: how much could be sold",
};

// ---------- wallets (Wallet Standard; connect only, nothing to sign) ----------

const wallets = [];
function registerWallets(...ws) {
  for (const w of ws) if (!wallets.includes(w) && w.features?.["standard:connect"] && (w.chains || []).some((c) => c.startsWith("solana:"))) wallets.push(w);
}
window.addEventListener("wallet-standard:register-wallet", (ev) => {
  try {
    ev.detail({ register: registerWallets });
  } catch {}
});
try {
  window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: { register: registerWallets } }));
} catch {}

async function connect() {
  const box = $("wallets");
  if (!wallets.length) {
    const legacy = window.phantom?.solana || window.solflare || window.solana;
    if (legacy?.connect) {
      try {
        const r = await legacy.connect();
        const pk = (r?.publicKey || legacy.publicKey)?.toString();
        if (pk) return lookup(pk);
      } catch (e) {
        return showError(`The wallet didn't connect: ${e.message || e}`);
      }
    }
    return showError("No Solana wallet found in this browser. Paste your address instead: it is under Receive in your wallet app.");
  }
  box.hidden = false;
  box.innerHTML = wallets.map((w, i) => `<button type="button" data-i="${i}">${w.icon ? `<img src="${esc(w.icon)}" alt="">` : ""}${esc(w.name)}</button>`).join("");
  box.querySelectorAll("button").forEach(
    (b) =>
      (b.onclick = async () => {
        const w = wallets[Number(b.dataset.i)];
        try {
          const res = await w.features["standard:connect"].connect();
          const acc = (res?.accounts || w.accounts || [])[0];
          if (acc?.address) lookup(acc.address);
        } catch (e) {
          showError(`The wallet didn't connect: ${e.message || e}`);
        }
      }),
  );
}

// ---------- wiring ----------

function init() {
  const hash = new URLSearchParams(location.hash.slice(1));
  CUR = (hash.get("c") || safeStorage.get("pd1:cur") || guessCurrency(LANGS)).toLowerCase();
  loadCurrencies();
  $("currency").onchange = async (e) => {
    CUR = e.target.value;
    safeStorage.set("pd1:cur", CUR);
    setHash();
    if (S.address === SAMPLE_STAKE) return lookup(SAMPLE_STAKE, { home: S.home });
    if (!S.info) return;
    S.nowPx = null;
    await loadNowPrice();
    const nowSec = Math.floor(Date.now() / 1000);
    if (S.info.stakeAccounts.length) await loadChunks(historyStart(nowSec), nowSec);
    if (S.info.lsts.length) loadLsts(S.run);
    render();
  };
  $("lookup").onsubmit = (e) => {
    e.preventDefault();
    lookup($("addr").value);
  };
  $("sample").onclick = () => lookup(SAMPLE_STAKE);
  $("sampleLst").onclick = () => lookup(SAMPLE_LST);
  $("connect").onclick = connect;
  $("again").onclick = () => {
    S.address = null;
    setHash();
    $("addr").value = "";
    showHome();
    $("addr").focus();
  };
  document.querySelectorAll(".seg button").forEach(
    (b) =>
      (b.onclick = () => {
        S.unit = b.dataset.unit;
        document.querySelectorAll(".seg button").forEach((x) => x.setAttribute("aria-selected", String(x === b)));
        render();
      }),
  );
  setInterval(() => S.info && renderSummary(S.info.stakeAccounts.length ? currentPaydays() : []), 30e3);
  serverReady = fetch("/api/health")
    .then((r) => r.json())
    .then((h) => (SERVER = h))
    .catch(() => {});
  if (!parseAddress(hash.get("a"))) showHome();
  if (hash.get("a")) serverReady.then(() => lookup(hash.get("a")));
  // a shared link opened in a tab that already shows Paydays
  window.addEventListener("hashchange", () => {
    const h = new URLSearchParams(location.hash.slice(1));
    const a = h.get("a");
    const c = (h.get("c") || "").toLowerCase();
    if (c && c !== CUR && [...$("currency").options].some((o) => o.value === c)) {
      CUR = c;
      $("currency").value = c;
    }
    if (a && (a !== S.address || S.home)) serverReady.then(() => lookup(a));
  });
}

init();
