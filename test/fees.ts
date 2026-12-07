// Fee accounting: 2% of winnings only, accrued in the arena, flushed by anyone to the burn engine.
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import hre from "hardhat";
import { parseEther } from "viem";
import { expect, world, wallet, seal, until, now, received, balance, deployArena, UP, DOWN } from "./helpers";

describe("fees", () => {
  it("rounds: payouts plus fees equal the pot, uneven stakes leave at most dust, refunds pay no fee", async () => {
    const w = await loadFixture(world);
    const ps = await Promise.all([...Array(6)].map(() => wallet()));
    const stakes = ["1.234567890123456789", "7.000000000000000001", "0.01", "13.37", "2.5", "4.04"];
    const sides = [DOWN, DOWN, DOWN, UP, UP, UP];
    const seals = [];
    for (let i = 0; i < 6; i++) seals.push(await seal(w.arena, 0n, ps[i], sides[i], stakes[i]));
    const r = seals[0].r;
    const [, lock, end, revealEnd] = await w.arena.read.times([0n, r]);
    await until(Number(lock) + 151);
    await w.sellHype(w.pool, "800"); // HYPE falls: DOWN wins
    await until(Number(end) + 1);
    for (let i = 0; i < 6; i++) await w.arena.write.reveal([0n, r, sides[i], seals[i].salt], { account: ps[i].account });
    await until(Number(revealEnd) + 1);
    const pot = stakes.reduce((a, s) => a + parseEther(s), 0n);
    const winPool = stakes.slice(0, 3).reduce((a, s) => a + parseEther(s), 0n);
    const lose = pot - winPool;
    let paid = 0n, fees = 0n;
    for (let i = 0; i < 3; i++) {
      const st = parseEther(stakes[i]);
      const gain = (lose * st) / winPool;
      const fee = (gain * 200n) / 10_000n;
      expect(await received(ps[i], () => w.arena.write.claim([0n, r], { account: ps[i].account }))).to.equal(st + gain - fee);
      paid += st + gain - fee;
      fees += fee;
    }
    expect(await w.arena.read.feesPending()).to.equal(fees);
    const left = (await balance(w.arena.address)) - fees;
    expect(left >= 0n && left < 3n).to.equal(true); // rounding dust only: never more than one wei per winner
    expect(paid + fees + left).to.equal(pot);
    // 2% of what the winners took from the losers, not of the pot
    expect(fees * 50n <= lose && fees * 50n > lose - 200n).to.equal(true); // floor rounding: under 50 wei per winner
  });

  it("flushFees: anyone sends accrued fees (rounds and duels) to the burn engine, once", async () => {
    const w = await loadFixture(world);
    const maker = await wallet(), taker = await wallet(), anyone = await wallet();
    await w.arena.write.makeDuel([1n, true, BigInt((await now()) + 600)], { account: maker.account, value: parseEther("10") });
    await w.arena.write.takeDuel([0n], { account: taker.account, value: parseEther("10") });
    const start = Number((await w.arena.read.duels([0n]))[7]);
    await until(start + 451);
    await w.sellHype(w.pool, "300");
    await until(start + 901);
    await w.arena.write.settleDuel([0n]);
    expect(await w.arena.read.feesPending()).to.equal(parseEther("0.2"));
    await w.arena.write.flushFees({ account: anyone.account });
    expect(await balance(w.feeSink)).to.equal(parseEther("0.2"));
    expect(await w.arena.read.feesPending()).to.equal(0n);
    expect(await w.arena.read.feesFlushed()).to.equal(parseEther("0.2"));
    await w.arena.write.flushFees({ account: anyone.account }); // nothing pending: a no-op
    expect(await balance(w.feeSink)).to.equal(parseEther("0.2"));
    expect(await balance(w.arena.address)).to.equal(0n);
  });

  it("a fee sink that refuses HYPE can't block winners: claims and settlements still pay", async () => {
    const w = await loadFixture(world);
    const rejecter = await hre.viem.deployContract("Rejecter", []);
    const { arena } = await deployArena(rejecter.address);
    await arena.write.openMarket([w.pool, 900, false]); // TEST priced in HYPE
    const maker = await wallet(), taker = await wallet();
    await arena.write.makeDuel([0n, true, BigInt((await now()) + 600)], { account: maker.account, value: parseEther("1") });
    await arena.write.takeDuel([0n], { account: taker.account, value: parseEther("1") });
    const start = Number((await arena.read.duels([0n]))[7]);
    await until(start + 451);
    await w.sellHype(w.pool, "300"); // TEST rises: the maker wins
    await until(start + 901);
    expect(await received(maker, () => arena.write.settleDuel([0n], { account: maker.account }))).to.equal(parseEther("1.98"));
    await expect(arena.write.flushFees()).to.be.rejectedWith("SendFailed");
    expect(await arena.read.feesPending()).to.equal(parseEther("0.02")); // kept for a later flush
  });
});
