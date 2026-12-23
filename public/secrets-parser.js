/**
 * Finds wallets in an uploaded file: private keys, public addresses and seed phrases in
 * CSV / TXT / TSV files (any column, any layout), or an encrypted keystore JSON.
 *
 * Private keys and phrases are turned into addresses right away and are not kept;
 * only { address, source } entries come back. Works in the browser (window.SecretsParser)
 * and in Node (require).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("ethers").ethers);
  else root.SecretsParser = factory(root.ethers);
})(typeof self !== "undefined" ? self : this, function (ethers) {
  "use strict";

  const ADDRESS_RE = /(?<![0-9a-fA-Fx])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;
  const KEY_RE = /(?<![0-9a-fA-F])(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])/g;
  const PHRASE_LENGTHS = new Set([12, 15, 18, 21, 24]);

  // Common Ethereum derivation paths; {i} is the account number.
  const PATHS = {
    standard: { label: "Standard (MetaMask, Trust, most wallets)", template: "m/44'/60'/0'/0/{i}" },
    ledgerLive: { label: "Ledger Live", template: "m/44'/60'/{i}'/0/0" },
    legacy: { label: "Legacy (MEW / MyCrypto)", template: "m/44'/60'/0'/{i}" },
  };

  // Turn a path choice into templates: "standard" | "ledgerLive" | "legacy" | "all" | a custom path.
  function templatesFor(choice) {
    if (!choice || choice === "standard") return [PATHS.standard.template];
    if (choice === "all") return Object.values(PATHS).map((p) => p.template);
    if (PATHS[choice]) return [PATHS[choice].template];
    const c = String(choice).trim().replace(/\/$/, "");
    if (!/^m(\/\d+'?)*(\/\{i\}'?)?(\/\d+'?)*$/.test(c)) throw new Error("Invalid derivation path");
    return [c.includes("{i}") ? c : c + "/{i}"];
  }

  /** Addresses from a seed phrase for each path template and account 0..accounts-1. */
  function deriveFromPhrase(phrase, { passphrase = "", paths = "standard", accounts = 1, label = "Seed phrase" } = {}) {
    const mn = ethers.Mnemonic.fromPhrase(phrase, passphrase);
    const out = [];
    for (const tpl of templatesFor(paths)) {
      for (let i = 0; i < accounts; i++) {
        const p = tpl.replace("{i}", String(i));
        out.push({ address: ethers.HDNodeWallet.fromMnemonic(mn, p).address, source: `${label} · ${p}` });
      }
    }
    return out;
  }

  // Split one CSV/TSV line into cells, honouring "quoted, cells".
  function splitCells(line) {
    const cells = [];
    let cur = "", q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') q = false;
        else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === "," || ch === "\t" || ch === ";" || ch === "|") { cells.push(cur); cur = ""; }
      else cur += ch;
    }
    cells.push(cur);
    return cells.map((c) => c.trim());
  }

  function phraseFrom(cell) {
    const words = cell.toLowerCase().replace(/^\d+[.)]\s*/, "").split(/\s+/).filter(Boolean);
    if (!PHRASE_LENGTHS.has(words.length)) return null;
    if (!words.every((w) => /^[a-z]+$/.test(w))) return null;
    const phrase = words.join(" ");
    return ethers.Mnemonic.isValidMnemonic(phrase) ? phrase : null;
  }

  /**
   * @param {string} name   file name (used in the "source" label)
   * @param {string} text   file contents
   * @param {object} opts   { accounts = 1, paths = "standard" | "ledgerLive" | "legacy" | "all" | custom } for seed phrases
   * @returns {{ name, kind, keystoreJson?, wallets: {address, source}[], counts }}
   */
  function parseFile(name, text, opts = {}) {
    const accounts = opts.accounts || 1;
    const paths = opts.paths || "standard";
    const counts = { keys: 0, addresses: 0, phrases: 0, invalid: 0 };

    if (ethers.isKeystoreJson(text)) {
      return { name, kind: "keystore", keystoreJson: text, wallets: [], counts };
    }

    const label = name.length > 34 ? `${name.slice(0, 18)}…${name.slice(-12)}` : name;
    const wallets = [];
    const seen = new Set();
    const add = (address, source) => {
      if (seen.has(address)) return;
      seen.add(address);
      wallets.push({ address, source });
    };

    const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (!line.trim()) return;
      const where = `${label} · line ${idx + 1}`;

      for (const m of line.matchAll(KEY_RE)) {
        const hex = m[0].startsWith("0x") ? m[0] : "0x" + m[0];
        try {
          add(new ethers.Wallet(hex).address, `${where} · private key`);
          counts.keys++;
        } catch {
          counts.invalid++;
        }
      }
      for (const m of line.matchAll(ADDRESS_RE)) {
        if (ethers.isAddress(m[0])) {
          add(ethers.getAddress(m[0]), `${where} · address`);
          counts.addresses++;
        } else counts.invalid++;
      }
      // A seed phrase can be a whole line or a single cell.
      const candidates = new Set([line.trim(), ...splitCells(line)]);
      for (const c of candidates) {
        const phrase = phraseFrom(c);
        if (!phrase) continue;
        for (const w of deriveFromPhrase(phrase, { paths, accounts, label: `${where} · seed phrase` })) add(w.address, w.source);
        counts.phrases++;
        break; // one phrase per line
      }
    });

    return { name, kind: "text", wallets, counts };
  }

  return { parseFile, deriveFromPhrase, templatesFor, PATHS };
});
