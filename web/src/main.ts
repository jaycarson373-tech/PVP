import '@fontsource-variable/unbounded';
import '@fontsource-variable/inter';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/600.css';
import './style.css';
import './field';
import { parseEther, type Address } from 'viem';
import {
  pc, pvpAbi, ARENA, ENGINE, TOKEN, PRESETS, UP, DOWN, FEE_BPS, PRICE_GRACE, EXPLORER, store, syncClock, nowS,
  priceAt, esc, hype, num, pct, short, span, periodName, periodShort, errText, link, spark, compact,
} from './chain';
import { S, key, roundNow, lockOf, loadMarkets, loadDuels, loadBurn, loadMine, loadBoard, type Market, type Duel } from './data';
import { account, onAccount, connect, me, send, saltFor, commitOf } from './wallet';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const live = !!ARENA;

// ================================================================== router
const VIEWS = ['home', 'arena', 'duels', 'board', 'burn', 'docs'];
const TITLES: Record<string, string> = { arena: 'Arena', duels: 'Duels', board: 'Leaderboard', burn: '$PVP burn', docs: 'Docs' };
let view = 'home';
function route() {
  const h = location.hash;
  let target: Element | null = null;
  if (h.startsWith('#/')) view = VIEWS.includes(h.slice(2)) ? h.slice(2) : 'home';
  else if (h.length > 1) {
    target = document.getElementById(decodeURIComponent(h.slice(1)));
    const sec = target?.closest<HTMLElement>('section[data-view]');
    if (sec) view = sec.dataset.view!;
  } else view = 'home';
  document.querySelectorAll<HTMLElement>('section[data-view]').forEach((s) => (s.hidden = s.dataset.view !== view));
  document.querySelectorAll<HTMLElement>('[data-nav]').forEach((a) => a.classList.toggle('on', a.dataset.nav === view));
  $('nav').classList.remove('open');
  $('menu').setAttribute('aria-expanded', 'false');
  if (target) requestAnimationFrame(() => target!.scrollIntoView({ behavior: 'smooth' }));
  else window.scrollTo({ top: 0 });
  document.title = view === 'home' ? 'PVP · Up vs down on Elysium' : `${TITLES[view]} · PVP`;
  if (view === 'board') refreshBoard();
  render();
}
addEventListener('hashchange', route);
$('menu').onclick = () => { const n = $('nav'); n.classList.toggle('open'); $('menu').setAttribute('aria-expanded', String(n.classList.contains('open'))); };
$('connect').onclick = () => connect().catch((e) => toast(errText(e)));

let toastTimer = 0;
function toast(text: string) {
  const b = $('banner');
  b.innerHTML = esc(text);
  b.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { toastTimer = 0; banner(); }, 7000);
}
function banner() {
  if (toastTimer) return;
  const b = $('banner');
  if (S.error) { b.innerHTML = `<b>Can't reach Elysium right now.</b> ${esc(S.error)}`; b.hidden = false; return; }
  if (!live) { b.innerHTML = '<b>Pre-launch.</b> The arena contracts aren\'t deployed yet. Prices on this page are live from Elysium pools.'; b.hidden = false; return; }
  b.hidden = true;
}

// ================================================================== shared bits
const mkt = (id: number) => S.markets.find((m) => m.id === id);
const sideTag = (s: number | boolean) => (s === UP || s === true ? '<span class="tag up">UP</span>' : '<span class="tag dn">DOWN</span>');
const isUp = (m: Market, a: number, b: number) => { const coinUp = m.hypeIs0 ? b < a : b > a; return m.hypeMeasured ? !coinUp : coinUp; };
const potOf = (m: Market) => S.rounds.get(key(m.id, roundNow(m)))?.total ?? 0n;
function liveChange(m: Market) {
  if (!m.spark || m.tick === undefined) return undefined;
  return (priceAt(m, m.tick) / priceAt(m, m.spark[0]) - 1) * 100;
}
const series = (m: Market) => [...(m.spark ?? []), ...(m.tick !== undefined ? [m.tick] : [])].map((t) => priceAt(m, t));
function priceLine(m: Market) {
  if (m.tick === undefined) return '<div class="px"><div><div class="p">–</div><div class="ch muted">no price history</div></div></div>';
  const ch = liveChange(m);
  return `<div class="px"><div><div class="p">${num(priceAt(m, m.tick))}</div>${ch === undefined ? '' : `<div class="ch ${ch >= 0 ? 'up' : 'dn'}">${pct(ch)} <span class="muted">1h</span></div>`}</div>${spark(series(m))}</div>`;
}
const pickSide = new Map<number, number>();
const stakeVal = new Map<number, string>();
const msgs = new Map<number, { r: bigint; text: string }>(); // per market, for the round it was about

function marketCard(m: Market, compactCard = false): string {
  const head = `<div class="title"><b>${esc(m.label)}</b><span class="pill">${periodShort(m.period)} rounds</span></div>${priceLine(m)}`;
  if (!m.live) {
    const lock = Math.ceil((nowS() + 1) / m.period) * m.period;
    const w = m.window >= 60 ? `${m.window / 60}-minute` : `${m.window}-second`;
    return `<article class="card">${head}
      <div class="clock"><span>${periodName(m.period)} rounds · next boundary</span><b data-count="${lock}">${span(lock - nowS())}</b></div>
      <div class="meter"><i data-meter="${lock}" data-period="${m.period}"></i></div>
      <p class="preview-note">Launching soon. Start and end prices will be ${w} averages of this pool.</p></article>`;
  }
  const r = roundNow(m);
  const lock = lockOf(m, r);
  const prev = r > 0n ? S.rounds.get(key(m.id, r - 1n)) : undefined;
  let running = '';
  if (prev && prev.total > 0n) {
    const pl = lockOf(m, r - 1n);
    if (prev.flags & 1 && m.tick !== undefined) {
      const ch = (priceAt(m, m.tick) / priceAt(m, prev.tickLock) - 1) * 100;
      running = `<div class="running"><span>Round ${r - 1n} running · ${hype(prev.total)} HYPE</span><b class="${ch >= 0 ? 'up' : 'dn'}">${ch >= 0 ? '▲' : '▼'} ${pct(ch)} vs start</b></div>`;
    } else if (pl + m.window > nowS()) running = `<div class="running"><span>Round ${r - 1n} running · ${hype(prev.total)} HYPE</span><span>start price in <b data-count="${pl + m.window}">${span(pl + m.window - nowS())}</b></span></div>`;
    else running = `<div class="running"><span>Round ${r - 1n} running · ${hype(prev.total)} HYPE</span><span>start price measured</span></div>`;
  }
  const side = pickSide.get(m.id) ?? UP;
  let play: string;
  if (!m.ready) {
    play = `<div class="warming"><span>Oracle warming: ${m.card.toLocaleString('en-US')} / ${m.need.toLocaleString('en-US')} observations${m.next < m.need ? '' : ', switching over as the pool trades'}</span>${m.next < m.need ? `<button class="btn ghost small" data-warm="${m.id}">Warm it</button>` : ''}</div>`;
  } else if (compactCard) {
    play = '<a class="btn wide" href="#/arena">Seal a side</a>';
  } else {
    play = `<div class="pick"><button class="side up ${side === UP ? 'on' : ''}" data-m="${m.id}" data-side="${UP}">▲ Up</button><button class="side dn ${side === DOWN ? 'on' : ''}" data-m="${m.id}" data-side="${DOWN}">▼ Down</button></div>
      <div class="quick">${['0.1', '1', '5', '25'].map((v) => `<button data-q="${m.id}" data-v="${v}">${v}</button>`).join('')}</div>
      <div class="enter"><input type="number" min="0.01" step="0.01" value="${esc(stakeVal.get(m.id) ?? '1')}" id="stake-${m.id}" data-stake="${m.id}" aria-label="Stake in HYPE" inputmode="decimal" /><button class="btn ${side === DOWN ? 'pink' : ''}" data-enter="${m.id}">Seal ${side === UP ? 'up' : 'down'}</button></div>
      <p class="small mono msg" id="msg-${m.id}">${esc(msgs.get(m.id)?.r === r ? msgs.get(m.id)!.text : '')}</p>`;
  }
  const mine = S.mine.find((x) => x.m === m.id && x.r === r);
  return `<article class="card">${head}
    <div class="clock"><span>Round ${r} · entries close in</span><b data-count="${lock}">${span(lock - nowS())}</b></div>
    <div class="meter"><i data-meter="${lock}" data-period="${m.period}"></i></div>
    <div class="pot"><span>Pot · sides sealed</span><b>${hype(potOf(m))} HYPE</b></div>
    ${mine ? `<p class="small muted msg">You're in with ${hype(mine.stake)} HYPE.</p>` : ''}
    ${play}${running}</article>`;
}

// ================================================================== home
function renderHome() {
  const ms = S.markets;
  const liveMs = ms.filter((m) => m.live);
  const pot = liveMs.reduce((a, m) => a + potOf(m), 0n);
  $('s-pot').textContent = live ? hype(pot, 2) : '–';
  $('s-markets').textContent = live ? String(liveMs.filter((m) => m.ready).length) : 'soon';
  $('s-duels').textContent = live ? String(S.duels.filter((d) => d.state === 0 && d.deadline > nowS()).length) : '–';
  $('s-burned').textContent = S.burn?.burned !== undefined ? compact(Number(S.burn.burned) / 1e18) : '–';

  // featured: the busiest live round, else a preview market
  const ready = liveMs.filter((m) => m.ready);
  const f = live
    ? [...ready].sort((a, b) => (potOf(b) > potOf(a) ? 1 : potOf(b) < potOf(a) ? -1 : a.period - b.period))[0]
    : ms.find((m) => m.period === 300) ?? ms[0];
  const fe = $('featured');
  if (!f) fe.innerHTML = S.loaded ? '<p class="muted">No markets are open yet.</p>' : '<div class="skeleton"></div>';
  else {
    const ch = liveChange(f);
    const px = f.tick !== undefined ? num(priceAt(f, f.tick)) : '–';
    const top = `<div class="big-price">${px}${ch === undefined ? '' : `<small class="${ch >= 0 ? 'up' : 'dn'}">${pct(ch)} 1h</small>`}</div>${spark(series(f), 300, 70)}`;
    if (f.live) {
      const r = roundNow(f), lock = lockOf(f, r);
      fe.innerHTML = `<div class="lbl"><span class="pair">${esc(f.label)}</span><span class="pill">${periodShort(f.period)} · round ${r}</span></div>${top}
        <div class="lbl"><span>Entries close in</span><span>Pot, sides sealed</span></div>
        <div class="lbl"><span class="countdown" data-count="${lock}">${span(lock - nowS())}</span><b class="countdown">${hype(potOf(f), 2)}</b></div>
        <div class="meter"><i data-meter="${lock}" data-period="${f.period}"></i></div>
        <a class="btn wide" href="#/arena">Seal a side in this round</a>`;
    } else {
      const nb = Math.ceil((nowS() + 1) / 300) * 300;
      fe.innerHTML = `<div class="lbl"><span class="pair">${esc(f.label)}</span><span class="pill">live from Elysium</span></div>${top}
        <div class="lbl"><span>Next 5-minute boundary</span><span>Launch markets</span></div>
        <div class="lbl"><span class="countdown" data-count="${nb}">${span(nb - nowS())}</span><b>5m · 15m · 1h · 4h</b></div>
        <a class="btn wide ghost" href="#/docs">Read how it works</a>`;
    }
  }
  const pool = live ? ready : ms;
  const top3 = [...pool].sort((a, b) => lockOf(a, roundNow(a)) - lockOf(b, roundNow(b)) || a.label.localeCompare(b.label)).slice(0, 3);
  $('home-markets').innerHTML = top3.length ? top3.map((m) => marketCard(m, true)).join('') : `<p class="empty">${S.loaded ? 'No markets are open yet.' : 'Loading markets…'}</p>`;
  const open = S.duels.filter((d) => d.state === 0 && d.deadline > nowS()).slice(0, 4);
  $('home-duels').innerHTML = open.length ? open.map(duelRow).join('') : `<p class="muted small">${live ? 'No open challenges right now. Post the first one.' : 'The duel lobby opens with the arena.'}</p>`;
  $('home-burn').innerHTML = burnKpis().join('');
}

// ================================================================== arena
let periodFilter = 0;
function renderArena() {
  const box = $('markets');
  const a = document.activeElement;
  if (a && a.tagName === 'INPUT' && box.contains(a)) return; // don't redraw under the cursor
  const ms = S.markets.filter((m) => !periodFilter || m.period === periodFilter);
  box.innerHTML = ms.length ? ms.map((m) => marketCard(m)).join('') : `<p class="empty">${S.loaded ? 'No markets for this round length yet. Open one below.' : 'Loading markets…'}</p>`;
  tick();
  const due = S.mine.filter((x) => x.side === 0 && nowS() >= x.end && nowS() < x.revealEnd);
  const al = $('reveal-alert');
  al.hidden = !due.length;
  if (due.length) al.innerHTML = `<span><b>${due.length} round${due.length > 1 ? 's' : ''} to reveal.</b> Reveal in the first hour to lock the result. An unrevealed stake loses.</span><button class="btn pink small" data-reveal-all>Reveal now</button>`;
  renderMine();
}
function renderMine() {
  const box = $('my-list');
  if (!account) { box.innerHTML = '<p class="muted small">Connect a wallet to see your rounds.</p>'; return; }
  if (!live) { box.innerHTML = '<p class="muted small">The arena isn\'t live yet.</p>'; return; }
  if (!S.mine.length) { box.innerHTML = '<p class="muted small">No rounds yet. Seal a side above.</p>'; return; }
  const t = nowS();
  box.innerHTML = S.mine.map((x) => {
    const m = mkt(x.m);
    const known = Number(store.get(`pvp:side:${ARENA}:${x.m}:${x.r}:${account}`.toLowerCase()) ?? 0);
    const tag = x.side ? sideTag(x.side) : known ? `${sideTag(known)}<span class="tag mut">sealed</span>` : '<span class="tag mut">SEALED</span>';
    let right: string;
    if (t < x.end) right = `<span class="mono small">runs <b data-count="${x.end}">${span(x.end - t)}</b></span>`;
    else if (t < x.revealEnd) right = x.side ? `<span class="mono small">claim in <b data-count="${x.revealEnd}">${span(x.revealEnd - t)}</b></span>` : `<button class="btn pink small" data-reveal="${x.m}:${x.r}">Reveal</button>`;
    else if (x.claimed) right = '<span class="muted small">claimed</span>';
    else if (x.winner === 0) right = `<button class="btn small" data-claim="${x.m}:${x.r}">${x.flags & 3 ? 'Refund' : 'Claim'}</button>`;
    else if (x.winner === x.side) right = `<button class="btn small" data-claim="${x.m}:${x.r}">Claim win</button>`;
    else right = '<span class="dn small">lost</span>';
    return `<div class="row"><div class="who">${tag}<span>${esc(m?.label ?? `market ${x.m}`)} · ${m ? periodShort(m.period) : ''} · round ${x.r}</span><span class="sub mono">${hype(x.stake)} HYPE</span></div>${right}</div>`;
  }).join('');
}

$('period-chips').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-period]');
  if (!b) return;
  periodFilter = Number(b.dataset.period);
  document.querySelectorAll('#period-chips .chip').forEach((c) => c.classList.toggle('on', c === b));
  renderArena();
});
$('markets').addEventListener('input', (e) => { const t = e.target as HTMLInputElement; if (t.dataset.stake) stakeVal.set(Number(t.dataset.stake), t.value); });
$('markets').addEventListener('click', async (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (!b) return;
  if (b.dataset.side) { pickSide.set(Number(b.dataset.m), Number(b.dataset.side)); renderArena(); return; }
  if (b.dataset.q) { stakeVal.set(Number(b.dataset.q), b.dataset.v!); ($(`stake-${b.dataset.q}`) as HTMLInputElement).value = b.dataset.v!; return; }
  if (b.dataset.warm) {
    b.disabled = true;
    try { await send({ address: ARENA, abi: pvpAbi, functionName: 'warm', args: [BigInt(b.dataset.warm)], account: await me(), gas: 16_000_000n }); await refresh(); }
    catch (err) { toast(errText(err)); b.disabled = false; }
    return;
  }
  if (!b.dataset.enter) return;
  const m = Number(b.dataset.enter);
  const mk = mkt(m)!;
  const rNow = roundNow(mk);
  const say = (t: string) => { msgs.set(m, { r: rNow, text: t }); const el = document.getElementById(`msg-${m}`); if (el) el.textContent = t; };
  b.disabled = true;
  try {
    const a = await me();
    const r = roundNow(mk);
    const sideKey = `pvp:side:${ARENA}:${m}:${r}:${a}`.toLowerCase();
    const prior = store.get(sideKey);
    const side = prior ? Number(prior) : pickSide.get(m) ?? UP;
    const value = parseEther((document.getElementById(`stake-${m}`) as HTMLInputElement).value || '0');
    say('Sign once to make your secret salt…');
    const salt = await saltFor(m, r);
    store.set(sideKey, String(side));
    say(prior && Number(prior) !== (pickSide.get(m) ?? UP) ? `You already sealed ${side === UP ? 'up' : 'down'} this round; adding to it. Confirm…` : 'Confirm your stake…');
    await send({ address: ARENA, abi: pvpAbi, functionName: 'enter', args: [BigInt(m), commitOf(side, salt, a, m, r)], value, account: a });
    say(`Sealed ${side === UP ? 'up' : 'down'}. Reveal after round ${r} ends, within 6 hours.`);
    await refresh();
  } catch (err) { say(errText(err)); }
  finally { b.disabled = false; }
});

async function reveal(m: number, r: bigint) {
  const a = await me();
  const salt = await saltFor(m, r);
  const [, commit] = await pc.readContract({ address: ARENA!, abi: pvpAbi, functionName: 'entries', args: [BigInt(m), r, a] });
  const side = [UP, DOWN].find((s) => commitOf(s, salt, a, m, r) === commit);
  if (!side) throw new Error('This wallet cannot rebuild the salt for that entry. Reveal from the browser you entered with.');
  await send({ address: ARENA, abi: pvpAbi, functionName: 'reveal', args: [BigInt(m), r, side, salt], account: a });
}
async function myClick(e: Event) {
  const b = (e.target as HTMLElement).closest('button');
  if (!b) return;
  b.disabled = true;
  try {
    if (b.dataset.reveal) { const [m, r] = b.dataset.reveal.split(':'); await reveal(Number(m), BigInt(r)); }
    if (b.dataset.claim) { const [m, r] = b.dataset.claim.split(':'); await send({ address: ARENA, abi: pvpAbi, functionName: 'claim', args: [BigInt(m), BigInt(r)], account: await me() }); }
    if (b.hasAttribute('data-reveal-all')) for (const x of S.mine.filter((y) => y.side === 0 && nowS() >= y.end && nowS() < y.revealEnd)) await reveal(x.m, x.r);
    await refresh();
  } catch (err) { toast(errText(err)); b.disabled = false; }
}
$('my-list').addEventListener('click', myClick);
$('reveal-alert').addEventListener('click', myClick);
$('refresh').onclick = () => refresh();

// open a market
$('om-pool').innerHTML = PRESETS.map((p, i) => `<option value="${i}">${esc(p.name)}</option>`).join('');
const syncQ = () => { ($('om-q') as HTMLSelectElement).value = PRESETS[Number(($('om-pool') as HTMLSelectElement).value)].hypeMeasured ? '1' : '0'; };
$('om-pool').onchange = syncQ;
syncQ();
$('om-go').onclick = async () => {
  const msg = $('om-msg');
  if (!live) { msg.textContent = 'The arena isn\'t deployed yet.'; return; }
  const customAddr = ($('om-addr') as HTMLInputElement).value.trim();
  const pool = (customAddr || PRESETS[Number(($('om-pool') as HTMLSelectElement).value)].pool) as Address;
  const hypeMeasured = ($('om-q') as HTMLSelectElement).value === '1';
  const period = Number(($('om-period') as HTMLSelectElement).value);
  try {
    if (!/^0x[0-9a-fA-F]{40}$/.test(pool)) throw new Error('That is not an address.');
    const a = await me();
    msg.textContent = 'Confirm in your wallet…';
    await send({ address: ARENA, abi: pvpAbi, functionName: 'openMarket', args: [pool, period, hypeMeasured], account: a, gas: 16_000_000n });
    msg.textContent = 'Market open. It takes stakes once its pool\'s oracle has warmed up.';
    await refresh();
  } catch (e) {
    const t = errText(e);
    msg.textContent = /ShallowPool/.test(t) ? `${t}. Not deep enough for ${periodName(period)} rounds; try a longer round.` : /ThinOracle/.test(t) ? `${t}. The pool doesn't remember an hour of prices yet.` : t;
  }
};

// ================================================================== duels
let duelSide = true;
document.querySelectorAll<HTMLButtonElement>('[data-dside]').forEach((b) => (b.onclick = () => {
  duelSide = b.dataset.dside === 'up';
  document.querySelectorAll('[data-dside]').forEach((x) => x.classList.toggle('on', x === b));
  $('du-go').classList.toggle('pink', !duelSide);
}));
function duelRow(d: Duel): string {
  const m = mkt(d.market);
  if (!m) return '';
  const t = nowS();
  const mine = !!account && [d.maker, d.taker].some((x) => x.toLowerCase() === account!.toLowerCase());
  const what = `${esc(m.label)} · ${periodShort(m.period)}`;
  if (d.state === 0) {
    if (d.deadline <= t) return `<div class="row"><div class="who"><span class="mono">${short(d.maker)}</span>${sideTag(d.makerUp)}<span>${what}</span><span class="sub mono">${hype(d.stake)} HYPE · expired</span></div><button class="btn ghost small" data-cancel="${d.id}">Return stake</button></div>`;
    const right = mine ? `<button class="btn ghost small" data-cancel="${d.id}">Cancel</button>` : `<button class="btn ${d.makerUp ? 'pink' : ''} small" data-take="${d.id}" data-stake="${d.stake}">Take ${d.makerUp ? 'DOWN' : 'UP'}</button>`;
    return `<div class="row"><div class="who"><span class="mono">${short(d.maker)}</span><span class="sub">says</span>${sideTag(d.makerUp)}<span>${what}</span><span class="sub mono">${hype(d.stake)} HYPE · open <b data-count="${d.deadline}">${span(d.deadline - t)}</b></span></div>${right}</div>`;
  }
  if (d.state === 1) {
    const end = d.start + m.period;
    const right = end <= t ? `<button class="btn small" data-settle="${d.id}">Settle</button>` : `<span class="mono small"><b data-count="${end}">${span(end - t)}</b></span>`;
    return `<div class="row"><div class="who"><span class="mono">${short(d.maker)}</span>${sideTag(d.makerUp)}<span class="sub">vs</span><span class="mono">${short(d.taker)}</span>${sideTag(!d.makerUp)}<span>${what}</span><span class="sub mono">${hype(d.stake * 2n)} HYPE pot</span></div>${right}</div>`;
  }
  if (d.state === 2) {
    const flat = d.tick0 === d.tick1;
    const winner = flat ? undefined : isUp(m, d.tick0, d.tick1) === d.makerUp ? d.maker : d.taker;
    const paid = 2n * d.stake - (d.stake * FEE_BPS) / 10_000n;
    return `<div class="row"><div class="who"><span class="mono">${short(d.maker)}</span>${sideTag(d.makerUp)}<span class="sub">vs</span><span class="mono">${short(d.taker)}</span><span>${what}</span></div><span class="small">${winner ? `<span class="mono up">${short(winner)}</span> took ${hype(paid)}` : '<span class="muted">refunded</span>'}</span></div>`;
  }
  return '';
}
function renderDuels() {
  const sel = $('du-market') as HTMLSelectElement;
  const opts = S.markets.filter((m) => m.live && m.ready).map((m) => `<option value="${m.id}">${esc(m.label)} · ${periodName(m.period)}</option>`).join('');
  if (sel.dataset.sig !== opts) { const v = sel.value; sel.innerHTML = opts || '<option value="">No markets yet</option>'; sel.dataset.sig = opts; if (v) sel.value = v; }
  const t = nowS();
  const open = S.duels.filter((d) => d.state === 0);
  const openNow = open.filter((d) => d.deadline > t).length;
  const none = (s: string) => `<p class="muted small">${s}</p>`;
  $('du-open').innerHTML = open.map(duelRow).join('') || none(live ? 'No open challenges. Post one.' : 'The lobby opens with the arena.');
  $('du-open-n').textContent = openNow ? String(openNow) : '';
  $('du-live').innerHTML = S.duels.filter((d) => d.state === 1).map(duelRow).join('') || none('No duels running.');
  $('du-done').innerHTML = S.duels.filter((d) => d.state === 2).slice(0, 12).map(duelRow).join('') || none('Nothing settled yet.');
}
$('du-go').onclick = async () => {
  const msg = $('du-msg');
  try {
    if (!live) throw new Error('The arena isn\'t deployed yet.');
    const v = ($('du-market') as HTMLSelectElement).value;
    if (v === '') throw new Error('No market to duel on yet.');
    const a = await me();
    const deadline = BigInt(nowS() + Number(($('du-deadline') as HTMLSelectElement).value));
    msg.textContent = 'Confirm in your wallet…';
    await send({ address: ARENA, abi: pvpAbi, functionName: 'makeDuel', args: [BigInt(v), duelSide, deadline], value: parseEther(($('du-stake') as HTMLInputElement).value || '0'), account: a });
    msg.textContent = 'Posted. Anyone can take the other side.';
    await refresh();
  } catch (e) { msg.textContent = errText(e); }
};
async function duelClick(e: Event) {
  const b = (e.target as HTMLElement).closest('button');
  if (!b) return;
  b.disabled = true;
  try {
    const a = await me();
    if (b.dataset.take) await send({ address: ARENA, abi: pvpAbi, functionName: 'takeDuel', args: [BigInt(b.dataset.take)], value: BigInt(b.dataset.stake!), account: a });
    if (b.dataset.settle) await send({ address: ARENA, abi: pvpAbi, functionName: 'settleDuel', args: [BigInt(b.dataset.settle)], account: a });
    if (b.dataset.cancel) await send({ address: ARENA, abi: pvpAbi, functionName: 'cancelDuel', args: [BigInt(b.dataset.cancel)], account: a });
    await refresh();
  } catch (err) { b.disabled = false; toast(errText(err)); }
}
['du-open', 'du-live', 'du-done', 'home-duels'].forEach((id) => $(id).addEventListener('click', duelClick));

// ================================================================== board
function renderBoard() {
  const L = S.leaders;
  const signed = (x: bigint) => `${x > 0n ? '+' : x < 0n ? '−' : ''}${hype(x < 0n ? -x : x)}`;
  $('leaders').innerHTML = !live ? '<p class="muted small">Opens with the arena.</p>' : L.length
    ? `<table class="t"><thead><tr><th>#</th><th>Player</th><th class="num">Net won</th><th class="num">Wins</th><th class="num">Volume</th></tr></thead><tbody>${L.map((x, i) => `<tr><td class="rank">${i + 1}</td><td>${link(x.who)}${account && x.who.toLowerCase() === account.toLowerCase() ? ' <span class="tag up">you</span>' : ''}</td><td class="num ${x.net > 0n ? 'up' : x.net < 0n ? 'dn' : ''}">${signed(x.net)}</td><td class="num">${x.wins}</td><td class="num">${hype(x.volume, 2)}</td></tr>`).join('')}</tbody></table>`
    : '<p class="muted small">No finished games yet.</p>';
  const H = S.history;
  $('history').innerHTML = !live ? '<p class="muted small">Opens with the arena.</p>' : H.length
    ? `<table class="t"><thead><tr><th>Market</th><th>Round</th><th class="num">Pot</th><th class="num">Move</th><th>Result</th><th class="num">Pays</th></tr></thead><tbody>${H.map((h) => {
      const m = mkt(h.m)!;
      const priced = (h.round.flags & 3) === 3;
      const mv = priced ? (priceAt(m, h.round.tickEnd) / priceAt(m, h.round.tickLock) - 1) * 100 : undefined;
      const res = h.round.flags & 4 ? '<span class="tag mut">VOID</span>' : !priced ? '<span class="tag mut">PENDING</span>' : h.winner ? sideTag(h.winner) : '<span class="tag mut">REFUND</span>';
      const mult = h.winner && h.winPool > 0n ? `${(1 + (Number(h.losePool) / Number(h.winPool)) * 0.98).toFixed(2)}×` : '–';
      return `<tr><td>${esc(m.label)} <span class="muted small">${periodShort(m.period)}</span></td><td class="mono">${h.r}</td><td class="num">${hype(h.round.total, 2)}</td><td class="num ${mv === undefined ? '' : mv >= 0 ? 'up' : 'dn'}">${mv === undefined ? '–' : pct(mv)}</td><td>${res}</td><td class="num">${mult}</td></tr>`;
    }).join('')}</tbody></table>`
    : '<p class="muted small">No finished rounds yet.</p>';
}
let boardAt = 0;
async function refreshBoard() {
  if (!live || Date.now() - boardAt < 15_000) return;
  boardAt = Date.now();
  try { await loadBoard(); if (view === 'board') renderBoard(); } catch (e) { console.warn('board', e); }
}

// ================================================================== burn
function burnKpis(): string[] {
  const b = S.burn;
  const k = (label: string, value: string, sub = '') => `<div class="kpi"><small>${label}</small><b>${value}</b>${sub ? `<span>${sub}</span>` : ''}</div>`;
  const sym = b?.sym ? `$${esc(b.sym)}` : '$PVP';
  const burned = b?.burned !== undefined ? compact(Number(b.burned) / 1e18) : '–';
  const share = b?.supply && b.dead !== undefined && b.supply > 0n ? `${((Number(b.dead) / Number(b.supply)) * 100).toFixed(3)}% of supply at 0x…dEaD` : 'live once $PVP launches';
  return [
    k(`${sym} burned`, burned, share),
    k('HYPE spent on burns', b?.spent !== undefined ? hype(b.spent, 2) : '–', b?.runs !== undefined ? `${b.runs} run${b.runs === 1n ? '' : 's'}` : 'by the burn engine'),
    k('Fees earned', b && live ? hype(b.feesPending + b.feesFlushed, 3) : '–', '2% of winnings, all time'),
    k('Waiting to burn', b && live ? hype(b.feesPending + (b.engineBal ?? 0n), 3) : '–', b?.engineBal !== undefined ? `${hype(b.feesPending)} in arena · ${hype(b.engineBal)} in engine` : 'HYPE'),
  ];
}
function renderBurn() {
  $('burn-stats').innerHTML = burnKpis().join('');
  const b = S.burn;
  const rows: [string, string][] = ENGINE && b?.maxPerRun !== undefined ? [
    ['Max per run', `${hype(b.maxPerRun)} HYPE`],
    ['Operator cooldown', span(b.cooldown!)],
    ['Operator silent for', `${span(b.staleAfter!)}: anyone burns up to ${hype(b.maxPerRun / 10n)} HYPE`],
    ['Last run', b.runs ? `${span(nowS() - (b.lastRun ?? 0))} ago` : 'not yet'],
    ['Operator', b.operator ? short(b.operator) : '–'],
    ['Withdraw function', 'none'],
  ] : [['Status', 'deploys with $PVP'], ['Max per run', 'set at deploy'], ['Operator cooldown', '1 hour'], ['Withdraw function', 'none']];
  $('engine-rules').innerHTML = rows.map(([a, v]) => `<div><span>${a}</span><b>${esc(v)}</b></div>`).join('');
  ($('flush') as HTMLButtonElement).disabled = !live || !b || b.feesPending === 0n;
}
$('flush').onclick = async () => {
  const msg = $('flush-msg');
  try { msg.textContent = 'Confirm in your wallet…'; await send({ address: ARENA, abi: pvpAbi, functionName: 'flushFees', account: await me() }); msg.textContent = 'Sent to the engine.'; await refresh(); }
  catch (e) { msg.textContent = errText(e); }
};

// ================================================================== docs
function renderDocs() {
  const row = (a: string, v?: string) => `<div><span>${a}</span>${v ? link(v, v) : '<span class="muted">not deployed yet</span>'}</div>`;
  $('contracts').innerHTML = [row('PvpArena', ARENA), row('BurnEngine', ENGINE), row('$PVP token', TOKEN), row('Uniswap v4 PoolManager', '0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1')].join('') +
    `<p class="muted small">Source and tests are in the repository's contracts/ and test/ folders. Explorer: <a href="${EXPLORER}" target="_blank" rel="noopener">${EXPLORER.replace('https://', '')}</a>. Prices stay recordable until ${span(PRICE_GRACE)} after a round ends.</p>`;
}

// ================================================================== render + timers
function render() {
  banner();
  if (view === 'home') renderHome();
  if (view === 'arena') renderArena();
  if (view === 'duels') renderDuels();
  if (view === 'board') renderBoard();
  if (view === 'burn') renderBurn();
  if (view === 'docs') renderDocs();
  tick();
}
let refreshing: Promise<void> | undefined;
let refreshedAt = 0;
async function refresh() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      await syncClock();
      await loadMarkets();
      await Promise.all([loadDuels(), loadBurn(), loadMine()]);
      S.error = '';
    } catch (e) { S.error = errText(e).slice(0, 140); console.warn('refresh', e); }
    S.loaded = true;
    refreshedAt = Date.now();
    render();
    if (view === 'board') { boardAt = 0; refreshBoard(); }
  })().finally(() => { refreshing = undefined; });
  return refreshing;
}
/** Every second: countdowns and progress bars; fresh data when one runs out. */
function tick() {
  const t = nowS();
  let rolled = false;
  document.querySelectorAll<HTMLElement>('[data-count]').forEach((el) => {
    const left = Number(el.dataset.count) - t;
    el.textContent = span(left);
    if (left <= 0 && el.offsetParent) rolled = true;
  });
  document.querySelectorAll<HTMLElement>('[data-meter]').forEach((el) => {
    el.style.width = `${Math.min(100, Math.max(0, (1 - (Number(el.dataset.meter) - t) / Number(el.dataset.period)) * 100)).toFixed(2)}%`;
  });
  if (rolled && Date.now() - refreshedAt > 4000) refresh();
}
setInterval(tick, 1000);
setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, 20_000);
onAccount(() => { boardAt = 0; loadMine().then(render).catch(() => {}); });

route();
refresh();
