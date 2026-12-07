// A tiny JSON-RPC proxy between a Hardhat fork and the Elysium RPC, for tests and local demos only.
//
// Hardhat's fork reads every storage slot it hasn't seen from the RPC, including slots of contracts created
// *after* the fork block (a pool the tests deploy), at ~0.2 s per slot. Growing a pool's oracle by thousands
// of slots then takes most of an hour. This proxy answers eth_getStorageAt with zero for any account that
// doesn't exist at the requested block (no code, no nonce, no balance), which is exactly what the chain
// would answer, and forwards everything else untouched.
const http = require("node:http");

function startForkProxy(upstream, port) {
  const absent = new Map();
  const post = (body) =>
    fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
  const isAbsent = (addr, block) => {
    const key = `${addr.toLowerCase()}@${block}`;
    if (!absent.has(key)) {
      const q = (id, method) => ({ jsonrpc: "2.0", id, method, params: [addr, block] });
      absent.set(key, Promise.all([post(q(1, "eth_getCode")), post(q(2, "eth_getTransactionCount")), post(q(3, "eth_getBalance"))])
        .then(([c, n, b]) => c.result === "0x" && BigInt(n.result) === 0n && BigInt(b.result) === 0n)
        .catch(() => false));
    }
    return absent.get(key);
  };
  const one = async (req) => {
    if (req.method === "eth_getStorageAt" && Array.isArray(req.params) && (await isAbsent(req.params[0], req.params[2] ?? "latest"))) {
      return { jsonrpc: "2.0", id: req.id, result: "0x" + "0".repeat(64) };
    }
    return post(req);
  };
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", async () => {
      try {
        const body = JSON.parse(data);
        const out = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(out));
      } catch (e) {
        res.writeHead(502);
        res.end(String(e));
      }
    });
  });
  server.on("error", (e) => { console.error(`fork proxy on :${port}: ${e.message}`); process.exit(1); });
  server.listen(port, "127.0.0.1");
  server.unref();
  return `http://127.0.0.1:${port}`;
}

module.exports = { startForkProxy };
