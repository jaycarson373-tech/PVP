// Everything the views show, read from Elysium (or a local fork) and kept in one place.
import type { Address } from 'viem';
import {
  pc, pvpAbi, burnAbi, erc20, ARENA, ENGINE, TOKEN, DEAD, PRESETS, UP, REVEAL, nowS, poolInfo, sparkTicks, logsSince,
  type PoolInfo,
} from './chain';
import { account } from './wallet';

export type Market = PoolInfo & {
  id: number; period: number; window: number; epoch0: number; live: boolean;
  ready: boolean; card: number; next: number; need: number; spark?: number[]; tick?: number;
};
export type Round = { total: bigint; up: bigint; down: bigint; tickLock: number; tickEnd: number; flags: number };
export type Duel = {
  id: number; maker: Address; taker: Address; market: number; makerUp: boolean; state: number;
  stake: bigint; deadline: number; start: number; tick0: number; tick1: number;
};
export type Mine = { m: number; r: bigint; stake: bigint; side: number; claimed: boolean; end: number; revealEnd: number; winner: number; flags: number };
export type Burn = {
  feesPending: bigint; feesFlushed: bigint; engineBal?: bigint; spent?: bigint; burned?: bigint; runs?: bigint; lastRun?: number;
  maxPerRun?: bigint; cooldown?: number; staleAfter?: number; operator?: Address; sym?: string; supply?: bigint; dead?: bigint;
};
export type Leader = { who: Address; net: bigint; wins: number; volume: bigint };
export type Past = { m: number; r: bigint; round: Round; winner: number; winPool: bigint; losePool: bigint; end: number };

export const S = {
  markets: [] as Market[],
  rounds: new Map<string, Round>(),
  duels: [] as Duel[],
  duelCount: 0,
  mine: [] as Mine[],
  burn: undefined as Burn | undefined,
  leaders: [] as Leader[],
  history: [] as Past[],
  loaded: false,
  error: '',
};
export const key = (m: number, r: bigint) => `${m}:${r}`;
export const roundNow = (mk: Market) => BigInt(Math.max(0, Math.floor((nowS() - mk.epoch0) / mk.period)));
export const lockOf = (mk: Market, r: bigint) => mk.epoch0 + (Number(r) + 1) * mk.period;
const toRound = (x: readonly [bigint, bigint, bigint, number, number, number]): Round => ({ total: x[0], up: x[1], down: x[2], tickLock: x[3], tickEnd: x[4], flags: x[5] });

async function withSpark(p: PoolInfo) {
  const s = await sparkTicks(p.pool);
  return s ? { spark: s.ticks, tick: s.now } : {};
}

export async function loadMarkets() {
  if (!ARENA) {
    // pre-launch: the launch markets, with live prices straight from their pools
    const out: Market[] = [];
    await Promise.all(PRESETS.map(async (pr) => {
      const info = await poolInfo(pr.pool, pr.hypeMeasured);
      const sp = await withSpark(info);
      for (const period of pr.periods) out.push({ ...info, ...sp, id: -1, period, window: period <= 900 ? period / 2 : period / 4, epoch0: 0, live: false, ready: false, card: 0, next: 0, need: 0 });
    }));
    S.markets = out.sort((a, b) => a.period - b.period || a.label.localeCompare(b.label));
    return;
  }
  const arena = ARENA;
  const n = Number(await pc.readContract({ address: arena, abi: pvpAbi, functionName: 'marketCount' }));
  const ms = await Promise.all(Array.from({ length: n }, async (_, i) => {
    const [mk, rd] = await Promise.all([
      pc.readContract({ address: arena, abi: pvpAbi, functionName: 'markets', args: [BigInt(i)] }),
      pc.readContract({ address: arena, abi: pvpAbi, functionName: 'ready', args: [BigInt(i)] }),
    ]);
    const [pool, , hypeMeasured, period, window, epoch0] = mk;
    const info = await poolInfo(pool, hypeMeasured);
    return { ...info, id: i, period, window, epoch0: Number(epoch0), live: true, ready: rd[0], card: rd[1], next: rd[2], need: rd[3] } as Market;
  }));
  // one spark per pool
  const sparks = new Map<string, Promise<{ spark?: number[]; tick?: number }>>();
  for (const m of ms) if (!sparks.has(m.pool)) sparks.set(m.pool, withSpark(m));
  for (const m of ms) Object.assign(m, await sparks.get(m.pool)!);
  // the open round and the running one
  await Promise.all(ms.map(async (m) => {
    const r = roundNow(m);
    const want = r > 0n ? [r, r - 1n] : [r];
    const got = await Promise.all(want.map((x) => pc.readContract({ address: ARENA!, abi: pvpAbi, functionName: 'rounds', args: [BigInt(m.id), x] })));
    want.forEach((x, j) => S.rounds.set(key(m.id, x), toRound(got[j])));
  }));
  S.markets = ms;
}

export async function loadDuels() {
  if (!ARENA) { S.duels = []; return; }
  const n = Number(await pc.readContract({ address: ARENA, abi: pvpAbi, functionName: 'duelCount' }));
  const ids = Array.from({ length: Math.min(n, 80) }, (_, i) => n - 1 - i);
  const ds = await Promise.all(ids.map((i) => pc.readContract({ address: ARENA!, abi: pvpAbi, functionName: 'duels', args: [BigInt(i)] })));
  S.duelCount = n;
  S.duels = ds.map((d, j) => ({
    id: ids[j], maker: d[0], taker: d[1], market: d[2], makerUp: d[3], state: d[4], stake: d[5],
    deadline: Number(d[6]), start: Number(d[7]), tick0: d[8], tick1: d[9],
  }));
}

export async function loadBurn() {
  const b: Burn = { feesPending: 0n, feesFlushed: 0n };
  const arena = ARENA, engine = ENGINE;
  if (arena) {
    [b.feesPending, b.feesFlushed] = await Promise.all([
      pc.readContract({ address: arena, abi: pvpAbi, functionName: 'feesPending' }),
      pc.readContract({ address: arena, abi: pvpAbi, functionName: 'feesFlushed' }),
    ]);
  }
  if (engine) {
    const r = (fn: 'totalHypeSpent' | 'totalBurned' | 'runs' | 'lastRun' | 'maxPerRun' | 'cooldown' | 'staleAfter') => pc.readContract({ address: engine, abi: burnAbi, functionName: fn });
    const [spent, burned, runs, lastRun, maxPerRun, cooldown, staleAfter, operator, token, bal] = await Promise.all([
      r('totalHypeSpent'), r('totalBurned'), r('runs'), r('lastRun'), r('maxPerRun'), r('cooldown'), r('staleAfter'),
      pc.readContract({ address: engine, abi: burnAbi, functionName: 'operator' }),
      pc.readContract({ address: engine, abi: burnAbi, functionName: 'token' }),
      pc.getBalance({ address: engine }),
    ]);
    Object.assign(b, { spent, burned, runs, lastRun: Number(lastRun), maxPerRun, cooldown: Number(cooldown), staleAfter: Number(staleAfter), operator, engineBal: bal });
    const tok = (TOKEN ?? token) as Address;
    const [sym, supply, dead] = await Promise.all([
      pc.readContract({ address: tok, abi: erc20, functionName: 'symbol' }).catch(() => 'PVP'),
      pc.readContract({ address: tok, abi: erc20, functionName: 'totalSupply' }).catch(() => 0n),
      pc.readContract({ address: tok, abi: erc20, functionName: 'balanceOf', args: [DEAD] }).catch(() => 0n),
    ]);
    Object.assign(b, { sym: String(sym).slice(0, 12), supply, dead });
  }
  S.burn = b;
}

export async function loadMine() {
  if (!ARENA || !account) { S.mine = []; return; }
  const me = account;
  const logs = await logsSince((fromBlock, toBlock) => pc.getContractEvents({ address: ARENA!, abi: pvpAbi, eventName: 'Entered', args: { player: me }, fromBlock, toBlock }));
  const seen = new Map<string, { m: number; r: bigint }>();
  for (const l of logs) seen.set(key(Number(l.args.market), l.args.round!), { m: Number(l.args.market), r: l.args.round! });
  const items = [...seen.values()].reverse().slice(0, 40);
  S.mine = await Promise.all(items.map(async ({ m, r }) => {
    const [e, t, o, rd] = await Promise.all([
      pc.readContract({ address: ARENA!, abi: pvpAbi, functionName: 'entries', args: [BigInt(m), r, me] }),
      pc.readContract({ address: ARENA!, abi: pvpAbi, functionName: 'times', args: [BigInt(m), r] }),
      pc.readContract({ address: ARENA!, abi: pvpAbi, functionName: 'outcome', args: [BigInt(m), r] }),
      pc.readContract({ address: ARENA!, abi: pvpAbi, functionName: 'rounds', args: [BigInt(m), r] }),
    ]);
    return { m, r, stake: e[0], side: e[2], claimed: e[3], end: Number(t[2]), revealEnd: Number(t[3]), winner: o[0], flags: rd[5] };
  }));
}

export async function loadBoard() {
  if (!ARENA) { S.leaders = []; S.history = []; return; }
  const ev = <N extends 'Entered' | 'Revealed' | 'Claimed' | 'DuelSettled' | 'DuelTaken' | 'DuelMade'>(eventName: N) =>
    logsSince((fromBlock, toBlock) => pc.getContractEvents({ address: ARENA!, abi: pvpAbi, eventName, fromBlock, toBlock }));
  const [entered, revealed, claimed, settled, taken, made] = await Promise.all([ev('Entered'), ev('Revealed'), ev('Claimed'), ev('DuelSettled'), ev('DuelTaken'), ev('DuelMade')]);
  const L = new Map<string, Leader>();
  const get = (a: Address) => { const k = a.toLowerCase(); if (!L.has(k)) L.set(k, { who: a, net: 0n, wins: 0, volume: 0n }); return L.get(k)!; };
  for (const l of entered) get(l.args.player!).volume += l.args.stake!;
  for (const l of claimed) {
    const p = get(l.args.player!);
    const gain = l.args.paid! - l.args.stake!;
    p.net += gain;
    if (gain > 0n) p.wins++;
  }
  const duelStake = new Map<string, bigint>(), duelMaker = new Map<string, Address>(), duelTaker = new Map<string, Address>();
  for (const l of made) { duelStake.set(String(l.args.id), l.args.stake!); duelMaker.set(String(l.args.id), l.args.maker!); get(l.args.maker!); }
  for (const l of taken) { duelTaker.set(String(l.args.id), l.args.taker!); }
  for (const [id, st] of duelStake) { if (duelTaker.has(id)) { get(duelMaker.get(id)!).volume += st; get(duelTaker.get(id)!).volume += st; } }
  for (const l of settled) {
    const id = String(l.args.id), st = duelStake.get(id) ?? 0n;
    if (l.args.winner && l.args.winner !== '0x0000000000000000000000000000000000000000') {
      const w = get(l.args.winner);
      w.net += l.args.paid! - st;
      w.wins++;
      const loser = duelMaker.get(id)?.toLowerCase() === l.args.winner.toLowerCase() ? duelTaker.get(id) : duelMaker.get(id);
      if (loser) get(loser).net -= st;
    }
  }
  // round losses: stakes on the losing side (or never revealed) of rounds whose reveal window has closed
  const staked = new Map<string, Map<string, { who: Address; stake: bigint }>>();
  for (const l of entered) {
    const k = key(Number(l.args.market), l.args.round!);
    if (!staked.has(k)) staked.set(k, new Map());
    const per = staked.get(k)!, w = l.args.player!.toLowerCase();
    per.set(w, { who: l.args.player!, stake: (per.get(w)?.stake ?? 0n) + l.args.stake! });
  }
  const sideOf = new Map<string, number>();
  for (const l of revealed) sideOf.set(`${key(Number(l.args.market), l.args.round!)}:${l.args.player!.toLowerCase()}`, l.args.side!);
  const final = [...staked.keys()].filter((k) => { const [m, r] = k.split(':'); const mk = S.markets[Number(m)]; return mk && lockOf(mk, BigInt(r)) + mk.period + REVEAL <= nowS(); }).slice(-300);
  const outs = await Promise.all(final.map((k) => { const [m, r] = k.split(':'); return pc.readContract({ address: ARENA!, abi: pvpAbi, functionName: 'outcome', args: [BigInt(m), BigInt(r)] }); }));
  final.forEach((k, i) => {
    const winner = outs[i][0];
    if (!winner) return;
    for (const [w, x] of staked.get(k)!) if (sideOf.get(`${k}:${w}`) !== winner) get(x.who).net -= x.stake;
  });
  S.leaders = [...L.values()].filter((x) => x.volume > 0n).sort((a, b) => (b.net > a.net ? 1 : b.net < a.net ? -1 : b.volume > a.volume ? 1 : -1)).slice(0, 25);
  // recent rounds that had stakes and have finished running
  const rs = new Map<string, { m: number; r: bigint }>();
  for (const l of entered) rs.set(key(Number(l.args.market), l.args.round!), { m: Number(l.args.market), r: l.args.round! });
  const done = [...rs.values()].filter(({ m, r }) => { const mk = S.markets[m]; return mk && lockOf(mk, r) + mk.period <= nowS(); }).reverse().slice(0, 24);
  S.history = await Promise.all(done.map(async ({ m, r }) => {
    const [rd, o] = await Promise.all([
      pc.readContract({ address: ARENA!, abi: pvpAbi, functionName: 'rounds', args: [BigInt(m), r] }),
      pc.readContract({ address: ARENA!, abi: pvpAbi, functionName: 'outcome', args: [BigInt(m), r] }),
    ]);
    const mk = S.markets[m];
    return { m, r, round: toRound(rd), winner: o[0], winPool: o[1], losePool: o[2], end: lockOf(mk, r) + mk.period };
  }));
}

export const isUp = (side: number) => side === UP;
