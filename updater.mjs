import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const REPO_OWNER = 'Sansv25';
const REPO_NAME = 'Auto-ticketing';
const BRANCH = 'main';

const FILES_TO_UPDATE = [
  'runner.mjs',
  'neon-client.mjs',
  'profiles.mjs',
  'package.json',
  'PETUNJUK_PENGGUNAAN.txt',
  'README.md',
  'updater.mjs',
  '1_LOGIN_INSTAGRAM.bat',
];

export function readCurrentVersionSha() {
  const versionFile = path.resolve(__dirname, '.version');
  try {
    if (fs.existsSync(versionFile)) {
      const v = fs.readFileSync(versionFile, 'utf-8').trim();
      if (v) return v;
    }
  } catch { }
  try {
    if (fs.existsSync(path.resolve(__dirname, '.git'))) {
      return execSync('git rev-parse HEAD', { cwd: __dirname, encoding: 'utf-8' }).trim();
    }
  } catch { }
  return '';
}

function writeFileAtomic(targetPath, content) {
  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf-8');
  fs.renameSync(tmpPath, targetPath);
}

function acquireUpdateLock() {
  const lockFile = path.resolve(__dirname, '.updater.lock');
  try {
    if (fs.existsSync(lockFile)) {
      const stat = fs.statSync(lockFile);
      if (Date.now() - stat.mtimeMs < 60000) {
        return null;
      }
    }
    fs.writeFileSync(lockFile, String(process.pid), 'utf-8');
    return () => {
      try {
        if (fs.existsSync(lockFile)) fs.unlinkSync(lockFile);
      } catch { }
    };
  } catch {
    return () => {};
  }
}

export async function checkForUpdates(silent = false) {
  const releaseLock = acquireUpdateLock();
  if (!releaseLock) {
    if (!silent) console.log('[UPDATE] Proses update lain sedang berjalan, melanjutkan bot...');
    return { updated: false };
  }

  try {
    const versionFile = path.resolve(__dirname, '.version');
    let currentSha = '';
    if (fs.existsSync(versionFile)) {
      try {
        currentSha = fs.readFileSync(versionFile, 'utf-8').trim();
      } catch { }
    }

    // 1. Cek apakah folder ini adalah git repository dan perintah git tersedia
    const isGitRepo = fs.existsSync(path.resolve(__dirname, '.git'));
    if (isGitRepo) {
      try {
        execSync('git --version', { stdio: 'ignore' });
        if (!silent) console.log('[UPDATE] Memeriksa pembaruan via Git...');

        const dirtyOutput = execSync('git status --porcelain', { encoding: 'utf-8' }).trim();
        execSync(`git fetch origin ${BRANCH} --quiet`, { stdio: 'ignore' });
        const behindCount = Number(
          execSync(`git rev-list --count HEAD..origin/${BRANCH}`, { encoding: 'utf-8' }).trim() || '0'
        );
        const localSha = execSync('git rev-parse HEAD', { encoding: 'utf-8' }).trim();
        const remoteSha = execSync(`git rev-parse origin/${BRANCH}`, { encoding: 'utf-8' }).trim();

        if (behindCount > 0 && !dirtyOutput) {
          console.log(`[UPDATE] 🚀 Versi baru terdeteksi (${remoteSha.slice(0, 7)})! Mengunduh update via git pull...`);
          const pkgPath = path.resolve(__dirname, 'package.json');
          const oldPkg = fs.existsSync(pkgPath) ? fs.readFileSync(pkgPath, 'utf-8') : '';
          execSync(`git pull origin ${BRANCH} --quiet`, { stdio: 'inherit' });
          const newPkg = fs.existsSync(pkgPath) ? fs.readFileSync(pkgPath, 'utf-8') : '';
          writeFileAtomic(versionFile, remoteSha);
          if (newPkg !== oldPkg) {
            try {
              console.log('[UPDATE] Memeriksa dependensi baru (npm install)...');
              execSync('npm install --omit=dev', { stdio: 'inherit' });
            } catch { }
          }
          console.log('[UPDATE] ✓ Berhasil diperbarui ke versi terbaru!');
          return { updated: true, newSha: remoteSha };
        } else {
          const labelSha = (localSha || remoteSha || '').slice(0, 7);
          if (!silent) {
            console.log(
              behindCount > 0 && dirtyOutput
                ? `[UPDATE] ⚠️ Ada update remote, tetapi perubahan lokal belum di-commit. Menggunakan versi lokal (${labelSha}).`
                : `[UPDATE] ✓ Bot sudah versi terbaru (${labelSha}).`
            );
          }
          if (localSha && currentSha !== localSha) writeFileAtomic(versionFile, localSha);
          return { updated: false };
        }
      } catch {
        if (!silent) console.log('[UPDATE] Git tidak merespon, beralih ke pengecekan GitHub API...');
      }
    }

    // 2. Mode HTTP Raw / ZIP (Tanpa Git)
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4000);

      const res = await fetch(`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/commits/${BRANCH}`, {
        headers: {
          'User-Agent': 'BOT_PIKET_ICONNET_UPDATER',
          'Accept': 'application/vnd.github.v3+json',
        },
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (!res.ok) {
        if (!silent) console.log(`[UPDATE] Cek update dilewati (Status GitHub: ${res.status}). Melanjutkan bot...`);
        return { updated: false };
      }

      const data = await res.json();
      const latestSha = data.sha?.trim();
      const commitMsg = data.commit?.message?.split('\n')[0] || '';

      if (latestSha && latestSha !== currentSha) {
        console.log(`\n[UPDATE] 🚀 Ditemukan pembaruan baru dari GitHub!`);
        console.log(`[UPDATE] Catatan: "${commitMsg}" (${latestSha.slice(0, 7)})`);
        console.log('[UPDATE] Mengunduh file terbaru...');

        let pkgChanged = false;
        let coreDownloadFailed = false;
        const pkgPath = path.resolve(__dirname, 'package.json');
        const oldPkgContent = fs.existsSync(pkgPath) ? fs.readFileSync(pkgPath, 'utf-8') : '';

        for (const relPath of FILES_TO_UPDATE) {
          try {
            // Pakai commit SHA spesifik agar tidak pernah kena cache CDN raw.githubusercontent.com
            const rawUrl = `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/${latestSha}/${relPath}`;
            const fileRes = await fetch(rawUrl);
            if (fileRes.ok) {
              const content = await fileRes.text();
              const localPath = path.resolve(__dirname, relPath);
              writeFileAtomic(localPath, content);
              if (relPath === 'package.json' && content !== oldPkgContent) {
                pkgChanged = true;
              }
            } else if (relPath.endsWith('.mjs')) {
              coreDownloadFailed = true;
              console.warn(`[UPDATE] ⚠️ Gagal mengunduh ${relPath} (HTTP ${fileRes.status}).`);
            }
          } catch (fileErr) {
            if (relPath.endsWith('.mjs')) coreDownloadFailed = true;
            console.warn(`[UPDATE] ⚠️ Gagal mengunduh ${relPath}:`, fileErr.message);
          }
        }

        // Stage pembaruan 2_MULAI_PIKET.bat secara aman agar file .bat yang sedang berjalan tidak korup
        try {
          const batUrl = `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/${latestSha}/2_MULAI_PIKET.bat`;
          const batRes = await fetch(batUrl);
          if (batRes.ok) {
            const nextBat = await batRes.text();
            const currentBatPath = path.resolve(__dirname, '2_MULAI_PIKET.bat');
            const currentBat = fs.existsSync(currentBatPath) ? fs.readFileSync(currentBatPath, 'utf-8') : '';
            if (nextBat !== currentBat) {
              writeFileAtomic(path.resolve(__dirname, '2_MULAI_PIKET.bat.pending'), nextBat);
            }
          }
        } catch { }

        if (coreDownloadFailed) {
          console.warn('[UPDATE] ⚠️ Sebagian file inti gagal diunduh, mencoba ulang pada siklus berikutnya...');
          return { updated: false };
        }

        writeFileAtomic(versionFile, latestSha);
        console.log(`[UPDATE] ✓ Bot berhasil diperbarui ke versi ${latestSha.slice(0, 7)}!\n`);

        if (pkgChanged) {
          try {
            console.log('[UPDATE] Memeriksa dependensi baru (npm install)...');
            execSync('npm install --omit=dev', { stdio: 'inherit' });
          } catch { }
        }

        return { updated: true, newSha: latestSha };
      } else {
        if (!silent) console.log(`[UPDATE] ✓ Bot sudah versi terbaru (${(currentSha || latestSha || 'v1').slice(0, 7)}).`);
        if (latestSha && !currentSha) writeFileAtomic(versionFile, latestSha);
        return { updated: false };
      }
    } catch {
      if (!silent) console.log('[UPDATE] Lewati cek update (offline/timeout). Melanjutkan bot...');
      return { updated: false };
    }
  } finally {
    releaseLock();
  }
}

// Eksekusi langsung jika dipanggil via `node updater.mjs`
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  checkForUpdates(false).then(() => {
    process.exit(0);
  });
}
