/**
 * Addresses for non-EVM networks: Bitcoin, Litecoin, Dogecoin, Bitcoin Cash, Solana, Tron,
 * XRP, Cosmos Hub, Aptos, Sui, TON and Cardano.
 *
 * - Validates and normalizes addresses, and says which network(s) an address belongs to.
 * - Turns private keys and seed phrases into addresses. Keys and phrases are not kept;
 *   only { chain, address, source } come back.
 * - Finds all of the above in uploaded CSV / TXT / JSON files.
 *
 * Only needs ethers (secp256k1, BIP-32, SHA-2, Keccak, RIPEMD-160, HMAC, PBKDF2). Ed25519
 * public keys, BLAKE2b, SHA3-256, CashAddr, TON wallet addresses and Cardano's BIP32-Ed25519
 * are implemented here (public-key derivation only: nothing is ever signed).
 * Works in the browser (window.OtherChains) and in Node (require).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("ethers").ethers);
  else root.OtherChains = factory(root.ethers);
})(typeof self !== "undefined" ? self : this, function (ethers) {
  "use strict";

  const { getBytes, hexlify, concat, SigningKey, HDNodeWallet, Mnemonic } = ethers;
  const sha256 = (b) => getBytes(ethers.sha256(b));
  const sha512 = (b) => getBytes(ethers.sha512(b));
  const hmac512 = (key, data) => getBytes(ethers.computeHmac("sha512", key, data));
  const pbkdf2 = (password, salt, iterations, len) => getBytes(ethers.pbkdf2(password, salt, iterations, len, "sha512"));
  const hash160 = (b) => getBytes(ethers.ripemd160(sha256(b)));
  const utf8 = (s) => ethers.toUtf8Bytes(s);
  const u8 = (...parts) => getBytes(concat(parts.map((p) => (p instanceof Uint8Array ? p : Uint8Array.from(p)))));
  const toBig = (b) => (b.length ? BigInt(hexlify(b)) : 0n);
  const leToBig = (b) => toBig(Uint8Array.from(b).reverse());
  const bigToLe = (n, len) => { const out = new Uint8Array(len); for (let i = 0; i < len; i++) { out[i] = Number(n & 255n); n >>= 8n; } return out; };
  const fromHex = (h) => getBytes(h.startsWith("0x") ? h : "0x" + h);
  const hex = (b) => hexlify(b).slice(2);

  // ---------- base58 / base58check (Bitcoin alphabet, and XRP's own) ----------
  const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const XRP58 = "rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz";
  const B58_RE = /^[1-9A-HJ-NP-Za-km-z]+$/;
  function b58encode(bytes, alpha = B58) {
    let n = toBig(bytes), s = "";
    while (n > 0n) { s = alpha[Number(n % 58n)] + s; n /= 58n; }
    for (let i = 0; i < bytes.length && bytes[i] === 0; i++) s = alpha[0] + s;
    return s;
  }
  function b58decode(str, alpha = B58) {
    let n = 0n;
    for (const ch of str) { const d = alpha.indexOf(ch); if (d < 0) return null; n = n * 58n + BigInt(d); }
    let h = n ? n.toString(16) : "";
    if (h.length % 2) h = "0" + h;
    const body = h ? getBytes("0x" + h) : new Uint8Array(0);
    let zeros = 0;
    while (zeros < str.length && str[zeros] === alpha[0]) zeros++;
    const out = new Uint8Array(zeros + body.length);
    out.set(body, zeros);
    return out;
  }
  const checksum = (payload) => sha256(sha256(payload)).slice(0, 4);
  const b58check = (payload, alpha) => b58encode(u8(payload, checksum(payload)), alpha);
  function b58checkDecode(str, alpha) {
    const raw = b58decode(str, alpha);
    if (!raw || raw.length < 5) return null;
    const payload = raw.slice(0, -4), sum = raw.slice(-4);
    return checksum(payload).every((x, i) => x === sum[i]) ? payload : null;
  }

  // ---------- bech32 / bech32m (BIP-173, BIP-350) ----------
  const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  const BECH32M = 0x2bc830a3;
  function polymod(values) {
    const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
    let chk = 1;
    for (const v of values) {
      const b = chk >>> 25;
      chk = ((chk & 0x1ffffff) << 5) ^ v;
      for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= G[i];
    }
    return chk >>> 0;
  }
  const hrpExpand = (hrp) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
  function convertBits(data, from, to, pad) {
    let acc = 0, bits = 0;
    const out = [], maxv = (1 << to) - 1;
    for (const v of data) {
      if (v < 0 || v >> from) return null;
      acc = ((acc << from) | v) & 0xffffff; bits += from;
      while (bits >= to) { bits -= to; out.push((acc >> bits) & maxv); }
    }
    if (pad) { if (bits) out.push((acc << (to - bits)) & maxv); }
    else if (bits >= from || ((acc << (to - bits)) & maxv)) return null;
    return out;
  }
  function bech32Encode(hrp, data5, m = false) {
    const mod = polymod([...hrpExpand(hrp), ...data5, 0, 0, 0, 0, 0, 0]) ^ (m ? BECH32M : 1);
    const sum = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
    return hrp + "1" + [...data5, ...sum].map((d) => CHARSET[d]).join("");
  }
  /** { hrp, data (5-bit words), m } or null. limit: 90 by the BIP, longer for Cardano. */
  function bech32Decode(str, limit = 90) {
    if (str.length > limit || (str !== str.toLowerCase() && str !== str.toUpperCase())) return null;
    const s = str.toLowerCase(), pos = s.lastIndexOf("1");
    if (pos < 1 || pos + 7 > s.length) return null;
    const hrp = s.slice(0, pos), data = [];
    for (const ch of s.slice(pos + 1)) { const d = CHARSET.indexOf(ch); if (d < 0) return null; data.push(d); }
    const chk = polymod([...hrpExpand(hrp), ...data]);
    if (chk !== 1 && chk !== BECH32M) return null;
    return { hrp, data: data.slice(0, -6), m: chk === BECH32M, str: s };
  }
  const bech32Bytes = (hrp, bytes) => bech32Encode(hrp, convertBits(bytes, 8, 5, true));
  function bech32ToBytes(str, limit) {
    const d = bech32Decode(str, limit);
    if (!d || d.m) return null;
    const b = convertBits(d.data, 5, 8, false);
    return b ? { hrp: d.hrp, bytes: Uint8Array.from(b), str: d.str } : null;
  }
  const segwitEncode = (hrp, version, program) => bech32Encode(hrp, [version, ...convertBits(program, 8, 5, true)], version !== 0);
  function segwitDecode(addr) {
    const d = bech32Decode(addr);
    if (!d || !d.data.length) return null;
    const version = d.data[0];
    if (version > 16 || (version === 0) === d.m) return null;
    const program = convertBits(d.data.slice(1), 5, 8, false);
    if (!program || program.length < 2 || program.length > 40) return null;
    if (version === 0 && program.length !== 20 && program.length !== 32) return null;
    return { hrp: d.hrp, version, program: Uint8Array.from(program), address: d.str };
  }

  // ---------- CashAddr (Bitcoin Cash) ----------
  function cashPolymod(values) {
    const G = [0x98f2bc8e61n, 0x79b76d99e2n, 0xf33e5fb3c4n, 0xae2eabe2a8n, 0x1e4f43e470n];
    let c = 1n;
    for (const d of values) {
      const c0 = c >> 35n;
      c = ((c & 0x07ffffffffn) << 5n) ^ BigInt(d);
      for (let i = 0; i < 5; i++) if ((c0 >> BigInt(i)) & 1n) c ^= G[i];
    }
    return c ^ 1n;
  }
  const cashPrefix = (p) => [...[...p].map((c) => c.charCodeAt(0) & 31), 0];
  function cashEncode(type, hash20, prefix = "bitcoincash") {
    const payload = convertBits([type << 3, ...hash20], 8, 5, true);
    const mod = cashPolymod([...cashPrefix(prefix), ...payload, 0, 0, 0, 0, 0, 0, 0, 0]);
    const sum = [];
    for (let i = 0; i < 8; i++) sum.push(Number((mod >> BigInt(5 * (7 - i))) & 31n));
    return `${prefix}:` + [...payload, ...sum].map((d) => CHARSET[d]).join("");
  }
  function cashDecode(str) {
    let s = String(str).trim();
    if (s !== s.toLowerCase() && s !== s.toUpperCase()) return null;
    s = s.toLowerCase();
    const prefix = s.includes(":") ? s.split(":")[0] : "bitcoincash";
    const body = s.includes(":") ? s.split(":")[1] : s;
    if (prefix !== "bitcoincash" || !/^[qp][qpzry9x8gf2tvdw0s3jn54khce6mua7l]{41}$/.test(body)) return null;
    const data = [...body].map((c) => CHARSET.indexOf(c));
    if (cashPolymod([...cashPrefix(prefix), ...data]) !== 0n) return null;
    const bytes = convertBits(data.slice(0, -8), 5, 8, false);
    if (!bytes || bytes.length !== 21 || (bytes[0] & 7) !== 0) return null;
    return { type: bytes[0] >> 3, hash: Uint8Array.from(bytes.slice(1)), address: `${prefix}:${body}` };
  }

  // ---------- BLAKE2b (RFC 7693) and SHA3-256 (FIPS 202) ----------
  const M64 = (1n << 64n) - 1n;
  const rotr = (x, n) => ((x >> n) | (x << (64n - n))) & M64;
  const rotl = (x, n) => (n ? ((x << n) | (x >> (64n - n))) & M64 : x);
  const B2_IV = [0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n, 0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n];
  const SIGMA = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
    [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4], [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
    [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13], [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
    [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11], [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
    [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5], [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
  ];
  function blake2b(msg, outLen) {
    msg = getBytes(msg);
    const h = B2_IV.slice();
    h[0] ^= 0x01010000n ^ BigInt(outLen);
    const blocks = Math.max(1, Math.ceil(msg.length / 128));
    let t = 0n;
    for (let bi = 0; bi < blocks; bi++) {
      const chunk = new Uint8Array(128);
      const part = msg.slice(bi * 128, bi * 128 + 128);
      chunk.set(part);
      t += BigInt(part.length);
      const m = [];
      for (let i = 0; i < 16; i++) m.push(leToBig(chunk.slice(i * 8, i * 8 + 8)));
      const v = [...h, ...B2_IV];
      v[12] ^= t & M64; v[13] ^= t >> 64n;
      if (bi === blocks - 1) v[14] ^= M64;
      const G = (a, b, c, d, x, y) => {
        v[a] = (v[a] + v[b] + x) & M64; v[d] = rotr(v[d] ^ v[a], 32n);
        v[c] = (v[c] + v[d]) & M64; v[b] = rotr(v[b] ^ v[c], 24n);
        v[a] = (v[a] + v[b] + y) & M64; v[d] = rotr(v[d] ^ v[a], 16n);
        v[c] = (v[c] + v[d]) & M64; v[b] = rotr(v[b] ^ v[c], 63n);
      };
      for (let r = 0; r < 12; r++) {
        const s = SIGMA[r % 10];
        G(0, 4, 8, 12, m[s[0]], m[s[1]]); G(1, 5, 9, 13, m[s[2]], m[s[3]]);
        G(2, 6, 10, 14, m[s[4]], m[s[5]]); G(3, 7, 11, 15, m[s[6]], m[s[7]]);
        G(0, 5, 10, 15, m[s[8]], m[s[9]]); G(1, 6, 11, 12, m[s[10]], m[s[11]]);
        G(2, 7, 8, 13, m[s[12]], m[s[13]]); G(3, 4, 9, 14, m[s[14]], m[s[15]]);
      }
      for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8];
    }
    return u8(...h.map((x) => bigToLe(x, 8))).slice(0, outLen);
  }
  const KECCAK_RC = [0x1n, 0x8082n, 0x800000000000808an, 0x8000000080008000n, 0x808bn, 0x80000001n, 0x8000000080008081n, 0x8000000000008009n,
    0x8an, 0x88n, 0x80008009n, 0x8000000an, 0x8000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
    0x8000000000008002n, 0x8000000000000080n, 0x800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x80000001n, 0x8000000080008008n];
  const KECCAK_ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14].map(BigInt);
  function keccakF(A) {
    for (let round = 0; round < 24; round++) {
      const C = [0, 1, 2, 3, 4].map((x) => A[x] ^ A[x + 5] ^ A[x + 10] ^ A[x + 15] ^ A[x + 20]);
      for (let x = 0; x < 5; x++) {
        const D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1n);
        for (let y = 0; y < 25; y += 5) A[x + y] ^= D;
      }
      const B = new Array(25);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(A[x + 5 * y], KECCAK_ROT[x + 5 * y]);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) A[x + 5 * y] = B[x + 5 * y] ^ (~B[((x + 1) % 5) + 5 * y] & M64 & B[((x + 2) % 5) + 5 * y]);
      A[0] ^= KECCAK_RC[round];
    }
  }
  /** Keccak sponge with 256-bit output; pad 0x06 is SHA3-256, 0x01 is Keccak-256 (Ethereum). */
  function keccak256Generic(msg, pad) {
    msg = getBytes(msg);
    const rate = 136, A = new Array(25).fill(0n);
    const padded = new Uint8Array(Math.ceil((msg.length + 1) / rate) * rate);
    padded.set(msg);
    padded[msg.length] ^= pad;
    padded[padded.length - 1] ^= 0x80;
    for (let off = 0; off < padded.length; off += rate) {
      for (let i = 0; i < rate / 8; i++) A[i] ^= leToBig(padded.slice(off + i * 8, off + i * 8 + 8));
      keccakF(A);
    }
    return u8(...A.slice(0, 4).map((x) => bigToLe(x, 8)));
  }
  const sha3_256 = (msg) => keccak256Generic(msg, 0x06);

  // ---------- networks ----------
  const UTXO = {
    bitcoin: { p2pkh: 0x00, p2sh: [0x05], hrp: "bc", wif: 0x80, taproot: true },
    litecoin: { p2pkh: 0x30, p2sh: [0x32, 0x05], hrp: "ltc", wif: 0xb0 },
    dogecoin: { p2pkh: 0x1e, p2sh: [0x16], hrp: null, wif: 0x9e },
    "bitcoin-cash": { cashaddr: true, wif: 0x80 },
  };
  const CHAINS = ["bitcoin", "litecoin", "dogecoin", "bitcoin-cash", "solana", "tron", "xrp", "cosmos", "aptos", "sui", "ton", "cardano"];
  const NAMES = {
    bitcoin: "Bitcoin", litecoin: "Litecoin", dogecoin: "Dogecoin", "bitcoin-cash": "Bitcoin Cash", solana: "Solana", tron: "Tron",
    xrp: "XRP", cosmos: "Cosmos Hub", aptos: "Aptos", sui: "Sui", ton: "TON", cardano: "Cardano",
  };

  // Address types of each Bitcoin-style network, most used first.
  const TYPES = {
    bitcoin: [
      { id: "p2wpkh", label: "Native SegWit", purpose: 84 },
      { id: "p2tr", label: "Taproot", purpose: 86 },
      { id: "p2sh-p2wpkh", label: "Nested SegWit", purpose: 49 },
      { id: "p2pkh", label: "Legacy", purpose: 44 },
    ],
    litecoin: [
      { id: "p2wpkh", label: "Native SegWit", purpose: 84 },
      { id: "p2sh-p2wpkh", label: "Nested SegWit", purpose: 49 },
      { id: "p2pkh", label: "Legacy", purpose: 44 },
    ],
    dogecoin: [{ id: "p2pkh", label: "Legacy", purpose: 44 }],
    "bitcoin-cash": [{ id: "p2pkh", label: "CashAddr", purpose: 44 }],
  };

  // ---------- secp256k1 address encoders ----------
  function taggedHash(tag, msg) {
    const t = sha256(utf8(tag));
    return sha256(u8(t, t, msg));
  }
  // BIP-86 key-path-only Taproot output key.
  function taprootOutputKey(compressedPub) {
    const x = getBytes(compressedPub).slice(1);
    const tweak = taggedHash("TapTweak", x);
    const q = SigningKey.addPoints(hexlify(u8([2], x)), SigningKey.computePublicKey(hexlify(tweak), true), true);
    return getBytes(q).slice(1);
  }
  /** Address of one type on a Bitcoin-style network, from a compressed (or, for p2pkh, uncompressed) public key. */
  function utxoAddress(chain, type, pub) {
    const n = UTXO[chain], p = getBytes(pub);
    if (n.cashaddr) return cashEncode(0, hash160(p));
    if (type === "p2pkh") return b58check(u8([n.p2pkh], hash160(p)));
    if (type === "p2sh-p2wpkh") return b58check(u8([n.p2sh[0]], hash160(u8([0x00, 0x14], hash160(p)))));
    if (type === "p2wpkh") return segwitEncode(n.hrp, 0, hash160(p));
    if (type === "p2tr") return segwitEncode(n.hrp, 1, taprootOutputKey(p));
    throw new Error("unknown address type");
  }
  const tronAddress = (pub) => b58check(u8([0x41], getBytes(ethers.computeAddress(hexlify(pub)))));
  const xrpAddress = (pub33) => b58check(u8([0x00], hash160(pub33)), XRP58);
  const cosmosAddress = (pub33) => bech32Bytes("cosmos", hash160(pub33));
  const suiAddress = (pub, flag = 0) => "0x" + hex(blake2b(u8([flag], pub), 32));
  const aptosAddress = (pub32) => "0x" + hex(sha3_256(u8(pub32, [0x00])));

  // ---------- ed25519 ----------
  const P = 2n ** 255n - 19n;
  const mod = (a) => { const r = a % P; return r >= 0n ? r : r + P; };
  function powMod(b, e) { let r = 1n; b = mod(b); while (e > 0n) { if (e & 1n) r = (r * b) % P; b = (b * b) % P; e >>= 1n; } return r; }
  const inv = (a) => powMod(a, P - 2n);
  const D = mod(-121665n * inv(121666n));
  const D2 = mod(2n * D);
  const SQRT_M1 = powMod(2n, (P - 1n) / 4n);
  const BASE = [
    15112221349535400772501151409588531511454012693041857206046113283949847762202n,
    46316835694926478169428394003475163141307993866256225615783033603165251855960n,
  ];
  const ZERO = [0n, 1n, 1n, 0n]; // extended coordinates X, Y, Z, T
  function edAdd([X1, Y1, Z1, T1], [X2, Y2, Z2, T2]) {
    const A = mod((Y1 - X1) * (Y2 - X2)), B = mod((Y1 + X1) * (Y2 + X2));
    const C = mod(T1 * D2 * T2), Dd = mod(Z1 * 2n * Z2);
    const E = B - A, F = Dd - C, G = Dd + C, H = B + A;
    return [mod(E * F), mod(G * H), mod(F * G), mod(E * H)];
  }
  /** Public key (encoded point) for a scalar: k·B. */
  function edScalarBase(k) {
    let r = ZERO, q = [BASE[0], BASE[1], 1n, mod(BASE[0] * BASE[1])];
    while (k > 0n) { if (k & 1n) r = edAdd(r, q); q = edAdd(q, q); k >>= 1n; }
    const zi = inv(r[2]), x = mod(r[0] * zi), y = mod(r[1] * zi);
    const out = bigToLe(y, 32);
    if (x & 1n) out[31] |= 0x80;
    return out;
  }
  /** 32-byte ed25519 public key from a 32-byte private seed (RFC 8032). */
  function ed25519PublicKey(seed) {
    const a = sha512(seed).slice(0, 32);
    a[0] &= 248; a[31] &= 127; a[31] |= 64;
    return edScalarBase(leToBig(a));
  }
  // SLIP-10 ed25519 derivation (all levels hardened): Solana, Aptos, Sui, TON (Trust, Ledger).
  function slip10(seed, path) {
    let I = hmac512(utf8("ed25519 seed"), seed);
    let key = I.slice(0, 32), cc = I.slice(32);
    for (const part of path.split("/").slice(1)) {
      if (!/^\d+'$/.test(part)) throw new Error("ed25519 paths must be fully hardened");
      const idx = (Number(part.slice(0, -1)) + 0x80000000) >>> 0;
      I = hmac512(cc, u8([0], key, [idx >>> 24, (idx >>> 16) & 255, (idx >>> 8) & 255, idx & 255]));
      key = I.slice(0, 32); cc = I.slice(32);
    }
    return key;
  }
  const solanaAddress = (seed32) => b58encode(ed25519PublicKey(seed32));

  // Is this 32-byte string a valid ed25519 point? (Program addresses must not be.)
  function isOnCurve(bytes32) {
    const b = Uint8Array.from(bytes32);
    const sign = b[31] >> 7;
    b[31] &= 0x7f;
    const y = leToBig(b);
    if (y >= P) return false;
    const y2 = mod(y * y), u = mod(y2 - 1n), v = mod(D * y2 + 1n);
    const v3 = mod(v * v * v), v7 = mod(v3 * v3 * v);
    let x = mod(u * v3 * powMod(mod(u * v7), (P - 5n) / 8n));
    const vx2 = mod(v * x * x);
    if (vx2 !== u) {
      if (vx2 !== mod(-u)) return false;
      x = mod(x * SQRT_M1);
    }
    return !(x === 0n && sign);
  }
  function findProgramAddress(seeds, programId) {
    const pid = b58decode(programId), tag = utf8("ProgramDerivedAddress");
    for (let bump = 255; bump >= 0; bump--) {
      const h = sha256(u8(...seeds, [bump], pid, tag));
      if (!isOnCurve(h)) return b58encode(h);
    }
    throw new Error("no program address");
  }
  const TOKEN_PROGRAM_IDS = { token: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", token2022: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" };
  /** The associated token account of a wallet for one mint (where wallets receive that token). */
  function solanaAta(wallet, mint, program = "token") {
    return findProgramAddress([b58decode(wallet), b58decode(TOKEN_PROGRAM_IDS[program] || program), b58decode(mint)], "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
  }

  // ---------- Cardano: BIP32-Ed25519 (Icarus master key, CIP-1852) ----------
  const ser32le = (i) => [i & 255, (i >>> 8) & 255, (i >>> 16) & 255, (i >>> 24) & 255];
  function cardanoRoot(entropy, passphrase = "") {
    const k = pbkdf2(utf8(passphrase), entropy, 4096, 96);
    k[0] &= 0xf8; k[31] &= 0x1f; k[31] |= 0x40;
    return { kL: k.slice(0, 32), kR: k.slice(32, 64), cc: k.slice(64, 96) };
  }
  function cardanoChild({ kL, kR, cc }, index) {
    const i = ser32le(index >>> 0);
    let Z, C;
    if (index >= 0x80000000) {
      Z = hmac512(cc, u8([0x00], kL, kR, i));
      C = hmac512(cc, u8([0x01], kL, kR, i));
    } else {
      const A = edScalarBase(leToBig(kL));
      Z = hmac512(cc, u8([0x02], A, i));
      C = hmac512(cc, u8([0x03], A, i));
    }
    const nkL = bigToLe(leToBig(Z.slice(0, 28)) * 8n + leToBig(kL), 32);
    const nkR = bigToLe((leToBig(Z.slice(32)) + leToBig(kR)) & ((1n << 256n) - 1n), 32);
    return { kL: nkL, kR: nkR, cc: C.slice(32) };
  }
  function cardanoPath(root, path) {
    let n = root;
    for (const part of path.split("/").slice(1)) n = cardanoChild(n, part.endsWith("'") ? (Number(part.slice(0, -1)) + 0x80000000) >>> 0 : Number(part));
    return n;
  }
  const cardanoKeyHash = (node) => blake2b(edScalarBase(leToBig(node.kL)), 28);
  const cardanoStakeAddress = (stakeHash, script = false) => bech32Bytes("stake", u8([script ? 0xf1 : 0xe1], stakeHash));
  /** For account i: its stake address (covers every address of that account) and its first receive address. */
  function cardanoAccount(root, i) {
    const acct = cardanoPath(root, `m/1852'/1815'/${i}'`);
    const pay = cardanoKeyHash(cardanoPath(acct, "m/0/0")), stake = cardanoKeyHash(cardanoPath(acct, "m/2/0"));
    return { stakeAddress: cardanoStakeAddress(stake), firstAddress: bech32Bytes("addr", u8([0x01], pay, stake)) };
  }

  // ---------- TON wallets ----------
  // Wallet contract code (hash and depth of its root cell) per version, and the default wallet id.
  const TON_WALLETS = {
    v3r2: { label: "v3R2", code: "84dafa449f98a6987789ba232358072bc0f76dc4524002a5d0918b9a75d2d599", depth: 0 },
    v4r2: { label: "v4R2", code: "feb5ff6820e2ff0d9483e7e0d62c817d846789fb4ae580c878866d959dabd5c0", depth: 7 },
    v5r1: { label: "W5", code: "20834b7b72b112147e1b2fb457b84e74d1a30f04f737d4f62a668e9552d2b72f", depth: 6 },
  };
  const TON_SUBWALLET = 698983191, TON_W5_ID = 2147483409; // mainnet defaults
  function bitsToCell(bits) {
    const full = bits.length % 8 ? [...bits, 1, ...Array(7 - (bits.length % 8)).fill(0)] : bits;
    const bytes = new Uint8Array(full.length / 8);
    full.forEach((b, i) => { if (b) bytes[i >> 3] |= 0x80 >> (i & 7); });
    return { d2: Math.floor(bits.length / 8) + Math.ceil(bits.length / 8), bytes };
  }
  const uintBits = (n, len) => Array.from({ length: len }, (_, i) => Number((BigInt(n) >> BigInt(len - 1 - i)) & 1n));
  const bytesBits = (b) => [...b].flatMap((x) => uintBits(x, 8));
  function tonWalletHash(version, pub) {
    const w = TON_WALLETS[version];
    let bits;
    if (version === "v3r2") bits = [...uintBits(0, 32), ...uintBits(TON_SUBWALLET, 32), ...bytesBits(pub)];
    else if (version === "v4r2") bits = [...uintBits(0, 32), ...uintBits(TON_SUBWALLET, 32), ...bytesBits(pub), 0];
    else bits = [1, ...uintBits(0, 32), ...uintBits(TON_W5_ID, 32), ...bytesBits(pub), 0];
    const data = bitsToCell(bits);
    const dataHash = sha256(u8([0, data.d2], data.bytes));
    // StateInit: no split_depth, no special, code ^Cell, data ^Cell, no library = bits 00110.
    return sha256(u8([2, 1, 0x34], [w.depth >> 8, w.depth & 255], [0, 0], fromHex(w.code), dataHash));
  }
  function crc16(bytes) {
    let crc = 0;
    for (const b of bytes) {
      crc ^= b << 8;
      for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
    return crc;
  }
  const b64url = (bytes) => (typeof btoa === "function" ? btoa(String.fromCharCode(...bytes)) : Buffer.from(bytes).toString("base64")).replace(/\+/g, "-").replace(/\//g, "_");
  const fromB64 = (s) => {
    const t = s.replace(/-/g, "+").replace(/_/g, "/");
    if (typeof atob === "function") return Uint8Array.from(atob(t), (c) => c.charCodeAt(0));
    return Uint8Array.from(Buffer.from(t, "base64"));
  };
  /** User-friendly TON address: non-bounceable "UQ…" (wallets) or bounceable "EQ…" (contracts). */
  function tonFriendly(workchain, hash, bounceable = false) {
    const body = u8([bounceable ? 0x11 : 0x51, workchain & 255], hash);
    const c = crc16(body);
    return b64url(u8(body, [c >> 8, c & 255]));
  }
  /** Any TON address form → { workchain, hash } or null. */
  function tonParse(s) {
    s = String(s).trim();
    let m = s.match(/^(-1|0):([0-9a-fA-F]{64})$/);
    if (m) return { workchain: Number(m[1]), hash: fromHex(m[2]) };
    if (!/^[A-Za-z0-9_\-+/]{48}$/.test(s)) return null;
    let b;
    try { b = fromB64(s); } catch { return null; }
    if (b.length !== 36 || (b[0] !== 0x11 && b[0] !== 0x51) || (b[1] !== 0 && b[1] !== 255)) return null;
    const c = crc16(b.slice(0, 34));
    if (b[34] !== c >> 8 || b[35] !== (c & 255)) return null;
    return { workchain: b[1] === 255 ? -1 : 0, hash: b.slice(2, 34) };
  }
  const tonRaw = (s) => { const p = tonParse(s); return p ? `${p.workchain}:${hex(p.hash)}` : null; };

  // TON's own 24-word phrases (Tonkeeper, Tonhub, MyTonWallet): same words as BIP-39, different maths.
  let enWords = null;
  const wordIndex = (w) => {
    if (!enWords) enWords = ethers.wordlists && ethers.wordlists.en ? ethers.wordlists.en : ethers.LangEn.wordlist();
    return enWords.getWordIndex(w);
  };
  function tonEntropy(phrase) { return hmac512(utf8(phrase), new Uint8Array(0)); }
  function isTonMnemonic(phrase) {
    const words = String(phrase).trim().toLowerCase().split(/\s+/);
    if (words.length !== 24 || !words.every((w) => wordIndex(w) >= 0)) return false;
    return pbkdf2(tonEntropy(words.join(" ")), utf8("TON seed version"), Math.floor(100000 / 256), 64)[0] === 0;
  }
  function tonKeyFromMnemonic(phrase) {
    const words = phrase.trim().toLowerCase().split(/\s+/).join(" ");
    return pbkdf2(tonEntropy(words), utf8("TON default seed"), 100000, 64).slice(0, 32);
  }

  // ---------- XRP family seeds ("s…") ----------
  const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  function xrpScalar(bytes, discrim) {
    for (let i = 0; i <= 0xffffffff; i++) {
      const parts = [bytes];
      if (discrim !== undefined) parts.push(uintToBytes(discrim));
      parts.push(uintToBytes(i));
      const k = toBig(sha512(u8(...parts)).slice(0, 32));
      if (k > 0n && k < SECP_N) return k;
    }
    throw new Error("no key");
  }
  const uintToBytes = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const pad32 = (k) => ethers.zeroPadValue(ethers.toBeHex(k), 32);
  function xrpFromSeed(s) {
    const p = b58checkDecode(s, XRP58);
    if (!p) return null;
    if (p.length === 19 && p[0] === 0x01 && p[1] === 0xe1 && p[2] === 0x4b) {
      const pub = ed25519PublicKey(sha512(p.slice(3)).slice(0, 32));
      return { address: xrpAddress(u8([0xed], pub)), type: "ed25519" };
    }
    if (p.length === 17 && p[0] === 0x21) {
      const root = xrpScalar(p.slice(1));
      const rootPub = getBytes(SigningKey.computePublicKey(pad32(root), true));
      const acct = (xrpScalar(rootPub, 0) + root) % SECP_N;
      return { address: xrpAddress(getBytes(SigningKey.computePublicKey(pad32(acct), true))), type: "secp256k1" };
    }
    return null;
  }

  // ---------- address validation ----------
  const one = (chain, address, note) => [note ? { chain, address, note } : { chain, address }];
  /**
   * Which network(s) an address belongs to: [{ chain, address (normalized), note? }], empty
   * when it's nothing we know. "0x" + 64 hex is both a Sui and an Aptos address.
   * Cardano base addresses become their stake address, which covers the whole wallet.
   */
  function detectAddresses(input) {
    let s = String(input || "").trim();
    if (!s || s.length > 130) return [];
    const lower = s.toLowerCase();
    if (/^bitcoincash:/i.test(s) || /^[qp][02-9ac-hj-np-z]{41}$/.test(lower)) {
      const d = cashDecode(s);
      return d ? one("bitcoin-cash", d.address) : [];
    }
    if (/^(addr1|stake1)/.test(lower)) {
      const d = bech32ToBytes(s, 130);
      if (!d) return [];
      const b = d.bytes, type = b[0] >> 4;
      if ((b[0] & 15) !== 1) return []; // mainnet only
      if (d.hrp === "stake" && (type === 14 || type === 15) && b.length === 29) return one("cardano", d.str);
      if (d.hrp !== "addr") return [];
      if (type <= 3 && b.length === 57) return one("cardano", cardanoStakeAddress(b.slice(29), type >= 2), "whole wallet (stake key)");
      if ((type === 6 || type === 7) && b.length === 29) return one("cardano", d.str);
      return [];
    }
    if (/^(bc|ltc)1/.test(lower)) {
      const d = segwitDecode(s);
      if (!d) return [];
      if (d.hrp === "bc" && (d.version === 0 || d.version === 1)) return one("bitcoin", d.address);
      if (d.hrp === "ltc" && d.version === 0) return one("litecoin", d.address);
      return [];
    }
    if (/^cosmos1/.test(lower)) {
      const d = bech32ToBytes(s);
      return d && d.hrp === "cosmos" && d.bytes.length === 20 ? one("cosmos", d.str) : [];
    }
    if (/^0x[0-9a-fA-F]{64}$/.test(s)) return [{ chain: "sui", address: lower }, { chain: "aptos", address: lower }];
    if (/^0x[0-9a-fA-F]{1,63}$/.test(s) && !/^0x[0-9a-fA-F]{40}$/.test(s)) return one("aptos", "0x" + lower.slice(2).padStart(64, "0"));
    const t = tonParse(s);
    if (t) return one("ton", tonFriendly(t.workchain, t.hash, false));
    if (!B58_RE.test(s) && !/^r[1-9A-HJ-NP-Za-km-z]+$/.test(s)) return [];
    if (s.length >= 25 && s.length <= 35) {
      const p = b58checkDecode(s);
      if (p && p.length === 21) {
        const v = p[0];
        if (v === 0x41 && s[0] === "T") return one("tron", s);
        for (const chain of ["bitcoin", "litecoin", "dogecoin"]) {
          const n = UTXO[chain];
          // 0x05 "3…" addresses are Bitcoin; Litecoin's old P2SH format uses the same byte.
          if (v === n.p2pkh || v === n.p2sh[0]) return one(chain, s);
        }
      }
      if (s[0] === "r") {
        const x = b58checkDecode(s, XRP58);
        if (x && x.length === 21 && x[0] === 0) return one("xrp", s);
      }
    }
    if (s.length >= 32 && s.length <= 44 && B58_RE.test(s)) {
      const raw = b58decode(s);
      if (raw && raw.length === 32) return one("solana", s);
    }
    return [];
  }
  const detectAddress = (s) => detectAddresses(s)[0] || null;
  /** Normalized address if it is valid on that network, else null. */
  function validateAddress(chain, s) {
    const d = detectAddresses(s).find((x) => x.chain === chain);
    if (d) return d.address;
    if (chain === "litecoin") { // Litecoin also accepts old-style "3…" P2SH addresses.
      const p = b58checkDecode(String(s).trim());
      if (p && p.length === 21 && p[0] === 0x05) return String(s).trim();
    }
    return null;
  }
  /** 20-byte hex (no 0x41) of a Tron address, for contract calls. */
  function tronHex(addr) {
    const p = b58checkDecode(addr);
    if (!p || p.length !== 21 || p[0] !== 0x41) throw new Error("not a Tron address");
    return hex(p.slice(1));
  }

  // ---------- private keys ----------
  const wantChain = (chains, c) => !chains || chains.includes(c);
  const SECP_CHAINS = ["bitcoin", "litecoin", "dogecoin", "bitcoin-cash", "tron", "xrp", "cosmos"];

  /** Addresses for a raw 32-byte secp256k1 key on every selected secp256k1 network. */
  function fromSecpKey(hexKey, { chains, label = "Private key", allTypes = true } = {}) {
    const sk = new SigningKey(hexKey.startsWith("0x") ? hexKey : "0x" + hexKey);
    const out = [];
    for (const chain of Object.keys(UTXO)) {
      if (!wantChain(chains, chain)) continue;
      for (const t of TYPES[chain]) out.push({ chain, address: utxoAddress(chain, t.id, sk.compressedPublicKey), source: `${label} · ${t.label}` });
      // Very old wallets used uncompressed keys: legacy address only.
      if (allTypes) out.push({ chain, address: utxoAddress(chain, "p2pkh", sk.publicKey), source: `${label} · ${UTXO[chain].cashaddr ? "CashAddr" : "Legacy"} (uncompressed)` });
    }
    if (wantChain(chains, "tron")) out.push({ chain: "tron", address: tronAddress(sk.publicKey), source: label });
    if (wantChain(chains, "xrp")) out.push({ chain: "xrp", address: xrpAddress(getBytes(sk.compressedPublicKey)), source: label });
    if (wantChain(chains, "cosmos")) out.push({ chain: "cosmos", address: cosmosAddress(getBytes(sk.compressedPublicKey)), source: label });
    return out;
  }
  /** The same 32 bytes read as an ed25519 key, as Aptos (Petra) and older Sui wallets export them. */
  function fromEdKey(seed, { chains, label }) {
    const pub = ed25519PublicKey(seed), out = [];
    if (wantChain(chains, "aptos")) out.push({ chain: "aptos", address: aptosAddress(pub), source: `${label} (as an Aptos key)` });
    if (wantChain(chains, "sui")) out.push({ chain: "sui", address: suiAddress(pub), source: `${label} (as a Sui key)` });
    return out;
  }

  /** WIF key (Bitcoin / Litecoin / Dogecoin): { chain, hex, compressed } or null. */
  function decodeWif(s) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{51,52}$/.test(s)) return null;
    const p = b58checkDecode(s);
    if (!p || (p.length !== 33 && !(p.length === 34 && p[33] === 1))) return null;
    const chain = ["bitcoin", "litecoin", "dogecoin"].find((c) => UTXO[c].wif === p[0]);
    if (!chain) return null;
    return { chain, hex: hexlify(p.slice(1, 33)), compressed: p.length === 34 };
  }
  function fromWif(w, { chains, label = "WIF key" } = {}) {
    const sk = new SigningKey(w.hex);
    // A Bitcoin WIF key also holds any Bitcoin Cash that forked from it.
    const nets = [w.chain, ...(w.chain === "bitcoin" ? ["bitcoin-cash"] : [])].filter((c) => wantChain(chains, c));
    const out = [];
    for (const chain of nets) {
      if (!w.compressed) { out.push({ chain, address: utxoAddress(chain, "p2pkh", sk.publicKey), source: `${label} · uncompressed` }); continue; }
      for (const t of TYPES[chain]) out.push({ chain, address: utxoAddress(chain, t.id, sk.compressedPublicKey), source: `${label} · ${t.label}` });
    }
    return out;
  }

  /** 64-byte Solana keypair (seed + public key) → address, after checking the halves match. */
  function solanaFromKeypair(bytes) {
    if (bytes.length !== 64) return null;
    const addr = solanaAddress(bytes.slice(0, 32));
    return addr === b58encode(bytes.slice(32)) ? addr : null;
  }
  // Solana keypair written as base58 (Phantom, Solflare export), as 128 hex characters, or as a JSON array (solana-keygen).
  function decodeSolanaKey(s) {
    s = String(s).trim();
    if (/^\[[\d\s,]+\]$/.test(s)) {
      const nums = JSON.parse(s);
      if (nums.length === 64 && nums.every((n) => Number.isInteger(n) && n >= 0 && n < 256)) return solanaFromKeypair(Uint8Array.from(nums));
      return null;
    }
    if (/^(0x)?[0-9a-fA-F]{128}$/.test(s)) return solanaFromKeypair(fromHex(s));
    if (/^[1-9A-HJ-NP-Za-km-z]{85,90}$/.test(s)) { const b = b58decode(s); return b ? solanaFromKeypair(b) : null; }
    return null;
  }

  /**
   * One private key in any supported format → addresses.
   * @returns {{ wallets, kind } | null}  null when it isn't a key we know.
   */
  function fromPrivateKey(s, { chains, label = "Private key" } = {}) {
    s = String(s).trim();
    if (/^(0x)?[0-9a-fA-F]{64}$/.test(s)) {
      const k = BigInt("0x" + s.replace(/^0x/, ""));
      if (k === 0n) return null;
      const wallets = k < SECP_N ? fromSecpKey(s, { chains, label }) : [];
      return { kind: "hex", wallets: [...wallets, ...fromEdKey(fromHex(s), { chains, label })] };
    }
    let m = s.match(/^ed25519-priv-(0x[0-9a-fA-F]{64})$/); // Aptos AIP-80
    if (m) {
      const pub = ed25519PublicKey(fromHex(m[1]));
      return { kind: "aptos", wallets: wantChain(chains, "aptos") ? [{ chain: "aptos", address: aptosAddress(pub), source: `${label} (Aptos)` }] : [] };
    }
    if (/^suiprivkey1/i.test(s)) {
      const d = bech32ToBytes(s);
      if (!d || d.hrp !== "suiprivkey" || d.bytes.length !== 33) return null;
      const flag = d.bytes[0], key = d.bytes.slice(1);
      let address;
      if (flag === 0) address = suiAddress(ed25519PublicKey(key), 0);
      else if (flag === 1) address = suiAddress(getBytes(SigningKey.computePublicKey(hexlify(key), true)), 1);
      else return null; // secp256r1 keys: not supported
      return { kind: "sui", wallets: wantChain(chains, "sui") ? [{ chain: "sui", address, source: `${label} (Sui)` }] : [] };
    }
    if (/^s[1-9A-HJ-NP-Za-km-z]{25,34}$/.test(s)) {
      const x = xrpFromSeed(s);
      if (x) return { kind: "xrp", wallets: wantChain(chains, "xrp") ? [{ chain: "xrp", address: x.address, source: `${label} (XRP secret, ${x.type})` }] : [] };
    }
    const w = decodeWif(s);
    if (w) return { kind: "wif", wallets: fromWif(w, { chains, label: `${label} (${NAMES[w.chain]} WIF)` }) };
    const sol = decodeSolanaKey(s);
    if (sol) return { kind: "solana", wallets: wantChain(chains, "solana") ? [{ chain: "solana", address: sol, source: `${label} (Solana keypair)` }] : [] };
    return null;
  }

  // ---------- seed phrases ----------
  // {c} = 0 for receive addresses, 1 for change; {i} = account or address number.
  const utxoPaths = (chain, coin) => TYPES[chain].map((t) => ({ type: t.id, label: t.label, template: `m/${t.purpose}'/${coin}'/0'/{c}/{i}`, std: true }));
  const PATHS = {
    bitcoin: utxoPaths("bitcoin", 0),
    litecoin: utxoPaths("litecoin", 2),
    dogecoin: utxoPaths("dogecoin", 3),
    "bitcoin-cash": [
      { type: "p2pkh", label: "Bitcoin Cash wallets", template: "m/44'/145'/0'/{c}/{i}", std: true },
      { type: "p2pkh", label: "Bitcoin path (coins from before the 2017 split)", template: "m/44'/0'/0'/{c}/{i}" },
    ],
    solana: [
      { label: "Phantom, Solflare, Backpack, Trust", template: "m/44'/501'/{i}'/0'", std: true },
      { label: "Older Solflare / Sollet", template: "m/44'/501'/{i}'" },
      { label: "Solana CLI (root key)", template: "m/44'/501'", once: true },
      { label: "Solana CLI (no path)", template: "seed", once: true },
    ],
    tron: [
      { label: "TronLink, Trust, most wallets", template: "m/44'/195'/0'/0/{i}", std: true },
      { label: "Ledger Live", template: "m/44'/195'/{i}'/0/0" },
    ],
    xrp: [
      { label: "Xaman, Trust, most wallets", template: "m/44'/144'/0'/0/{i}", std: true },
      { label: "Ledger Live", template: "m/44'/144'/{i}'/0/0" },
    ],
    cosmos: [{ label: "Keplr, Leap, Cosmostation, Ledger", template: "m/44'/118'/0'/0/{i}", std: true }],
    aptos: [{ label: "Petra, Pontem", template: "m/44'/637'/{i}'/0'/0'", std: true }],
    sui: [{ label: "Slush (Sui Wallet), Suiet, Phantom", template: "m/44'/784'/{i}'/0'/0'", std: true }],
    ton: [
      { label: "Trust Wallet and others (v4R2, W5)", template: "m/44'/607'/{i}'", std: true, versions: ["v4r2", "v5r1"] },
      { label: "Same path, older v3R2 wallets", template: "m/44'/607'/{i}'", versions: ["v3r2"] },
      { label: "Ledger (v4R2)", template: "m/44'/607'/0'/0'/{i}'/0'", versions: ["v4r2"] },
      { label: "Tonkeeper / Tonhub / MyTonWallet 24-word phrases (W5, v4R2, v3R2)", template: "ton", std: true, info: true },
    ],
    cardano: [{ label: "Yoroi, Eternl, Lace, Daedalus (each account checked as a whole)", template: "m/1852'/1815'/{i}'", std: true }],
  };
  const ED_CHAINS = new Set(["solana", "aptos", "sui", "ton"]);

  /** TON wallets of every version for one ed25519 key. */
  function tonWallets(seed32, versions, label) {
    const pub = ed25519PublicKey(seed32);
    return versions.map((v) => ({ chain: "ton", address: tonFriendly(0, tonWalletHash(v, pub)), source: `${label} · ${TON_WALLETS[v].label}` }));
  }

  /**
   * Addresses from a seed phrase.
   * @param opts  { passphrase, chains, accounts = 1, allPaths = false, change = false, label }
   *              accounts: address index 0..N-1 on Bitcoin-style networks, account 0..N-1 elsewhere.
   *              change:   also check change addresses (Bitcoin-style networks).
   * A TON 24-word phrase (not valid BIP-39) gives TON wallets only.
   */
  function deriveFromPhrase(phrase, { passphrase = "", chains, accounts = 1, allPaths = false, change = false, label = "Seed phrase" } = {}) {
    const words = String(phrase).trim().toLowerCase().split(/\s+/).join(" ");
    const out = [];
    const push = (w) => { if (!out.some((x) => x.chain === w.chain && x.address === w.address)) out.push(w); };
    if (wantChain(chains, "ton") && isTonMnemonic(words)) {
      for (const w of tonWallets(tonKeyFromMnemonic(words), ["v5r1", "v4r2", "v3r2"], `${label} · TON phrase`)) push(w);
    }
    if (!Mnemonic.isValidMnemonic(words)) {
      if (!out.length) throw new Error("not a valid seed phrase");
      return out;
    }
    const mn = Mnemonic.fromPhrase(words, passphrase);
    const seed = getBytes(mn.computeSeed());
    const root = HDNodeWallet.fromSeed(seed);
    const nodes = new Map();
    const nodeAt = (path) => {
      const i = path.lastIndexOf("/");
      const parentPath = path.slice(0, i);
      let parent = nodes.get(parentPath);
      if (!parent) nodes.set(parentPath, (parent = root.derivePath(parentPath)));
      const part = path.slice(i + 1);
      return parent.deriveChild(part.endsWith("'") ? (Number(part.slice(0, -1)) + 0x80000000) >>> 0 : Number(part));
    };
    let cardano = null;
    for (const chain of CHAINS) {
      if (!wantChain(chains, chain)) continue;
      for (const p of PATHS[chain]) {
        if ((!p.std && !allPaths) || p.info) continue;
        const branches = UTXO[chain] && change ? [0, 1] : [0];
        for (const c of branches) {
          for (let i = 0; i < (p.once ? 1 : accounts); i++) {
            const path = p.template.replace("{c}", String(c)).replace("{i}", String(i));
            const where = path === "seed" ? "no derivation path" : path;
            const src = `${label} · ${UTXO[chain] ? p.label + " · " : ""}${where}${c ? " (change)" : ""}`;
            if (chain === "cardano") {
              if (!cardano) cardano = cardanoRoot(mn.entropy ? getBytes(mn.entropy) : getBytes(Mnemonic.phraseToEntropy(words)), passphrase);
              push({ chain, address: cardanoAccount(cardano, i).stakeAddress, source: `${label} · account ${i} (whole wallet) · ${path}` });
              continue;
            }
            if (chain === "ton") { for (const w of tonWallets(slip10(seed, path), p.versions, `${label} · ${path}`)) push(w); continue; }
            if (ED_CHAINS.has(chain)) {
              const key = path === "seed" ? seed.slice(0, 32) : slip10(seed, path);
              const address = chain === "solana" ? solanaAddress(key) : chain === "aptos" ? aptosAddress(ed25519PublicKey(key)) : suiAddress(ed25519PublicKey(key));
              push({ chain, address, source: src });
              continue;
            }
            const node = nodeAt(path), pub = getBytes(node.publicKey);
            const address = chain === "tron" ? tronAddress(node.publicKey)
              : chain === "xrp" ? xrpAddress(pub)
              : chain === "cosmos" ? cosmosAddress(pub)
              : utxoAddress(chain, p.type, node.publicKey);
            push({ chain, address, source: src });
          }
        }
      }
    }
    return out;
  }
  /** Is this a phrase we can use: BIP-39, or a TON 24-word phrase? */
  const isUsablePhrase = (phrase) => {
    const w = String(phrase).trim().toLowerCase().split(/\s+/).join(" ");
    return Mnemonic.isValidMnemonic(w) || isTonMnemonic(w);
  };

  // ---------- files ----------
  const PHRASE_LENGTHS = new Set([12, 15, 18, 21, 24]);
  function phraseFrom(cell) {
    const words = cell.toLowerCase().replace(/^\d+[.)]\s*/, "").split(/\s+/).filter(Boolean);
    if (!PHRASE_LENGTHS.has(words.length) || !words.every((w) => /^[a-z]+$/.test(w))) return null;
    const phrase = words.join(" ");
    return isUsablePhrase(phrase) ? phrase : null;
  }
  function splitCells(line) {
    const cells = [];
    let cur = "", q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === "," || ch === "\t" || ch === ";" || ch === "|") { cells.push(cur); cur = ""; }
      else cur += ch;
    }
    cells.push(cur);
    return cells.map((c) => c.trim());
  }
  const JSON_KEYPAIR_RE = /\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*\]/g;
  const ADDRESS_HEADER = /addr|wallet|account|public|owner|recipient/i;
  const SECRET_HEADER = /key|priv|secret|seed|mnemonic|phrase/i;

  /**
   * Finds keys, addresses and seed phrases for the selected networks in one file.
   * "0x" + 64 hex is read as a private key, unless its column header says it is an address
   * (then it is checked as a Sui and an Aptos address).
   * @param opts  { chains, accounts, allPaths, change } (seed phrase options, as in deriveFromPhrase)
   * @returns {{ name, wallets: {chain, address, source}[], counts }}
   */
  function parseFile(name, text, opts = {}) {
    const counts = { keys: 0, addresses: 0, phrases: 0, invalid: 0, evm: 0, otherChains: 0 };
    const label = name.length > 34 ? `${name.slice(0, 18)}…${name.slice(-12)}` : name;
    const wallets = [], seen = new Set();
    const add = (list) => {
      for (const w of list) {
        const k = `${w.chain}:${w.address}`;
        if (!seen.has(k)) { seen.add(k); wallets.push(w); }
      }
    };
    const chains = opts.chains;

    // solana-keygen id.json and similar: one or more [n, n, …] arrays of 64 numbers.
    for (const m of text.matchAll(JSON_KEYPAIR_RE)) {
      const r = fromPrivateKey(m[0], { chains, label: `${label} · keypair` });
      if (r) { counts.keys++; add(r.wallets); } else counts.invalid++;
    }
    const plain = text.replace(JSON_KEYPAIR_RE, " ");

    let header = null;
    plain.replace(/^\uFEFF/, "").split(/\r?\n/).forEach((line, idx) => {
      if (!line.trim()) return;
      const where = `${label} · line ${idx + 1}`;
      const cells = splitCells(line);
      let found = false;
      cells.forEach((cell, col) => {
        const h = header ? header[col] || "" : "";
        const addressColumn = ADDRESS_HEADER.test(h) && !SECRET_HEADER.test(h);
        for (const tok of cell.split(/[\s"'`[\]{}()=<>]+/)) {
          if (tok.length < 25) continue;
          const t = tok.replace(/^(bitcoin|litecoin|dogecoin|solana|tron):/i, ""); // payment links
          if (/^0x[0-9a-fA-F]{40}$/.test(t)) { counts.evm++; found = true; continue; }
          if (!(addressColumn && /^0x[0-9a-fA-F]{64}$/.test(t))) {
            const key = fromPrivateKey(t, { chains, label: `${where} · private key` });
            if (key) { counts.keys++; add(key.wallets); found = true; continue; }
            if (/^(0x)?[0-9a-fA-F]+$/.test(t) && !/^0x[0-9a-fA-F]{64}$/.test(t)) continue; // other hex: tx hashes, EVM data…
          }
          const ds = detectAddresses(t);
          if (ds.length) {
            found = true;
            const keep = ds.filter((d) => wantChain(chains, d.chain));
            if (keep.length) { counts.addresses++; add(keep.map((d) => ({ chain: d.chain, address: d.address, source: `${where} · address${d.note ? ` (${d.note})` : ""}` }))); }
            else counts.otherChains++;
          }
        }
      });
      const candidates = new Set([line.trim(), ...cells]);
      for (const c of candidates) {
        const phrase = phraseFrom(c);
        if (!phrase) continue;
        add(deriveFromPhrase(phrase, { chains, accounts: opts.accounts || 1, allPaths: !!opts.allPaths, change: !!opts.change, label: `${where} · seed phrase` }));
        counts.phrases++;
        found = true;
        break;
      }
      if (!header && !found) header = cells.map((c) => c.toLowerCase());
    });
    return { name, wallets, counts };
  }

  return {
    CHAINS, NAMES, PATHS, TYPES,
    detectAddress, detectAddresses, validateAddress, tronHex, solanaAta, tonRaw, tonParse, tonFriendly,
    fromPrivateKey, deriveFromPhrase, parseFile, isTonMnemonic, isUsablePhrase,
    // exposed for tests
    _internal: {
      b58encode, b58decode, b58checkDecode, segwitDecode, segwitEncode, ed25519PublicKey, slip10, utxoAddress, tronAddress, isOnCurve,
      blake2b, sha3_256, keccak256Generic, cashEncode, cashDecode, xrpFromSeed, xrpAddress, cosmosAddress, suiAddress, aptosAddress,
      cardanoRoot, cardanoAccount, cardanoPath, cardanoKeyHash, tonWalletHash, tonKeyFromMnemonic, tonWallets, edScalarBase, XRP58,
    },
  };
});
