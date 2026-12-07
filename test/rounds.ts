// Sealed rounds: commit, reveal, split, refund. Runs on an Elysium mainnet fork.
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { parseEther } from "viem";
import { expect, world, wallet, seal, salt, until, at, now, received, balance, UP, DOWN } from "./helpers";

/** Advance past the start window and sell HYPE so the end price sits lower: market 0 (HYPE in TEST) goes DOWN. */
async function hypeFalls(w: Awaited<ReturnType<typeof world>>, m: bigint, r: bigint, hype = "800") {
  const [, lock, end] = await w.arena.read.times([m, r]);
  const win = Number((await w.arena.read.markets([m]))[4]);
  await until(Number(lock) + win + 1);
  await w.sellHype(w.pool, hype);
  await until(Number(end) + 1);
}

describe("rounds", () => {
  it("sealed sides: winners split the losers' stakes pro rata, 2% of winnings accrues as fees", async () => {
    const w = await loadFixture(world);
    const alice = await wallet(), bob = await wallet(), carol = await wallet(), dave = await wallet();
    const a = await seal(w.arena, 0n, alice, UP, "10");
    const b = await seal(w.arena, 0n, bob, DOWN, "10");
    const d = await seal(w.arena, 0n, dave, DOWN, "30");
    await seal(w.arena, 0n, carol, UP, "5"); // carol never reveals
    const r = a.r;
    expect((await w.arena.read.entries([0n, r, bob.account.address]))[2]).to.equal(0); // nobody can read Bob's side
    expect((await w.arena.read.rounds([0n, r]))[0]).to.equal(parseEther("55"));
    await hypeFalls(w, 0n, r);
    await w.arena.write.reveal([0n, r, DOWN, b.salt], { account: bob.account });
    await w.arena.write.reveal([0n, r, DOWN, d.salt], { account: dave.account });
    await w.arena.write.reveal([0n, r, UP, a.salt], { account: alice.account });
    const [, , , revealEnd] = await w.arena.read.times([0n, r]);
    await until(Number(revealEnd) + 1);
    const [winner, winPool, losePool] = await w.arena.read.outcome([0n, r]);
    expect(winner).to.equal(DOWN);
    expect(winPool).to.equal(parseEther("40"));
    expect(losePool).to.equal(parseEther("15")); // alice's revealed 10 + carol's unrevealed 5
    // bob: 10 + 15 * 10/40 = 13.75 gross gain 3.75, fee 0.075
    expect(await received(bob, () => w.arena.write.claim([0n, r], { account: bob.account }))).to.equal(parseEther("13.675"));
    // dave: 30 + 11.25 - 0.225
    expect(await received(dave, () => w.arena.write.claim([0n, r], { account: dave.account }))).to.equal(parseEther("41.025"));
    expect(await w.arena.read.feesPending()).to.equal(parseEther("0.3")); // 2% of the 15 HYPE the losers staked
    expect(await balance(w.feeSink)).to.equal(0n); // fees wait in the arena until flushed
    // losers, revealed or not, get nothing
    await expect(w.arena.write.claim([0n, r], { account: alice.account })).to.be.rejectedWith("NotClaimable");
    await expect(w.arena.write.claim([0n, r], { account: carol.account })).to.be.rejectedWith("NotClaimable");
    // everything staked is accounted for: paid out + fees, with at most dust left behind
    expect(await balance(w.arena.address)).to.equal(parseEther("0.3"));
  });

  it("reveal deadlines: not before the round ends, not after the reveal window", async () => {
    const w = await loadFixture(world);
    const alice = await wallet(), bob = await wallet();
    const a = await seal(w.arena, 0n, alice, UP, "1");
    const b = await seal(w.arena, 0n, bob, DOWN, "1");
    const [, lock, end, revealEnd] = await w.arena.read.times([0n, a.r]);
    await expect(w.arena.write.reveal([0n, a.r, UP, a.salt], { account: alice.account })).to.be.rejectedWith("NotRevealTime"); // entries still open
    await until(Number(lock) + 1);
    await expect(w.arena.write.reveal([0n, a.r, UP, a.salt], { account: alice.account })).to.be.rejectedWith("NotRevealTime"); // still running
    await at(Number(end) - 1);
    await expect(w.arena.write.reveal([0n, a.r, UP, a.salt], { account: alice.account, gas: 500_000n })).to.be.rejectedWith("NotRevealTime"); // one second early
    await at(Number(end));
    await w.arena.write.reveal([0n, a.r, UP, a.salt], { account: alice.account }); // first second of the reveal window
    await at(Number(revealEnd) - 1);
    await w.arena.write.reveal([0n, b.r, DOWN, b.salt], { account: bob.account }); // the very last second
    expect((await w.arena.read.entries([0n, a.r, bob.account.address]))[2]).to.equal(DOWN);
    const carol = await wallet();
    // a stake sealed in a round that has passed its reveal window can't be opened any more
    const c = await seal(w.arena, 0n, carol, UP, "1");
    const [, , , revealEnd2] = await w.arena.read.times([0n, c.r]);
    await until(Number(revealEnd2) - 5);
    await at(Number(revealEnd2));
    await expect(w.arena.write.reveal([0n, c.r, UP, c.salt], { account: carol.account, gas: 500_000n })).to.be.rejectedWith("NotRevealTime");
  });

  it("wrong salts, wrong sides, someone else's salt and double reveals are rejected", async () => {
    const w = await loadFixture(world);
    const alice = await wallet(), mallory = await wallet();
    const a = await seal(w.arena, 0n, alice, UP, "1");
    const [, , end] = await w.arena.read.times([0n, a.r]);
    await until(Number(end) + 1);
    await expect(w.arena.write.reveal([0n, a.r, UP, salt()], { account: alice.account })).to.be.rejectedWith("BadReveal"); // wrong salt
    await expect(w.arena.write.reveal([0n, a.r, DOWN, a.salt], { account: alice.account })).to.be.rejectedWith("BadReveal"); // switch sides
    await expect(w.arena.write.reveal([0n, a.r, 3, a.salt], { account: alice.account })).to.be.rejectedWith("BadReveal"); // not a side
    await expect(w.arena.write.reveal([0n, a.r, UP, a.salt], { account: mallory.account })).to.be.rejectedWith("BadReveal"); // no stake, not her commit
    await w.arena.write.reveal([0n, a.r, UP, a.salt], { account: alice.account });
    await expect(w.arena.write.reveal([0n, a.r, UP, a.salt], { account: alice.account })).to.be.rejectedWith("BadReveal"); // once only
    // a commitment is bound to its player: copying alice's commitment does not let mallory reveal it
    const r2 = await w.arena.read.currentRound([0n]);
    const copied = await w.arena.read.commitmentOf([UP, a.salt, alice.account.address, 0n, r2]);
    await w.arena.write.enter([0n, copied], { account: mallory.account, value: parseEther("1") });
    const [, , end2] = await w.arena.read.times([0n, r2]);
    await until(Number(end2) + 1);
    await expect(w.arena.write.reveal([0n, r2, UP, a.salt], { account: mallory.account })).to.be.rejectedWith("BadReveal");
  });

  it("top-ups need the same commitment; stakes below the minimum are refused", async () => {
    const w = await loadFixture(world);
    const alice = await wallet();
    const a = await seal(w.arena, 0n, alice, UP, "1");
    await expect(w.arena.write.enter([0n, a.commit], { account: alice.account, value: parseEther("0.009") })).to.be.rejectedWith("SmallStake");
    const other = await w.arena.read.commitmentOf([DOWN, a.salt, alice.account.address, 0n, a.r]);
    await expect(w.arena.write.enter([0n, other], { account: alice.account, value: parseEther("1") })).to.be.rejectedWith("WrongCommit");
    await w.arena.write.enter([0n, a.commit], { account: alice.account, value: parseEther("2") });
    expect((await w.arena.read.entries([0n, a.r, alice.account.address]))[0]).to.equal(parseEther("3"));
    await expect(w.arena.write.enter([9n, a.commit], { account: alice.account, value: parseEther("1") })).to.be.rejectedWith("NoMarket");
  });

  it("unrevealed stakes lose; claims only after the reveal window and only once", async () => {
    const w = await loadFixture(world);
    const alice = await wallet(), bob = await wallet(), carol = await wallet();
    const a = await seal(w.arena, 0n, alice, DOWN, "2");
    await seal(w.arena, 0n, bob, DOWN, "4"); // bob was right, but never reveals
    await seal(w.arena, 0n, carol, UP, "6");
    await hypeFalls(w, 0n, a.r);
    await w.arena.write.reveal([0n, a.r, DOWN, a.salt], { account: alice.account });
    await expect(w.arena.write.claim([0n, a.r], { account: alice.account })).to.be.rejectedWith("NotClaimable"); // reveal window open
    const [, , , revealEnd] = await w.arena.read.times([0n, a.r]);
    await until(Number(revealEnd) + 1);
    // alice alone revealed the winning side: she takes bob's and carol's stakes
    expect(await received(alice, () => w.arena.write.claim([0n, a.r], { account: alice.account }))).to.equal(parseEther("11.8")); // 2 + 10 - 0.2
    await expect(w.arena.write.claim([0n, a.r], { account: alice.account })).to.be.rejectedWith("NotClaimable"); // double claim
    await expect(w.arena.write.claim([0n, a.r], { account: bob.account })).to.be.rejectedWith("NotClaimable"); // unrevealed: lost
    await expect(w.arena.write.claim([0n, a.r], { account: carol.account })).to.be.rejectedWith("NotClaimable");
    await expect(w.arena.write.claim([0n, a.r + 5n], { account: alice.account })).to.be.rejectedWith("NotClaimable"); // round not over
  });

  it("a flat round, or one with no revealed winner, refunds everyone in full and fee-free", async () => {
    const w = await loadFixture(world);
    const alice = await wallet(), bob = await wallet();
    // round A: nothing trades, the price is flat -> refund, even without revealing
    const a = await seal(w.arena, 0n, alice, UP, "3");
    let [, , , re] = await w.arena.read.times([0n, a.r]);
    await until(Number(re) + 1);
    expect((await w.arena.read.outcome([0n, a.r]))[0]).to.equal(0);
    expect(await received(alice, () => w.arena.write.claim([0n, a.r], { account: alice.account }))).to.equal(parseEther("3"));
    // round B: HYPE falls, but the only DOWN player never reveals -> no revealed winner -> refunds
    const c = await seal(w.arena, 0n, alice, UP, "2");
    await seal(w.arena, 0n, bob, DOWN, "2");
    await hypeFalls(w, 0n, c.r, "500");
    await w.arena.write.reveal([0n, c.r, UP, c.salt], { account: alice.account });
    [, , , re] = await w.arena.read.times([0n, c.r]);
    await until(Number(re) + 1);
    const rd = await w.arena.read.rounds([0n, c.r]);
    expect(rd[5] & 3).to.equal(3); // both prices recorded, and they differ
    expect(rd[4]).to.not.equal(rd[3]); // HYPE fell against TEST
    expect((await w.arena.read.outcome([0n, c.r]))[0]).to.equal(0);
    expect(await received(alice, () => w.arena.write.claim([0n, c.r], { account: alice.account }))).to.equal(parseEther("2"));
    expect(await received(bob, () => w.arena.write.claim([0n, c.r], { account: bob.account }))).to.equal(parseEther("2"));
    expect(await w.arena.read.feesPending()).to.equal(0n);
  });

  it("the start price is measured after entries close, so a late entrant can't see it", async () => {
    const w = await loadFixture(world);
    const alice = await wallet();
    const a = await seal(w.arena, 0n, alice, UP, "1");
    const [, lock] = await w.arena.read.times([0n, a.r]);
    await until(Number(lock) + 10);
    await w.arena.write.price([0n, a.r]);
    expect((await w.arena.read.rounds([0n, a.r]))[5]).to.equal(0); // not measured yet: its window runs [lock, lock + 150]
    await until(Number(lock) + 150);
    await w.arena.write.price([0n, a.r]);
    expect((await w.arena.read.rounds([0n, a.r]))[5]).to.equal(1);
    expect(await now()).to.be.greaterThan(Number(lock)); // entries for that round closed long before
  });
});
