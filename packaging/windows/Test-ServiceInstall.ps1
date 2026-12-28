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

$agentFile = Join-Path $env:USERPROFILE '.codex\config.toml'
$claudeSettings = Join-Path $env:USERPROFILE '.claude.json'
$claudeRules = Join-Path $env:USERPROFILE '.claude\CLAUDE.md'
foreach ($file in @($agentFile, $claudeSettings, $claudeRules)) {
    if (Test-Path -LiteralPath $file) { throw "The runner already has $file. A test wrote to the real home folder." }
}
[void](New-Item -ItemType Directory -Path (Split-Path -Parent $claudeRules) -Force)
Set-Content -LiteralPath $claudeSettings -Value '{"mine":{"one":1}}' -Encoding ascii
Set-Content -LiteralPath $claudeRules -Value '# Mine' -Encoding ascii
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
    $installation = Join-Path $env:ProgramFiles 'WID'
    foreach ($agent in @('codex', 'claude')) {
        & (Join-Path $installation 'runtime\node.exe') (Join-Path $installation 'app\dist\server\cli.js') agent $agent
        if ($LASTEXITCODE -ne 0) { throw "The installed WID could not turn on $agent." }
    }
    if (!(Select-String -LiteralPath $agentFile -SimpleMatch '[mcp_servers.wid]' -Quiet) -or
        !(Get-Content -LiteralPath $claudeSettings -Raw | ConvertFrom-Json).mcpServers.wid -or
        !(Select-String -LiteralPath $claudeRules -SimpleMatch 'WID: personal work journal' -Quiet)) {
        throw 'The installed WID did not write its entries.'
    }
    Write-Output 'Verified installation of the WID Windows service and its restart policy.'
} finally {
    if (Get-Service -Name 'WID' -ErrorAction SilentlyContinue) { Invoke-Msi '/x' }
    if (Get-Service -Name 'WID' -ErrorAction SilentlyContinue) { throw 'The test service was not removed.' }
    if (Test-Path -LiteralPath $agentFile) { throw 'The removal of WID left a file that it created for an agent.' }
    $settings = Get-Content -LiteralPath $claudeSettings -Raw | ConvertFrom-Json | ConvertTo-Json -Compress
    if ($settings -ne '{"mine":{"one":1}}' -or (Get-Content -LiteralPath $claudeRules -Raw).Trim() -ne '# Mine') {
        throw 'The removal of WID did not leave the settings of Claude Code as they were.'
    }
    Write-Output 'Verified that the removal of WID also removes its entries from the agents.'
}
