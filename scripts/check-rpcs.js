#!/usr/bin/env node
/**
 * Health check for chains.json: tests every RPC server of every network and reports
 * which ones answer. Networks with fewer than 2 working servers (no backup) are flagged.
 * Exit code 1 if any network has no working server at all.
 *
 * Usage: node scripts/check-rpcs.js [--config chains.json]
 */
"use strict";

const { loadChains } = require("../lib/balances");

const args = process.argv.slice(2);
const cfg = args.includes("--config") ? args[args.indexOf("--config") + 1] : undefined;
const PROBE = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";
const GET_ETH = "0x4d2301cc" + "0".repeat(24) + PROBE.slice(2).toLowerCase();

async function rpc(url, method, params) {
  const res = await fetch(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

async function test(url, chain) {
  const t0 = Date.now();
  const id = parseInt(await rpc(url, "eth_chainId", []), 16);
  if (id !== chain.chainId) throw new Error(`wrong chain (${id})`);
  if (chain.multicall) await rpc(url, "eth_call", [{ to: chain.multicall, data: GET_ETH }, "latest"]);
  else await rpc(url, "eth_getBalance", [PROBE, "latest"]);
  return Date.now() - t0;
}

(async () => {
  const chains = loadChains(cfg);
  let dead = 0, noBackup = 0;
  const lines = await Promise.all(chains.map(async (c) => {
    const res = await Promise.all(c.rpcs.map((u) => test(u, c).then((ms) => ({ u, ms }), (e) => ({ u, err: e.message.slice(0, 50) }))));
    const ok = res.filter((r) => r.ms != null).length;
    if (!ok) dead++; else if (ok < 2) noBackup++;
    const flag = !ok ? "DOWN     " : ok < 2 ? "NO BACKUP" : "ok       ";
    const detail = res.map((r) => `${new URL(r.u).host} ${r.ms != null ? r.ms + "ms" : "✗ " + r.err}`).join(" | ");
    return { ok, text: `${flag} ${c.name.padEnd(18)} ${ok}/${c.rpcs.length}  ${detail}` };
  }));
  lines.sort((a, b) => a.ok - b.ok);
  for (const l of lines) console.log(l.text);
  console.log(`\n${chains.length} networks: ${chains.length - dead - noBackup} with a working backup, ${noBackup} without a backup right now, ${dead} down.`);
  process.exit(dead ? 1 : 0);
})();
