import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { installAutostart } from '../src/interface/runtime-commands.js';
import { readDesiredState, setDesiredState } from '../src/infrastructure/runtime-state.js';
import type { AutostartStatus } from '../src/infrastructure/windows-autostart.js';

const previousOwner = { pid: 10, token: 'previous-supervisor' };
const newOwner = { pid: 20, token: 'scheduled-supervisor' };
const status = (running: boolean): AutostartStatus => ({
  taskName: 'WID-test',
  installed: true,
  running,
  state: running ? 'Running' : 'Ready',
});

async function directory(t: TestContext, desired: 'running' | 'stopped' = 'stopped') {
  const path = await mkdtemp(join(tmpdir(), 'wid-autostart-command-'));
  t.after(() => rm(path, { recursive: true }));
  await setDesiredState(path, desired);
  return path;
}

function manager(readStatus: () => Promise<AutostartStatus>) {
  return {
    status: readStatus,
    install: async () => status(false),
    start: async () => status(false),
    stop: async () => status(false),
  };
}

test('installation waits for both a running scheduled task and a new live supervisor lease', async (t) => {
  const path = await directory(t);
  let inspections = 0;
  let backendChecks = 0;
  const task = manager(async () => status(++inspections >= 3));
  const result = await installAutostart(path, task, {
    supervisorOwner: async () => {
      if (inspections === 2) return undefined;
      return inspections < 4 ? previousOwner : newOwner;
    },
    ensureServer: async () => {
      backendChecks++;
      assert.ok(inspections >= 4, 'a healthy old backend must not bypass supervisor readiness');
      return 'http://127.0.0.1:4318';
    },
    timeoutMs: 500,
    pollIntervalMs: 1,
  });
  assert.equal(backendChecks, 1);
  assert.equal(inspections, 5);
  assert.equal(result.running, true);
  assert.equal(result.url, 'http://127.0.0.1:4318');
  assert.equal(await readDesiredState(path), 'running');
});

test('incomplete supervisor readiness times out and restores the previous stopped state', async (t) => {
  const cases = [
    { name: 'native task is not running', running: false, owner: newOwner },
    { name: 'supervisor has no validated live lease', running: true, owner: undefined },
    { name: 'old supervisor still owns its lease', running: true, owner: previousOwner },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async (child) => {
      const path = await directory(child);
      let inspections = 0;
      let backendChecks = 0;
      const task = manager(async () => status(++inspections > 1 && scenario.running));
      await assert.rejects(
        installAutostart(path, task, {
          supervisorOwner: async () => (inspections === 1 ? previousOwner : scenario.owner),
          ensureServer: async () => {
            backendChecks++;
            return 'http://127.0.0.1:4318';
          },
          timeoutMs: 10,
          pollIntervalMs: 1,
        }),
        /scheduled supervisor did not become ready/,
      );
      assert.equal(backendChecks, 0);
      assert.ok(inspections > 1);
      assert.equal(await readDesiredState(path), 'stopped');
    });
  }
});

test('scheduler start errors surface and restore the previous desired state', async (t) => {
  const path = await directory(t);
  const failure = new Error('Task Scheduler rejected the start');
  const task = manager(async () => status(false));
  task.start = async () => {
    assert.equal(await readDesiredState(path), 'running');
    throw failure;
  };
  await assert.rejects(
    installAutostart(path, task, { supervisorOwner: async () => undefined }),
    (error) => error === failure,
  );
  assert.equal(await readDesiredState(path), 'stopped');
});

test('backend startup errors surface after supervisor readiness and restore desired state', async (t) => {
  const path = await directory(t);
  let inspections = 0;
  const failure = new Error('Backend database could not open');
  const task = manager(async () => status(++inspections > 1));
  await assert.rejects(
    installAutostart(path, task, {
      supervisorOwner: async () => (inspections > 1 ? newOwner : undefined),
      ensureServer: async () => {
        throw failure;
      },
    }),
    (error) => error === failure,
  );
  assert.equal(await readDesiredState(path), 'stopped');
});

test('installation rejects a supervisor that exits while the backend becomes healthy', async (t) => {
  const path = await directory(t);
  let inspections = 0;
  const task = manager(async () => status(++inspections === 2));
  await assert.rejects(
    installAutostart(path, task, {
      supervisorOwner: async () => (inspections === 2 ? newOwner : undefined),
      ensureServer: async () => 'http://127.0.0.1:4318',
    }),
    /scheduled supervisor stopped before installation was confirmed/,
  );
  assert.equal(await readDesiredState(path), 'stopped');
});

test('reinstallation stops the previous scheduled runtime before starting its replacement', async (t) => {
  const path = await directory(t, 'running');
  let inspections = 0;
  const operations: string[] = [];
  const task = manager(async () => {
    inspections++;
    return status(true);
  });
  task.stop = async () => {
    assert.equal(await readDesiredState(path), 'stopped');
    operations.push('stop-task');
    return status(false);
  };
  task.start = async () => {
    assert.equal(await readDesiredState(path), 'running');
    operations.push('start-task');
    return status(true);
  };
  await installAutostart(path, task, {
    supervisorOwner: async () => (inspections === 1 ? previousOwner : newOwner),
    stopServer: async () => {
      assert.equal(await readDesiredState(path), 'stopped');
      operations.push('stop-backend');
      return true;
    },
    ensureServer: async () => {
      operations.push('check-backend');
      return 'http://127.0.0.1:4318';
    },
  });
  assert.deepEqual(operations, ['stop-backend', 'stop-task', 'start-task', 'check-backend']);
  assert.equal(await readDesiredState(path), 'running');
});
