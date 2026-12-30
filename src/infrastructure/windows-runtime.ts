import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const onWindows = process.platform === 'win32';
const packagedRuntime = join(dirname(process.execPath), 'Wid.WindowsRuntime.exe');
const packagedService = join(dirname(process.execPath), '..', 'Wid.Service.exe');
// An open conversation keeps its process while an update replaces these files, so WID looks once.
// The update replaces one after the other, so a conversation that starts meanwhile finds one.
const installedRuntime =
  onWindows && [packagedRuntime, packagedService].some((file) => existsSync(file))
    ? packagedRuntime
    : undefined;

export const windowsRuntimeExecutable = () =>
  onWindows ? (installedRuntime ?? process.env.WID_WINDOWS_RUNTIME_EXE) : undefined;

export const usesWindowsService = () => installedRuntime !== undefined;

// Node.js gives the program without links, so the folder of the runtime needs the same form.
const windowsPackage = resolve(
  dirname(realpathSync(process.execPath)),
  join('..', 'app', 'dist', 'server', 'cli.js'),
);
const npmPackage =
  /[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+[\\/]dist[\\/]server[\\/]cli\.js$/;

// npx and similar commands delete their copy later.
export const isTemporaryProgram = (cliPath: string) => /[\\/](?:_npx|dlx|bunx)\b/.test(cliPath);

// Agents start this program later, so neither the sources nor a temporary copy is one.
export const isInstalledProgram = (cliPath: string) =>
  usesWindowsService()
    ? resolve(cliPath).toLowerCase() === windowsPackage.toLowerCase()
    : npmPackage.test(cliPath) && !isTemporaryProgram(cliPath);

// The installer adds no command to PATH, so its terminal commands need the full paths.
export const terminalCommand = (cliPath: string) =>
  usesWindowsService() ? `& "${process.execPath}" "${cliPath}"` : 'widpad';

// PowerShell looks for a command in every module on the computer until it finds it. With the modules
// of Azure, this took 20 to 40 seconds, longer than WID waits. These modules load without a search.
export const loadModules = (...names: string[]) =>
  ['Microsoft.PowerShell.Utility', ...names]
    .map((name) => `Import-Module "$PSHOME\\Modules\\${name}"`)
    .join('\n');

// The npm package has no program of its own for Windows, so PowerShell compiles these files of it.
export const compileNative = (...files: string[]) => {
  const root = import.meta.url.endsWith('.ts') ? '../..' : '../../..';
  const paths = files.map((file) => {
    const path = fileURLToPath(new URL(`${root}/native/windows-runtime/${file}`, import.meta.url));
    const encoded = Buffer.from(path).toString('base64');
    return `([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')))`;
  });
  return `Add-Type -LiteralPath ${paths.join(', ')}`;
};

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
