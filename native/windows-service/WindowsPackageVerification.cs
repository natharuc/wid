using System;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;

internal static class WindowsPackageVerification
{
    private const string UpgradeCode = "{9C78B6DD-06D1-411A-9BEC-AA74BCA2937F}";
    private const uint NoUi = 2;
    private const uint FileChoice = 1;
    private const uint Verify = 1;
    private const uint Close = 2;

    internal static bool Matches(string package, string publisherSha256, Version version)
    {
        if (!HasTrustedPublisher(package, publisherSha256)) return false;
        uint database;
        if (MsiOpenDatabase(package, IntPtr.Zero, out database) != 0) return false;
        try
        {
            return ReadProperty(database, "ProductVersion") == version.ToString() &&
                ReadProperty(database, "UpgradeCode") == UpgradeCode;
        }
        finally { MsiCloseHandle(database); }
    }

    private static string ReadProperty(uint database, string property)
    {
        uint view;
        if (MsiDatabaseOpenView(database, "SELECT `Value` FROM `Property` WHERE `Property`='" + property + "'", out view) != 0)
            return null;
        try
        {
            uint record;
            if (MsiViewExecute(view, 0) != 0 || MsiViewFetch(view, out record) != 0) return null;
            try
            {
                var buffer = new StringBuilder(128);
                uint length = (uint)buffer.Capacity;
                return MsiRecordGetString(record, 1, buffer, ref length) == 0 ? buffer.ToString() : null;
            }
            finally { MsiCloseHandle(record); }
        }
        finally { MsiCloseHandle(view); }
    }

    private static bool HasTrustedPublisher(string package, string expected)
    {
        var action = new Guid("00AAC56B-CD44-11D0-8CC2-00C04FC295EE");
        var file = new TrustFile { Size = (uint)Marshal.SizeOf(typeof(TrustFile)), Path = package };
        IntPtr fileAddress = Marshal.AllocHGlobal((int)file.Size);
        Marshal.StructureToPtr(file, fileAddress, false);
        var trust = new TrustData {
            Size = (uint)Marshal.SizeOf(typeof(TrustData)),
            UiChoice = NoUi,
            UnionChoice = FileChoice,
            File = fileAddress,
            StateAction = Verify
        };
        var noWindow = new IntPtr(-1);
        try
        {
            if (WinVerifyTrust(noWindow, ref action, ref trust) != 0 || trust.State == IntPtr.Zero) return false;
            IntPtr data = WTHelperProvDataFromStateData(trust.State);
            if (data == IntPtr.Zero) return false;
            IntPtr signer = WTHelperGetProvSignerFromChain(data, 0, false, 0);
            if (signer == IntPtr.Zero) return false;
            IntPtr entry = WTHelperGetProvCertFromChain(signer, 0);
            if (entry == IntPtr.Zero) return false;
            var certificateContext = (ProviderCertificate)Marshal.PtrToStructure(entry, typeof(ProviderCertificate));
            if (certificateContext.Context == IntPtr.Zero) return false;
            using (var certificate = new X509Certificate2(certificateContext.Context))
            using (var digest = SHA256.Create())
            {
                string actual = BitConverter.ToString(digest.ComputeHash(certificate.RawData)).Replace("-", "");
                return String.Equals(actual, expected, StringComparison.OrdinalIgnoreCase);
            }
        }
        finally
        {
            if (trust.State != IntPtr.Zero)
            {
                trust.StateAction = Close;
                WinVerifyTrust(noWindow, ref action, ref trust);
            }
            Marshal.DestroyStructure(fileAddress, typeof(TrustFile));
            Marshal.FreeHGlobal(fileAddress);
        }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct TrustFile
    {
        internal uint Size;
        [MarshalAs(UnmanagedType.LPWStr)] internal string Path;
        internal IntPtr FileHandle;
        internal IntPtr KnownSubject;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TrustData
    {
        internal uint Size;
        internal IntPtr PolicyCallback;
        internal IntPtr SipClient;
        internal uint UiChoice;
        internal uint RevocationChecks;
        internal uint UnionChoice;
        internal IntPtr File;
        internal uint StateAction;
        internal IntPtr State;
        internal IntPtr UrlReference;
        internal uint ProviderFlags;
        internal uint UiContext;
        internal IntPtr SignatureSettings;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProviderCertificate
    {
        internal uint Size;
        internal IntPtr Context;
    }

    [DllImport("wintrust.dll", ExactSpelling = true)]
    private static extern int WinVerifyTrust(IntPtr window, ref Guid action, ref TrustData data);

    [DllImport("wintrust.dll", ExactSpelling = true)]
    private static extern IntPtr WTHelperProvDataFromStateData(IntPtr state);

    [DllImport("wintrust.dll", ExactSpelling = true)]
    private static extern IntPtr WTHelperGetProvSignerFromChain(IntPtr data, uint signer,
        [MarshalAs(UnmanagedType.Bool)] bool counterSigner, uint counterSignerIndex);

    [DllImport("wintrust.dll", ExactSpelling = true)]
    private static extern IntPtr WTHelperGetProvCertFromChain(IntPtr signer, uint certificate);

    [DllImport("msi.dll", EntryPoint = "MsiOpenDatabaseW", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint MsiOpenDatabase(string package, IntPtr persist, out uint database);

    [DllImport("msi.dll", EntryPoint = "MsiDatabaseOpenViewW", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint MsiDatabaseOpenView(uint database, string query, out uint view);

    [DllImport("msi.dll", ExactSpelling = true)]
    private static extern uint MsiViewExecute(uint view, uint record);

    [DllImport("msi.dll", ExactSpelling = true)]
    private static extern uint MsiViewFetch(uint view, out uint record);

    [DllImport("msi.dll", EntryPoint = "MsiRecordGetStringW", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint MsiRecordGetString(uint record, uint field, StringBuilder buffer, ref uint length);

    [DllImport("msi.dll", ExactSpelling = true)]
    private static extern uint MsiCloseHandle(uint handle);
}
