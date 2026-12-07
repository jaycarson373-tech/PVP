// Chain access shared by every view: clients, addresses, ABIs, price math and formatting.
import { createPublicClient, http, defineChain, parseAbi, formatEther, type Address } from 'viem';
import { pvpAbi, burnAbi } from './generated/abi';
export { pvpAbi, burnAbi };

export const RPC = import.meta.env.VITE_ELYSIUM_RPC || 'https://rpc.elysium.kinetiq.xyz';
export const EXPLORER = 'https://elysium.kinetiq.xyz';
export const elysium = defineChain({
  id: 99901,
  name: 'Elysium',
  nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
  blockExplorers: { default: { name: 'Elysium explorer', url: EXPLORER } },
  contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } },
});
export const pc = createPublicClient({ chain: elysium, transport: http(RPC), batch: { multicall: { wait: 16 } } });

const store = {
  get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};
export { store };

// Deployment: build-time env, or (for local forks and previews) ?arena=0x…&engine=0x…&from=N, remembered.
const q = new URLSearchParams(location.search);
for (const [k, s] of [['arena', 'pvp:arena'], ['engine', 'pvp:engine'], ['from', 'pvp:from'], ['token', 'pvp:token']] as const) {
  const v = q.get(k);
  if (v) store.set(s, v);
}
const isAddr = (s: string | null | undefined): s is Address => !!s && /^0x[0-9a-fA-F]{40}$/.test(s);
const pick = (env: string | undefined, key: string) => (isAddr(env) ? env : isAddr(store.get(key)) ? (store.get(key) as Address) : undefined);
export const ARENA = pick(import.meta.env.VITE_PVP, 'pvp:arena');
export const ENGINE = pick(import.meta.env.VITE_BURN_ENGINE, 'pvp:engine');
export const TOKEN = pick(import.meta.env.VITE_PVP_TOKEN, 'pvp:token');
export const ARENA_FROM = BigInt(import.meta.env.VITE_PVP_FROM || store.get('pvp:from') || 0);

export const WHYPE: Address = '0xbA876237B0F021A6c6D852d6c26E107997cC5E81';
export const DEAD: Address = '0x000000000000000000000000000000000000dEaD';
/** Pools the launch markets use (and the pre-launch preview shows). */
export const PRESETS: { name: string; pool: Address; hypeMeasured: boolean; periods: number[] }[] = [
  { name: 'HYPE / USDC', pool: '0xd329b88ba62483918c3f6c9421178345cf9eebc2', hypeMeasured: true, periods: [300, 900, 3600, 14400] },
  { name: 'KNTQ / HYPE', pool: '0xde07161f99a7c01c56f602e73f31918cbdac9bbc', hypeMeasured: false, periods: [3600, 14400] },
];
export const UP = 1, DOWN = 2;
export const FEE_BPS = 200n;
export const PERIODS = [300, 900, 3600, 14400];
export const windowOf = (p: number) => (p <= 900 ? p / 2 : p / 4);
export const minDepth = (p: number) => (p === 300 ? 20000 : p === 900 ? 5000 : p === 3600 ? 1000 : 250);
export const PRICE_GRACE = 3600;
export const REVEAL = 6 * 3600;

export const erc20 = parseAbi([
  'function symbol() view returns (string)', 'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)', 'function balanceOf(address) view returns (uint256)',
]);
export const poolAbi = parseAbi([
  'function token0() view returns (address)', 'function token1() view returns (address)',
  'function observe(uint32[]) view returns (int56[], uint160[])',
]);

// ------------------------------------------------------------------ time: follow the chain's clock
let offset = 0;
export const syncClock = async () => { const b = await pc.getBlock(); offset = Number(b.timestamp) - Date.now() / 1000; return b; };
export const nowS = () => Math.floor(Date.now() / 1000 + offset);

// ------------------------------------------------------------------ prices
export type PoolInfo = { pool: Address; hypeIs0: boolean; hypeMeasured: boolean; sym: string; dec: number; label: string };
const poolCache = new Map<string, Promise<PoolInfo>>();
export function poolInfo(pool: Address, hypeMeasured: boolean): Promise<PoolInfo> {
  const k = `${pool}:${hypeMeasured}`.toLowerCase();
  if (!poolCache.has(k)) {
    poolCache.set(k, (async () => {
      const t0 = await pc.readContract({ address: pool, abi: poolAbi, functionName: 'token0' });
      const hypeIs0 = t0.toLowerCase() === WHYPE.toLowerCase();
      const token = hypeIs0 ? await pc.readContract({ address: pool, abi: poolAbi, functionName: 'token1' }) : t0;
      const [sym, dec] = await Promise.all([
        pc.readContract({ address: token, abi: erc20, functionName: 'symbol' }).catch(() => '???'),
        pc.readContract({ address: token, abi: erc20, functionName: 'decimals' }).catch(() => 18),
      ]);
      const s = String(sym).replace(/[^\w.$-]/g, '').slice(0, 10) || '???';
      return { pool, hypeIs0, hypeMeasured, sym: s, dec: Number(dec), label: hypeMeasured ? `HYPE / ${s}` : `${s} / HYPE` };
    })().catch((e) => { poolCache.delete(k); throw e; }));
  }
  return poolCache.get(k)!;
}

/** Human price for the market's question: HYPE in the token, or the token in HYPE. */
export function priceAt(p: PoolInfo, tick: number): number {
  const raw = Math.pow(1.0001, tick); // token1 per token0, raw units
  const tokenPerHype = (p.hypeIs0 ? raw : 1 / raw) * 10 ** (18 - p.dec);
  return p.hypeMeasured ? tokenPerHype : 1 / tokenPerHype;
}

/**
 * The last hour of a pool in 12 five-minute TWAP steps plus the live tick, from one observe() call.
 * Returns undefined if the pool can't answer (too little history).
 */
export async function sparkTicks(pool: Address): Promise<{ ticks: number[]; now: number } | undefined> {
  const ago = Array.from({ length: 13 }, (_, i) => 3600 - i * 300); // 3600 … 300, 0
  ago.push(1);
  try {
    const [cum] = await pc.readContract({ address: pool, abi: poolAbi, functionName: 'observe', args: [ago] });
    const ticks: number[] = [];
    for (let i = 1; i < 13; i++) ticks.push(Math.floor(Number(cum[i] - cum[i - 1]) / 300));
    return { ticks, now: Number(cum[12] - cum[13]) }; // the live tick: a 1-second TWAP ending now
  } catch { return undefined; }
}

// ------------------------------------------------------------------ formatting
export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const hype = (wei: bigint, d = 3) => {
  const n = Number(formatEther(wei));
  if (n === 0) return '0';
  if (Math.abs(n) < 0.001) return '<0.001';
  return n.toLocaleString('en-US', { maximumFractionDigits: d });
};
export const num = (n: number) => (!isFinite(n) ? '–' : n >= 1000 ? n.toLocaleString('en-US', { maximumFractionDigits: 2 }) : n >= 1 ? n.toFixed(4) : n.toPrecision(4));
export const compact = (n: number) => (n >= 1e9 ? (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : n.toFixed(n < 10 ? 2 : 0));
export const pct = (x: number) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(2)}%`;
export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
export const span = (s: number) => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}`;
};
export const periodName = (p: number) => (p === 300 ? '5 min' : p === 900 ? '15 min' : p === 3600 ? '1 hour' : '4 hours');
export const periodShort = (p: number) => (p === 300 ? '5m' : p === 900 ? '15m' : p === 3600 ? '1h' : '4h');
export const errText = (e: unknown) => {
  const x = e as { shortMessage?: string; message?: string; cause?: { data?: { errorName?: string } } };
  const name = x.cause?.data?.errorName;
  return (name ? `${name}: ` : '') + (x.shortMessage ?? x.message ?? String(e)).split('\n')[0];
};
export const link = (a: string, text = short(a)) => `<a class="mono" href="${EXPLORER}/address/${a}" target="_blank" rel="noopener">${esc(text)}</a>`;

/** Inline SVG sparkline. */
export function spark(values: number[], w = 120, h = 34): string {
  if (values.length < 2) return '';
  const lo = Math.min(...values), hi = Math.max(...values), r = hi - lo || 1;
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * w).toFixed(1)},${(h - 3 - ((v - lo) / r) * (h - 6)).toFixed(1)}`).join(' ');
  const up = values[values.length - 1] >= values[0];
  return `<svg class="spark ${up ? 'up' : 'dn'}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.6" vector-effect="non-scaling-stroke" stroke-linejoin="round"/></svg>`;
}

/** The arena's deploy block: from the env, or found once by binary search over its code and remembered. */
let fromBlock: Promise<bigint> | undefined;
export function arenaFrom(): Promise<bigint> {
  if (!fromBlock) fromBlock = (async () => {
    if (ARENA_FROM > 0n || !ARENA) return ARENA_FROM;
    const k = `pvp:from:${ARENA}`.toLowerCase();
    if (store.get(k)) return BigInt(store.get(k)!);
    let lo = 0n, hi = await pc.getBlockNumber();
    while (lo < hi) {
      const mid = (lo + hi) / 2n;
      const code = await pc.getCode({ address: ARENA, blockNumber: mid }).catch(() => undefined);
      if (code && code !== '0x') hi = mid; else lo = mid + 1n;
    }
    store.set(k, String(lo));
    return lo;
  })();
  return fromBlock;
}

/** getLogs over the arena's whole life, in chunks the RPC accepts. */
export async function logsSince<T>(fn: (from: bigint, to: bigint) => Promise<T[]>): Promise<T[]> {
  const [from, head] = await Promise.all([arenaFrom(), pc.getBlockNumber()]);
  const out: T[] = [];
  const step = 500_000n;
  for (let f = from; f <= head; f += step + 1n) out.push(...(await fn(f, f + step > head ? head : f + step)));
  return out;
}
