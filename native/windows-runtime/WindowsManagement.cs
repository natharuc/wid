using System;
using System.Collections.Generic;
using System.Globalization;
using System.Management;

internal static class WindowsManagement
{
    internal const string Network = @"root\StandardCimv2";
    internal const string Processes = @"root\Cimv2";

    internal static IEnumerable<ManagementObject> Query(string scope, string query)
    {
        using (var search = new ManagementObjectSearcher(scope, query))
        using (var records = search.Get())
        {
            foreach (ManagementObject record in records)
                using (record) yield return record;
        }
    }

    internal static string Text(ManagementObject record, string property)
    {
        return record[property] as string;
    }

    internal static uint Number(ManagementObject record, string property)
    {
        return Convert.ToUInt32(record[property], CultureInfo.InvariantCulture);
    }

    internal static string Timestamp()
    {
        return DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture);
    }
}
