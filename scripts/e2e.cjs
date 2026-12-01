// Browser end-to-end on a local Elysium fork: `npx hardhat node --port 8548` and the site on :5193 pointed at it
// (VITE_ELYSIUM_RPC=http://127.0.0.1:8548). Drives the real UI with an injected test wallet.
const { chromium } = require('playwright');
const { createPublicClient, createWalletClient, http, parseEther, parseAbi, keccak256, encodeAbiParameters, toHex } = require('viem');
const OUT = process.env.OUT || '.';
const RPC = 'http://127.0.0.1:8548';
const rand = () => '0x' + [...Array(40)].map(() => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');
const rpc = (m, p = []) => fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: m, params: p }) }).then(r => r.json()).then(j => { if (j.error) throw new Error(j.error.message); return j.result; });
const fund = async (a, n = '100000') => { await rpc('hardhat_setBalance', [a, '0x' + parseEther(n).toString(16)]); await rpc('hardhat_impersonateAccount', [a]); };
const pc = createPublicClient({ transport: http(RPC) });
const wc = (a) => createWalletClient({ account: a, transport: http(RPC) });
const USDC_POOL = '0xd329b88ba62483918c3f6c9421178345cf9eebc2', WHYPE = '0xbA876237B0F021A6c6D852d6c26E107997cC5E81';
const pvpAbi = require('../artifacts/contracts/PvpArena.sol/PvpArena.json').abi;
const swapArt = require('../artifacts/contracts/test/TestSwapper.sol/TestSwapper.json');
const bump = async (s) => { await rpc('evm_increaseTime', [s]); await rpc('evm_mine'); };
const chainNow = async () => Number((await pc.getBlock()).timestamp);

(async () => {
  const A = rand(), whale = rand(), rival = rand();
  for (const x of [A, whale, rival]) await fund(x, '1000000');
  // whale: wrap HYPE, deploy a swapper, deepen the pool's price memory, then let time pass
  await wc(whale).writeContract({ address: WHYPE, abi: parseAbi(['function deposit() payable']), functionName: 'deposit', value: parseEther('50000'), chain: null });
  const sh = await wc(whale).deployContract({ abi: swapArt.abi, bytecode: swapArt.bytecode, chain: null });
  const swapper = (await pc.waitForTransactionReceipt({ hash: sh })).contractAddress;
  await wc(whale).writeContract({ address: WHYPE, abi: parseAbi(['function approve(address,uint256) returns (bool)']), functionName: 'approve', args: [swapper, 2n ** 255n], chain: null });
  await wc(whale).writeContract({ address: USDC_POOL, abi: parseAbi(['function increaseObservationCardinalityNext(uint16)']), functionName: 'increaseObservationCardinalityNext', args: [300], chain: null });
  await bump(3 * 3600);

  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 1440, height: 1000 } });
  p.on('pageerror', e => console.log('PAGEERR', e.message));
  p.on('dialog', d => { console.log('DIALOG', d.message()); d.dismiss(); });
  await p.addInitScript(([u, acct]) => {
    window.ethereum = { request: async ({ method, params }) => {
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [acct];
      if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') return null;
      if (method === 'eth_chainId') return '0x1863d';
      if (method === 'personal_sign') { const enc = new TextEncoder().encode(params[0] + acct); const h = await crypto.subtle.digest('SHA-256', enc); return '0x' + [...new Uint8Array(h)].map(x => x.toString(16).padStart(2, '0')).join('').repeat(2) + '1b'; }
      if (method === 'eth_sendTransaction') params = [{ ...params[0], from: acct }];
      const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then(r => r.json());
      if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code, data: r.error.data });
      return r.result;
    } };
  }, [RPC, A]);
  await p.goto('http://localhost:5193/');
  await p.waitForTimeout(2000);
  await p.click('#connect');
  await p.click('#deploy');
  await p.waitForFunction(() => /Deployed|rror/i.test(document.querySelector('#deploy-out').textContent), null, { timeout: 60000 });
  console.log('DEPLOY:', await p.textContent('#deploy-out'));
  const arena = await p.evaluate(() => localStorage.getItem('pvp:arena'));
  await p.click('.open-market summary');
  await p.selectOption('#om-period', '300');
  await p.click('#om-go');
  await p.waitForFunction(() => /open\.|rror|revert/i.test(document.querySelector('#om-msg').textContent), null, { timeout: 60000 });
  console.log('OPEN:', await p.textContent('#om-msg'));
  await p.waitForSelector('[data-enter="0"]', { timeout: 30000 });
  // seal DOWN with 1 HYPE through the UI
  await p.click('[data-m="0"][data-side="2"]');
  await p.fill('#stake-0', '1');
  await p.click('[data-enter="0"]');
  await p.waitForFunction(() => /Sealed|rror|revert/i.test(document.querySelector('#msg-0')?.textContent || ''), null, { timeout: 60000 });
  console.log('SEAL:', await p.textContent('#msg-0'));
  // a rival seals UP with 2 HYPE directly
  const r = await pc.readContract({ address: arena, abi: pvpAbi, functionName: 'currentRound', args: [0n] });
  const salt = keccak256(toHex('rival'));
  const commit = keccak256(encodeAbiParameters([{ type: 'uint8' }, { type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }], [1, salt, rival, 0n, r]));
  await wc(rival).writeContract({ address: arena, abi: pvpAbi, functionName: 'enter', args: [0n, commit], value: parseEther('2'), chain: null });
  const [, lock, end, revealEnd] = await pc.readContract({ address: arena, abi: pvpAbi, functionName: 'times', args: [0n, r] });
  // the round runs: HYPE falls
  await bump(Number(lock) - (await chainNow()) + 1);
  await wc(whale).writeContract({ address: swapper, abi: swapArt.abi, functionName: 'swap', args: [USDC_POOL, false, parseEther('800')], chain: null });
  await bump(Number(end) - (await chainNow()) + 1);
  await wc(rival).writeContract({ address: arena, abi: pvpAbi, functionName: 'reveal', args: [0n, r, 1, salt], chain: null });
  await p.click('#refresh'); await p.waitForTimeout(4000);
  console.log('MINE before reveal:', (await p.textContent('#my-list')).replace(/\s+/g, ' '));
  await p.click('[data-reveal]');
  await p.waitForTimeout(5000);
  console.log('MINE after reveal:', (await p.textContent('#my-list')).replace(/\s+/g, ' '));
  await bump(Number(revealEnd) - (await chainNow()) + 1);
  await p.click('#refresh'); await p.waitForTimeout(4000);
  const before = await pc.getBalance({ address: A });
  await p.click('[data-claim]');
  await p.waitForTimeout(5000);
  console.log('WON:', Number(await pc.getBalance({ address: A }) - before) / 1e18, 'HYPE');
  console.log('MINE after claim:', (await p.textContent('#my-list')).replace(/\s+/g, ' '));
  // duel: post UP 1 HYPE in the UI, the rival takes it
  await p.fill('#du-stake', '1');
  await p.click('#du-go');
  await p.waitForFunction(() => /Posted|rror/i.test(document.querySelector('#du-msg').textContent), null, { timeout: 60000 });
  await wc(rival).writeContract({ address: arena, abi: pvpAbi, functionName: 'takeDuel', args: [0n], value: parseEther('1'), chain: null });
  await p.click('#refresh'); await p.waitForTimeout(4000);
  console.log('DUELS live:', (await p.textContent('#du-list')).replace(/\s+/g, ' '));
  await p.screenshot({ path: OUT + '/pvp-desk.png', fullPage: true });
  await bump(400);
  await p.click('#refresh'); await p.waitForTimeout(4000);
  await p.click('[data-settle]'); await p.waitForTimeout(5000);
  console.log('DUELS settled:', (await p.textContent('#du-list')).replace(/\s+/g, ' '));
  const m = await b.newPage({ viewport: { width: 390, height: 844 } });
  await m.goto('http://localhost:5193/');
  await m.evaluate((x) => localStorage.setItem('pvp:arena', x), arena);
  await m.reload(); await m.waitForTimeout(5000);
  await m.screenshot({ path: OUT + '/pvp-mob.png', fullPage: true });
  console.log('mobile width', await m.evaluate(() => document.documentElement.scrollWidth));
  await b.close();
})().catch(e => { console.log('FAIL', e.message); process.exit(1); });
