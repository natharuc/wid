import { parentPort, workerData } from 'node:worker_threads';
import { runHistoryPass } from './ai-history-pass.js';

const { home, database, key } = workerData as { home?: string; database: string; key: string };
const result = await runHistoryPass({
  home,
  database,
  key: Buffer.from(key, 'hex'),
  onProgress: (progress) => parentPort!.postMessage({ progress: { ...progress } }),
});
parentPort!.postMessage({ result });
