"use strict";
/**
 * Failover for REST-style APIs (block explorers, indexers), the counterpart of lib/rpc.js.
 *
 * A network has several backends, possibly of different kinds (Esplora, BlockCypher…),
 * so the caller gets the backend and builds its own request. A backend that fails is
 * skipped for a while; one that says "rate limited" is skipped briefly and retried.
 * Requests per host are capped (and spaced out for strict free tiers) across networks.
 */

const ATTEMPT_TIMEOUT = 8000;
const COOLDOWN_MS = 60000;            // a failing backend is avoided this long
const RATE_LIMIT_COOLDOWN_MS = 12000; // ... or this long after "rate limited"
const RATE_LIMIT_ROUNDS = 3;          // waits for a rate-limited backend before giving up
const RATE_LIMIT_RE = /limit|too many|429|quota|exceeded|throttl/i;

// Parallel requests per host (or per "host#lane", e.g. one JSON-RPC method), and minimum
// gap between requests, to stay under free-tier limits.
const SOLANA_PUBLIC = {
  // Solana's own public servers allow, per IP and per server, 10 calls per 10 s for these
  // methods and 50 for getMultipleAccounts (x-ratelimit-method-limit headers).
  "#getTokenAccountsByOwner": { concurrency: 2, gapMs: 1050 },
  "#getSignaturesForAddress": { concurrency: 2, gapMs: 1050 },
  "#getMultipleAccounts": { concurrency: 2, gapMs: 220 },
};
const HOST_LIMITS = {
  "api.blockcypher.com": { concurrency: 1, gapMs: 350 },
  "api.trongrid.io": { concurrency: 2, gapMs: 120 },
  // TON indexers allow about 1 request per second without an API key.
  "toncenter.com": { concurrency: 1, gapMs: 1300 },
  "tonapi.io": { concurrency: 1, gapMs: 1100 },
  "api.koios.rest": { concurrency: 2, gapMs: 250 },
  default: { concurrency: 4, gapMs: 0 },
};
for (const host of ["api.mainnet-beta.solana.com", "api.mainnet.solana.com"]) {
  for (const [lane, lim] of Object.entries(SOLANA_PUBLIC)) HOST_LIMITS[host + lane] = lim;
}

class HttpError extends Error {
  constructor(message, { rateLimited = false } = {}) {
    super(message);
    this.rateLimited = rateLimited || RATE_LIMIT_RE.test(message);
  }
}

/**
 * The server answered, but the answer says no (a contract call that reverts, an unknown coin
 * type…). Passed straight to the caller: the server stays healthy and no other server is tried.
 */
class AnswerError extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const slots = new Map(); // host or host#lane -> { active, queue, last }
function withHostSlot(url, fn, lane) {
  const host = new URL(url).host;
  const key = lane && HOST_LIMITS[`${host}#${lane}`] ? `${host}#${lane}` : host;
  const lim = HOST_LIMITS[key] || HOST_LIMITS.default;
  let s = slots.get(key);
  if (!s) slots.set(key, (s = { active: 0, queue: [], last: 0 }));
  return new Promise((resolve, reject) => {
    const run = async () => {
      s.active++;
      const wait = s.last + lim.gapMs - Date.now();
      s.last = Math.max(Date.now(), s.last + lim.gapMs);
      if (wait > 0) await sleep(wait);
      fn().then(resolve, reject).finally(() => {
        s.active--;
        if (s.queue.length) s.queue.shift()();
      });
    };
    s.active < lim.concurrency ? run() : s.queue.push(run);
  });
}

// Big integers (satoshis, sun) can exceed 2^53: keep these fields as strings.
function parseJson(text, bigFields) {
  if (bigFields && bigFields.length) {
    const re = new RegExp(`"(${bigFields.join("|")})":\\s*(-?\\d+)`, "g");
    text = text.replace(re, '"$1":"$2"');
  }
  try { return JSON.parse(text); } catch { throw new HttpError("invalid JSON"); }
}

// Optional API keys, from the environment only (never stored in files).
function extraHeaders(url) {
  const host = new URL(url).host;
  const env = process.env;
  if (host === "api.trongrid.io" && env.TRONGRID_API_KEY) return { "TRON-PRO-API-KEY": env.TRONGRID_API_KEY };
  if (host === "toncenter.com" && env.TONCENTER_API_KEY) return { "X-API-Key": env.TONCENTER_API_KEY };
  if (host === "tonapi.io" && env.TONAPI_KEY) return { authorization: `Bearer ${env.TONAPI_KEY}` };
  if (host === "api.koios.rest" && env.KOIOS_API_KEY) return { authorization: `Bearer ${env.KOIOS_API_KEY}` };
  return {};
}

async function request(url, { method = "GET", body, bigFields, lane } = {}) {
  return withHostSlot(url, async () => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ATTEMPT_TIMEOUT);
    try {
      const res = await fetch(url, {
        method,
        headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}), ...extraHeaders(url) },
        body: body ? JSON.stringify(body) : undefined,
        signal: ctl.signal,
      });
      const text = await res.text();
      if (res.status === 429) throw new HttpError("HTTP 429 rate limited", { rateLimited: true });
      if (!res.ok) throw new HttpError(`HTTP ${res.status}${text && text.length < 120 ? `: ${text.trim()}` : ""}`);
      return parseJson(text, bigFields);
    } catch (e) {
      if (e.name === "AbortError") throw new HttpError("timeout");
      if (e instanceof HttpError) throw e;
      throw new HttpError(e.message || "network error");
    } finally {
      clearTimeout(timer);
    }
  }, lane);
}
const http = {
  getJson: (url, bigFields) => request(url, { bigFields }),
  // JSON-RPC bodies are paced per method where a server has per-method limits.
  postJson: (url, body, bigFields) => request(url, { method: "POST", body, bigFields, lane: body && body.jsonrpc ? body.method : undefined }),
};

class BackendPool {
  /** @param opts { spread }: spread requests over all healthy backends instead of preferring the first. */
  constructor(backends, { spread = false } = {}) {
    this.list = backends.map((b) => ({ ...b, failUntil: 0, fails: 0 }));
    this.lastErrors = [];
    this.spread = spread;
    this.rr = 0;
  }

  // Healthy backends in config order (the first is usually the richest API), or rotated
  // when spreading load.
  healthy() {
    const now = Date.now();
    const h = this.list.filter((b) => b.failUntil <= now);
    if (!this.spread || h.length < 2) return h;
    const k = this.rr++ % h.length;
    return [...h.slice(k), ...h.slice(0, k)];
  }

  /** Runs fn(backend, http) on one backend after another until one succeeds. */
  async run(fn) {
    for (let round = 0; ; round++) {
      let order = this.healthy();
      if (!order.length) {
        // Every backend failed a moment ago. Wait only if one is just rate limited.
        const soonest = Math.min(...this.list.map((b) => b.failUntil)) - Date.now();
        if (round < RATE_LIMIT_ROUNDS && soonest <= RATE_LIMIT_COOLDOWN_MS) { await sleep(soonest + 50); continue; }
        throw new Error(`all servers failed (${this.lastErrors.join("; ") || "unavailable"})`);
      }
      const errors = [];
      let rateLimited = false;
      for (const b of order) {
        try {
          const r = await fn(b, http);
          b.fails = Math.max(0, b.fails - 1);
          return r;
        } catch (e) {
          if (e instanceof AnswerError) throw e;
          const rl = !!e.rateLimited;
          rateLimited = rateLimited || rl;
          b.fails++;
          b.failUntil = Date.now() + (rl ? RATE_LIMIT_COOLDOWN_MS : COOLDOWN_MS);
          errors.push(`${new URL(b.url).host}: ${String(e.message).slice(0, 60)}`);
        }
      }
      this.lastErrors = errors;
      if (!rateLimited || round >= RATE_LIMIT_ROUNDS) throw new Error(`all servers failed (${errors.join("; ")})`);
    }
  }
}

const pools = new Map();
/** One pool per network (and its health info) for as long as its backend list is unchanged. */
function poolFor(id, backends, opts) {
  const key = JSON.stringify([backends, opts]);
  let p = pools.get(id);
  if (!p || p.key !== key) {
    p = new BackendPool(backends, opts);
    p.key = key;
    pools.set(id, p);
  }
  return p;
}

module.exports = { poolFor, BackendPool, HttpError, AnswerError, http };
