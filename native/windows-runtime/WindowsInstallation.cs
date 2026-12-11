using System;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Security.Principal;

internal static class WindowsInstallation
{
    internal static void Install(string package, string certificateFile, string certificateSha256,
        string packageSha256, Version version, string owner)
    {
        using (var identity = WindowsIdentity.GetCurrent())
        {
            var principal = new WindowsPrincipal(identity);
            if (!principal.IsInRole(WindowsBuiltInRole.Administrator) || identity.User.Value != owner)
                throw new UnauthorizedAccessException();
        }
        using (var certificate = new X509Certificate2(certificateFile))
        using (var digest = SHA256.Create())
        {
            string publicDigest = Hex(digest.ComputeHash(certificate.RawData));
            using (var input = File.OpenRead(package))
            {
                if (!String.Equals(publicDigest, certificateSha256, StringComparison.OrdinalIgnoreCase) ||
                    !String.Equals(Hex(digest.ComputeHash(input)), packageSha256, StringComparison.OrdinalIgnoreCase))
                    throw new ArgumentException("Unexpected WID release identity.");
                InstallTrusted(package, certificate, publicDigest, version);
            }
        }
    }

    private static void InstallTrusted(string package, X509Certificate2 certificate, string publisher, Version version)
    {
        using (var roots = new X509Store(StoreName.Root, StoreLocation.LocalMachine))
        {
            roots.Open(OpenFlags.ReadWrite);
            bool added = roots.Certificates.Find(X509FindType.FindByThumbprint, certificate.Thumbprint, false).Count == 0;
            if (added) roots.Add(certificate);
            try
            {
                if (!WindowsPackageVerification.Matches(package, publisher, version))
                    throw new InvalidOperationException("Windows did not validate the WID MSI.");
            }
            catch
            {
                if (added) roots.Remove(certificate);
                throw;
            }
        }
        using (var installer = Process.Start(new ProcessStartInfo {
            FileName = Path.Combine(Environment.SystemDirectory, "msiexec.exe"),
            Arguments = "/i \"" + Path.GetFullPath(package) + "\" /qn /norestart",
            UseShellExecute = false,
            CreateNoWindow = true
        }))
        {
            if (installer == null || !installer.WaitForExit(180000))
                throw new TimeoutException("The WID MSI did not finish installing.");
            if (installer.ExitCode != 0 && installer.ExitCode != 3010)
                throw new InvalidOperationException("Windows Installer returned " + installer.ExitCode + ".");
        }
    }

    private static string Hex(byte[] bytes)
    {
        return BitConverter.ToString(bytes).Replace("-", "");
    }
}
