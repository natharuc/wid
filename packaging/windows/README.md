# Windows installation and releases

The x64 MSI installs WID in Program Files and registers the **WID** Windows service. The Service Control Manager restarts the service after a failure. The service host starts the Node runtime without a console and uses the installing user's interactive Windows token. WID keeps its journal in that user's data directory. The host waits for the owner to sign in before starting the worker. Uninstalling the MSI preserves the journal.

## Build and validate

Use Windows with Node.js 22 or later, the .NET Framework compiler, WiX CLI 6.0.2 and its Util extension.

```powershell
npm ci --ignore-scripts
npm run typecheck
npm test
npm run build
dotnet tool install --global wix --version 6.0.2
wix extension add --global WixToolset.Util.wixext/6.0.2
./packaging/windows/Build-Msi.ps1
./packaging/windows/Test-Msi.ps1 -MsiPath ./artifacts/windows/wid-windows-x64.msi
```

GitHub Actions runs the checks and uploads the MSI as a build artifact. The unsigned artifact is for validation and has automatic updates disabled.

## First installation

The GitHub Release includes `wid-publisher.cer`, the public self-signed WID code-signing certificate. Its SHA-256 fingerprint is `3B0DE00FB792844783D3455D29228869C6F2992A64545C17D459826E078AABA6`. Verify the fingerprint before importing it. In PowerShell opened as administrator under the journal owner's account, run these commands from the release download folder.

```powershell
$expected = '3B0DE00FB792844783D3455D29228869C6F2992A64545C17D459826E078AABA6'
if ((Get-FileHash -LiteralPath .\wid-publisher.cer -Algorithm SHA256).Hash -ne $expected) { throw 'Unexpected WID publisher certificate.' }
Import-Certificate -FilePath .\wid-publisher.cer -CertStoreLocation Cert:\LocalMachine\Root | Out-Null
$signature = Get-AuthenticodeSignature -LiteralPath .\wid-windows-x64.msi
if ($signature.Status -ne 'Valid' -or !$signature.SignerCertificate) { throw 'The MSI signature is invalid.' }
$sha256 = [Security.Cryptography.SHA256]::Create()
try { $signer = [BitConverter]::ToString($sha256.ComputeHash($signature.SignerCertificate.RawData)).Replace('-', '') }
finally { $sha256.Dispose() }
if ($signer -ne $expected) {
    throw 'The MSI signature does not match the WID publisher.'
}
```

Start the signed MSI as the Windows account that owns the journal and accept Windows elevation. On a legacy installation, retire its WID Scheduled Task through the previous installation's `wid autostart remove` command before starting the new service. Then run the installed `runtime/node.exe app/dist/server/cli.js service-resume` as the journal owner to clear the previous paused state. Verify `Get-Service WID` and `http://127.0.0.1:4318/health` before changing agent configuration. The package preserves the journal directory and the local service port.

## Signed releases and updates

Configure the `windows-release` GitHub Actions environment for `natharuc/wid`. Put the WID code-signing PFX in the base64-encoded `WID_SIGNING_PFX` secret and its password in `WID_SIGNING_PASSWORD`. The release job checks the tag against `package.json` and the signing key against the public certificate. It then builds the MSI with the certificate fingerprint, signs and verifies it with Authenticode, and publishes it to the matching GitHub Release. Verification of a self-signed release temporarily trusts the pinned public certificate on the isolated release runner.

A signed build checks the repository for the latest stable tag after three minutes and then every four hours. Before invoking Windows Installer unattended, it checks the MSI's certificate fingerprint, trust status, product version, and upgrade code. Installer updates preserve the original owner's identity and journal. Publisher certificate rotation requires a new trusted MSI installed by an administrator.
