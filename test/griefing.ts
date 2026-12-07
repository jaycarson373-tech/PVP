// Void griefing: a player on the losing side churns the pool's oracle buffer to make a round (or a duel)
// unreadable, hoping for a refund. With the buffer the arena requires, that can't work while the round can
// still be priced, and a price recorded in time is final.
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { parseEther, formatEther } from "viem";
import { expect, trader, freshPool, deployArena, wallet, seal, until, now, net, received, UP, DOWN } from "./helpers";

async function arena5m() {
  const t = await trader();
  const { pool } = await freshPool(t, "40000", 3960); // exactly cardinalityNeeded(5 min): the tightest legal buffer
  const { arena } = await deployArena();
  await arena.write.openMarket([pool, 300, true]); // HYPE priced in TEST, 5-minute rounds
  return { ...t, pool, arena };
}

describe("void griefing", () => {
  it("churning one observation per second can't void a round or a duel inside the grace period; only unrecorded prices expire", async () => {
    const w = await loadFixture(arena5m);
    const alice = await wallet(), bob = await wallet(), carol = await wallet(), dave = await wallet();
    const mk = await wallet(), tk = await wallet(), mk2 = await wallet(), tk2 = await wallet();
    // round r: alice UP, bob DOWN
    const a = await seal(w.arena, 0n, alice, UP, "5");
    await seal(w.arena, 0n, bob, DOWN, "5");
    const r = a.r;
    const [, lock, end] = (await w.arena.read.times([0n, r])).map(Number);
    // two duels taken right before the round locks: A will be settled in time, B won't
    const dl = BigInt((await now()) + 3600);
    await w.arena.write.makeDuel([0n, false, dl], { account: mk.account, value: parseEther("2") }); // maker: HYPE down
    await w.arena.write.makeDuel([0n, true, dl], { account: mk2.account, value: parseEther("2") });
    await until(lock - 3);
    await w.arena.write.takeDuel([0n], { account: tk.account, value: parseEther("2") });
    await w.arena.write.takeDuel([1n], { account: tk2.account, value: parseEther("2") });
    const duelStart = Number((await w.arena.read.duels([0n]))[7]);

    // The griefer writes an observation every second from the lock onwards (the most a pool can store),
    // while the rest of the arena carries on.
    let c: { salt: `0x${string}`; r: bigint } | undefined;
    let duelA = -1n;
    const done = new Set<string>();
    const once = (k: string, cond: boolean) => cond && !done.has(k) && done.add(k) !== undefined;
    const churnGas = await w.churn(w.pool, lock + 4270 - (await now()), async (t) => {
      if (once("enter", t >= lock + 5)) { // round r + 1 takes entries: carol DOWN, dave UP
        c = await seal(w.arena, 0n, carol, DOWN, "4");
        await seal(w.arena, 0n, dave, UP, "4");
      }
      if (once("sell1", t >= lock + 200) || once("sell2", t >= lock + 460)) await w.sellHype(w.pool, "800"); // HYPE falls during both rounds
      if (once("reveal", t >= end + 301)) await w.arena.write.reveal([0n, c!.r, DOWN, c!.salt], { account: carol.account }); // records round r + 1's prices
      if (once("duelA", t >= duelStart + 300 + 3590)) { // duel A: settled 10 s before its grace runs out, after ~3,900 churned observations
        duelA = await received(tk, () => w.arena.write.settleDuel([0n], { account: tk.account }));
      }
      if (once("grace", t >= end + 3600 - 3)) { // the last second of round r's grace: its prices are still readable
        const snap = await net("evm_snapshot");
        await w.arena.write.price([0n, r]);
        expect((await w.arena.read.rounds([0n, r]))[5]).to.equal(3);
        await net("evm_revert", [snap]);
        expect((await w.arena.read.rounds([0n, r]))[5]).to.equal(0); // left unrecorded on purpose
      }
    });
    // duel A settled normally: HYPE fell, the taker (UP) lost, the maker (DOWN) won
    expect(duelA).to.equal(0n);
    expect((await w.arena.read.duels([0n]))[4]).to.equal(2);

    // Round r: nobody recorded its prices within lock .. end + 1 h, and the griefer has since churned more
    // observations than the buffer holds. Only now does it void, and everyone gets their stake back.
    const [, , , revealEnd] = await w.arena.read.times([0n, r]);
    await until(Number(revealEnd) + 1);
    expect(await received(alice, () => w.arena.write.claim([0n, r], { account: alice.account }))).to.equal(parseEther("5"));
    expect((await w.arena.read.rounds([0n, r]))[5] & 4).to.equal(4);
    expect(await received(bob, () => w.arena.write.claim([0n, r], { account: bob.account }))).to.equal(parseEther("5"));

    // Round r + 1: carol's reveal recorded both prices in time, so the same churn changes nothing.
    const [, , , revealEnd2] = await w.arena.read.times([0n, c!.r]);
    await until(Number(revealEnd2) + 1);
    expect((await w.arena.read.outcome([0n, c!.r]))[0]).to.equal(DOWN);
    expect(await received(carol, () => w.arena.write.claim([0n, c!.r], { account: carol.account }))).to.equal(parseEther("7.92")); // 4 + 4 - 2%

    // Duel B: its price was never read during its grace period and is gone now: both stakes come back.
    const m0 = await w.pc.getBalance({ address: mk2.account.address });
    expect(await received(tk2, () => w.arena.write.settleDuel([1n], { account: tk2.account }))).to.equal(parseEther("2"));
    expect((await w.pc.getBalance({ address: mk2.account.address })) - m0).to.equal(parseEther("2"));

    // What the griefer spent to void round r: ~3,960 swaps. At Elysium's 0.5 gwei that is a few tenths of a
    // HYPE, and it only buys a refund the honest side could have prevented with one transaction.
    expect(done.size).to.equal(6);
    console.log(`      churn to void: ~${churnGas / 1_000_000n}M gas ≈ ${formatEther(churnGas * 500_000_000n)} HYPE at 0.5 gwei`);
  });
});
