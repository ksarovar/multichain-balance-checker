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
const { shortErr } = require("./lib/balances");
const {
  send,
  handleChains,
  handleBalances,
  handleOtherChains,
  handleOtherBalances,
  handleResolve,
} = require("./lib/handlers");

const HOST = "127.0.0.1";
const PORT = parseInt(process.env.PORT || "3000", 10);

const STATIC = {
  "/": { file: path.join(__dirname, "public", "index.html"), type: "text/html; charset=utf-8" },
  "/other": { file: path.join(__dirname, "public", "other.html"), type: "text/html; charset=utf-8" },
  "/fx.js": { file: path.join(__dirname, "public", "fx.js"), type: "text/javascript; charset=utf-8" },
  "/style.css": { file: path.join(__dirname, "public", "style.css"), type: "text/css; charset=utf-8" },
  "/other-chains.js": { file: path.join(__dirname, "public", "other-chains.js"), type: "text/javascript; charset=utf-8" },
  "/secrets-parser.js": { file: path.join(__dirname, "public", "secrets-parser.js"), type: "text/javascript; charset=utf-8" },
  "/ethers.js": { file: path.join(__dirname, "node_modules", "ethers", "dist", "ethers.umd.min.js"), type: "text/javascript; charset=utf-8" },
};

const ROUTES = {
  "GET /api/chains": handleChains,
  "POST /api/balances": handleBalances,
  "GET /api/other/chains": handleOtherChains,
  "POST /api/other/balances": handleOtherBalances,
  "POST /api/resolve": handleResolve,
};

const server = http.createServer(async (req, res) => {
  // Only answer requests addressed to this machine when running locally (blocks DNS-rebinding tricks).
  const host = (req.headers.host || "").split(":")[0];
  if (!process.env.VERCEL && !["127.0.0.1", "localhost"].includes(host)) {
    return send(res, 403, { error: "forbidden" });
  }

  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  try {
    if (req.method === "GET" && STATIC[url.pathname]) {
      const s = STATIC[url.pathname];
      return send(res, 200, fs.readFileSync(s.file), s.type);
    }

    const handler = ROUTES[`${req.method} ${url.pathname}`];
    if (handler) return await handler(req, res);

    send(res, 404, { error: "not found" });
  } catch (e) {
    if (!res.headersSent) send(res, 500, { error: shortErr(e) });
    else if (!res.writableEnded) res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Wallet balance UI running at http://localhost:${PORT}`);
  console.log(`Other networks (Bitcoin, Solana, TON, XRP, Cardano…): http://localhost:${PORT}/other`);
  console.log("Press Ctrl+C to stop.");
});
