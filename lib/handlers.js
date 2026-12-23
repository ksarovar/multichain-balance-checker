"use strict";

const { ethers } = require("ethers");
const { loadChains, tokensFor, checkWallets, shortErr } = require("./balances");
const { resolveNames, isEnsName } = require("./ens");
const { loadOtherChains, checkOtherWallets } = require("./nonevm");
const OtherChains = require("../public/other-chains");

const MAX_ADDRESSES = 50;
const MAX_OTHER_ADDRESSES = 100; // non-EVM: each address is on one network only

const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

function send(res, status, body, type = "application/json; charset=utf-8") {
  res.writeHead(status, { "Content-Type": type, ...SECURITY_HEADERS });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Error("request too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJSON(req, limit = 64 * 1024) {
  if (req.readableEnded && req.body !== undefined) {
    return typeof req.body === "string" ? JSON.parse(req.body) : req.body;
  }
  return JSON.parse(await readBody(req, limit));
}

function withHandler(method, fn) {
  return async (req, res) => {
    if (req.method !== method) return send(res, 405, { error: "method not allowed" });
    try {
      await fn(req, res);
    } catch (e) {
      if (!res.headersSent) send(res, 500, { error: shortErr(e) });
      else if (!res.writableEnded) res.end();
    }
  };
}

async function handleChains(req, res) {
  const chains = loadChains().map((c) => ({
    name: c.name, chainId: c.chainId, symbol: c.symbol, tokens: tokensFor(c).length, rpcs: c.rpcs.length,
  }));
  return send(res, 200, chains);
}

async function handleBalances(req, res) {
  if (!(req.headers["content-type"] || "").startsWith("application/json")) return send(res, 415, { error: "JSON only" });
  const body = await readJSON(req);
  const wallets = Array.isArray(body.wallets) ? body.wallets : [];
  if (!wallets.length) return send(res, 400, { error: "No addresses given." });
  if (wallets.length > MAX_ADDRESSES) return send(res, 400, { error: `At most ${MAX_ADDRESSES} addresses at once.` });

  const clean = [];
  for (const w of wallets) {
    const a = String(w && w.address || "");
    if (!ethers.isAddress(a)) return send(res, 400, { error: `Not a valid EVM address: ${a.slice(0, 60)}` });
    clean.push({ address: ethers.getAddress(a), source: String(w.source || "address").slice(0, 120) });
  }

  let chains = loadChains();
  if (Array.isArray(body.chainIds) && body.chainIds.length) {
    const ids = new Set(body.chainIds.map(Number));
    chains = chains.filter((c) => ids.has(c.chainId));
  }
  if (!chains.length) return send(res, 400, { error: "No chains selected." });

  const opts = { activity: !!body.activity, prices: body.prices !== false };
  if (!body.stream) return send(res, 200, await checkWallets(clean, chains, opts));

  // Live progress: one JSON line per network as soon as it is done, then a summary line.
  res.writeHead(200, {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "X-Accel-Buffering": "no",
    ...SECURITY_HEADERS,
  });
  const line = (o) => { if (!res.writableEnded) res.write(JSON.stringify(o) + "\n"); };
  line({ type: "start", wallets: clean, chains: chains.map((c) => ({ chainId: c.chainId, name: c.name })) });
  const result = await checkWallets(clean, chains, { ...opts, onChain: (c) => line({ type: "chain", ...c }) });
  line({ type: "done", pricesAvailable: result.pricesAvailable });
  return res.end();
}

async function handleOtherChains(req, res) {
  const chains = loadOtherChains().map((c) => ({
    id: c.id, name: c.name, symbol: c.symbol, kind: c.kind,
    servers: c.backends.length,
  }));
  return send(res, 200, chains);
}

async function handleOtherBalances(req, res) {
  if (!(req.headers["content-type"] || "").startsWith("application/json")) return send(res, 415, { error: "JSON only" });
  const body = await readJSON(req);
  const wallets = Array.isArray(body.wallets) ? body.wallets : [];
  if (!wallets.length) return send(res, 400, { error: "No addresses given." });
  if (wallets.length > MAX_OTHER_ADDRESSES) return send(res, 400, { error: `At most ${MAX_OTHER_ADDRESSES} addresses at once.` });

  const chains = loadOtherChains();
  const clean = [];
  for (const w of wallets) {
    const chain = String(w && w.chain || ""), a = String(w && w.address || "");
    if (!chains.some((c) => c.id === chain)) return send(res, 400, { error: `Unknown network: ${chain.slice(0, 30)}` });
    const address = OtherChains.validateAddress(chain, a);
    if (!address) return send(res, 400, { error: `Not a valid ${chain} address: ${a.slice(0, 60)}` });
    clean.push({ chain, address, source: String(w.source || "address").slice(0, 160) });
  }

  const opts = { activity: !!body.activity, prices: body.prices !== false };
  if (!body.stream) return send(res, 200, await checkOtherWallets(clean, chains, opts));

  res.writeHead(200, {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "X-Accel-Buffering": "no",
    ...SECURITY_HEADERS,
  });
  const line = (o) => { if (!res.writableEnded) res.write(JSON.stringify(o) + "\n"); };
  const used = chains.filter((c) => clean.some((w) => w.chain === c.id));
  line({ type: "start", wallets: clean, chains: used.map((c) => ({ chainId: c.id, name: c.name })) });
  const result = await checkOtherWallets(clean, chains, { ...opts, onChain: (c) => line({ type: "chain", ...c }) });
  line({ type: "done", pricesAvailable: result.pricesAvailable });
  return res.end();
}

async function handleResolve(req, res) {
  if (!(req.headers["content-type"] || "").startsWith("application/json")) return send(res, 415, { error: "JSON only" });
  const body = await readJSON(req);
  const names = (Array.isArray(body.names) ? body.names : []).map(String).filter(isEnsName).slice(0, 50);
  if (!names.length) return send(res, 400, { error: "No ENS names given." });
  return send(res, 200, await resolveNames(names));
}

module.exports = {
  SECURITY_HEADERS,
  send,
  withHandler,
  handleChains,
  handleBalances,
  handleOtherChains,
  handleOtherBalances,
  handleResolve,
};
