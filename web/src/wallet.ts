// Wallet: connect, send, and the signature-derived salts that let a player reveal from any device.
import { createWalletClient, custom, encodeAbiParameters, keccak256, toHex, type Address, type Hex } from 'viem';
import { pc, elysium, ARENA, store, short } from './chain';

type Eth = { request: (a: { method: string; params?: unknown[] }) => Promise<unknown>; on?: (e: string, f: (x: unknown) => void) => void };
const eth = (window as unknown as { ethereum?: Eth }).ethereum;
export let account: Address | undefined;
const listeners: (() => void)[] = [];
export const onAccount = (f: () => void) => listeners.push(f);

export async function connect(): Promise<Address> {
  if (!eth) throw new Error('No browser wallet found. Install one that can add custom networks (Rabby, MetaMask, Frame).');
  const [a] = (await eth.request({ method: 'eth_requestAccounts' })) as Address[];
  try { await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: toHex(elysium.id) }] }); }
  catch {
    await eth.request({ method: 'wallet_addEthereumChain', params: [{ chainId: toHex(elysium.id), chainName: 'Elysium', nativeCurrency: elysium.nativeCurrency, rpcUrls: elysium.rpcUrls.default.http, blockExplorerUrls: [elysium.blockExplorers.default.url] }] });
  }
  setAccount(a);
  return a;
}
function setAccount(a: Address | undefined) {
  account = a;
  const b = document.getElementById('connect');
  if (b) { b.textContent = a ? short(a) : 'Connect'; b.classList.toggle('ghost', !!a); }
  listeners.forEach((f) => f());
}
eth?.on?.('accountsChanged', (x) => setAccount((x as Address[])[0]));
// reconnect silently if the wallet already trusts this site
eth?.request({ method: 'eth_accounts' }).then((x) => { const a = (x as Address[])[0]; if (a) setAccount(a); }).catch(() => {});

export const me = async () => account ?? (await connect());
const wallet = () => createWalletClient({ chain: elysium, transport: custom(eth!) });

/** Simulate first (so reverts surface with their reason), then send and wait. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function send(req: any) {
  const { request } = await pc.simulateContract(req);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const hash = await wallet().writeContract(request as any);
  const r = await pc.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`Transaction failed: ${hash}`);
  return r;
}

/** Your salt for a round: the hash of a wallet signature, so the same wallet rebuilds it anywhere. */
export async function saltFor(m: number, r: bigint): Promise<Hex> {
  const a = await me();
  const k = `pvp:sig:${ARENA}:${m}:${r}:${a}`.toLowerCase();
  let sig = store.get(k) as Hex | null;
  if (!sig) {
    sig = await wallet().signMessage({ account: a, message: `PVP sealed side\narena ${ARENA}\nmarket ${m}\nround ${r}\n\nSigning this only creates your secret salt. It costs nothing.` });
    store.set(k, sig);
  }
  return keccak256(sig);
}
export const commitOf = (side: number, salt: Hex, player: Address, m: number, r: bigint) =>
  keccak256(encodeAbiParameters([{ type: 'uint8' }, { type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }], [side, salt, player, BigInt(m), r]));
