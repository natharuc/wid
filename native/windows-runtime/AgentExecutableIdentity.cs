using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

internal static class AgentExecutableIdentity
{
    private static readonly Regex GeminiCommand = new Regex(
        @"^ *(?:""[^""\r\n]+""|[^"" \t]+)[ \t]+(?:(?:--max-old-space-size|--max-external-pointer-table-size)=[0-9]{1,12}[ \t]+){0,2}(?:""(?<quoted>[a-z]:[\\/][^""\r\n]+)""|(?<bare>[a-z]:[\\/][^""\s]+))(?=[ \t]|$)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly Regex GeminiPath = new Regex(
        @"^(?<root>.*\\node_modules\\@google\\gemini-cli)\\(?<entry>dist\\index\.js|bundle\\gemini\.js)$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly Regex CopilotPath = new Regex(
        @"^(?<root>.*\\node_modules\\@github\\(?<command>copilot-win32-(?:x64|arm64)))\\copilot\.exe$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    internal static string Classify(ManagementObject process, string name, string birth, int session,
        HashSet<string> names)
    {
        bool gemini = name == "node" && names.Contains("gemini-cli");
        bool copilot = name == "copilot" && names.Contains("github-copilot");
        if (gemini || copilot)
        {
            try
            {
                uint pid = WindowsManagement.Number(process, "ProcessId");
                string property = gemini ? "CommandLine" : "ExecutablePath";
                foreach (var detail in WindowsManagement.Query(WindowsManagement.Processes,
                    "SELECT Name,CreationDate," + property + " FROM Win32_Process WHERE ProcessId=" + pid + " AND SessionId=" + session))
                {
                    if (WindowsManagement.Text(detail, "CreationDate") != birth ||
                        WindowsManagement.Text(detail, "Name") != WindowsManagement.Text(process, "Name")) continue;
                    string value = WindowsManagement.Text(detail, property);
                    if (gemini && IsGemini(value)) return "gemini-cli";
                    if (copilot && IsCopilot(value)) return "github-copilot";
                }
            }
            catch (ManagementException) { }
            catch (UnauthorizedAccessException) { }
            catch (IOException) { }
            catch (ArgumentException) { }
            catch (InvalidOperationException) { }
            catch (NotSupportedException) { }
        }
        return name != "gemini-cli" && name != "github-copilot" && names.Contains(name) ? name : null;
    }

    private static string LocalPath(string path)
    {
        if (!Regex.IsMatch(path ?? "", @"^[a-zA-Z]:[\\/]")) return null;
        path = Path.GetFullPath(path);
        return new DriveInfo(Path.GetPathRoot(path)).DriveType == DriveType.Fixed ? path : null;
    }

    private static bool RegularLocalFile(string path)
    {
        string root = Path.GetPathRoot(path);
        string current = root;
        foreach (string segment in path.Substring(root.Length).Split('\\'))
        {
            current = Path.Combine(current, segment);
            if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0) return false;
        }
        return File.Exists(path);
    }

    private static bool IsNpmEntry(string path, string root, string name, string command, string target)
    {
        string manifest = Path.Combine(root, "package.json");
        if (!RegularLocalFile(path) || !RegularLocalFile(manifest) || new FileInfo(manifest).Length > 65536)
            return false;
        var package = new JavaScriptSerializer().Deserialize<Package>(File.ReadAllText(manifest));
        string entry;
        return package != null && package.name == name && package.bin != null &&
            package.bin.TryGetValue(command, out entry) && entry == target;
    }

    private static bool IsGemini(string command)
    {
        Match match = GeminiCommand.Match(command ?? "");
        if (!match.Success) return false;
        string path = LocalPath(match.Groups["quoted"].Value + match.Groups["bare"].Value);
        if (path == null) return false;
        Match entry = GeminiPath.Match(path);
        return entry.Success && IsNpmEntry(path, entry.Groups["root"].Value, "@google/gemini-cli",
            "gemini", entry.Groups["entry"].Value.ToLowerInvariant().Replace('\\', '/'));
    }

    private static bool IsCopilot(string executable)
    {
        string path = LocalPath(executable);
        if (path == null) return false;
        Match entry = CopilotPath.Match(path);
        if (entry.Success)
        {
            string command = entry.Groups["command"].Value.ToLowerInvariant();
            return IsNpmEntry(path, entry.Groups["root"].Value, "@github/" + command, command, "copilot.exe");
        }
        foreach (string root in new[] {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Microsoft\WinGet\Packages"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"WinGet\Packages")
        })
        {
            if (!Regex.IsMatch(path, "^" + Regex.Escape(root) +
                @"\\GitHub\.Copilot(?:\.Prerelease)?_Microsoft\.Winget\.Source_8wekyb3d8bbwe\\copilot\.exe$",
                RegexOptions.IgnoreCase)) continue;
            if (!RegularLocalFile(path)) return false;
            var version = FileVersionInfo.GetVersionInfo(path);
            return version.CompanyName == "GitHub Inc." && version.ProductName == "GitHub Copilot CLI" &&
                version.OriginalFilename == "copilot.exe";
        }
        return false;
    }

    private sealed class Package
    {
        public string name { get; set; }
        public Dictionary<string, string> bin { get; set; }
    }
}
