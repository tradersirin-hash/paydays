# Paydays

**Staked SOL gets paid about once a day. Paydays shows every one of those paydays in your own money, at the price the hour it landed.**
One public stake account was paid 208 times in 2026 (to 11 Dec): 77.47 SOL, worth $7,132 on the days it arrived.

**Live:** https://paydays.tradersirin.workers.dev · it opens on a sample's result; paste a Solana address or connect a wallet (read-only) to see yours.

![Paydays: a year of paydays for a sample stake account](docs/screenshots/02-paydays.png)

Data by [Coingecko API](https://www.coingecko.com/en/api). Staking data read from Solana mainnet.

## For judges

| | |
|---|---|
| **What it is** | A payslip for staked SOL. Solana pays stakers at the end of every epoch; Paydays lists each payday with the SOL received, the SOL price that hour (Coingecko) and what it was worth, in any of 45 currencies. |
| **Try it in 30 seconds** | Open the live link: a year of real paydays is already there, for a public stake account owned by a stake pool program. Tap a bar for its payslip. Then tap **a sample liquid staking token holder** for the "cash today" panel. |
| **Could someone new to crypto use it without help?** | Yes: one box, one button. No sign-up, nothing to sign, no jargon left unexplained ("payday" = epoch reward). Your currency is picked from your browser's language. Every number says where it came from. |
| **Coingecko API** | Hourly SOL price history in your currency to value each payday; current prices of SOL and LSTs; onchain token data and SOL pools for the long tail of liquid staking tokens. [Details](#how-the-coingecko-api-is-used) |
| **Solana** | Reads mainnet directly: stake accounts an address controls, each epoch's reward (`getInflationReward`), the block it landed in, and stake pool accounts for what backs each LST. [Details](#how-solana-is-used) |
| **Real data only** | No mock numbers anywhere. The samples are real mainnet accounts owned by programs, not people. The stake sample opens on a saved result with its date on it, and a live reading replaces it. |
| **Code** | Plain JavaScript, no framework, no build step. A Cloudflare Worker (API + static page) and D1. 52 tests: `npm test`. |

## What you see

1. **Your paydays.** Totals for the last 7 days, this month and this year; a calendar with one bar per payday; tap a bar for its payslip: SOL received, the Coingecko hourly price, value then and now, the epoch and slot it was paid in.
2. **Where did the money come from?** The change in your stake's value split into what staking paid you and what SOL's price did, plus stake you added or took out. The parts add up to your stake today.
3. **If you needed cash today.** Facts, not advice, and no route is ranked:
   - native stake: unstake, free to withdraw after the next payday (with the countdown);
   - liquid staking tokens: what backs one token on chain, what the market pays (Coingecko), the gap, and each way out with what it gives you now: sell on the market (with the size of its SOL pools), withdraw SOL from the stake pool (its fee, whether its reserve is big enough, whether the pool allows it), or withdraw a stake account and unstake.
4. **Year-end statement.** Every payday of the year by month, a CSV (`paid_at_utc, epoch, sol_received, sol_price_EUR, price_time_utc, value_EUR, stake_accounts`) and a printable page. Not tax advice: it lists what landed and what it was worth at the time.
5. **How Paydays knows this.** Every Solana RPC method and Coingecko endpoint behind the page, with how many calls were made and how many were served from storage.

| | |
|---|---|
| ![Where did the money come from](docs/screenshots/03-where.png) | ![If you needed cash today](docs/screenshots/04-cash-today.png) |
| ![Year-end statement](docs/screenshots/05-statement.png) | ![Home](docs/screenshots/01-home.png) |

## How the Coingecko API is used

All calls go through the Paydays Worker, which keeps the key; the browser never sees it.

| Endpoint | What for |
|---|---|
| `/coins/{id}/market_chart/range` | Hourly SOL price in your currency, in 88-day windows (the API returns hourly points for windows up to 90 days). Each payday is valued at the hourly point nearest the block it landed in. Finished windows are kept in D1 and never fetched again. |
| `/simple/price` | SOL and listed LSTs now, in SOL and in your currency, with when each price was last updated. |
| `/simple/supported_vs_currencies` | The currencies you can pick (the fiat ones). |
| `/onchain/networks/{network}/tokens/multi/{addresses}` | Names, logos, onchain prices and liquidity for up to 30 liquid staking tokens at once, including the long tail that has no coin page. |
| `/onchain/networks/{network}/tokens/{address}/pools` | The SOL-paired pools of an LST: how much could be sold, and where. |

When an LST's aggregated coin price has stopped updating (some LSTs stop trading on the markets it is built from), Paydays says so and uses the token's onchain pool price instead; if there is none either, it shows no market price.

If the paid key is refused (it ended, or its plan changed), the Worker makes the same call with a free Demo key (`COINGECKO_DEMO_KEY`) and stays on it, trying the paid one again once an hour. `/api/health` says which plan is in use and how many Demo credits this month took. Two things differ on the Demo plan:

- **Credits.** It has 10,000 a month. Paydays uses at most 5,000, and at most 500 in a day; the cron then refreshes prices every six hours instead of every half hour (about 370 credits a month). A visit costs 1 to 3 credits, a liquid staking token 3 to 5 more. Past the limit, the prices already kept in D1 are still served.
- **History.** Hourly prices reach back about three months, daily ones 365 days. Windows that D1 already has in hourly prices stay as they are. For others Paydays uses the day's price (00:00 UTC) nearest each payday, or none if it is older than 365 days, and the page says how many paydays that concerns.

`node local/fill-prices.mjs URL --run` fills a site's D1 with a year's hourly prices in all 45 currencies while the paid key works (at most 225 calls; without `--run` it only says what it would do).

## How Solana is used

Read-only JSON-RPC against mainnet, no SDK. The page sends its reads to the Worker's relay (`POST /api/rpc`), which allows only these methods with their parameters checked, because the public endpoint refuses browsers and cloud servers.

| Method | What for |
|---|---|
| `getEpochInfo` | Where the current epoch is: when the next payday comes. |
| `getAccountInfo` | Whether the address is a wallet or a stake account; Marinade's state for mSOL's backing. |
| `getProgramAccounts` (Stake program, by staker or withdrawer) | The stake accounts an address controls. |
| `getTokenAccountsByOwner` | Token balances, to find liquid staking tokens (1,769 stake pools recognised, read from the chain). |
| `getInflationReward` | Each stake account's reward for each epoch: the paydays. Read newest first; finished epochs are kept in D1 and in the browser, so nothing is read twice. |
| `getBlockTime` | When the block that paid an epoch's rewards was made. |
| `getMultipleAccounts` | SPL stake pool accounts: backing per token, fees, reserve, last update epoch. |

Epochs are 432,000 slots. Slots took about 400 ms until mid-2026 and about 214 ms since November 2026, so paydays went from about every two days to about once a day; Paydays measures the current pace from recent epochs.

## Run it yourself

Needs Node.js 22.13 or newer. No packages to install for a local run.

```sh
git clone https://github.com/tradersirin-hash/paydays
cd paydays
cp .env.example .env    # optional: add a Coingecko API key
npm run dev             # http://localhost:8787
npm test
```

Locally, Node serves the page and the API, SQLite stands in for D1, and Solana is read from the public endpoint (about one reward read every 2–3 seconds; the sample loads at once from a saved snapshot). Without a Coingecko key the keyless public API is used.

Deploy to Cloudflare (Workers free plan):

```sh
npm install                                             # wrangler
npx --no-install wrangler d1 create paydays             # put its id in wrangler.toml
npm run db:init
npx --no-install wrangler secret put COINGECKO_API_KEY   # COINGECKO_PLAN in wrangler.toml: pro or demo
npx --no-install wrangler secret put COINGECKO_DEMO_KEY  # optional: takes over if a paid key is refused
npx --no-install wrangler secret put SOLANA_RPC_URL      # a keyed mainnet endpoint with reward history
npm run deploy
```

| Path | What |
|---|---|
| `public/` | The page: `index.html`, `app.js`, `styles.css`; `lib/` holds the Solana reads, payday maths, LST backing and the stake pool list; `data/` is the sample account's saved result: its paydays, and the Coingecko price each one is valued at in every currency. |
| `src/worker.js` | API: prices, currencies, LST market data, health; the cron keeps the newest price window fresh. |
| `src/rpc.js` | The read-only Solana relay. |
| `src/coingecko.js`, `src/market.js` | Coingecko client and LST market data. |
| `local/` | Local runner, D1 stand-in, and the scripts that rebuild the stake pool list and the sample, and fill a site's price history. |
| `test/` | `node --test`: payday maths, statement CSV, stake pool decoding (a real Jito pool account), the reward reader, relay rules and storage, price windows, stale, missing and daily prices, the switch to the Demo plan and its credits. |

## Privacy

Paydays never asks you to sign anything; connecting a wallet only reads its address. No sign-up, no cookies. The address goes into the link after `#` (which browsers don't send to servers) and into the Solana reads above, which pass through the relay to the Solana endpoint. Paydays keeps no record of who looked up what: the server stores only public chain data it has read (finished-epoch rewards of stake accounts, block times) and hourly prices, plus a count of Solana reads per UTC day and of Coingecko Demo credits per day and month. To keep the shared Solana endpoint's allowance from being used up by one visitor, the relay also counts each visitor's reads by IP address in memory for ten minutes; that count is never written down. The endpoint's URL, which carries its key, never appears in an answer or a log.

## Known limitations

- Paydays counts the inflation rewards that `getInflationReward` reports. MEV tips that some validators pass on to their stakers arrive separately and are not counted.
- It finds the stake accounts an address controls now. Stake accounts that were closed or handed to another address are not found, so their paydays are missing.
- A payday's time is the block its reward landed in; its price is Coingecko's hourly point nearest that time (within 3 hours), or a daily one where the plan in use has no hourly prices; the page then says so.
- For liquid staking tokens Paydays shows the latest payday and the ways out today, not a history of past paydays. Marinade's own ways out (instant with a fee, or delayed) and INF's backing (a pool of many LSTs) are not read yet.
- Months and years are in UTC.
- From January to March the page sums up the year that just ended, for its statement; the 7-day and monthly totals are current.
- The live site reads Solana through a keyed endpoint with a monthly allowance. The relay keeps rewards and block times it has read, so they are never read twice, and uses at most 25,000 credits a day (`RPC_DAILY_CREDITS`) and 1,500 per visitor per ten minutes. Past either limit the page says so and offers the saved sample.

## Prior code

The Coingecko client (`src/coingecko.js`) is adapted from our earlier entry. All product code was written from 11 Dec 2026.

## License

MIT
