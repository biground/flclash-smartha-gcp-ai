// Optional real-browser QA fixture. No controller or subscription networking exists.
import { createAppServer, SmartHaEngine } from '../../src/index.mjs';

const engine = new SmartHaEngine({ client: {
  getProxies: async () => ({ proxies: {} }),
  probeNodeDelay: async () => { throw new Error('No network in browser fixture'); },
  selectGroupProxy: async () => { throw new Error('No switching in browser fixture'); },
} });
const app = createAppServer(engine);
const address = await app.start(0, '127.0.0.1');
console.log(`http://127.0.0.1:${address.port}`);
process.stdin.resume();
process.stdin.on('data', async () => { await app.stop(); process.exitCode = 0; process.stdin.destroy(); });
process.on('SIGTERM', async () => { await app.stop(); process.exit(0); });
