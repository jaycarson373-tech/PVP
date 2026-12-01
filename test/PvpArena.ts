// Fork of Elysium mainnet: real WHYPE, the Uniswap v3 and Ramses V3 factories, and real traded pools.
import chai, { expect } from "chai";
import chaiAsPromised from "chai-as-promised";
import hre from "hardhat";
import { parseEther, parseAbi, keccak256, toHex, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
chai.use(chaiAsPromised);

const WHYPE: Address = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
const UNI: Address = "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f";
const RAMSES: Address = "0x29cd8852FF040CfE74fb20277A121eD1293AFb41";
const USDC_POOL: Address = "0xd329b88ba62483918c3f6c9421178345cf9eebc2"; // Ramses, WHYPE is token1
const KNTQ_POOL: Address = "0xde07161f99a7c01c56f602e73f31918cbdac9bbc"; // Ramses, WHYPE is token0
const erc20 = parseAbi(["function approve(address,uint256) returns (bool)", "function deposit() payable"]);
const poolAbi = parseAbi(["function token0() view returns (address)", "function increaseObservationCardinalityNext(uint16)"]);
const UP = 1, DOWN = 2;

const net = (m: string, p: unknown[] = []) => hre.network.provider.send(m, p);
const sleep = async (s: number) => { await net("evm_increaseTime", [s]); await net("evm_mine"); };
const now = async () => Number((await (await hre.viem.getPublicClient()).getBlock()).timestamp);
async function wallet(hype = "100000") {
  const a = privateKeyToAccount(generatePrivateKey()).address;
  await net("hardhat_setBalance", [a, "0x" + parseEther(hype).toString(16)]);
  await net("hardhat_impersonateAccount", [a]);
  return hre.viem.getWalletClient(a);
}
const salt = () => keccak256(toHex(Math.random().toString()));

async function setup() {
  const pc = await hre.viem.getPublicClient();
  const sink = privateKeyToAccount(generatePrivateKey()).address;
  const deployer = await wallet(), whale = await wallet("1000000");
  const arena = await hre.viem.deployContract("PvpArena", [WHYPE, UNI, RAMSES, sink], { client: { wallet: deployer } });
  const swapper = await hre.viem.deployContract("TestSwapper", [], { client: { wallet: whale } });
  await whale.writeContract({ address: WHYPE, abi: erc20, functionName: "deposit", value: parseEther("100000") });
  await whale.writeContract({ address: WHYPE, abi: erc20, functionName: "approve", args: [swapper.address, 2n ** 255n] });
  for (const p of [USDC_POOL, KNTQ_POOL]) await whale.writeContract({ address: p, abi: poolAbi, functionName: "increaseObservationCardinalityNext", args: [300] });
  await sleep(3 * 3600);
  /** Sell `hype` WHYPE into the pool: HYPE gets cheaper, the pool's other token dearer. */
  const sellHype = async (pool: Address, hype: string) => {
    const t0 = (await pc.readContract({ address: pool, abi: poolAbi, functionName: "token0" })) as Address;
    await swapper.write.swap([pool, t0.toLowerCase() === WHYPE.toLowerCase(), parseEther(hype)], { account: whale.account });
  };
  return { pc, sink, arena, sellHype };
}

/** Wait until `t` (block time). */
async function until(t: number) { const n = await now(); if (t > n) await sleep(t - n); }

describe("PVP on an Elysium mainnet fork", () => {
  it("arena: sealed sides, winners split the losers' stakes, 2% of winnings to the fee sink", async () => {
    const { pc, sink, arena, sellHype } = await setup();
    await arena.write.openMarket([USDC_POOL, 300, true]); // HYPE priced in USDC, 5-minute rounds
    const alice = await wallet(), bob = await wallet(), carol = await wallet();
    const r = await arena.read.currentRound([0n]);
    const s = { a: salt(), b: salt(), c: salt() };
    await arena.write.enter([0n, await arena.read.commitmentOf([UP, s.a, alice.account.address, 0n, r])], { account: alice.account, value: parseEther("10") });
    await arena.write.enter([0n, await arena.read.commitmentOf([DOWN, s.b, bob.account.address, 0n, r])], { account: bob.account, value: parseEther("10") });
    await arena.write.enter([0n, await arena.read.commitmentOf([UP, s.c, carol.account.address, 0n, r])], { account: carol.account, value: parseEther("5") });
    const e = await arena.read.entries([0n, r, bob.account.address]);
    expect(e[2]).to.equal(0); // nobody can read Bob's side
    const [, lock, end, revealEnd] = await arena.read.times([0n, r]);
    await expect(arena.write.reveal([0n, r, DOWN, s.b], { account: bob.account })).to.be.rejected; // too early
    await until(Number(lock) + 1);
    await sellHype(USDC_POOL, "800"); // HYPE falls against USDC during the round
    await until(Number(end) + 1);
    await expect(arena.write.reveal([0n, r, UP, s.b], { account: bob.account })).to.be.rejected; // can't change side
    await arena.write.reveal([0n, r, DOWN, s.b], { account: bob.account });
    await arena.write.reveal([0n, r, UP, s.a], { account: alice.account });
    // carol never reveals: her stake simply loses
    await expect(arena.write.claim([0n, r], { account: bob.account })).to.be.rejected; // reveal window still open
    await until(Number(revealEnd) + 1);
    const [winner, winPool, losePool] = await arena.read.outcome([0n, r]);
    expect(winner).to.equal(DOWN);
    expect(winPool).to.equal(parseEther("10"));
    expect(losePool).to.equal(parseEther("15"));
    const b0 = await pc.getBalance({ address: bob.account.address });
    await arena.write.claim([0n, r], { account: bob.account });
    const got = (await pc.getBalance({ address: bob.account.address })) - b0;
    expect(got > parseEther("24.69") && got < parseEther("24.71")).to.equal(true); // 10 + 15 - 2% of 15, less gas
    expect(await pc.getBalance({ address: sink })).to.equal(parseEther("0.3"));
    await expect(arena.write.claim([0n, r], { account: alice.account })).to.be.rejected;
    await expect(arena.write.claim([0n, r], { account: bob.account })).to.be.rejected; // once only
  });

  it("arena: a flat round, or one with no revealed winner, refunds everyone in full", async () => {
    const { pc, arena, sellHype } = await setup();
    await arena.write.openMarket([USDC_POOL, 300, true]);
    const alice = await wallet(), bob = await wallet();
    // round A: nothing trades, the price is flat -> void
    let r = await arena.read.currentRound([0n]);
    const sa = salt(), sb = salt();
    await arena.write.enter([0n, await arena.read.commitmentOf([UP, sa, alice.account.address, 0n, r])], { account: alice.account, value: parseEther("3") });
    let [, , , re] = await arena.read.times([0n, r]);
    await until(Number(re) + 1);
    const a0 = await pc.getBalance({ address: alice.account.address });
    await arena.write.claim([0n, r], { account: alice.account }); // refunded without even revealing
    expect((await pc.getBalance({ address: alice.account.address })) - a0 > parseEther("2.99")).to.equal(true);
    // round B: HYPE falls, but the only down player never reveals -> no revealed winner -> refunds
    r = await arena.read.currentRound([0n]);
    const sc = salt(), sd = salt();
    await arena.write.enter([0n, await arena.read.commitmentOf([UP, sc, alice.account.address, 0n, r])], { account: alice.account, value: parseEther("2") });
    await arena.write.enter([0n, await arena.read.commitmentOf([DOWN, sd, bob.account.address, 0n, r])], { account: bob.account, value: parseEther("2") });
    const [, lock, end, revealEnd] = await arena.read.times([0n, r]);
    await until(Number(lock) + 1);
    await sellHype(USDC_POOL, "500");
    await until(Number(end) + 1);
    await arena.write.reveal([0n, r, UP, sc], { account: alice.account });
    await until(Number(revealEnd) + 1);
    expect((await arena.read.outcome([0n, r]))[0]).to.equal(0);
    await arena.write.claim([0n, r], { account: alice.account });
    await arena.write.claim([0n, r], { account: bob.account });
  });

  it("duels: the winner takes both stakes less 2%; makers can cancel untaken duels", async () => {
    const { pc, sink, arena, sellHype } = await setup();
    await arena.write.openMarket([KNTQ_POOL, 900, false]); // KNTQ priced in HYPE, 15-minute duels
    const maker = await wallet(), taker = await wallet();
    const deadline = BigInt((await now()) + 3600);
    await arena.write.makeDuel([0n, true, deadline], { account: maker.account, value: parseEther("5") }); // maker: KNTQ up
    await expect(arena.write.takeDuel([0n], { account: maker.account, value: parseEther("5") })).to.be.rejected; // not yourself
    await expect(arena.write.takeDuel([0n], { account: taker.account, value: parseEther("4") })).to.be.rejected; // equal stake only
    await arena.write.takeDuel([0n], { account: taker.account, value: parseEther("5") });
    await expect(arena.write.settleDuel([0n])).to.be.rejected; // too early
    await sleep(30);
    await sellHype(KNTQ_POOL, "200"); // HYPE buys KNTQ: KNTQ rises
    await sleep(900);
    const m0 = await pc.getBalance({ address: maker.account.address });
    await arena.write.settleDuel([0n]);
    expect((await pc.getBalance({ address: maker.account.address })) - m0).to.equal(parseEther("9.9"));
    expect(await pc.getBalance({ address: sink })).to.equal(parseEther("0.1"));
    // an untaken duel comes back
    await arena.write.makeDuel([0n, false, BigInt((await now()) + 600)], { account: maker.account, value: parseEther("1") });
    await arena.write.cancelDuel([1n], { account: maker.account });
    await expect(arena.write.takeDuel([1n], { account: taker.account, value: parseEther("1") })).to.be.rejected;
  });

  it("markets only open on real WHYPE pools with a valid period", async () => {
    const { arena } = await setup();
    await expect(arena.write.openMarket([USDC_POOL, 123, true])).to.be.rejected;
    await expect(arena.write.openMarket([WHYPE, 300, true])).to.be.rejected; // not a pool
    await arena.write.openMarket([USDC_POOL, 3600, true]);
    await expect(arena.write.openMarket([USDC_POOL, 3600, true])).to.be.rejected; // already open
    expect(await arena.read.marketCount()).to.equal(1n);
  });
});
