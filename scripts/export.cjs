// Copies the contract ABIs into the web app (npm run compile).
const fs = require('fs');
const abi = (p) => JSON.stringify(require(`../artifacts/contracts/${p}`).abi);
fs.writeFileSync(__dirname + '/../web/src/generated/abi.ts',
  '// Generated from the Hardhat build: npm run compile\n' +
  `export const pvpAbi = ${abi('PvpArena.sol/PvpArena.json')} as const;\n` +
  `export const burnAbi = ${abi('BurnEngine.sol/BurnEngine.json')} as const;\n`);
