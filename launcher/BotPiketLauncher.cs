using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

[assembly: AssemblyTitle("Bot Piket ICONNET")]
[assembly: AssemblyDescription("Aplikasi Desktop Multi-Bot Otomasi Tiket Piket ICONNET")]
[assembly: AssemblyCompany("ICONNET Balinusra")]
[assembly: AssemblyProduct("Bot Piket ICONNET")]
[assembly: AssemblyVersion("2.1.0.0")]
[assembly: AssemblyFileVersion("2.1.0.0")]

namespace BotPiketLauncher
{
    internal sealed class ProfileItem
    {
        public string Name { get; set; }
        public string DisplayName { get; set; }
        public string Dir { get; set; }
        public bool Exists { get; set; }
        public string IgUsername { get; set; }
        public string IgUserId { get; set; }
        public bool IsLocked { get; set; }

        public string ComboLabel
        {
            get
            {
                string igPart = !string.IsNullOrEmpty(IgUsername)
                    ? " (@" + IgUsername + ")"
                    : (!string.IsNullOrEmpty(IgUserId)
                        ? " (IG-" + IgUserId.Substring(Math.Max(0, IgUserId.Length - 4)) + ")"
                        : (Exists ? "" : " [Belum login IG]"));
                return DisplayName + igPart + (IsLocked ? " [AKTIF]" : "");
            }
        }

        public string TitleDisplay
        {
            get
            {
                if (Name == "default")
                    return !string.IsNullOrEmpty(IgUsername) ? "@" + IgUsername + " (Utama)" : "Profil Utama";
                return !string.IsNullOrEmpty(IgUsername) ? "@" + IgUsername + " (" + Name + ")" : Name;
            }
        }
    }

    internal sealed class LogEntry
    {
        public string Timestamp { get; set; }
        public string WorkerTag { get; set; }
        public string Text { get; set; }
        public Color Color { get; set; }
    }

    internal enum WorkerState
    {
        Idle,
        Starting,
        Online,
        Busy,
        Stopping,
        Error,
        ExternalLock
    }

    internal sealed class WorkerInstance
    {
        public ProfileItem Profile { get; set; }
        public WorkerState State { get; set; }
        public string BadgeText { get; set; }
        public string LiveStatus { get; set; }
        public string IgLabel { get; set; }
        public Process ActiveProcess { get; set; }
        public volatile bool StopRequested;
        public readonly List<LogEntry> Logs = new List<LogEntry>();

        // UI Card references
        public Panel CardPanel;
        public Label LblTitle;
        public Label LblBadge;
        public Label LblStatus;
        public Button BtnToggle;
    }

    internal static class Theme
    {
        public static readonly Color BgWindow = Color.FromArgb(15, 23, 42);       // #0F172A
        public static readonly Color BgCard = Color.FromArgb(30, 41, 59);         // #1E293B
        public static readonly Color BgCardSelected = Color.FromArgb(30, 58, 95); // Highlighted card
        public static readonly Color BgSubCard = Color.FromArgb(22, 32, 50);      // #162032
        public static readonly Color BgLog = Color.FromArgb(10, 15, 28);          // #0A0F1C
        public static readonly Color BgInput = Color.FromArgb(15, 23, 42);
        public static readonly Color Border = Color.FromArgb(51, 65, 85);         // #334155
        public static readonly Color TextPrimary = Color.FromArgb(241, 245, 249); // #F1F5F9
        public static readonly Color TextMuted = Color.FromArgb(148, 163, 184);   // #94A3B8
        public static readonly Color Emerald = Color.FromArgb(16, 185, 129);      // #10B981
        public static readonly Color Blue = Color.FromArgb(37, 99, 235);          // #2563EB
        public static readonly Color Rose = Color.FromArgb(225, 29, 72);          // #E11D48
        public static readonly Color Amber = Color.FromArgb(245, 158, 11);        // #F59E0B
        public static readonly Color SlateBtn = Color.FromArgb(51, 65, 85);       // #334155
    }

    internal static class BotRuntime
    {
        public const string RepoOwner = "Sansv25";
        public const string RepoName = "Auto-ticketing";
        public const string Branch = "main";
        public const string WebTicketingUrl = "https://absen-icnt.madesanjaya255.workers.dev/ticketing";
        public const int RestartExitCode = 42;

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

        public static void EnsureCoreScripts(string appDir, Action<string> log)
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

            log("[SETUP] Mengunduh skrip bot dari GitHub (" + RepoOwner + "/" + RepoName + ")...");
            using (var wc = new WebClient())
            {
                wc.Headers.Add("User-Agent", "BotPiketICONNET-GUI/2.1");
                foreach (string rel in BootstrapFiles)
                {
                    string target = Path.Combine(appDir, rel);
                    if (File.Exists(target)) continue;
                    string url = "https://raw.githubusercontent.com/" + RepoOwner + "/" + RepoName + "/" + Branch + "/" + rel;
                    try
                    {
                        wc.DownloadFile(url, target + ".tmp");
                        if (File.Exists(target)) File.Delete(target);
                        File.Move(target + ".tmp", target);
                        log("  -> Unduh " + rel + " OK");
                    }
                    catch (Exception ex)
                    {
                        SafeDelete(target + ".tmp");
                        log("  ⚠️ Gagal unduh " + rel + ": " + ex.Message);
                    }
                }
            }
        }

        public static string EnsureNodeRuntime(string appDir, bool allowDownload, Action<string> log)
        {
            string portableDir = Path.Combine(appDir, ".node_runtime");
            string portableNode = Path.Combine(portableDir, "node.exe");
            if (File.Exists(portableNode))
                return portableNode;

            string sysNode = FindSystemNodeExecutable();
            if (!string.IsNullOrEmpty(sysNode))
                return sysNode;

            if (!allowDownload) return null;

            log("[SETUP] Node.js belum ditemukan. Mengunduh runtime Node.js LTS portable (tanpa Admin)...");
            try
            {
                string procArch = (Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE") ?? "").ToUpperInvariant();
                string arch = Environment.Is64BitOperatingSystem ? "win-x64" : "win-x86";
                if (procArch == "ARM64") arch = "win-arm64";

                string versionTag = ResolveLatestLtsVersion();
                string zipName = "node-" + versionTag + "-" + arch + ".zip";
                string downloadUrl = "https://nodejs.org/dist/" + versionTag + "/" + zipName;
                string tempZip = Path.Combine(Path.GetTempPath(), zipName);
                string tempExtract = Path.Combine(appDir, ".node_runtime_tmp");

                log("  -> Mengunduh " + zipName + "...");
                using (var wc = new WebClient())
                {
                    wc.Headers.Add("User-Agent", "BotPiketICONNET-GUI/2.1");
                    wc.DownloadFile(downloadUrl, tempZip);
                }

                if (Directory.Exists(tempExtract))
                    Directory.Delete(tempExtract, true);

                log("  -> Mengekstrak ke .node_runtime...");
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
                    log("✓ Runtime Node.js " + versionTag + " siap digunakan.");
                    return portableNode;
                }
            }
            catch (Exception ex)
            {
                log("❌ Gagal mengunduh Node.js portable: " + ex.Message);
            }
            return null;
        }

        public static void EnsureNpmDependencies(string appDir, string nodeDir, Action<string> log)
        {
            bool hasSupabase = Directory.Exists(Path.Combine(appDir, "node_modules", "@supabase", "supabase-js"));
            bool hasNeon = Directory.Exists(Path.Combine(appDir, "node_modules", "@neon", "postgrest-js"));
            bool hasPuppeteer = Directory.Exists(Path.Combine(appDir, "node_modules", "puppeteer-core"));
            if (hasSupabase && hasNeon && hasPuppeteer) return;

            string npmCmd = Path.Combine(nodeDir, "npm.cmd");
            if (!File.Exists(npmCmd)) npmCmd = "npm.cmd";

            log("[SETUP] Mengunduh dependensi bot (Neon, Supabase, Puppeteer Core)...");
            RunHiddenCapture("cmd.exe", "/c \"" + npmCmd + "\" install --omit=dev", appDir, nodeDir, log);
        }

        public static int RunHiddenCapture(
            string fileName,
            string arguments,
            string workingDir,
            string prependPathDir,
            Action<string> onLine)
        {
            var psi = new ProcessStartInfo
            {
                FileName = fileName,
                Arguments = arguments,
                WorkingDirectory = workingDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };

            if (!string.IsNullOrWhiteSpace(prependPathDir))
            {
                string oldPath = Environment.GetEnvironmentVariable("PATH") ?? "";
                psi.EnvironmentVariables["PATH"] = prependPathDir + ";" + oldPath;
            }

            using (var p = Process.Start(psi))
            {
                if (p == null) return 1;
                p.OutputDataReceived += (s, e) => { if (e.Data != null && onLine != null) onLine(e.Data); };
                p.ErrorDataReceived += (s, e) => { if (e.Data != null && onLine != null) onLine(e.Data); };
                p.BeginOutputReadLine();
                p.BeginErrorReadLine();
                p.WaitForExit();
                return p.ExitCode;
            }
        }

        public static List<ProfileItem> LoadProfiles(string appDir, string nodeExe)
        {
            string profilesScript = Path.Combine(appDir, "profiles.mjs");
            if (!string.IsNullOrEmpty(nodeExe) && File.Exists(profilesScript))
            {
                try
                {
                    var psi = new ProcessStartInfo
                    {
                        FileName = nodeExe,
                        Arguments = "\"profiles.mjs\" list",
                        WorkingDirectory = appDir,
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        RedirectStandardOutput = true,
                        StandardOutputEncoding = Encoding.UTF8
                    };
                    using (var p = Process.Start(psi))
                    {
                        if (p != null)
                        {
                            string json = p.StandardOutput.ReadToEnd();
                            p.WaitForExit(5000);
                            var parsed = ParseProfilesJson(json);
                            if (parsed.Count > 0) return parsed;
                        }
                    }
                }
                catch { }
            }

            var list = new List<ProfileItem>();
            string defDir = Path.Combine(appDir, ".chrome_profile");
            list.Add(new ProfileItem
            {
                Name = "default",
                DisplayName = "Profil Utama",
                Dir = defDir,
                Exists = Directory.Exists(defDir),
                IgUsername = ReadIgUsernameFromDir(defDir)
            });

            string extraBase = Path.Combine(appDir, ".chrome_profiles");
            if (Directory.Exists(extraBase))
            {
                foreach (string d in Directory.GetDirectories(extraBase))
                {
                    string folderName = Path.GetFileName(d);
                    if (string.IsNullOrEmpty(folderName) || folderName.StartsWith(".")) continue;
                    list.Add(new ProfileItem
                    {
                        Name = folderName,
                        DisplayName = folderName,
                        Dir = d,
                        Exists = true,
                        IgUsername = ReadIgUsernameFromDir(d)
                    });
                }
            }
            return list;
        }

        private static List<ProfileItem> ParseProfilesJson(string json)
        {
            var list = new List<ProfileItem>();
            if (string.IsNullOrWhiteSpace(json)) return list;

            var objMatches = Regex.Matches(json, @"\{\s*""name""\s*:\s*""([^""]*)""[\s\S]*?(?=\n\s*\}\s*,|\n\s*\}\s*\])");
            foreach (Match m in objMatches)
            {
                string block = m.Value;
                var item = new ProfileItem
                {
                    Name = m.Groups[1].Value,
                    DisplayName = ExtractJsonString(block, "displayName") ?? m.Groups[1].Value,
                    Dir = UnescapeJsonPath(ExtractJsonString(block, "dir") ?? ""),
                    Exists = ExtractJsonBool(block, "exists"),
                    IgUsername = ExtractJsonString(block, "ig_username"),
                    IgUserId = ExtractJsonString(block, "ig_user_id"),
                    IsLocked = ExtractJsonBool(block, "locked")
                };
                list.Add(item);
            }
            return list;
        }

        private static string ExtractJsonString(string text, string key)
        {
            var m = Regex.Match(text, "\"" + Regex.Escape(key) + "\"\\s*:\\s*\"((?:\\\\.|[^\"\\\\])*)\"");
            if (!m.Success) return null;
            return m.Groups[1].Value.Replace("\\\\", "\\").Replace("\\\"", "\"");
        }

        private static bool ExtractJsonBool(string text, string key)
        {
            var m = Regex.Match(text, "\"" + Regex.Escape(key) + "\"\\s*:\\s*(true|false)");
            return m.Success && m.Groups[1].Value == "true";
        }

        private static string UnescapeJsonPath(string p)
        {
            return (p ?? "").Replace("\\\\", "\\");
        }

        private static string ReadIgUsernameFromDir(string dir)
        {
            try
            {
                string f = Path.Combine(dir, ".ig_info.json");
                if (!File.Exists(f)) return null;
                string raw = File.ReadAllText(f, Encoding.UTF8);
                return ExtractJsonString(raw, "ig_username");
            }
            catch { return null; }
        }

        public static string ReadSessionEmail(string appDir)
        {
            try
            {
                string f = Path.Combine(appDir, ".session.json");
                if (!File.Exists(f)) return null;
                string raw = File.ReadAllText(f, Encoding.UTF8);
                string provider = ExtractJsonString(raw, "provider");
                if (provider != "neon") return null;
                return ExtractJsonString(raw, "user");
            }
            catch { return null; }
        }

        public static string FindChromeExecutable()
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
                if (!string.IsNullOrEmpty(p) && File.Exists(p)) return p;
            }
            return null;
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
                    int major;
                    if (m.Success && int.TryParse(m.Groups[1].Value, out major))
                        return major >= minMajor;
                }
            }
            catch { }
            return false;
        }

        private static string ResolveLatestLtsVersion()
        {
            try
            {
                using (var wc = new WebClient())
                {
                    wc.Headers.Add("User-Agent", "BotPiketICONNET-GUI/2.1");
                    string json = wc.DownloadString("https://nodejs.org/dist/index.json");
                    var matches = Regex.Matches(json, "\"version\"\\s*:\\s*\"(v\\d+\\.\\d+\\.\\d+)\"[^}]*?\"lts\"\\s*:\\s*\"[^\"]+\"");
                    if (matches.Count > 0)
                        return matches[0].Groups[1].Value;
                }
            }
            catch { }
            return "v22.14.0";
        }

        public static void SafeDelete(string path)
        {
            try { if (File.Exists(path)) File.Delete(path); } catch { }
        }
    }

    internal sealed class WebLoginForm : Form
    {
        private readonly TextBox _txtEmail;
        private readonly TextBox _txtPassword;
        private readonly CheckBox _chkShow;

        public string Email { get { return _txtEmail.Text.Trim(); } }
        public string Password { get { return _txtPassword.Text; } }

        public WebLoginForm(string defaultEmail)
        {
            Text = "Login Akun Web Absensi Piket";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterParent;
            ClientSize = new Size(440, 290);
            BackColor = Theme.BgCard;
            ForeColor = Theme.TextPrimary;
            Font = new Font("Segoe UI", 9.5f);

            var lblTitle = new Label
            {
                Text = "Setup Perangkat: Masuk ke Akun Web Piket",
                Font = new Font("Segoe UI", 11f, FontStyle.Bold),
                ForeColor = Theme.TextPrimary,
                Location = new Point(22, 18),
                AutoSize = true
            };

            var lblSub = new Label
            {
                Text = "Konfigurasi .env & Kunci AI otomatis diunduh dari server Neon.\n(Jika biasa login Google, buat password dulu di Web -> Profil Saya)",
                ForeColor = Theme.TextMuted,
                Font = new Font("Segoe UI", 8.5f),
                Location = new Point(22, 46),
                Size = new Size(396, 36)
            };

            var lblEmail = new Label { Text = "Email Web Absensi:", Location = new Point(22, 92), AutoSize = true };
            _txtEmail = new TextBox
            {
                Location = new Point(22, 114),
                Size = new Size(396, 28),
                BackColor = Theme.BgInput,
                ForeColor = Theme.TextPrimary,
                BorderStyle = BorderStyle.FixedSingle,
                Text = defaultEmail ?? ""
            };

            var lblPass = new Label { Text = "Password Akun:", Location = new Point(22, 150), AutoSize = true };
            _txtPassword = new TextBox
            {
                Location = new Point(22, 172),
                Size = new Size(396, 28),
                BackColor = Theme.BgInput,
                ForeColor = Theme.TextPrimary,
                BorderStyle = BorderStyle.FixedSingle,
                UseSystemPasswordChar = true
            };

            _chkShow = new CheckBox
            {
                Text = "Tampilkan password",
                Location = new Point(22, 206),
                AutoSize = true,
                ForeColor = Theme.TextMuted
            };
            _chkShow.CheckedChanged += (s, e) => { _txtPassword.UseSystemPasswordChar = !_chkShow.Checked; };

            var btnCancel = new Button
            {
                Text = "Batal",
                DialogResult = DialogResult.Cancel,
                Location = new Point(228, 236),
                Size = new Size(88, 34),
                FlatStyle = FlatStyle.Flat,
                BackColor = Theme.SlateBtn,
                ForeColor = Theme.TextPrimary,
                Cursor = Cursors.Hand
            };
            btnCancel.FlatAppearance.BorderSize = 0;

            var btnOk = new Button
            {
                Text = "Login & Lanjut",
                Location = new Point(324, 236),
                Size = new Size(94, 34),
                FlatStyle = FlatStyle.Flat,
                BackColor = Theme.Emerald,
                ForeColor = Color.White,
                Font = new Font("Segoe UI", 9f, FontStyle.Bold),
                Cursor = Cursors.Hand
            };
            btnOk.FlatAppearance.BorderSize = 0;
            btnOk.Click += (s, e) =>
            {
                if (string.IsNullOrWhiteSpace(_txtEmail.Text) || string.IsNullOrEmpty(_txtPassword.Text))
                {
                    MessageBox.Show(this, "Email dan password wajib diisi.", "Validasi", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                DialogResult = DialogResult.OK;
                Close();
            };

            AcceptButton = btnOk;
            CancelButton = btnCancel;
            Controls.AddRange(new Control[] { lblTitle, lblSub, lblEmail, _txtEmail, lblPass, _txtPassword, _chkShow, btnCancel, btnOk });
        }
    }

    internal sealed class IgLoginForm : Form
    {
        private readonly string _appDir;
        private readonly List<ProfileItem> _profiles;
        private readonly bool _autoCloseOnSuccess;

        private readonly RadioButton _rbExisting;
        private readonly RadioButton _rbCreateNew;
        private readonly Label _lblSlot;
        private readonly ComboBox _cmbSlot;
        private readonly Label _lblNew;
        private readonly TextBox _txtNewSlot;
        private readonly Label _lblNewHint;
        private readonly Label _lblStatus;
        private readonly Button _btnClose;
        private readonly Button _btnOpenChrome;
        private bool _launching;

        public string SavedProfileLabel { get; private set; }

        public IgLoginForm(string appDir, List<ProfileItem> profiles, bool autoCloseOnSuccess = false)
        {
            _appDir = appDir;
            _profiles = profiles ?? new List<ProfileItem>();
            _autoCloseOnSuccess = autoCloseOnSuccess;

            Text = "Login Akun Instagram - Bot Piket ICONNET";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterParent;
            ClientSize = new Size(500, 315);
            BackColor = Theme.BgCard;
            ForeColor = Theme.TextPrimary;
            Font = new Font("Segoe UI", 9.5f);

            var lblTitle = new Label
            {
                Text = "Login Akun Instagram Pelapor",
                Font = new Font("Segoe UI", 12f, FontStyle.Bold),
                Location = new Point(22, 16),
                AutoSize = true
            };

            var lblDesc = new Label
            {
                Text = "Pilih akun yang sudah ada atau buat slot akun IG baru (misal untuk akun ke-2/ke-3).\nSetelah berhasil login di jendela Chrome yang terbuka, tutup jendela Chrome tersebut.",
                ForeColor = Theme.TextMuted,
                Font = new Font("Segoe UI", 8.5f),
                Location = new Point(22, 44),
                Size = new Size(456, 36)
            };

            _rbExisting = new RadioButton
            {
                Text = "Login / Perbarui Akun Tersimpan",
                Location = new Point(22, 90),
                AutoSize = true,
                ForeColor = Theme.TextPrimary,
                Font = new Font("Segoe UI", 9f, FontStyle.Bold),
                Checked = true,
                Cursor = Cursors.Hand
            };

            _rbCreateNew = new RadioButton
            {
                Text = "Tambah Akun Instagram Baru",
                Location = new Point(274, 90),
                AutoSize = true,
                ForeColor = Theme.TextPrimary,
                Font = new Font("Segoe UI", 9f, FontStyle.Bold),
                Cursor = Cursors.Hand
            };

            // Section 1: Existing account picker (placed at same Y as new input!)
            _lblSlot = new Label
            {
                Text = "Pilih Profil Instagram:",
                Location = new Point(22, 128),
                AutoSize = true,
                ForeColor = Theme.TextMuted
            };
            _cmbSlot = new ComboBox
            {
                Location = new Point(22, 150),
                Size = new Size(456, 28),
                DropDownStyle = ComboBoxStyle.DropDownList,
                BackColor = Theme.BgInput,
                ForeColor = Theme.TextPrimary
            };
            foreach (var p in _profiles)
            {
                _cmbSlot.Items.Add(p.ComboLabel);
            }
            if (_cmbSlot.Items.Count > 0)
                _cmbSlot.SelectedIndex = 0;

            // Section 2: New account input (hidden unless _rbCreateNew is checked)
            _lblNew = new Label
            {
                Text = "Nama Profil Baru (tanpa spasi, boleh diedit):",
                Location = new Point(22, 128),
                AutoSize = true,
                ForeColor = Theme.TextMuted
            };
            _txtNewSlot = new TextBox
            {
                Location = new Point(22, 150),
                Size = new Size(456, 28),
                BackColor = Theme.BgInput,
                ForeColor = Theme.TextPrimary,
                BorderStyle = BorderStyle.FixedSingle,
                Text = SuggestNextSlotName(_profiles)
            };
            _lblNewHint = new Label
            {
                Text = "Contoh: akun2, akun3, atau nama singkat petugas (mis. sanjaya)",
                Location = new Point(22, 182),
                AutoSize = true,
                ForeColor = Theme.TextMuted,
                Font = new Font("Segoe UI", 8f)
            };

            _lblStatus = new Label
            {
                Text = "",
                ForeColor = Theme.Amber,
                Font = new Font("Segoe UI", 8.5f, FontStyle.Bold),
                Location = new Point(22, 214),
                Size = new Size(456, 24)
            };

            _btnClose = new Button
            {
                Text = "Tutup",
                DialogResult = DialogResult.Cancel,
                Location = new Point(184, 254),
                Size = new Size(92, 36),
                FlatStyle = FlatStyle.Flat,
                BackColor = Theme.SlateBtn,
                ForeColor = Theme.TextPrimary,
                Cursor = Cursors.Hand
            };
            _btnClose.FlatAppearance.BorderSize = 0;

            _btnOpenChrome = new Button
            {
                Text = "Buka Chrome & Login IG",
                Location = new Point(286, 254),
                Size = new Size(192, 36),
                FlatStyle = FlatStyle.Flat,
                BackColor = Theme.Blue,
                ForeColor = Color.White,
                Font = new Font("Segoe UI", 9f, FontStyle.Bold),
                Cursor = Cursors.Hand
            };
            _btnOpenChrome.FlatAppearance.BorderSize = 0;
            _btnOpenChrome.Click += async (s, e) => await LaunchChromeLoginAsync();

            _rbExisting.CheckedChanged += (s, e) => SyncModeVisibility();
            _rbCreateNew.CheckedChanged += (s, e) => SyncModeVisibility();

            Controls.AddRange(new Control[]
            {
                lblTitle, lblDesc,
                _rbExisting, _rbCreateNew,
                _lblSlot, _cmbSlot,
                _lblNew, _txtNewSlot, _lblNewHint,
                _lblStatus, _btnClose, _btnOpenChrome
            });

            SyncModeVisibility();
        }

        private void SyncModeVisibility()
        {
            bool createMode = _rbCreateNew.Checked;
            _lblSlot.Visible = !createMode;
            _cmbSlot.Visible = !createMode;

            _lblNew.Visible = createMode;
            _txtNewSlot.Visible = createMode;
            _lblNewHint.Visible = createMode;

            if (createMode)
            {
                if (string.IsNullOrWhiteSpace(_txtNewSlot.Text))
                    _txtNewSlot.Text = SuggestNextSlotName(_profiles);
                _txtNewSlot.Focus();
                _txtNewSlot.SelectAll();
            }
        }

        private static string SuggestNextSlotName(List<ProfileItem> existing)
        {
            var used = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (existing != null)
            {
                foreach (var p in existing)
                    used.Add(p.Name);
            }
            for (int n = 2; n <= 50; n++)
            {
                string cand = "akun" + n;
                string candUnder = "akun_" + n;
                if (!used.Contains(cand) && !used.Contains(candUnder))
                    return cand;
            }
            return "akun_baru";
        }

        private async Task LaunchChromeLoginAsync()
        {
            if (_launching) return;

            string chromeExe = BotRuntime.FindChromeExecutable();
            if (string.IsNullOrEmpty(chromeExe))
            {
                MessageBox.Show(this, "Google Chrome tidak ditemukan di komputer ini. Silakan instal Google Chrome terlebih dahulu.", "Chrome Tidak Ditemukan", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            string profileDir;
            string displayLabel;
            if (!_rbCreateNew.Checked)
            {
                int idx = _cmbSlot.SelectedIndex;
                if (idx < 0 || idx >= _profiles.Count)
                {
                    MessageBox.Show(this, "Silakan pilih profil Instagram yang ingin dibuka.", "Profil Belum Dipilih", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                profileDir = _profiles[idx].Dir;
                displayLabel = _profiles[idx].DisplayName;
            }
            else
            {
                string raw = Regex.Replace(_txtNewSlot.Text.Trim(), @"[^a-zA-Z0-9._-]+", "_").Trim('.', '_', '-');
                if (string.IsNullOrEmpty(raw) || raw.Equals("default", StringComparison.OrdinalIgnoreCase) || raw.Equals("utama", StringComparison.OrdinalIgnoreCase))
                {
                    MessageBox.Show(this, "Masukkan nama profil baru yang valid (misal: akun2 atau nama singkat).", "Nama Profil Tidak Valid", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    _txtNewSlot.Focus();
                    return;
                }
                if (raw.Length > 40) raw = raw.Substring(0, 40);
                foreach (var p in _profiles)
                {
                    if (p.Name.Equals(raw, StringComparison.OrdinalIgnoreCase))
                    {
                        MessageBox.Show(this, "Profil \"" + raw + "\" sudah ada! Pilih mode \"Login / Perbarui Akun Tersimpan\" atau gunakan nama lain.", "Profil Sudah Ada", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                        _txtNewSlot.Focus();
                        return;
                    }
                }
                profileDir = Path.Combine(_appDir, ".chrome_profiles", raw);
                displayLabel = raw;
            }

            Directory.CreateDirectory(profileDir);
            _launching = true;
            _btnOpenChrome.Enabled = false;
            _rbExisting.Enabled = false;
            _rbCreateNew.Enabled = false;
            _lblStatus.ForeColor = Theme.Amber;
            _lblStatus.Text = "Chrome terbuka untuk \"" + displayLabel + "\". Tutup Chrome setelah selesai login...";

            await Task.Run(() =>
            {
                var psi = new ProcessStartInfo
                {
                    FileName = chromeExe,
                    Arguments = "--user-data-dir=\"" + profileDir + "\" --no-first-run --no-default-browser-check --new-window \"https://www.instagram.com/accounts/login/\"",
                    WorkingDirectory = _appDir,
                    UseShellExecute = false
                };
                using (var proc = Process.Start(psi))
                {
                    if (proc != null) proc.WaitForExit();
                }
            });

            _launching = false;
            _btnOpenChrome.Enabled = true;
            _rbExisting.Enabled = true;
            _rbCreateNew.Enabled = true;
            SavedProfileLabel = displayLabel;
            _lblStatus.ForeColor = Theme.Emerald;
            _lblStatus.Text = "✓ Sesi Instagram \"" + displayLabel + "\" berhasil disimpan!";
            _btnClose.Text = "✓ Selesai";

            if (_autoCloseOnSuccess)
            {
                await Task.Delay(500);
                DialogResult = DialogResult.OK;
                Close();
            }
        }
    }

    internal sealed class MainForm : Form
    {
        private readonly string _appDir;
        private readonly string _initialProfileArg;

        private string _nodeExe;
        private string _nodeDir;
        private bool _workspaceReady;

        private readonly Dictionary<string, WorkerInstance> _workers = new Dictionary<string, WorkerInstance>(StringComparer.OrdinalIgnoreCase);
        private readonly List<string> _workerOrder = new List<string>();
        private readonly List<LogEntry> _combinedLogs = new List<LogEntry>();
        private readonly object _logLock = new object();

        private string _selectedWorkerKey = "";
        private bool _showCombinedLogs = false;
        private volatile bool _isUpdating;

        // UI Controls
        private Label _lblGlobalBadge;
        private Label _lblWebAccount;
        private Button _btnWebLogin;
        private Button _btnStartAll;
        private Button _btnStopAll;
        private Button _btnLoginIg;
        private Button _btnRefresh;
        private Button _btnUpdate;
        private Button _btnOpenWeb;
        private FlowLayoutPanel _pnlWorkerList;
        private Label _lblLogHeader;
        private Label _lblLiveStatus;
        private CheckBox _chkCombined;
        private Button _btnClearLog;
        private RichTextBox _rtbLog;

        public MainForm(string appDir, string initialProfileArg, Icon appIcon)
        {
            _appDir = appDir;
            _initialProfileArg = initialProfileArg ?? "";

            Text = "Bot Piket ICONNET — Multi-Bot Desktop";
            MinimumSize = new Size(880, 580);
            Size = new Size(1040, 680);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Theme.BgWindow;
            ForeColor = Theme.TextPrimary;
            Font = new Font("Segoe UI", 9.5f);
            if (appIcon != null) Icon = appIcon;

            BuildLayout();

            Load += async (s, e) => await InitializeWorkspaceAsync();
            FormClosing += MainForm_FormClosing;
        }

        private void BuildLayout()
        {
            // 1. Header Card
            var pnlHeader = new Panel
            {
                Dock = DockStyle.Top,
                Height = 68,
                BackColor = Theme.BgCard
            };

            var lblTitle = new Label
            {
                Text = "Bot Piket ICONNET — Multi-Akun",
                Font = new Font("Segoe UI", 14.5f, FontStyle.Bold),
                ForeColor = Theme.TextPrimary,
                Location = new Point(18, 10),
                AutoSize = true
            };

            var lblSub = new Label
            {
                Text = "Jalankan 1 atau beberapa akun bot IG piket secara bersamaan cukup dari 1 jendela aplikasi",
                Font = new Font("Segoe UI", 8.5f),
                ForeColor = Theme.TextMuted,
                Location = new Point(18, 38),
                AutoSize = true
            };

            _lblGlobalBadge = new Label
            {
                Text = "🟡 Menyiapkan...",
                Font = new Font("Segoe UI", 9f, FontStyle.Bold),
                BackColor = Theme.Amber,
                ForeColor = Color.Black,
                AutoSize = false,
                Size = new Size(210, 32),
                TextAlign = ContentAlignment.MiddleCenter,
                Anchor = AnchorStyles.Top | AnchorStyles.Right,
                Location = new Point(802, 18)
            };

            pnlHeader.Controls.AddRange(new Control[] { lblTitle, lblSub, _lblGlobalBadge });

            // 2. Top Toolbar & Account Strip
            var pnlToolbar = new Panel
            {
                Dock = DockStyle.Top,
                Height = 56,
                BackColor = Theme.BgSubCard
            };

            var lblWebPrefix = new Label
            {
                Text = "Akun Web:",
                ForeColor = Theme.TextMuted,
                Font = new Font("Segoe UI", 8.5f),
                Location = new Point(18, 19),
                AutoSize = true
            };

            _lblWebAccount = new Label
            {
                Text = "Memeriksa...",
                ForeColor = Theme.TextPrimary,
                Font = new Font("Segoe UI", 9f, FontStyle.Bold),
                Location = new Point(84, 18),
                Size = new Size(195, 22)
            };

            _btnWebLogin = MakeBtn("Ganti Akun Web", Theme.SlateBtn, new Point(282, 12), new Size(112, 32), 8.5f);
            _btnWebLogin.Click += (s, e) => PromptAndChangeWebAccount();

            _btnStartAll = MakeBtn("▶ Jalankan Semua", Theme.Emerald, new Point(406, 11), new Size(134, 34), 8.5f);
            _btnStartAll.Enabled = false;
            _btnStartAll.Click += async (s, e) => await StartAllWorkersAsync();

            _btnStopAll = MakeBtn("■ Hentikan Semua", Theme.Rose, new Point(548, 11), new Size(130, 34), 8.5f);
            _btnStopAll.Enabled = false;
            _btnStopAll.Click += async (s, e) => await StopAllWorkersAsync();

            _btnLoginIg = MakeBtn("+ Akun IG", Theme.Blue, new Point(686, 11), new Size(92, 34), 8.5f);
            _btnLoginIg.Click += async (s, e) => await OpenIgLoginDialogAsync();

            _btnUpdate = MakeBtn("⟳ Update", Theme.SlateBtn, new Point(786, 11), new Size(86, 34), 8.5f);
            _btnUpdate.Enabled = false;
            _btnUpdate.Click += async (s, e) => await CheckUpdateManualAsync();

            _btnOpenWeb = MakeBtn("🌐 Web Tiket", Theme.Blue, new Point(880, 11), new Size(124, 34), 8.5f);
            _btnOpenWeb.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            _btnOpenWeb.Click += (s, e) =>
            {
                try { Process.Start(new ProcessStartInfo(BotRuntime.WebTicketingUrl) { UseShellExecute = true }); } catch { }
            };

            pnlToolbar.Controls.AddRange(new Control[]
            {
                lblWebPrefix, _lblWebAccount, _btnWebLogin,
                _btnStartAll, _btnStopAll, _btnLoginIg, _btnUpdate, _btnOpenWeb
            });

            // 3. Main Body: Left Worker List + Right Log Pane
            var pnlBody = new Panel
            {
                Dock = DockStyle.Fill,
                BackColor = Theme.BgWindow,
                Padding = new Padding(14, 12, 14, 14)
            };

            // Left Pane: Worker Cards
            var pnlLeft = new Panel
            {
                Dock = DockStyle.Left,
                Width = 340,
                BackColor = Theme.BgSubCard,
                Padding = new Padding(10)
            };

            var pnlLeftHeader = new Panel { Dock = DockStyle.Top, Height = 36 };
            var lblListTitle = new Label
            {
                Text = "Daftar Akun IG / Bot",
                Font = new Font("Segoe UI", 10f, FontStyle.Bold),
                ForeColor = Theme.TextPrimary,
                Location = new Point(2, 6),
                AutoSize = true
            };
            _btnRefresh = MakeBtn("↻ Refresh", Theme.SlateBtn, new Point(236, 3), new Size(82, 28), 8f);
            _btnRefresh.Click += async (s, e) => await RefreshProfilesAsync();
            pnlLeftHeader.Controls.AddRange(new Control[] { lblListTitle, _btnRefresh });

            _pnlWorkerList = new FlowLayoutPanel
            {
                Dock = DockStyle.Fill,
                FlowDirection = FlowDirection.TopDown,
                WrapContents = false,
                AutoScroll = true,
                BackColor = Theme.BgSubCard,
                Padding = new Padding(0, 6, 4, 4)
            };
            _pnlWorkerList.SizeChanged += (s, e) => ResizeWorkerCards();

            pnlLeft.Controls.Add(_pnlWorkerList);
            pnlLeft.Controls.Add(pnlLeftHeader);

            var pnlSpacer = new Panel { Dock = DockStyle.Left, Width = 12, BackColor = Theme.BgWindow };

            // Right Pane: Selected Worker / Combined Live Logs
            var pnlRight = new Panel
            {
                Dock = DockStyle.Fill,
                BackColor = Theme.BgCard
            };

            var pnlRightHeader = new Panel
            {
                Dock = DockStyle.Top,
                Height = 44,
                BackColor = Theme.BgCard,
                Padding = new Padding(12, 8, 12, 6)
            };

            _lblLogHeader = new Label
            {
                Text = "Log Aktivitas",
                Font = new Font("Segoe UI", 10f, FontStyle.Bold),
                ForeColor = Theme.TextPrimary,
                Location = new Point(12, 11),
                Size = new Size(340, 22)
            };

            _chkCombined = new CheckBox
            {
                Text = "Gabung Semua Log",
                ForeColor = Theme.TextMuted,
                Font = new Font("Segoe UI", 8.5f),
                AutoSize = true,
                Anchor = AnchorStyles.Top | AnchorStyles.Right,
                Location = new Point(400, 12)
            };
            _chkCombined.CheckedChanged += (s, e) =>
            {
                _showCombinedLogs = _chkCombined.Checked;
                RenderSelectedLogView();
            };

            _btnClearLog = MakeBtn("Bersihkan", Theme.SlateBtn, new Point(544, 8), new Size(88, 28), 8f);
            _btnClearLog.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            _btnClearLog.Click += (s, e) => ClearCurrentLogs();

            pnlRightHeader.Controls.AddRange(new Control[] { _lblLogHeader, _chkCombined, _btnClearLog });

            var pnlLiveBar = new Panel
            {
                Dock = DockStyle.Top,
                Height = 32,
                BackColor = Theme.BgSubCard
            };
            var strip = new Panel { Dock = DockStyle.Left, Width = 4, BackColor = Theme.Emerald };
            _lblLiveStatus = new Label
            {
                Dock = DockStyle.Fill,
                Text = "  Menyiapkan aplikasi...",
                ForeColor = Theme.TextPrimary,
                Font = new Font("Segoe UI", 8.5f, FontStyle.Bold),
                TextAlign = ContentAlignment.MiddleLeft
            };
            pnlLiveBar.Controls.Add(_lblLiveStatus);
            pnlLiveBar.Controls.Add(strip);

            var pnlLogPad = new Panel
            {
                Dock = DockStyle.Fill,
                Padding = new Padding(10),
                BackColor = Theme.BgCard
            };
            _rtbLog = new RichTextBox
            {
                Dock = DockStyle.Fill,
                ReadOnly = true,
                BorderStyle = BorderStyle.None,
                BackColor = Theme.BgLog,
                ForeColor = Theme.TextPrimary,
                Font = new Font("Consolas", 9.5f),
                WordWrap = true,
                ScrollBars = RichTextBoxScrollBars.Vertical
            };
            pnlLogPad.Controls.Add(_rtbLog);

            pnlRight.Controls.Add(pnlLogPad);
            pnlRight.Controls.Add(pnlLiveBar);
            pnlRight.Controls.Add(pnlRightHeader);

            pnlBody.Controls.Add(pnlRight);
            pnlBody.Controls.Add(pnlSpacer);
            pnlBody.Controls.Add(pnlLeft);

            Controls.Add(pnlBody);
            Controls.Add(pnlToolbar);
            Controls.Add(pnlHeader);
        }

        private Button MakeBtn(string text, Color bg, Point loc, Size size, float fontPt)
        {
            var btn = new Button
            {
                Text = text,
                Location = loc,
                Size = size,
                FlatStyle = FlatStyle.Flat,
                BackColor = bg,
                ForeColor = Color.White,
                Font = new Font("Segoe UI", fontPt, FontStyle.Bold),
                Cursor = Cursors.Hand
            };
            btn.FlatAppearance.BorderSize = 0;
            return btn;
        }

        private async Task InitializeWorkspaceAsync()
        {
            RefreshSessionBadge();

            await Task.Run(() =>
            {
                BotRuntime.EnsureCoreScripts(_appDir, line => AppendGlobalSystemLog(line));
                _nodeExe = BotRuntime.EnsureNodeRuntime(_appDir, true, line => AppendGlobalSystemLog(line));
                if (!string.IsNullOrEmpty(_nodeExe))
                {
                    _nodeDir = Path.GetDirectoryName(_nodeExe) ?? _appDir;
                    BotRuntime.EnsureNpmDependencies(_appDir, _nodeDir, line => AppendGlobalSystemLog(line));
                }
            });

            if (string.IsNullOrEmpty(_nodeExe))
            {
                _lblGlobalBadge.Text = "🔴 Runtime Gagal";
                _lblGlobalBadge.BackColor = Theme.Rose;
                _lblGlobalBadge.ForeColor = Color.White;
                _lblLiveStatus.Text = "  Node.js tidak tersedia dan gagal diunduh.";
                return;
            }

            _workspaceReady = true;
            await RefreshProfilesAsync();

            _btnStartAll.Enabled = true;
            _btnUpdate.Enabled = true;
            UpdateGlobalHeaderBadge();
            AppendGlobalSystemLog("✓ Aplikasi siap. Klik 'Mulai' pada akun IG mana saja (bisa dijalankan bersamaan).");
        }

        private void RefreshSessionBadge()
        {
            string email = BotRuntime.ReadSessionEmail(_appDir);
            if (!string.IsNullOrEmpty(email))
            {
                _lblWebAccount.Text = email;
                _lblWebAccount.ForeColor = Theme.Emerald;
            }
            else
            {
                _lblWebAccount.Text = "Belum Login";
                _lblWebAccount.ForeColor = Theme.Amber;
            }
        }

        private async Task RefreshProfilesAsync()
        {
            var items = await Task.Run(() => BotRuntime.LoadProfiles(_appDir, _nodeExe));

            foreach (var p in items)
            {
                WorkerInstance w;
                if (_workers.TryGetValue(p.Name, out w))
                {
                    w.Profile = p;
                    if (!string.IsNullOrEmpty(p.IgUsername))
                        w.IgLabel = "@" + p.IgUsername;
                    if (w.ActiveProcess == null)
                    {
                        if (p.IsLocked)
                        {
                            w.State = WorkerState.ExternalLock;
                            w.BadgeText = "🔒 Aktif Luar";
                            w.LiveStatus = "Sedang berjalan di jendela .bat/CMD lain";
                        }
                        else if (w.State == WorkerState.ExternalLock)
                        {
                            w.State = WorkerState.Idle;
                            w.BadgeText = "⚪ Siap";
                            w.LiveStatus = p.Exists ? "Siap dijalankan" : "Belum login Instagram";
                        }
                    }
                }
                else
                {
                    w = new WorkerInstance
                    {
                        Profile = p,
                        State = p.IsLocked ? WorkerState.ExternalLock : WorkerState.Idle,
                        BadgeText = p.IsLocked ? "🔒 Aktif Luar" : "⚪ Siap",
                        LiveStatus = p.IsLocked ? "Sedang berjalan di jendela lain" : (p.Exists ? "Siap dijalankan" : "Belum login IG"),
                        IgLabel = !string.IsNullOrEmpty(p.IgUsername) ? "@" + p.IgUsername : (p.Exists ? "Tersimpan" : "Belum login")
                    };
                    _workers[p.Name] = w;
                    _workerOrder.Add(p.Name);
                }
            }

            if (string.IsNullOrEmpty(_selectedWorkerKey) && _workerOrder.Count > 0)
            {
                _selectedWorkerKey = (!string.IsNullOrEmpty(_initialProfileArg) && _workers.ContainsKey(_initialProfileArg))
                    ? _initialProfileArg
                    : _workerOrder[0];
            }

            RebuildWorkerCards();
            UpdateGlobalHeaderBadge();
            RenderSelectedLogView();
        }

        private void RebuildWorkerCards()
        {
            _pnlWorkerList.SuspendLayout();
            _pnlWorkerList.Controls.Clear();

            int cardWidth = Math.Max(260, _pnlWorkerList.ClientSize.Width - 18);

            foreach (string key in _workerOrder)
            {
                WorkerInstance w = _workers[key];
                bool isSelected = string.Equals(_selectedWorkerKey, key, StringComparison.OrdinalIgnoreCase);

                var card = new Panel
                {
                    Width = cardWidth,
                    Height = 96,
                    BackColor = isSelected ? Theme.BgCardSelected : Theme.BgCard,
                    Margin = new Padding(0, 0, 0, 8),
                    Cursor = Cursors.Hand,
                    Tag = key
                };

                var strip = new Panel
                {
                    Dock = DockStyle.Left,
                    Width = 4,
                    BackColor = isSelected ? Theme.Emerald : Theme.Border
                };

                var lblTitle = new Label
                {
                    Text = w.Profile.DisplayName + (string.IsNullOrEmpty(w.IgLabel) ? "" : " • " + w.IgLabel),
                    Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
                    ForeColor = Theme.TextPrimary,
                    Location = new Point(12, 8),
                    Size = new Size(cardWidth - 115, 20),
                    Cursor = Cursors.Hand
                };

                var lblBadge = new Label
                {
                    Text = w.BadgeText,
                    Font = new Font("Segoe UI", 7.5f, FontStyle.Bold),
                    ForeColor = Color.White,
                    BackColor = GetBadgeColor(w.State),
                    TextAlign = ContentAlignment.MiddleCenter,
                    Location = new Point(cardWidth - 98, 8),
                    Size = new Size(88, 22),
                    Anchor = AnchorStyles.Top | AnchorStyles.Right
                };

                var lblStatus = new Label
                {
                    Text = w.LiveStatus,
                    Font = new Font("Segoe UI", 8f),
                    ForeColor = Theme.TextMuted,
                    Location = new Point(12, 32),
                    Size = new Size(cardWidth - 22, 22),
                    Cursor = Cursors.Hand
                };

                bool isRunning = IsWorkerRunningState(w);
                var btnToggle = MakeBtn(
                    isRunning ? "■ Stop" : (w.State == WorkerState.ExternalLock ? "Terkunci" : "▶ Mulai"),
                    isRunning ? Theme.Rose : (w.State == WorkerState.ExternalLock ? Theme.SlateBtn : Theme.Emerald),
                    new Point(12, 59),
                    new Size(92, 28),
                    8.5f
                );
                btnToggle.Enabled = _workspaceReady && (isRunning || w.State != WorkerState.ExternalLock);
                string capturedKey = key;
                btnToggle.Click += async (s, e) =>
                {
                    SelectWorker(capturedKey);
                    await ToggleWorkerAsync(capturedKey);
                };

                var lblHint = new Label
                {
                    Text = isSelected ? "● Log aktif" : "Klik untuk lihat log",
                    Font = new Font("Segoe UI", 7.5f),
                    ForeColor = isSelected ? Theme.Emerald : Theme.TextMuted,
                    Location = new Point(114, 65),
                    Size = new Size(cardWidth - 124, 18),
                    TextAlign = ContentAlignment.MiddleRight,
                    Anchor = AnchorStyles.Top | AnchorStyles.Right,
                    Cursor = Cursors.Hand
                };

                EventHandler selectHandler = (s, e) => SelectWorker(capturedKey);
                card.Click += selectHandler;
                lblTitle.Click += selectHandler;
                lblStatus.Click += selectHandler;
                lblHint.Click += selectHandler;

                card.Controls.AddRange(new Control[] { lblTitle, lblBadge, lblStatus, btnToggle, lblHint, strip });

                w.CardPanel = card;
                w.LblTitle = lblTitle;
                w.LblBadge = lblBadge;
                w.LblStatus = lblStatus;
                w.BtnToggle = btnToggle;

                _pnlWorkerList.Controls.Add(card);
            }

            _pnlWorkerList.ResumeLayout();
        }

        private void ResizeWorkerCards()
        {
            int w = Math.Max(260, _pnlWorkerList.ClientSize.Width - 18);
            foreach (Control c in _pnlWorkerList.Controls)
            {
                c.Width = w;
            }
        }

        private void UpdateWorkerCardVisual(WorkerInstance w)
        {
            if (IsDisposed || w == null || w.CardPanel == null) return;
            if (InvokeRequired)
            {
                BeginInvoke((Action)(() => UpdateWorkerCardVisual(w)));
                return;
            }

            bool isSelected = string.Equals(_selectedWorkerKey, w.Profile.Name, StringComparison.OrdinalIgnoreCase);
            w.CardPanel.BackColor = isSelected ? Theme.BgCardSelected : Theme.BgCard;
            w.LblTitle.Text = w.Profile.DisplayName + (string.IsNullOrEmpty(w.IgLabel) ? "" : " • " + w.IgLabel);
            w.LblBadge.Text = w.BadgeText;
            w.LblBadge.BackColor = GetBadgeColor(w.State);
            w.LblBadge.ForeColor = (w.State == WorkerState.Starting || w.State == WorkerState.Stopping) ? Color.Black : Color.White;
            w.LblStatus.Text = w.LiveStatus;

            bool isRunning = IsWorkerRunningState(w);
            w.BtnToggle.Text = isRunning ? "■ Stop" : (w.State == WorkerState.ExternalLock ? "Terkunci" : "▶ Mulai");
            w.BtnToggle.BackColor = isRunning ? Theme.Rose : (w.State == WorkerState.ExternalLock ? Theme.SlateBtn : Theme.Emerald);
            w.BtnToggle.Enabled = _workspaceReady && (isRunning || w.State != WorkerState.ExternalLock);

            if (isSelected && !_showCombinedLogs)
            {
                _lblLiveStatus.Text = "  [" + w.Profile.DisplayName + "] " + w.LiveStatus;
            }
            UpdateGlobalHeaderBadge();
        }

        private static Color GetBadgeColor(WorkerState state)
        {
            switch (state)
            {
                case WorkerState.Online: return Theme.Emerald;
                case WorkerState.Busy: return Theme.Blue;
                case WorkerState.Starting:
                case WorkerState.Stopping: return Theme.Amber;
                case WorkerState.Error: return Theme.Rose;
                default: return Theme.SlateBtn;
            }
        }

        private static bool IsWorkerRunningState(WorkerInstance w)
        {
            return w != null && (w.ActiveProcess != null || w.State == WorkerState.Starting || w.State == WorkerState.Online || w.State == WorkerState.Busy || w.State == WorkerState.Stopping);
        }

        private int CountRunningWorkers()
        {
            int count = 0;
            foreach (var kv in _workers)
            {
                if (IsWorkerRunningState(kv.Value)) count++;
            }
            return count;
        }

        private void UpdateGlobalHeaderBadge()
        {
            if (IsDisposed) return;
            if (InvokeRequired)
            {
                BeginInvoke((Action)UpdateGlobalHeaderBadge);
                return;
            }

            int running = CountRunningWorkers();
            if (!_workspaceReady)
            {
                _lblGlobalBadge.Text = "🟡 Menyiapkan...";
                _lblGlobalBadge.BackColor = Theme.Amber;
                _lblGlobalBadge.ForeColor = Color.Black;
            }
            else if (running > 0)
            {
                _lblGlobalBadge.Text = "🟢 " + running + " Bot Aktif";
                _lblGlobalBadge.BackColor = Theme.Emerald;
                _lblGlobalBadge.ForeColor = Color.White;
            }
            else
            {
                _lblGlobalBadge.Text = "⚪ Siap (0 Aktif)";
                _lblGlobalBadge.BackColor = Theme.SlateBtn;
                _lblGlobalBadge.ForeColor = Theme.TextPrimary;
            }

            _btnStopAll.Enabled = running > 0;
            _btnUpdate.Enabled = _workspaceReady && running == 0 && !_isUpdating;
            _btnWebLogin.Enabled = running == 0;
            Text = running > 0
                ? "Bot Piket ICONNET — (" + running + " Bot Aktif)"
                : "Bot Piket ICONNET — Multi-Bot Desktop";
        }

        private void SelectWorker(string key)
        {
            if (string.IsNullOrEmpty(key) || !_workers.ContainsKey(key)) return;
            _selectedWorkerKey = key;
            RebuildWorkerCards();
            RenderSelectedLogView();
        }

        private async Task ToggleWorkerAsync(string key)
        {
            WorkerInstance w;
            if (!_workers.TryGetValue(key, out w)) return;
            if (IsWorkerRunningState(w))
            {
                await StopWorkerAsync(w);
                return;
            }
            await StartWorkersBatchAsync(new List<WorkerInstance> { w });
        }

        private async Task StartAllWorkersAsync()
        {
            await RefreshProfilesAsync();
            var toStart = new List<WorkerInstance>();
            foreach (string key in _workerOrder)
            {
                WorkerInstance w = _workers[key];
                if (!IsWorkerRunningState(w) && w.State != WorkerState.ExternalLock && w.Profile.Exists)
                    toStart.Add(w);
            }

            if (toStart.Count == 0 && _workerOrder.Count > 0)
            {
                // Jika belum ada yang login IG sama sekali, mulai dari profil pertama agar diarahkan login
                WorkerInstance first = _workers[_workerOrder[0]];
                if (!IsWorkerRunningState(first) && first.State != WorkerState.ExternalLock)
                    toStart.Add(first);
            }

            if (toStart.Count == 0)
            {
                MessageBox.Show(this, "Semua profil IG sudah berjalan atau terkunci.", "Info", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            await StartWorkersBatchAsync(toStart);
        }

        private async Task StartWorkersBatchAsync(List<WorkerInstance> targets)
        {
            if (targets == null || targets.Count == 0) return;

            // Cek jika ada yang belum login IG sama sekali
            if (targets.Count == 1 && !targets[0].Profile.Exists)
            {
                var askIg = MessageBox.Show(
                    this,
                    "Profil \"" + targets[0].Profile.DisplayName + "\" belum pernah login Instagram.\nLogin ke akun Instagram sekarang?",
                    "Login Instagram Diperlukan",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question
                );
                if (askIg == DialogResult.Yes)
                {
                    await OpenIgLoginDialogAsync();
                    await RefreshProfilesAsync();
                    if (!_workers.ContainsKey(targets[0].Profile.Name)) return;
                    targets[0] = _workers[targets[0].Profile.Name];
                }
            }

            string email = "";
            string password = "";
            bool needsWebLogin = string.IsNullOrEmpty(BotRuntime.ReadSessionEmail(_appDir));
            if (needsWebLogin)
            {
                using (var dlg = new WebLoginForm(""))
                {
                    if (dlg.ShowDialog(this) != DialogResult.OK)
                    {
                        AppendGlobalSystemLog("⚠️ Start dibatalkan karena akun Web Absen belum login.");
                        return;
                    }
                    email = dlg.Email;
                    password = dlg.Password;
                }
            }

            // Cek update sekali saja sebelum batch start jika belum ada worker berjalan
            if (CountRunningWorkers() == 0 && File.Exists(Path.Combine(_appDir, "updater.mjs")))
            {
                _isUpdating = true;
                UpdateGlobalHeaderBadge();
                _lblLiveStatus.Text = "  Memeriksa pembaruan bot dari GitHub...";
                await Task.Run(() =>
                {
                    BotRuntime.RunHiddenCapture(_nodeExe, "\"updater.mjs\"", _appDir, _nodeDir, line => AppendGlobalSystemLog(line));
                    BotRuntime.EnsureNpmDependencies(_appDir, _nodeDir, line => AppendGlobalSystemLog(line));
                });
                _isUpdating = false;
                UpdateGlobalHeaderBadge();
            }

            for (int i = 0; i < targets.Count; i++)
            {
                WorkerInstance w = targets[i];
                if (IsWorkerRunningState(w) || w.State == WorkerState.ExternalLock) continue;

                string eArg = (i == 0 && needsWebLogin) ? email : "";
                string pArg = (i == 0 && needsWebLogin) ? password : "";
                LaunchWorkerBackground(w, eArg, pArg);

                // Jika worker pertama sedang login Web Absen pertama kali, tunggu .session.json terbentuk sebelum start worker ke-2/ke-3
                if (i == 0 && needsWebLogin && targets.Count > 1)
                {
                    await WaitForSessionFileAsync(12000);
                    RefreshSessionBadge();
                }
                else if (i + 1 < targets.Count)
                {
                    await Task.Delay(700);
                }
            }
        }

        private static async Task WaitForSessionFileAsync(int maxWaitMs)
        {
            int elapsed = 0;
            while (elapsed < maxWaitMs)
            {
                await Task.Delay(400);
                elapsed += 400;
                // Stop waiting once any .session.json exists
                string appDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
                if (!string.IsNullOrEmpty(BotRuntime.ReadSessionEmail(appDir)))
                    return;
            }
        }

        private void LaunchWorkerBackground(WorkerInstance w, string authEmail, string authPassword)
        {
            w.StopRequested = false;
            w.State = WorkerState.Starting;
            w.BadgeText = "🟡 Memulai";
            w.LiveStatus = "Menjalankan runner...";
            UpdateWorkerCardVisual(w);

            string emailOnce = authEmail ?? "";
            string passOnce = authPassword ?? "";

            Task.Run(() =>
            {
                while (!w.StopRequested)
                {
                    var psi = new ProcessStartInfo
                    {
                        FileName = _nodeExe,
                        Arguments = "\"runner.mjs\" --profile=\"" + w.Profile.Name + "\"",
                        WorkingDirectory = _appDir,
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        RedirectStandardOutput = true,
                        RedirectStandardError = true,
                        RedirectStandardInput = true,
                        StandardOutputEncoding = Encoding.UTF8,
                        StandardErrorEncoding = Encoding.UTF8
                    };

                    string oldPath = Environment.GetEnvironmentVariable("PATH") ?? "";
                    psi.EnvironmentVariables["PATH"] = _nodeDir + ";" + oldPath;
                    psi.EnvironmentVariables["BOT_LAUNCHER"] = "gui";
                    psi.EnvironmentVariables["BOT_GUI"] = "1";
                    if (!string.IsNullOrEmpty(emailOnce) && !string.IsNullOrEmpty(passOnce))
                    {
                        psi.EnvironmentVariables["BOT_AUTH_EMAIL"] = emailOnce;
                        psi.EnvironmentVariables["BOT_AUTH_PASSWORD"] = passOnce;
                        emailOnce = "";
                        passOnce = "";
                    }

                    using (var proc = Process.Start(psi))
                    {
                        if (proc == null)
                        {
                            AppendWorkerLog(w, "❌ Gagal menjalankan runner.mjs.");
                            w.State = WorkerState.Error;
                            w.BadgeText = "🔴 Gagal";
                            break;
                        }

                        w.ActiveProcess = proc;
                        SafeUi(() => UpdateWorkerCardVisual(w));

                        proc.OutputDataReceived += (s, e) => { if (e.Data != null) HandleWorkerOutput(w, e.Data); };
                        proc.ErrorDataReceived += (s, e) => { if (e.Data != null) HandleWorkerOutput(w, e.Data); };
                        proc.BeginOutputReadLine();
                        proc.BeginErrorReadLine();
                        proc.WaitForExit();

                        int code = proc.ExitCode;
                        w.ActiveProcess = null;

                        if (!w.StopRequested && code == BotRuntime.RestartExitCode)
                        {
                            w.State = WorkerState.Starting;
                            w.BadgeText = "🟡 Restart";
                            w.LiveStatus = "Auto-update selesai, memulai ulang...";
                            AppendWorkerLog(w, "🔄 [UPDATE] Memuat ulang bot dengan versi terbaru...");
                            UpdateWorkerCardVisual(w);
                            Thread.Sleep(1500);
                            continue;
                        }

                        if (w.StopRequested)
                        {
                            w.State = WorkerState.Idle;
                            w.BadgeText = "⚪ Siap";
                            w.LiveStatus = "Dihentikan oleh pengguna";
                            AppendWorkerLog(w, "ℹ️ Bot dihentikan.");
                        }
                        else
                        {
                            w.State = code == 0 ? WorkerState.Idle : WorkerState.Error;
                            w.BadgeText = code == 0 ? "⚪ Siap" : "🔴 Berhenti";
                            w.LiveStatus = "Berhenti (kode: " + code + ")";
                            AppendWorkerLog(w, "ℹ️ Bot berhenti (kode keluar: " + code + ").");
                        }
                        break;
                    }
                }

                w.ActiveProcess = null;
                SafeUi(() =>
                {
                    RefreshSessionBadge();
                    UpdateWorkerCardVisual(w);
                });
            });
        }

        private async Task StopWorkerAsync(WorkerInstance w)
        {
            if (w == null || !IsWorkerRunningState(w)) return;
            w.StopRequested = true;
            w.State = WorkerState.Stopping;
            w.BadgeText = "🟡 Menutup";
            w.LiveStatus = "Menandai offline & menutup Chrome...";
            AppendWorkerLog(w, "🛑 Menghentikan bot secara aman...");
            UpdateWorkerCardVisual(w);

            var proc = w.ActiveProcess;
            if (proc != null)
            {
                await Task.Run(() =>
                {
                    try
                    {
                        if (!proc.HasExited)
                        {
                            try
                            {
                                proc.StandardInput.WriteLine("__BOT_STOP__");
                                proc.StandardInput.Flush();
                            }
                            catch { }

                            if (!proc.WaitForExit(5000))
                            {
                                try
                                {
                                    var tk = new ProcessStartInfo("taskkill", "/F /T /PID " + proc.Id)
                                    {
                                        UseShellExecute = false,
                                        CreateNoWindow = true
                                    };
                                    using (var k = Process.Start(tk))
                                    {
                                        if (k != null) k.WaitForExit(3000);
                                    }
                                }
                                catch { }
                            }
                        }
                    }
                    catch { }
                });
            }
        }

        private async Task StopAllWorkersAsync()
        {
            var tasks = new List<Task>();
            foreach (string key in _workerOrder)
            {
                WorkerInstance w = _workers[key];
                if (IsWorkerRunningState(w))
                    tasks.Add(StopWorkerAsync(w));
            }
            if (tasks.Count > 0)
                await Task.WhenAll(tasks.ToArray());
        }

        private void HandleWorkerOutput(WorkerInstance w, string rawLine)
        {
            if (rawLine == null) return;
            string line = rawLine.TrimEnd('\r', '\n');

            if (line.StartsWith("[GUI_STATUS] "))
            {
                string st = line.Substring("[GUI_STATUS] ".Length).Trim();
                w.LiveStatus = st;
                if (st.Contains("Memantau") || st.Contains("Menunggu antrean"))
                {
                    w.State = WorkerState.Online;
                    w.BadgeText = "🟢 Online";
                }
                else if (st.Contains("Memproses") || st.Contains("Membalas") || st.Contains("Mengetik"))
                {
                    w.State = WorkerState.Busy;
                    w.BadgeText = "🔵 Aktif";
                }
                else if (st.Contains("⚠️") || st.Contains("Belum login"))
                {
                    w.State = WorkerState.Starting;
                    w.BadgeText = "🟡 Login IG";
                }
                UpdateWorkerCardVisual(w);
                return;
            }

            if (line.StartsWith("[GUI_META] "))
            {
                string meta = line.Substring("[GUI_META] ".Length);
                if (meta.StartsWith("email="))
                {
                    string em = meta.Substring("email=".Length).Trim();
                    SafeUi(() =>
                    {
                        _lblWebAccount.Text = string.IsNullOrEmpty(em) ? "Aktif" : em;
                        _lblWebAccount.ForeColor = Theme.Emerald;
                    });
                }
                else if (meta.StartsWith("ig="))
                {
                    string ig = meta.Substring("ig=".Length).Trim();
                    w.IgLabel = "@" + ig;
                    UpdateWorkerCardVisual(w);
                }
                return;
            }

            if (line.Contains("Bot Piket Online") || line.Contains("Memantau antrean"))
            {
                w.State = WorkerState.Online;
                w.BadgeText = "🟢 Online";
                w.LiveStatus = "Memantau antrean tiket...";
                UpdateWorkerCardVisual(w);
            }
            else if (line.Contains("Gagal login Neon Auth") || line.Contains("Kedaluwarsa"))
            {
                BotRuntime.SafeDelete(Path.Combine(_appDir, ".session.json"));
                SafeUi(RefreshSessionBadge);
                w.State = WorkerState.Error;
                w.BadgeText = "🔴 Auth";
                UpdateWorkerCardVisual(w);
            }

            if (!string.IsNullOrWhiteSpace(line))
                AppendWorkerLog(w, line);
        }

        private void SafeUi(Action action)
        {
            if (IsDisposed || !IsHandleCreated || action == null) return;
            try
            {
                if (InvokeRequired) BeginInvoke(action);
                else action();
            }
            catch (ObjectDisposedException) { }
            catch (InvalidOperationException) { }
        }

        private void AppendGlobalSystemLog(string line)
        {
            if (string.IsNullOrWhiteSpace(line)) return;
            var entry = CreateLogEntry("SYSTEM", line);
            lock (_logLock)
            {
                _combinedLogs.Add(entry);
                if (_combinedLogs.Count > 2000) _combinedLogs.RemoveAt(0);
                if (_workerOrder.Count > 0 && _workers.ContainsKey(_workerOrder[0]))
                {
                    var w0 = _workers[_workerOrder[0]];
                    w0.Logs.Add(entry);
                    if (w0.Logs.Count > 1200) w0.Logs.RemoveAt(0);
                }
            }
            PushLogEntryToUi("SYSTEM", entry);
        }

        private void AppendWorkerLog(WorkerInstance w, string line)
        {
            if (w == null || string.IsNullOrWhiteSpace(line)) return;
            var entry = CreateLogEntry(w.Profile.DisplayName, line);
            lock (_logLock)
            {
                w.Logs.Add(entry);
                if (w.Logs.Count > 1200) w.Logs.RemoveAt(0);
                _combinedLogs.Add(entry);
                if (_combinedLogs.Count > 2500) _combinedLogs.RemoveAt(0);
            }
            PushLogEntryToUi(w.Profile.Name, entry);
        }

        private static LogEntry CreateLogEntry(string tag, string line)
        {
            Color col = Theme.TextPrimary;
            if (line.Contains("❌") || line.Contains("[ERROR]") || line.Contains("GAGAL") || line.Contains("⛔"))
                col = Color.FromArgb(251, 113, 133);
            else if (line.Contains("✓") || line.Contains("✅") || line.Contains("Berhasil"))
                col = Color.FromArgb(52, 211, 153);
            else if (line.Contains("⚠️") || line.Contains("[UPDATE]") || line.Contains("[SETUP]"))
                col = Color.FromArgb(251, 191, 36);
            else if (line.Contains("[INFO]") || line.Contains("[AUTH]") || line.Contains("[IG]"))
                col = Color.FromArgb(96, 165, 250);

            return new LogEntry
            {
                Timestamp = DateTime.Now.ToString("HH:mm:ss"),
                WorkerTag = tag,
                Text = line,
                Color = col
            };
        }

        private void PushLogEntryToUi(string workerKey, LogEntry entry)
        {
            if (IsDisposed) return;
            if (InvokeRequired)
            {
                BeginInvoke((Action)(() => PushLogEntryToUi(workerKey, entry)));
                return;
            }

            bool matchesView = _showCombinedLogs
                || workerKey == "SYSTEM"
                || string.Equals(_selectedWorkerKey, workerKey, StringComparison.OrdinalIgnoreCase);

            if (!matchesView) return;

            if (_rtbLog.Lines.Length > 1500)
                _rtbLog.Clear();

            AppendEntryToRichTextBox(entry, _showCombinedLogs);
            _rtbLog.SelectionStart = _rtbLog.TextLength;
            _rtbLog.ScrollToCaret();
        }

        private void RenderSelectedLogView()
        {
            if (IsDisposed) return;
            _rtbLog.Clear();

            List<LogEntry> snapshot;
            string headerText = "Log Aktivitas";

            lock (_logLock)
            {
                if (_showCombinedLogs)
                {
                    headerText = "Log Gabungan (Semua Akun IG)";
                    snapshot = new List<LogEntry>(_combinedLogs);
                    if (_workspaceReady)
                        _lblLiveStatus.Text = "  Menampilkan log gabungan semua bot (" + CountRunningWorkers() + " aktif)";
                }
                else if (!string.IsNullOrEmpty(_selectedWorkerKey) && _workers.ContainsKey(_selectedWorkerKey))
                {
                    var w = _workers[_selectedWorkerKey];
                    headerText = "Log: " + w.Profile.TitleDisplay;
                    snapshot = new List<LogEntry>(w.Logs);
                    _lblLiveStatus.Text = "  [" + w.Profile.DisplayName + "] " + w.LiveStatus;
                }
                else
                {
                    snapshot = new List<LogEntry>(_combinedLogs);
                }
            }

            _lblLogHeader.Text = headerText;
            foreach (var entry in snapshot)
            {
                AppendEntryToRichTextBox(entry, _showCombinedLogs);
            }
            _rtbLog.SelectionStart = _rtbLog.TextLength;
            _rtbLog.ScrollToCaret();
        }

        private void AppendEntryToRichTextBox(LogEntry entry, bool includeTag)
        {
            _rtbLog.SelectionStart = _rtbLog.TextLength;
            _rtbLog.SelectionLength = 0;
            _rtbLog.SelectionColor = Theme.TextMuted;
            _rtbLog.AppendText("[" + entry.Timestamp + "] ");

            if (includeTag && !string.IsNullOrEmpty(entry.WorkerTag))
            {
                _rtbLog.SelectionColor = Color.FromArgb(167, 139, 250);
                _rtbLog.AppendText("[" + entry.WorkerTag + "] ");
            }

            _rtbLog.SelectionColor = entry.Color;
            _rtbLog.AppendText(entry.Text + Environment.NewLine);
        }

        private void ClearCurrentLogs()
        {
            lock (_logLock)
            {
                if (_showCombinedLogs)
                    _combinedLogs.Clear();
                else if (!string.IsNullOrEmpty(_selectedWorkerKey) && _workers.ContainsKey(_selectedWorkerKey))
                    _workers[_selectedWorkerKey].Logs.Clear();
            }
            _rtbLog.Clear();
        }

        private async Task OpenIgLoginDialogAsync()
        {
            await RefreshProfilesAsync();
            var list = new List<ProfileItem>();
            foreach (string k in _workerOrder) list.Add(_workers[k].Profile);

            using (var dlg = new IgLoginForm(_appDir, list, true))
            {
                if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrEmpty(dlg.SavedProfileLabel))
                {
                    AppendGlobalSystemLog("✓ Sesi Instagram \"" + dlg.SavedProfileLabel + "\" berhasil disimpan!");
                }
            }
            await RefreshProfilesAsync();
        }

        private void PromptAndChangeWebAccount()
        {
            if (CountRunningWorkers() > 0)
            {
                MessageBox.Show(this, "Hentikan semua bot terlebih dahulu sebelum mengganti akun Web.", "Bot Masih Aktif", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            string currentEmail = BotRuntime.ReadSessionEmail(_appDir);
            using (var dlg = new WebLoginForm(currentEmail))
            {
                if (dlg.ShowDialog(this) == DialogResult.OK)
                {
                    BotRuntime.SafeDelete(Path.Combine(_appDir, ".session.json"));
                    RefreshSessionBadge();
                    if (_workerOrder.Count > 0)
                    {
                        var target = !string.IsNullOrEmpty(_selectedWorkerKey) && _workers.ContainsKey(_selectedWorkerKey)
                            ? _workers[_selectedWorkerKey]
                            : _workers[_workerOrder[0]];
                        LaunchWorkerBackground(target, dlg.Email, dlg.Password);
                    }
                }
            }
        }

        private async Task CheckUpdateManualAsync()
        {
            if (CountRunningWorkers() > 0)
            {
                MessageBox.Show(this, "Bot sedang berjalan; auto-update berjalan otomatis di background saat antrean idle.", "Info", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            _isUpdating = true;
            UpdateGlobalHeaderBadge();
            _lblLiveStatus.Text = "  Memeriksa pembaruan bot dari GitHub...";

            await Task.Run(() =>
            {
                string updater = Path.Combine(_appDir, "updater.mjs");
                if (File.Exists(updater))
                {
                    BotRuntime.RunHiddenCapture(_nodeExe, "\"updater.mjs\"", _appDir, _nodeDir, line => AppendGlobalSystemLog(line));
                    BotRuntime.EnsureNpmDependencies(_appDir, _nodeDir, line => AppendGlobalSystemLog(line));
                }
            });

            _isUpdating = false;
            UpdateGlobalHeaderBadge();
            _lblLiveStatus.Text = "  Pengecekan update selesai.";
        }

        private async void MainForm_FormClosing(object sender, FormClosingEventArgs e)
        {
            if (CountRunningWorkers() > 0)
            {
                var res = MessageBox.Show(
                    this,
                    "Masih ada bot piket yang aktif berjalan.\nHentikan semua bot secara aman dan tutup aplikasi?",
                    "Konfirmasi Keluar",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question
                );
                if (res != DialogResult.Yes)
                {
                    e.Cancel = true;
                    return;
                }
                e.Cancel = true;
                await StopAllWorkersAsync();
                Close();
            }
        }
    }

    internal static class Program
    {
        private const string SingleInstanceMutexName = @"Local\BotPiketICONNET_SingleGuiInstance";
        private const int SwRestore = 9;

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr FindWindow(string lpClassName, string lpWindowName);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [STAThread]
        private static void Main(string[] args)
        {
            try { SetProcessDPIAware(); } catch { }
            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12 | (SecurityProtocolType)3072;
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            string appDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
            Directory.SetCurrentDirectory(appDir);

            string exeLoc = Assembly.GetExecutingAssembly().Location;
            string exeName = Path.GetFileNameWithoutExtension(exeLoc).ToLowerInvariant();
            bool loginMode = exeName.Contains("login") || HasFlag(args, "--login");
            bool smokeCheck = HasFlag(args, "--smoke-check");
            string cliProfile = ExtractProfileArg(args);

            Icon appIcon = null;
            try { appIcon = Icon.ExtractAssociatedIcon(exeLoc); } catch { }

            if (smokeCheck)
            {
                using (var form = new MainForm(appDir, cliProfile, appIcon))
                {
                    IntPtr handle = form.Handle;
                    if (handle == IntPtr.Zero) Environment.Exit(1);
                }
                using (var loginDlg = new IgLoginForm(appDir, BotRuntime.LoadProfiles(appDir, null), true))
                {
                    IntPtr h2 = loginDlg.Handle;
                    if (h2 == IntPtr.Zero) Environment.Exit(1);
                }
                return;
            }

            if (loginMode)
            {
                var profiles = BotRuntime.LoadProfiles(appDir, null);
                using (var dlg = new IgLoginForm(appDir, profiles))
                {
                    if (appIcon != null) dlg.Icon = appIcon;
                    Application.Run(dlg);
                }
                return;
            }

            bool createdNew;
            using (var mutex = new Mutex(true, SingleInstanceMutexName, out createdNew))
            {
                if (!createdNew)
                {
                    FocusExistingGuiWindow();
                    return;
                }
                Application.Run(new MainForm(appDir, cliProfile, appIcon));
            }
        }

        private static void FocusExistingGuiWindow()
        {
            try
            {
                EnumWindows((hWnd, lParam) =>
                {
                    var sb = new StringBuilder(256);
                    GetWindowText(hWnd, sb, sb.Capacity);
                    string title = sb.ToString();
                    if (title.StartsWith("Bot Piket ICONNET", StringComparison.Ordinal))
                    {
                        ShowWindow(hWnd, SwRestore);
                        SetForegroundWindow(hWnd);
                        return false;
                    }
                    return true;
                }, IntPtr.Zero);
            }
            catch { }
        }

        private static bool HasFlag(string[] args, string flag)
        {
            foreach (string a in args)
                if (string.Equals(a, flag, StringComparison.OrdinalIgnoreCase)) return true;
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
    }
}
