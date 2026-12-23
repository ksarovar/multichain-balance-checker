"use strict";
/**
 * Balance scanning for non-EVM networks (nonevm.json): Bitcoin-style networks through
 * Esplora / BlockCypher / Dogechain, Bitcoin Cash through Haskoin, Solana and
 * XRP through JSON-RPC, Tron through TronGrid or a plain Tron node, Cosmos Hub through its
 * REST API, Aptos through its REST API and indexer, Sui through GraphQL, TON through
 * toncenter / tonapi, Cardano through Koios.
 *
 * Unlike EVM, an address belongs to one network only, so a wallet here is
 * { chain, address, source }. Networks run in parallel and independently; inside a
 * network, an address that can't be checked doesn't stop the others.
 */

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const OC = require("../public/other-chains");
const { poolFor, HttpError, AnswerError } = require("./http");
const { getPriceInfo } = require("./prices");

const ROOT = path.join(__dirname, "..");
const BASE_DEADLINE_MS = 30000;
const MAX_TOKEN_LOOKUPS = 25; // unknown Tron tokens whose name we look up per scan

const shortErr = (e) => ((e && (e.shortMessage || e.message)) || String(e)).split("\n")[0].slice(0, 160);

// Optional: SOLANA_RPC=https://… (comma-separated) puts your own Solana RPC servers first,
// e.g. a free Helius or QuickNode endpoint. Public Solana servers are few and rate limited.
function loadOtherChains(configPath) {
  const chains = JSON.parse(fs.readFileSync(configPath || process.env.OTHER_CHAINS_FILE || path.join(ROOT, "nonevm.json"), "utf8"));
  const own = (process.env.SOLANA_RPC || "").split(",").map((s) => s.trim()).filter((s) => /^https:\/\//.test(s));
  if (own.length) {
    for (const c of chains) if (c.kind === "solana") {
      c.backends = [...own.map((url) => ({ type: "solana", url, history: true })), ...c.backends.filter((b) => !own.includes(b.url))];
      c.spread = false; // your own server first, public ones only as backup
    }
  }
  return chains;
}

// ---------- Bitcoin, Litecoin, Dogecoin ----------

const UTXO_BIG = ["funded_txo_sum", "spent_txo_sum", "balance", "final_balance", "unconfirmed_balance", "total_received", "total_sent"];

function utxoBalance(pool, chain, address) {
  return pool.run(async (b, http) => {
    if (b.type === "esplora") {
      const j = await http.getJson(`${b.url}/address/${address}`, UTXO_BIG);
      const cs = j.chain_stats, ms = j.mempool_stats;
      if (!cs || !ms) throw new Error("unexpected answer");
      const native = BigInt(cs.funded_txo_sum) - BigInt(cs.spent_txo_sum) + BigInt(ms.funded_txo_sum) - BigInt(ms.spent_txo_sum);
      return { native, txCount: cs.tx_count + ms.tx_count, tokens: [] };
    }
    if (b.type === "blockcypher") {
      const j = await http.getJson(`${b.url}/addrs/${address}/balance`, UTXO_BIG);
      if (j.final_balance == null) throw new Error(j.error || "unexpected answer");
      return { native: BigInt(j.final_balance), txCount: j.final_n_tx ?? null, tokens: [] };
    }
    if (b.type === "dogechain") {
      const j = await http.getJson(`${b.url}/address/balance/${address}`);
      if (j.success !== 1 || j.balance == null) throw new Error(j.error || "unexpected answer");
      return { native: ethers.parseUnits(String(j.balance), chain.decimals), txCount: null, tokens: [] };
    }
    throw new Error(`unknown backend type ${b.type}`);
  });
}

async function scanUtxo(chain, addresses, out) {
  const pool = poolFor(chain.id, chain.backends);
  await Promise.all(addresses.map(async (a) => {
    try { out.set(a, await utxoBalance(pool, chain, a)); } catch (e) { out.set(a, { error: shortErr(e) }); }
  }));
}

// ---------- Solana ----------
// Public Solana servers allow only a few requests per second per IP, so Solana goes through
// the paced REST pools (lib/http.js), spread over the servers that can answer each call:
// some servers answer balances but refuse token lookups or have no transaction history.

const TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
const isArrayValue = (r) => r && Array.isArray(r.value);

function solanaPools(chain) {
  const all = chain.backends;
  const opts = { spread: chain.spread !== false };
  return {
    balances: poolFor(`${chain.id}`, all, opts),
    tokens: poolFor(`${chain.id}:tokens`, all.filter((b) => b.tokens !== false), opts),
    history: poolFor(`${chain.id}:history`, all.filter((b) => b.history), opts),
  };
}

function solRpc(pool, method, params, check) {
  return pool.run(async (b, http) => {
    const j = await http.postJson(b.url, { jsonrpc: "2.0", id: 1, method, params }, ["lamports"]);
    if (j.error) throw new HttpError(String(j.error.message || "RPC error").slice(0, 100));
    if (check && !check(j.result)) throw new HttpError("unexpected answer");
    return j.result;
  });
}

async function scanSolana(chain, addresses, out, { activity }) {
  const pools = solanaPools(chain);
  const known = chain.tokens || [];
  const parseTokenAccount = (acc) => {
    const info = acc && acc.data && acc.data.parsed && acc.data.parsed.info;
    return info && info.tokenAmount ? { mint: info.mint, raw: BigInt(info.tokenAmount.amount || 0), decimals: info.tokenAmount.decimals } : null;
  };
  // Batched reads: up to 100 accounts per call.
  async function readAccounts(keys, encoding) {
    const res = new Map();
    for (let i = 0; i < keys.length; i += 100) {
      const chunk = keys.slice(i, i + 100);
      const params = encoding === "jsonParsed" ? { encoding, commitment: "confirmed" } : { encoding: "base64", dataSlice: { offset: 0, length: 0 }, commitment: "confirmed" };
      const r = await solRpc(pools.balances, "getMultipleAccounts", [chunk, params], (x) => isArrayValue(x) && x.value.length === chunk.length);
      chunk.forEach((k, j) => res.set(k, r.value[j]));
    }
    return res;
  }

  // 1. Native balances (a wallet account exists only while it holds SOL).
  let natives;
  try {
    natives = await readAccounts(addresses, "base64");
  } catch (e) {
    for (const a of addresses) out.set(a, { error: shortErr(e) });
    return;
  }
  const res = new Map(addresses.map((a) => [a, { native: BigInt((natives.get(a) && natives.get(a).lamports) || 0), byMint: new Map(), failedTokens: 0, knownTokensOnly: false, used: null }]));
  const add = (r, t) => {
    if (!t || t.raw === 0n) return;
    const cur = r.byMint.get(t.mint) || { address: t.mint, decimals: t.decimals, raw: 0n };
    cur.raw += t.raw;
    r.byMint.set(t.mint, cur);
  };
  const funded = addresses.filter((a) => res.get(a).native > 0n);
  const empty = addresses.filter((a) => res.get(a).native === 0n);

  // 2. Wallets that hold SOL: every token they hold (both token programs).
  const fullScan = () => Promise.all(funded.map(async (a) => {
    const r = res.get(a);
    r.used = true;
    await Promise.all(TOKEN_PROGRAMS.map(async (programId) => {
      try {
        const x = await solRpc(pools.tokens, "getTokenAccountsByOwner", [a, { programId }, { encoding: "jsonParsed", commitment: "confirmed" }], isArrayValue);
        for (const acc of x.value) add(r, parseTokenAccount(acc.account));
      } catch {
        r.failedTokens++;
      }
    }));
  }));

  // 3. Wallets with no SOL can still have been sent tokens: check where the well-known
  //    ones would be (their associated token accounts), many wallets per call.
  const ataScan = async () => {
    if (!empty.length || !known.length) return;
    const atas = [];
    for (const a of empty) for (const t of known) atas.push({ a, ata: OtherChainsAta(a, t) });
    try {
      const accs = await readAccounts(atas.map((x) => x.ata), "jsonParsed");
      for (const { a, ata } of atas) {
        const t = parseTokenAccount(accs.get(ata));
        if (t && t.raw > 0n) { add(res.get(a), t); res.get(a).used = true; }
      }
      for (const a of empty) res.get(a).knownTokensOnly = true;
    } catch {
      for (const a of empty) res.get(a).failedTokens++;
    }
  };

  // 4. Activity for wallets that look empty (others are obviously in use).
  const history = async () => {
    if (!activity || !pools.history.list.length) return;
    await Promise.all(empty.filter((a) => res.get(a).used == null).map(async (a) => {
      try { res.get(a).used = (await solRpc(pools.history, "getSignaturesForAddress", [a, { limit: 1 }], Array.isArray)).length > 0; } catch { /* unknown */ }
    }));
  };
  // Token lookups and history have separate rate limits, so they run side by side.
  await ataScan();
  await Promise.all([fullScan(), history()]);
  for (const [a, r] of res) out.set(a, { native: r.native, tokens: [...r.byMint.values()], failedTokens: r.failedTokens, knownTokensOnly: r.knownTokensOnly, txCount: null, used: r.used });
}
const OtherChainsAta = (wallet, t) => OC.solanaAta(wallet, t.address, t.program || "token");

// ---------- Tron ----------

const TRON_BIG = ["balance", "amount", "unfreeze_amount", "frozen_balance"];
const sum = (list, field) => (list || []).reduce((n, x) => n + BigInt((x && x[field]) || 0), 0n);
// TRX frozen for energy / bandwidth (Stake 1.0 and 2.0), including amounts being unstaked.
const stakedTrx = (acc) => sum(acc.frozenV2, "amount") + sum(acc.unfrozenV2, "unfreeze_amount") + sum(acc.frozen, "frozen_balance")
  + BigInt((acc.account_resource && acc.account_resource.frozen_balance_for_energy && acc.account_resource.frozen_balance_for_energy.frozen_balance) || 0);

async function tronCall(http, b, contract, selector, parameter = "") {
  const j = await http.postJson(`${b.url}/wallet/triggerconstantcontract`, {
    owner_address: contract, contract_address: contract, function_selector: selector, parameter, visible: true,
  });
  if (!j.constant_result || !j.constant_result.length) throw new AnswerError((j.result && j.result.message) || "contract call failed");
  return j.constant_result[0];
}

function tronAccount(pool, chain, address) {
  return pool.run(async (b, http) => {
    if (b.type === "trongrid") {
      const j = await http.getJson(`${b.url}/v1/accounts/${address}`, TRON_BIG);
      if (!Array.isArray(j.data)) throw new Error(j.error || "unexpected answer");
      const acc = j.data[0];
      if (!acc) return { native: 0n, staked: 0n, tokens: [], used: false };
      const tokens = [];
      for (const o of acc.trc20 || []) for (const [addr, v] of Object.entries(o)) {
        const raw = BigInt(v || 0);
        if (raw > 0n) tokens.push({ address: addr, raw });
      }
      return { native: BigInt(acc.balance || 0), staked: stakedTrx(acc), tokens, used: true };
    }
    if (b.type === "tronnode") {
      // A plain node can't list an account's tokens: check the known ones from nonevm.json.
      const acc = await http.postJson(`${b.url}/wallet/getaccount`, { address, visible: true }, TRON_BIG);
      const tokens = [];
      let failedTokens = 0;
      const param = OC.tronHex(address).padStart(64, "0");
      for (const t of chain.tokens || []) {
        const res = await tronCall(http, b, t.address, "balanceOf(address)", param).catch((e) => { if (e instanceof AnswerError) { failedTokens++; return ""; } throw e; });
        const raw = /^[0-9a-f]+$/i.test(res) ? BigInt("0x" + res) : 0n;
        if (raw > 0n) tokens.push({ address: t.address, raw });
      }
      return { native: BigInt(acc.balance || 0), staked: stakedTrx(acc), tokens, failedTokens, used: !!acc.address, knownTokensOnly: true };
    }
    throw new Error(`unknown backend type ${b.type}`);
  });
}

async function scanTron(chain, addresses, out) {
  const pool = poolFor(chain.id, chain.backends);
  await Promise.all(addresses.map(async (a) => {
    try { out.set(a, { failedTokens: 0, txCount: null, ...(await tronAccount(pool, chain, a)) }); } catch (e) { out.set(a, { error: shortErr(e) }); }
  }));
}

// Name and decimals of Tron tokens nobody has heard of (cached for the life of the server).
const tronMetaCache = new Map();
function decodeAbiString(hex) {
  if (!hex || hex.length < 128) return null;
  try { return ethers.AbiCoder.defaultAbiCoder().decode(["string"], "0x" + hex)[0]; } catch { return null; }
}
async function tronTokenMeta(chain, contracts) {
  const pool = poolFor(chain.id, chain.backends);
  const todo = contracts.filter((c) => !tronMetaCache.has(c)).slice(0, MAX_TOKEN_LOOKUPS);
  await Promise.all(todo.map(async (c) => {
    try {
      const meta = await pool.run(async (b, http) => {
        const dec = await tronCall(http, b, c, "decimals()");
        if (!/^[0-9a-f]{1,64}$/i.test(dec)) throw new AnswerError("not a token");
        const sym = await tronCall(http, b, c, "symbol()").catch((e) => { if (e instanceof AnswerError) return ""; throw e; });
        return { decimals: Number(BigInt("0x" + dec)), symbol: (decodeAbiString(sym) || "").replace(/[^\x20-\x7e]/g, "").trim().slice(0, 20) || null };
      });
      if (meta.decimals >= 0 && meta.decimals <= 36) tronMetaCache.set(c, meta);
    } catch { /* stays unknown */ }
  }));
}

// ---------- helpers for the networks below ----------

/** Runs fn on each item with at most `limit` in flight; failures are per item. */
async function eachLimit(items, limit, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const x = items[i++]; await fn(x); }
  }));
}
const chunks = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));
/** Integer part of a decimal string ("2743.5088" → 2743n). */
const intPart = (s) => BigInt(String(s || "0").split(".")[0] || "0");
const nonZero = (list) => list.filter((x) => x.raw > 0n);
const usedOf = (d) => (d.native > 0n || d.tokens.length || (d.extras || []).some((x) => x.raw > 0n) ? true : null);
// Scans each address on its own; one that fails doesn't stop the others.
async function perAddress(addresses, out, limit, fn) {
  await eachLimit(addresses, limit, async (a) => {
    try { out.set(a, { failedTokens: 0, txCount: null, ...(await fn(a)) }); } catch (e) { out.set(a, { error: shortErr(e) }); }
  });
}
// Scans addresses in groups (APIs that take many at once); a group that fails marks its addresses.
async function perChunk(addresses, out, size, fn) {
  await Promise.all(chunks(addresses, size).map(async (list) => {
    try {
      const got = await fn(list);
      for (const a of list) out.set(a, got.get(a) || { error: "no answer for this address" });
    } catch (e) {
      for (const a of list) out.set(a, { error: shortErr(e) });
    }
  }));
}

// ---------- Bitcoin Cash ----------

async function scanBch(chain, addresses, out) {
  const pool = poolFor(chain.id, chain.backends);
  await perAddress(addresses, out, 4, (address) => pool.run(async (b, http) => {
    if (b.type === "haskoin") {
      const j = await http.getJson(`${b.url}/address/${address}/balance`, ["confirmed", "unconfirmed"]);
      if (j.confirmed == null) throw new Error(j.error || "unexpected answer");
      return { native: BigInt(j.confirmed) + BigInt(j.unconfirmed || 0), txCount: j.txs ?? null, tokens: [] };
    }
    throw new Error(`unknown backend type ${b.type}`);
  }));
}

// ---------- XRP Ledger ----------

const XRP_PAGE_LIMIT = 3; // trust-line pages (400 each) read per account
const xrpCurrencyHex = (c) => (c.length === 40 ? c.toUpperCase() : Buffer.from(c.padEnd(3).slice(0, 3), "ascii").toString("hex").toUpperCase().padStart(30, "0").padEnd(40, "0"));
function xrpCurrencySymbol(c) {
  if (c.length !== 40) return c;
  if (c.startsWith("03")) return "LP";
  const s = Buffer.from(c, "hex").toString("latin1").replace(/\0+$/, "");
  return /^[\x20-\x7e]{1,20}$/.test(s) ? s : `${c.slice(0, 6)}…`;
}
// Token amounts on the XRP Ledger have up to 15 significant digits: plain decimal, no "e".
const xrpAmount = (n) => n.toLocaleString("en-US", { useGrouping: false, maximumSignificantDigits: 15 });
function xrplRpc(http, b, method, params) {
  return http.postJson(b.url, { method, params: [{ ledger_index: "validated", ...params }] }).then((j) => {
    const r = j && j.result;
    if (!r) throw new HttpError("unexpected answer");
    if (r.status === "error" && r.error !== "actNotFound") {
      const msg = String(r.error_message || r.error).slice(0, 100);
      // Busy or broken server: try another. Anything else is about the request itself.
      if (/^(slowDown|tooBusy|noNetwork|noCurrent|noClosed|lgrNotFound|internal|notReady)$/.test(r.error)) throw new HttpError(msg, { rateLimited: r.error === "slowDown" || r.error === "tooBusy" });
      throw new AnswerError(msg);
    }
    return r;
  });
}
async function scanXrp(chain, addresses, out) {
  const pool = poolFor(chain.id, chain.backends, { spread: true });
  await perAddress(addresses, out, 6, (account) => pool.run(async (b, http) => {
    const info = await xrplRpc(http, b, "account_info", { account });
    if (info.error === "actNotFound") return { native: 0n, tokens: [], used: false }; // never activated
    const native = BigInt(info.account_data.Balance);
    const tokens = [];
    let marker, failedTokens = 0;
    for (let page = 0; page < XRP_PAGE_LIMIT; page++) {
      try {
        const r = await xrplRpc(http, b, "account_lines", { account, limit: 400, ...(marker ? { marker } : {}) });
        for (const l of r.lines || []) {
          const n = Number(l.balance);
          if (!(n >= 1e-9)) continue; // negative = this account issued it; dust below 1e-9 is ignored
          tokens.push({ address: `${xrpCurrencyHex(l.currency)}.${l.account}`, balance: xrpAmount(n), symbol: xrpCurrencySymbol(l.currency) });
        }
        marker = r.marker;
        if (!marker) break;
      } catch {
        failedTokens++;
        break;
      }
    }
    return { native, tokens, failedTokens, used: true, txCount: null };
  }));
}

// ---------- Cosmos Hub ----------

async function scanCosmos(chain, addresses, out) {
  const pool = poolFor(chain.id, chain.backends, { spread: true });
  const denom = chain.denom || "uatom";
  await perAddress(addresses, out, 4, async (a) => {
    const get = (p) => pool.run((b, http) => http.getJson(`${b.url}${p}`));
    const bank = await get(`/cosmos/bank/v1beta1/balances/${a}?pagination.limit=200`);
    if (!Array.isArray(bank.balances)) throw new Error("unexpected answer");
    const native = BigInt((bank.balances.find((x) => x.denom === denom) || {}).amount || 0);
    // Other coins (IBC tokens…) are listed with their raw amount: no decimals or prices known.
    const tokens = bank.balances.filter((x) => x.denom !== denom).map((x) => ({ address: x.denom, raw: BigInt(x.amount || 0), symbol: x.denom.startsWith("ibc/") ? `IBC ${x.denom.slice(4, 10)}…` : x.denom }));
    const extras = [];
    let failedTokens = 0;
    const part = async (label, p, pick) => {
      try { extras.push({ label, raw: pick(await get(p)) }); } catch { failedTokens++; }
    };
    await Promise.all([
      part("staked", `/cosmos/staking/v1beta1/delegations/${a}?pagination.limit=200`, (j) => sum((j.delegation_responses || []).map((x) => x.balance), "amount")),
      part("rewards", `/cosmos/distribution/v1beta1/delegators/${a}/rewards`, (j) => intPart(((j.total || []).find((x) => x.denom === denom) || {}).amount)),
      part("unbonding", `/cosmos/staking/v1beta1/delegators/${a}/unbonding_delegations`, (j) => sum((j.unbonding_responses || []).flatMap((x) => x.entries || []), "balance")),
    ]);
    const d = { native, tokens: nonZero(tokens), extras, failedTokens };
    d.used = usedOf(d);
    if (d.used == null) {
      // Empty now: an account record means it was used once.
      // "Account not found" (HTTP 404) is an answer, not a server failure.
      try {
        d.used = await pool.run((b, http) => http.getJson(`${b.url}/cosmos/auth/v1beta1/accounts/${a}`).then((j) => !!j.account, (e) => {
          if (/HTTP 404/.test(e.message) && /not found/i.test(e.message)) return false;
          throw e;
        }));
      } catch { /* unknown */ }
    }
    return d;
  });
}

// ---------- Aptos ----------

const APT_TYPES = new Set(["0x1::aptos_coin::AptosCoin", "0xa", "0x000000000000000000000000000000000000000000000000000000000000000a"]);
async function scanAptos(chain, addresses, out) {
  const rest = poolFor(chain.id, chain.backends.filter((b) => b.type === "aptos"), { spread: true });
  const indexer = poolFor(`${chain.id}:indexer`, chain.backends.filter((b) => b.type === "aptos-indexer"));
  const res = new Map();
  await perAddress(addresses, res, 4, async (a) => {
    const native = BigInt(await rest.run(async (b, http) => {
      const v = await http.getJson(`${b.url}/accounts/${a}/balance/0x1::aptos_coin::AptosCoin`);
      if (typeof v !== "number" && typeof v !== "string") throw new Error("unexpected answer");
      return String(v);
    }).then((s) => s.split(".")[0]));
    let used = native > 0n ? true : null;
    if (!used) {
      // Sending anything raises the sequence number; at 0 with nothing held, the account was never used.
      try { used = Number((await rest.run((b, http) => http.getJson(`${b.url}/accounts/${a}`))).sequence_number) > 0; } catch { /* unknown */ }
    }
    return { native, tokens: [], used };
  });
  const ok = addresses.filter((a) => !res.get(a).error);
  // Every token of every wallet, from the indexer, 50 wallets per query.
  const viaIndexer = async (list) => {
    const q = `query($o:[String!]){current_fungible_asset_balances(where:{owner_address:{_in:$o},amount:{_gt:"0"}},limit:1000){owner_address amount asset_type metadata{symbol decimals}}}`;
    const j = await indexer.run((b, http) => http.postJson(b.url, { query: q, variables: { o: list } }, ["amount"]));
    const rows = j && j.data && j.data.current_fungible_asset_balances;
    if (!Array.isArray(rows)) throw new Error((j && j.errors && j.errors[0] && j.errors[0].message) || "unexpected answer");
    for (const r of rows) {
      const d = res.get(r.owner_address);
      if (!d || APT_TYPES.has(r.asset_type)) continue;
      d.tokens.push({ address: r.asset_type, raw: BigInt(r.amount), decimals: r.metadata ? r.metadata.decimals : undefined, symbol: r.metadata && r.metadata.symbol });
      d.used = true;
    }
  };
  // Without the indexer: the known tokens only, one view call each.
  const viaView = async (a) => {
    const d = res.get(a);
    d.knownTokensOnly = true;
    for (const t of chain.tokens || []) {
      try {
        const v = await rest.run((b, http) => http.postJson(`${b.url}/view`, { function: "0x1::primary_fungible_store::balance", type_arguments: ["0x1::fungible_asset::Metadata"], arguments: [a, t.address] })
          .catch((e) => { throw /HTTP 400/.test(e.message) ? new AnswerError(e.message) : e; }));
        const raw = BigInt((Array.isArray(v) && v[0]) || 0);
        if (raw > 0n) { d.tokens.push({ address: t.address, raw }); d.used = true; }
      } catch { d.failedTokens++; }
    }
  };
  await Promise.all(chunks(ok, 50).map(async (list) => {
    try { await viaIndexer(list); } catch { await eachLimit(list, 4, viaView); }
  }));
  for (const [a, d] of res) out.set(a, d);
}

// ---------- Sui ----------

const SUI_COIN = "0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI";
const suiMetaCache = new Map();
function suiGql(pool, query) {
  return pool.run(async (b, http) => {
    const j = await http.postJson(b.url, { query }, ["totalBalance", "principal"]);
    const msg = j && j.errors && j.errors[0] && String(j.errors[0].message).slice(0, 100);
    if (!j || !j.data) throw msg && !/limit|timeout|timed out|unavailable|internal/i.test(msg) ? new AnswerError(msg) : new HttpError(msg || "unexpected answer");
    return j.data;
  });
}
async function scanSui(chain, addresses, out) {
  const pool = poolFor(chain.id, chain.backends);
  await perChunk(addresses, out, 10, async (list) => {
    const q = list.map((a, i) => `a${i}: address(address: "${a}") { balances(first: 50) { nodes { coinType { repr } totalBalance } } staked: objects(filter: {type: "0x3::staking_pool::StakedSui"}, first: 50) { nodes { contents { json } } } }`).join(" ");
    const data = await suiGql(pool, `{ ${q} }`);
    const got = new Map();
    list.forEach((a, i) => {
      const x = data[`a${i}`];
      const nodes = (x && x.balances && x.balances.nodes) || [];
      let native = 0n;
      const tokens = [];
      for (const n of nodes) {
        const raw = BigInt(n.totalBalance || 0), type = n.coinType.repr;
        if (type === SUI_COIN) native = raw; else if (raw > 0n) tokens.push({ address: type, raw });
      }
      const staked = ((x && x.staked && x.staked.nodes) || []).reduce((s, o) => s + BigInt((o.contents && o.contents.json && o.contents.json.principal) || 0), 0n);
      const d = { native, tokens, extras: [{ label: "staked", raw: staked }], failedTokens: 0, txCount: null };
      d.used = usedOf(d);
      got.set(a, d);
    });
    return got;
  });
}
/** Decimals and symbols of Sui coins nobody listed (cached for the life of the server). */
async function suiTokenMeta(chain, types) {
  const pool = poolFor(chain.id, chain.backends);
  const todo = types.filter((t) => !suiMetaCache.has(t)).slice(0, MAX_TOKEN_LOOKUPS * 2);
  // Small groups: the server refuses queries that are too large, and one bad coin type fails its group only.
  await Promise.all(chunks(todo, 8).map(async (list) => {
    try {
      const data = await suiGql(pool, `{ ${list.map((t, i) => `m${i}: coinMetadata(coinType: ${JSON.stringify(t)}) { decimals symbol }`).join(" ")} }`);
      list.forEach((t, i) => {
        const m = data[`m${i}`];
        if (m && Number.isInteger(m.decimals)) suiMetaCache.set(t, { decimals: m.decimals, symbol: String(m.symbol || "").replace(/[^\x20-\x7e]/g, "").slice(0, 20) || null });
      });
    } catch { /* stays unknown */ }
  }));
}

// ---------- TON ----------

const tonMaster = (raw) => { const p = OC.tonParse(raw); return p ? OC.tonFriendly(p.workchain, p.hash, true) : raw; };
async function scanTon(chain, addresses, out) {
  const pool = poolFor(chain.id, chain.backends);
  const rawOf = new Map(addresses.map((a) => [a, OC.tonRaw(a).toUpperCase()]));
  await perChunk(addresses, out, 50, (list) => pool.run(async (b, http) => {
    const got = new Map();
    if (b.type === "toncenter") {
      // toncenter takes 50 wallets per call, so waiting out a "rate limit" beats moving to
      // tonapi, which takes one wallet (two calls) at a time.
      const getJson = async (url, big) => {
        for (let i = 0; ; i++) {
          try { return await http.getJson(url, big); } catch (e) {
            if (!e.rateLimited || i >= 3) throw e;
            await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
          }
        }
      };
      const qs = list.map((a) => `address=${encodeURIComponent(rawOf.get(a))}`).join("&");
      const s = await getJson(`${b.url}/accountStates?${qs}&include_boc=false`, ["balance"]);
      if (!Array.isArray(s.accounts)) throw new Error(s.error || "unexpected answer");
      const state = new Map(s.accounts.map((x) => [String(x.address).toUpperCase(), x]));
      const owners = list.map((a) => `owner_address=${encodeURIComponent(rawOf.get(a))}`).join("&");
      const jw = await getJson(`${b.url}/jetton/wallets?${owners}&exclude_zero_balance=true&limit=1000`, ["balance"]);
      if (!Array.isArray(jw.jetton_wallets)) throw new Error(jw.error || "unexpected answer");
      const info = (raw) => {
        const m = jw.metadata && jw.metadata[raw];
        const ti = m && (m.token_info || []).find((x) => x.type === "jetton_masters");
        return ti ? { symbol: ti.symbol, decimals: ti.extra && ti.extra.decimals != null ? Number(ti.extra.decimals) : 9 } : {};
      };
      for (const a of list) {
        const st = state.get(rawOf.get(a));
        const tokens = jw.jetton_wallets.filter((w) => String(w.owner).toUpperCase() === rawOf.get(a)).map((w) => ({ address: tonMaster(w.jetton), raw: BigInt(w.balance), ...info(w.jetton) }));
        const native = BigInt((st && st.balance) || 0);
        got.set(a, { native, tokens: nonZero(tokens), failedTokens: 0, txCount: null, used: st ? st.status !== "nonexist" : false });
      }
      return got;
    }
    if (b.type === "tonapi") {
      for (const a of list) {
        const acc = await http.getJson(`${b.url}/accounts/${a}`, ["balance"]).catch((e) => { if (/HTTP 404/.test(e.message)) return { balance: 0, status: "nonexist" }; throw e; });
        const j = await http.getJson(`${b.url}/accounts/${a}/jettons`, ["balance"]);
        const tokens = (j.balances || []).map((x) => ({ address: tonMaster(x.jetton.address), raw: BigInt(x.balance || 0), symbol: x.jetton.symbol, decimals: x.jetton.decimals }));
        got.set(a, { native: BigInt(acc.balance || 0), tokens: nonZero(tokens), failedTokens: 0, txCount: null, used: acc.status ? acc.status !== "nonexist" : null });
      }
      return got;
    }
    throw new Error(`unknown backend type ${b.type}`);
  }));
}

// ---------- Cardano ----------
// A stake address ("stake1…") covers every address of a wallet account; enterprise
// addresses (no stake part) are checked on their own.

const assetSymbol = (hexName) => {
  const s = Buffer.from(hexName || "", "hex").toString("latin1");
  return /^[\x20-\x7e]{1,20}$/.test(s) ? s : null;
};
async function scanCardano(chain, addresses, out) {
  const pool = poolFor(chain.id, chain.backends);
  const post = (p, body) => pool.run(async (b, http) => {
    const j = await http.postJson(`${b.url}${p}`, body);
    if (!Array.isArray(j)) throw new Error("unexpected answer");
    return j;
  });
  const asset = (x) => ({ address: `${x.policy_id}${x.asset_name || ""}`, raw: BigInt(x.quantity || 0), decimals: x.decimals ?? undefined, symbol: assetSymbol(x.asset_name) });
  const stakes = addresses.filter((a) => a.startsWith("stake")), plain = addresses.filter((a) => !a.startsWith("stake"));
  await perChunk(stakes, out, 50, async (list) => {
    const info = await post("/account_info", { _stake_addresses: list });
    const got = new Map();
    for (const a of list) {
      const i = info.find((x) => x.stake_address === a);
      const d = { native: BigInt((i && i.utxo) || 0), tokens: [], extras: [{ label: "rewards", raw: BigInt((i && i.rewards_available) || 0) }], failedTokens: 0, txCount: null };
      d.used = i ? (i.status === "registered" || d.native > 0n || BigInt(i.withdrawals || 0) > 0n || null) : false;
      got.set(a, d);
    }
    const funded = list.filter((a) => got.get(a).used);
    if (funded.length) {
      try {
        for (const x of await post("/account_assets", { _stake_addresses: funded })) if (got.has(x.stake_address)) got.get(x.stake_address).tokens.push(asset(x));
      } catch { for (const a of funded) got.get(a).failedTokens++; }
    }
    for (const d of got.values()) d.tokens = nonZero(d.tokens);
    return got;
  });
  await perChunk(plain, out, 50, async (list) => {
    const info = await post("/address_info", { _addresses: list });
    const got = new Map();
    for (const a of list) {
      const i = info.find((x) => x.address === a);
      const byUnit = new Map();
      for (const u of (i && i.utxo_set) || []) for (const x of u.asset_list || []) {
        const t = asset(x), cur = byUnit.get(t.address);
        if (cur) cur.raw += t.raw; else byUnit.set(t.address, t);
      }
      const d = { native: BigInt((i && i.balance) || 0), tokens: nonZero([...byUnit.values()]), failedTokens: 0, txCount: null };
      d.used = i ? true : usedOf(d) ?? false;
      got.set(a, d);
    }
    return got;
  });
}

// ---------- results ----------

const shortAddr = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const tidySymbol = (s) => (s && s === s.toLowerCase() ? s.toUpperCase() : s);

// known: tokens listed in nonevm.json; meta: names / decimals looked up on-chain (not "verified").
function entry(chain, address, d, prices, known, meta) {
  const template = (chain.explorerStake && address.startsWith("stake")) ? chain.explorerStake : chain.explorer;
  const base = { chain: chain.name, chainId: chain.id, address, explorer: template ? template.replace("{address}", address) : null };
  if (!d || d.error) return { ...base, native: null, tokens: [], error: (d && d.error) || "not checked (network too slow)", usd: 0 };
  const priceOf = (key) => (prices.has(key) ? prices.get(key).price : null);
  const value = (price, bal) => (price != null ? Number(bal) * price : null);
  const nativeKey = `coingecko:${chain.coingeckoNative}`;
  const nBal = ethers.formatUnits(d.native, chain.decimals);
  const nPrice = priceOf(nativeKey);
  const tokens = [];
  // Native coins that are staked, being unstaked or waiting as rewards: still the owner's.
  const extras = [...(d.staked ? [{ label: "staked", raw: d.staked }] : []), ...(d.extras || [])];
  for (const x of extras) {
    if (!(x.raw > 0n)) continue;
    const bal = ethers.formatUnits(x.raw, chain.decimals);
    tokens.push({ symbol: `${chain.symbol} (${x.label})`, address: null, raw: x.raw.toString(), balance: bal, price: nPrice, usd: value(nPrice, bal), staked: true, verified: true });
  }
  for (const t of d.tokens || []) {
    const key = `${chain.llamaChain || chain.id}:${t.address}`;
    const info = prices.get(key) || null;
    const k = known.get(t.address) || null, m = meta.get(t.address) || null;
    const symbol = (k && k.symbol) || tidySymbol(info && info.symbol) || (m && m.symbol) || t.symbol || shortAddr(t.address);
    if (t.balance != null) { // amount given as a decimal string (XRP Ledger)
      const price = priceOf(key);
      tokens.push({ symbol, address: t.address, raw: t.balance, balance: t.balance, decimals: null, price, usd: value(price, t.balance), verified: !!(k || info), unknownDecimals: false });
      continue;
    }
    const decimals = t.decimals ?? (k && k.decimals) ?? (info && info.decimals) ?? (m && m.decimals) ?? null;
    const bal = decimals == null ? t.raw.toString() : ethers.formatUnits(t.raw, decimals);
    const price = decimals == null ? null : priceOf(key);
    tokens.push({
      symbol, address: t.address, raw: t.raw.toString(), balance: bal, decimals,
      price, usd: value(price, bal), verified: !!(k || info), unknownDecimals: decimals == null,
    });
  }
  tokens.sort((a, b) => (b.usd || 0) - (a.usd || 0) || Number(b.verified) - Number(a.verified));
  const nUsd = value(nPrice, nBal);
  return {
    ...base,
    native: { symbol: chain.symbol, raw: d.native.toString(), balance: nBal, price: nPrice, usd: nUsd },
    tokens,
    failedTokens: d.failedTokens || 0,
    knownTokensOnly: !!d.knownTokensOnly,
    txCount: d.txCount ?? null,
    used: d.used ?? (d.txCount != null ? d.txCount > 0 : null),
    error: null,
    usd: (nUsd || 0) + tokens.reduce((n, t) => n + (t.usd || 0), 0),
  };
}

async function scanChain(chain, addresses, opts) {
  const out = new Map();
  const perAddressMs = { solana: opts.activity ? 1000 : 700, cosmos: 600, ton: 700 }[chain.kind] || 400;
  const ms = BASE_DEADLINE_MS + addresses.length * perAddressMs;
  let timer;
  const scanners = { utxo: scanUtxo, bch: scanBch, solana: scanSolana, tron: scanTron, xrpl: scanXrp, cosmos: scanCosmos, aptos: scanAptos, sui: scanSui, ton: scanTon, cardano: scanCardano };
  const scan = scanners[chain.kind] ? scanners[chain.kind](chain, addresses, out, opts) : Promise.reject(new Error(`unknown network kind ${chain.kind}`));
  // At the deadline, keep what is done; the rest is reported as not checked.
  await Promise.race([scan, new Promise((r) => { timer = setTimeout(r, ms); })]);
  clearTimeout(timer);
  return new Map(out);
}

/**
 * @param wallets  [{ chain, address, source }], addresses already validated
 * @param chains   network configs (nonevm.json)
 * @param opts     { activity, prices (default true), onChain(status + entries) for live progress }
 * @returns        { wallets: [{ chain, address, source, usd, entry }], chains: [status], pricesAvailable }
 */
async function checkOtherWallets(wallets, chains, opts = {}) {
  let pricesFailed = false;
  const byChain = new Map();
  for (const w of wallets) {
    if (!byChain.has(w.chain)) byChain.set(w.chain, []);
    const list = byChain.get(w.chain);
    if (!list.includes(w.address)) list.push(w.address);
  }

  const done = await Promise.all(chains.filter((c) => byChain.has(c.id)).map(async (chain) => {
    const addresses = byChain.get(chain.id);
    let data;
    try { data = await scanChain(chain, addresses, opts); } catch (e) { data = new Map(addresses.map((a) => [a, { error: shortErr(e) }])); }

    const known = new Map((chain.tokens || []).map((t) => [t.address, t]));
    let prices = new Map();
    const meta = new Map(); // token names / decimals from outside nonevm.json
    const ok = [...data.values()].filter((d) => !d.error);
    if (chain.kind === "tron") {
      // Tron lists token amounts without decimals: find them for tokens we don't know.
      const contracts = [...new Set(ok.flatMap((d) => d.tokens.map((t) => t.address)))];
      let unknown = contracts.filter((c) => !known.has(c));
      if (unknown.length) {
        const info = await getPriceInfo(unknown.map((c) => `tron:${c}`)); // cached: reused for prices below
        for (const [k, v] of info) if (v.decimals != null) meta.set(k.slice(5), { decimals: v.decimals, symbol: tidySymbol(v.symbol) });
        unknown = unknown.filter((c) => !meta.has(c));
        if (unknown.length) await tronTokenMeta(chain, unknown);
        for (const c of unknown) if (tronMetaCache.has(c)) meta.set(c, tronMetaCache.get(c));
      }
    }
    if (chain.kind === "sui") {
      // Sui balances come without decimals: take them from prices or from the coin's metadata.
      const types = [...new Set(ok.flatMap((d) => d.tokens.map((t) => t.address)))].filter((t) => !known.has(t));
      if (types.length) {
        const info = await getPriceInfo(types.map((t) => `sui:${t}`));
        for (const [k, v] of info) if (v.decimals != null) meta.set(k.slice(4), { decimals: v.decimals, symbol: tidySymbol(v.symbol) });
        const rest = types.filter((t) => !meta.has(t));
        await suiTokenMeta(chain, rest);
        for (const t of rest) if (suiMetaCache.has(t)) meta.set(t, suiMetaCache.get(t));
      }
    }
    if (opts.prices !== false && ok.length) {
      const keys = [`coingecko:${chain.coingeckoNative}`];
      if (chain.tokenPrices !== false) for (const d of ok) for (const t of d.tokens) keys.push(`${chain.llamaChain || chain.id}:${t.address}`);
      prices = await getPriceInfo(keys);
      if (prices.failed) pricesFailed = true;
    }

    const entries = {};
    for (const a of addresses) entries[a] = entry(chain, a, data.get(a), prices, known, meta);
    const failed = addresses.filter((a) => entries[a].error);
    const error = !failed.length ? null
      : failed.length === addresses.length ? entries[failed[0]].error
      : `${failed.length} of ${addresses.length} addresses couldn't be checked`;
    const status = { chainId: chain.id, name: chain.name, ok: !failed.length, error, failed: failed.length };
    if (opts.onChain) { try { opts.onChain({ ...status, entries }); } catch { /* never break the scan */ } }
    return { status, entries };
  }));

  const entryOf = new Map();
  for (const c of done) for (const [a, e] of Object.entries(c.entries)) entryOf.set(`${e.chainId}:${a}`, e);
  return {
    wallets: wallets.map((w) => {
      const e = entryOf.get(`${w.chain}:${w.address}`);
      return { ...w, usd: e ? e.usd : 0, entry: e || null };
    }),
    chains: done.map((c) => c.status),
    pricesAvailable: opts.prices === false ? false : !pricesFailed,
  };
}

module.exports = { loadOtherChains, checkOtherWallets };
