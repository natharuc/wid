[CmdletBinding()]
param([Parameter(Mandatory)][string] $MsiPath)

$ErrorActionPreference = 'Stop'
$package = (Resolve-Path -LiteralPath $MsiPath).ProviderPath
$installer = New-Object -ComObject WindowsInstaller.Installer
$database = $installer.OpenDatabase($package, 0)

function Read-MsiValue([string] $query) {
    $view = $database.OpenView($query)
    try {
        [void]$view.Execute()
        $record = $view.Fetch()
        if ($null -ne $record) { return [string]$record.StringData(1) }
    } finally { [void]$view.Close() }
}

$version = Read-MsiValue "SELECT Value FROM Property WHERE Property='ProductVersion'"
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'The MSI version is missing.' }
if ((Read-MsiValue "SELECT Name FROM ServiceInstall WHERE Name='WID'") -ne 'WID') {
    throw 'The WID Windows service is missing.'
}
if ((Read-MsiValue "SELECT Name FROM ServiceControl WHERE Name='WID'") -ne 'WID') {
    throw 'Lifecycle controls for the WID service are missing.'
}
if ((Read-MsiValue "SELECT Value FROM Property WHERE Property='UpgradeCode'") -ne '{9C78B6DD-06D1-411A-9BEC-AA74BCA2937F}') {
    throw 'The WID upgrade identity is missing or changed.'
}
function Read-ExecuteSequence([string] $action) {
    $sequence = Read-MsiValue "SELECT Sequence FROM InstallExecuteSequence WHERE Action='$action'"
    if (!$sequence) { throw "The MSI is missing the $action action." }
    return [int]$sequence
}

$initialize = Read-ExecuteSequence 'InstallInitialize'
$removePrevious = Read-ExecuteSequence 'RemoveExistingProducts'
$finalize = Read-ExecuteSequence 'InstallFinalize'
if ($removePrevious -le $initialize -or $removePrevious -ge $finalize) {
    throw 'The previous WID version must be removed inside the installation transaction.'
}
if ($removePrevious -le (Read-ExecuteSequence 'StartServices')) {
    throw 'WID must run again before the previous version is removed.'
}
# The files of WID must still be there when the agents are turned off, and the service must not.
$disconnect = Read-ExecuteSequence 'DisconnectAgents'
if ($disconnect -le (Read-ExecuteSequence 'StopServices') -or $disconnect -ge (Read-ExecuteSequence 'RemoveFiles')) {
    throw 'The agents must be turned off between the end of the service and the removal of its files.'
}
if ((Read-MsiValue "SELECT Condition FROM InstallExecuteSequence WHERE Action='DisconnectAgents'") -ne 'REMOVE="ALL" AND NOT UPGRADINGPRODUCTCODE') {
    throw 'Only the removal of WID can turn off the agents.'
}
# 512 includes the current version in the versions that this package replaces.
$replaced = Read-MsiValue "SELECT Attributes FROM Upgrade WHERE ActionProperty='WIX_UPGRADE_DETECTED'"
if (!([int]$replaced -band 512)) { throw 'The MSI must replace an installed build of the same version.' }

$extraction = Join-Path (Split-Path -Parent $package) 'administrative-image'
if (Test-Path -LiteralPath $extraction) { throw 'The administrative image path is already in use.' }
$windowsInstaller = Join-Path $env:WINDIR 'System32\msiexec.exe'
$extracted = Start-Process -FilePath $windowsInstaller -ArgumentList @('/a',"`"$package`"","TARGETDIR=`"$extraction`"",'/qn') -WindowStyle Hidden -PassThru
if (!$extracted.WaitForExit(120000)) {
    $extracted.Kill()
    throw 'MSI administrative extraction did not finish within two minutes.'
}
if ($extracted.ExitCode -ne 0) { throw "MSI administrative extraction failed ($($extracted.ExitCode))." }
$service = @(Get-ChildItem -LiteralPath $extraction -Recurse -Filter 'Wid.Service.exe')
if ($service.Count -ne 1) { throw 'The service executable was not packaged exactly once.' }
$runtime = Join-Path $service[0].DirectoryName 'runtime\Wid.WindowsRuntime.exe'
if (!(Test-Path -LiteralPath $runtime -PathType Leaf)) { throw 'The native Windows runtime is missing.' }
foreach ($program in @($service[0].FullName, $runtime)) {
    if ((Get-Item -LiteralPath $program).VersionInfo.FileVersion -notlike "$version.*") {
        throw "$program needs the version of WID, because an update keeps a program of the same version."
    }
}
& (Join-Path $PSScriptRoot 'Test-PackagedServer.ps1') -InstallationDirectory $service[0].DirectoryName -Version $version
Write-Output "Verified WID MSI $version, service registration, transactional upgrade, and extracted server."
