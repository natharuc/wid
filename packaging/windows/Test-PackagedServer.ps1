[CmdletBinding()]
param(
    # The folder that contains the packaged app and runtime folders.
    [Parameter(Mandatory)][string] $InstallationDirectory,
    [Parameter(Mandatory)][string] $Version
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Net.Http
$installation = (Resolve-Path -LiteralPath $InstallationDirectory).ProviderPath
$node = Join-Path $installation 'runtime\node.exe'
$modules = Join-Path $installation 'app\dist\server'

# The server also answers without its workers, so their files are checked here.
$sources = Join-Path $PSScriptRoot '..\..\src\infrastructure'
foreach ($worker in Get-ChildItem -LiteralPath $sources -Filter '*-worker.ts') {
    $file = "infrastructure\$($worker.BaseName).js"
    if (!(Test-Path -LiteralPath (Join-Path $modules $file) -PathType Leaf)) { throw "The packaged worker $file is missing." }
}

$temporary = (New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) "wid-package-test-$([guid]::NewGuid().ToString('N'))")).FullName
$server = $null
$client = [Net.Http.HttpClient]::new()
try {
    # With the standard data folder, the server also turns on the agents of this made-up user.
    $userFolder = (New-Item -ItemType Directory -Path (Join-Path $temporary 'home')).FullName
    $data = (New-Item -ItemType Directory -Path (Join-Path $userFolder 'wid')).FullName
    [void](New-Item -ItemType Directory -Path (Join-Path $userFolder '.codex\sessions') -Force)
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $port = $listener.LocalEndpoint.Port
    $listener.Stop()
    Set-Content -LiteralPath (Join-Path $data 'settings.json') -Value "{`"port`":$port}" -Encoding ascii

    # Versions before 0.12 kept the journal in this folder. The server converts it when it starts,
    # which needs packaged files that nothing else loads.
    $createJournal = 'const { openDatabase, migrate } = await import(process.argv[1]); const journal = await openDatabase(process.argv[2]); await migrate(journal); await journal.close();'
    & $node --input-type=module -e $createJournal ([Uri](Join-Path $modules 'infrastructure\database.js')).AbsoluteUri (Join-Path $data 'postgres')
    if ($LASTEXITCODE -ne 0) { throw 'The packaged application could not create an earlier journal.' }

    $start = [Diagnostics.ProcessStartInfo]::new($node, "`"$(Join-Path $modules 'cli.js')`" serve")
    $start.UseShellExecute = $false
    # Without the user's own variables, the server cannot reach their journal or agent settings.
    $start.EnvironmentVariables.Clear()
    $environment = @{
        SystemRoot = $env:SystemRoot
        PATH = Join-Path $env:SystemRoot 'System32'
        TEMP = $temporary
        USERPROFILE = $userFolder
        APPDATA = $userFolder
        LOCALAPPDATA = $userFolder
    }
    foreach ($name in $environment.Keys) { $start.EnvironmentVariables[$name] = $environment[$name] }
    $server = [Diagnostics.Process]::Start($start)

    function Get-Route([string] $path, [int] $expected = 200) {
        $response = $client.GetAsync("http://127.0.0.1:$port$path").GetAwaiter().GetResult()
        $status = [int]$response.StatusCode
        if ($status -ne $expected) { throw "The packaged server answered $path with $status instead of $expected." }
        return $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    }

    $deadline = [DateTime]::UtcNow.AddMinutes(1)
    $health = $null
    while (!$health) {
        if ($server.HasExited) { throw "The packaged server stopped during its start (exit code $($server.ExitCode))." }
        if ([DateTime]::UtcNow -gt $deadline) { throw 'The packaged server did not answer within one minute.' }
        Start-Sleep -Milliseconds 200
        try { $health = Get-Route '/health' | ConvertFrom-Json } catch [Net.Http.HttpRequestException] { }
    }
    if ($health.service -ne 'wid' -or $health.version -ne $Version) { throw "The packaged server reports version $($health.version) instead of $Version." }
    if (!(Test-Path -LiteralPath (Join-Path $data 'journal.sqlite') -PathType Leaf)) { throw 'The packaged server did not convert the earlier journal.' }

    $page = Get-Route '/'
    foreach ($type in @('js', 'css')) {
        $files = [regex]::Matches($page, "(?:src|href)=`"(/[^`"]+\.$type)`"")
        if (!$files.Count) { throw "The packaged page names no .$type file." }
        foreach ($file in $files) { [void](Get-Route $file.Groups[1].Value) }
    }
    [void](Get-Route '/api/contexts' 401)

    $agentFile = Join-Path $userFolder '.codex\config.toml'
    $entry = "command = $(ConvertTo-Json $node)"
    $deadline = [DateTime]::UtcNow.AddMinutes(1)
    while (!(Test-Path -LiteralPath $agentFile) -or !(Get-Content -LiteralPath $agentFile -Raw).Contains($entry)) {
        if ([DateTime]::UtcNow -gt $deadline) { throw 'The packaged server did not turn on the installed agent within one minute.' }
        Start-Sleep -Milliseconds 200
    }
    Write-Output "Verified the packaged WID server $Version with its pages, access check, journal migration and agent connection."
} finally {
    $client.Dispose()
    if ($server -and !$server.HasExited) {
        $server.Kill()
        $server.WaitForExit()
    }
    Remove-Item -LiteralPath $temporary -Recurse -Force
}
