// Shared fixtures for the fork tests: Elysium mainnet state (pinned block, see hardhat.config.ts) with real
// WHYPE, the Uniswap v3 and Ramses V3 factories, real traded pools, the Uniswap v4 PoolManager and Montra.
import chai, { expect } from "chai";
import chaiAsPromised from "chai-as-promised";
import hre from "hardhat";
import { parseEther, parseAbi, keccak256, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
chai.use(chaiAsPromised);
export { expect };

export const WHYPE: Address = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
export const UNI: Address = "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f";
export const RAMSES: Address = "0x29cd8852FF040CfE74fb20277A121eD1293AFb41";
export const USDC_POOL: Address = "0xd329b88ba62483918c3f6c9421178345cf9eebc2"; // Ramses, WHYPE is token1, ~34k HYPE deep
export const KNTQ_POOL: Address = "0xde07161f99a7c01c56f602e73f31918cbdac9bbc"; // Ramses, WHYPE is token0, ~6.6k HYPE deep
export const PERPME_POOL: Address = "0x5b34f4548e931567db20a511d4bc205fcd7fce68"; // Uniswap v3 memecoin pool, ~130 HYPE deep, cardinality 1
export const POOL_MANAGER: Address = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1";
export const MONTRA_HOOK: Address = "0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec";
export const HERMES: Address = "0x1de6DC5e51967671Bbc85244A5cE29aeF141B7D9"; // stand-in for $PVP: a graduated Montra coin
export const DEAD: Address = "0x000000000000000000000000000000000000dEaD";
export const UP = 1, DOWN = 2;
export const MIN_TICK = -887220, MAX_TICK = 887220; // full range at tick spacing 60

export const erc20 = parseAbi([
  "function approve(address,uint256) returns (bool)", "function deposit() payable",
  "function balanceOf(address) view returns (uint256)", "function totalSupply() view returns (uint256)",
]);
export const poolAbi = parseAbi([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function increaseObservationCardinalityNext(uint16)",
  "function slot0() view returns (uint160,int24,uint16,uint16,uint16)",
]);

export const net = (m: string, p: unknown[] = []) => hre.network.provider.send(m, p);
export const sleep = async (s: number) => { await net("evm_increaseTime", [s]); await net("evm_mine"); };
export const now = async () => Number((await (await hre.viem.getPublicClient()).getBlock()).timestamp);
/** The next transaction runs at exactly block time `t`. */
export const at = (t: number | bigint) => net("evm_setNextBlockTimestamp", [Number(t)]);
/** Wait until block time `t`. */
export async function until(t: number | bigint) { const n = await now(); if (Number(t) > n) await sleep(Number(t) - n); }
export async function wallet(hype = "100000") {
  const a = privateKeyToAccount(generatePrivateKey()).address;
  await net("hardhat_setBalance", [a, "0x" + parseEther(hype).toString(16)]);
  await net("hardhat_impersonateAccount", [a]);
  return hre.viem.getWalletClient(a);
}
export const salt = (): Hex => keccak256(toHex(Math.random().toString()));
export const randomAddress = () => privateKeyToAccount(generatePrivateKey()).address;

/** A whale with wrapped HYPE and a swapper that trades directly against v3-style pools. */
export async function trader() {
  const pc = await hre.viem.getPublicClient();
  const whale = await wallet("2000000");
  const swapper = await hre.viem.deployContract("TestSwapper", [], { client: { wallet: whale } });
  await whale.writeContract({ address: WHYPE, abi: erc20, functionName: "deposit", value: parseEther("1000000") });
  await whale.writeContract({ address: WHYPE, abi: erc20, functionName: "approve", args: [swapper.address, 2n ** 255n] });
  const lp = await hre.viem.deployContract("TestLP", [], { client: { wallet: whale } });
  await whale.writeContract({ address: WHYPE, abi: erc20, functionName: "approve", args: [lp.address, 2n ** 255n] });
  // (not cached: loadFixture rewinds the chain but not this process's memory)
  const isHype0 = async (pool: Address) =>
    ((await pc.readContract({ address: pool, abi: poolAbi, functionName: "token0" })) as Address).toLowerCase() === WHYPE.toLowerCase();
  /** Sell `hype` WHYPE into the pool: HYPE gets cheaper, the pool's other token dearer. */
  const sellHype = async (pool: Address, hype: string) => {
    await swapper.write.swap([pool, await isHype0(pool), parseEther(hype)], { account: whale.account, gas: 1_000_000n });
  };
  /**
   * Write one oracle observation per second for `seconds` seconds, the cheapest way to churn a pool's
   * observation buffer: a dust full-range mint. (A Uniswap v3 pool stores at most one observation per block
   * timestamp; swaps only write one when they move the tick, but adding in-range liquidity always does.)
   * Returns the gas it cost in total.
   */
  const churn = async (pool: Address, seconds: number, onTick?: (t: number) => Promise<void>) => {
    let t = await now();
    let gas = 0n;
    for (let i = 0; i < seconds; i++) {
      t += 1;
      await net("evm_setNextBlockTimestamp", [t]);
      const hash = await lp.write.mint([pool, MIN_TICK, MAX_TICK, 1000n], { account: whale.account, gas: 500_000n });
      if (i < 2) gas += (await pc.getTransactionReceipt({ hash })).gasUsed;
      if (onTick) { await onTick(t); t = Math.max(t, await now()); } // other transactions may have moved the clock
    }
    return (gas * BigInt(seconds)) / 2n;
  };
  return { pc, whale, swapper, lp, sellHype, churn };
}

export async function cardinality(pool: Address) {
  const pc = await hre.viem.getPublicClient();
  const s = await pc.readContract({ address: pool, abi: poolAbi, functionName: "slot0" });
  return { index: Number(s[2]), card: Number(s[3]), next: Number(s[4]) };
}

/** Fresh arena (fee sink = a plain address unless given) plus a trader. */
export async function deployArena(sink?: Address) {
  const deployer = await wallet();
  const feeSink = sink ?? randomAddress();
  const arena = await hre.viem.deployContract("PvpArena", [WHYPE, UNI, RAMSES, feeSink], { client: { wallet: deployer } });
  return { arena, feeSink, deployer };
}

const factoryAbi = parseAbi(["function createPool(address,address,uint24) returns (address)", "function getPool(address,address,uint24) view returns (address)"]);
const initAbi = parseAbi(["function initialize(uint160)"]);

/**
 * A fresh, deep TEST/WHYPE pool created through the real Uniswap v3 factory on the fork, with `depth` HYPE of
 * full-range liquidity at 1 TEST = 1 HYPE, its oracle grown to `card` slots and an hour of history.
 * (Growing a live pool's buffer by thousands of slots on a fork means fetching each slot from the RPC;
 * a new pool's slots are answered locally by scripts/fork-proxy.cjs.)
 */
export async function freshPool(t: Awaited<ReturnType<typeof trader>>, depth = "40000", card = 7260) {
  const test = await hre.viem.deployContract("TestToken", [parseEther("100000000")], { client: { wallet: t.whale } });
  const lp = t.lp;
  await t.whale.writeContract({ address: UNI, abi: factoryAbi, functionName: "createPool", args: [test.address, WHYPE, 3000] });
  const pool = (await t.pc.readContract({ address: UNI, abi: factoryAbi, functionName: "getPool", args: [test.address, WHYPE, 3000] })) as Address;
  await t.whale.writeContract({ address: pool, abi: initAbi, functionName: "initialize", args: [2n ** 96n] });
  for (let next = 1; next < card; ) {
    next = Math.min(card, next + 600);
    await t.whale.writeContract({ address: pool, abi: poolAbi, functionName: "increaseObservationCardinalityNext", args: [next], gas: 16_000_000n });
  }
  for (const sp of [lp.address, t.swapper.address]) await t.whale.writeContract({ address: test.address, abi: erc20, functionName: "approve", args: [sp, 2n ** 255n] });
  await lp.write.mint([pool, MIN_TICK, MAX_TICK, parseEther(depth)], { account: t.whale.account });
  await sleep(3700); // an hour of price history
  await t.churn(pool, 1); // an observation now (the mint above already switched the pool to the larger buffer)
  return { pool, test };
}

/**
 * The standard world: a fresh arena and three markets on a 40,000 HYPE deep TEST/WHYPE pool:
 * 0 = HYPE priced in TEST, 5 min; 1 = TEST priced in HYPE, 15 min; 2 = HYPE priced in TEST, 1 h.
 * Selling HYPE into the pool makes market 0 and 2 go DOWN and market 1 go UP.
 * Use with loadFixture so each test starts from the same snapshot.
 */
export async function world() {
  const t = await trader();
  const { pool, test } = await freshPool(t);
  const { arena, feeSink } = await deployArena();
  await arena.write.openMarket([pool, 300, true]);
  await arena.write.openMarket([pool, 900, false]);
  await arena.write.openMarket([pool, 3600, true]);
  return { ...t, pool, test, arena, feeSink };
}

/** Enter `who` into market m's current round with a sealed side. Returns the salt and round. */
export async function seal(arena: any, m: bigint, who: any, side: number, hype: string, s: Hex = salt()) {
  const r: bigint = await arena.read.currentRound([m]);
  const c = await arena.read.commitmentOf([side, s, who.account.address, m, r]);
  await arena.write.enter([m, c], { account: who.account, value: parseEther(hype) });
  return { salt: s, r, commit: c as Hex };
}

export async function balance(a: Address) {
  return (await hre.viem.getPublicClient()).getBalance({ address: a });
}

/** HYPE that reached `who` from a transaction, net of the gas it paid. */
export async function received(who: any, fn: () => Promise<Hex>) {
  const pc = await hre.viem.getPublicClient();
  const b0 = await pc.getBalance({ address: who.account.address });
  const hash = await fn();
  const rc = await pc.waitForTransactionReceipt({ hash });
  const b1 = await pc.getBalance({ address: who.account.address });
  return b1 - b0 + rc.gasUsed * rc.effectiveGasPrice;
}
