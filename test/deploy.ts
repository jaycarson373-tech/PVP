// The deploy script, rehearsed on the fork: chain guard, token checks, wiring, launch markets, keystores.
import hre from "hardhat";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createPublicClient, createWalletClient, custom, getAddress, parseEther, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { deployPvp, decryptKeystore } from "../scripts/deploy";
import { expect, net, trader, freshPool, HERMES, WHYPE } from "./helpers";

async function rehearsalSigner() {
  const t = custom(hre.network.provider);
  const account = privateKeyToAccount(generatePrivateKey()).address;
  await net("hardhat_setBalance", [account, "0x" + parseEther("1000").toString(16)]);
  await net("hardhat_impersonateAccount", [account]);
  return { pc: createPublicClient({ transport: t }) as PublicClient, wc: createWalletClient({ account, transport: t }), account };
}

describe("deploy script", () => {
  it("refuses any chain but Elysium and any token that isn't a Montra coin", async () => {
    const { pc, wc, account } = await rehearsalSigner();
    const wrongChain = { ...pc, getChainId: async () => 1 } as PublicClient;
    await expect(deployPvp(wrongChain, wc, account, { token: HERMES }, () => {})).to.be.rejectedWith("not Elysium");
    await expect(deployPvp(pc, wc, account, { token: WHYPE }, () => {})).to.be.rejected;
    await expect(deployPvp(pc, wc, account, { token: "0x000000000000000000000000000000000000bEEF" }, () => {})).to.be.rejectedWith("no code");
  });

  it("deploys the engine and the arena wired together, opens markets that qualify and warms their oracles", async () => {
    const { pc, wc, account } = await rehearsalSigner();
    const t = await trader();
    const deep = (await freshPool(t, "40000", 2)).pool; // deep, but a 2-slot oracle: the script has to warm it
    const shallow = (await freshPool(t, "3000", 2)).pool;
    const lines: string[] = [];
    const out = await deployPvp(pc, wc, account, {
      token: HERMES, openMarkets: true, warm: true,
      markets: [
        { name: "DEEP 5m", pool: deep, period: 300, hypeMeasured: true },
        { name: "SHALLOW 5m", pool: shallow, period: 300, hypeMeasured: true },
        { name: "SHALLOW 1h", pool: shallow, period: 3600, hypeMeasured: true },
      ],
    }, (l) => lines.push(l));
    const arena = await hre.viem.getContractAt("PvpArena", out.arena);
    const engine = await hre.viem.getContractAt("BurnEngine", out.engine);
    expect(getAddress(await arena.read.burnEngine())).to.equal(getAddress(out.engine));
    expect(getAddress(await engine.read.token())).to.equal(getAddress(HERMES));
    expect(getAddress(await engine.read.owner())).to.equal(getAddress(account));
    expect(await engine.read.maxPerRun()).to.equal(parseEther("25"));
    expect(out.markets.map((m) => m.name), lines.join("\n")).to.deep.equal(["DEEP 5m", "SHALLOW 1h"]);
    expect(lines.some((l) => /skip SHALLOW 5m: .*ShallowPool/.test(l))).to.equal(true);
    for (const id of [0n, 1n]) {
      const [, , next, need] = await arena.read.ready([id]);
      expect(next >= need).to.equal(true); // warmed: grows into readiness as the pool trades
    }
  });

  it("reads keystores written by `cast wallet` (scrypt, aes-128-ctr)", function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pvp-ks-"));
    let out: string;
    try { out = execFileSync("cast", ["wallet", "new", dir, "--unsafe-password", "pvp"], { encoding: "utf8" }); }
    catch { this.skip(); return; }
    const addr = out.match(/0x[0-9a-fA-F]{40}/)![0];
    const file = path.join(dir, fs.readdirSync(dir)[0]);
    const key = decryptKeystore(fs.readFileSync(file, "utf8"), "pvp");
    expect(getAddress(privateKeyToAccount(key).address)).to.equal(getAddress(addr));
    expect(() => decryptKeystore(fs.readFileSync(file, "utf8"), "nope")).to.throw("Wrong keystore password");
    fs.rmSync(dir, { recursive: true });
  });
});
