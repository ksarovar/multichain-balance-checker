"use strict";
// Resolve ENS names (e.g. vitalik.eth) to addresses on Ethereum, trying each RPC in turn.

const { ethers } = require("ethers");
const { loadChains } = require("./balances");

const isEnsName = (s) => /^[^\s/\\]+\.eth$/i.test(String(s).trim());

async function resolveOne(name, urls) {
  let lastErr;
  for (const url of urls) {
    const provider = new ethers.JsonRpcProvider(url, 1, { staticNetwork: ethers.Network.from(1) });
    try {
      const addr = await Promise.race([
        provider.resolveName(name),
        new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 8000)),
      ]);
      return addr; // null when the name has no address
    } catch (e) {
      lastErr = e;
    } finally {
      provider.destroy();
    }
  }
  throw lastErr || new Error("no Ethereum RPC");
}

/** @returns [{ name, address | null, error? }] */
async function resolveNames(names) {
  const eth = loadChains().find((c) => c.chainId === 1);
  return Promise.all(names.map(async (name) => {
    try {
      return { name, address: await resolveOne(name.trim().toLowerCase(), eth.rpcs) };
    } catch (e) {
      return { name, address: null, error: "couldn't resolve" };
    }
  }));
}

module.exports = { resolveNames, isEnsName };
