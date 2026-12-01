import type { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-viem";
const fork = process.env.FORK !== "0";
const config: HardhatUserConfig = {
  solidity: { compilers: [{ version: "0.8.26", settings: { optimizer: { enabled: true, runs: 800 }, viaIR: true, evmVersion: "cancun" } }] },
  paths: { sources: "./contracts" },
  networks: {
    hardhat: { chainId: 99901, chains: { 99901: { hardforkHistory: { cancun: 0 } } }, ...(fork ? { forking: { url: process.env.ELYSIUM_RPC_URL || "https://rpc.elysium.kinetiq.xyz" } } : {}) },
    elysium: { url: process.env.ELYSIUM_RPC_URL || "https://rpc.elysium.kinetiq.xyz", chainId: 99901, accounts: process.env.ELYSIUM_DEPLOYER_KEY ? [process.env.ELYSIUM_DEPLOYER_KEY] : [] },
  },
  mocha: { timeout: 300000 },
};
export default config;
