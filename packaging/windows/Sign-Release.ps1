[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).ProviderPath
$manifest = Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw | ConvertFrom-Json
$version = $manifest.version
if ($env:WID_RELEASE_TAG -cne "v$version") { throw 'The Git tag must match the WID package version.' }
if (!$env:WID_SIGNING_PFX -or !$env:WID_SIGNING_PASSWORD) {
    throw 'The Windows release requires the WID code-signing certificate and password.'
}
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Sign official packages on an isolated GitHub-hosted Windows runner.'
}

$signTool = Get-ChildItem -LiteralPath "${env:ProgramFiles(x86)}\Windows Kits\10\bin" -Filter signtool.exe -Recurse |
    Where-Object { $_.Directory.Name -eq 'x64' } |
    Sort-Object FullName -Descending | Select-Object -First 1
if ($null -eq $signTool) { throw 'Windows SDK SignTool is required.' }

$password = ConvertTo-SecureString $env:WID_SIGNING_PASSWORD -AsPlainText -Force
$pfxPath = Join-Path $env:RUNNER_TEMP "wid-signing-$([guid]::NewGuid().ToString('N')).pfx"
$pfx = [Convert]::FromBase64String($env:WID_SIGNING_PFX)
$certificateFile = Join-Path $PSScriptRoot 'wid-publisher.cer'
$temporaryTrust = $null
try {
    [IO.File]::WriteAllBytes($pfxPath, $pfx)
    $certificates = @(Import-PfxCertificate -FilePath $pfxPath -Password $password -CertStoreLocation 'Cert:\CurrentUser\My')
    $cert = @($certificates | Where-Object HasPrivateKey)
    if ($cert.Count -ne 1) { throw 'The signing bundle must contain exactly one publisher key.' }
    $publisher = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($cert[0].RawData))
    if ($publisher -ne (Get-FileHash -LiteralPath $certificateFile -Algorithm SHA256).Hash) {
        throw 'The private signing key does not match the public WID release certificate.'
    }
    & (Join-Path $PSScriptRoot 'Build-Msi.ps1') -PublisherSha256 $publisher
    $msi = Join-Path $root 'artifacts\windows\wid-windows-x64.msi'
    & $signTool.FullName sign /sha1 $cert[0].Thumbprint /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 $msi
    if ($LASTEXITCODE -ne 0) { throw 'The Windows MSI could not be signed.' }
    if ($cert[0].Subject -eq $cert[0].Issuer) {
        $rootEntry = "Cert:\LocalMachine\Root\$($cert[0].Thumbprint)"
        if (!(Test-Path -LiteralPath $rootEntry)) {
            Import-Certificate -FilePath $certificateFile -CertStoreLocation 'Cert:\LocalMachine\Root' | Out-Null
            $temporaryTrust = $rootEntry
        }
    }
    & $signTool.FullName verify /pa $msi
    if ($LASTEXITCODE -ne 0) { throw 'The signed Windows MSI did not pass Authenticode verification.' }
    $signature = Get-AuthenticodeSignature -LiteralPath $msi
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Thumbprint -ne $cert[0].Thumbprint) {
        throw 'Windows did not validate the signed MSI against the WID publisher.'
    }
    $verifier = Join-Path $root 'artifacts\windows\payload\runtime\Wid.WindowsRuntime.exe'
    $verified = & $verifier verify-package $msi $publisher $version
    if ($LASTEXITCODE -ne 0 -or $verified -ne 'true') {
        throw 'The native WID updater rejected the signed MSI.'
    }
    & (Join-Path $PSScriptRoot 'Test-Msi.ps1') -MsiPath $msi
    $packageDirectory = Split-Path -Parent $msi
    npm pack --ignore-scripts --silent --pack-destination $packageDirectory
    if ($LASTEXITCODE -ne 0) { throw 'Packaging the npm release failed.' }
    $npmPackageName = "$($manifest.name.TrimStart('@').Replace('/', '-'))-$version.tgz"
    Move-Item -LiteralPath (Join-Path $packageDirectory $npmPackageName) -Destination (Join-Path $packageDirectory 'wid.tgz') -ErrorAction Stop
} finally {
    [Array]::Clear($pfx, 0, $pfx.Length)
    if (Test-Path -LiteralPath $pfxPath -PathType Leaf) { Remove-Item -LiteralPath $pfxPath -ErrorAction Stop }
    if ($temporaryTrust) { Remove-Item -LiteralPath $temporaryTrust -ErrorAction Stop }
}
