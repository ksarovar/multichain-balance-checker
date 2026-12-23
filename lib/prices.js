"use strict";
/**
 * USD prices from DefiLlama's free coins API (no key needed).
 * Only coin ids (e.g. "coingecko:ethereum") and token contract / mint addresses
 * (e.g. "solana:EPjF…") are sent, never wallet addresses.
 * Prices are cached in memory for 5 minutes.
 */

const API = "https://coins.llama.fi/prices/current/";
const TTL = 5 * 60 * 1000;
const CHUNK = 60;
const cache = new Map(); // DefiLlama key -> { price, symbol, decimals, t }

const encodeKey = (k) => {
  const i = k.indexOf(":");
  return k.slice(0, i + 1) + encodeURIComponent(k.slice(i + 1));
};

async function fetchChunk(keys) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    const url = API + keys.map(encodeKey).join(",") + "?searchWidth=6h";
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    const now = Date.now();
    for (const k of keys) {
      const c = body.coins && body.coins[k];
      cache.set(k, {
        price: c && typeof c.price === "number" ? c.price : null,
        symbol: c && typeof c.symbol === "string" ? c.symbol : null,
        decimals: c && Number.isInteger(c.decimals) ? c.decimals : null,
        t: now,
      });
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param keys  DefiLlama coin keys: "coingecko:<id>" or "<chain>:<token address>"
 * @returns     Map key -> { price, symbol, decimals } for coins that have a price.
 *              Never throws: if the price service is down, .failed is true.
 */
async function getPriceInfo(keys) {
  const now = Date.now();
  const want = [...new Set(keys.filter(Boolean))];
  const missing = want.filter((k) => !cache.has(k) || now - cache.get(k).t > TTL);
  const chunks = [];
  for (let i = 0; i < missing.length; i += CHUNK) chunks.push(missing.slice(i, i + CHUNK));
  let failed = false;
  await Promise.all(chunks.map((c) => fetchChunk(c).catch(() => { failed = true; })));
  const out = new Map();
  for (const k of want) {
    const c = cache.get(k);
    if (c && c.price != null) out.set(k, { price: c.price, symbol: c.symbol, decimals: c.decimals });
  }
  out.failed = failed;
  return out;
}

/**
 * @param ids  CoinGecko ids
 * @returns    Map id -> USD price (missing ids are left out). Never throws: if the price
 *             service is down, balances still show, just without USD values.
 */
async function getPrices(ids) {
  const info = await getPriceInfo(ids.filter(Boolean).map((id) => "coingecko:" + id));
  const out = new Map();
  for (const [k, v] of info) out.set(k.slice("coingecko:".length), v.price);
  out.failed = info.failed;
  return out;
}

module.exports = { getPrices, getPriceInfo };
