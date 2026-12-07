// Deploys the $PVP BurnEngine and the PvpArena (fees -> engine) on Elysium, optionally opens and warms the
// launch markets, and writes deployments/<network>.json plus the site's env lines.
//
//   npx hardhat run scripts/deploy.ts --network elysium
//
// No key ever lives in this repo or its config. Pick a signer at runtime:
//   SIGNER=frame     eth_sendTransaction through Frame (FRAME_URL, default http://127.0.0.1:1248), which signs
//                    on a Ledger / Trezor / GridPlus or its own hot account. Recommended.
//   SIGNER=keystore  KEYSTORE=~/.foundry/keystores/deployer: an encrypted JSON keystore (geth / `cast wallet
//                    import` format). The password is prompted (or KEYSTORE_PASSWORD for unattended runs).
//   SIGNER=env       DEPLOYER_KEY in the process environment, for CI only. Never in a file.
//
// Required: PVP_TOKEN (the $PVP Montra coin). Optional: ENGINE_OWNER, ENGINE_OPERATOR (default: the deployer),
// MAX_PER_RUN (HYPE, default 25), COOLDOWN (s, 3600), STALE_AFTER (s, 86400), OPEN_MARKETS=1, WARM=1.
// REHEARSE=1 with --network hardhat runs the whole thing on a local Elysium fork with an impersonated signer.
import hre from "hardhat";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import {
  createPublicClient, createWalletClient, custom, http, parseEther, parseAbi, keccak256, concat, getAddress,
  type Address, type Hex, type PublicClient, type WalletClient, type Account,
} from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";

export const ELYSIUM = 99901;
export const ADDR = {
  whype: "0xbA876237B0F021A6c6D852d6c26E107997cC5E81",
  uniFactory: "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f",
  ramsesFactory: "0x29cd8852FF040CfE74fb20277A121eD1293AFb41",
  poolManager: "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1",
  montraHook: "0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec",
} as const satisfies Record<string, Address>;

/** Launch markets: deep pools only (see minDepth in PvpArena). Each is skipped if the pool doesn't qualify. */
export const LAUNCH_MARKETS: { name: string; pool: Address; period: number; hypeMeasured: boolean }[] = [
  { name: "HYPE/USDC 5m", pool: "0xd329b88ba62483918c3f6c9421178345cf9eebc2", period: 300, hypeMeasured: true },
  { name: "HYPE/USDC 15m", pool: "0xd329b88ba62483918c3f6c9421178345cf9eebc2", period: 900, hypeMeasured: true },
  { name: "HYPE/USDC 1h", pool: "0xd329b88ba62483918c3f6c9421178345cf9eebc2", period: 3600, hypeMeasured: true },
  { name: "HYPE/USDC 4h", pool: "0xd329b88ba62483918c3f6c9421178345cf9eebc2", period: 14400, hypeMeasured: true },
  { name: "KNTQ/HYPE 1h", pool: "0xde07161f99a7c01c56f602e73f31918cbdac9bbc", period: 3600, hypeMeasured: false },
  { name: "KNTQ/HYPE 4h", pool: "0xde07161f99a7c01c56f602e73f31918cbdac9bbc", period: 14400, hypeMeasured: false },
];

export type DeployConfig = {
  token: Address;
  owner?: Address;
  operator?: Address;
  maxPerRun?: bigint;
  cooldown?: bigint;
  staleAfter?: bigint;
  openMarkets?: boolean;
  warm?: boolean;
  markets?: typeof LAUNCH_MARKETS;
};

const montra = parseAbi(["function hook() view returns (address)", "function poolId() view returns (bytes32)", "function symbol() view returns (string)"]);

/** The whole deployment, signer-agnostic so the CLI, the e2e run and the tests share it. */
export async function deployPvp(pc: PublicClient, wc: WalletClient, account: Account | Address, cfg: DeployConfig, log = console.log) {
  const chainId = await pc.getChainId();
  if (chainId !== ELYSIUM) throw new Error(`Refusing to deploy: chainId ${chainId} is not Elysium (${ELYSIUM}).`);
  const from = typeof account === "string" ? account : account.address;
  const code = await pc.getCode({ address: cfg.token });
  if (!code || code === "0x") throw new Error(`PVP_TOKEN ${cfg.token} has no code.`);
  const hook = (await pc.readContract({ address: cfg.token, abi: montra, functionName: "hook" })) as Address;
  if (getAddress(hook) !== getAddress(ADDR.montraHook)) throw new Error(`PVP_TOKEN is not a Montra coin (hook ${hook}).`);
  const symbol = await pc.readContract({ address: cfg.token, abi: montra, functionName: "symbol" }).catch(() => "?");
  log(`chain ${chainId} · deployer ${from} · token ${symbol} ${cfg.token}`);

  const engineArt = await hre.artifacts.readArtifact("BurnEngine");
  const arenaArt = await hre.artifacts.readArtifact("PvpArena");
  const send = async (label: string, p: Promise<Hex>) => {
    const hash = await p;
    const rc = await pc.waitForTransactionReceipt({ hash });
    if (rc.status !== "success") throw new Error(`${label} failed: ${hash}`);
    log(`  ${label}: ${hash} (gas ${rc.gasUsed})`);
    return rc;
  };
  const engineArgs = [
    ADDR.poolManager, cfg.token, ADDR.montraHook, cfg.owner ?? from, cfg.operator ?? from,
    cfg.maxPerRun ?? parseEther("25"), cfg.cooldown ?? 3600n, cfg.staleAfter ?? 86400n,
  ] as const;
  const e = await send("BurnEngine", wc.deployContract({ abi: engineArt.abi, bytecode: engineArt.bytecode as Hex, args: engineArgs, account, chain: null }));
  const engine = e.contractAddress!;
  const a = await send("PvpArena", wc.deployContract({ abi: arenaArt.abi, bytecode: arenaArt.bytecode as Hex, args: [ADDR.whype, ADDR.uniFactory, ADDR.ramsesFactory, engine], account, chain: null }));
  const arena = a.contractAddress!;
  log(`BurnEngine ${engine}\nPvpArena   ${arena} (block ${a.blockNumber})`);

  const markets: { id: number; name: string }[] = [];
  if (cfg.openMarkets) {
    for (const m of cfg.markets ?? LAUNCH_MARKETS) {
      try {
        await pc.simulateContract({ address: arena, abi: arenaArt.abi, functionName: "openMarket", args: [m.pool, m.period, m.hypeMeasured], account: from });
      } catch (err) {
        const e = err as { shortMessage?: string; details?: string; message: string };
        log(`  skip ${m.name}: ${[e.shortMessage, e.details].filter(Boolean).join(" ") || e.message}`);
        continue;
      }
      await send(`open ${m.name}`, wc.writeContract({ address: arena, abi: arenaArt.abi, functionName: "openMarket", args: [m.pool, m.period, m.hypeMeasured], account, chain: null, gas: 16_000_000n }));
      markets.push({ id: markets.length, name: m.name });
    }
    if (cfg.warm) {
      // grow each pool's oracle to what its longest market needs, 600 slots (~13.5M gas) per transaction
      for (const { id, name } of markets) {
        for (;;) {
          const [, , next, need] = (await pc.readContract({ address: arena, abi: arenaArt.abi, functionName: "ready", args: [BigInt(id)] })) as [boolean, number, number, number];
          if (next >= need) break;
          await send(`warm ${name} (${next}/${need})`, wc.writeContract({ address: arena, abi: arenaArt.abi, functionName: "warm", args: [BigInt(id)], account, chain: null, gas: 16_000_000n }));
        }
      }
    }
  }
  return { engine, arena, arenaBlock: a.blockNumber, engineBlock: e.blockNumber, markets };
}

// ---------------------------------------------------------------------------------------------- signers

/** Decrypts a v3 JSON keystore (scrypt or pbkdf2, aes-128-ctr), as written by geth or `cast wallet import`. */
export function decryptKeystore(json: string, password: string): Hex {
  const k = JSON.parse(json);
  const c = k.crypto ?? k.Crypto;
  const p = c.kdfparams;
  const salt = Buffer.from(p.salt, "hex");
  const dk = c.kdf === "scrypt"
    ? crypto.scryptSync(password, salt, p.dklen, { N: p.n, r: p.r, p: p.p, maxmem: 256 * p.n * p.r + 1024 * 1024 })
    : crypto.pbkdf2Sync(password, salt, p.c, p.dklen, "sha256");
  const ct = Buffer.from(c.ciphertext, "hex");
  const mac = keccak256(concat([dk.subarray(16, 32), ct]));
  if (mac.slice(2) !== String(c.mac).toLowerCase()) throw new Error("Wrong keystore password.");
  const d = crypto.createDecipheriv("aes-128-ctr", dk.subarray(0, 16), Buffer.from(c.cipherparams.iv, "hex"));
  return ("0x" + Buffer.concat([d.update(ct), d.final()]).toString("hex")) as Hex;
}

function askHidden(q: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => { if (s.startsWith(q)) process.stdout.write(q); };
    rl.question(q, (a) => { rl.close(); process.stdout.write("\n"); resolve(a); });
  });
}

async function signer(rpc: string): Promise<{ wc: WalletClient; account: Account | Address }> {
  const mode = process.env.SIGNER;
  if (mode === "frame") {
    const transport = http(process.env.FRAME_URL || "http://127.0.0.1:1248");
    const probe = createWalletClient({ transport });
    const [addr] = await probe.requestAddresses();
    return { wc: createWalletClient({ account: addr, transport }), account: addr };
  }
  let key: Hex | undefined;
  if (mode === "keystore") {
    const file = (process.env.KEYSTORE || "").replace(/^~/, process.env.HOME || "~");
    if (!file || !fs.existsSync(file)) throw new Error("Set KEYSTORE to an encrypted JSON keystore file.");
    const pw = process.env.KEYSTORE_PASSWORD ?? (await askHidden(`Password for ${path.basename(file)}: `));
    key = decryptKeystore(fs.readFileSync(file, "utf8"), pw);
  } else if (mode === "env") {
    key = process.env.DEPLOYER_KEY as Hex | undefined;
    if (!key) throw new Error("SIGNER=env needs DEPLOYER_KEY in the environment.");
  } else {
    throw new Error("Choose a signer: SIGNER=frame | keystore | env (see the header of scripts/deploy.ts).");
  }
  const account = privateKeyToAccount(key);
  return { wc: createWalletClient({ account, transport: http(rpc) }), account };
}

// ---------------------------------------------------------------------------------------------- CLI

async function main() {
  const env = (k: string) => process.env[k] || undefined;
  const token = env("PVP_TOKEN") as Address | undefined;
  if (!token) throw new Error("Set PVP_TOKEN to the $PVP Montra coin address.");
  const cfg: DeployConfig = {
    token,
    owner: env("ENGINE_OWNER") as Address | undefined,
    operator: env("ENGINE_OPERATOR") as Address | undefined,
    maxPerRun: env("MAX_PER_RUN") ? parseEther(env("MAX_PER_RUN")!) : undefined,
    cooldown: env("COOLDOWN") ? BigInt(env("COOLDOWN")!) : undefined,
    staleAfter: env("STALE_AFTER") ? BigInt(env("STALE_AFTER")!) : undefined,
    openMarkets: env("OPEN_MARKETS") === "1",
    warm: env("WARM") === "1",
  };
  let pc: PublicClient, wc: WalletClient, account: Account | Address;
  if (hre.network.name === "hardhat") {
    if (env("REHEARSE") !== "1") throw new Error("--network hardhat is an in-memory fork: set REHEARSE=1 to rehearse, or use --network elysium.");
    const t = custom(hre.network.provider);
    pc = createPublicClient({ transport: t }) as PublicClient;
    account = privateKeyToAccount(generatePrivateKey()).address; // a throwaway impersonated address
    await hre.network.provider.send("hardhat_setBalance", [account, "0x" + parseEther("1000").toString(16)]);
    await hre.network.provider.send("hardhat_impersonateAccount", [account]);
    wc = createWalletClient({ account, transport: t });
    console.log("REHEARSAL on a local Elysium fork: nothing is broadcast.");
  } else {
    const rpc = (hre.network.config as { url: string }).url;
    pc = createPublicClient({ transport: http(rpc) }) as PublicClient;
    ({ wc, account } = await signer(rpc));
  }
  const out = await deployPvp(pc, wc, account, cfg);
  const file = path.join(__dirname, "..", "deployments", `${hre.network.name === "hardhat" ? "rehearsal" : hre.network.name}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ chainId: ELYSIUM, token, ...out, arenaBlock: String(out.arenaBlock), engineBlock: String(out.engineBlock), at: new Date().toISOString() }, null, 2) + "\n");
  console.log(`\nWrote ${path.relative(process.cwd(), file)}. Site env:\n  VITE_PVP=${out.arena}\n  VITE_PVP_FROM=${out.arenaBlock}\n  VITE_BURN_ENGINE=${out.engine}\n  VITE_PVP_TOKEN=${token}`);
  console.log("Next: make the engine the token's Montra fee recipient (optional), and verify both contracts on the explorer.");
}

if (require.main === module) main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
