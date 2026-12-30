import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { openInBrowser } from '../infrastructure/browser.js';
import { defaultDataDir, isStandardDataDir } from '../infrastructure/settings.js';
import { isInstalledProgram, isTemporaryProgram } from '../infrastructure/windows-runtime.js';
import { serviceUrl } from '../runtime.js';
import { VERSION } from '../version.js';

const name = 'widpad';
const execute = promisify(execFile);

// npx runs a copy that npm deletes later, or one that it finds in the folder of the person or
// among the global packages.
export const runsFromNpx = (cliPath: string, env = process.env) =>
  isTemporaryProgram(cliPath) || (env.npm_command === 'exec' && isInstalledProgram(cliPath));

export interface InstallOptions {
  // The program of the npm that runs this copy.
  npm?: string;
  // The service that the Windows installer adds.
  windowsService?: string;
}

// Agents start WID later, so they need a copy that stays. This installs the version that runs here
// for the account, or updates the installed one, starts it and opens the dashboard.
export async function installWithNpm(
  directory: string,
  {
    npm = process.env.npm_execpath,
    windowsService = join(
      process.env.ProgramFiles ?? 'C:\\Program Files',
      'WID',
      'Wid.Service.exe',
    ),
  }: InstallOptions = {},
) {
  const windows = process.platform === 'win32';
  const url = await serviceUrl(directory);
  if (windows && existsSync(windowsService)) {
    console.log(
      `WID is already on this computer, at ${url}. Its Windows installer keeps it running and up to date.`,
    );
    return openInBrowser(url);
  }
  if (!npm || basename(npm) !== 'npm-cli.js')
    throw new Error(`Run npm install -g ${name}, and then ${name}.`);

  const options = { cwd: homedir(), windowsHide: true };
  const root = await execute(process.execPath, [npm, 'root', '--global'], options);
  const program = join(root.stdout.trim(), name);
  const installed = await readFile(join(program, 'package.json'), 'utf8').then(
    (text) => (JSON.parse(text) as { version?: string }).version,
    () => undefined,
  );
  if (installed !== VERSION) {
    console.log(`Installing WID ${VERSION}…`);
    const [code] = await once(
      spawn(
        process.execPath,
        [npm, 'install', '--global', '--no-audit', '--no-fund', `${name}@${VERSION}`],
        { ...options, stdio: 'inherit' },
      ),
      'exit',
    );
    if (code !== 0)
      throw new Error(
        `npm did not install WID. Its reason is above.${windows ? '' : ' If your account cannot write to the global folder of npm, see https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally'}`,
      );
  }

  const wid = (...command: string[]) =>
    execute(
      process.execPath,
      [join(program, 'dist', 'server', 'cli.js'), ...command, '--data-dir', directory],
      options,
    ).catch((error: { stderr?: string; message: string }) => {
      throw new Error(error.stderr?.trim() || error.message);
    });
  // An earlier version goes on running with its own code until WID starts again.
  const running = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) })
    .then((response) => response.json() as Promise<{ version?: string }>)
    .then(
      ({ version }) => version,
      () => undefined,
    );
  if (running && running !== VERSION) await wid('service-stop');
  await wid('start', '--background');
  console.log(`WID ${VERSION} runs at ${url}`);
  if (isStandardDataDir(directory))
    console.log(
      'It turns on the agents that it finds on this computer. Open a new conversation in them to use it.',
    );
  // npm shows no message of a package, so this is where the person learns the command.
  const folder = directory === resolve(defaultDataDir()) ? '' : ` --data-dir "${directory}"`;
  console.log(
    `To open the dashboard again, also after a restart of the computer, run: ${name}${folder}`,
  );
  if (windows)
    console.log(`To start WID when you sign in, run: ${name} autostart install${folder}`);
  openInBrowser(url);
}
