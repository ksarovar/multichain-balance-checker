"use strict";
/**
 * Balance scanning shared by the CLI (balance.js) and the web UI (server.js).
 *
 * Work is done per chain: all wallets on one chain are checked together through Multicall3
 * (native balance + every known token in a few eth_calls). Chains run in parallel and
 * independently: if one chain's RPCs are all down, only that chain shows an error.
 */

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { rpcFor } = require("./rpc");
const { multicall, MC, ERC20 } = require("./multicall");
const { getPrices } = require("./prices");

const ROOT = path.join(__dirname, "..");
const CHAIN_DEADLINE_MS = 20000;

const ALIASES = {
  eth: "ethereum", bsc: "bnb smart chain", bnb: "bnb smart chain", arb: "arbitrum one", op: "optimism",
  avax: "avalanche c-chain", matic: "polygon", pol: "polygon", zksync: "zksync era", gnosis: "gnosis", xdai: "gnosis",
};

function loadChains(configPath) {
  return JSON.parse(fs.readFileSync(configPath || process.env.CHAINS_FILE || path.join(ROOT, "chains.json"), "utf8"));
}

let tokenCache = null;
// Tokens per chainId: data/tokens.json (built by scripts/build-tokens.js) plus any
// "tokens" listed for a chain in chains.json.
function tokensFor(chain) {
  if (!tokenCache) {
    try {
      tokenCache = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "tokens.json"), "utf8")).tokens || {};
    } catch {
      tokenCache = {};
    }
  }
  const list = (tokenCache[chain.chainId] || []).map(([address, symbol, decimals, cg]) => ({ address, symbol, decimals, cg }));
  for (const t of chain.tokens || []) {
    if (!list.some((x) => x.address.toLowerCase() === t.address.toLowerCase())) list.push({ cg: null, ...t });
  }
  return list;
}

const POPULAR = [1, 56, 137, 42161, 10, 8453, 43114, 324, 59144, 534352, 100, 5000, 146, 130];

// Names, short names, chainIds, or "popular".
function filterChains(chains, wanted) {
  if (!wanted || !wanted.length) return chains;
  const w = wanted.map((c) => String(c).trim().toLowerCase()).map((c) => ALIASES[c] || c);
  return chains.filter((c) => w.some((x) => x === String(c.chainId) || c.name.toLowerCase().startsWith(x) || (x === "popular" && POPULAR.includes(c.chainId))));
}

function shortErr(e) {
  return ((e && (e.shortMessage || e.message)) || String(e)).split("\n")[0].slice(0, 160);
}

// ---------- one chain, many wallets ----------

async function scanChain(chain, addresses, { activity = false } = {}) {
  const rpc = rpcFor(chain);
  const tokens = tokensFor(chain);
  const out = new Map(addresses.map((a) => [a, { native: null, tokens: [], failedTokens: 0, txCount: null }]));

  if (chain.multicall) {
    const calls = [];
    for (const a of addresses) {
      calls.push({ kind: "native", a, target: chain.multicall, data: MC.encodeFunctionData("getEthBalance", [a]) });
      for (const t of tokens) calls.push({ kind: "token", a, t, target: t.address, data: ERC20.encodeFunctionData("balanceOf", [a]) });
    }
    const results = await multicall(rpc, chain.multicall, calls);
    results.forEach((r, i) => {
      const c = calls[i], w = out.get(c.a);
      if (!r.success) { if (c.kind === "token") w.failedTokens++; return; }
      let v;
      try { v = BigInt(r.data.slice(0, 66)); } catch { if (c.kind === "token") w.failedTokens++; return; }
      if (c.kind === "native") w.native = v;
      else if (v > 0n) w.tokens.push({ t: c.t, v });
    });
    // getEthBalance failed for some wallets (rare): fall back to eth_getBalance.
    await Promise.all(addresses.filter((a) => out.get(a).native === null).map(async (a) => {
      out.get(a).native = BigInt(await rpc.request("eth_getBalance", [a, "latest"]));
    }));
  } else {
    await Promise.all(addresses.map(async (a) => {
      const w = out.get(a);
      w.native = BigInt(await rpc.request("eth_getBalance", [a, "latest"]));
      await Promise.all(tokens.map(async (t) => {
        try {
          const data = await rpc.request("eth_call", [{ to: t.address, data: ERC20.encodeFunctionData("balanceOf", [a]) }, "latest"]);
          const v = BigInt(data.slice(0, 66));
          if (v > 0n) w.tokens.push({ t, v });
        } catch { w.failedTokens++; }
      }));
    }));
  }

  // Safety net: a token whose balance is exactly the native balance is a mirror of the
  // native coin (e.g. Polygon's 0x…1010), not a second asset.
  for (const w of out.values()) {
    if (w.native && w.native > 0n) w.tokens = w.tokens.filter(({ v }) => v !== w.native);
  }

  if (activity) {
    await Promise.all(addresses.map(async (a) => {
      try { out.get(a).txCount = parseInt(await rpc.request("eth_getTransactionCount", [a, "latest"]), 16); } catch { /* leave null */ }
    }));
  }
  return out;
}

// ---------- many wallets, many chains ----------

// One wallet's result on one chain.
function chainEntry(chain, address, d, error, prices) {
  const base = { chain: chain.name, chainId: chain.chainId, explorer: chain.explorer ? `${chain.explorer}/address/${address}` : null };
  if (error) return { ...base, native: null, tokens: [], error, usd: 0 };
  const usd = (cg, amount) => (cg && prices.has(cg) ? Number(amount) * prices.get(cg) : null);
  const nBal = ethers.formatEther(d.native);
  const nUsd = usd(chain.coingeckoNative, nBal);
  const tokens = d.tokens.map(({ t, v }) => {
    const bal = ethers.formatUnits(v, t.decimals);
    return { symbol: t.symbol, address: t.address, raw: v.toString(), balance: bal, price: t.cg ? prices.get(t.cg) ?? null : null, usd: usd(t.cg, bal) };
  }).sort((a, b) => (b.usd || 0) - (a.usd || 0));
  return {
    ...base,
    native: { symbol: chain.symbol, raw: d.native.toString(), balance: nBal, price: prices.get(chain.coingeckoNative) ?? null, usd: nUsd },
    tokens,
    failedTokens: d.failedTokens,
    txCount: d.txCount,
    error: null,
    usd: (nUsd || 0) + tokens.reduce((n, t) => n + (t.usd || 0), 0),
  };
}

/**
 * @param wallets  [{ address, source }]
 * @param chains   chain configs
 * @param opts     { activity: bool, prices: bool (default true),
 *                   onChain: fn({ chainId, name, ok, error, entries: { [address]: entry } })
 *                   called as soon as each chain is done, for live progress }
 * @returns        { wallets: [...], chains: [{ chainId, name, ok, error }], pricesAvailable }
 */
async function checkWallets(wallets, chains, opts = {}) {
  const addresses = [...new Set(wallets.map((w) => w.address))];
  let pricesFailed = false;

  // Each chain: scan, fetch prices for what it found, report. Chains run in parallel and
  // are fully independent of each other.
  const done = await Promise.all(chains.map(async (chain) => {
    let timer, data = null, error = null;
    try {
      // Bigger jobs (many wallets x many tokens) get proportionally more time.
      const work = addresses.length * (tokensFor(chain).length + 1);
      const ms = CHAIN_DEADLINE_MS + Math.ceil(work / 250) * 400;
      const deadline = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("network did not answer in time")), ms); });
      data = await Promise.race([scanChain(chain, addresses, opts), deadline]);
    } catch (e) {
      error = shortErr(e);
    } finally {
      clearTimeout(timer);
    }
    let prices = new Map();
    if (data && opts.prices !== false) {
      const ids = [];
      for (const w of data.values()) {
        if (w.native > 0n) ids.push(chain.coingeckoNative);
        for (const { t } of w.tokens) if (t.cg) ids.push(t.cg);
      }
      if (ids.length) {
        prices = await getPrices(ids);
        if (prices.failed) pricesFailed = true;
      }
    }
    const entries = {};
    for (const a of addresses) entries[a] = chainEntry(chain, a, data && data.get(a), error, prices);
    const status = { chainId: chain.chainId, name: chain.name, ok: !error, error };
    if (opts.onChain) { try { opts.onChain({ ...status, entries }); } catch { /* listener problems never break the scan */ } }
    return { status, entries };
  }));

  const reports = wallets.map((w) => {
    const chainsOut = done.map((c) => c.entries[w.address])
      .sort((a, b) => b.usd - a.usd || (a.error ? 1 : 0) - (b.error ? 1 : 0));
    return { ...w, usd: chainsOut.reduce((n, c) => n + c.usd, 0), chains: chainsOut };
  });

  return {
    wallets: reports,
    chains: done.map((c) => c.status),
    pricesAvailable: opts.prices === false ? false : !pricesFailed,
  };
}

module.exports = { loadChains, filterChains, tokensFor, checkWallets, shortErr };
