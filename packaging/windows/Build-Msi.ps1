[CmdletBinding()]
param(
    [string] $OutputDirectory = (Join-Path $PSScriptRoot '..\..\artifacts\windows'),
    [ValidatePattern('^(unsigned|[A-Fa-f0-9]{64})$')]
    [string] $PublisherSha256 = 'unsigned'
)

$ErrorActionPreference = 'Stop'
$repository = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).ProviderPath
$version = (Get-Content -LiteralPath (Join-Path $repository 'package.json') -Raw | ConvertFrom-Json).version
if ($version -notmatch '^\d{1,3}\.\d{1,3}\.\d{1,5}$') {
    throw 'Windows packages require a three-part release version.'
}
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$nodeVersion = & $node --version
if ($nodeVersion -notmatch '^v\d+\.\d+\.\d+$') { throw 'Only official Node.js release versions can be packaged.' }
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$wix = (Get-Command wix.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$output = [IO.Path]::GetFullPath($OutputDirectory)
$payload = Join-Path $output 'payload'
if (Test-Path -LiteralPath $payload) { throw "Windows build folder already exists: $payload" }
$app = New-Item -ItemType Directory -Path (Join-Path $payload 'app')
$runtime = New-Item -ItemType Directory -Path (Join-Path $payload 'runtime')

Push-Location $repository
try {
    foreach ($manifest in @('package.json', 'package-lock.json', 'LICENSE')) {
        Copy-Item -LiteralPath (Join-Path $repository $manifest) -Destination $app.FullName
    }
    # Compiled here, because a copy of the dist folder could be old or incomplete.
    $compiled = Join-Path $app.FullName 'dist'
    & $node node_modules\typescript\bin\tsc -p tsconfig.server.json --outDir (Join-Path $compiled 'server')
    if ($LASTEXITCODE -ne 0) { throw 'The server could not be compiled.' }
    & $node node_modules\vite\bin\vite.js build --config vite.config.ts --outDir (Join-Path $compiled 'web') --emptyOutDir
    if ($LASTEXITCODE -ne 0) { throw 'The pages could not be built.' }
    npm ci --prefix $app.FullName --omit=dev --ignore-scripts --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'The production npm dependencies could not be installed.' }
    $nativePath = Join-Path $repository 'native\windows-service'
    $nativeSources = @(Get-ChildItem -LiteralPath $nativePath -Filter '*.cs' | Select-Object -ExpandProperty FullName)
    $runtimeSources = @(Get-ChildItem -LiteralPath (Join-Path $repository 'native\windows-runtime') -Filter '*.cs' | Select-Object -ExpandProperty FullName)
    # Windows Installer tells programs apart by their file version, so its last part comes from the
    # sources. It can be at most 65534.
    $sourceText = (Get-Content -LiteralPath ($nativeSources + $runtimeSources) -Raw) -join ''
    $sourceHash = (Get-FileHash -InputStream ([IO.MemoryStream]::new([Text.Encoding]::UTF8.GetBytes($sourceText)))).Hash
    $fileVersion = "$version.$([Convert]::ToInt32($sourceHash.Substring(0, 4), 16) % 65535)"
    $versionSource = Join-Path $output 'FileVersion.cs'
    Set-Content -LiteralPath $versionSource -Value "[assembly: System.Reflection.AssemblyVersion(`"$fileVersion`")]" -Encoding ascii
    $service = Join-Path $payload 'Wid.Service.exe'
    & $compiler /nologo /target:winexe /platform:x64 /optimize+ /r:System.ServiceProcess.dll /r:System.Web.Extensions.dll "/out:$service" $versionSource $nativeSources
    if ($LASTEXITCODE -ne 0) { throw 'Windows service compilation failed.' }
    $runtimeExecutable = Join-Path $runtime.FullName 'Wid.WindowsRuntime.exe'
    & $compiler /nologo /target:exe /platform:x64 /optimize+ /r:System.Management.dll /r:System.Web.Extensions.dll "/out:$runtimeExecutable" $versionSource $runtimeSources (Join-Path $nativePath 'WindowsPackageVerification.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Windows runtime compilation failed.' }
    Copy-Item -LiteralPath $node -Destination (Join-Path $runtime.FullName 'node.exe')
    $nodeLicense = Join-Path (Split-Path -Parent $node) 'LICENSE'
    if (Test-Path -LiteralPath $nodeLicense -PathType Leaf) {
        Copy-Item -LiteralPath $nodeLicense -Destination $runtime.FullName
    } else {
        Invoke-WebRequest -Uri "https://raw.githubusercontent.com/nodejs/node/$nodeVersion/LICENSE" -OutFile (Join-Path $runtime.FullName 'LICENSE') -TimeoutSec 30
    }
    $launcherSource = Join-Path $app.FullName 'dist\server\cli.js'
    if (!(Test-Path -LiteralPath $launcherSource -PathType Leaf)) { throw 'Packaged WID entry point is missing.' }
    $msi = Join-Path $output 'wid-windows-x64.msi'
    & $wix build -arch x64 -ext WixToolset.Util.wixext/6.0.2 -d "Version=$version" -d "Payload=$payload" -d "PublisherSha256=$PublisherSha256" (Join-Path $PSScriptRoot 'Wid.wxs') -o $msi
    if ($LASTEXITCODE -ne 0) { throw 'MSI build failed.' }
    Write-Output $msi
} finally {
    Pop-Location
}
