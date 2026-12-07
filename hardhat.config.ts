import type { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-viem";

// FORK=0 runs without forking Elysium (most tests need the fork).
const fork = process.env.FORK !== "0";
const rpc = process.env.ELYSIUM_RPC_URL || "https://rpc.elysium.kinetiq.xyz";
// Local forks read the RPC through scripts/fork-proxy.cjs, which answers storage reads of accounts that don't
// exist on chain (contracts the tests create) without a round trip. FORK_PROXY=0 talks to the RPC directly.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const forkUrl = fork && process.env.FORK_PROXY !== "0" ? require("./scripts/fork-proxy.cjs").startForkProxy(rpc, 30000 + (process.pid % 20000)) : rpc;

// No private keys live in this config. scripts/deploy.ts builds its own signer at runtime from an
// encrypted keystore, an external signer (Frame / hardware wallet) or a key injected through the environment.
const config: HardhatUserConfig = {
  solidity: { compilers: [{ version: "0.8.26", settings: { optimizer: { enabled: true, runs: 800 }, viaIR: true, evmVersion: "cancun" } }] },
  paths: { sources: "./contracts" },
  networks: {
    hardhat: {
      chainId: 99901,
      // Elysium's block gas limit is 2^50; transactions are still capped at 2^24 gas (EIP-7825), as on EDR.
      blockGasLimit: 1_000_000_000,
      chains: { 99901: { hardforkHistory: { cancun: 0 } } },
      // Pinned so runs are reproducible; FORK_BLOCK=latest follows the chain head.
      ...(fork ? { forking: { url: forkUrl, ...(process.env.FORK_BLOCK === "latest" ? {} : { blockNumber: Number(process.env.FORK_BLOCK || 19480000) }) } } : {}),
    },
    elysium: { url: rpc, chainId: 99901 },
  },
  mocha: { timeout: 600000 },
};
export default config;
