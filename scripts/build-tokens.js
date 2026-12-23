#!/usr/bin/env node
/**
 * Builds data/tokens.json: the ERC-20 tokens checked on each chain.
 *
 * Sources (all public, no keys):
 *   - Uniswap default token list, Superchain token list, PancakeSwap extended list
 *   - CoinGecko coin list (contract addresses per chain) + top coins by market cap
 * Every token is then checked on-chain (decimals() must answer) before it is kept,
 * and ranked by market cap so the most valuable tokens come first.
 *
 * Usage: node scripts/build-tokens.js [--cache <dir>] [--max <tokens per chain>]
 * Downloads are kept in the cache dir (default ./.cache) and reused on the next run.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { loadChains } = require("../lib/balances");
const { rpcFor } = require("../lib/rpc");
const { multicall, ERC20 } = require("../lib/multicall");

const args = process.argv.slice(2);
const arg = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const CACHE = path.resolve(arg("--cache", path.join(__dirname, "..", ".cache")));
const MAX = parseInt(arg("--max", "500"), 10);
const RANKED_PAGES = 8; // 8 x 250 = top 2000 coins by market cap
const OUT = path.join(__dirname, "..", "data", "tokens.json");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cached(file, url, { retries = 4 } = {}) {
  const p = path.join(CACHE, file);
  if (fs.existsSync(p)) {
    try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { /* re-download */ }
  }
  for (let i = 0; ; i++) {
    const res = await fetch(url);
    if (res.status === 429 && i < retries) { console.log(`  rate limited, waiting… (${file})`); await sleep(30000); continue; }
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    const text = await res.text();
    const json = JSON.parse(text);
    fs.mkdirSync(CACHE, { recursive: true });
    fs.writeFileSync(p, text);
    return json;
  }
}

const isAddr = (a) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const SKIP = new Set(["0x0000000000000000000000000000000000000000", "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"]);
// Contracts that just mirror a chain's native coin balance (counting them would double it).
const NATIVE_MIRRORS = {
  137: ["0x0000000000000000000000000000000000001010"],   // Polygon POL (MRC20)
  42220: ["0x471ece3750da237f93b8e339c536989b8978a438"], // Celo CELO (GoldToken)
  1088: ["0xdeaddeaddeaddeaddeaddeaddeaddeaddead0000"],  // Metis METIS
  324: ["0x000000000000000000000000000000000000800a"],   // zkSync Era ETH (L2BaseToken)
};

async function main() {
  console.log("Loading token lists…");
  const lists = [
    (await cached("uniswap.json", "https://tokens.uniswap.org")).tokens,
    (await cached("superchain.json", "https://static.optimism.io/optimism.tokenlist.json")).tokens,
    (await cached("pancake.json", "https://tokens.pancakeswap.finance/pancakeswap-extended.json")).tokens,
  ].flat();
  const coins = await cached("cg-coins-list.json", "https://api.coingecko.com/api/v3/coins/list?include_platform=true");
  const rank = new Map();
  const mSymbol = new Map();
  for (let p = 1; p <= RANKED_PAGES; p++) {
    const page = await cached(`cg-markets-${p}.json`, `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=${p}`);
    if (!Array.isArray(page)) throw new Error(`markets page ${p} is not a list`);
    page.forEach((c, i) => { if (!rank.has(c.id)) { rank.set(c.id, (p - 1) * 250 + i + 1); mSymbol.set(c.id, c.symbol); } });
    if (p < RANKED_PAGES && !fs.existsSync(path.join(CACHE, `cg-markets-${p + 1}.json`))) await sleep(6000);
  }

  // platform -> lowercase address -> coingecko id
  const byPlatform = new Map();
  for (const c of coins) {
    for (const [plat, addr] of Object.entries(c.platforms || {})) {
      if (!isAddr(addr)) continue;
      if (!byPlatform.has(plat)) byPlatform.set(plat, new Map());
      const m = byPlatform.get(plat);
      const a = addr.toLowerCase();
      // If several coins claim one address, keep the better-ranked one.
      if (!m.has(a) || (rank.get(c.id) || 1e9) < (rank.get(m.get(a)) || 1e9)) m.set(a, c.id);
    }
  }

  const chains = loadChains();
  const out = {};
  let total = 0;
  for (const chain of chains) {
    const plat = byPlatform.get(chain.coingeckoPlatform) || new Map();
    const cand = new Map();
    const add = (addr, symbol, curated) => {
      const a = addr.toLowerCase();
      if (SKIP.has(a) || (NATIVE_MIRRORS[chain.chainId] || []).includes(a)) return;
      const cg = plat.get(a) || null;
      const prev = cand.get(a);
      if (prev) { prev.curated = prev.curated || curated; return; }
      cand.set(a, { addr, symbol: String(symbol || "").slice(0, 16), cg, rank: (cg && rank.get(cg)) || 1e9, curated });
    };
    for (const t of lists) if (t.chainId === chain.chainId && isAddr(t.address)) add(t.address, t.symbol, true);
    for (const [a, id] of plat) if (rank.has(id)) add(a, (mSymbol.get(id) || "").toUpperCase(), false);

    // Most valuable first; unranked tokens from trusted lists after that.
    const list = [...cand.values()].sort((x, y) => x.rank - y.rank).slice(0, MAX);
    if (!list.length) { out[chain.chainId] = []; continue; }

    // Check on-chain that every token answers decimals().
    let results;
    try {
      const rpc = rpcFor(chain);
      const calls = list.map((t) => ({ target: t.addr, data: ERC20.encodeFunctionData("decimals") }));
      if (chain.multicall) {
        results = await multicall(rpc, chain.multicall, calls);
      } else {
        results = await Promise.all(calls.map((c) => rpc.request("eth_call", [{ to: c.target, data: c.data }, "latest"])
          .then((data) => ({ success: data !== "0x", data }), () => ({ success: false }))));
      }
    } catch (e) {
      console.log(`  ${chain.name}: couldn't verify tokens (${e.message.slice(0, 80)}), skipping`);
      out[chain.chainId] = [];
      continue;
    }
    const kept = [];
    list.forEach((t, i) => {
      const r = results[i];
      if (!r || !r.success) return;
      let dec;
      try { dec = Number(ERC20.decodeFunctionResult("decimals", r.data)[0]); } catch { return; }
      if (!(dec >= 0 && dec <= 36)) return;
      kept.push([ethersChecksum(t.addr), t.symbol || "?", dec, t.cg]);
    });
    out[chain.chainId] = kept;
    total += kept.length;
    console.log(`  ${chain.name.padEnd(18)} ${String(kept.length).padStart(4)} tokens  (${list.length - kept.length} dropped)`);
  }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ generated: new Date().toISOString(), tokens: out }));
  console.log(`Wrote ${total} tokens for ${chains.length} chains to ${path.relative(process.cwd(), OUT)}`);
}

function ethersChecksum(a) {
  return require("ethers").ethers.getAddress(a.toLowerCase());
}

main().catch((e) => { console.error(e); process.exit(1); });
