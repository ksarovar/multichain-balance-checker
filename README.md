# wallet-balance

Checks EVM wallets on **61 networks** at once: the native coin plus **~3,600 verified tokens**,
with **USD values**. Works from a web page or the command line.

A second page checks wallets on **12 other networks**: Bitcoin, Litecoin, Dogecoin, Bitcoin Cash,
Solana, Tron, XRP, Cosmos Hub, Aptos, Sui, TON and Cardano
(see [Other networks](#other-networks-bitcoin-solana-ton-xrp)).

Input can be public addresses, ENS names (`name.eth`), private keys, seed phrases,
keystore files, or CSV/TXT files containing any of those.

## Setup

```sh
npm install
```

## Web UI

```sh
npm run ui        # then open http://localhost:3000  (PORT=4000 npm run ui for another port)
```

- **Address**: addresses and ENS names, as many as you like.
- **Private key**: one or more keys, one per line (hidden field).
- **Seed phrase**: choose how many accounts and which derivation path: Standard (MetaMask,
  Trust…), Ledger Live, Legacy (MEW/MyCrypto), all three, or a custom path. Optional BIP-39 passphrase.
- **Files**: add many CSV, TXT or keystore JSON files. Keys (with or without `0x`), addresses
  and seed phrases are found in any column, so exports like `export-keys-ethereum-….csv`
  work as-is. One password is tried on every keystore. Duplicates are merged. Up to 500
  wallets per run, checked 25 at a time.

Options: pick networks (Popular / All / None), USD prices, transaction counts (shows
wallets that were used but are empty now). Results are sorted by value, each network links
to its block explorer, and you can hide balances under $1, show zero balances, retry any
networks that failed, and download CSV or JSON (addresses and balances only, never keys).

## Other networks: Bitcoin, Solana, TON, XRP…

Open **http://localhost:3000/other** (or use the switch at the top of either page). It has
the same inputs, results views, filters and CSV/JSON downloads as the EVM page.

| Network | Native coin | Tokens | Seed phrase paths checked |
| --- | --- | --- | --- |
| Bitcoin | BTC | – | Native SegWit `bc1q…`, Taproot `bc1p…`, Nested SegWit `3…`, Legacy `1…` |
| Litecoin | LTC | – | Native SegWit `ltc1…`, Nested SegWit `M…`, Legacy `L…` |
| Dogecoin | DOGE | – | Legacy `D…` |
| Bitcoin Cash | BCH | – | `m/44'/145'`, plus the Bitcoin path (coins from before the 2017 split) with “All known paths” |
| Solana | SOL | all SPL and Token-2022 tokens | Phantom / Solflare path, plus older and CLI paths with “All known paths” |
| Tron | TRX, plus staked TRX | all TRC-20 tokens | TronLink / Trust path, plus Ledger Live with “All known paths” |
| XRP Ledger | XRP | all issued tokens (trust lines) | Xaman / Trust path, plus Ledger Live with “All known paths” |
| Cosmos Hub | ATOM, plus staked, unbonding and rewards | other coins listed without a price | Keplr / Leap / Ledger path |
| Aptos | APT | all fungible assets | Petra path |
| Sui | SUI, plus staked SUI | all coins | Slush (Sui Wallet) / Suiet path |
| TON | TON | all jettons | Tonkeeper-style 24-word TON phrases (W5, v4R2, v3R2 wallets); BIP-39 phrases on the Trust path (v4R2, W5), plus v3R2 and Ledger with “All known paths” |
| Cardano | ADA, plus rewards | all native assets | Yoroi / Eternl / Lace / Daedalus (Icarus) accounts, each checked as a whole by its stake address |

- **Address**: paste any mix; the network is worked out from each address
  (`bitcoin:` payment links work too). EVM `0x…` addresses (40 hex) are skipped with a note.
  A `0x…` address with 64 hex characters can be Sui or Aptos: both are checked. TON addresses
  can be `UQ…`, `EQ…` or raw `0:…`. A Cardano `addr1…` address is checked through its stake
  address, so the whole wallet is covered.
- **Private key**: hex keys (64 characters) are checked on every network that could use them:
  Bitcoin, Litecoin, Dogecoin and Bitcoin Cash (every address type, including old uncompressed
  keys), Tron, XRP and Cosmos, and as an Aptos or Sui key. WIF keys on their own network (a
  Bitcoin WIF also on Bitcoin Cash). Solana keys: the base58 export from Phantom/Solflare, 128 hex
  characters, or a `solana-keygen` JSON array. XRP secrets (`s…`, secp256k1 or Ed25519), Sui keys
  (`suiprivkey1…`) and Aptos keys (`ed25519-priv-0x…`).
- **Seed phrase**: “Accounts” is how many addresses of each type are checked on
  Bitcoin-style networks (receive addresses, plus change addresses if ticked), and how many
  accounts elsewhere. Optional BIP-39 passphrase (also used for Cardano). TON's own 24-word
  phrases, which are not BIP-39, are recognised and give TON wallets only. “Which paths are
  checked” on the page lists every path.
- **Files**: CSV / TXT / JSON with any of the above in any column, including `solana-keygen`
  `id.json` files. A `0x…` value with 64 hex characters is read as a private key, unless its
  column header says it is an address (e.g. “wallet address”). Up to 1,000 addresses per run,
  checked 50 at a time.

Solana, Tron, Sui and XRP addresses often receive spam tokens with no market price: they are
hidden by default (**Hide tokens without a price**). On Bitcoin-style networks, results also
show how many transactions each address has had, so used-but-empty addresses are easy to spot;
the other networks show “used” or “never used” where the server can tell, and **Solana activity**
does the same for Solana.

Where balances come from (`nonevm.json`, with the same failover as the EVM side: a failing
server is skipped and the next one is used):

| Network | Servers |
| --- | --- |
| Bitcoin | mempool.space, blockstream.info |
| Litecoin | litecoinspace.org, BlockCypher |
| Dogecoin | BlockCypher, Dogechain |
| Bitcoin Cash | Haskoin (haskoin.com), Haskoin at blockchain.info (backup: may miss tiny amounts held next to CashTokens) |
| Solana | Solana's two public RPC servers (balances, tokens, activity); Pocket and PublicNode (balances only) |
| Tron | TronGrid, PublicNode (backup: only the well-known tokens listed in `nonevm.json`) |
| XRP Ledger | xrplcluster.com, Ripple's s1 and s2 servers |
| Cosmos Hub | PublicNode, Polkachu, cosmos.directory |
| Aptos | Aptos Labs and PublicNode (balances), Aptos Labs indexer (tokens; without it, only the tokens listed in `nonevm.json`) |
| Sui | Sui's GraphQL server (the only free public one: Sui's public JSON-RPC is deprecated) |
| TON | toncenter, tonapi (backup: checks one wallet at a time) |
| Cardano | Koios (the only free public API that needs no key) |

Solana's public servers allow only about 10 token lookups per 10 seconds, so a Solana wallet
that holds SOL takes about a second to scan fully. Wallets with no SOL are checked in bulk for
the well-known tokens listed in `nonevm.json` (USDC, USDT, JUP…), which finds tokens sent to
fresh wallets without using up the limit. TON servers allow about one request per second
without a key; toncenter checks 50 wallets per request, so this rarely matters.

Optional, for heavier use (environment variables only, never saved anywhere):

```sh
SOLANA_RPC=https://your-solana-rpc… npm run ui     # your own Solana RPC first (e.g. a free Helius key)
TRONGRID_API_KEY=… npm run ui                      # a free TronGrid key raises its rate limit
TONCENTER_API_KEY=… npm run ui                     # likewise for toncenter (TONAPI_KEY for tonapi)
KOIOS_API_KEY=… npm run ui                         # likewise for Koios (Cardano)
```

Check the servers any time with `npm run check-other`.

## Command line

```sh
node balance.js vitalik.eth 0xAnother…            # addresses / ENS names
node balance.js --key                             # prompts (hidden) for one or more keys
node balance.js --phrase --accounts 5 --path all  # prompts for a seed phrase
node balance.js --file keys.csv --file wallet.json
```

| Option | What it does |
| --- | --- |
| `--chains eth,base,56` / `--chains popular` | Only these networks |
| `--activity` | Show transaction counts |
| `--min-usd 1` | Hide assets worth less than $1 |
| `--no-prices` | Skip USD prices |
| `--all` | Also list zero balances |
| `--json` | JSON output |
| `--accounts N`, `--path standard\|ledger\|legacy\|all\|<custom>` | Seed phrase derivation |
| `--bip39-pass` | Also prompt for a BIP-39 passphrase |

## Reliability: backup RPC servers

Every network has **2 to 6 public RPC servers from different providers** (`chains.json`).

- A request goes to a healthy server. If it errors or times out, the next server is tried
  at once; if it is just slow, a backup request starts after 1.5 s and the first answer wins.
- A server that fails is skipped for 1 minute (5 minutes if it says "rate limited").
- Requests are spread over a network's servers, and capped per provider across networks,
  to stay under free-tier rate limits.
- Networks are independent: if one network's servers are all down, that network shows
  an error (with a "Retry" button in the UI) and every other network still works.

Check server health any time:

```sh
npm run check-rpcs
```

## How balances are read

Balances are read with [Multicall3](https://www.multicall3.com) (one call checks hundreds of
balances), so 26 wallets × 61 networks takes about 20 s. USD prices come from DefiLlama's
free price API; only CoinGecko coin ids (and, on the other networks, token contract or coin
type ids) are sent to it, never wallet addresses.

## Security

- Private keys, seed phrases and passwords are only used on your computer (in the browser
  tab for the UI) to work out addresses. Only **public addresses** are sent to RPC servers.
- The CLI never takes secrets as arguments (they would end up in shell history); it prompts
  with hidden input, or reads them from stdin when piped.
- The UI server listens on `127.0.0.1` only and refuses requests for other host names.
- RPC servers that are known to track users are not used. The public servers you query can
  still see which addresses you looked up.

## Updating the network and token lists

- `chains.json`: networks and their RPC servers. Add a server to a network's `rpcs` list,
  or add a network (it needs `name`, `chainId`, `symbol`, `rpcs`, and ideally `multicall`,
  `explorer`, `coingeckoNative`). Extra tokens can go in a network's `tokens` list:
  `[{ "symbol": "XYZ", "address": "0x…", "decimals": 18 }]`.
- `nonevm.json`: the other networks (Bitcoin, Solana, TON…) and their servers. Each network
  has a `kind` (`utxo`, `bch`, `solana`, `tron`, `xrpl`, `cosmos`, `aptos`, `sui`, `ton`,
  `cardano`) and each server a `type` (`esplora`, `blockcypher`, `dogechain`, `haskoin`,
  `trongrid`, `tronnode`, `xrpl`, `cosmos-rest`, `aptos`, `aptos-indexer`, `sui-graphql`,
  `toncenter`, `tonapi`, `koios`); Solana uses `"type": "solana"` with `"tokens": false` for
  servers that can't list tokens and `"history": true` for those with transaction history.
  A network's `tokens` give names and decimals, and are what gets checked when a full token
  list can't be had: Solana wallets with no SOL, Tron's and Aptos's backups. Token `address`
  formats: Solana mint, Tron contract, XRP `currency.issuer` (40-hex currency), Aptos asset
  type, Sui coin type, TON jetton master (`EQ…`).
- `data/tokens.json`: the token list, built from the Uniswap, Superchain and PancakeSwap
  token lists plus CoinGecko's top coins, ranked by market cap and checked on-chain.
  Rebuild it with `npm run tokens` (downloads are cached in `./.cache`).
