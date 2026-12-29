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
$payload = Join-Path (Split-Path -Parent $package) 'payload'
$windowsInstaller = Join-Path $env:WINDIR 'System32\msiexec.exe'
function Invoke-Msi([string] $operation, [string] $file) {
    $action = Start-Process -FilePath $windowsInstaller -ArgumentList @($operation,"`"$file`"",'/qn','/norestart') -WindowStyle Hidden -PassThru
    if (!$action.WaitForExit(120000)) {
        $action.Kill()
        throw "Windows Installer did not finish operation $operation within two minutes."
    }
    if ($action.ExitCode -notin @(0,3010)) { throw "Windows Installer failed with exit code $($action.ExitCode)." }
}

# WID updates itself as the system, so this does it too.
function Update-Wid([string] $file) {
    $name = "wid-update-$([guid]::NewGuid().ToString('N'))"
    $action = New-ScheduledTaskAction -Execute $windowsInstaller -Argument "/i `"$file`" /qn /norestart"
    [void](Register-ScheduledTask -TaskName $name -Action $action -User 'SYSTEM' -RunLevel Highest)
    try {
        Start-ScheduledTask -TaskName $name
        $deadline = [DateTime]::UtcNow.AddMinutes(3)
        # The scheduler gives these numbers to a task that has not ended.
        do {
            if ([DateTime]::UtcNow -gt $deadline) { throw 'The update did not finish within three minutes.' }
            Start-Sleep -Milliseconds 250
            $result = (Get-ScheduledTaskInfo -TaskName $name).LastTaskResult
        } while ($result -in @(267009,267011,267045))
        if ($result -notin @(0,3010)) {
            throw "The update failed with exit code $result. A branch with an earlier version than the published one needs the changes of main first."
        }
    } finally { Unregister-ScheduledTask -TaskName $name -Confirm:$false }
}

# For Windows Installer, the same files with another product code are the next version. Its programs
# say that they are older than the installed ones, and must still be there after the update.
function New-NextPackage([string] $path) {
    Copy-Item -LiteralPath $package -Destination $path
    $installer = New-Object -ComObject WindowsInstaller.Installer
    $database = $installer.OpenDatabase($path, 1)
    foreach ($change in @(
        "UPDATE Property SET Value='{$([guid]::NewGuid().ToString().ToUpperInvariant())}' WHERE Property='ProductCode'",
        'UPDATE `File` SET `Version`=''0.0.0.1'' WHERE `Version` IS NOT NULL'
    )) {
        $view = $database.OpenView($change)
        [void]$view.Execute()
        [void]$view.Close()
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($view)
    }
    $summary = $database.SummaryInformation(1)
    $summary.Property(9) = "{$([guid]::NewGuid().ToString().ToUpperInvariant())}"
    [void]$summary.Persist()
    [void]$database.Commit()
    foreach ($object in @($summary, $database, $installer)) { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($object) }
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
    return $line | ConvertFrom-Json
}

# Windows Installer keeps a program of the same version, also when another build made it.
function Read-Files([string] $folder) {
    $folder = (Resolve-Path -LiteralPath $folder).ProviderPath
    foreach ($file in [IO.Directory]::EnumerateFiles($folder, '*', 'AllDirectories')) {
        $identity = if ($file.EndsWith('.exe')) {
            [Diagnostics.FileVersionInfo]::GetVersionInfo($file).FileVersion
        } else {
            [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([IO.File]::ReadAllBytes($file)))
        }
        "$($file.Substring($folder.Length)) $identity"
    }
}

# The agents go on while WID is updated. None of their calls may fail, and nothing may get lost.
# They cannot start WID while node.exe is replaced, so only another version of Node.js does that.
function Test-Update([string] $file, [string] $from, [bool] $replacesNode) {
    $node = Join-Path $installation 'runtime\node.exe'
    $earlierNode = fsutil.exe file queryFileID $node
    $script:session = Open-AgentSession
    $before = Read-AgentSession $session
    Update-Wid $file
    $script:installed = $file
    (Get-Service -Name 'WID').WaitForStatus('Running', [TimeSpan]::FromSeconds(20))
    if ($session.HasExited) { throw 'The update closed the open agent session.' }
    $session.StandardInput.WriteLine()
    $report = Read-AgentSession $session
    Write-Output "Update from $from, as seen by the agents: $($report | ConvertTo-Json -Compress -Depth 4)"
    if ($report.processId -ne $before.processId) { throw 'The agent session had to start WID again.' }
    if ($report.failures) { throw 'The update made calls of the agents fail.' }
    # Many agents end a call that takes a minute, and many computers are slower than this one.
    if ($report.longestMs.wait -gt 20000) { throw 'The update made the agents wait too long.' }
    $replacedNode = (fsutil.exe file queryFileID $node) -ne $earlierNode
    if ($replacedNode -ne $replacesNode) { throw "The update replaced node.exe: $replacedNode. Expected: $replacesNode." }

    $changes = @(Compare-Object (Read-Files $payload) (Read-Files $installation))
    if ($changes) { throw "The update did not install the files of the package: $(($changes | Select-Object -First 5).InputObject -join ', ')" }
    $servers = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='node.exe'" |
        Where-Object { $_.ExecutablePath -like "$installation\*" -and $_.CommandLine -notmatch ' mcp ' })
    if ($servers.Count -ne 1 -or $servers[0].CommandLine -notmatch ' service-run$') {
        throw 'Only the Windows service can run the WID server after an update.'
    }
    $atRestart = (Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager').PendingFileRenameOperations
    if ($atRestart -like "*$installation\*") { throw 'The next restart of Windows would change the new files.' }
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
# An update starts from what people have, and not from this build.
$published = Join-Path ([IO.Path]::GetTempPath()) "wid-published-$([guid]::NewGuid().ToString('N')).msi"
$next = Join-Path ([IO.Path]::GetTempPath()) "wid-next-$([guid]::NewGuid().ToString('N')).msi"
Invoke-WebRequest -Uri 'https://github.com/natharuc/wid/releases/latest/download/wid-windows-x64.msi' -OutFile $published -TimeoutSec 60 -MaximumRetryCount 3 -RetryIntervalSec 5
try {
    $installed = $published
    Invoke-Msi '/i' $published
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

    $nodeVersions = foreach ($folder in @($installation, $payload)) {
        [Diagnostics.FileVersionInfo]::GetVersionInfo((Join-Path $folder 'runtime\node.exe')).FileVersion
    }
    Test-Update $package 'the published version' ($nodeVersions[0] -ne $nodeVersions[1])
    New-NextPackage $next
    Test-Update $next 'this build' $true
    Write-Output 'Verified that agents use WID without a failure while it is updated.'
} finally {
    if ($session -and !$session.HasExited) { $session.Kill($true) }
    if (Get-Service -Name 'WID' -ErrorAction SilentlyContinue) { Invoke-Msi '/x' $installed }
    if (Get-Service -Name 'WID' -ErrorAction SilentlyContinue) { throw 'The test service was not removed.' }
    Remove-Item -LiteralPath $published, $next -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $agentFile) { throw 'The removal of WID left a file that it created for an agent.' }
    $settings = Get-Content -LiteralPath $claudeSettings -Raw | ConvertFrom-Json | ConvertTo-Json -Compress
    if ($settings -ne '{"mine":{"one":1}}' -or (Get-Content -LiteralPath $claudeRules -Raw).Trim() -ne '# Mine') {
        throw 'The removal of WID did not leave the settings of Claude Code as they were.'
    }
    Write-Output 'Verified that the removal of WID also removes its entries from the agents.'
}
