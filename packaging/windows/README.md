# Windows installation and releases

The x64 MSI installs WID in Program Files and registers the **WID** Windows service. The Service Control Manager restarts the service after a failure. The service host starts the Node runtime without a console and uses the installing user's interactive Windows token. The installed runtime uses Windows APIs for network metadata, permissions, process ownership and update verification without launching PowerShell or Command Prompt. WID keeps its journal in that user's data directory. The host waits for the owner to sign in before starting the worker. Uninstalling the MSI takes WID's entries, prompt checks and metrics out of the agents and preserves the journal.

## Build and validate

Use Windows with Node.js 22.13 or later, the .NET Framework compiler, WiX CLI 6.0.2 and its Util extension.

```powershell
npm ci --ignore-scripts
npm run typecheck
npm test
dotnet tool install --global wix --version 6.0.2
wix extension add --global WixToolset.Util.wixext/6.0.2
./packaging/windows/Build-Msi.ps1
./packaging/windows/Test-Msi.ps1 -MsiPath ./artifacts/windows/wid-windows-x64.msi
```

`Build-Msi.ps1` compiles the server and the pages from the current sources. The MSI contains the `node.exe` that is first on PATH, which must be an official release. `Test-Msi.ps1` extracts the package and starts its server with temporary data, including a journal of an earlier version. Both scripts stop when they find files of an earlier build: delete `artifacts/windows` first.

GitHub Actions runs the checks and uploads the MSI as a build artifact. An MSI built this way, there or on your computer, is unsigned and has automatic updates disabled. To install a local build that later updates itself to a newer signed release, pass the publisher fingerprint:

```powershell
./packaging/windows/Build-Msi.ps1 -PublisherSha256 3B0DE00FB792844783D3455D29228869C6F2992A64545C17D459826E078AABA6
```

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

Start the signed MSI as the Windows account that owns the journal and accept Windows elevation. During a migration, stop the old WID Scheduled Task and its worker so the Windows service can open the same journal. If you stopped WID explicitly, run the installed `runtime/node.exe app/dist/server/cli.js service-resume` as the journal owner. Verify `Get-Service WID` and `http://127.0.0.1:4318/health` before removing the old scheduled task. The package preserves the journal directory and the local service port. It does not add a `wid` command. The [README](../../README.md#windows) has a PowerShell function for it.

Run the installed `runtime/node.exe app/dist/server/cli.js service-migrate-agents` as the journal owner to point existing WID MCP clients at the installed runtime. The command converts WID prompt protection hooks to MCP tool hooks in supported Codex and Claude Code versions. Reconnect the clients so they load the new executable and hook configuration. Codex may ask you to review the changed hook.

## Updating from a version before 0.14

The first start of 0.14 converts the journal to its new format. It keeps the earlier one in `backups/journal-before-0.14.sqlite` of the data directory. To return to an earlier version, follow [Journal, copies and recovery](../../README.md#journal-copies-and-recovery).

## Updating from a version before 0.12

The first start of 0.12 copies the journal from the embedded PostgreSQL to `journal.sqlite`, compares every record and renames the original `postgres` folder to `postgres-before-0.12`. If the copy fails, WID continues with the original and tries again at the next start. The MSI does not install an older version over a newer one. To return to one, remove WID first and follow [Journal, copies and recovery](../../README.md#journal-copies-and-recovery).

The service now asks local programs for a key. Restart the agent sessions that were open during the update, because their MCP process does not send it.

## Signed releases and updates

Configure the `windows-release` GitHub Actions environment for `natharuc/wid`. Put the WID code-signing PFX in the base64-encoded `WID_SIGNING_PFX` secret and its password in `WID_SIGNING_PASSWORD`. The release job checks the tag against `package.json` and the signing key against the public certificate. It then builds the MSI with the certificate fingerprint, signs and verifies it with Authenticode, and publishes it to the matching GitHub Release. Verification of a self-signed release temporarily trusts the pinned public certificate on the isolated release runner.

The same run then publishes `wid.tgz` on npm as `wid-diary`. Before the release, it installs the package on Windows, macOS and Linux, updates the published version while an agent records, and removes it. `node packaging/npm/test-install.mjs <package file>` does this on your computer, for a made-up user in a temporary folder. npm trusts `windows-release.yml` in this repository, so there is no npm token. To publish the package of a release that exists, start the workflow by hand with the tag in `npm_tag`.

A signed build checks the repository for the latest stable tag after three minutes and then every four hours. Before invoking Windows Installer unattended, it checks the MSI's certificate fingerprint, trust status, product version, and upgrade code. Updates therefore need the imported publisher certificate. Installer updates preserve the original owner's identity, journal and agents. Publisher certificate rotation requires a new trusted MSI installed by an administrator.

The package installs its files before it removes the earlier version. Windows Installer then replaces only the files that differ, and the service is away for a few seconds. `REINSTALLMODE` makes this also true for a file that somebody changed and for a program that is older than the installed one. By its own rules, Windows Installer would keep the file, and it would skip the program and then remove the installed one. It tells programs apart by their file version, so `Build-Msi.ps1` gives the C# programs a version that changes with WID and with their sources. The workflow names the exact version of Node.js. An agent cannot start WID in the moment in which an update writes `node.exe`, so change that version only on purpose.

Open agent sessions go on working. Their MCP processes keep the earlier code and runtime, pass every call to the service and wait while it is away. The package turns off the Windows Restart Manager, which would end them when the same user starts the installer. Sessions from 0.13 or earlier do not know the numbers of tasks and records: start them again after the update.

`Test-ServiceInstall.ps1` runs only on GitHub. It installs the latest published release and updates it as the system, first to this build and then to a next package. Meanwhile an agent records without a pause and another one starts every second. The test fails if a call fails, a record is lost, WID is away too long, an installed file is not the one of the package, or a tool or input of the published version is gone.
