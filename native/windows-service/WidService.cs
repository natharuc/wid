using System;
using System.Diagnostics;
using System.IO;
using System.ServiceProcess;
using System.Threading;
using Microsoft.Win32;

internal sealed class WidService : ServiceBase
{
    private const string ConfigurationKey = @"Software\WID\Service";
    private readonly ManualResetEvent stopping = new ManualResetEvent(false);
    private readonly string node = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "runtime", "node.exe");
    private readonly string windowsRuntime = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "runtime", "Wid.WindowsRuntime.exe");
    private readonly string cli = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "app", "dist", "server", "cli.js");
    private Thread watchdog;
    private Timer updates;
    private string ownerSid;

    private WidService()
    {
        ServiceName = "WID";
        CanShutdown = true;
        CanStop = true;
    }

    private static void Main()
    {
        Run(new WidService());
    }

    protected override void OnStart(string[] arguments)
    {
        string publisher;
        using (RegistryKey key = Registry.LocalMachine.OpenSubKey(ConfigurationKey))
        {
            ownerSid = key == null ? null : key.GetValue("OwnerSid") as string;
            publisher = key == null ? null : key.GetValue("UpdatePublisherSha256") as string;
        }
        if (String.IsNullOrWhiteSpace(ownerSid) || !File.Exists(node) || !File.Exists(windowsRuntime) || !File.Exists(cli))
            throw new InvalidOperationException("WID service files or owner configuration are missing.");
        stopping.Reset();
        watchdog = new Thread(KeepWorkerRunning) { IsBackground = true, Name = "WID service worker" };
        watchdog.Start();
        updates = new Timer(new WindowsReleaseUpdater(publisher).Check, stopping, TimeSpan.FromMinutes(3), TimeSpan.FromHours(4));
    }

    protected override void OnStop()
    {
        RequestAdditionalTime(25000);
        StopWorker();
    }

    protected override void OnShutdown()
    {
        StopWorker();
    }

    private void StopWorker()
    {
        stopping.Set();
        if (updates != null) updates.Dispose();
        if (watchdog != null && !watchdog.Join(22000))
            throw new System.TimeoutException("WID did not stop its worker in time.");
    }

    private void KeepWorkerRunning()
    {
        Process worker = null;
        try
        {
            while (!stopping.WaitOne(0))
            {
                if (worker == null || worker.HasExited)
                {
                    if (worker != null) worker.Dispose();
                    worker = StartOwnerCommand("service-run");
                }
                stopping.WaitOne(TimeSpan.FromSeconds(5));
            }
        }
        finally
        {
            if (worker != null)
            {
                if (!worker.HasExited)
                {
                    using (Process shutdown = StartOwnerCommand("service-stop"))
                        if (shutdown != null) shutdown.WaitForExit(15000);
                    if (!worker.WaitForExit(3000))
                    {
                        worker.Kill();
                        worker.WaitForExit(2000);
                    }
                }
                worker.Dispose();
            }
        }
    }

    private Process StartOwnerCommand(string command)
    {
        return WindowsSessionProcess.Start(ownerSid, node, cli, command);
    }
}
