#!/usr/bin/env node
// Earlier versions of Node.js end with an error that does not say what to do.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major > 22 || (major === 22 && minor >= 13)) await import('../dist/server/cli.js');
else {
  console.error(
    `WID needs Node.js 22.13 or later, and this is ${process.versions.node}. Get a newer one at https://nodejs.org.`,
  );
  process.exitCode = 1;
}
