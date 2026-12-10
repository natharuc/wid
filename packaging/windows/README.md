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

Start the signed MSI as the Windows account that owns the journal and accept Windows elevation. On a legacy installation, retire its WID Scheduled Task through the previous installation's `wid autostart remove` command before starting the new service. Then run the installed `runtime/node.exe app/dist/server/cli.js service-resume` as the journal owner to clear the previous paused state. Verify `Get-Service WID` and `http://127.0.0.1:4318/health` before changing agent configuration. The package preserves the journal directory and the local service port.

## Signed releases and updates

Configure the `windows-release` GitHub Actions environment for `natharuc/wid`. Put the WID code-signing PFX in the base64-encoded `WID_SIGNING_PFX` secret and its password in `WID_SIGNING_PASSWORD`. Use a certificate trusted by Windows. The release job checks that the tag matches `package.json`, builds the MSI with the public certificate fingerprint, signs and verifies the MSI with Authenticode, and publishes it to the matching GitHub Release.

A signed build checks the repository for the latest stable tag after three minutes and then every four hours. Before invoking Windows Installer unattended, it checks the MSI's certificate fingerprint, trust status, product version, and upgrade code. Installer updates preserve the original owner's identity and journal. Publisher certificate rotation requires a new trusted MSI installed by an administrator.
