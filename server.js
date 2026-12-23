#!/usr/bin/env node
/**
 * Local web UI for wallet-balance.
 *
 * Runs on 127.0.0.1 only. Private keys, seed phrases and keystore files are turned
 * into addresses inside the browser tab; this server only ever receives public addresses.
 */
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { loadChains, tokensFor, checkWallets, shortErr } = require("./lib/balances");
const { resolveNames, isEnsName } = require("./lib/ens");
const { loadOtherChains, checkOtherWallets } = require("./lib/nonevm");
const OtherChains = require("./public/other-chains");

const HOST = "127.0.0.1";
const PORT = parseInt(process.env.PORT || "3000", 10);
const MAX_ADDRESSES = 50;
const MAX_OTHER_ADDRESSES = 100; // non-EVM: each address is on one network only

const STATIC = {
  "/": { file: path.join(__dirname, "public", "index.html"), type: "text/html; charset=utf-8" },
  "/other": { file: path.join(__dirname, "public", "other.html"), type: "text/html; charset=utf-8" },
  "/fx.js": { file: path.join(__dirname, "public", "fx.js"), type: "text/javascript; charset=utf-8" },
  "/style.css": { file: path.join(__dirname, "public", "style.css"), type: "text/css; charset=utf-8" },
  "/other-chains.js": { file: path.join(__dirname, "public", "other-chains.js"), type: "text/javascript; charset=utf-8" },
  "/secrets-parser.js": { file: path.join(__dirname, "public", "secrets-parser.js"), type: "text/javascript; charset=utf-8" },
  "/ethers.js": { file: path.join(__dirname, "node_modules", "ethers", "dist", "ethers.umd.min.js"), type: "text/javascript; charset=utf-8" },
};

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

const server = http.createServer(async (req, res) => {
  // Only answer requests addressed to this machine (blocks DNS-rebinding tricks).
  const host = (req.headers.host || "").split(":")[0];
  if (!["127.0.0.1", "localhost"].includes(host)) return send(res, 403, { error: "forbidden" });

  const url = new URL(req.url, `http://${req.headers.host}`);

  try {
    if (req.method === "GET" && STATIC[url.pathname]) {
      const s = STATIC[url.pathname];
      return send(res, 200, fs.readFileSync(s.file), s.type);
    }

    if (req.method === "GET" && url.pathname === "/api/chains") {
      const chains = loadChains().map((c) => ({
        name: c.name, chainId: c.chainId, symbol: c.symbol, tokens: tokensFor(c).length, rpcs: c.rpcs.length,
      }));
      return send(res, 200, chains);
    }

    if (req.method === "POST" && url.pathname === "/api/balances") {
      if (!(req.headers["content-type"] || "").startsWith("application/json")) return send(res, 415, { error: "JSON only" });
      const body = JSON.parse(await readBody(req));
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
      res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", ...SECURITY_HEADERS });
      const line = (o) => { if (!res.writableEnded) res.write(JSON.stringify(o) + "\n"); };
      line({ type: "start", wallets: clean, chains: chains.map((c) => ({ chainId: c.chainId, name: c.name })) });
      const result = await checkWallets(clean, chains, { ...opts, onChain: (c) => line({ type: "chain", ...c }) });
      line({ type: "done", pricesAvailable: result.pricesAvailable });
      return res.end();
    }

    // ---------- non-EVM networks (the /other page) ----------
    if (req.method === "GET" && url.pathname === "/api/other/chains") {
      const chains = loadOtherChains().map((c) => ({
        id: c.id, name: c.name, symbol: c.symbol, kind: c.kind,
        servers: c.backends.length,
      }));
      return send(res, 200, chains);
    }

    if (req.method === "POST" && url.pathname === "/api/other/balances") {
      if (!(req.headers["content-type"] || "").startsWith("application/json")) return send(res, 415, { error: "JSON only" });
      const body = JSON.parse(await readBody(req));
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

      res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", ...SECURITY_HEADERS });
      const line = (o) => { if (!res.writableEnded) res.write(JSON.stringify(o) + "\n"); };
      const used = chains.filter((c) => clean.some((w) => w.chain === c.id));
      line({ type: "start", wallets: clean, chains: used.map((c) => ({ chainId: c.id, name: c.name })) });
      const result = await checkOtherWallets(clean, chains, { ...opts, onChain: (c) => line({ type: "chain", ...c }) });
      line({ type: "done", pricesAvailable: result.pricesAvailable });
      return res.end();
    }

    if (req.method === "POST" && url.pathname === "/api/resolve") {
      if (!(req.headers["content-type"] || "").startsWith("application/json")) return send(res, 415, { error: "JSON only" });
      const body = JSON.parse(await readBody(req));
      const names = (Array.isArray(body.names) ? body.names : []).map(String).filter(isEnsName).slice(0, 50);
      if (!names.length) return send(res, 400, { error: "No ENS names given." });
      return send(res, 200, await resolveNames(names));
    }

    send(res, 404, { error: "not found" });
  } catch (e) {
    send(res, 500, { error: shortErr(e) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Wallet balance UI running at http://localhost:${PORT}`);
  console.log(`Other networks (Bitcoin, Solana, TON, XRP, Cardano…): http://localhost:${PORT}/other`);
  console.log("Press Ctrl+C to stop.");
});
