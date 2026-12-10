import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { promisify } from 'node:util';

export interface WindowsAutostartConfig {
  directory: string;
  nodePath: string;
  cliPath: string;
  instanceId: string;
}

export interface AutostartStatus {
  taskName: string;
  installed: boolean;
  running: boolean;
  state: string;
  recoveryScheduled?: boolean;
}

export type AutostartOperation = 'status' | 'install' | 'repair' | 'start' | 'stop' | 'remove';
export type PowerShellRunner = (script: string) => Promise<string>;

const execute = promisify(execFile);
const powershellPath = win32.join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);
const encodeCommand = (script: string) => Buffer.from(script, 'utf16le').toString('base64');
const encodedJson = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');
const readConfig = (value: unknown) =>
  `$config = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedJson(value)}')) | ConvertFrom-Json`;

async function runPowerShell(script: string): Promise<string> {
  try {
    const result = await execute(
      powershellPath,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-EncodedCommand',
        encodeCommand(script),
      ],
      { windowsHide: true, timeout: 20_000, maxBuffer: 262_144, encoding: 'utf8' },
    );
    return result.stdout.trim();
  } catch (error) {
    const failure = error as Error & { stderr?: string; code?: unknown; killed?: boolean };
    const detail = failure.killed
      ? 'the Task Scheduler command did not finish within 20 seconds'
      : failure.stderr?.trim().slice(0, 2000) || String(failure.code ?? failure.message);
    throw new Error(`Windows autostart command failed: ${detail}`, { cause: error });
  }
}

export function autostartScript(
  operation: AutostartOperation,
  config: WindowsAutostartConfig,
): string {
  if (!/^[a-f0-9]{24}$/.test(config.instanceId))
    throw new Error('Invalid WID instance identifier.');
  for (const value of [config.directory, config.nodePath, config.cliPath])
    if (!win32.isAbsolute(value) || /[\r\n\0]/.test(value))
      throw new Error('Windows autostart requires absolute paths without control characters.');

  const normalized = {
    directory: win32.resolve(config.directory),
    nodePath: win32.resolve(config.nodePath),
    cliPath: win32.resolve(config.cliPath),
  };
  const supervisor = `$ErrorActionPreference = 'Stop'\n${readConfig(normalized)}\n& $config.nodePath $config.cliPath 'supervise' '--data-dir' $config.directory\nexit $LASTEXITCODE`;
  const definition = {
    taskName: `WID-${config.instanceId}`,
    description: `WID managed autostart v1 (${config.instanceId})`,
    executable: powershellPath,
    arguments: `-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${encodeCommand(supervisor)}`,
    workingDirectory: win32.dirname(normalized.cliPath),
  };

  return `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
${readConfig(definition)}
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$userSid = $identity.User.Value
$scheduler = New-Object -ComObject 'Schedule.Service'
$scheduler.Connect()
$taskFolder = $scheduler.GetFolder('\\')
function Read-Task {
  try { [void]$taskFolder.GetTask($config.taskName) }
  catch {
    if ($_.Exception.GetBaseException() -is [IO.FileNotFoundException]) { return $null }
    throw
  }
  try { return Get-ScheduledTask -TaskName $config.taskName -TaskPath '\\' -ErrorAction Stop }
  catch {
    if ($_.FullyQualifiedErrorId -like 'CmdletizationQuery_NotFound*') { return $null }
    throw
  }
}
function Assert-Owned($task) {
  if ($null -eq $task) { return }
  $actions = @($task.Actions)
  $principalSid = [string]$task.Principal.UserId
  if ($principalSid -notmatch '^S-1-') {
    try { $principalSid = ([Security.Principal.NTAccount]::new($principalSid)).Translate([Security.Principal.SecurityIdentifier]).Value }
    catch { throw 'Cannot verify the owner of this scheduled task. No changes were made.' }
  }
  if ($task.Description -cne $config.description -or $actions.Count -ne 1 -or
      $actions[0].Execute -ine $config.executable -or $actions[0].Arguments -cne $config.arguments -or
      $actions[0].WorkingDirectory -ine $config.workingDirectory -or $principalSid -ne $userSid -or
      [string]$task.Principal.LogonType -ne 'Interactive' -or [string]$task.Principal.RunLevel -ne 'Limited') {
    throw 'A scheduled task with this name does not belong to this WID installation. No changes were made.'
  }
}
function Test-RecoveryTrigger($trigger) {
  return ($trigger.CimClass.CimClassName -eq 'MSFT_TaskTimeTrigger' -and
    $trigger.Enabled -eq $true -and [string]$trigger.Repetition.Interval -eq 'PT1M' -and
    [string]::IsNullOrEmpty($trigger.Repetition.Duration) -and
    [string]::IsNullOrEmpty($trigger.EndBoundary))
}
function Test-RecoverySchedule($task) {
  foreach ($trigger in $task.Triggers) {
    if (Test-RecoveryTrigger $trigger) { return $true }
  }
  return $false
}
function Write-Status($task) {
  $state = if ($null -eq $task) { 'NotInstalled' } else { [string]$task.State }
  [ordered]@{ taskName = $config.taskName; installed = ($null -ne $task); running = ($state -eq 'Running'); state = $state; recoveryScheduled = (Test-RecoverySchedule $task) } | ConvertTo-Json -Compress
}
$task = Read-Task
Assert-Owned $task
${operationScript(operation)}
${operation === 'status' ? '$result = $task' : '$result = Read-Task\nAssert-Owned $result'}
${operation === 'install' || operation === 'start' ? "if ($null -eq $result) { throw 'WID scheduled task was not available after the operation.' }" : ''}
${operation === 'install' || operation === 'repair' ? "if (!(Test-RecoverySchedule $result)) { throw 'WID recovery trigger was not registered.' }" : ''}
Write-Status $result
`;
}

const recoveryTrigger =
  'New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes 1)';

function operationScript(operation: AutostartOperation): string {
  switch (operation) {
    case 'status':
      return '';
    case 'install':
      return `$action = New-ScheduledTaskAction -Execute $config.executable -Argument $config.arguments -WorkingDirectory $config.workingDirectory
$logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
$recoveryTrigger = ${recoveryTrigger}
$triggers = @($logonTrigger, $recoveryTrigger)
$principal = New-ScheduledTaskPrincipal -UserId $userSid -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
if ($null -eq $task) {
  Register-ScheduledTask -TaskName $config.taskName -TaskPath '\\' -Action $action -Trigger $triggers -Settings $settings -Principal $principal -Description $config.description -ErrorAction Stop | Out-Null
} else {
  Assert-Owned (Read-Task)
  Register-ScheduledTask -TaskName $config.taskName -TaskPath '\\' -Action $action -Trigger $triggers -Settings $settings -Principal $principal -Description $config.description -Force -ErrorAction Stop | Out-Null
}`;
    case 'repair':
      return `if ($null -eq $task) { throw 'WID autostart is not installed. Run wid autostart install first.' }
if (!(Test-RecoverySchedule $task)) {
  $recoveryTrigger = ${recoveryTrigger}
  $triggers = @($task.Triggers) + $recoveryTrigger
  Set-ScheduledTask -TaskName $config.taskName -TaskPath '\\' -Trigger $triggers -ErrorAction Stop | Out-Null
}`;
    case 'start':
      return `if ($null -eq $task) { throw 'WID autostart is not installed. Run wid autostart install first.' }
if ([string]$task.State -ne 'Running') { Start-ScheduledTask -TaskName $config.taskName -TaskPath '\\' -ErrorAction Stop }`;
    case 'stop':
      return `if ($null -ne $task -and [string]$task.State -in @('Running', 'Queued')) {
  Stop-ScheduledTask -TaskName $config.taskName -TaskPath '\\' -ErrorAction Stop
}`;
    case 'remove':
      return `if ($null -ne $task) {
  if ([string]$task.State -in @('Running', 'Queued')) { Stop-ScheduledTask -TaskName $config.taskName -TaskPath '\\' -ErrorAction Stop }
  Assert-Owned (Read-Task)
  Unregister-ScheduledTask -TaskName $config.taskName -TaskPath '\\' -Confirm:$false -ErrorAction Stop
}`;
  }
}

export class WindowsAutostart {
  constructor(
    private readonly config: WindowsAutostartConfig,
    private readonly options: { runner?: PowerShellRunner; platform?: string } = {},
  ) {}

  status() {
    return this.run('status');
  }
  install() {
    return this.run('install');
  }
  repair() {
    return this.run('repair');
  }
  start() {
    return this.run('start');
  }
  stop() {
    return this.run('stop');
  }
  remove() {
    return this.run('remove');
  }

  private async run(operation: AutostartOperation): Promise<AutostartStatus> {
    if ((this.options.platform ?? process.platform) !== 'win32')
      throw new Error('Windows autostart is only available on Windows.');
    const output = await (this.options.runner ?? runPowerShell)(
      autostartScript(operation, this.config),
    );
    let status: AutostartStatus;
    try {
      status = JSON.parse(output);
    } catch {
      throw new Error('Windows autostart returned an invalid response.');
    }
    if (
      status.taskName !== `WID-${this.config.instanceId}` ||
      typeof status.installed !== 'boolean' ||
      typeof status.running !== 'boolean' ||
      typeof status.state !== 'string' ||
      (status.recoveryScheduled !== undefined && typeof status.recoveryScheduled !== 'boolean')
    )
      throw new Error('Windows autostart returned an invalid response.');
    return status;
  }
}
