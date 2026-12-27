/** PEND-306: healthcheck do contêiner. `node dist/api/src/scheduler/worker-heartbeat-check.js <nome>:<segundos> ...` (0 saudável, 1 não). */
import { checkHeartbeats } from './worker-heartbeat.js';

const result = checkHeartbeats(process.argv.slice(2));
process.stdout.write(`${JSON.stringify(result)}\n`);
process.exitCode = result.ok ? 0 : 1;
