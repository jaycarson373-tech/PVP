// Duels: a maker posts a side and a stake, a taker matches it, anyone settles after one period.
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { parseEther } from "viem";
import { expect, world, wallet, until, at, now, received } from "./helpers";

describe("duels", () => {
  it("lifecycle: make, take, settle by anyone; the winner takes both stakes less 2% of the win", async () => {
    const w = await loadFixture(world);
    const maker = await wallet(), taker = await wallet(), stranger = await wallet();
    const deadline = BigInt((await now()) + 3600);
    // market 1: TEST priced in HYPE, 15-minute duels; the maker says TEST goes up
    await w.arena.write.makeDuel([1n, true, deadline], { account: maker.account, value: parseEther("5") });
    expect(await w.arena.read.duelCount()).to.equal(1n);
    await expect(w.arena.write.takeDuel([0n], { account: maker.account, value: parseEther("5") })).to.be.rejectedWith("DuelState"); // not yourself
    await expect(w.arena.write.takeDuel([0n], { account: taker.account, value: parseEther("4") })).to.be.rejectedWith("WrongStake");
    await expect(w.arena.write.takeDuel([0n], { account: taker.account, value: parseEther("6") })).to.be.rejectedWith("WrongStake");
    await w.arena.write.takeDuel([0n], { account: taker.account, value: parseEther("5") });
    const d = await w.arena.read.duels([0n]);
    expect(d[4]).to.equal(1); // live
    expect(d[1].toLowerCase()).to.equal(taker.account.address.toLowerCase());
    const start = Number(d[7]);
    await expect(w.arena.write.takeDuel([0n], { account: stranger.account, value: parseEther("5") })).to.be.rejectedWith("DuelState"); // taken
    await expect(w.arena.write.cancelDuel([0n], { account: maker.account })).to.be.rejectedWith("DuelState"); // can't back out once live
    await expect(w.arena.write.settleDuel([0n])).to.be.rejectedWith("TooEarly");
    // after the start window (first 450 s), HYPE buys TEST: TEST rises
    await until(start + 451);
    await w.sellHype(w.pool, "200");
    await at(start + 899);
    await expect(w.arena.write.settleDuel([0n], { gas: 1_000_000n })).to.be.rejectedWith("TooEarly"); // one second early
    await until(start + 900);
    const m0 = await w.pc.getBalance({ address: maker.account.address });
    await w.arena.write.settleDuel([0n], { account: stranger.account }); // anyone can settle
    expect((await w.pc.getBalance({ address: maker.account.address })) - m0).to.equal(parseEther("9.9")); // 10 less 2% of the 5 won
    const settled = await w.arena.read.duels([0n]);
    expect(settled[4]).to.equal(2);
    expect(settled[8]).to.not.equal(settled[9]); // both prices recorded
    expect(await w.arena.read.feesPending()).to.equal(parseEther("0.1"));
    await expect(w.arena.write.settleDuel([0n])).to.be.rejectedWith("DuelState"); // once only
  });

  it("winner payout is exact and the loser gets nothing", async () => {
    const w = await loadFixture(world);
    const maker = await wallet(), taker = await wallet();
    await w.arena.write.makeDuel([1n, false, BigInt((await now()) + 600)], { account: maker.account, value: parseEther("2") }); // maker: TEST down
    await w.arena.write.takeDuel([0n], { account: taker.account, value: parseEther("2") });
    const start = Number((await w.arena.read.duels([0n]))[7]);
    await until(start + 460);
    await w.sellHype(w.pool, "200"); // TEST rises: the taker (up) wins
    await until(start + 901);
    const m0 = await w.pc.getBalance({ address: maker.account.address });
    expect(await received(taker, () => w.arena.write.settleDuel([0n], { account: taker.account }))).to.equal(parseEther("3.96"));
    expect(await w.pc.getBalance({ address: maker.account.address })).to.equal(m0);
  });

  it("untaken duels: the maker cancels any time, anyone returns the stake after the deadline", async () => {
    const w = await loadFixture(world);
    const maker = await wallet(), taker = await wallet(), stranger = await wallet();
    const t = await now();
    await expect(w.arena.write.makeDuel([1n, true, BigInt(t)], { account: maker.account, value: parseEther("1") })).to.be.rejectedWith("TooEarly");
    await expect(w.arena.write.makeDuel([1n, true, BigInt(t + 60)], { account: maker.account, value: parseEther("0.001") })).to.be.rejectedWith("SmallStake");
    await expect(w.arena.write.makeDuel([7n, true, BigInt(t + 60)], { account: maker.account, value: parseEther("1") })).to.be.rejectedWith("NoMarket");
    await w.arena.write.makeDuel([1n, true, BigInt(t + 600)], { account: maker.account, value: parseEther("1") });
    await expect(w.arena.write.cancelDuel([0n], { account: stranger.account })).to.be.rejectedWith("DuelState"); // not before the deadline
    expect(await received(maker, () => w.arena.write.cancelDuel([0n], { account: maker.account }))).to.equal(parseEther("1"));
    await expect(w.arena.write.takeDuel([0n], { account: taker.account, value: parseEther("1") })).to.be.rejectedWith("DuelState");
    await expect(w.arena.write.cancelDuel([0n], { account: maker.account })).to.be.rejectedWith("DuelState"); // once only
    // expired: can't be taken, and a stranger can send the stake home
    const t2 = await now();
    await w.arena.write.makeDuel([1n, false, BigInt(t2 + 60)], { account: maker.account, value: parseEther("3") });
    await until(t2 + 61);
    await expect(w.arena.write.takeDuel([1n], { account: taker.account, value: parseEther("3") })).to.be.rejectedWith("DuelState");
    const m0 = await w.pc.getBalance({ address: maker.account.address });
    await w.arena.write.cancelDuel([1n], { account: stranger.account });
    expect((await w.pc.getBalance({ address: maker.account.address })) - m0).to.equal(parseEther("3"));
    await expect(w.arena.write.takeDuel([9n], { account: taker.account, value: parseEther("3") })).to.be.rejectedWith("DuelState"); // no such duel
  });

  it("a flat duel refunds both players, fee-free", async () => {
    const w = await loadFixture(world);
    const maker = await wallet(), taker = await wallet();
    await w.arena.write.makeDuel([1n, true, BigInt((await now()) + 600)], { account: maker.account, value: parseEther("1") });
    await w.arena.write.takeDuel([0n], { account: taker.account, value: parseEther("1") });
    await until(Number((await w.arena.read.duels([0n]))[7]) + 901); // nothing trades
    const m0 = await w.pc.getBalance({ address: maker.account.address });
    expect(await received(taker, () => w.arena.write.settleDuel([0n], { account: taker.account }))).to.equal(parseEther("1"));
    expect((await w.pc.getBalance({ address: maker.account.address })) - m0).to.equal(parseEther("1"));
    expect(await w.arena.read.feesPending()).to.equal(0n);
  });
});
