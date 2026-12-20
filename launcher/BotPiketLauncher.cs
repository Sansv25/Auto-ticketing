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
[assembly: AssemblyDescription("Aplikasi Desktop Bot Otomasi Tiket Piket ICONNET")]
[assembly: AssemblyCompany("ICONNET Balinusra")]
[assembly: AssemblyProduct("Bot Piket ICONNET")]
[assembly: AssemblyVersion("2.0.0.0")]
[assembly: AssemblyFileVersion("2.0.0.0")]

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
        public int LockPid { get; set; }

        public string ComboLabel
        {
            get
            {
                string igPart = !string.IsNullOrEmpty(IgUsername)
                    ? " (@" + IgUsername + ")"
                    : (!string.IsNullOrEmpty(IgUserId) ? " (IG-" + IgUserId.Substring(Math.Max(0, IgUserId.Length - 4)) + ")" : (Exists ? "" : " [Belum login IG]"));
                string lockPart = IsLocked ? " [AKTIF DI WINDOW LAIN]" : "";
                return DisplayName + igPart + lockPart;
            }
        }

        public string TitleDisplay
        {
            get
            {
                if (Name == "default")
                    return !string.IsNullOrEmpty(IgUsername) ? "@" + IgUsername + " (Utama)" : "Utama";
                return !string.IsNullOrEmpty(IgUsername) ? "@" + IgUsername + " (" + Name + ")" : Name;
            }
        }
    }

    internal static class Theme
    {
        public static readonly Color BgWindow = Color.FromArgb(15, 23, 42);       // #0F172A
        public static readonly Color BgCard = Color.FromArgb(30, 41, 59);         // #1E293B
        public static readonly Color BgSubCard = Color.FromArgb(22, 32, 50);      // #162032
        public static readonly Color BgLog = Color.FromArgb(10, 15, 28);          // #0A0F1C
        public static readonly Color BgInput = Color.FromArgb(15, 23, 42);
        public static readonly Color Border = Color.FromArgb(51, 65, 85);         // #334155
        public static readonly Color TextPrimary = Color.FromArgb(241, 245, 249); // #F1F5F9
        public static readonly Color TextMuted = Color.FromArgb(148, 163, 184);   // #94A3B8
        public static readonly Color Emerald = Color.FromArgb(16, 185, 129);      // #10B981
        public static readonly Color EmeraldDark = Color.FromArgb(6, 78, 59);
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
                wc.Headers.Add("User-Agent", "BotPiketICONNET-GUI/2.0");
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
                    wc.Headers.Add("User-Agent", "BotPiketICONNET-GUI/2.0");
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
            var list = new List<ProfileItem>();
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

            // Fallback cepat membaca folder profil langsung tanpa node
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

            // Split top-level array objects reliably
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
                    wc.Headers.Add("User-Agent", "BotPiketICONNET-GUI/2.0");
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
        private readonly ComboBox _cmbSlot;
        private readonly TextBox _txtNewSlot;
        private readonly Label _lblStatus;
        private readonly Button _btnOpenChrome;
        private bool _launching;

        public IgLoginForm(string appDir, List<ProfileItem> profiles)
        {
            _appDir = appDir;
            _profiles = profiles ?? new List<ProfileItem>();

            Text = "Login Akun Instagram (Multi-Akun) - ICONNET";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(460, 295);
            BackColor = Theme.BgCard;
            ForeColor = Theme.TextPrimary;
            Font = new Font("Segoe UI", 9.5f);

            var lblTitle = new Label
            {
                Text = "Login Akun Instagram Pelapor",
                Font = new Font("Segoe UI", 11.5f, FontStyle.Bold),
                Location = new Point(22, 18),
                AutoSize = true
            };

            var lblDesc = new Label
            {
                Text = "Pilih slot profil yang ingin dipakai atau buat slot baru untuk akun IG ke-2/ke-3.\nSetelah berhasil login di Chrome yang terbuka, tutup jendela Chrome tersebut.",
                ForeColor = Theme.TextMuted,
                Font = new Font("Segoe UI", 8.5f),
                Location = new Point(22, 46),
                Size = new Size(416, 36)
            };

            var lblSlot = new Label { Text = "Pilih Profil Instagram:", Location = new Point(22, 92), AutoSize = true };
            _cmbSlot = new ComboBox
            {
                Location = new Point(22, 114),
                Size = new Size(416, 28),
                DropDownStyle = ComboBoxStyle.DropDownList,
                BackColor = Theme.BgInput,
                ForeColor = Theme.TextPrimary
            };

            foreach (var p in _profiles)
            {
                _cmbSlot.Items.Add(p.ComboLabel);
            }
            _cmbSlot.Items.Add("+ Tambah Profil Akun Baru...");
            _cmbSlot.SelectedIndex = 0;

            var lblNew = new Label { Text = "Nama Slot Baru (contoh: akun2):", Location = new Point(22, 152), AutoSize = true, ForeColor = Theme.TextMuted };
            _txtNewSlot = new TextBox
            {
                Location = new Point(22, 174),
                Size = new Size(416, 28),
                BackColor = Theme.BgInput,
                ForeColor = Theme.TextPrimary,
                BorderStyle = BorderStyle.FixedSingle,
                Enabled = (_cmbSlot.SelectedIndex == _cmbSlot.Items.Count - 1)
            };

            _cmbSlot.SelectedIndexChanged += (s, e) =>
            {
                bool isNew = (_cmbSlot.SelectedIndex == _cmbSlot.Items.Count - 1);
                _txtNewSlot.Enabled = isNew;
                if (isNew) _txtNewSlot.Focus();
            };

            _lblStatus = new Label
            {
                Text = "",
                ForeColor = Theme.Amber,
                Font = new Font("Segoe UI", 8.5f, FontStyle.Bold),
                Location = new Point(22, 212),
                Size = new Size(416, 22)
            };

            var btnClose = new Button
            {
                Text = "Tutup",
                DialogResult = DialogResult.Cancel,
                Location = new Point(216, 244),
                Size = new Size(90, 34),
                FlatStyle = FlatStyle.Flat,
                BackColor = Theme.SlateBtn,
                ForeColor = Theme.TextPrimary,
                Cursor = Cursors.Hand
            };
            btnClose.FlatAppearance.BorderSize = 0;

            _btnOpenChrome = new Button
            {
                Text = "Buka Chrome untuk Login IG",
                Location = new Point(314, 244),
                Size = new Size(124, 34),
                FlatStyle = FlatStyle.Flat,
                BackColor = Theme.Blue,
                ForeColor = Color.White,
                Font = new Font("Segoe UI", 8.5f, FontStyle.Bold),
                Cursor = Cursors.Hand
            };
            _btnOpenChrome.FlatAppearance.BorderSize = 0;
            _btnOpenChrome.Click += async (s, e) => await LaunchChromeLoginAsync();

            Controls.AddRange(new Control[] { lblTitle, lblDesc, lblSlot, _cmbSlot, lblNew, _txtNewSlot, _lblStatus, btnClose, _btnOpenChrome });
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
            int idx = _cmbSlot.SelectedIndex;
            if (idx >= 0 && idx < _profiles.Count)
            {
                profileDir = _profiles[idx].Dir;
                displayLabel = _profiles[idx].DisplayName;
            }
            else
            {
                string raw = Regex.Replace(_txtNewSlot.Text.Trim(), @"[^a-zA-Z0-9._-]+", "_").Trim('.', '_', '-');
                if (string.IsNullOrEmpty(raw) || raw.Equals("default", StringComparison.OrdinalIgnoreCase) || raw.Equals("utama", StringComparison.OrdinalIgnoreCase))
                {
                    MessageBox.Show(this, "Masukkan nama profil baru yang valid (misal: akun2).", "Nama Profil Tidak Valid", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                if (raw.Length > 40) raw = raw.Substring(0, 40);
                profileDir = Path.Combine(_appDir, ".chrome_profiles", raw);
                displayLabel = raw;
            }

            Directory.CreateDirectory(profileDir);
            _launching = true;
            _btnOpenChrome.Enabled = false;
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
            _lblStatus.ForeColor = Theme.Emerald;
            _lblStatus.Text = "✓ Sesi Instagram \"" + displayLabel + "\" tersimpan!";
            DialogResult = DialogResult.OK;
        }
    }

    internal sealed class MainForm : Form
    {
        private readonly string _appDir;
        private readonly string _initialProfileArg;

        private string _nodeExe;
        private string _nodeDir;
        private List<ProfileItem> _profiles = new List<ProfileItem>();

        private Process _activeBotProc;
        private volatile bool _isBotRunning;
        private volatile bool _stopRequested;

        // UI Controls
        private Label _lblStatusBadge;
        private Label _lblWebAccount;
        private Label _lblIgAccount;
        private Label _lblLiveStatus;
        private ComboBox _cmbProfile;
        private Button _btnRefreshProfiles;
        private Button _btnLoginIg;
        private Button _btnWebLogin;
        private Button _btnStart;
        private Button _btnStop;
        private Button _btnUpdate;
        private Button _btnOpenWeb;
        private Button _btnClearLog;
        private RichTextBox _rtbLog;

        public MainForm(string appDir, string initialProfileArg, Icon appIcon)
        {
            _appDir = appDir;
            _initialProfileArg = initialProfileArg ?? "";

            Text = "Bot Piket ICONNET — Desktop Controller";
            MinimumSize = new Size(780, 560);
            Size = new Size(920, 640);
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
                Height = 72,
                BackColor = Theme.BgCard,
                Padding = new Padding(18, 12, 18, 12)
            };

            var lblTitle = new Label
            {
                Text = "Bot Piket ICONNET",
                Font = new Font("Segoe UI", 14.5f, FontStyle.Bold),
                ForeColor = Theme.TextPrimary,
                Location = new Point(18, 12),
                AutoSize = true
            };

            var lblSub = new Label
            {
                Text = "Otomasi Pelaporan Tiket Instagram DM • PT Indonesia Comnets Plus (Balinusra)",
                Font = new Font("Segoe UI", 8.5f),
                ForeColor = Theme.TextMuted,
                Location = new Point(18, 40),
                AutoSize = true
            };

            _lblStatusBadge = new Label
            {
                Text = "⚪ Menyiapkan...",
                Font = new Font("Segoe UI", 9f, FontStyle.Bold),
                BackColor = Theme.SlateBtn,
                ForeColor = Theme.TextPrimary,
                AutoSize = false,
                Size = new Size(210, 32),
                TextAlign = ContentAlignment.MiddleCenter,
                Anchor = AnchorStyles.Top | AnchorStyles.Right,
                Location = new Point(680, 20)
            };

            pnlHeader.Controls.AddRange(new Control[] { lblTitle, lblSub, _lblStatusBadge });

            // 2. Account & Profile Strip
            var pnlMeta = new Panel
            {
                Dock = DockStyle.Top,
                Height = 96,
                BackColor = Theme.BgSubCard,
                Padding = new Padding(18, 10, 18, 10)
            };

            var lblWebPrefix = new Label
            {
                Text = "Akun Web Absen:",
                ForeColor = Theme.TextMuted,
                Font = new Font("Segoe UI", 8.5f),
                Location = new Point(18, 14),
                AutoSize = true
            };

            _lblWebAccount = new Label
            {
                Text = "Memeriksa...",
                ForeColor = Theme.TextPrimary,
                Font = new Font("Segoe UI", 9f, FontStyle.Bold),
                Location = new Point(125, 13),
                Size = new Size(270, 22)
            };

            _btnWebLogin = MakeSmallButton("Login / Ganti Akun Web", Theme.SlateBtn, new Point(400, 9), new Size(155, 28));
            _btnWebLogin.Click += (s, e) => PromptAndSaveOrClearSession();

            var lblIgPrefix = new Label
            {
                Text = "Instagram Aktif:",
                ForeColor = Theme.TextMuted,
                Font = new Font("Segoe UI", 8.5f),
                Location = new Point(575, 14),
                AutoSize = true
            };

            _lblIgAccount = new Label
            {
                Text = "-",
                ForeColor = Theme.Emerald,
                Font = new Font("Segoe UI", 9f, FontStyle.Bold),
                Location = new Point(672, 13),
                Size = new Size(210, 22),
                Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right
            };

            var lblProfilePrefix = new Label
            {
                Text = "Profil Chrome IG:",
                ForeColor = Theme.TextMuted,
                Font = new Font("Segoe UI", 8.5f),
                Location = new Point(18, 56),
                AutoSize = true
            };

            _cmbProfile = new ComboBox
            {
                Location = new Point(125, 51),
                Size = new Size(340, 28),
                DropDownStyle = ComboBoxStyle.DropDownList,
                BackColor = Theme.BgInput,
                ForeColor = Theme.TextPrimary
            };

            _btnRefreshProfiles = MakeSmallButton("↻ Refresh", Theme.SlateBtn, new Point(473, 50), new Size(82, 28));
            _btnRefreshProfiles.Click += async (s, e) => await RefreshProfilesAsync();

            _btnLoginIg = MakeSmallButton("Login / Tambah Akun IG", Theme.Blue, new Point(563, 50), new Size(165, 28));
            _btnLoginIg.Click += async (s, e) => await OpenIgLoginDialogAsync();

            pnlMeta.Controls.AddRange(new Control[]
            {
                lblWebPrefix, _lblWebAccount, _btnWebLogin,
                lblIgPrefix, _lblIgAccount,
                lblProfilePrefix, _cmbProfile, _btnRefreshProfiles, _btnLoginIg
            });

            // 3. Action Buttons Toolbar
            var pnlActions = new Panel
            {
                Dock = DockStyle.Top,
                Height = 56,
                BackColor = Theme.BgWindow,
                Padding = new Padding(18, 10, 18, 8)
            };

            _btnStart = MakeActionButton("▶  Mulai Bot Piket", Theme.Emerald, new Point(18, 10), new Size(168, 36));
            _btnStart.Enabled = false;
            _btnStart.Click += async (s, e) => await StartBotAsync();

            _btnStop = MakeActionButton("■  Hentikan Bot", Theme.Rose, new Point(196, 10), new Size(146, 36));
            _btnStop.Enabled = false;
            _btnStop.Click += async (s, e) => await StopBotAsync();

            _btnUpdate = MakeActionButton("⟳  Cek Update", Theme.SlateBtn, new Point(352, 10), new Size(130, 36));
            _btnUpdate.Enabled = false;
            _btnUpdate.Click += async (s, e) => await CheckUpdateManualAsync();

            _btnOpenWeb = MakeActionButton("🌐  Buka Web Tiket", Theme.Blue, new Point(492, 10), new Size(154, 36));
            _btnOpenWeb.Click += (s, e) =>
            {
                try { Process.Start(new ProcessStartInfo(BotRuntime.WebTicketingUrl) { UseShellExecute = true }); } catch { }
            };

            _btnClearLog = MakeActionButton("Bersihkan Log", Theme.SlateBtn, new Point(772, 10), new Size(116, 36));
            _btnClearLog.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            _btnClearLog.Click += (s, e) => { _rtbLog.Clear(); };

            pnlActions.Controls.AddRange(new Control[] { _btnStart, _btnStop, _btnUpdate, _btnOpenWeb, _btnClearLog });

            // 4. Live Status Highlight Bar
            var pnlLiveBar = new Panel
            {
                Dock = DockStyle.Top,
                Height = 36,
                BackColor = Theme.BgCard,
                Padding = new Padding(18, 6, 18, 6)
            };
            var accentStrip = new Panel { Dock = DockStyle.Left, Width = 5, BackColor = Theme.Emerald };
            _lblLiveStatus = new Label
            {
                Dock = DockStyle.Fill,
                Text = "  Menyiapkan aplikasi...",
                ForeColor = Theme.TextPrimary,
                Font = new Font("Segoe UI", 9f, FontStyle.Bold),
                TextAlign = ContentAlignment.MiddleLeft
            };
            pnlLiveBar.Controls.Add(_lblLiveStatus);
            pnlLiveBar.Controls.Add(accentStrip);

            // 5. Log Viewer Container
            var pnlLogContainer = new Panel
            {
                Dock = DockStyle.Fill,
                Padding = new Padding(18, 10, 18, 14),
                BackColor = Theme.BgWindow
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
            pnlLogContainer.Controls.Add(_rtbLog);

            // Add controls in reverse Dock order for Dock.Fill + Dock.Top stacking
            Controls.Add(pnlLogContainer);
            Controls.Add(pnlLiveBar);
            Controls.Add(pnlActions);
            Controls.Add(pnlMeta);
            Controls.Add(pnlHeader);
        }

        private Button MakeActionButton(string text, Color bg, Point loc, Size size)
        {
            var btn = new Button
            {
                Text = text,
                Location = loc,
                Size = size,
                FlatStyle = FlatStyle.Flat,
                BackColor = bg,
                ForeColor = Color.White,
                Font = new Font("Segoe UI", 9f, FontStyle.Bold),
                Cursor = Cursors.Hand
            };
            btn.FlatAppearance.BorderSize = 0;
            return btn;
        }

        private Button MakeSmallButton(string text, Color bg, Point loc, Size size)
        {
            var btn = new Button
            {
                Text = text,
                Location = loc,
                Size = size,
                FlatStyle = FlatStyle.Flat,
                BackColor = bg,
                ForeColor = Color.White,
                Font = new Font("Segoe UI", 8.5f, FontStyle.Bold),
                Cursor = Cursors.Hand
            };
            btn.FlatAppearance.BorderSize = 0;
            return btn;
        }

        private async Task InitializeWorkspaceAsync()
        {
            SetBadge("🟡 Menyiapkan...", Theme.Amber, Color.Black);
            SetLiveStatus("Memeriksa runtime Node.js & skrip bot...");

            RefreshSessionBadge();

            await Task.Run(() =>
            {
                BotRuntime.EnsureCoreScripts(_appDir, AppendLog);
                _nodeExe = BotRuntime.EnsureNodeRuntime(_appDir, true, AppendLog);
                if (!string.IsNullOrEmpty(_nodeExe))
                {
                    _nodeDir = Path.GetDirectoryName(_nodeExe) ?? _appDir;
                    BotRuntime.EnsureNpmDependencies(_appDir, _nodeDir, AppendLog);
                }
            });

            if (string.IsNullOrEmpty(_nodeExe))
            {
                SetBadge("🔴 Runtime Gagal", Theme.Rose, Color.White);
                SetLiveStatus("Node.js tidak tersedia dan gagal diunduh.");
                return;
            }

            await RefreshProfilesAsync();

            _btnStart.Enabled = true;
            _btnUpdate.Enabled = true;
            SetBadge("⚪ Siap Dijalankan", Theme.SlateBtn, Theme.TextPrimary);
            SetLiveStatus("Siap. Pilih profil Instagram lalu klik \"Mulai Bot Piket\".");
            AppendLog("✓ Launcher siap. Folder kerja: " + _appDir);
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
                _lblWebAccount.Text = "Belum Login Web";
                _lblWebAccount.ForeColor = Theme.Amber;
            }
        }

        private async Task RefreshProfilesAsync()
        {
            var items = await Task.Run(() => BotRuntime.LoadProfiles(_appDir, _nodeExe));
            _profiles = items;

            string prevName = GetSelectedProfileName();
            string targetName = !string.IsNullOrEmpty(prevName) ? prevName : _initialProfileArg;

            _cmbProfile.Items.Clear();
            int selIdx = 0;
            for (int i = 0; i < _profiles.Count; i++)
            {
                _cmbProfile.Items.Add(_profiles[i].ComboLabel);
                if (!string.IsNullOrEmpty(targetName) && _profiles[i].Name.Equals(targetName, StringComparison.OrdinalIgnoreCase))
                    selIdx = i;
            }
            if (_cmbProfile.Items.Count > 0)
                _cmbProfile.SelectedIndex = selIdx;

            if (_profiles.Count > 0 && selIdx < _profiles.Count)
            {
                var p = _profiles[selIdx];
                _lblIgAccount.Text = !string.IsNullOrEmpty(p.IgUsername) ? "@" + p.IgUsername : (p.Exists ? p.DisplayName : "Belum Login IG");
            }
        }

        private ProfileItem GetSelectedProfile()
        {
            int idx = _cmbProfile.SelectedIndex;
            if (idx >= 0 && idx < _profiles.Count) return _profiles[idx];
            return _profiles.Count > 0 ? _profiles[0] : new ProfileItem { Name = "default", DisplayName = "Utama", Dir = Path.Combine(_appDir, ".chrome_profile") };
        }

        private string GetSelectedProfileName()
        {
            int idx = _cmbProfile.SelectedIndex;
            if (idx >= 0 && idx < _profiles.Count) return _profiles[idx].Name;
            return "";
        }

        private async Task OpenIgLoginDialogAsync()
        {
            await RefreshProfilesAsync();
            using (var dlg = new IgLoginForm(_appDir, _profiles))
            {
                dlg.ShowDialog(this);
            }
            await RefreshProfilesAsync();
        }

        private void PromptAndSaveOrClearSession()
        {
            if (_isBotRunning)
            {
                MessageBox.Show(this, "Hentikan bot terlebih dahulu sebelum mengganti akun Web.", "Bot Sedang Berjalan", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            string currentEmail = BotRuntime.ReadSessionEmail(_appDir);
            using (var dlg = new WebLoginForm(currentEmail))
            {
                if (dlg.ShowDialog(this) == DialogResult.OK)
                {
                    BotRuntime.SafeDelete(Path.Combine(_appDir, ".session.json"));
                    RefreshSessionBadge();
                    var startTask = StartBotWithCredentialsAsync(dlg.Email, dlg.Password);
                    if (startTask == null) return;
                }
            }
        }

        private async Task CheckUpdateManualAsync()
        {
            if (_isBotRunning)
            {
                AppendLog("ℹ️ Bot sedang berjalan; auto-update otomatis aktif saat antrean idle.");
                return;
            }
            _btnUpdate.Enabled = false;
            _btnStart.Enabled = false;
            SetLiveStatus("Memeriksa pembaruan bot dari GitHub...");
            await Task.Run(() =>
            {
                string updater = Path.Combine(_appDir, "updater.mjs");
                if (File.Exists(updater))
                {
                    BotRuntime.RunHiddenCapture(_nodeExe, "\"updater.mjs\"", _appDir, _nodeDir, AppendLog);
                    BotRuntime.EnsureNpmDependencies(_appDir, _nodeDir, AppendLog);
                }
            });
            _btnUpdate.Enabled = true;
            _btnStart.Enabled = true;
            SetLiveStatus("Pengecekan update selesai.");
        }

        private async Task StartBotAsync()
        {
            if (_isBotRunning) return;

            await RefreshProfilesAsync();
            var prof = GetSelectedProfile();

            if (!prof.Exists && _profiles.Count == 1)
            {
                var askIg = MessageBox.Show(
                    this,
                    "Profil Instagram belum pernah login di folder ini.\nApakah Anda ingin login akun Instagram terlebih dahulu?",
                    "Login Instagram Diperlukan",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question
                );
                if (askIg == DialogResult.Yes)
                {
                    await OpenIgLoginDialogAsync();
                    await RefreshProfilesAsync();
                    prof = GetSelectedProfile();
                }
            }

            if (prof.IsLocked)
            {
                MessageBox.Show(
                    this,
                    "Profil \"" + prof.DisplayName + "\" sedang aktif di jendela lain. Pilih profil IG lain atau tutup bot lama.",
                    "Profil Sedang Dipakai",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning
                );
                return;
            }

            string email = "";
            string password = "";
            string existingSessionEmail = BotRuntime.ReadSessionEmail(_appDir);
            if (string.IsNullOrEmpty(existingSessionEmail))
            {
                using (var dlg = new WebLoginForm(""))
                {
                    if (dlg.ShowDialog(this) != DialogResult.OK)
                    {
                        AppendLog("⚠️ Start dibatalkan karena akun Web Absen belum login.");
                        return;
                    }
                    email = dlg.Email;
                    password = dlg.Password;
                }
            }

            await StartBotWithCredentialsAsync(email, password);
        }

        private async Task StartBotWithCredentialsAsync(string authEmail, string authPassword)
        {
            if (_isBotRunning) return;
            var prof = GetSelectedProfile();

            _isBotRunning = true;
            _stopRequested = false;
            _btnStart.Enabled = false;
            _btnUpdate.Enabled = false;
            _cmbProfile.Enabled = false;
            _btnWebLogin.Enabled = false;
            _btnStop.Enabled = true;

            Text = "Bot Piket ICONNET — [" + prof.TitleDisplay + "]";
            SetBadge("🟡 Memulai Bot...", Theme.Amber, Color.Black);
            SetLiveStatus("Memeriksa update & menjalankan bot (" + prof.TitleDisplay + ")...");

            string emailOnce = authEmail;
            string passOnce = authPassword;

            await Task.Run(() =>
            {
                while (!_stopRequested)
                {
                    string updater = Path.Combine(_appDir, "updater.mjs");
                    if (File.Exists(updater))
                    {
                        BotRuntime.RunHiddenCapture(_nodeExe, "\"updater.mjs\"", _appDir, _nodeDir, AppendLog);
                        BotRuntime.EnsureNpmDependencies(_appDir, _nodeDir, AppendLog);
                    }

                    var psi = new ProcessStartInfo
                    {
                        FileName = _nodeExe,
                        Arguments = "\"runner.mjs\" --profile=\"" + prof.Name + "\"",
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
                            AppendLog("❌ Gagal menjalankan node runner.mjs.");
                            break;
                        }

                        _activeBotProc = proc;
                        proc.OutputDataReceived += (s, e) => { if (e.Data != null) HandleRunnerOutputLine(e.Data); };
                        proc.ErrorDataReceived += (s, e) => { if (e.Data != null) HandleRunnerOutputLine(e.Data); };
                        proc.BeginOutputReadLine();
                        proc.BeginErrorReadLine();
                        proc.WaitForExit();

                        int code = proc.ExitCode;
                        _activeBotProc = null;

                        if (!_stopRequested && code == BotRuntime.RestartExitCode)
                        {
                            AppendLog("🔄 [UPDATE] Memuat ulang bot dengan versi terbaru...");
                            Thread.Sleep(1500);
                            continue;
                        }

                        AppendLog("ℹ️ Bot berhenti (kode keluar: " + code + ").");
                        break;
                    }
                }
            });

            _isBotRunning = false;
            _activeBotProc = null;
            _btnStart.Enabled = true;
            _btnUpdate.Enabled = true;
            _cmbProfile.Enabled = true;
            _btnWebLogin.Enabled = true;
            _btnStop.Enabled = false;
            Text = "Bot Piket ICONNET — Desktop Controller";

            if (_stopRequested)
            {
                SetBadge("⚪ Dihentikan", Theme.SlateBtn, Theme.TextPrimary);
                SetLiveStatus("Bot dihentikan oleh pengguna.");
            }
            else
            {
                SetBadge("🔴 Berhenti", Theme.Rose, Color.White);
                SetLiveStatus("Bot berhenti. Cek log di bawah untuk detail.");
            }
            RefreshSessionBadge();
            await RefreshProfilesAsync();
        }

        private async Task StopBotAsync()
        {
            if (!_isBotRunning) return;
            _stopRequested = true;
            _btnStop.Enabled = false;
            SetBadge("🟡 Menghentikan...", Theme.Amber, Color.Black);
            SetLiveStatus("Menutup bot & menandai status Offline di server...");
            AppendLog("🛑 Menghentikan bot secara aman...");

            var proc = _activeBotProc;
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

        private void HandleRunnerOutputLine(string rawLine)
        {
            if (rawLine == null) return;
            string line = rawLine.TrimEnd('\r', '\n');

            if (line.StartsWith("[GUI_STATUS] "))
            {
                string st = line.Substring("[GUI_STATUS] ".Length).Trim();
                SetLiveStatus(st);
                if (st.Contains("Memantau") || st.Contains("Menunggu antrean"))
                    SetBadge("🟢 Bot Aktif Online", Theme.Emerald, Color.White);
                else if (st.Contains("Memproses") || st.Contains("Membalas") || st.Contains("Mengetik"))
                    SetBadge("🔵 Memproses Tiket", Theme.Blue, Color.White);
                else if (st.Contains("⚠️") || st.Contains("Belum login"))
                    SetBadge("🟡 Perhatian", Theme.Amber, Color.Black);
                return;
            }

            if (line.StartsWith("[GUI_META] "))
            {
                string meta = line.Substring("[GUI_META] ".Length);
                if (meta.StartsWith("email="))
                {
                    string em = meta.Substring("email=".Length).Trim();
                    BeginInvoke((Action)(() =>
                    {
                        _lblWebAccount.Text = string.IsNullOrEmpty(em) ? "Aktif" : em;
                        _lblWebAccount.ForeColor = Theme.Emerald;
                    }));
                }
                else if (meta.StartsWith("ig="))
                {
                    string ig = meta.Substring("ig=".Length).Trim();
                    BeginInvoke((Action)(() =>
                    {
                        _lblIgAccount.Text = "@" + ig;
                        _lblIgAccount.ForeColor = Theme.Emerald;
                    }));
                }
                return;
            }

            if (line.Contains("Bot Piket Online") || line.Contains("Memantau antrean"))
                SetBadge("🟢 Bot Aktif Online", Theme.Emerald, Color.White);
            else if (line.Contains("Gagal login Neon Auth") || line.Contains("Kedaluwarsa"))
            {
                BotRuntime.SafeDelete(Path.Combine(_appDir, ".session.json"));
                BeginInvoke((Action)RefreshSessionBadge);
                SetBadge("🔴 Login Web Gagal", Theme.Rose, Color.White);
            }

            if (!string.IsNullOrWhiteSpace(line))
                AppendLog(line);
        }

        private void SetBadge(string text, Color bg, Color fg)
        {
            if (IsDisposed) return;
            if (InvokeRequired)
            {
                BeginInvoke((Action)(() => SetBadge(text, bg, fg)));
                return;
            }
            _lblStatusBadge.Text = text;
            _lblStatusBadge.BackColor = bg;
            _lblStatusBadge.ForeColor = fg;
        }

        private void SetLiveStatus(string text)
        {
            if (IsDisposed) return;
            if (InvokeRequired)
            {
                BeginInvoke((Action)(() => SetLiveStatus(text)));
                return;
            }
            _lblLiveStatus.Text = "  " + text;
        }

        private void AppendLog(string line)
        {
            if (IsDisposed || string.IsNullOrEmpty(line)) return;
            if (InvokeRequired)
            {
                BeginInvoke((Action)(() => AppendLog(line)));
                return;
            }

            if (_rtbLog.Lines.Length > 1500)
            {
                _rtbLog.Clear();
            }

            Color col = Theme.TextPrimary;
            if (line.Contains("❌") || line.Contains("[ERROR]") || line.Contains("GAGAL") || line.Contains("⛔"))
                col = Color.FromArgb(251, 113, 133); // rose-400
            else if (line.Contains("✓") || line.Contains("✅") || line.Contains("Berhasil"))
                col = Color.FromArgb(52, 211, 153);  // emerald-400
            else if (line.Contains("⚠️") || line.Contains("[UPDATE]") || line.Contains("[SETUP]"))
                col = Color.FromArgb(251, 191, 36);  // amber-400
            else if (line.Contains("[INFO]") || line.Contains("[AUTH]") || line.Contains("[IG]"))
                col = Color.FromArgb(96, 165, 250);  // blue-400

            string stamp = "[" + DateTime.Now.ToString("HH:mm:ss") + "] ";
            _rtbLog.SelectionStart = _rtbLog.TextLength;
            _rtbLog.SelectionLength = 0;
            _rtbLog.SelectionColor = Theme.TextMuted;
            _rtbLog.AppendText(stamp);

            _rtbLog.SelectionColor = col;
            _rtbLog.AppendText(line + Environment.NewLine);
            _rtbLog.SelectionStart = _rtbLog.TextLength;
            _rtbLog.ScrollToCaret();
        }

        private async void MainForm_FormClosing(object sender, FormClosingEventArgs e)
        {
            if (_isBotRunning && !_stopRequested)
            {
                var res = MessageBox.Show(
                    this,
                    "Bot Piket masih sedang berjalan.\nHentikan bot secara aman dan tutup aplikasi?",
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
                await StopBotAsync();
                Close();
            }
        }
    }

    internal static class Program
    {
        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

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
                    // Verify form construction, DPI scaling, and controls without blocking
                    IntPtr handle = form.Handle;
                    if (handle == IntPtr.Zero) Environment.Exit(1);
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

            Application.Run(new MainForm(appDir, cliProfile, appIcon));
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
