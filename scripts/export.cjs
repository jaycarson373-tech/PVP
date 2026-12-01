// Copies the PvpArena ABI and bytecode into the web app.
const a = require('../artifacts/contracts/PvpArena.sol/PvpArena.json');
require('fs').writeFileSync(__dirname + '/../web/src/generated/pvp.ts', '// Generated from the Hardhat build: npm run compile\nexport const pvpAbi = ' + JSON.stringify(a.abi) + ' as const;\nexport const pvpBytecode = ' + JSON.stringify(a.bytecode) + ' as `0x${string}`;\n');
