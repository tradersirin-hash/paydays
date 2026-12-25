// Runs Paydays on this machine without Wrangler: node:http serves public/ and the Worker's API handler, SQLite
// stands in for D1, memory for the cache, and the cron runs every 30 minutes.
//
//   node local/dev.mjs                 reads .env if there is one (see .env.example); all of it is optional
//   node local/dev.mjs --env FILE      reads another env file instead
//   node local/dev.mjs --port 8790
// The key is read into memory and never printed.
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryCache } from "../src/coingecko.js";
import { redact } from "../src/rpc.js";
import { context, handle, tick } from "../src/worker.js";
import { openD1 } from "./d1.mjs";

const args = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PUBLIC = join(ROOT, "public");
const port = Number(arg("--port", process.env.PORT || 8787));
const env = { ...readVars(resolve(arg("--env", join(ROOT, ".env")))) };
for (const k of Object.keys(env)) if (env[k] === "") delete env[k];
env.DB = openD1(arg("--db", join(ROOT, "local", "paydays.sqlite")));
env.__cache = new MemoryCache();

console.log(`Coingecko: ${env.COINGECKO_API_KEY ? `key set (plan ${env.COINGECKO_PLAN || "pro"})` : env.COINGECKO_DEMO_KEY ? "Demo key only" : "no key (keyless public API, slow)"}${env.COINGECKO_API_KEY && env.COINGECKO_DEMO_KEY ? ", Demo key ready if it is refused" : ""}`);
console.log(`Solana: ${env.SOLANA_RPC_URL && !env.SOLANA_RPC_URL.includes("api.mainnet-beta.solana.com") ? "SOLANA_RPC_URL set" : "public endpoint (about one reward read every 2-3 seconds)"}`);

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8", ".webmanifest": "application/manifest+json" };

createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  try {
    if (url.pathname.startsWith("/api/")) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = req.method === "POST" ? Buffer.concat(chunks) : undefined;
      const response = await handle(new Request(url, { method: req.method, headers: req.headers, body }), context(env, null));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
      console.log(`${req.method} ${url.pathname}${url.search} ${response.status}`);
      return;
    }
    let file = normalize(join(PUBLIC, decodeURIComponent(url.pathname)));
    if (!file.startsWith(PUBLIC)) throw new Error("outside public/");
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
    if (!existsSync(file)) file = join(PUBLIC, "index.html");
    res.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(readFileSync(file));
  } catch (e) {
    console.error(redact(e?.stack || e, env.SOLANA_RPC_URL));
    res.writeHead(500);
    res.end("error");
  }
}).listen(port, () => console.log(`Paydays on http://localhost:${port}`));

if (!args.includes("--no-cron")) {
  const run = () => tick(context(env, null)).catch((e) => console.error("tick", redact(e?.message || e, env.SOLANA_RPC_URL)));
  setInterval(run, 30 * 60e3);
  setTimeout(run, 2000);
}

function readVars(file) {
  if (!existsSync(file)) return {};
  const out = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (line.trim().startsWith("#")) continue;
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
  }
  return out;
}
