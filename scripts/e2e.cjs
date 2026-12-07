// Browser end-to-end on a local Elysium fork, driving the real site with an injected test wallet:
// deploy (BurnEngine on a real Montra coin + PvpArena), open markets (one through the UI), seal a side,
// rivals play, the price moves, reveal, claim, duel post / take / settle, flush fees, burn, leaderboard.
// Screenshots of every page at 1440 and 390 px; fails on console errors or horizontal scroll.
//
//   npm run compile && npm run e2e      (starts its own fork node on :8548 and site on :5193 if they're down)
//
// Playwright: a local install if there is one, else the machine's (NODE_PATH). The script installs nothing.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
let chromium;
try { ({ chromium } = require('playwright')); } catch { console.error('Playwright not found: npm i -D playwright, or put an existing install on NODE_PATH.'); process.exit(1); }
const { createPublicClient, createWalletClient, http, parseEther, parseAbi, keccak256, encodeAbiParameters, toHex, formatEther } = require('viem');

const ROOT = path.join(__dirname, '..');
const OUT = process.env.OUT || path.join(ROOT, 'e2e-out');
const RPC = 'http://127.0.0.1:8548';
const SITE = 'http://localhost:5193';
const WHYPE = '0xbA876237B0F021A6c6D852d6c26E107997cC5E81', UNI = '0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f', RAMSES = '0x29cd8852FF040CfE74fb20277A121eD1293AFb41';
const MANAGER = '0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1', HOOK = '0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec', HERMES = '0x1de6DC5e51967671Bbc85244A5cE29aeF141B7D9';
const art = (p) => require(path.join(ROOT, 'artifacts/contracts', p));
const A = { arena: art('PvpArena.sol/PvpArena.json'), engine: art('BurnEngine.sol/BurnEngine.json'), swapper: art('test/TestSwapper.sol/TestSwapper.json'), lp: art('test/TestLP.sol/TestLP.json'), token: art('test/TestToken.sol/TestToken.json') };
const erc20 = parseAbi(['function approve(address,uint256) returns (bool)', 'function deposit() payable']);
const poolAbi = parseAbi(['function initialize(uint160)', 'function increaseObservationCardinalityNext(uint16)', 'function token0() view returns (address)']);
const factoryAbi = parseAbi(['function createPool(address,address,uint24) returns (address)', 'function getPool(address,address,uint24) view returns (address)']);

const rpc = (m, p = []) => fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: m, params: p }) }).then((r) => r.json()).then((j) => { if (j.error) throw new Error(j.error.message); return j.result; });
const pc = createPublicClient({ transport: http(RPC) });
const wc = (a) => createWalletClient({ account: a, transport: http(RPC) });
const rand = () => '0x' + [...Array(40)].map(() => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');
const fund = async (a, n = '100000') => { await rpc('hardhat_setBalance', [a, '0x' + parseEther(n).toString(16)]); await rpc('hardhat_impersonateAccount', [a]); return a; };
const bump = async (s) => { if (s > 0) { await rpc('evm_increaseTime', [Math.ceil(s)]); await rpc('evm_mine'); } };
const chainNow = async () => Number((await pc.getBlock()).timestamp);
const until = async (t) => bump(t - (await chainNow()));
const tx = async (p) => { const h = await p; const r = await pc.waitForTransactionReceipt({ hash: h }); if (r.status !== 'success') throw new Error('tx failed ' + h); return r; };
const deploy = async (from, a, args = []) => (await tx(wc(from).deployContract({ abi: a.abi, bytecode: a.bytecode, args, chain: null }))).contractAddress;
const write = (from, address, abi, functionName, args = [], extra = {}) => tx(wc(from).writeContract({ address, abi, functionName, args, chain: null, ...extra }));
const read = (address, abi, functionName, args = []) => pc.readContract({ address, abi, functionName, args });
const commitOf = (side, salt, player, m, r) => keccak256(encodeAbiParameters([{ type: 'uint8' }, { type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }], [side, salt, player, BigInt(m), r]));
const isUp = async (u) => { try { await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }); return true; } catch { return false; } };
const procs = [];
async function startIfDown(u, cmd, args, opts = {}) {
  if (await isUp(u)) return;
  const p = spawn(cmd, args, { cwd: ROOT, stdio: 'ignore', ...opts });
  procs.push(p);
  for (let i = 0; i < 240 && !(await isUp(u)); i++) await new Promise((r) => setTimeout(r, 500));
  if (!(await isUp(u))) throw new Error(`${cmd} ${args.join(' ')} did not come up`);
}
const log = (...x) => console.log(...x);

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await startIfDown(RPC, 'npx', ['hardhat', 'node', '--port', '8548']);
  await startIfDown(SITE, 'npx', ['vite', '--port', '5193', '--strictPort'], { cwd: path.join(ROOT, 'web'), env: { ...process.env, VITE_ELYSIUM_RPC: RPC } });

  // ------------------------------------------------------------------ world
  const [deployer, whale, me, ...rivals] = await Promise.all([...Array(9)].map(() => fund(rand(), '1000000')));
  const engine = await deploy(deployer, A.engine, [MANAGER, HERMES, HOOK, deployer, deployer, parseEther('25'), 3600n, 86400n]);
  const arenaRc = await tx(wc(deployer).deployContract({ abi: A.arena.abi, bytecode: A.arena.bytecode, args: [WHYPE, UNI, RAMSES, engine], chain: null }));
  const arena = arenaRc.contractAddress;
  log('arena', arena, 'engine', engine);
  // a deep demo pool from the real Uniswap v3 factory (a live pool's oracle can't be grown quickly on a fork)
  await write(whale, WHYPE, erc20, 'deposit', [], { value: parseEther('500000') });
  const test = await deploy(whale, A.token, [parseEther('100000000')]);
  const lp = await deploy(whale, A.lp), swapper = await deploy(whale, A.swapper);
  for (const t of [test, WHYPE]) for (const s of [lp, swapper]) await write(whale, t, erc20, 'approve', [s, 2n ** 255n]);
  await write(whale, UNI, factoryAbi, 'createPool', [test, WHYPE, 3000]);
  const pool = await read(UNI, factoryAbi, 'getPool', [test, WHYPE, 3000]);
  await write(whale, pool, poolAbi, 'initialize', [2n ** 96n]);
  for (let n = 600; ; n = Math.min(7260, n + 600)) { await write(whale, pool, poolAbi, 'increaseObservationCardinalityNext', [n], { gas: 16_000_000n }); if (n === 7260) break; }
  await write(whale, lp, A.lp.abi, 'mint', [pool, -887220, 887220, parseEther('60000')]);
  const hypeIs0 = (await read(pool, poolAbi, 'token0')).toLowerCase() === WHYPE.toLowerCase();
  const sellHype = (n) => write(whale, swapper, A.swapper.abi, 'swap', [pool, hypeIs0, parseEther(n)], { gas: 1_000_000n });
  const buyHype = (n) => write(whale, swapper, A.swapper.abi, 'swap', [pool, !hypeIs0, parseEther(n)], { gas: 1_000_000n });
  // an hour of trading so the sparklines have something to draw
  for (let i = 0; i < 13; i++) { await bump(290); await (i % 3 ? sellHype('60') : buyHype('45')); }
  await write(deployer, arena, A.arena.abi, 'openMarket', [pool, 300, false]); // 0: TEST priced in HYPE, 5 min
  await write(deployer, arena, A.arena.abi, 'openMarket', [pool, 900, true]); // 1: HYPE priced in TEST, 15 min
  await write(deployer, arena, A.arena.abi, 'openMarket', [pool, 3600, false]); // 2: TEST priced in HYPE, 1 h
  const from = arenaRc.blockNumber;

  const salts = new Map();
  const enter = async (who, m, side, hype) => {
    const r = await read(arena, A.arena.abi, 'currentRound', [BigInt(m)]);
    const s = keccak256(toHex(who + m + r));
    salts.set(`${who}:${m}:${r}`, { s, side });
    await write(who, arena, A.arena.abi, 'enter', [BigInt(m), commitOf(side, s, who, m, r)], { value: parseEther(hype) });
    return r;
  };
  const revealAs = async (who, m, r) => { const x = salts.get(`${who}:${m}:${r}`); await write(who, arena, A.arena.abi, 'reveal', [BigInt(m), r, x.side, x.s]); };

  // ------------------------------------------------------------------ browser
  const errors = [];
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await ctx.addInitScript(([u, acct]) => {
    window.ethereum = { request: async ({ method, params }) => {
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [acct];
      if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') return null;
      if (method === 'eth_chainId') return '0x1863d';
      if (method === 'personal_sign') { const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(params[0] + acct)); return '0x' + [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, '0')).join('').repeat(2) + '1b'; }
      if (method === 'eth_sendTransaction') params = [{ ...params[0], from: acct }];
      const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then((x) => x.json());
      if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code, data: r.error.data });
      return r.result;
    } };
  }, [RPC, me]);
  const watch = (pg, tag) => {
    pg.on('pageerror', (e) => errors.push(`${tag} pageerror: ${e.message}`));
    pg.on('console', (msg) => { if (msg.type() === 'error') errors.push(`${tag} console: ${msg.text()}`); });
  };
  const p = await ctx.newPage();
  watch(p, 'desktop');
  const url = `${SITE}/?arena=${arena}&engine=${engine}&token=${HERMES}&from=${from}`;
  const go = async (pg, hash) => { await pg.evaluate((h) => { location.hash = h; }, hash); await pg.waitForTimeout(400); };
  const fresh = async (pg) => { await pg.evaluate(() => document.getElementById('refresh')?.click()); await pg.waitForTimeout(2500); };
  await p.goto(url + '#/arena');
  await p.waitForSelector('[data-enter="0"]', { timeout: 60000 });
  await p.click('#connect');

  // seal UP 5 HYPE on TEST/HYPE 5m through the UI; rivals fill both sides
  const r0 = await read(arena, A.arena.abi, 'currentRound', [0n]);
  await p.click('[data-q="0"][data-v="5"]');
  await p.click('[data-enter="0"]');
  await p.waitForFunction(() => /Sealed|rror|revert/i.test(document.querySelector('#msg-0')?.textContent || ''), null, { timeout: 60000 });
  log('SEAL:', await p.textContent('#msg-0'));
  await enter(rivals[0], 0, 2, '7.5'); await enter(rivals[1], 0, 1, '2'); await enter(rivals[2], 0, 2, '3.25');
  await enter(rivals[3], 1, 1, '4'); await enter(rivals[4], 1, 2, '6');
  // open a 4-hour market through the UI (custom pool address): it starts out warming its oracle
  await p.click('.open-market summary');
  await p.fill('#om-addr', pool);
  await p.selectOption('#om-q', '1');
  await p.selectOption('#om-period', '14400');
  await p.click('#om-go');
  await p.waitForFunction(() => /open\.|rror|revert/i.test(document.querySelector('#om-msg').textContent), null, { timeout: 120000 });
  log('OPEN HYPE/TEST 4h:', await p.textContent('#om-msg'));

  // the round locks and runs; TEST rises against HYPE; the next round fills
  const [, lock0, end0, revealEnd0] = await read(arena, A.arena.abi, 'times', [0n, r0]);
  await until(Number(lock0) + 151);
  await sellHype('900');
  await enter(rivals[0], 0, 1, '3'); await enter(rivals[5], 0, 2, '1.5'); await enter(rivals[1], 1, 2, '2.2');
  // duels: I post one through the UI (HYPE up, 15 min), a rival takes it, others post open challenges
  await go(p, '#/duels');
  await p.waitForTimeout(800);
  await p.selectOption('#du-market', '1');
  await p.fill('#du-stake', '2');
  await p.click('#du-go');
  await p.waitForFunction(() => /Posted|rror/i.test(document.querySelector('#du-msg').textContent), null, { timeout: 60000 });
  log('DUEL:', await p.textContent('#du-msg'));
  await write(rivals[2], arena, A.arena.abi, 'takeDuel', [0n], { value: parseEther('2') });
  const dl = BigInt((await chainNow()) + 2 * 86400);
  await write(rivals[3], arena, A.arena.abi, 'makeDuel', [0n, false, dl], { value: parseEther('5') });
  await write(rivals[4], arena, A.arena.abi, 'makeDuel', [1n, true, dl], { value: parseEther('1.5') });
  await write(rivals[5], arena, A.arena.abi, 'makeDuel', [0n, true, dl], { value: parseEther('10') });
  await fresh(p);
  await p.screenshot({ path: `${OUT}/duels-live-1440.png`, fullPage: true });
  await go(p, '#/arena'); await fresh(p);
  await p.screenshot({ path: `${OUT}/arena-live-1440.png`, fullPage: true });
  await go(p, '#/'); await fresh(p);
  await p.screenshot({ path: `${OUT}/home-live-1440.png`, fullPage: true });

  // the round ends; HYPE then rallies (my duel); everyone reveals (me through the UI)
  await until(Number(end0) + 2);
  await buyHype('1500');
  for (const r of rivals.slice(0, 3)) await revealAs(r, 0, r0);
  await go(p, '#/arena'); await fresh(p);
  await p.click('#my-list [data-reveal]');
  await p.waitForFunction(() => !document.querySelector('#my-list [data-reveal]'), null, { timeout: 60000 });
  log('MINE after reveal:', (await p.textContent('#my-list')).replace(/\s+/g, ' '));
  // settle my duel through the UI
  await bump(900);
  await go(p, '#/duels'); await fresh(p);
  await p.click('#du-live [data-settle]');
  await p.waitForFunction(() => /took|refunded/.test(document.querySelector('#du-done').textContent), null, { timeout: 60000 });
  log('DUEL settled:', (await p.textContent('#du-done')).replace(/\s+/g, ' '));
  // after the reveal window, claim through the UI
  await until(Number(revealEnd0) + 2);
  await go(p, '#/arena'); await fresh(p);
  const before = await pc.getBalance({ address: me });
  await p.click('#my-list [data-claim]');
  await p.waitForFunction(() => /claimed/.test(document.querySelector('#my-list').textContent), null, { timeout: 60000 });
  const won = Number(formatEther((await pc.getBalance({ address: me })) - before));
  log('CLAIMED:', won.toFixed(4), 'HYPE');
  if (!(won > 5)) throw new Error('claim did not pay a win');
  // fees: flush through the UI, then the operator burns
  await go(p, '#/burn'); await fresh(p);
  await p.click('#flush');
  await p.waitForFunction(() => /Sent|rror/i.test(document.querySelector('#flush-msg').textContent), null, { timeout: 60000 });
  log('FLUSH:', await p.textContent('#flush-msg'));
  await write(deployer, engine, A.engine.abi, 'burn', [1n]);
  // fresh rounds with stakes for the final screenshots
  await enter(rivals[0], 0, 1, '4'); await enter(rivals[1], 0, 2, '2.5'); await enter(rivals[2], 1, 1, '8'); await enter(rivals[3], 2, 2, '1');
  await enter(rivals[4], 0, 2, '3'); await enter(rivals[5], 2, 1, '12');

  // ------------------------------------------------------------------ every page, desktop and phone
  const mob = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const m = await mob.newPage();
  watch(m, 'mobile');
  await m.goto(url);
  const report = [];
  for (const [pg, tag] of [[p, '1440'], [m, '390']]) {
    for (const v of ['home', 'arena', 'duels', 'board', 'burn', 'docs']) {
      await go(pg, `#/${v}`);
      await fresh(pg);
      if (v === 'board') await pg.waitForFunction(() => document.querySelector('#leaders table'), null, { timeout: 30000 }).catch(() => {});
      const w = await pg.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
      report.push(`${tag} ${v}: width ${w.sw}/${w.iw}`);
      if (w.sw > w.iw) errors.push(`${tag} ${v}: horizontal scroll (${w.sw} > ${w.iw})`);
      await pg.screenshot({ path: `${OUT}/${v}-${tag}.png`, fullPage: true });
    }
  }
  await go(m, '#/');
  await m.click('#menu'); await m.waitForTimeout(300);
  await m.screenshot({ path: `${OUT}/menu-390.png` });
  log(report.join(' · '));
  log('LEADERS:', (await p.textContent('#leaders')).replace(/\s+/g, ' ').slice(0, 220));
  await browser.close();
  if (errors.length) { log('ERRORS:\n' + errors.join('\n')); process.exitCode = 1; } else log('OK: no console errors, no horizontal scroll. Screenshots in', OUT);
})().catch((e) => { console.log('FAIL', e.message); process.exitCode = 1; }).finally(() => procs.forEach((x) => x.kill()));
