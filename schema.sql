-- Paydays storage (Cloudflare D1 / SQLite). Only public chain and price data; never who looked something up.

-- Hourly prices from the Coingecko API in 88-day chunks, so each chunk is one call (the API returns hourly points
-- for windows of up to 90 days). points: JSON [[unix seconds, price], ...]. A closed chunk never changes.
CREATE TABLE IF NOT EXISTS prices (
  coin TEXT NOT NULL,
  currency TEXT NOT NULL,
  chunk INTEGER NOT NULL,
  points TEXT NOT NULL,
  closed INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (coin, currency, chunk)
);

-- A stake account's reward for a finished epoch (lamports). amount NULL = that account earned nothing that epoch.
CREATE TABLE IF NOT EXISTS rewards (
  account TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  amount INTEGER,
  post_balance INTEGER,
  effective_slot INTEGER,
  commission INTEGER,
  PRIMARY KEY (account, epoch)
);

-- How many credits of the Solana endpoint's allowance were used on a UTC day (YYYY-MM-DD). A count, nothing else.
-- The Worker also creates this table itself when it first needs it.
CREATE TABLE IF NOT EXISTS rpc_daily (
  day TEXT PRIMARY KEY,
  credits INTEGER NOT NULL
);

-- When Coingecko last refused the paid key (name 'pro-refused', unix ms; 0 = it is accepted), and how many credits of
-- the free Demo plan were used on a UTC day ('demo YYYY-MM-DD') and in a UTC month ('demo YYYY-MM').
-- The Worker also creates this table itself when it first needs it.
CREATE TABLE IF NOT EXISTS coingecko_ledger (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);

-- When a block was made (unix seconds): the time a payday landed.
CREATE TABLE IF NOT EXISTS block_times (
  slot INTEGER PRIMARY KEY,
  time INTEGER NOT NULL
);
