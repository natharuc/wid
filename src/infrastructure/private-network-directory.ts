import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);

export async function optionalRegularFile(path: string, maximumBytes: number) {
  try {
    const file = await lstat(path);
    if (!file.isFile() || file.size > maximumBytes)
      throw new Error('Invalid file in the private network directory.');
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// The access key and snapshots inherit this directory's owner-only Windows DACL.
export class PrivateNetworkDirectory {
  readonly path: string;
  private verification: Promise<void> | undefined;

  constructor(dataDirectory: string) {
    this.path = join(dataDirectory, 'network');
  }

  async exists() {
    try {
      if (!(await lstat(this.path)).isDirectory())
        throw new Error('The private network path must be a directory.');
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  async verify() {
    if (!this.verification) {
      this.verification = this.checkWindowsPermissions().catch((error) => {
        this.verification = undefined;
        throw error;
      });
    }
    return this.verification;
  }

  async create() {
    const created = await mkdir(this.path)
      .then(() => true)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'EEXIST') return false;
        throw error;
      });
    if (created) await this.checkWindowsPermissions(true);
    await this.verify();
  }

  private async checkWindowsPermissions(created = false) {
    if (process.platform !== 'win32') throw new Error('Network snapshots require Windows.');
    const path = Buffer.from(this.path, 'utf8').toString('base64');
    const script = `
$ErrorActionPreference = 'Stop'
$path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${path}'))
$directory = [IO.DirectoryInfo]::new($path)
if (!$directory.Exists -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) { exit 2 }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = $directory.GetAccessControl()
if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { exit 3 }
if (${created ? '$true' : '$false'}) {
  $private = [Security.AccessControl.DirectorySecurity]::new()
  $private.SetOwner($sid)
  $private.SetAccessRuleProtection($true, $false)
  $private.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
  $directory.SetAccessControl($private)
  $acl = $directory.GetAccessControl()
}
$rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
if (!$acl.AreAccessRulesProtected -or $rules.Count -ne 1) { exit 4 }
$rule = $rules[0]
if ($rule.IdentityReference.Value -ne $sid.Value -or $rule.AccessControlType -ne 'Allow' -or
    $rule.FileSystemRights -ne 'FullControl' -or [int]$rule.InheritanceFlags -ne 3 -or
    $rule.PropagationFlags -ne 'None') { exit 5 }
`;
    const powershell = win32.join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    try {
      await execute(
        powershell,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand',
          Buffer.from(script, 'utf16le').toString('base64'),
        ],
        { windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024 },
      );
    } catch (error) {
      throw new Error('Could not verify owner-only storage for network snapshots.', {
        cause: error,
      });
    }
  }
}
