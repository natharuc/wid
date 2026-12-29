import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { win32 } from 'node:path';
import {
  autostartScript,
  WindowsAutostart,
  type AutostartStatus,
  type WindowsAutostartConfig,
} from '../src/infrastructure/windows-autostart.js';

const config: WindowsAutostartConfig = {
  directory: "C:\\Users\\O'Brien\\Documents\\Café work\\wid",
  nodePath: 'C:\\Program Files\\nodejs\\node.exe',
  cliPath:
    "C:\\Users\\O'Brien\\AppData\\Roaming\\npm\\node_modules\\@natharuc\\wid\\dist\\server\\cli.js",
  instanceId: '1234567890abcdef12345678',
};
const execute = promisify(execFile);
const powershell = win32.join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);
const decodeConfig = (script: string) =>
  JSON.parse(Buffer.from(script.match(/FromBase64String\('([^']+)'\)/)![1], 'base64').toString());
const decodeAction = (arguments_: string) =>
  Buffer.from(arguments_.split(' ').at(-1)!, 'base64').toString('utf16le');
// What versions before 0.15 registered.
const { directory, nodePath, cliPath } = config;
const earlierPaths = Buffer.from(JSON.stringify({ directory, nodePath, cliPath }));
const earlierProgram = `$ErrorActionPreference = 'Stop'
$config = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${earlierPaths.toString('base64')}')) | ConvertFrom-Json
& $config.nodePath $config.cliPath 'supervise' '--data-dir' $config.directory
exit $LASTEXITCODE`;
const earlierArguments = `-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${Buffer.from(earlierProgram, 'utf16le').toString('base64')}`;

test('autostart preserves literal paths and starts a limited task at logon and every minute', () => {
  const script = autostartScript('install', config);
  const definition = decodeConfig(script);
  const action = decodeAction(definition.arguments);
  assert.deepEqual(
    [...action.matchAll(/FromBase64String\('([^']+)'\)/g)].map(([, text]) =>
      Buffer.from(text, 'base64').toString(),
    ),
    [config.nodePath, config.cliPath, config.directory],
  );
  assert.equal(definition.taskName, `WID-${config.instanceId}`);
  assert.equal(definition.workingDirectory, win32.dirname(config.nodePath));
  assert.ok(!script.includes("O'Brien"));
  assert.ok(!action.includes("O'Brien"));
  assert.match(action, /^& \(.+\) \(.+\) 'supervise' '--data-dir' \(.+\)$/m);
  assert.match(action, /exit \$LASTEXITCODE/);
  assert.match(action, /^\$ErrorActionPreference = 'Stop'/);
  assert.match(
    definition.arguments,
    /-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand /,
  );
  assert.match(script, /New-ScheduledTaskTrigger -AtLogOn -User \$identity\.Name/);
  assert.match(
    script,
    /-Once -At \(\(Get-Date\)\.AddMinutes\(1\)\) -RepetitionInterval \(New-TimeSpan -Minutes 1\)/,
  );
  assert.doesNotMatch(script, /-RepetitionDuration/);
  assert.match(script, /-LogonType Interactive -RunLevel Limited/);
  assert.match(script, /-ExecutionTimeLimit \(\[TimeSpan\]::Zero\)/);
  assert.match(script, /-AllowStartIfOnBatteries -DontStopIfGoingOnBatteries/);
  assert.match(
    script,
    /-MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval \(New-TimeSpan -Minutes 1\)/,
  );
  assert.ok(!script.includes('-Password'));
  assert.ok(!script.includes('-RunLevel Highest'));
});

test('status is read-only and unsupported platforms or malformed responses do not fall back', async () => {
  const calls: string[] = [];
  const status: AutostartStatus = {
    taskName: `WID-${config.instanceId}`,
    installed: false,
    running: false,
    state: 'NotInstalled',
  };
  const manager = new WindowsAutostart(config, {
    platform: 'win32',
    runner: async (script) => {
      calls.push(script);
      return JSON.stringify(status);
    },
  });
  assert.deepEqual(await manager.status(), status);
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].includes('Register-ScheduledTask'));
  assert.ok(!calls[0].includes('Start-ScheduledTask'));
  assert.ok(!calls[0].includes('Stop-ScheduledTask'));
  assert.ok(!calls[0].includes('Unregister-ScheduledTask'));
  await assert.rejects(
    new WindowsAutostart(config, {
      platform: 'linux',
      runner: async () => {
        throw new Error('must not run');
      },
    }).status(),
    /only available on Windows/,
  );
  await assert.rejects(
    new WindowsAutostart(config, {
      platform: 'win32',
      runner: async () => '{"taskName":"other"}',
    }).status(),
    /invalid response/,
  );
  await assert.rejects(
    new WindowsAutostart(config, {
      platform: 'win32',
      runner: async () => {
        throw new Error('Access is denied.');
      },
    }).install(),
    /Access is denied/,
  );
});

test('invalid task identity and relative or multiline paths are rejected before any command runs', async () => {
  let calls = 0;
  const runner = async () => {
    calls++;
    return '{}';
  };
  for (const invalid of [
    { ...config, instanceId: 'foreign/task' },
    { ...config, directory: 'relative-data' },
    { ...config, nodePath: 'node.exe' },
    { ...config, cliPath: 'C:\\wid\\cli.js\nWrite-Host unexpected' },
  ])
    await assert.rejects(
      new WindowsAutostart(invalid, { platform: 'win32', runner }).install(),
      /identifier|absolute paths/,
    );
  assert.equal(calls, 0);
});

interface NativeFixture {
  existing?: boolean;
  earlier?: boolean;
  state?: string;
  foreign?: 'description' | 'action' | 'program' | 'folder' | 'owner' | 'privilege' | 'logon';
  denied?: boolean;
  recovery?: 'indefinite' | 'expired';
}
interface NativeResult {
  output?: string;
  error?: string;
  calls: string[];
  task?: {
    State: string;
    Actions: Array<{ Arguments: string; WorkingDirectory: string }>;
    Settings: Record<string, unknown>;
    Principal: { LogonType: string; RunLevel: string };
    Triggers: Array<{ AtLogOn?: boolean; Repetition?: { Interval: string; Duration?: string } }>;
  };
}

function nativeFixture(fixture: NativeFixture = {}) {
  let result: NativeResult | undefined;
  const runner = async (script: string) => {
    const definition = decodeConfig(script);
    const setup = { definition, fixture, earlierArguments };
    const encoded = Buffer.from(JSON.stringify(setup)).toString('base64');
    // ScheduledTasks cannot load. Every task cmdlet below is an in-process mock.
    const harness = `Import-Module Microsoft.PowerShell.Utility
function Import-Module {}
$PSModuleAutoLoadingPreference = 'None'
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$setup = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')) | ConvertFrom-Json
$script:calls = [Collections.Generic.List[string]]::new()
$script:task = $null
if ($setup.fixture.existing) {
  $script:task = [pscustomobject]@{
    Description = $setup.definition.description
    Actions = @([pscustomobject]@{Execute=$setup.definition.executable;Arguments=if ($setup.fixture.earlier) {$setup.earlierArguments} else {$setup.definition.arguments};WorkingDirectory=if ($setup.fixture.earlier) {$setup.definition.earlierDirectory} else {$setup.definition.workingDirectory}})
    Principal = [pscustomobject]@{UserId=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;LogonType='Interactive';RunLevel='Limited'}
    Triggers = @([pscustomobject]@{AtLogOn=$true})
    State = if ($setup.fixture.state) {$setup.fixture.state} else {'Ready'}
  }
  if ($setup.fixture.recovery) {
    $duration = if ($setup.fixture.recovery -eq 'expired') {'PT1H'} else {$null}
    $script:task.Triggers += [pscustomobject]@{CimClass=[pscustomobject]@{CimClassName='MSFT_TaskTimeTrigger'};Enabled=$true;Repetition=[pscustomobject]@{Interval='PT1M';Duration=$duration}}
  }
  switch ($setup.fixture.foreign) {
    'description' {$script:task.Description='Someone else'}
    'action' {$script:task.Actions[0].Execute='C:\\Other\\task.exe'}
    'program' {$script:task.Actions[0].Arguments+=' '}
    'folder' {$script:task.Actions[0].WorkingDirectory='C:\\Other'}
    'owner' {$script:task.Principal.UserId='S-1-5-999999-123456'}
    'privilege' {$script:task.Principal.RunLevel='Highest'}
    'logon' {$script:task.Principal.LogonType='S4U'}
  }
}
function Get-ScheduledTask {
  [CmdletBinding()]param([string]$TaskName,[string]$TaskPath)
  if ($setup.fixture.denied) {Write-Error -Message 'Access is denied.' -ErrorId 'NativeAccessDenied' -Category PermissionDenied}
  if ($null -eq $script:task) {Write-Error -Message 'Not found.' -ErrorId 'CmdletizationQuery_NotFound_TaskName' -Category ObjectNotFound}
  return $script:task
}
function New-ScheduledTaskAction {param($Execute,$Argument,$WorkingDirectory) [pscustomobject]@{Execute=$Execute;Arguments=$Argument;WorkingDirectory=$WorkingDirectory}}
function New-ScheduledTaskTrigger {
  param([switch]$AtLogOn,$User,[switch]$Once,[datetime]$At,[TimeSpan]$RepetitionInterval)
  if ($AtLogOn) { return [pscustomobject]@{AtLogOn=$true;User=$User} }
  if (!$Once -or $At -le (Get-Date)) { throw 'Expected a future time trigger.' }
  return [pscustomobject]@{CimClass=[pscustomobject]@{CimClassName='MSFT_TaskTimeTrigger'};Enabled=$true;Repetition=[pscustomobject]@{Interval=[Xml.XmlConvert]::ToString($RepetitionInterval)}}
}
function New-ScheduledTaskPrincipal {param($UserId,$LogonType,$RunLevel) [pscustomobject]@{UserId=$UserId;LogonType=$LogonType;RunLevel=$RunLevel}}
function New-ScheduledTaskSettingsSet {
  param([switch]$StartWhenAvailable,[switch]$AllowStartIfOnBatteries,[switch]$DontStopIfGoingOnBatteries,[TimeSpan]$ExecutionTimeLimit,$MultipleInstances,[int]$RestartCount,[TimeSpan]$RestartInterval)
  [pscustomobject]@{StartWhenAvailable=[bool]$StartWhenAvailable;AllowStartIfOnBatteries=[bool]$AllowStartIfOnBatteries;DontStopIfGoingOnBatteries=[bool]$DontStopIfGoingOnBatteries;ExecutionTimeLimitTicks=$ExecutionTimeLimit.Ticks;MultipleInstances=$MultipleInstances;RestartCount=$RestartCount;RestartIntervalTicks=$RestartInterval.Ticks}
}
function Register-ScheduledTask {
  [CmdletBinding()]param($TaskName,$TaskPath,$Action,$Trigger,$Settings,$Principal,$Description,[switch]$Force)
  $script:calls.Add('register')
  $script:task=[pscustomobject]@{Description=$Description;Actions=@($Action);Principal=$Principal;Settings=$Settings;Triggers=@($Trigger);State='Ready'}
  return $script:task
}
function Set-ScheduledTask {
  [CmdletBinding()]param($TaskName,$TaskPath,$Trigger)
  $script:calls.Add('set-triggers')
  $script:task.Triggers=@($Trigger)
  return $script:task
}
function Start-ScheduledTask {[CmdletBinding()]param($TaskName,$TaskPath) $script:calls.Add('start');$script:task.State='Running'}
function Stop-ScheduledTask {[CmdletBinding()]param($TaskName,$TaskPath) $script:calls.Add('stop');$script:task.State='Ready'}
function Unregister-ScheduledTask {[CmdletBinding(SupportsShouldProcess)]param($TaskName,$TaskPath) $script:calls.Add('remove');$script:task=$null}
$output=$null;$failure=$null
try {$output = & {
${script}
}} catch {$failure=$_.Exception.Message}
[ordered]@{output=$output;error=$failure;calls=@($script:calls);task=$script:task} | ConvertTo-Json -Depth 15 -Compress
`;
    const shell = execute(
      powershell,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        '[Console]::InputEncoding = [Text.UTF8Encoding]::new($false); & ([ScriptBlock]::Create([Console]::In.ReadToEnd()))',
      ],
      { windowsHide: true, timeout: 60_000, maxBuffer: 262_144, encoding: 'utf8' },
    );
    shell.child.stdin?.end(harness, 'utf8');
    const response = await shell;
    result = JSON.parse(response.stdout.trim()) as NativeResult;
    if (result.error) throw new Error(result.error);
    return result.output!;
  };
  return {
    manager: new WindowsAutostart(config, { platform: 'win32', runner }),
    result: () => result!,
  };
}

test(
  'PowerShell task definitions install with recovery settings using only injected in-process task cmdlets',
  { skip: process.platform !== 'win32' },
  async () => {
    const fixture = nativeFixture();
    const status = await fixture.manager.install();
    assert.deepEqual(status, {
      taskName: `WID-${config.instanceId}`,
      installed: true,
      running: false,
      state: 'Ready',
      recoveryScheduled: true,
    });
    assert.deepEqual(fixture.result().calls, ['register']);
    assert.deepEqual(fixture.result().task?.Settings, {
      StartWhenAvailable: true,
      AllowStartIfOnBatteries: true,
      DontStopIfGoingOnBatteries: true,
      ExecutionTimeLimitTicks: 0,
      MultipleInstances: 'IgnoreNew',
      RestartCount: 999,
      RestartIntervalTicks: 600_000_000,
    });
    assert.equal(fixture.result().task?.Principal.LogonType, 'Interactive');
    assert.equal(fixture.result().task?.Principal.RunLevel, 'Limited');
    assert.equal(fixture.result().task?.Triggers[0].AtLogOn, true);
    assert.equal(fixture.result().task?.Triggers[1].Repetition?.Interval, 'PT1M');
  },
);

test(
  'repair adds indefinite recovery without stopping the worker or replacing existing triggers',
  { skip: process.platform !== 'win32' },
  async () => {
    const legacy = nativeFixture({ existing: true, state: 'Running', recovery: 'expired' });
    assert.equal((await legacy.manager.status()).recoveryScheduled, false);
    assert.deepEqual(legacy.result().calls, []);
    const repaired = await legacy.manager.repair();
    assert.equal(repaired.running, true);
    assert.equal(repaired.recoveryScheduled, true);
    assert.deepEqual(legacy.result().calls, ['set-triggers']);
    assert.equal(legacy.result().task?.Triggers.length, 3);
    assert.equal(legacy.result().task?.Triggers[0].AtLogOn, true);
    const alreadyScheduled = nativeFixture({ existing: true, recovery: 'indefinite' });
    assert.equal((await alreadyScheduled.manager.repair()).recoveryScheduled, true);
    assert.deepEqual(alreadyScheduled.result().calls, []);
    const foreign = nativeFixture({ existing: true, foreign: 'action' });
    await assert.rejects(foreign.manager.repair(), /does not belong/);
    assert.deepEqual(foreign.result().calls, []);
  },
);

test(
  'PowerShell ownership guards reject foreign task definitions before any mutation',
  { skip: process.platform !== 'win32' },
  async () => {
    for (const foreign of [
      'description',
      'action',
      'program',
      'folder',
      'owner',
      'privilege',
      'logon',
    ] as const) {
      const fixture = nativeFixture({ existing: true, foreign });
      await assert.rejects(fixture.manager.install(), /does not belong/);
      assert.deepEqual(fixture.result().calls, []);
    }
  },
);

test(
  'the task of a version before 0.15 is known, and an installation renews its program and folder',
  { skip: process.platform !== 'win32' },
  async () => {
    const task = nativeFixture({ existing: true, earlier: true });
    assert.equal((await task.manager.status()).installed, true);
    assert.equal(task.result().task?.Actions[0].WorkingDirectory, win32.dirname(config.cliPath));
    assert.equal(task.result().task?.Actions[0].Arguments, earlierArguments);
    await task.manager.install();
    assert.equal(task.result().task?.Actions[0].WorkingDirectory, win32.dirname(config.nodePath));
    assert.doesNotMatch(decodeAction(task.result().task!.Actions[0].Arguments), /ConvertFrom-Json/);
  },
);

test(
  'PowerShell status/start/remove report actual state and remove only an owned running task',
  { skip: process.platform !== 'win32' },
  async () => {
    const absent = nativeFixture();
    assert.equal((await absent.manager.status()).installed, false);
    assert.deepEqual(absent.result().calls, []);
    await assert.rejects(absent.manager.start(), /not installed/);
    assert.deepEqual(absent.result().calls, []);
    const ready = nativeFixture({ existing: true });
    assert.equal((await ready.manager.start()).running, true);
    assert.deepEqual(ready.result().calls, ['start']);
    const running = nativeFixture({ existing: true, state: 'Running' });
    assert.equal((await running.manager.start()).running, true);
    assert.deepEqual(running.result().calls, []);
    const removal = nativeFixture({ existing: true, state: 'Running' });
    assert.equal((await removal.manager.remove()).installed, false);
    assert.deepEqual(removal.result().calls, ['stop', 'remove']);
    const stopping = nativeFixture({ existing: true, state: 'Running' });
    assert.equal((await stopping.manager.stop()).running, false);
    assert.deepEqual(stopping.result().calls, ['stop']);
    const stopped = nativeFixture({ existing: true });
    assert.equal((await stopped.manager.stop()).state, 'Ready');
    assert.deepEqual(stopped.result().calls, []);
  },
);

test(
  'PowerShell access denial is surfaced instead of treating a task as absent or installing a fallback',
  { skip: process.platform !== 'win32' },
  async () => {
    const fixture = nativeFixture({ denied: true });
    await assert.rejects(fixture.manager.install(), /Access is denied/);
    assert.deepEqual(fixture.result().calls, []);
  },
);
