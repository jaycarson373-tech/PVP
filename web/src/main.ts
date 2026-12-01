import {
  createPublicClient, createWalletClient, custom, http, defineChain, parseAbi, parseAbiItem, parseEther, formatEther,
  encodeAbiParameters, keccak256, toHex, type Address, type Hex,
} from 'viem';
import { pvpAbi, pvpBytecode } from './generated/pvp';
import './field';

const elysium = defineChain({ id: 99901, name: 'Elysium', nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 }, rpcUrls: { default: { http: [import.meta.env.VITE_ELYSIUM_RPC || 'https://rpc.elysium.kinetiq.xyz'] } } });
const pc = createPublicClient({ chain: elysium, transport: http() });
const WHYPE: Address = '0xbA876237B0F021A6c6D852d6c26E107997cC5E81';
const UNI: Address = '0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f';
const RAMSES: Address = '0x29cd8852FF040CfE74fb20277A121eD1293AFb41';
const PRESETS: { name: string; pool: Address; hypeMeasured: boolean }[] = [
  { name: 'HYPE / USDC', pool: '0xd329b88ba62483918c3f6c9421178345cf9eebc2', hypeMeasured: true },
  { name: 'KNTQ / HYPE', pool: '0xde07161f99a7c01c56f602e73f31918cbdac9bbc', hypeMeasured: false },
  { name: 'PERPME / HYPE', pool: '0x5b34f4548e931567db20a511d4bc205fcd7fce68', hypeMeasured: false },
];
const UP = 1, DOWN = 2;
let ARENA = (import.meta.env.VITE_PVP || localStorage.getItem('pvp:arena') || '') as Address | '';

const erc20 = parseAbi(['function symbol() view returns (string)', 'function decimals() view returns (uint8)']);
const poolAbi = parseAbi(['function token0() view returns (address)', 'function token1() view returns (address)', 'function increaseObservationCardinalityNext(uint16)']);
const enteredEvent = parseAbiItem('event Entered(uint256 indexed market, uint256 indexed round, address indexed player, uint256 stake)');

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const hype = (wei: bigint, d = 3) => { const n = Number(formatEther(wei)); return n === 0 ? '0' : n.toLocaleString(undefined, { maximumFractionDigits: d }); };
const num = (n: number) => (n >= 1000 ? n.toLocaleString(undefined, { maximumFractionDigits: 2 }) : n >= 1 ? n.toFixed(4) : n.toPrecision(4));
const errText = (e: unknown) => (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;
let chainOffset = 0; // block time minus this computer's clock, so countdowns follow the chain
const nowS = () => Math.floor(Date.now() / 1000 + chainOffset);
const span = (s: number) => { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return h ? `${h}h ${m}m` : m ? `${m}m ${String(x).padStart(2, '0')}s` : `${x}s`; };
const store = { get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } } };

// ------------------------------------------------------------------ wallet
type Eth = { request: (a: { method: string; params?: unknown[] }) => Promise<unknown> };
const eth = (window as unknown as { ethereum?: Eth }).ethereum;
let account: Address | undefined;
async function connect(): Promise<Address> {
  if (!eth) throw new Error('No wallet found. Install a browser wallet that supports Elysium.');
  const [a] = (await eth.request({ method: 'eth_requestAccounts' })) as Address[];
  try { await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: toHex(99901) }] }); }
  catch { await eth.request({ method: 'wallet_addEthereumChain', params: [{ chainId: toHex(99901), chainName: 'Elysium', nativeCurrency: elysium.nativeCurrency, rpcUrls: elysium.rpcUrls.default.http, blockExplorerUrls: ['https://elysium.kinetiq.xyz'] }] }); }
  account = a;
  $('connect').textContent = `${a.slice(0, 6)}…${a.slice(-4)}`;
  loadMine();
  return a;
}
const me = async () => account ?? (await connect());
const wallet = () => createWalletClient({ chain: elysium, transport: custom(eth!) });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function send(req: any) {
  const { request } = await pc.simulateContract(req);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const hash = await wallet().writeContract(request as any);
  const r = await pc.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`Transaction failed: ${hash}`);
  return r;
}
$('connect').onclick = () => connect().catch((e) => alert(errText(e)));

// ------------------------------------------------------------------ salts: derived from a wallet signature, so any device can reveal
async function saltFor(m: number, r: bigint): Promise<Hex> {
  const a = await me();
  const k = `pvp:sig:${ARENA}:${m}:${r}:${a}`.toLowerCase();
  let sig = store.get(k) as Hex | null;
  if (!sig) {
    sig = await wallet().signMessage({ account: a, message: `PVP sealed side\narena ${ARENA}\nmarket ${m}\nround ${r}\n\nSigning this only creates your secret salt. It costs nothing.` });
    store.set(k, sig);
  }
  return keccak256(sig);
}
const commitOf = (side: number, salt: Hex, player: Address, m: number, r: bigint) =>
  keccak256(encodeAbiParameters([{ type: 'uint8' }, { type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }], [side, salt, player, BigInt(m), r]));

// ------------------------------------------------------------------ markets
type Market = { id: number; pool: Address; hypeIs0: boolean; hypeMeasured: boolean; period: number; window: number; epoch0: number; sym: string; dec: number; tick: number; label: string };
let markets: Market[] = [];

async function spotTick(pool: Address): Promise<number> {
  const r = await pc.call({ to: pool, data: '0x3850c7bd' });
  return Number(BigInt.asIntN(24, BigInt('0x' + r.data!.slice(66, 130))));
}
/** Human price for the market's question: HYPE in the token, or the token in HYPE. */
function priceAt(m: Market, tick: number): number {
  const raw = Math.pow(1.0001, tick); // token1 per token0, raw units
  const tokenPerHype = (m.hypeIs0 ? raw : 1 / raw) * 10 ** (18 - m.dec);
  return m.hypeMeasured ? tokenPerHype : 1 / tokenPerHype;
}

async function loadMarkets() {
  if (!ARENA) { $('nodeploy').hidden = false; $('markets').innerHTML = '<p class="muted">PVP is not deployed on this site yet.</p>'; $('du-list').textContent = '—'; return; }
  $('addr').innerHTML = `<a href="https://elysium.kinetiq.xyz/address/${ARENA}" target="_blank" rel="noopener">${ARENA}</a>`;
  try {
    const blk = await pc.getBlock();
    chainOffset = Number(blk.timestamp) - Date.now() / 1000;
    const n = Number(await pc.readContract({ address: ARENA, abi: pvpAbi, functionName: 'marketCount' }));
    const next: Market[] = [];
    for (let i = 0; i < n; i++) {
      const [pool, hypeIs0, hypeMeasured, period, window, epoch0] = await pc.readContract({ address: ARENA, abi: pvpAbi, functionName: 'markets', args: [BigInt(i)] });
      const token = (await pc.readContract({ address: pool, abi: poolAbi, functionName: hypeIs0 ? 'token1' : 'token0' })) as Address;
      const [sym, dec, tick] = await Promise.all([
        pc.readContract({ address: token, abi: erc20, functionName: 'symbol' }).catch(() => '???'),
        pc.readContract({ address: token, abi: erc20, functionName: 'decimals' }).catch(() => 18),
        spotTick(pool),
      ]);
      const s = String(sym).slice(0, 12);
      next.push({ id: i, pool, hypeIs0, hypeMeasured, period: Number(period), window: Number(window), epoch0: Number(epoch0), sym: s, dec: Number(dec), tick, label: hypeMeasured ? `HYPE / ${s}` : `${s} / HYPE` });
    }
    markets = next;
    $('s-markets').textContent = String(markets.length);
    $('du-market').innerHTML = markets.map((m) => `<option value="${m.id}">${esc(m.label)} · ${span(m.period)}</option>`).join('');
    await renderMarkets();
    loadDuels();
  } catch (e) { $('markets').innerHTML = `<p class="muted">Could not read the arena: ${esc(errText(e).slice(0, 160))}</p>`; }
}

const pickSide = new Map<number, number>();
const stakeVal = new Map<number, string>();
const msgs = new Map<number, { round: bigint; text: string }>();
let busy = 0; // don't redraw cards while a transaction is in flight
async function renderMarkets() {
  if (busy) return;
  if (!markets.length) { $('markets').innerHTML = '<p class="muted">No markets yet. Open one below.</p>'; $('s-pot').textContent = '0'; return; }
  let pot = 0n;
  const cards = await Promise.all(markets.map(async (m) => {
    const r = BigInt(Math.floor((nowS() - m.epoch0) / m.period));
    const lock = m.epoch0 + (Number(r) + 1) * m.period;
    const [cur, prev] = await Promise.all([
      pc.readContract({ address: ARENA as Address, abi: pvpAbi, functionName: 'rounds', args: [BigInt(m.id), r] }),
      r > 0n ? pc.readContract({ address: ARENA as Address, abi: pvpAbi, functionName: 'rounds', args: [BigInt(m.id), r - 1n] }) : Promise.resolve(undefined),
    ]);
    pot += cur[0];
    const mine = account ? await pc.readContract({ address: ARENA as Address, abi: pvpAbi, functionName: 'entries', args: [BigInt(m.id), r, account] }) : undefined;
    const side = pickSide.get(m.id) ?? UP;
    const elapsed = 1 - (lock - nowS()) / m.period;
    let running = '';
    if (prev && prev[0] > 0n && prev[5] & 1) {
      const p0 = priceAt(m, prev[3]), p1 = priceAt(m, m.tick);
      const ch = (p1 / p0 - 1) * 100;
      running = `<div class="clock"><span>Round ${Number(r) - 1} running · ${hype(prev[0])} HYPE sealed</span><b class="${ch >= 0 ? 'up' : 'dn'}">${ch >= 0 ? '▲' : '▼'} ${Math.abs(ch).toFixed(2)}% so far</b></div>`;
    }
    return `<article class="card">
      <div class="title"><b>${esc(m.label)}</b><span class="muted small">${span(m.period)} rounds</span></div>
      <div class="price">${num(priceAt(m, m.tick))}</div>
      <div class="clock"><span>Round ${r} · entries close in</span><b data-count="${lock}">${span(lock - nowS())}</b></div>
      <div class="meter"><i style="width:${Math.min(100, Math.max(0, elapsed * 100)).toFixed(1)}%"></i></div>
      <div class="sealed">${hype(cur[0])} HYPE in · sides sealed</div>
      ${running}
      <div class="pick"><button class="side up ${side === UP ? 'on' : ''}" data-m="${m.id}" data-side="${UP}">▲ Up</button><button class="side dn ${side === DOWN ? 'on' : ''}" data-m="${m.id}" data-side="${DOWN}">▼ Down</button></div>
      <div class="enter"><input type="number" min="0.01" step="0.01" value="${esc(stakeVal.get(m.id) ?? '0.5')}" id="stake-${m.id}" data-stake="${m.id}" aria-label="Stake in HYPE" /><button class="btn ${side === DOWN ? 'pink' : ''}" data-enter="${m.id}">Seal it</button></div>
      ${mine && mine[0] > 0n ? `<p class="small muted">You're in with ${hype(mine[0])} HYPE (sealed).</p>` : ''}
      <p class="small mono" id="msg-${m.id}">${esc(msgs.get(m.id)?.round === r ? msgs.get(m.id)!.text : '')}</p>
    </article>`;
  }));
  $('markets').innerHTML = cards.join('');
  $('s-pot').textContent = hype(pot, 2);
}

$('markets').addEventListener('input', (e) => {
  const t = e.target as HTMLInputElement;
  if (t.dataset.stake) stakeVal.set(Number(t.dataset.stake), t.value);
});
$('markets').addEventListener('click', async (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (!b) return;
  if (b.dataset.side) { pickSide.set(Number(b.dataset.m), Number(b.dataset.side)); renderMarkets(); return; }
  if (!b.dataset.enter) return;
  const m = Number(b.dataset.enter);
  const el = $(`msg-${m}`);
  const mk = markets[m];
  const roundNow = BigInt(Math.floor((nowS() - mk.epoch0) / mk.period));
  const msg = { set textContent(v: string) { msgs.set(m, { round: roundNow, text: v }); el.textContent = v; } };
  busy++;
  try {
    const a = await me();
    const r = BigInt(Math.floor((nowS() - mk.epoch0) / mk.period));
    const sideKey = `pvp:side:${ARENA}:${m}:${r}:${a}`.toLowerCase();
    const prior = store.get(sideKey);
    const side = prior ? Number(prior) : pickSide.get(m) ?? UP;
    if (prior && Number(prior) !== (pickSide.get(m) ?? UP)) msg.textContent = `You already sealed ${side === UP ? 'up' : 'down'} this round; adding to it.`;
    const value = parseEther((document.getElementById(`stake-${m}`) as HTMLInputElement).value || '0');
    msg.textContent = 'Sign once to make your secret salt…';
    const salt = await saltFor(m, r);
    store.set(sideKey, String(side));
    msg.textContent = 'Confirm your stake…';
    await send({ address: ARENA, abi: pvpAbi, functionName: 'enter', args: [BigInt(m), commitOf(side, salt, a, m, r)], value, account: a });
    msg.textContent = `Sealed ${side === UP ? 'up' : 'down'}. Reveal after round ${r} ends.`;
  } catch (err) { msg.textContent = errText(err); }
  finally { busy--; renderMarkets(); loadMine(); }
});

// countdowns
setInterval(() => {
  document.querySelectorAll<HTMLElement>('[data-count]').forEach((el) => { const t = Number(el.dataset.count) - nowS(); el.textContent = span(t); if (t <= 0) renderMarkets(); });
}, 1000);

// ------------------------------------------------------------------ opening markets
$('om-pool').innerHTML = PRESETS.map((p, i) => `<option value="${i}">${p.name}</option>`).join('');
$('om-go').onclick = async () => {
  const msg = $('om-msg');
  const custom = ($('om-addr') as HTMLInputElement).value.trim() as Address;
  const preset = PRESETS[Number(($('om-pool') as HTMLSelectElement).value)];
  const pool = custom || preset.pool;
  const hypeMeasured = custom ? false : preset.hypeMeasured;
  const period = Number(($('om-period') as HTMLSelectElement).value);
  try {
    const a = await me();
    msg.textContent = 'Confirm in wallet…';
    await send({ address: ARENA, abi: pvpAbi, functionName: 'openMarket', args: [pool, period, hypeMeasured], account: a });
    msg.textContent = 'Market open.';
    loadMarkets();
  } catch (e) {
    const t = errText(e);
    if (/ThinOracle|0x[0-9a-f]{8}/i.test(t) && !/Exists/.test(t)) {
      msg.innerHTML = `${esc(t)} — if the pool lacks price history, <button class="btn small" id="prime">Prime its oracle</button> and try again after two round lengths.`;
      $('prime').onclick = async () => {
        try { await send({ address: pool, abi: poolAbi, functionName: 'increaseObservationCardinalityNext', args: [300], account: await me() }); msg.textContent = 'Primed. Come back after two round lengths of trading.'; }
        catch (er) { msg.textContent = errText(er); }
      };
    } else msg.textContent = t;
  }
};

// ------------------------------------------------------------------ duels
let duelSide = true;
document.querySelectorAll<HTMLButtonElement>('[data-dside]').forEach((b) => (b.onclick = () => {
  duelSide = b.dataset.dside === 'up';
  document.querySelectorAll('[data-dside]').forEach((x) => x.classList.toggle('on', x === b));
}));
$('du-go').onclick = async () => {
  const msg = $('du-msg');
  try {
    const a = await me();
    const m = BigInt(($('du-market') as HTMLSelectElement).value);
    const deadline = BigInt(nowS() + Number(($('du-deadline') as HTMLSelectElement).value));
    msg.textContent = 'Confirm in wallet…';
    await send({ address: ARENA, abi: pvpAbi, functionName: 'makeDuel', args: [m, duelSide, deadline], value: parseEther(($('du-stake') as HTMLInputElement).value || '0'), account: a });
    msg.textContent = 'Posted. Anyone can take the other side.';
    loadDuels();
  } catch (e) { msg.textContent = errText(e); }
};

async function loadDuels() {
  const box = $('du-list');
  try {
    const n = Number(await pc.readContract({ address: ARENA as Address, abi: pvpAbi, functionName: 'duelCount' }));
    const ids = Array.from({ length: Math.min(n, 40) }, (_, i) => n - 1 - i);
    const ds = await Promise.all(ids.map((i) => pc.readContract({ address: ARENA as Address, abi: pvpAbi, functionName: 'duels', args: [BigInt(i)] })));
    let open = 0;
    const rows = ds.map((d, j) => {
      const [maker, taker, market, makerUp, state, stake, deadline, start, tick0] = d;
      const m = markets[market];
      if (!m) return '';
      const id = ids[j];
      const mine = account && (maker.toLowerCase() === account.toLowerCase() || taker.toLowerCase() === account.toLowerCase());
      const side = `<span class="tag ${makerUp ? 'up' : 'dn'}">${makerUp ? 'UP' : 'DOWN'}</span>`;
      const who = `${maker.slice(0, 6)}…${maker.slice(-4)}`;
      let right = '', text = '';
      if (state === 0) {
        if (Number(deadline) < nowS()) { text = `${who} ${side} ${esc(m.label)} · ${hype(stake)} HYPE · expired`; right = `<button class="btn ghost small" data-cancel="${id}">Return stake</button>`; }
        else {
          open++;
          text = `${who} says ${side} on ${esc(m.label)} over ${span(m.period)} · ${hype(stake)} HYPE`;
          right = mine ? `<button class="btn ghost small" data-cancel="${id}">Cancel</button>` : `<button class="btn ${makerUp ? 'pink' : ''} small" data-take="${id}" data-stake="${stake}">Take ${makerUp ? 'DOWN' : 'UP'}</button>`;
        }
      } else if (state === 1) {
        const end = Number(start) + m.period;
        const ch = (priceAt(m, m.tick) / priceAt(m, tick0) - 1) * 100;
        text = `${who} ${side} vs ${taker.slice(0, 6)}… · ${esc(m.label)} · ${hype(stake * 2n)} HYPE pot · <b class="${ch >= 0 ? 'up' : 'dn'}">${ch >= 0 ? '▲' : '▼'}${Math.abs(ch).toFixed(2)}%</b>`;
        right = end <= nowS() ? `<button class="btn small" data-settle="${id}">Settle</button>` : `<span class="mono small">${span(end - nowS())}</span>`;
      } else if (state === 2) { text = `<span class="muted">${who} ${side} ${esc(m.label)} · settled</span>`; }
      else return '';
      return `<div class="duel"><span>${text}</span>${right}</div>`;
    }).filter(Boolean);
    box.innerHTML = rows.length ? rows.join('') : 'No duels yet. Post the first.';
    $('s-duels').textContent = String(open);
  } catch (e) { box.textContent = `Could not read duels: ${errText(e).slice(0, 120)}`; }
}
$('du-list').addEventListener('click', async (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (!b) return;
  try {
    const a = await me();
    b.disabled = true;
    if (b.dataset.take) await send({ address: ARENA, abi: pvpAbi, functionName: 'takeDuel', args: [BigInt(b.dataset.take)], value: BigInt(b.dataset.stake!), account: a });
    if (b.dataset.settle) await send({ address: ARENA, abi: pvpAbi, functionName: 'settleDuel', args: [BigInt(b.dataset.settle)], account: a });
    if (b.dataset.cancel) await send({ address: ARENA, abi: pvpAbi, functionName: 'cancelDuel', args: [BigInt(b.dataset.cancel)], account: a });
    loadDuels();
  } catch (err) { b.disabled = false; alert(errText(err)); }
});

// ------------------------------------------------------------------ my rounds
async function deployBlock(addr: Address): Promise<bigint> {
  if (import.meta.env.VITE_PVP_FROM) return BigInt(import.meta.env.VITE_PVP_FROM);
  const k = `pvp:from:${addr}`.toLowerCase();
  const c = store.get(k);
  if (c) return BigInt(c);
  let lo = 0n, hi = await pc.getBlockNumber();
  while (lo < hi) { const mid = (lo + hi) / 2n; const code = await pc.getCode({ address: addr, blockNumber: mid }).catch(() => undefined); if (code && code !== '0x') hi = mid; else lo = mid + 1n; }
  store.set(k, String(lo));
  return lo;
}

async function loadMine() {
  const box = $('my-list');
  if (!account || !ARENA) return;
  try {
    const from = await deployBlock(ARENA);
    const head = await pc.getBlockNumber();
    const seen = new Map<string, { m: number; r: bigint }>();
    for (let f = from; f <= head; f += 500_001n) {
      const logs = await pc.getLogs({ address: ARENA, event: enteredEvent, args: { player: account }, fromBlock: f, toBlock: f + 500_000n > head ? head : f + 500_000n });
      for (const l of logs) seen.set(`${l.args.market}:${l.args.round}`, { m: Number(l.args.market), r: l.args.round! });
    }
    const items = [...seen.values()].reverse().slice(0, 30);
    const rows = await Promise.all(items.map(async ({ m, r }) => {
      const [e, t, o] = await Promise.all([
        pc.readContract({ address: ARENA as Address, abi: pvpAbi, functionName: 'entries', args: [BigInt(m), r, account!] }),
        pc.readContract({ address: ARENA as Address, abi: pvpAbi, functionName: 'times', args: [BigInt(m), r] }),
        pc.readContract({ address: ARENA as Address, abi: pvpAbi, functionName: 'outcome', args: [BigInt(m), r] }),
      ]);
      const [stake, , side, claimed] = e;
      const [, , end, revealEnd] = t.map(Number);
      const mk = markets[m];
      const label = `${esc(mk?.label ?? `market ${m}`)} · round ${r} · ${hype(stake)} HYPE`;
      const sideTag = side ? `<span class="tag ${side === UP ? 'up' : 'dn'}">${side === UP ? 'UP' : 'DOWN'}</span>` : '<span class="tag" style="color:var(--muted)">SEALED</span>';
      let right = '';
      if (nowS() < end) right = `<span class="mono small">runs ${span(end - nowS())}</span>`;
      else if (nowS() < revealEnd) right = side ? `<span class="mono small">claim in ${span(revealEnd - nowS())}</span>` : `<button class="btn small" data-reveal="${m}:${r}">Reveal</button>`;
      else if (claimed) right = '<span class="muted small">claimed</span>';
      else if (o[0] === 0 || o[0] === side) right = `<button class="btn small" data-claim="${m}:${r}">${o[0] === 0 ? 'Refund' : 'Claim win'}</button>`;
      else right = '<span class="dn small">lost</span>';
      return `<div class="mine"><span>${sideTag} ${label}</span>${right}</div>`;
    }));
    box.classList.remove('muted');
    box.innerHTML = rows.length ? rows.join('') : '<span class="muted">No rounds yet.</span>';
  } catch (e) { box.textContent = `Could not read your rounds: ${errText(e).slice(0, 120)}`; }
}
$('my-list').addEventListener('click', async (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (!b) return;
  try {
    const a = await me();
    b.disabled = true;
    if (b.dataset.reveal) {
      const [ms, rs] = b.dataset.reveal.split(':');
      const m = Number(ms), r = BigInt(rs);
      const salt = await saltFor(m, r);
      const [, commit] = await pc.readContract({ address: ARENA as Address, abi: pvpAbi, functionName: 'entries', args: [BigInt(m), r, a] });
      const side = [UP, DOWN].find((s) => commitOf(s, salt, a, m, r) === commit);
      if (!side) throw new Error('This wallet cannot rebuild the salt for that entry.');
      await send({ address: ARENA, abi: pvpAbi, functionName: 'reveal', args: [BigInt(m), r, side, salt], account: a });
    }
    if (b.dataset.claim) {
      const [m, r] = b.dataset.claim.split(':');
      await send({ address: ARENA, abi: pvpAbi, functionName: 'claim', args: [BigInt(m), BigInt(r)], account: a });
    }
    loadMine();
  } catch (err) { b.disabled = false; alert(errText(err)); }
});

// ------------------------------------------------------------------ deploy
$('deploy').onclick = async () => {
  const out = $('deploy-out');
  try {
    const a = await me();
    const sink = (($('sink') as HTMLInputElement).value.trim() || a) as Address;
    out.textContent = 'Confirm the deployment…';
    const hash = await wallet().deployContract({ abi: pvpAbi, bytecode: pvpBytecode, args: [WHYPE, UNI, RAMSES, sink], account: a, chain: elysium });
    const r = await pc.waitForTransactionReceipt({ hash });
    ARENA = r.contractAddress as Address;
    store.set('pvp:arena', ARENA);
    store.set(`pvp:from:${ARENA}`.toLowerCase(), String(r.blockNumber));
    out.textContent = `Deployed. Set VITE_PVP=${ARENA} and VITE_PVP_FROM=${r.blockNumber} on the host.`;
    $('nodeploy').hidden = true;
    loadMarkets();
  } catch (e) { out.textContent = errText(e); }
};

$('refresh').onclick = () => { loadMarkets(); loadMine(); };
loadMarkets();
setInterval(() => { if (ARENA) { loadMarkets(); if (account) loadMine(); } }, 30_000);
