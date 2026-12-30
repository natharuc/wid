import { spawn } from 'node:child_process';
import { join } from 'node:path';

const windowsOpener = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'rundll32.exe');
const openers: Partial<Record<NodeJS.Platform, string[]>> = {
  win32: [windowsOpener, 'url.dll,FileProtocolHandler'],
  darwin: ['open'],
};

// Shows a page to the person at this terminal. An agent or a script gets only the printed address.
export function openInBrowser(url: string, start: typeof spawn = spawn) {
  if (!process.stdout.isTTY) return;
  const [program, ...args] = openers[process.platform] ?? ['xdg-open'];
  // Without a browser on this computer, the person still has the address.
  start(program, [...args, url], { detached: true, stdio: 'ignore' })
    .on('error', () => {})
    .unref();
}
