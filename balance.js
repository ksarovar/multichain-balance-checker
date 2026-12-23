#!/usr/bin/env node
/**
 * wallet-balance: show EVM wallets' balances (native coins + thousands of tokens, in USD)
 * across 60+ networks.
 *
 * Input: public addresses, ENS names, private keys, seed phrases, keystore files, or
 * CSV/TXT files containing any of those. Keys, phrases and passwords are only used
 * locally to work out addresses; only public addresses are sent to the RPC servers.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { ethers } = require("ethers");

const { loadChains, filterChains, checkWallets, shortErr } = require("./lib/balances");
const { resolveNames, isEnsName } = require("./lib/ens");
const { parseFile, deriveFromPhrase } = require("./public/secrets-parser");

const HELP = `
Usage:
  node balance.js <address|name.eth> [...]          Check public addresses / ENS names
  node balance.js --key                             Prompt (hidden) for one or more private keys
  node balance.js --phrase [--accounts N]           Prompt (hidden) for a seed phrase
  node balance.js --keystore <file.json>            Keystore file (prompts for its password)
  node balance.js --file <a.csv> --file <b.txt>     Files with keys / addresses / phrases / keystores

Seed phrase options:
  --accounts N        How many accounts per path (default 1, max 100)
  --path <p>          standard (default) | ledger | legacy | all | custom like "m/44'/60'/{i}'/0/0"
  --bip39-pass        Also prompt for a BIP-39 passphrase ("25th word")

Output options:
  --chains <list>     Only these networks, by name or chainId (e.g. eth,base,56), or "popular"
  --activity          Also show transaction counts (finds used-but-empty wallets)
  --no-prices         Skip USD prices
  --min-usd <n>       Hide assets worth less than n USD
  --all               Also show zero balances
  --json              Print JSON instead of a table
  --config <file>     Chains file (default chains.json)
  -h, --help          Show this help

Secrets are never accepted as command-line arguments (they would end up in your
shell history). If stdin is not a terminal, secrets are read from stdin instead.
`;

// ---------- argument parsing ----------

function parseArgs(argv) {
  const opts = { addresses: [], files: [], keystores: [], accounts: 1, path: "standard", all: false, json: false, prices: true, activity: false, minUsd: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) fail(`${a} needs a value`);
      return argv[++i];
    };
    switch (a) {
      case "-h": case "--help": opts.help = true; break;
      case "--key": opts.key = true; break;
      case "--phrase": case "--mnemonic": opts.phrase = true; break;
      case "--keystore": opts.keystores.push(next()); break;
      case "--file": opts.files.push(next()); break;
      case "--accounts": opts.accounts = parseInt(next(), 10); break;
      case "--path": opts.path = next(); break;
      case "--bip39-pass": opts.bip39Pass = true; break;
      case "--chains": opts.chains = next().split(",").map((s) => s.trim().toLowerCase()).filter(Boolean); break;
      case "--activity": opts.activity = true; break;
      case "--no-prices": opts.prices = false; break;
      case "--min-usd": opts.minUsd = Number(next()); break;
      case "--all": opts.all = true; break;
      case "--json": opts.json = true; break;
      case "--config": opts.config = next(); break;
      default:
        if (a.startsWith("-")) fail(`Unknown option: ${a}`);
        if (looksLikeSecret(a)) {
          fail("That looks like a private key or seed phrase. Don't pass secrets as arguments; use --key or --phrase so it is prompted for (hidden).");
        }
        opts.addresses.push(a);
    }
  }
  if (opts.path === "ledger") opts.path = "ledgerLive";
  if (!Number.isInteger(opts.accounts) || opts.accounts < 1 || opts.accounts > 100) fail("--accounts must be between 1 and 100");
  if (!(opts.minUsd >= 0)) fail("--min-usd must be a number");
  return opts;
}

function looksLikeSecret(s) {
  return /^(0x)?[0-9a-fA-F]{64}$/.test(s) || s.trim().split(/\s+/).length >= 12;
}

function fail(msg) {
  console.error(`Error: ${msg}`);
  process.exit(1);
}

const info = (msg) => process.stderr.write(msg + "\n");

// ---------- hidden input ----------

let stdinLines = null;
async function readStdinLine() {
  if (!stdinLines) stdinLines = fs.readFileSync(0, "utf8").split(/\r?\n/);
  return (stdinLines.shift() || "").trim();
}

function promptHidden(question) {
  if (!process.stdin.isTTY) return readStdinLine();
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    rl._writeToOutput = (s) => {
      if (s.includes(question)) rl.output.write(question); // show the question, hide the typing
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stderr.write("\n");
      resolve(answer.trim());
    });
  });
}

// ---------- resolve input to addresses ----------

async function decryptKeystore(json, name, password) {
  try {
    const w = await ethers.Wallet.fromEncryptedJson(json, password);
    return { address: w.address, source: `${name} · keystore` };
  } catch {
    info(`Warning: wrong password for ${name}, skipped.`);
    return null;
  }
}

async function resolveAddresses(opts) {
  const out = [];
  const names = [];

  for (const a of opts.addresses) {
    if (isEnsName(a)) names.push(a);
    else if (ethers.isAddress(a)) out.push({ address: ethers.getAddress(a), source: "address" });
    else fail(`Not a valid EVM address or ENS name: ${a}`);
  }
  if (names.length) {
    info(`Looking up ${names.length} ENS name(s)…`);
    for (const r of await resolveNames(names)) {
      if (r.address) out.push({ address: r.address, source: `ENS ${r.name}` });
      else info(`Warning: ${r.name} has no address, skipped.`);
    }
  }

  if (opts.key) {
    const keys = (await promptHidden("Private key(s), separated by spaces: ")).split(/[\s,;]+/).filter(Boolean);
    keys.forEach((k, i) => {
      if (!k.startsWith("0x")) k = "0x" + k;
      try { out.push({ address: new ethers.Wallet(k).address, source: keys.length > 1 ? `private key #${i + 1}` : "private key" }); }
      catch { fail(keys.length > 1 ? `Key #${i + 1} is not a valid private key.` : "Invalid private key."); }
    });
  }

  if (opts.phrase) {
    const phrase = (await promptHidden("Seed phrase: ")).toLowerCase().split(/\s+/).join(" ");
    const passphrase = opts.bip39Pass ? await promptHidden("BIP-39 passphrase: ") : "";
    if (!ethers.Mnemonic.isValidMnemonic(phrase)) fail("Invalid seed phrase (check the words and their order).");
    try { out.push(...deriveFromPhrase(phrase, { passphrase, paths: opts.path, accounts: opts.accounts, label: "seed phrase" })); }
    catch (e) { fail(e.message); }
  }

  // Keystores (given directly or found among --file inputs) share one password prompt.
  const keystores = [];
  for (const f of opts.keystores) {
    let json;
    try { json = fs.readFileSync(f, "utf8"); } catch (e) { fail(`Can't read ${f}: ${e.message}`); }
    if (!ethers.isKeystoreJson(json)) fail(`${f} isn't a valid keystore JSON.`);
    keystores.push({ json, name: path.basename(f) });
  }
  for (const f of opts.files) {
    let text;
    try { text = fs.readFileSync(f, "utf8"); } catch (e) { fail(`Can't read ${f}: ${e.message}`); }
    const r = parseFile(path.basename(f), text, { accounts: opts.accounts, paths: opts.path });
    if (r.kind === "keystore") { keystores.push({ json: r.keystoreJson, name: path.basename(f) }); continue; }
    const c = r.counts;
    info(`${path.basename(f)}: ${c.keys} private keys, ${c.phrases} seed phrases, ${c.addresses} addresses${c.invalid ? `, ${c.invalid} invalid` : ""}`);
    out.push(...r.wallets);
  }
  if (keystores.length) {
    const password = await promptHidden(keystores.length > 1 ? "Keystore password (tried on every keystore): " : "Keystore password: ");
    info("Decrypting keystore(s), this can take a few seconds…");
    for (const k of keystores) {
      const w = await decryptKeystore(k.json, k.name, password);
      if (w) out.push(w);
    }
  }

  const seen = new Set();
  return out.filter((x) => (seen.has(x.address) ? false : seen.add(x.address)));
}

// ---------- output ----------

function trimNum(s) {
  if (!s.includes(".")) return s;
  const [i, f] = s.split(".");
  const f2 = f.slice(0, 6).replace(/0+$/, "");
  return f2 ? `${i}.${f2}` : (i === "0" && /[1-9]/.test(f) ? "<0.000001" : i);
}
const isZero = (s) => /^0(\.0*)?$/.test(s);
const usd = (n) => (n == null ? "" : n > 0 && n < 0.01 ? "<$0.01" : "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

function printTable(result, opts) {
  const wallets = [...result.wallets].sort((a, b) => b.usd - a.usd);
  let total = 0, funded = 0;
  for (const r of wallets) {
    total += r.usd;
    const rows = [];
    for (const c of r.chains) {
      const tx = c.txCount != null ? `${c.txCount} tx` : "";
      if (c.error) { rows.push([c.chain, "error", c.error.slice(0, 60), "", tx]); continue; }
      const assets = [{ symbol: c.native.symbol, balance: c.native.balance, usd: c.native.usd }, ...c.tokens];
      let first = true;
      for (const a of assets) {
        const zero = isZero(a.balance);
        if (zero && !opts.all) continue;
        if (!zero && opts.minUsd && (a.usd == null || a.usd < opts.minUsd)) continue;
        rows.push([first ? c.chain : "", a.symbol, trimNum(a.balance), opts.prices ? usd(a.usd) : "", first ? tx : ""]);
        first = false;
      }
      if (first && opts.activity && c.txCount) rows.push([c.chain, "", "0", "", tx]);
    }
    const hasFunds = r.chains.some((c) => !c.error && (!isZero(c.native.balance) || c.tokens.length));
    if (hasFunds) funded++;
    console.log(`\n${r.address}  (${r.source})${opts.prices ? "  " + usd(r.usd) : ""}`);
    console.log("-".repeat(78));
    if (!rows.length) {
      console.log("  No balance found on the checked networks." + (opts.all ? "" : " (Use --all to list zeros.)"));
      continue;
    }
    const w = [0, 1, 2, 3].map((i) => Math.max(...rows.map((x) => x[i].length), ["Network", "Asset", "Balance", "Value"][i].length));
    console.log(`  ${"Network".padEnd(w[0])}  ${"Asset".padEnd(w[1])}  ${"Balance".padStart(w[2])}  ${opts.prices ? "Value".padStart(w[3]) : ""}`);
    for (const x of rows) console.log(`  ${x[0].padEnd(w[0])}  ${x[1].padEnd(w[1])}  ${x[2].padStart(w[2])}  ${opts.prices ? x[3].padStart(w[3]) : ""}  ${x[4]}`.trimEnd());
  }
  const down = result.chains.filter((c) => !c.ok);
  console.log("\n" + "=".repeat(78));
  console.log(`${wallets.length} address(es), ${funded} with funds` + (opts.prices ? `, total ${usd(total)}` : ""));
  if (down.length) console.log(`Couldn't reach: ${down.map((c) => c.name).join(", ")} (all their RPC servers failed). Everything else was checked.`);
  if (opts.prices && !result.pricesAvailable) console.log("Price service unavailable: some USD values are missing.");
}

// ---------- main ----------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || (!opts.key && !opts.phrase && !opts.addresses.length && !opts.files.length && !opts.keystores.length)) {
    console.log(HELP);
    process.exit(opts.help ? 0 : 1);
  }

  let chains;
  try { chains = loadChains(opts.config); } catch (e) { fail(`Can't read chains file: ${e.message}`); }
  if (opts.chains) {
    chains = filterChains(chains, opts.chains);
    if (!chains.length) fail("No chains match --chains.");
  }

  const wallets = await resolveAddresses(opts);
  if (!wallets.length) fail("No wallets to check.");

  // Check in batches so big lists stay gentle on public RPC servers.
  const BATCH = 25;
  const result = { wallets: [], chains: [], pricesAvailable: true };
  const down = new Map();
  for (let i = 0; i < wallets.length; i += BATCH) {
    const chunk = wallets.slice(i, i + BATCH);
    info(wallets.length > BATCH
      ? `Checking addresses ${i + 1}–${i + chunk.length} of ${wallets.length} on ${chains.length} network(s)…`
      : `Checking ${wallets.length} address(es) on ${chains.length} network(s)…`);
    const r = await checkWallets(chunk, chains, { activity: opts.activity, prices: opts.prices });
    result.wallets.push(...r.wallets);
    for (const c of r.chains) if (!c.ok || !down.has(c.chainId)) down.set(c.chainId, c);
    if (!r.pricesAvailable) result.pricesAvailable = false;
  }
  result.chains = [...down.values()];

  if (opts.json) console.log(JSON.stringify(result, null, 2));
  else printTable(result, opts);
}

main().catch((e) => fail(shortErr(e)));
