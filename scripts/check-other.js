#!/usr/bin/env node
/**
 * Health check for nonevm.json: tests every server of every non-EVM network with a
 * known address and reports which ones answer. Networks with fewer than 2 working
 * servers (no backup) are flagged. Exit code 1 if any network has no working server.
 *
 * Usage: node scripts/check-other.js [--config nonevm.json]
 */
"use strict";

const { loadOtherChains } = require("../lib/nonevm");

const args = process.argv.slice(2);
const cfg = args.includes("--config") ? args[args.indexOf("--config") + 1] : undefined;

// Long-lived, well-known addresses used only as probes.
const PROBE = {
  bitcoin: "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh",
  litecoin: "LQL9pVH1LsMfKwt82Y2wGhNGkrjF8vwUst",
  dogecoin: "DH5yaieqoZN36fDVciNyRueRGvGLR3mr7L",
  solana: "vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36NKPTg",
  tron: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
  "bitcoin-cash": "bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a",
  xrp: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh",
  cosmos: "cosmos1q4hjnwuat6zuxuplew5rvvw6yw3a4kwrm3e5ds",
  aptos: "0xbe13ea18241ed83ada91e8f5ca37b5507b397cb66ae1e52151cf32a96547600b",
  sui: "0x77776760c06997206b13fa76f127aa016d24a645f04fce516be153ece0bddf23",
  ton: "0:6963D30D2C53A7C2A2F603C76A32E79FA60ADC503103DADDAE5963DA1CD89BC9",
  cardano: "stake1uyqn0ggrv5gj76ful6vm8x3xdlahc2c8m5rsnrddr75mrnqgj0ja6",
};

const post = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
async function getJson(url, init) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
const rpc = async (url, method, params) => {
  const j = await getJson(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  if (j.error) throw new Error(j.error.message);
  return j.result;
};

const TESTS = {
  esplora: async (b, a) => { const j = await getJson(`${b.url}/address/${a}`); if (!j.chain_stats) throw new Error("bad answer"); },
  blockcypher: async (b, a) => { const j = await getJson(`${b.url}/addrs/${a}/balance`); if (j.final_balance == null) throw new Error("bad answer"); },
  dogechain: async (b, a) => { const j = await getJson(`${b.url}/address/balance/${a}`); if (j.success !== 1) throw new Error("bad answer"); },
  trongrid: async (b, a) => { const j = await getJson(`${b.url}/v1/accounts/${a}`); if (!Array.isArray(j.data)) throw new Error("bad answer"); },
  tronnode: async (b, a) => {
    const j = await getJson(`${b.url}/wallet/getaccount`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: a, visible: true }) });
    if (!j.address) throw new Error("bad answer");
  },
  haskoin: async (b, a) => { const j = await getJson(`${b.url}/address/${a}/balance`); if (j.confirmed == null) throw new Error("bad answer"); },
  xrpl: async (b, a) => {
    const j = await getJson(b.url, post({ method: "account_info", params: [{ account: a, ledger_index: "validated" }] }));
    if (!j.result || !j.result.account_data) throw new Error((j.result && j.result.error) || "bad answer");
  },
  "cosmos-rest": async (b, a) => {
    const j = await getJson(`${b.url}/cosmos/bank/v1beta1/balances/${a}`);
    if (!Array.isArray(j.balances)) throw new Error("bad answer");
    await getJson(`${b.url}/cosmos/staking/v1beta1/delegations/${a}`);
  },
  aptos: async (b, a) => { const v = await getJson(`${b.url}/accounts/${a}/balance/0x1::aptos_coin::AptosCoin`); if (typeof v !== "number" && typeof v !== "string") throw new Error("bad answer"); },
  "aptos-indexer": async (b, a) => {
    const j = await getJson(b.url, post({ query: `{ current_fungible_asset_balances(where: {owner_address: {_eq: "${a}"}}, limit: 1) { amount } }` }));
    if (!j.data) throw new Error("bad answer");
  },
  "sui-graphql": async (b, a) => {
    const j = await getJson(b.url, post({ query: `{ address(address: "${a}") { balances(first: 1) { nodes { totalBalance } } } }` }));
    if (!j.data || !j.data.address) throw new Error((j.errors && j.errors[0] && j.errors[0].message) || "bad answer");
  },
  toncenter: async (b, a) => { const j = await getJson(`${b.url}/accountStates?address=${encodeURIComponent(a)}&include_boc=false`); if (!Array.isArray(j.accounts)) throw new Error("bad answer"); },
  tonapi: async (b, a) => { const j = await getJson(`${b.url}/accounts/${a}`); if (j.balance == null) throw new Error("bad answer"); },
  koios: async (b, a) => { const j = await getJson(`${b.url}/account_info`, post({ _stake_addresses: [a] })); if (!Array.isArray(j)) throw new Error("bad answer"); },
  // Solana: each server is tested for what nonevm.json uses it for.
  solana: async (b, a) => {
    await rpc(b.url, "getMultipleAccounts", [[a], { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]);
    if (b.tokens !== false) await rpc(b.url, "getTokenAccountsByOwner", [a, { programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" }, { encoding: "jsonParsed" }]);
    if (b.history && !(await rpc(b.url, "getSignaturesForAddress", [a, { limit: 1 }])).length) throw new Error("no transaction history");
  },
};

(async () => {
  const chains = loadOtherChains(cfg);
  let dead = 0, noBackup = 0;
  const lines = await Promise.all(chains.map(async (c) => {
    const servers = c.backends;
    const res = await Promise.all(servers.map(async (b) => {
      const t0 = Date.now();
      try { await TESTS[b.type](b, PROBE[c.id]); return { b, ms: Date.now() - t0 }; } catch (e) { return { b, err: String(e.message).slice(0, 50) }; }
    }));
    const ok = res.filter((r) => r.ms != null).length;
    // Sui and Cardano have a single free public server: nothing to fall back on by design.
    const single = servers.length === 1;
    if (!ok) dead++; else if (ok < 2 && !single) noBackup++;
    const flag = !ok ? "DOWN      " : single ? "ok (1 only)" : ok < 2 ? "NO BACKUP " : "ok        ";
    const detail = res.map((r) => `${new URL(r.b.url).host} ${r.ms != null ? r.ms + "ms" : "✗ " + r.err}`).join(" | ");
    return { ok, text: `${flag} ${c.name.padEnd(12)} ${ok}/${servers.length}  ${detail}` };
  }));
  lines.sort((a, b) => a.ok - b.ok);
  for (const l of lines) console.log(l.text);
  const singles = chains.filter((c) => c.backends.length === 1).length;
  console.log(`\n${chains.length} networks: ${chains.length - dead - noBackup - singles} with a working backup, ${singles} with one server only (no free backup exists), ${noBackup} without a backup right now, ${dead} down.`);
  const sol = chains.find((c) => c.id === "solana");
  if (sol) console.log(`Solana: token lookups use ${sol.backends.filter((b) => b.tokens !== false).map((b) => new URL(b.url).host).join(", ")}; activity uses ${sol.backends.filter((b) => b.history).map((b) => new URL(b.url).host).join(", ")}.`);
  process.exit(dead ? 1 : 0);
})();
