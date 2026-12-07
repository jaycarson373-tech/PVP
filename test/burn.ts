// BurnEngine against live Elysium state: the real Uniswap v4 PoolManager and a real Montra coin (HERMES)
// standing in for $PVP, which doesn't exist yet.
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import hre from "hardhat";
import { parseEther, getAddress } from "viem";
import { expect, wallet, sleep, now, until, received, trader, freshPool, erc20, POOL_MANAGER, MONTRA_HOOK, HERMES, DEAD, WHYPE, UNI, RAMSES } from "./helpers";

async function engineFixture() {
  const owner = await wallet(), op = await wallet(), rando = await wallet();
  const engine = await hre.viem.deployContract("BurnEngine", [POOL_MANAGER, HERMES, MONTRA_HOOK, owner.account.address, op.account.address, parseEther("5"), 3600n, 86400n]);
  await sleep(3600); // the operator's cooldown since deploy has passed
  const pc = await hre.viem.getPublicClient();
  const fund = async (hype: string) => { const f = await wallet(); await f.sendTransaction({ to: engine.address, value: parseEther(hype) }); };
  const dead = () => pc.readContract({ address: HERMES, abi: erc20, functionName: "balanceOf", args: [DEAD] });
  return { engine, owner, op, rando, pc, fund, dead };
}

describe("burn engine ($PVP buy-and-burn, HERMES as stand-in)", () => {
  it("the operator's run buys the coin in its Montra v4 pool and sends all of it to the dead address", async () => {
    const { engine, op, pc, fund, dead } = await loadFixture(engineFixture);
    await fund("3");
    const d0 = await dead();
    await engine.write.burn([1n], { account: op.account });
    const burned = (await dead()) - d0;
    expect(burned > 0n).to.equal(true);
    expect(await pc.getBalance({ address: engine.address })).to.equal(0n);
    expect(await pc.readContract({ address: HERMES, abi: erc20, functionName: "balanceOf", args: [engine.address] })).to.equal(0n);
    expect(await engine.read.totalHypeSpent()).to.equal(parseEther("3"));
    expect(await engine.read.totalBurned()).to.equal(burned);
    expect(await engine.read.runs()).to.equal(1n);
  });

  it("each run is capped at maxPerRun; the operator waits out the cooldown; strangers only when the operator is stale, and smaller", async () => {
    const { engine, op, rando, pc, fund } = await loadFixture(engineFixture);
    await fund("12");
    await expect(engine.write.burn([1n], { account: rando.account })).to.be.rejectedWith("NotAllowed");
    await engine.write.burn([1n], { account: op.account });
    expect(await pc.getBalance({ address: engine.address })).to.equal(parseEther("7"));
    await expect(engine.write.burn([1n], { account: op.account })).to.be.rejectedWith("TooSoon");
    await sleep(86400); // operator silent for a day
    await engine.write.burn([1n], { account: rando.account });
    expect(await pc.getBalance({ address: engine.address })).to.equal(parseEther("6.5")); // maxPerRun / 10
  });

  it("minOut protects every run; a failed run spends nothing", async () => {
    const { engine, op, pc, fund } = await loadFixture(engineFixture);
    await fund("1");
    await expect(engine.write.burn([2n ** 255n], { account: op.account })).to.be.rejectedWith("Slippage");
    expect(await pc.getBalance({ address: engine.address })).to.equal(parseEther("1"));
    await expect(engine.write.burn([1n], { account: (await wallet()).account })).to.be.rejectedWith("NotAllowed");
  });

  it("an empty engine has nothing to burn", async () => {
    const { engine, op } = await loadFixture(engineFixture);
    await expect(engine.write.burn([1n], { account: op.account })).to.be.rejectedWith("Nothing");
  });

  it("only the owner names the operator or hands over ownership, and there is no way to take HYPE out", async () => {
    const { engine, owner, rando } = await loadFixture(engineFixture);
    await expect(engine.write.setOperator([rando.account.address], { account: rando.account })).to.be.rejectedWith("NotOwner");
    await engine.write.setOperator([rando.account.address], { account: owner.account });
    expect(getAddress(await engine.read.operator())).to.equal(getAddress(rando.account.address));
    await expect(engine.write.transferOwnership([rando.account.address], { account: rando.account })).to.be.rejectedWith("NotOwner");
    await expect(engine.write.transferOwnership(["0x0000000000000000000000000000000000000000"], { account: owner.account })).to.be.rejectedWith("BadConfig");
    // the whole state-changing surface: none of these can send HYPE anywhere but the PoolManager
    const writes = engine.abi.filter((x: any) => x.type === "function" && x.stateMutability !== "view" && x.stateMutability !== "pure").map((x: any) => x.name).sort();
    expect(writes).to.deep.equal(["burn", "claimFees", "setOperator", "transferOwnership", "unlockCallback"]);
    await expect(engine.write.unlockCallback(["0x"], { account: rando.account })).to.be.rejectedWith("NotManager");
  });

  it("refuses to be built on anything but a HYPE-paired Montra coin, or with unsafe limits", async () => {
    const o = (await wallet()).account.address;
    const deploy = (args: unknown[]) => hre.viem.deployContract("BurnEngine", args as any);
    await expect(deploy([POOL_MANAGER, WHYPE, MONTRA_HOOK, o, o, parseEther("5"), 3600n, 86400n])).to.be.rejected; // not a Montra coin
    await expect(deploy([POOL_MANAGER, HERMES, o, o, o, parseEther("5"), 3600n, 86400n])).to.be.rejectedWith("BadConfig"); // wrong hook
    await expect(deploy([POOL_MANAGER, HERMES, MONTRA_HOOK, o, o, 0n, 3600n, 86400n])).to.be.rejectedWith("BadConfig");
    await expect(deploy([POOL_MANAGER, HERMES, MONTRA_HOOK, o, o, parseEther("5"), 60n, 86400n])).to.be.rejectedWith("BadConfig"); // cooldown < 5 min
    await expect(deploy([POOL_MANAGER, HERMES, MONTRA_HOOK, o, o, parseEther("5"), 3600n, 60n])).to.be.rejectedWith("BadConfig");
    expect(await (await deploy([POOL_MANAGER, HERMES, MONTRA_HOOK, o, o, parseEther("5"), 3600n, 86400n])).read.poolId())
      .to.equal("0x3fe54b898fbf73073b994e23112fee747657b97f5fdcca27424a1c00b4d641a8");
  });

  it("end to end: arena fees flow to the engine and burn the coin", async () => {
    const { engine, op, pc, dead } = await loadFixture(engineFixture);
    const t = await trader();
    const { pool } = await freshPool(t, "40000", 4560);
    const arena = await hre.viem.deployContract("PvpArena", [WHYPE, UNI, RAMSES, engine.address]);
    expect(getAddress(await arena.read.burnEngine())).to.equal(getAddress(engine.address));
    await arena.write.openMarket([pool, 900, false]);
    const maker = await wallet(), taker = await wallet();
    await arena.write.makeDuel([0n, true, BigInt((await now()) + 600)], { account: maker.account, value: parseEther("50") });
    await arena.write.takeDuel([0n], { account: taker.account, value: parseEther("50") });
    const start = Number((await arena.read.duels([0n]))[7]);
    await until(start + 451);
    await t.sellHype(pool, "500");
    await until(start + 901);
    expect(await received(maker, () => arena.write.settleDuel([0n], { account: maker.account }))).to.equal(parseEther("99"));
    await arena.write.flushFees();
    expect(await pc.getBalance({ address: engine.address })).to.equal(parseEther("1"));
    const d0 = await dead();
    await engine.write.burn([1n], { account: op.account });
    expect((await dead()) > d0).to.equal(true);
    expect(await engine.read.totalHypeSpent()).to.equal(parseEther("1"));
  });
});
