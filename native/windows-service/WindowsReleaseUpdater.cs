using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

internal sealed class WindowsReleaseUpdater
{
    private const string LatestRelease = "https://api.github.com/repos/natharuc/wid/releases/latest";
    private const string AssetName = "wid-windows-x64.msi";
    private const long MaximumPackageBytes = 160L * 1024 * 1024;
    private readonly string publisher;
    private int checking;

    internal WindowsReleaseUpdater(string publisherThumbprint)
    {
        publisher = publisherThumbprint;
    }

    internal void Check(object state)
    {
        var stopping = (ManualResetEvent)state;
        if (stopping.WaitOne(0) || !Regex.IsMatch(publisher ?? "", "^[A-Fa-f0-9]{64}$") ||
            Interlocked.Exchange(ref checking, 1) != 0) return;
        try
        {
            using (Stream response = OpenResponse(LatestRelease, 1024 * 1024))
            using (var metadata = new MemoryStream())
            {
                CopyLimited(response, metadata, 1024 * 1024);
                var release = new JavaScriptSerializer().Deserialize<Release>(
                    System.Text.Encoding.UTF8.GetString(metadata.ToArray()));
                Version installed, available;
                if (release == null || release.draft || release.prerelease ||
                    !TryVersion(release.tag_name, "v", out available) ||
                    !TryVersion(ReadInstalledVersion(), "", out installed) || available <= installed)
                    return;
                StageAndInstall(release, available, stopping);
            }
        }
        catch (Exception error)
        {
            // Do not emit release-supplied text or local configuration values into Event Log.
            Trace.TraceWarning("WID update check failed: {0}", error.GetType().Name);
        }
        finally { Interlocked.Exchange(ref checking, 0); }
    }

    private void StageAndInstall(Release release, Version expected, ManualResetEvent stopping)
    {
        string staging = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "updates");
        Directory.CreateDirectory(staging);
        if ((File.GetAttributes(staging) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("The WID update cache must be a local directory.");
        string package = Path.Combine(staging, AssetName);
        string download = Path.Combine(staging, Guid.NewGuid().ToString("N") + ".msi");
        try
        {
            var address = "https://github.com/natharuc/wid/releases/download/" + release.tag_name + "/" + AssetName;
            using (Stream response = OpenResponse(address, MaximumPackageBytes))
            using (FileStream destination = File.Open(download, FileMode.CreateNew, FileAccess.Write))
                CopyLimited(response, destination, MaximumPackageBytes);
            if (stopping.WaitOne(0) || !IsAuthenticUpgrade(download, expected)) return;
            if (File.Exists(package)) File.Delete(package);
            File.Move(download, package);
            using (Process installer = Process.Start(new ProcessStartInfo {
                FileName = Path.Combine(Environment.SystemDirectory, "msiexec.exe"),
                Arguments = "/i \"" + package + "\" /qn /norestart",
                UseShellExecute = false,
                CreateNoWindow = true,
            }))
            {
                if (installer == null) throw new InvalidOperationException("Windows Installer did not start.");
            }
        }
        finally { if (File.Exists(download)) File.Delete(download); }
    }

    private bool IsAuthenticUpgrade(string package, Version expected)
    {
        string script = "$ErrorActionPreference='Stop';" +
            "$path='" + package.Replace("'", "''") + "';" +
            "$sig=Get-AuthenticodeSignature -LiteralPath $path;" +
            "if($sig.Status -ne 'Valid' -or !$sig.SignerCertificate){exit 1};" +
            "$sha=[Security.Cryptography.SHA256]::Create();" +
            "$hash=[BitConverter]::ToString($sha.ComputeHash($sig.SignerCertificate.RawData)).Replace('-','');" +
            "if($hash -ne '" + publisher + "'){exit 1};" +
            "$msi=New-Object -ComObject WindowsInstaller.Installer;" +
            "$db=$msi.OpenDatabase($path,0);" +
            "$view=$db.OpenView('SELECT Value FROM Property WHERE Property=''ProductVersion''');" +
            "$view.Execute();$record=$view.Fetch();if(!$record -or $record.StringData(1) -ne '" + expected + "'){exit 1};" +
            "$view=$db.OpenView('SELECT Value FROM Property WHERE Property=''UpgradeCode''');" +
            "$view.Execute();$record=$view.Fetch();if(!$record -or $record.StringData(1) -ne '{9C78B6DD-06D1-411A-9BEC-AA74BCA2937F}'){exit 1};exit 0";
        var encoded = Convert.ToBase64String(System.Text.Encoding.Unicode.GetBytes(script));
        using (Process verifier = Process.Start(new ProcessStartInfo {
            FileName = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe"),
            Arguments = "-NoLogo -NoProfile -NonInteractive -EncodedCommand " + encoded,
            UseShellExecute = false,
            CreateNoWindow = true,
        }))
        {
            if (verifier == null) return false;
            if (verifier.WaitForExit(30000)) return verifier.ExitCode == 0;
            verifier.Kill();
            return false;
        }
    }

    private string ReadInstalledVersion()
    {
        string manifest = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "app", "package.json");
        return new JavaScriptSerializer().Deserialize<ApplicationManifest>(File.ReadAllText(manifest)).version;
    }

    private static bool TryVersion(string value, string prefix, out Version version)
    {
        version = null;
        return value != null && value.StartsWith(prefix, StringComparison.Ordinal) &&
            Regex.IsMatch(value.Substring(prefix.Length), @"^\d{1,3}\.\d{1,3}\.\d{1,5}$") &&
            Version.TryParse(value.Substring(prefix.Length), out version);
    }

    private static Stream OpenResponse(string address, long limit)
    {
        ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
        var request = (HttpWebRequest)WebRequest.Create(address);
        request.UserAgent = "WID-Windows-Updater";
        request.Timeout = 20000;
        request.ReadWriteTimeout = 15000;
        request.AllowAutoRedirect = true;
        request.MaximumAutomaticRedirections = 5;
        HttpWebResponse result = (HttpWebResponse)request.GetResponse();
        if (result.ResponseUri.Scheme != "https" || result.ContentLength == 0 || result.ContentLength > limit)
        {
            result.Dispose();
            throw new IOException("Invalid WID release response.");
        }
        return result.GetResponseStream();
    }

    private static void CopyLimited(Stream source, Stream destination, long limit)
    {
        byte[] buffer = new byte[65536];
        long total = 0;
        for (int size; (size = source.Read(buffer, 0, buffer.Length)) > 0;)
        {
            total += size;
            if (total > limit) throw new IOException("WID update exceeds the size limit.");
            destination.Write(buffer, 0, size);
        }
    }

    private sealed class Release
    {
        public string tag_name { get; set; }
        public bool draft { get; set; }
        public bool prerelease { get; set; }
    }

    private sealed class ApplicationManifest
    {
        public string version { get; set; }
    }
}
