import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { connect, createServer, type Socket } from 'node:net';
import { test } from 'node:test';
import { verifyWindowsPeerOwner } from '../src/infrastructure/windows-peer-owner.js';

test('peer ownership proof rejects non-IPv4 loopback and invalid port ranges', async () => {
  const peer = {
    localAddress: '127.0.0.1',
    localPort: 4318,
    remoteAddress: '127.0.0.1',
    remotePort: 51500,
  };
  assert.equal(await verifyWindowsPeerOwner({ ...peer, remoteAddress: '::1' }), false);
  assert.equal(await verifyWindowsPeerOwner({ ...peer, localAddress: '0.0.0.0' }), false);
  assert.equal(await verifyWindowsPeerOwner({ ...peer, remotePort: 0 }), false);
  assert.equal(await verifyWindowsPeerOwner({ ...peer, remotePort: 65536 }), false);
  assert.equal(await verifyWindowsPeerOwner({ ...peer, remotePort: 123.4 }), false);
  assert.equal(await verifyWindowsPeerOwner({ ...peer, remotePort: peer.localPort }), false);
});

test('the npm package has the source files that PowerShell compiles', async () => {
  const { files } = JSON.parse(await readFile('package.json', 'utf8')) as { files: string[] };
  for (const file of ['WindowsConnections.cs', 'WindowsSession.cs'])
    assert.ok(files.includes(`native/windows-runtime/${file}`), file);
});

test(
  'Windows verifies the real owned reverse socket and rejects a nonexistent tuple',
  { skip: process.platform !== 'win32', timeout: 30_000 },
  async () => {
    const server = createServer();
    let client: Socket | undefined;
    let accepted: Socket | undefined;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const endpoint = server.address();
      assert.ok(endpoint && typeof endpoint === 'object');
      const connection = once(server, 'connection');
      client = connect(endpoint.port, '127.0.0.1');
      [accepted] = (await connection) as [Socket];
      const peer = {
        localAddress: accepted.localAddress!,
        localPort: accepted.localPort!,
        remoteAddress: accepted.remoteAddress!,
        remotePort: accepted.remotePort!,
      };
      assert.equal(await verifyWindowsPeerOwner(peer), true);
      // A check that ran out of time says nothing about the program.
      await assert.rejects(verifyWindowsPeerOwner(peer, 1), /did not answer in time/);
      assert.equal(
        await verifyWindowsPeerOwner({ ...peer, remotePort: peer.remotePort === 1 ? 2 : 1 }),
        false,
      );
    } finally {
      accepted?.destroy();
      client?.destroy();
      if (server.listening)
        await new Promise<void>((done, reject) =>
          server.close((error) => (error ? reject(error) : done())),
        );
    }
  },
);
