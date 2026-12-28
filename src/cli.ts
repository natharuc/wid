import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

// An update replaces the files of WID one after the other. A conversation that opens just then can
// find files of two versions, and its agent starts WID only once. So this file needs no other one
// of WID, and starts again until they fit.
const attempt = Number(process.env.WID_START_ATTEMPT) || 1;
await import('./commands.js').catch(async (error) => {
  if (process.argv[2] !== 'mcp' || attempt === 10) throw error;
  await delay(300);
  spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
    env: { ...process.env, WID_START_ATTEMPT: String(attempt + 1) },
    stdio: 'inherit',
    windowsHide: true,
  }).once('exit', (code) => {
    process.exitCode = code ?? 1;
  });
});
