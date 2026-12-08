# PVP

Players against players on Elysium. No house, no vault, no order book, and nobody can see your side.

**Rounds.** Every market runs back-to-back rounds (5 min, 15 min, 1 h or 4 h). While a round is open you stake
HYPE on up or down, but only a hash of your side goes on chain. Entries close, the price runs for one period,
then you reveal. Revealed winners split everything the losers staked, pro rata, less 2%. Unrevealed stakes lose.

**Duels.** Post a side and a stake on a market; anyone can take the other side with an equal stake. One period
later anyone settles it and the winner takes both stakes, less 2% of the stake won.

**Fees burn $PVP.** The 2% accrues in the arena; `flushFees()` (anyone) sends it to `BurnEngine`, which can only
buy $PVP in its Montra Uniswap v4 pool and send it to `0x…dEaD` (min-out, per-run cap, cooldown, no withdraw).

## How prices work (and why rounds can't be griefed into refunds)

- Prices are time-weighted average ticks of a real Uniswap v3 / Ramses V3 WHYPE pool. A round's **start price**
  is the TWAP over `[lock, lock + window]` and its **end price** over `[end - window, end]`: both measured after
  entries close, so no entrant has seen either. Duels likewise start measuring when taken.
- `window` = period / 2 for 5 and 15 minute markets (150 s, 450 s), period / 4 for 1 h and 4 h (15 min, 1 h).
- **Depth gate** at `openMarket`: the last hour's harmonic-mean in-range liquidity (from the oracle, so it can't be
  faked with one block of liquidity), in HYPE: 20,000 for 5 min, 5,000 for 15 min, 1,000 for 1 h, 250 for 4 h.
  On today's Elysium, HYPE/USDC qualifies for every period, KNTQ/HYPE (~3–6k HYPE) only for 1 h and 4 h, and
  memecoin pools with a few hundred HYPE for nothing shorter than 4 h.
- **Readability guarantee.** A v3 pool writes at most one observation per block *timestamp*, and Elysium's ~0.1 s
  blocks share whole-second timestamps, so churning a pool adds at most one observation per second. A market
  takes stakes only once its pool's *current* cardinality is `period + 3600 + 60` (3,960 … 18,060), so both of a
  round's prices are readable from `lock` until `end + 1 h` however hard anyone churns. Anyone (and every entry,
  reveal and claim) can record them in that span. Only after it can an unrecorded, unreadable price void a
  round; a duel settle that can't read the price inside the grace period reverts instead of refunding.
  `openMarket` and `warm(m)` grow the pool's buffer, 600 slots (~13.5M gas) per call.

## Run it

```sh
npm install && npm --prefix web install
npm run compile      # contracts + ABIs into web/src/generated
npm test             # 30 fork tests against Elysium (pinned block, ~3 min)
npm run build        # site in web/dist
npm run e2e          # browser end-to-end on a local fork, screenshots in e2e-out/ (needs Playwright on NODE_PATH or installed)
node brand/render.cjs   # launch kit: brand/pvp-trailer.mp4, x-banner.png, x-avatar.png and web/public/og.png
```

Tests fork Elysium through `scripts/fork-proxy.cjs`, which answers storage reads of contracts created after the
fork block locally (otherwise growing a fresh pool's oracle on a fork costs ~0.2 s per slot).

## Deploy

```sh
# rehearse on a local fork first
REHEARSE=1 PVP_TOKEN=0x… npm run deploy:rehearse
# then for real: SIGNER=frame (hardware wallet via Frame) | keystore (KEYSTORE=~/.foundry/keystores/x) | env
SIGNER=frame PVP_TOKEN=0x… ENGINE_OPERATOR=0x… OPEN_MARKETS=1 WARM=1 npm run deploy
```

The script refuses any chain but 99901, checks that `PVP_TOKEN` is a Montra coin, deploys `BurnEngine` then
`PvpArena`, opens the launch markets that pass the depth gate, warms their oracles, and writes
`deployments/elysium.json` plus the site env. No key is ever read from the repo.

Site env: `VITE_PVP`, `VITE_PVP_FROM` (deploy block), `VITE_BURN_ENGINE`, `VITE_PVP_TOKEN`, `VITE_ELYSIUM_RPC`
(optional). Without `VITE_PVP` the site runs in pre-launch mode with live pool prices. For previews,
`?arena=0x…&engine=0x…&token=0x…&from=N` overrides the addresses in that browser.

## Risks

- **Unaudited.** Tested on a fork, not audited.
- **Prices can be pushed.** Depth gates and long windows raise the cost of moving a TWAP; they don't remove it.
  Liquidity can also leave a pool after its market opens.
- **Lose your salt, lose your stake.** Reveal within six hours of the round's end (ideally the first hour).
- **BurnEngine owner** can change the operator (who triggers burns); nobody can withdraw from it.

## Credits

- Hero photograph: a fencing bout in Rio de Janeiro by [Micaela Parente](https://unsplash.com/@mparente) on [Unsplash](https://unsplash.com/photos/YGgKE6aHaUw) (Unsplash License). Self-hosted as AVIF/WebP in `web/public/img`; `piste-cut-*` is the fencers and piste cut out of the same frame so they stand in front of the wordmark.
- Type: [Gloock](https://github.com/duartp/gloock) and [Archivo](https://github.com/Omnibus-Type/Archivo), SIL Open Font License, self-hosted in `web/public/fonts`.
