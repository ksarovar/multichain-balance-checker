"use strict";
/**
 * JSON-RPC client with automatic failover, one pool per chain.
 *
 * - Every chain has several RPC URLs (see chains.json).
 * - A request goes to the healthiest URL first. If it errors, times out or returns junk,
 *   the next URL is tried at once. If it is merely slow, a backup request is started in
 *   parallel after HEDGE_MS and whichever answers first wins.
 * - A URL that fails is put at the back of the line for COOLDOWN_MS, so later requests
 *   go straight to a working one.
 * - Each chain has its own concurrency limit, so one slow or dead chain never holds up
 *   the others.
 */

const HEDGE_MS = 1500;        // start a backup request if no answer by then
const ATTEMPT_TIMEOUT = 7000; // give up on one URL after this
const COOLDOWN_MS = 60000;    // how long a failed URL is avoided
const RATE_LIMIT_COOLDOWN_MS = 5 * 60000; // longer when the server says we hit its limit
// Parallel requests per chain: 3 per RPC server (load is spread over them), at most 12.
const PER_URL_CONCURRENCY = 2;
const MAX_CHAIN_CONCURRENCY = 8;
// One provider (e.g. drpc.org) often serves many chains: cap requests per provider
// across all chains so we stay under its per-IP rate limit.
const MAX_PER_PROVIDER = 10;
const RATE_LIMIT_RETRIES = [1500, 3000]; // wait, then retry, when every RPC said "rate limited"

const providerSlots = new Map(); // provider domain -> { active, queue }
function providerOf(url) {
  return new URL(url).hostname.split(".").slice(-2).join(".");
}
function withProviderSlot(url, fn) {
  const key = providerOf(url);
  let s = providerSlots.get(key);
  if (!s) providerSlots.set(key, (s = { active: 0, queue: [] }));
  return new Promise((resolve, reject) => {
    const run = () => {
      s.active++;
      fn().then(resolve, reject).finally(() => {
        s.active--;
        if (s.queue.length) s.queue.shift()();
      });
    };
    s.active < MAX_PER_PROVIDER ? run() : s.queue.push(run);
  });
}
const RATE_LIMIT_RE = /limit|rate|too many|429|quota|exceeded|capacity|throttl/i;

class RpcError extends Error {}
// "Transport" failures (timeout, HTTP error, unreachable, garbage) mean the server is down,
// as opposed to the server answering with a JSON-RPC error about the request itself.
class TransportError extends RpcError {}

class ChainRpc {
  constructor(chain) {
    this.chain = chain;
    this.urls = chain.rpcs.map((url) => ({ url, failUntil: 0, fails: 0, okCount: 0, avgMs: 0 }));
    this.active = 0;
    this.queue = [];
    this.nextId = 1;
    this.rr = 0;
  }

  // Healthy URLs first, cooling-down ones last (soonest to recover first). Requests are
  // spread round-robin over the healthy URLs so no single provider takes all the load
  // and hits its rate limit.
  ordered() {
    const now = Date.now();
    const healthy = this.urls.filter((u) => u.failUntil <= now);
    const cooling = this.urls.filter((u) => u.failUntil > now).sort((a, b) => a.failUntil - b.failUntil);
    if (healthy.length > 1) {
      const k = this.rr++ % healthy.length;
      return [...healthy.slice(k), ...healthy.slice(0, k), ...cooling];
    }
    return [...healthy, ...cooling];
  }

  status() {
    const now = Date.now();
    return this.urls.map((u) => ({ url: u.url, healthy: u.failUntil <= now, fails: u.fails, avgMs: Math.round(u.avgMs) }));
  }

  // Concurrency limit per chain.
  limit(fn) {
    return new Promise((resolve, reject) => {
      const run = () => {
        this.active++;
        fn().then(resolve, reject).finally(() => {
          this.active--;
          if (this.queue.length) this.queue.shift()();
        });
      };
      const max = Math.min(MAX_CHAIN_CONCURRENCY, PER_URL_CONCURRENCY * this.urls.length);
      this.active < max ? run() : this.queue.push(run);
    });
  }

  attempt(u, method, params) {
    return withProviderSlot(u.url, () => this.attemptNow(u, method, params));
  }

  async attemptNow(u, method, params) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ATTEMPT_TIMEOUT);
    const t0 = Date.now();
    try {
      const res = await fetch(u.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method, params }),
        signal: ctl.signal,
      });
      if (!res.ok) throw new TransportError(`HTTP ${res.status}${res.status === 429 ? " rate limited" : ""}`);
      let body;
      try { body = await res.json(); } catch { throw new TransportError("invalid JSON"); }
      if (body.error) {
        const msg = String(body.error.message || "RPC error");
        // Provider-side refusals are about the server, not the request: treat as transport.
        if (RATE_LIMIT_RE.test(msg)) throw new TransportError(msg);
        throw new RpcError(msg);
      }
      if (body.result === undefined || body.result === null) throw new RpcError("empty result");
      const ms = Date.now() - t0;
      u.okCount++;
      u.avgMs = u.avgMs ? u.avgMs * 0.7 + ms * 0.3 : ms;
      u.fails = Math.max(0, u.fails - 1);
      return body.result;
    } catch (e) {
      u.fails++;
      u.failUntil = Date.now() + (RATE_LIMIT_RE.test(String(e.message)) ? RATE_LIMIT_COOLDOWN_MS : COOLDOWN_MS);
      if (e.name === "AbortError") throw new TransportError("timeout");
      if (e instanceof RpcError) throw e;
      throw new TransportError(e.message || "network error"); // DNS, refused, reset…
    } finally {
      clearTimeout(timer);
    }
  }

  // Send one request with failover + hedging. Resolves with the first good answer.
  // If every RPC refused because of rate limits, wait a moment and try again.
  request(method, params = [], validate) {
    return this.limit(async () => {
      for (let i = 0; ; i++) {
        try {
          return await this.tryAll(method, params, validate);
        } catch (e) {
          if (!e.rateLimited || i >= RATE_LIMIT_RETRIES.length) throw e;
          await new Promise((r) => setTimeout(r, RATE_LIMIT_RETRIES[i]));
        }
      }
    });
  }

  tryAll(method, params, validate) {
    return new Promise((resolve, reject) => {
      const order = this.ordered();
      let next = 0, pending = 0, done = false, hedgeTimer = null;
      const errors = [];
      let allTransport = true, anyRateLimit = false;

      const launch = () => {
        if (done || next >= order.length) return;
        const u = order[next++];
        pending++;
        clearTimeout(hedgeTimer);
        hedgeTimer = setTimeout(launch, HEDGE_MS); // slow? start a backup in parallel
        this.attempt(u, method, params)
          .then((result) => {
            if (validate && !validate(result)) {
              u.fails++; u.failUntil = Date.now() + COOLDOWN_MS;
              throw new TransportError("invalid response");
            }
            if (done) return;
            done = true;
            clearTimeout(hedgeTimer);
            resolve(result);
          })
          .catch((e) => {
            errors.push(`${new URL(u.url).host}: ${String(e.message).slice(0, 60)}`);
            if (!(e instanceof TransportError)) allTransport = false;
            if (RATE_LIMIT_RE.test(String(e.message))) anyRateLimit = true;
            if (done) return;
            pending--;
            if (next < order.length) launch(); // failed: try the next URL right away
            else if (pending === 0) {
              done = true;
              clearTimeout(hedgeTimer);
              const err = new RpcError(`all RPCs failed (${errors.join("; ")})`);
              err.transportOnly = allTransport;
              err.rateLimited = anyRateLimit;
              reject(err);
            }
          });
      };
      launch();
    });
  }
}

const pools = new Map();
function rpcFor(chain) {
  // Keep one pool per chain (and its health info) for as long as its RPC list is unchanged.
  const key = chain.rpcs.join("|");
  let p = pools.get(chain.chainId);
  if (!p || p.key !== key) {
    p = new ChainRpc(chain);
    p.key = key;
    pools.set(chain.chainId, p);
  }
  return p;
}

module.exports = { rpcFor, RpcError, TransportError };
