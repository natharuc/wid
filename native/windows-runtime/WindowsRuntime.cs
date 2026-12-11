using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Management;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Web.Script.Serialization;

internal static class WindowsRuntime
{
    private static int Main(string[] arguments)
    {
        try
        {
            object result = Run(arguments);
            if (result != null)
            {
                Console.OutputEncoding = new UTF8Encoding(false);
                Console.WriteLine(new JavaScriptSerializer().Serialize(result));
            }
            return 0;
        }
        catch (UnauthorizedAccessException) { return 3; }
        catch (ManagementException error)
        {
            Console.Error.WriteLine("Windows management operation failed (" + error.ErrorCode + ").");
            return 1;
        }
        catch (Exception error)
        {
            var method = error.TargetSite;
            Console.Error.WriteLine("Windows runtime operation failed (" + error.GetType().Name +
                (method == null ? "" : " in " + method.Name) + ").");
            return 1;
        }
    }

    private static object Run(string[] arguments)
    {
        if (arguments.Length == 2)
        {
            string value = arguments[1];
            switch (arguments[0])
            {
                case "birth":
                    using (Process process = Process.GetProcessById(Int32.Parse(value, CultureInfo.InvariantCulture)))
                        return process.StartTime.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture);
                case "create-private-directory":
                case "verify-private-directory":
                    CheckPrivateDirectory(value, arguments[0] == "create-private-directory");
                    return null;
                case "snapshot":
                    string json = Encoding.UTF8.GetString(Convert.FromBase64String(value));
                    return WindowsNetwork.Snapshot(new JavaScriptSerializer().Deserialize<WindowsNetwork.Request>(json));
            }
        }
        if (arguments.Length == 1 && arguments[0] == "adapter-counters")
            return WindowsNetwork.AdapterCounters();
        if (arguments.Length == 3 && arguments[0] == "verify-peer")
            return WindowsNetwork.VerifyPeer(UInt16.Parse(arguments[1]), UInt16.Parse(arguments[2]));
        if (arguments.Length == 4 && arguments[0] == "verify-package")
            return WindowsPackageVerification.Matches(arguments[1], arguments[2], new Version(arguments[3]));
        if (arguments.Length == 7 && arguments[0] == "install-signed-package")
        {
            WindowsInstallation.Install(arguments[1], arguments[2], arguments[3], arguments[4],
                new Version(arguments[5]), arguments[6]);
            return null;
        }
        throw new ArgumentException("Invalid WID Windows runtime command.");
    }

    private static void CheckPrivateDirectory(string path, bool create)
    {
        SecurityIdentifier owner;
        using (WindowsIdentity identity = WindowsIdentity.GetCurrent()) owner = identity.User;
        const InheritanceFlags inheritance = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
        if (create)
        {
            var permissions = new DirectorySecurity();
            permissions.SetOwner(owner);
            permissions.SetAccessRuleProtection(true, false);
            permissions.AddAccessRule(new FileSystemAccessRule(owner, FileSystemRights.FullControl,
                inheritance, PropagationFlags.None, AccessControlType.Allow));
            Directory.CreateDirectory(path, permissions);
        }
        var directory = new DirectoryInfo(path);
        if (!directory.Exists || (directory.Attributes & FileAttributes.ReparsePoint) != 0)
            throw new UnauthorizedAccessException();
        DirectorySecurity acl = directory.GetAccessControl();
        var rules = acl.GetAccessRules(true, true, typeof(SecurityIdentifier));
        if (!owner.Equals(acl.GetOwner(typeof(SecurityIdentifier))) || !acl.AreAccessRulesProtected || rules.Count != 1)
            throw new UnauthorizedAccessException();
        var rule = (FileSystemAccessRule)rules[0];
        if (!owner.Equals(rule.IdentityReference) || rule.AccessControlType != AccessControlType.Allow ||
            rule.FileSystemRights != FileSystemRights.FullControl || rule.InheritanceFlags != inheritance ||
            rule.PropagationFlags != PropagationFlags.None)
            throw new UnauthorizedAccessException();
    }
}
