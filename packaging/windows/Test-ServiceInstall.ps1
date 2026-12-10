[CmdletBinding()]
param([Parameter(Mandatory)][string] $MsiPath)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Run the service install smoke test on an isolated GitHub-hosted Windows runner.'
}
if (Get-Service -Name 'WID' -ErrorAction SilentlyContinue) {
    throw 'The runner already has a WID service.'
}

$package = (Resolve-Path -LiteralPath $MsiPath).ProviderPath
$windowsInstaller = Join-Path $env:WINDIR 'System32\msiexec.exe'
function Invoke-Msi([string] $operation) {
    $action = Start-Process -FilePath $windowsInstaller -ArgumentList @($operation,"`"$package`"",'/qn','/norestart') -WindowStyle Hidden -PassThru
    if (!$action.WaitForExit(120000)) {
        $action.Kill()
        throw "Windows Installer did not finish operation $operation within two minutes."
    }
    if ($action.ExitCode -notin @(0,3010)) { throw "Windows Installer failed with exit code $($action.ExitCode)." }
}

try {
    Invoke-Msi '/i'
    $service = Get-Service -Name 'WID'
    $service.WaitForStatus('Running', [TimeSpan]::FromSeconds(20))
    $owner = (Get-ItemProperty -LiteralPath 'HKLM:\Software\WID\Service' -Name OwnerSid).OwnerSid
    if ($owner -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) {
        throw 'The MSI did not preserve the interactive installer as the WID owner.'
    }
    $widFailureActions = sc.exe qfailure WID
    if ($LASTEXITCODE -ne 0 -or ($widFailureActions -join ' ') -notmatch 'RESTART') {
        throw 'The native WID recovery configuration is missing.'
    }
    Write-Output 'Verified installation of the WID Windows service and its restart policy.'
} finally {
    if (Get-Service -Name 'WID' -ErrorAction SilentlyContinue) { Invoke-Msi '/x' }
    if (Get-Service -Name 'WID' -ErrorAction SilentlyContinue) { throw 'The test service was not removed.' }
}
