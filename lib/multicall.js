"use strict";
// Batch many read-only calls into one eth_call through Multicall3.

const { ethers } = require("ethers");

const MC = new ethers.Interface([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)",
  "function getEthBalance(address addr) view returns (uint256 balance)",
]);
const ERC20 = new ethers.Interface([
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
]);

const CHUNK = 250; // sub-calls per eth_call (some public RPCs refuse much bigger ones)

/**
 * @param rpc        ChainRpc from lib/rpc.js
 * @param mcAddress  Multicall3 address on this chain
 * @param calls      [{ target, data }]
 * @returns          [{ success, data }] in the same order (success=false for calls that failed)
 */
async function multicall(rpc, mcAddress, calls) {
  const chunks = [];
  for (let i = 0; i < calls.length; i += CHUNK) chunks.push(calls.slice(i, i + CHUNK));
  let lastErr = null;
  const parts = await Promise.all(chunks.map((c) => runChunk(rpc, mcAddress, c).catch((e) => {
    // Keep the other chunks' results; mark this chunk's calls as failed.
    lastErr = e;
    return c.map(() => ({ success: false, failed: true }));
  })));
  if (lastErr && parts.every((p) => p[0] && p[0].failed)) throw lastErr; // nothing worked at all
  return parts.flat();
}

async function runChunk(rpc, mcAddress, calls) {
  const data = MC.encodeFunctionData("aggregate3", [calls.map((c) => [c.target, true, c.data])]);
  let decoded;
  try {
    await rpc.request("eth_call", [{ to: mcAddress, data }, "latest"], (res) => {
      try {
        decoded = MC.decodeFunctionResult("aggregate3", res)[0];
        return decoded.length === calls.length;
      } catch {
        return false;
      }
    });
  } catch (e) {
    // Some RPCs reject big calls (gas or size caps): split in half and retry.
    // Not when every server was simply unreachable: splitting wouldn't help then.
    if (calls.length > 25 && !e.transportOnly) {
      const mid = Math.ceil(calls.length / 2);
      const [a, b] = await Promise.all([runChunk(rpc, mcAddress, calls.slice(0, mid)), runChunk(rpc, mcAddress, calls.slice(mid))]);
      return [...a, ...b];
    }
    throw e;
  }
  return decoded.map((r) => ({ success: r.success && r.returnData !== "0x", data: r.returnData }));
}

module.exports = { multicall, MC, ERC20 };
