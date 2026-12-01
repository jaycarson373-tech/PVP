# PVP

Players against players on Elysium. No house, no vault, no order book, and nobody can see your side.

**The arena.** Every market runs back-to-back rounds (5 min, 15 min, 1 h or 4 h). While a round is open you
stake HYPE on up or down, but only a hash of your side goes on chain, so no bot, whale or other player can
read which way the pot leans. Entries close, the round runs for one period, then you reveal. Revealed
winners split everything the losers staked, pro rata. Unrevealed stakes count as losing.

**Duels.** Post a side and a stake on a market; anyone can take the other side with an equal stake. After one
period, anyone settles it and the winner takes both stakes.

**Prices** are time-weighted average ticks from real Uniswap v3 or Ramses V3 WHYPE pools on Elysium, over
fixed windows (the last quarter of each period), so the result doesn't depend on when anyone calls. Markets
can ask about a coin priced in HYPE (any HYPE pool) or HYPE priced in a token (e.g. HYPE/USDC).

**Refunds.** A flat price, a price the pool can no longer report, or a round with no revealed winner refunds
everyone in full, fee-free. A duel with a flat or unreadable price refunds both players.

**Fee.** 2% of winnings, to an address fixed at deployment. No owner, no admin, no upgrades. Anyone can open
a market on a real WHYPE pool that remembers two periods of prices.

**Salts.** The site derives your secret salt from a wallet signature (deterministic for normal wallets), so
you can reveal from any device. It also keeps your side in local storage.

## Run it

```sh
npm install && npm --prefix web install
npm run compile      # contract + ABI/bytecode into web/src/generated
npm test             # fork tests against real Elysium pools (~2 min)
npm run build        # site in web/dist
```

Site env: `VITE_PVP` (arena address), `VITE_PVP_FROM` (its deploy block), `VITE_ELYSIUM_RPC` (optional).
Without `VITE_PVP` the site offers to deploy the arena from your wallet and asks for the fee address.

`scripts/e2e.cjs` drives the real site in a browser against a local fork: deploy, open a market, seal a side,
a rival seals the other, the price moves, reveal, claim, and a duel posted, taken and settled.

## Risks

- **Pool prices can be pushed.** A TWAP makes it expensive, not impossible. Thin pools are riskier; prefer deep ones.
- **Griefing a round into a refund.** Someone who rolls a pool's observation buffer before a round's price is recorded voids it (everyone is refunded). Entries and reveals record prices automatically; `price(m, r)` is public.
- **Lose your salt, lose your stake.** Reveal within six hours of the round's end.
- **Unaudited.** Stake only what you can lose.
