// Opening markets: real WHYPE pools only, depth gates per period, oracle buffer growth and readiness.
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import hre from "hardhat";
import { parseEther, parseAbi, getAddress, type Address } from "viem";
import {
  expect, trader, freshPool, deployArena, wallet, seal, cardinality, sleep, now,
  WHYPE, UNI, USDC_POOL, KNTQ_POOL, PERPME_POOL, MIN_TICK, MAX_TICK, UP,
} from "./helpers";

async function base() {
  const t = await trader();
  const { arena } = await deployArena();
  return { ...t, arena };
}

describe("markets", () => {
  it("parameters: windows of half / a quarter period, buffers sized for one observation per second", async () => {
    const { arena } = await loadFixture(base);
    expect(await arena.read.windowOf([300])).to.equal(150);
    expect(await arena.read.windowOf([900])).to.equal(450);
    expect(await arena.read.windowOf([3600])).to.equal(900);
    expect(await arena.read.windowOf([14400])).to.equal(3600);
    // period + 1 h grace + 60 s margin
    expect(await arena.read.cardinalityNeeded([300])).to.equal(3960);
    expect(await arena.read.cardinalityNeeded([14400])).to.equal(18060);
    expect(await arena.read.minDepth([300])).to.equal(parseEther("20000"));
    expect(await arena.read.minDepth([900])).to.equal(parseEther("5000"));
    expect(await arena.read.minDepth([3600])).to.equal(parseEther("1000"));
    expect(await arena.read.minDepth([14400])).to.equal(parseEther("250"));
  });

  it("depth gates on real Elysium pools: HYPE/USDC is deep enough for 5 minutes, KNTQ only for 1 h+, a memecoin pool hosts nothing", async () => {
    const { arena } = await loadFixture(base);
    const [usdc, okU] = await arena.read.depthOf([USDC_POOL, false]);
    expect(okU).to.equal(true);
    expect(usdc > parseEther("20000")).to.equal(true);
    const [kntq] = await arena.read.depthOf([KNTQ_POOL, true]);
    expect(kntq > parseEther("1000") && kntq < parseEther("20000")).to.equal(true); // a few thousand HYPE: 1 h and 4 h markets only
    await expect(arena.write.openMarket([KNTQ_POOL, 300, false])).to.be.rejectedWith("ShallowPool");
    // PERPME/HYPE (~130 HYPE deep, one oracle slot): no market of any length. Which check trips first
    // depends on how long the pool has been quiet (a single observation older than an hour reads as history).
    await expect(arena.write.openMarket([PERPME_POOL, 14400, false])).to.be.rejectedWith(/ThinOracle|ShallowPool/);
  });

  it("only real WHYPE pools, valid periods, one market per pool, period and question", async () => {
    const w = await loadFixture(base);
    const { pool, test } = await freshPool(w, "40000", 4560);
    await expect(w.arena.write.openMarket([pool, 123, true])).to.be.rejectedWith("BadPeriod");
    await expect(w.arena.write.openMarket([WHYPE, 300, true])).to.be.rejected; // not a pool
    // a pool without WHYPE
    const other = await hre.viem.deployContract("TestToken", [parseEther("1000")], { client: { wallet: w.whale } });
    const f = parseAbi(["function createPool(address,address,uint24) returns (address)", "function getPool(address,address,uint24) view returns (address)"]);
    await w.whale.writeContract({ address: UNI, abi: f, functionName: "createPool", args: [test.address, other.address, 3000] });
    const noHype = (await w.pc.readContract({ address: UNI, abi: f, functionName: "getPool", args: [test.address, other.address, 3000] })) as Address;
    await expect(w.arena.write.openMarket([noHype, 300, true])).to.be.rejectedWith("NotHypePair");
    await w.arena.write.openMarket([pool, 900, true]);
    await expect(w.arena.write.openMarket([pool, 900, true])).to.be.rejectedWith("Exists");
    await w.arena.write.openMarket([pool, 900, false]); // the other question on the same pool is a different market
    expect(await w.arena.read.marketCount()).to.equal(2n);
    const m = await w.arena.read.markets([0n]);
    expect(getAddress(m[0])).to.equal(getAddress(pool));
    expect(m[4]).to.equal(450);
    expect(Number(m[5]) % 900).to.equal(0); // rounds align to the period
  });

  it("depth is time-weighted: liquidity added just before opening doesn't pass the gate", async () => {
    const w = await loadFixture(base);
    const { pool, test } = await freshPool(w, "3000", 4560); // 3,000 HYPE deep for the last hour
    await expect(w.arena.write.openMarket([pool, 900, true])).to.be.rejectedWith("ShallowPool");
    // a whale parks 200,000 HYPE of liquidity and immediately tries again
    const lp = await hre.viem.deployContract("TestLP", [], { client: { wallet: w.whale } });
    const approve = parseAbi(["function approve(address,uint256) returns (bool)"]);
    for (const tok of [test.address, WHYPE]) await w.whale.writeContract({ address: tok, abi: approve, functionName: "approve", args: [lp.address, 2n ** 255n] });
    await lp.write.mint([pool, MIN_TICK, MAX_TICK, parseEther("200000")], { account: w.whale.account });
    await sleep(60);
    await expect(w.arena.write.openMarket([pool, 900, true])).to.be.rejectedWith("ShallowPool");
    await w.arena.write.openMarket([pool, 3600, true]); // 1 hour markets only need 1,000 HYPE
  });

  it("opening grows the oracle; the market takes stakes only once the buffer really holds enough", async () => {
    const w = await loadFixture(base);
    const { pool } = await freshPool(w, "40000", 100); // deep, but only 100 observations
    await w.arena.write.openMarket([pool, 300, true]); // grows the buffer by 600 slots
    expect((await cardinality(pool)).next).to.equal(700);
    let [ok, card, next, need] = await w.arena.read.ready([0n]);
    expect([ok, card, next, need]).to.deep.equal([false, 100, 700, 3960]);
    const alice = await wallet();
    await expect(seal(w.arena, 0n, alice, UP, "1")).to.be.rejectedWith("OracleWarming");
    await expect(w.arena.write.makeDuel([0n, true, BigInt((await now()) + 600)], { account: alice.account, value: parseEther("1") })).to.be.rejectedWith("OracleWarming");
    for (let i = 0; i < 6; i++) await w.arena.write.warm([0n]); // anyone keeps growing it, 600 slots at a time
    expect((await cardinality(pool)).next).to.equal(3960);
    await w.arena.write.warm([0n]); // nothing left to grow: a no-op
    // a larger buffer only takes effect once the pool's write index wraps around the old one
    [ok] = await w.arena.read.ready([0n]);
    expect(ok).to.equal(false);
    const { index, card: c } = await cardinality(pool);
    await w.churn(pool, c - index);
    [ok, card] = await w.arena.read.ready([0n]);
    expect(ok).to.equal(true);
    expect(card).to.equal(3960);
    await seal(w.arena, 0n, alice, UP, "1");
  });
});
