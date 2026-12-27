import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const installedRuntime = join(dirname(process.execPath), 'Wid.WindowsRuntime.exe');

export function windowsRuntimeExecutable() {
  if (process.platform !== 'win32') return undefined;
  if (existsSync(installedRuntime)) return installedRuntime;
  return process.env.WID_WINDOWS_RUNTIME_EXE;
}

export function usesWindowsService() {
  return process.platform === 'win32' && existsSync(installedRuntime);
}

// The installer adds no command to PATH, so its terminal commands need the full paths.
export const terminalCommand = (cliPath: string) =>
  usesWindowsService() ? `& "${process.execPath}" "${cliPath}"` : 'wid';

export async function runWindowsRuntime(
  executable: string,
  args: string[],
  options: { timeout: number; maxBuffer?: number; signal?: AbortSignal },
) {
  const { stdout } = await execute(executable, args, {
    ...options,
    windowsHide: true,
    encoding: 'utf8',
  });
  return stdout.trim();
}
