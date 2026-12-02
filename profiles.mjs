import fs from 'fs';
import os from 'os';
import path from 'path';
import readline from 'readline';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_PROFILE_NAME = 'default';
const LOCK_FILENAME = '.bot_lock.json';
const BOT_ID_FILENAME = '.bot_id';
const IG_INFO_FILENAME = '.ig_info.json';

/** Normalizes a custom profile slot name into a safe single directory name. */
export function sanitizeProfileName(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed.toLowerCase() === DEFAULT_PROFILE_NAME || trimmed.toLowerCase() === 'utama') {
    return DEFAULT_PROFILE_NAME;
  }
  const cleaned = trimmed
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 40);
  if (!cleaned || cleaned.toLowerCase() === DEFAULT_PROFILE_NAME || cleaned.toLowerCase() === 'utama') {
    return DEFAULT_PROFILE_NAME;
  }
  return cleaned;
}

/** Resolves the selected profile name from CLI args (--profile=...) or BOT_PROFILE env. */
export function resolveSelectedProfileName(argv = process.argv, env = process.env) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] || '';
    if (arg.startsWith('--profile=')) {
      return sanitizeProfileName(arg.slice('--profile='.length));
    }
    if (arg === '--profile' && argv[i + 1]) {
      return sanitizeProfileName(argv[i + 1]);
    }
  }
  if (env.BOT_PROFILE) {
    return sanitizeProfileName(env.BOT_PROFILE);
  }
  return DEFAULT_PROFILE_NAME;
}

export function getProfilesBaseDir(baseDir = __dirname) {
  return path.resolve(baseDir, '.chrome_profiles');
}

/** Resolves the Chrome userDataDir for the given profile slot (preserving legacy default paths). */
export function getProfileDir(profileName = DEFAULT_PROFILE_NAME, baseDir = __dirname) {
  const slot = sanitizeProfileName(profileName);
  if (slot !== DEFAULT_PROFILE_NAME) {
    return path.resolve(getProfilesBaseDir(baseDir), slot);
  }

  const portableProfile = path.resolve(baseDir, '.chrome_profile');
  if (fs.existsSync(portableProfile)) {
    return portableProfile;
  }
  const externalProfile = 'D:\\otomasi\\Auto tiket\\.chrome_instagram_profile';
  if (fs.existsSync(externalProfile)) {
    return externalProfile;
  }
  const localProfile = path.resolve(baseDir, '..', '.chrome_instagram_profile');
  if (fs.existsSync(localProfile)) {
    return localProfile;
  }
  return portableProfile;
}

/** Checks whether a local OS process ID is still running. */
export function isPidRunning(pid) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) return false;
  try {
    process.kill(numPid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/** Checks whether Windows Chrome is actively holding an exclusive lock on <profileDir>/lockfile. */
export function isChromeProfileInUse(profileDir) {
  const chromeLockFile = path.join(profileDir, 'lockfile');
  if (!fs.existsSync(chromeLockFile)) return false;
  try {
    const fd = fs.openSync(chromeLockFile, 'r+');
    fs.closeSync(fd);
    return false;
  } catch (err) {
    return err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES';
  }
}

/** Reads active lock info for a profile dir, cleaning up stale locks from crashed runs. */
export function readProfileLock(profileDir) {
  const lockFile = path.join(profileDir, LOCK_FILENAME);
  if (fs.existsSync(lockFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(lockFile, 'utf-8'));
      if (raw && isPidRunning(raw.pid)) {
        return { locked: true, source: 'bot', ...raw };
      }
      try {
        fs.unlinkSync(lockFile);
      } catch { }
    } catch {
      try {
        fs.unlinkSync(lockFile);
      } catch { }
    }
  }

  if (isChromeProfileInUse(profileDir)) {
    return { locked: true, source: 'chrome', pid: null };
  }

  return { locked: false };
}

/** Acquires an exclusive PID lock inside profileDir to prevent double-launching one Chrome profile. */
export function acquireProfileLock(profileDir, meta = {}) {
  const existing = readProfileLock(profileDir);
  if (existing.locked && Number(existing.pid) !== process.pid) {
    return { ok: false, lock: existing };
  }
  fs.mkdirSync(profileDir, { recursive: true });
  const lockFile = path.join(profileDir, LOCK_FILENAME);
  const payload = {
    pid: process.pid,
    profile: meta.profile || DEFAULT_PROFILE_NAME,
    bot_id: meta.botId || null,
    hostname: os.hostname(),
    started_at: new Date().toISOString(),
  };
  fs.writeFileSync(lockFile, JSON.stringify(payload, null, 2), 'utf-8');
  return { ok: true, lock: payload };
}

/** Releases the profile lock only if it belongs to the current process PID. */
export function releaseProfileLock(profileDir) {
  if (!profileDir) return;
  const lockFile = path.join(profileDir, LOCK_FILENAME);
  if (!fs.existsSync(lockFile)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(lockFile, 'utf-8'));
    if (!raw?.pid || Number(raw.pid) === process.pid) {
      fs.unlinkSync(lockFile);
    }
  } catch { }
}

/** Returns a persistent unique bot_id isolated per profile slot. */
export function getProfileBotId(profileDir, profileName = DEFAULT_PROFILE_NAME, baseDir = __dirname) {
  const slot = sanitizeProfileName(profileName);
  const profileBotIdFile = path.join(profileDir, BOT_ID_FILENAME);
  const rootBotIdFile = path.resolve(baseDir, BOT_ID_FILENAME);

  try {
    if (fs.existsSync(profileBotIdFile)) {
      const saved = fs.readFileSync(profileBotIdFile, 'utf-8').trim();
      if (saved) return saved;
    }
  } catch { }

  // Pertahankan bot_id lama di root untuk slot default agar tidak membuat row duplikat
  if (slot === DEFAULT_PROFILE_NAME) {
    try {
      if (fs.existsSync(rootBotIdFile)) {
        const legacyId = fs.readFileSync(rootBotIdFile, 'utf-8').trim();
        if (legacyId) {
          try {
            fs.mkdirSync(profileDir, { recursive: true });
            fs.writeFileSync(profileBotIdFile, legacyId, 'utf-8');
          } catch { }
          return legacyId;
        }
      }
    } catch { }
  }

  const cleanHost = (os.hostname() || 'pc')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 18);
  const cleanSlot = slot
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 12);
  const rand = Math.random().toString(36).slice(2, 8);
  const newId =
    slot === DEFAULT_PROFILE_NAME
      ? `bot_${cleanHost || 'pc'}_${rand}`
      : `bot_${cleanHost || 'pc'}_${cleanSlot || 'akun'}_${rand}`;

  try {
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(profileBotIdFile, newId, 'utf-8');
    if (slot === DEFAULT_PROFILE_NAME && !fs.existsSync(rootBotIdFile)) {
      fs.writeFileSync(rootBotIdFile, newId, 'utf-8');
    }
  } catch { }
  return newId;
}

export function readProfileIgInfo(profileDir) {
  const infoFile = path.join(profileDir, IG_INFO_FILENAME);
  if (!fs.existsSync(infoFile)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(infoFile, 'utf-8'));
    if (parsed && (parsed.ig_username || parsed.ig_user_id)) {
      return parsed;
    }
  } catch { }
  return null;
}

export function saveProfileIgInfo(profileDir, { igUserId, igUsername }) {
  if (!profileDir || (!igUserId && !igUsername)) return;
  try {
    fs.mkdirSync(profileDir, { recursive: true });
    const infoFile = path.join(profileDir, IG_INFO_FILENAME);
    const existing = readProfileIgInfo(profileDir) || {};
    const payload = {
      ig_user_id: igUserId || existing.ig_user_id || null,
      ig_username: igUsername || existing.ig_username || null,
      updated_at: new Date().toISOString(),
    };
    fs.writeFileSync(infoFile, JSON.stringify(payload, null, 2), 'utf-8');
  } catch { }
}

/** Lists all configured Chrome profiles (default + .chrome_profiles/*) with metadata and lock state. */
export function listProfiles(baseDir = __dirname) {
  const results = [];
  const defaultDir = getProfileDir(DEFAULT_PROFILE_NAME, baseDir);
  const extraBaseDir = getProfilesBaseDir(baseDir);

  let extraDirs = [];
  if (fs.existsSync(extraBaseDir)) {
    try {
      extraDirs = fs
        .readdirSync(extraBaseDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => d.name)
        .sort((a, b) => a.localeCompare(b));
    } catch { }
  }

  // Sertakan slot utama (.chrome_profile) selalu sebagai pilihan #1 agar konsisten
  const defaultIg = readProfileIgInfo(defaultDir);
  const defaultLock = readProfileLock(defaultDir);
  results.push({
    name: DEFAULT_PROFILE_NAME,
    displayName: 'Profil Utama',
    dir: defaultDir,
    exists: fs.existsSync(defaultDir),
    igInfo: defaultIg,
    lock: defaultLock,
  });

  for (const name of extraDirs) {
    const dir = path.resolve(extraBaseDir, name);
    results.push({
      name,
      displayName: name,
      dir,
      exists: true,
      igInfo: readProfileIgInfo(dir),
      lock: readProfileLock(dir),
    });
  }

  return results;
}

function formatProfileLine(p, idx) {
  const igTag = p.igInfo?.ig_username
    ? ` (@${p.igInfo.ig_username})`
    : p.igInfo?.ig_user_id
    ? ` (IG ID ${p.igInfo.ig_user_id.slice(-4)})`
    : p.exists
    ? ''
    : ' [Belum login]';
  const statusTag = p.lock?.locked
    ? p.lock.pid
      ? ` [SEDANG JALAN - PID ${p.lock.pid}]`
      : ' [SEDANG JALAN - Chrome aktif]'
    : p.exists
    ? ' [SIAP]'
    : '';
  return `  [${idx + 1}] ${p.displayName}${igTag}${statusTag}`;
}

function writeBatchEnvFile(outPath, vars) {
  if (!outPath) return;
  const lines = ['@echo off'];
  for (const [k, v] of Object.entries(vars)) {
    const safeVal = String(v ?? '').replace(/[\r\n"&|<>^]/g, '');
    lines.push(`set "${k}=${safeVal}"`);
  }
  fs.writeFileSync(outPath, lines.join('\r\n') + '\r\n', 'utf-8');
}

function parseCliArgs(argv) {
  const args = {};
  for (const raw of argv) {
    if (raw.startsWith('--')) {
      const eq = raw.indexOf('=');
      if (eq !== -1) {
        args[raw.slice(2, eq)] = raw.slice(eq + 1);
      } else {
        args[raw.slice(2)] = true;
      }
    }
  }
  return args;
}

async function runLoginSelector(outPath) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

  try {
    const profiles = listProfiles(__dirname);
    console.log('Daftar profil Instagram yang tersedia:');
    profiles.forEach((p, idx) => console.log(formatProfileLine(p, idx)));
    console.log(`  [+] Tambah / buat profil akun Instagram baru`);
    console.log('');

    while (true) {
      const answer = (await ask(`Pilih nomor (1-${profiles.length}) atau ketik + untuk akun baru [Enter=1]: `)).trim();
      let chosen = null;

      if (!answer) {
        chosen = profiles[0];
      } else if (answer === '+' || answer.toLowerCase() === 'baru' || answer.toLowerCase() === 'add') {
        const rawName = await ask('Masukkan nama singkat akun baru (contoh: akun2, cadangan1): ');
        const cleanName = sanitizeProfileName(rawName);
        if (!rawName.trim() || cleanName === DEFAULT_PROFILE_NAME) {
          console.log('[!] Nama tidak valid atau sama dengan profil utama. Gunakan nama lain (misal: akun2).\n');
          continue;
        }
        const targetDir = getProfileDir(cleanName, __dirname);
        fs.mkdirSync(targetDir, { recursive: true });
        chosen = {
          name: cleanName,
          displayName: cleanName,
          dir: targetDir,
          exists: true,
          igInfo: readProfileIgInfo(targetDir),
          lock: readProfileLock(targetDir),
        };
      } else {
        const num = Number(answer);
        if (Number.isInteger(num) && num >= 1 && num <= profiles.length) {
          chosen = profiles[num - 1];
        } else {
          console.log('[!] Pilihan tidak dikenali. Ketik angka atau +.\n');
          continue;
        }
      }

      const freshLock = readProfileLock(chosen.dir);
      if (freshLock.locked) {
        const lockDesc = freshLock.pid ? `PID ${freshLock.pid}` : 'Chrome masih terbuka/berjalan';
        console.log('');
        console.log(`[BLOKIR] Profil "${chosen.displayName}" sedang dipakai oleh bot/Chrome yang aktif (${lockDesc}).`);
        console.log('Tutup dulu jendela bot/Chrome untuk profil tersebut sebelum membuka Chrome login, atau pilih profil lain.\n');
        continue;
      }

      fs.mkdirSync(chosen.dir, { recursive: true });
      writeBatchEnvFile(outPath, {
        SELECTED_PROFILE: chosen.name,
        SELECTED_DISPLAY: chosen.igInfo?.ig_username ? `${chosen.displayName} (@${chosen.igInfo.ig_username})` : chosen.displayName,
        PROFILE_DIR: chosen.dir,
      });
      return 0;
    }
  } finally {
    rl.close();
  }
}

async function runBotSelector(outPath, currentProfileArg) {
  if (currentProfileArg) {
    const slot = sanitizeProfileName(currentProfileArg);
    const dir = getProfileDir(slot, __dirname);
    const igInfo = readProfileIgInfo(dir);
    const display =
      slot === DEFAULT_PROFILE_NAME
        ? igInfo?.ig_username
          ? `@${igInfo.ig_username} (Utama)`
          : 'Utama'
        : igInfo?.ig_username
        ? `@${igInfo.ig_username} (${slot})`
        : slot;
    writeBatchEnvFile(outPath, {
      BOT_PROFILE: slot,
      BOT_DISPLAY: display,
    });
    return 0;
  }

  const profiles = listProfiles(__dirname);
  // Jika hanya ada 1 profil (belum pernah bikin profil tambahan), langsung jalankan 1-klik seperti biasa
  if (profiles.length <= 1) {
    const only = profiles[0];
    if (only.lock?.locked) {
      const lockDesc = only.lock.pid ? `PID ${only.lock.pid}` : 'Chrome masih aktif';
      console.log('');
      console.log(`[!] Bot untuk ${only.displayName} sudah berjalan di jendela lain (${lockDesc}).`);
      console.log('    Untuk menjalankan akun kedua, login akun baru lewat 1_LOGIN_INSTAGRAM.bat terlebih dahulu.');
      return 2;
    }
    const display = only.igInfo?.ig_username ? `@${only.igInfo.ig_username} (Utama)` : 'Utama';
    writeBatchEnvFile(outPath, {
      BOT_PROFILE: only.name,
      BOT_DISPLAY: display,
    });
    return 0;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

  try {
    while (true) {
      const currentProfiles = listProfiles(__dirname);
      console.log('Terdeteksi beberapa profil akun Instagram:');
      currentProfiles.forEach((p, idx) => console.log(formatProfileLine(p, idx)));
      console.log('');

      const firstIdleIdx = currentProfiles.findIndex((p) => !p.lock?.locked);
      const defaultChoice = firstIdleIdx >= 0 ? firstIdleIdx + 1 : 1;
      const answer = (
        await ask(`Pilih profil yang ingin dijalankan (1-${currentProfiles.length}) [Enter=${defaultChoice}]: `)
      ).trim();

      const num = answer ? Number(answer) : defaultChoice;
      if (!Number.isInteger(num) || num < 1 || num > currentProfiles.length) {
        console.log('[!] Pilihan tidak valid.\n');
        continue;
      }

      const chosen = currentProfiles[num - 1];
      const freshLock = readProfileLock(chosen.dir);
      if (freshLock.locked) {
        const lockDesc = freshLock.pid ? `PID ${freshLock.pid}` : 'Chrome masih aktif';
        console.log('');
        console.log(`[BLOKIR] Profil "${chosen.displayName}" SEDANG JALAN di jendela lain (${lockDesc}).`);
        console.log('         Pilih profil lain agar tidak bentrok!\n');
        continue;
      }

      const display =
        chosen.name === DEFAULT_PROFILE_NAME
          ? chosen.igInfo?.ig_username
            ? `@${chosen.igInfo.ig_username} (Utama)`
            : 'Utama'
          : chosen.igInfo?.ig_username
          ? `@${chosen.igInfo.ig_username} (${chosen.name})`
          : chosen.name;

      writeBatchEnvFile(outPath, {
        BOT_PROFILE: chosen.name,
        BOT_DISPLAY: display,
      });
      return 0;
    }
  } finally {
    rl.close();
  }
}

// Eksekusi langsung jika dipanggil dari CLI (.bat)
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const command = process.argv[2] || '';
  const opts = parseCliArgs(process.argv.slice(3));

  if (command === 'select-login') {
    runLoginSelector(opts.out)
      .then((code) => process.exit(code))
      .catch((err) => {
        console.error('[ERROR]', err.message);
        process.exit(1);
      });
  } else if (command === 'select-bot') {
    runBotSelector(opts.out, opts.current || '')
      .then((code) => process.exit(code))
      .catch((err) => {
        console.error('[ERROR]', err.message);
        process.exit(1);
      });
  } else {
    console.log(JSON.stringify(listProfiles(__dirname), null, 2));
  }
}
