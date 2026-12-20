// SPDX-License-Identifier: MPL-2.0
using System;
using System.Diagnostics;
using System.IO;
using System.Text;

// Windows CreateProcess needs a native ssh.exe, not a shell script. Pass the
// original quoting through to OpenSSH in configuration-only mode.
class OfflineSsh {
    static string Env(string key) { return Environment.GetEnvironmentVariable(key); }
    static int Main() {
        string line = Environment.CommandLine;
        int start = line.IndexOf(" -T ", StringComparison.Ordinal);
        if (start < 0) return 2;
        bool preferred = !File.Exists("preferred");
        var inspect = new ProcessStartInfo(Env("SSH_BIN"), "-G" + line.Substring(start)) {
            UseShellExecute = false, RedirectStandardOutput = true, StandardOutputEncoding = Encoding.UTF8
        };
        using (var ssh = Process.Start(inspect)) {
            File.WriteAllText(preferred ? "preferred" : "original", ssh.StandardOutput.ReadToEnd());
            ssh.WaitForExit();
            if (ssh.ExitCode != 0) return ssh.ExitCode;
        }
        if (preferred) {
            Console.Error.WriteLine("ssh: connect to host 100.64.0.7 port 2222: Connection refused");
            return 255;
        }
        var relay = new ProcessStartInfo(Env("BUN_BIN"), "\"" + Env("CLI") + "\" relay --state-dir \"" + Env("SERVER_DIR") + "\"") {
            UseShellExecute = false
        };
        using (var child = Process.Start(relay)) {
            child.WaitForExit();
            return child.ExitCode;
        }
    }
}
