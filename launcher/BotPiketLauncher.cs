using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

[assembly: AssemblyTitle("Bot Piket ICONNET Launcher")]
[assembly: AssemblyDescription("Launcher Bot Otomasi Tiket Piket ICONNET")]
[assembly: AssemblyCompany("ICONNET Balinusra")]
[assembly: AssemblyProduct("Bot Piket ICONNET")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

namespace BotPiketLauncher
{
    internal static class Program
    {
        private const string RepoOwner = "Sansv25";
        private const string RepoName = "Auto-ticketing";
        private const string Branch = "main";
        private const int RestartExitCode = 42;

        private static readonly string[] BootstrapFiles =
        {
            "runner.mjs",
            "neon-client.mjs",
            "profiles.mjs",
            "updater.mjs",
            "package.json",
            "package-lock.json",
            "PETUNJUK_PENGGUNAAN.txt",
        };

        private static readonly string[] CoreRequiredFiles =
        {
            "runner.mjs",
            "neon-client.mjs",
            "profiles.mjs",
            "updater.mjs",
            "package.json",
        };

        [STAThread]
        private static int Main(string[] args)
        {
            try { Console.OutputEncoding = Encoding.UTF8; } catch { }
            try { Console.InputEncoding = Encoding.UTF8; } catch { }
            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12 | (SecurityProtocolType)3072;

            string appDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
            Directory.SetCurrentDirectory(appDir);

            string exeName = Path.GetFileNameWithoutExtension(
                Assembly.GetExecutingAssembly().Location
            ).ToLowerInvariant();

            bool forceLoginMode = exeName.Contains("login") || HasFlag(args, "--login");
            string cliProfile = ExtractProfileArg(args);

            try
            {
                if (forceLoginMode)
                {
                    return RunLoginWorkflow(appDir);
                }

                return RunBotWorkflow(appDir, cliProfile);
            }
            catch (Exception ex)
            {
                Console.ForegroundColor = ConsoleColor.Red;
                Console.WriteLine();
                Console.WriteLine("[ERROR FATAL] " + ex.Message);
                Console.ResetColor();
                PauseExit();
                return 1;
            }
        }

        private static int RunLoginWorkflow(string appDir)
        {
            SafeSetTitle("Login Akun Instagram - Bot Piket ICONNET");
            Console.ForegroundColor = ConsoleColor.Yellow;
            SafeClear();
            Console.WriteLine("========================================================");
            Console.WriteLine("  LOGIN AKUN INSTAGRAM (SUPPORT MULTI-AKUN) - ICONNET");
            Console.WriteLine("========================================================");
            Console.ResetColor();
            Console.WriteLine();

            string chromeExe = FindChromeExecutable();
            if (string.IsNullOrEmpty(chromeExe))
            {
                Console.ForegroundColor = ConsoleColor.Red;
                Console.WriteLine("[ERROR] Google Chrome tidak ditemukan di komputer ini!");
                Console.WriteLine("Silakan instal Google Chrome terlebih dahulu lalu jalankan ulang.");
                Console.ResetColor();
                PauseExit();
                return 1;
            }

            string selectedProfile = "default";
            string selectedDisplay = "Profil Utama";
            string profileDir = Path.Combine(appDir, ".chrome_profile");

            EnsureCoreScripts(appDir);
            string nodeExe = EnsureNodeRuntime(appDir, allowDownload: true);
            string profilesScript = Path.Combine(appDir, "profiles.mjs");

            if (!string.IsNullOrEmpty(nodeExe) && File.Exists(profilesScript))
            {
                string envFile = Path.Combine(
                    Path.GetTempPath(),
                    "ig_login_sel_" + Guid.NewGuid().ToString("N") + ".cmd"
                );
                try
                {
                    int selCode = RunProcess(
                        nodeExe,
                        "\"profiles.mjs\" select-login --out=\"" + envFile + "\"",
                        appDir,
                        Path.GetDirectoryName(nodeExe)
                    );
                    if (selCode != 0)
                    {
                        PauseExit();
                        return selCode;
                    }

                    var vars = ParseBatchEnvFile(envFile);
                    if (vars.ContainsKey("SELECTED_PROFILE") && !string.IsNullOrWhiteSpace(vars["SELECTED_PROFILE"]))
                        selectedProfile = vars["SELECTED_PROFILE"];
                    if (vars.ContainsKey("SELECTED_DISPLAY") && !string.IsNullOrWhiteSpace(vars["SELECTED_DISPLAY"]))
                        selectedDisplay = vars["SELECTED_DISPLAY"];
                    if (vars.ContainsKey("PROFILE_DIR") && !string.IsNullOrWhiteSpace(vars["PROFILE_DIR"]))
                        profileDir = vars["PROFILE_DIR"];
                }
                finally
                {
                    SafeDelete(envFile);
                }
            }
            else
            {
                Console.WriteLine("[1] Profil Utama (.chrome_profile)");
                Console.WriteLine("[2] Tambah / Buka Profil Akun Lain (.chrome_profiles)");
                Console.WriteLine();
                Console.Write("Pilih nomor [Enter=1]: ");
                string choice = (Console.ReadLine() ?? "").Trim();
                if (choice == "2")
                {
                    Console.Write("Masukkan nama singkat akun (contoh: akun2): ");
                    string slot = (Console.ReadLine() ?? "").Trim();
                    slot = Regex.Replace(slot, @"[^a-zA-Z0-9._-]+", "_").Trim('.', '_', '-');
                    if (string.IsNullOrWhiteSpace(slot))
                    {
                        Console.WriteLine("[ERROR] Nama profil tidak boleh kosong.");
                        PauseExit();
                        return 1;
                    }
                    selectedProfile = slot;
                    selectedDisplay = slot;
                    profileDir = Path.Combine(appDir, ".chrome_profiles", slot);
                }
            }

            Directory.CreateDirectory(profileDir);

            Console.WriteLine();
            Console.WriteLine("Profil dipilih     : " + selectedDisplay + " (" + selectedProfile + ")");
            Console.WriteLine("Membuka Chrome dari: " + chromeExe);
            Console.WriteLine("Sesi disimpan di   : " + profileDir);
            Console.WriteLine();
            Console.ForegroundColor = ConsoleColor.Cyan;
            Console.WriteLine("Silakan login akun Instagram di jendela Chrome yang terbuka.");
            Console.WriteLine("Setelah berhasil masuk ke Beranda / DM, TUTUP jendela Chrome tersebut.");
            Console.ResetColor();
            Console.WriteLine();

            var psi = new ProcessStartInfo
            {
                FileName = chromeExe,
                Arguments = "--user-data-dir=\"" + profileDir + "\" --no-first-run --no-default-browser-check --new-window \"https://www.instagram.com/accounts/login/\"",
                WorkingDirectory = appDir,
                UseShellExecute = false
            };

            using (var proc = Process.Start(psi))
            {
                if (proc != null) proc.WaitForExit();
            }

            Console.WriteLine();
            Console.ForegroundColor = ConsoleColor.Green;
            Console.WriteLine("========================================================");
            Console.WriteLine("Selesai! Sesi Instagram untuk \"" + selectedDisplay + "\" tersimpan.");
            Console.WriteLine("Sekarang Anda bisa menjalankan BotPiketICONNET.exe.");
            Console.WriteLine("========================================================");
            Console.ResetColor();
            PauseExit();
            return 0;
        }

        private static int RunBotWorkflow(string appDir, string initialProfile)
        {
            SafeSetTitle("Bot Piket ICONNET Launcher");
            Console.ForegroundColor = ConsoleColor.Cyan;
            SafeClear();
            Console.WriteLine("========================================================");
            Console.WriteLine("          BOT OTOMASI TIKET PIKET ICONNET");
            Console.WriteLine("========================================================");
            Console.ResetColor();
            Console.WriteLine();

            EnsureCoreScripts(appDir);

            string nodeExe = EnsureNodeRuntime(appDir, allowDownload: true);
            if (string.IsNullOrEmpty(nodeExe))
            {
                Console.ForegroundColor = ConsoleColor.Red;
                Console.WriteLine("[ERROR] Runtime Node.js tidak tersedia dan gagal diunduh.");
                Console.ResetColor();
                PauseExit();
                return 1;
            }

            string nodeDir = Path.GetDirectoryName(nodeExe) ?? appDir;
            EnsureNpmDependencies(appDir, nodeDir);

            // Jika belum ada profil Chrome sama sekali, tawarkan login IG terlebih dahulu
            bool hasDefaultProfile = Directory.Exists(Path.Combine(appDir, ".chrome_profile"));
            bool hasExtraProfiles = Directory.Exists(Path.Combine(appDir, ".chrome_profiles"))
                && Directory.GetDirectories(Path.Combine(appDir, ".chrome_profiles")).Length > 0;
            if (!hasDefaultProfile && !hasExtraProfiles && string.IsNullOrWhiteSpace(initialProfile))
            {
                Console.ForegroundColor = ConsoleColor.Yellow;
                Console.WriteLine("[INFO] Belum ditemukan profil login Instagram di folder ini.");
                Console.ResetColor();
                Console.Write("Apakah Anda ingin login akun Instagram sekarang sebelum menjalankan bot? [Y/n]: ");
                string ans = (Console.ReadLine() ?? "").Trim().ToLowerInvariant();
                if (ans == "" || ans == "y" || ans == "ya")
                {
                    int loginRes = RunLoginWorkflow(appDir);
                    if (loginRes != 0) return loginRes;
                    SafeClear();
                }
            }

            string botProfile = string.IsNullOrWhiteSpace(initialProfile) ? "" : initialProfile;
            string botDisplay = "Utama";

            string profilesScript = Path.Combine(appDir, "profiles.mjs");
            if (File.Exists(profilesScript))
            {
                string envFile = Path.Combine(
                    Path.GetTempPath(),
                    "bot_sel_" + Guid.NewGuid().ToString("N") + ".cmd"
                );
                try
                {
                    string selectorArgs = string.IsNullOrWhiteSpace(botProfile)
                        ? "\"profiles.mjs\" select-bot --out=\"" + envFile + "\""
                        : "\"profiles.mjs\" select-bot --current=\"" + botProfile + "\" --out=\"" + envFile + "\"";

                    int selCode = RunProcess(nodeExe, selectorArgs, appDir, nodeDir);
                    if (selCode != 0)
                    {
                        PauseExit();
                        return selCode;
                    }

                    var vars = ParseBatchEnvFile(envFile);
                    if (vars.ContainsKey("BOT_PROFILE") && !string.IsNullOrWhiteSpace(vars["BOT_PROFILE"]))
                        botProfile = vars["BOT_PROFILE"];
                    if (vars.ContainsKey("BOT_DISPLAY") && !string.IsNullOrWhiteSpace(vars["BOT_DISPLAY"]))
                        botDisplay = vars["BOT_DISPLAY"];
                }
                finally
                {
                    SafeDelete(envFile);
                }
            }

            if (string.IsNullOrWhiteSpace(botProfile))
                botProfile = "default";

            while (true)
            {
                SafeSetTitle("Bot Piket ICONNET - [" + botDisplay + "]");
                Console.WriteLine();
                Console.WriteLine("[PROFIL AKTIF] " + botDisplay + " (slot: " + botProfile + ")");
                Console.WriteLine("Memeriksa pembaruan bot otomatis...");

                string updaterScript = Path.Combine(appDir, "updater.mjs");
                if (File.Exists(updaterScript))
                {
                    RunProcess(nodeExe, "\"updater.mjs\"", appDir, nodeDir);
                    EnsureNpmDependencies(appDir, nodeDir);
                }

                Console.WriteLine();
                Console.WriteLine("Menjalankan bot runner...");
                var extraEnv = new Dictionary<string, string>
                {
                    { "BOT_LAUNCHER", "bat" }
                };

                int exitCode = RunProcess(
                    nodeExe,
                    "\"runner.mjs\" --profile=\"" + botProfile + "\"",
                    appDir,
                    nodeDir,
                    extraEnv
                );

                if (exitCode == RestartExitCode)
                {
                    Console.WriteLine();
                    Console.ForegroundColor = ConsoleColor.Green;
                    Console.WriteLine("========================================================");
                    Console.WriteLine("[UPDATE] Memuat ulang bot [" + botDisplay + "] dengan versi terbaru...");
                    Console.WriteLine("========================================================");
                    Console.ResetColor();
                    System.Threading.Thread.Sleep(2000);
                    SafeClear();
                    continue;
                }

                Console.WriteLine();
                Console.WriteLine("Bot berhenti (kode keluar: " + exitCode + ").");
                PauseExit();
                return exitCode;
            }
        }

        private static void EnsureCoreScripts(string appDir)
        {
            bool missingAny = false;
            foreach (string f in CoreRequiredFiles)
            {
                if (!File.Exists(Path.Combine(appDir, f)))
                {
                    missingAny = true;
                    break;
                }
            }

            if (!missingAny) return;

            Console.WriteLine("[SETUP] Mengunduh file skrip bot dari GitHub (" + RepoOwner + "/" + RepoName + ")...");
            using (var wc = new WebClient())
            {
                wc.Headers.Add("User-Agent", "BotPiketICONNET-Launcher/1.0");
                foreach (string rel in BootstrapFiles)
                {
                    string target = Path.Combine(appDir, rel);
                    if (File.Exists(target)) continue;

                    string url = "https://raw.githubusercontent.com/" + RepoOwner + "/" + RepoName + "/" + Branch + "/" + rel;
                    try
                    {
                        Console.Write("  -> " + rel + " ... ");
                        wc.DownloadFile(url, target + ".tmp");
                        if (File.Exists(target)) File.Delete(target);
                        File.Move(target + ".tmp", target);
                        Console.WriteLine("OK");
                    }
                    catch (Exception ex)
                    {
                        SafeDelete(target + ".tmp");
                        Console.WriteLine("GAGAL (" + ex.Message + ")");
                    }
                }
            }
            Console.WriteLine();
        }

        private static string EnsureNodeRuntime(string appDir, bool allowDownload)
        {
            // 1. Prioritaskan runtime portable di sebelah .exe
            string portableDir = Path.Combine(appDir, ".node_runtime");
            string portableNode = Path.Combine(portableDir, "node.exe");
            if (File.Exists(portableNode))
            {
                return portableNode;
            }

            // 2. Cek Node.js terpasang di sistem
            string systemNode = FindSystemNodeExecutable();
            if (!string.IsNullOrEmpty(systemNode))
            {
                return systemNode;
            }

            if (!allowDownload) return null;

            Console.ForegroundColor = ConsoleColor.Yellow;
            Console.WriteLine("[SETUP] Node.js belum ditemukan. Mengunduh runtime Node.js LTS portable...");
            Console.WriteLine("        (Tidak memerlukan hak Administrator / UAC)");
            Console.ResetColor();

            try
            {
                string procArch = (Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE") ?? "").ToUpperInvariant();
                string arch = Environment.Is64BitOperatingSystem ? "win-x64" : "win-x86";
                if (procArch == "ARM64")
                    arch = "win-arm64";

                string versionTag = ResolveLatestLtsVersion();
                string zipName = "node-" + versionTag + "-" + arch + ".zip";
                string downloadUrl = "https://nodejs.org/dist/" + versionTag + "/" + zipName;
                string tempZip = Path.Combine(Path.GetTempPath(), zipName);
                string tempExtract = Path.Combine(appDir, ".node_runtime_tmp");

                Console.WriteLine("        Mengunduh " + zipName + "...");
                using (var wc = new WebClient())
                {
                    wc.Headers.Add("User-Agent", "BotPiketICONNET-Launcher/1.0");
                    wc.DownloadFile(downloadUrl, tempZip);
                }

                if (Directory.Exists(tempExtract))
                    Directory.Delete(tempExtract, true);

                Console.WriteLine("        Mengekstrak runtime Node.js ke .node_runtime...");
                ZipFile.ExtractToDirectory(tempZip, tempExtract);
                SafeDelete(tempZip);

                string extractedRoot = tempExtract;
                string[] subDirs = Directory.GetDirectories(tempExtract);
                if (subDirs.Length == 1 && File.Exists(Path.Combine(subDirs[0], "node.exe")))
                    extractedRoot = subDirs[0];

                if (Directory.Exists(portableDir))
                    Directory.Delete(portableDir, true);

                if (extractedRoot != tempExtract)
                {
                    Directory.Move(extractedRoot, portableDir);
                    Directory.Delete(tempExtract, true);
                }
                else
                {
                    Directory.Move(tempExtract, portableDir);
                }

                if (File.Exists(portableNode))
                {
                    Console.ForegroundColor = ConsoleColor.Green;
                    Console.WriteLine("[SETUP] Runtime Node.js " + versionTag + " siap digunakan!");
                    Console.ResetColor();
                    Console.WriteLine();
                    return portableNode;
                }
            }
            catch (Exception ex)
            {
                Console.ForegroundColor = ConsoleColor.Red;
                Console.WriteLine("[SETUP] Gagal mengunduh Node.js portable: " + ex.Message);
                Console.ResetColor();
            }

            return null;
        }

        private static string ResolveLatestLtsVersion()
        {
            try
            {
                using (var wc = new WebClient())
                {
                    wc.Headers.Add("User-Agent", "BotPiketICONNET-Launcher/1.0");
                    string json = wc.DownloadString("https://nodejs.org/dist/index.json");
                    var matches = Regex.Matches(json, "\"version\"\\s*:\\s*\"(v\\d+\\.\\d+\\.\\d+)\"[^}]*?\"lts\"\\s*:\\s*\"[^\"]+\"");
                    if (matches.Count > 0)
                        return matches[0].Groups[1].Value;
                }
            }
            catch { }
            return "v22.14.0";
        }

        private static void EnsureNpmDependencies(string appDir, string nodeDir)
        {
            bool hasSupabase = Directory.Exists(Path.Combine(appDir, "node_modules", "@supabase", "supabase-js"));
            bool hasNeon = Directory.Exists(Path.Combine(appDir, "node_modules", "@neon", "postgrest-js"));
            bool hasPuppeteer = Directory.Exists(Path.Combine(appDir, "node_modules", "puppeteer-core"));

            if (hasSupabase && hasNeon && hasPuppeteer) return;

            string npmCmd = Path.Combine(nodeDir, "npm.cmd");
            if (!File.Exists(npmCmd)) npmCmd = "npm.cmd";

            Console.WriteLine("[SETUP] Mengunduh dependensi bot (Neon, Supabase, Puppeteer Core)...");
            RunProcess("cmd.exe", "/c \"" + npmCmd + "\" install --omit=dev", appDir, nodeDir);
            Console.WriteLine();
        }

        private static string FindSystemNodeExecutable()
        {
            string[] candidates =
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "nodejs", "node.exe"),
            };

            foreach (string c in candidates)
            {
                if (!string.IsNullOrEmpty(c) && File.Exists(c) && IsNodeVersionSupported(c, 20))
                    return c;
            }

            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = "where.exe",
                    Arguments = "node.exe",
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    CreateNoWindow = true
                };
                using (var p = Process.Start(psi))
                {
                    if (p != null)
                    {
                        string output = p.StandardOutput.ReadToEnd();
                        p.WaitForExit(3000);
                        foreach (string line in output.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries))
                        {
                            string pth = line.Trim();
                            if (File.Exists(pth) && IsNodeVersionSupported(pth, 20))
                                return pth;
                        }
                    }
                }
            }
            catch { }

            return null;
        }

        private static bool IsNodeVersionSupported(string nodeExePath, int minMajor)
        {
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = nodeExePath,
                    Arguments = "-v",
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    CreateNoWindow = true
                };
                using (var p = Process.Start(psi))
                {
                    if (p == null) return false;
                    string ver = (p.StandardOutput.ReadToEnd() ?? "").Trim();
                    p.WaitForExit(3000);
                    var m = Regex.Match(ver, @"v?(\d+)\.");
                    if (m.Success)
                    {
                        int major;
                        if (int.TryParse(m.Groups[1].Value, out major))
                            return major >= minMajor;
                    }
                }
            }
            catch { }
            return false;
        }

        private static string FindChromeExecutable()
        {
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string progFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string progFilesX86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);

            string[] paths =
            {
                @"C:\Program Files\Google\Chrome\Application\chrome.exe",
                @"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
                Path.Combine(localApp, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(progFiles, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(progFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
            };

            foreach (string p in paths)
            {
                if (!string.IsNullOrEmpty(p) && File.Exists(p))
                    return p;
            }
            return null;
        }

        private static int RunProcess(
            string fileName,
            string arguments,
            string workingDir,
            string prependPathDir,
            Dictionary<string, string> extraEnv = null)
        {
            var psi = new ProcessStartInfo
            {
                FileName = fileName,
                Arguments = arguments,
                WorkingDirectory = workingDir,
                UseShellExecute = false
            };

            if (!string.IsNullOrWhiteSpace(prependPathDir))
            {
                string oldPath = Environment.GetEnvironmentVariable("PATH") ?? "";
                psi.EnvironmentVariables["PATH"] = prependPathDir + ";" + oldPath;
            }

            if (extraEnv != null)
            {
                foreach (var kv in extraEnv)
                {
                    psi.EnvironmentVariables[kv.Key] = kv.Value;
                }
            }

            using (var proc = Process.Start(psi))
            {
                if (proc == null) return 1;
                proc.WaitForExit();
                return proc.ExitCode;
            }
        }

        private static Dictionary<string, string> ParseBatchEnvFile(string path)
        {
            var dict = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (!File.Exists(path)) return dict;

            foreach (string raw in File.ReadAllLines(path, Encoding.UTF8))
            {
                string line = raw.Trim();
                if (!line.StartsWith("set ", StringComparison.OrdinalIgnoreCase)) continue;
                string body = line.Substring(4).Trim();
                if (body.StartsWith("\"") && body.EndsWith("\"") && body.Length >= 2)
                    body = body.Substring(1, body.Length - 2);
                int eq = body.IndexOf('=');
                if (eq > 0)
                {
                    string key = body.Substring(0, eq).Trim();
                    string val = body.Substring(eq + 1).Trim();
                    dict[key] = val;
                }
            }
            return dict;
        }

        private static bool HasFlag(string[] args, string flag)
        {
            foreach (string a in args)
            {
                if (string.Equals(a, flag, StringComparison.OrdinalIgnoreCase))
                    return true;
            }
            return false;
        }

        private static string ExtractProfileArg(string[] args)
        {
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i] ?? "";
                if (a.StartsWith("--profile=", StringComparison.OrdinalIgnoreCase))
                    return a.Substring("--profile=".Length).Trim();
                if (string.Equals(a, "--profile", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                    return (args[i + 1] ?? "").Trim();
            }
            return "";
        }

        private static void SafeClear()
        {
            try
            {
                if (!Console.IsOutputRedirected) Console.Clear();
            }
            catch { }
        }

        private static void SafeSetTitle(string title)
        {
            try
            {
                Console.Title = title;
            }
            catch { }
        }

        private static void SafeDelete(string path)
        {
            try
            {
                if (File.Exists(path)) File.Delete(path);
            }
            catch { }
        }

        private static void PauseExit()
        {
            Console.WriteLine();
            Console.Write("Tekan Enter untuk menutup jendela...");
            try { Console.ReadLine(); } catch { }
        }
    }
}
