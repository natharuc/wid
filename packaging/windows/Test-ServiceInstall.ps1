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
function Invoke-Msi([string] $operation, [string] $file = $package) {
    $action = Start-Process -FilePath $windowsInstaller -ArgumentList @($operation,"`"$file`"",'/qn','/norestart') -WindowStyle Hidden -PassThru
    if (!$action.WaitForExit(120000)) {
        $action.Kill()
        throw "Windows Installer did not finish operation $operation within two minutes."
    }
    if ($action.ExitCode -notin @(0,3010)) { throw "Windows Installer failed with exit code $($action.ExitCode)." }
}

# For Windows Installer, the same files with another product code are the next version.
function New-NextPackage([string] $path) {
    Copy-Item -LiteralPath $package -Destination $path
    $installer = New-Object -ComObject WindowsInstaller.Installer
    $database = $installer.OpenDatabase($path, 1)
    $view = $database.OpenView("UPDATE Property SET Value='{$([guid]::NewGuid().ToString().ToUpperInvariant())}' WHERE Property='ProductCode'")
    [void]$view.Execute()
    [void]$view.Close()
    $summary = $database.SummaryInformation(1)
    $summary.Property(9) = "{$([guid]::NewGuid().ToString().ToUpperInvariant())}"
    [void]$summary.Persist()
    [void]$database.Commit()
    foreach ($object in @($summary, $view, $database, $installer)) { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($object) }
}

# Uses the command that WID wrote for Claude Code, like the agent does.
function Open-AgentSession {
    $entry = (Get-Content -LiteralPath $claudeSettings -Raw | ConvertFrom-Json).mcpServers.wid
    $start = [Diagnostics.ProcessStartInfo]::new((Get-Command node.exe -CommandType Application | Select-Object -First 1).Source)
    foreach ($argument in @((Join-Path $PSScriptRoot 'open-session.mjs'), $entry.command) + $entry.args) { $start.ArgumentList.Add($argument) }
    $start.UseShellExecute = $false
    # Windows Installer closes a console program together with everything else in its console.
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    return [Diagnostics.Process]::Start($start)
}

function Read-AgentSession($session) {
    $line = $session.StandardOutput.ReadLine()
    if (!$line) { throw 'The open agent session lost WID.' }
    $report = $line | ConvertFrom-Json
    if ($report.answer -ne 'ok') { throw "WID answered the agent session with: $($report.answer)" }
    return $report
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

    $session = Open-AgentSession
    $before = Read-AgentSession $session
    $next = Join-Path ([IO.Path]::GetTempPath()) "wid-next-$([guid]::NewGuid().ToString('N')).msi"
    New-NextPackage $next
    Invoke-Msi '/i' $next
    $package = $next
    (Get-Service -Name 'WID').WaitForStatus('Running', [TimeSpan]::FromSeconds(20))
    if ($session.HasExited) { throw 'The update closed the open agent session.' }
    $session.StandardInput.WriteLine()
    $after = Read-AgentSession $session
    if ($after.processId -ne $before.processId) { throw 'The agent session had to start WID again.' }
    $servers = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='node.exe'" |
        Where-Object { $_.ExecutablePath -like "$installation\*" -and $_.CommandLine -notmatch ' mcp ' })
    if ($servers.Count -ne 1 -or $servers[0].CommandLine -notmatch ' service-run$') {
        throw 'Only the Windows service can run the WID server after an update.'
    }
    $atRestart = (Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager').PendingFileRenameOperations
    if ($atRestart -like "*$installation\*") { throw 'The next restart of Windows would change the new files.' }
    Write-Output "Verified that an open agent session keeps WID through an update. Answers during it: $($after.during | ConvertTo-Json -Compress)"
} finally {
    if ($session -and !$session.HasExited) { $session.Kill($true) }
    if (Get-Service -Name 'WID' -ErrorAction SilentlyContinue) { Invoke-Msi '/x' }
    if (Get-Service -Name 'WID' -ErrorAction SilentlyContinue) { throw 'The test service was not removed.' }
    if ($next) { Remove-Item -LiteralPath $next }
    if (Test-Path -LiteralPath $agentFile) { throw 'The removal of WID left a file that it created for an agent.' }
    $settings = Get-Content -LiteralPath $claudeSettings -Raw | ConvertFrom-Json | ConvertTo-Json -Compress
    if ($settings -ne '{"mine":{"one":1}}' -or (Get-Content -LiteralPath $claudeRules -Raw).Trim() -ne '# Mine') {
        throw 'The removal of WID did not leave the settings of Claude Code as they were.'
    }
    Write-Output 'Verified that the removal of WID also removes its entries from the agents.'
}
