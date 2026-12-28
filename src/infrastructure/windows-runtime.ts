import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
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

// Node.js gives the program without links, so the folder of the runtime needs the same form.
const windowsPackage = resolve(
  dirname(realpathSync(process.execPath)),
  join('..', 'app', 'dist', 'server', 'cli.js'),
);
const npmPackage =
  /[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+[\\/]dist[\\/]server[\\/]cli\.js$/;
const temporaryPackage = /[\\/](?:_npx|dlx|bunx)\b/;

// Agents start this program later. The sources are not an installation, and npx deletes its copy.
export const isInstalledProgram = (cliPath: string) =>
  usesWindowsService()
    ? resolve(cliPath).toLowerCase() === windowsPackage.toLowerCase()
    : npmPackage.test(cliPath) && !temporaryPackage.test(cliPath);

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
