/**
 * ICONNET TICKET RUNNER BOT (LOCAL PUPPETEER + AI AUTO-RESPONDER)
 * Sinkron dengan branch Cloudflare/Neon:
 * - Auth: Neon Auth (Better Auth via Cloudflare Workers /api/auth)
 * - Database: Neon Postgres Data API (@neon/postgrest-js)
 * - Storage: Neon `public.evidence_files` & `/api/media` (fallback Supabase Storage lama)
 * - Realtime Broadcast: Supabase Broadcast Channel
 */

import puppeteer from 'puppeteer-core';
import path from 'path';
import fs from 'fs';
import readline from 'readline';
import os from 'os';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { checkForUpdates, readCurrentVersionSha } from './updater.mjs';
import {
  DEFAULT_SITE_URL,
  DEFAULT_NEON_DATA_API_URL,
  DEFAULT_SUPABASE_URL,
  DEFAULT_SUPABASE_ANON_KEY,
  sanitizeSiteUrl,
  createBotCloudClients,
} from './neon-client.mjs';
import {
  resolveSelectedProfileName,
  getProfileDir as resolveProfileDir,
  getProfileBotId,
  acquireProfileLock,
  releaseProfileLock,
  saveProfileIgInfo,
} from './profiles.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
let lastUpdateCheckTime = Date.now();
const BOOT_VERSION_SHA = readCurrentVersionSha();
const UPDATE_CHECK_INTERVAL_MS = 120000; // Cek pembaruan tiap 2 menit saat idle
const SELECTED_PROFILE = resolveSelectedProfileName();

// Auto-Deteksi Lokasi Google Chrome di Komputer Pengguna
function findChromeExecutable() {
  const commonPaths = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.PROGRAMFILES || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  for (const p of commonPaths) {
    if (p && fs.existsSync(p)) return p;
  }
  return 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
}

const chromePath = findChromeExecutable();
const DIRECT_THREAD_URL = 'https://www.instagram.com/direct/t/17848314279030884/';

function getProfileDir() {
  return resolveProfileDir(SELECTED_PROFILE, __dirname);
}

// Identitas Unik Bot Per Profil Akun (Persisten agar tiap akun/window punya bot_id sendiri)
function getBotId() {
  return getProfileBotId(getProfileDir(), SELECTED_PROFILE, __dirname);
}

const MY_BOT_ID = getBotId();
let myIgUserId = null;
let myIgUsername = null;
let myUserEmail = null;
let multiBotSchemaReady = true;
let lastConflictLog = '';

function getRunnerLabel() {
  const host = os.hostname() || 'PC';
  if (myIgUsername) return `@${myIgUsername} (${host})`;
  if (myIgUserId) return `IG-${myIgUserId.slice(-4)} (${host})`;
  if (myUserEmail) return `${myUserEmail.split('@')[0]} (${host})`;
  return host;
}

// Deteksi identitas akun Instagram aktif dari cookie resmi ds_user_id + username tampilan
async function detectInstagramIdentity(page) {
  try {
    let cookies = [];
    try {
      cookies = await page.cookies('https://www.instagram.com');
    } catch {
      try {
        cookies = await page.cookies();
      } catch { }
    }

    const dsCookie = (cookies || []).find((c) => c.name === 'ds_user_id' && c.value);
    if (!dsCookie) {
      myIgUserId = null;
      return { loggedIn: false, igUserId: null, igUsername: null };
    }

    myIgUserId = String(dsCookie.value).trim();

    // Coba baca username IG dari DOM untuk label yang ramah dibaca manusia (opsional, kunci utama tetap ds_user_id)
    if (!myIgUsername) {
      try {
        const detectedUsername = await page.evaluate(() => {
          const reserved = new Set([
            'direct',
            'explore',
            'reels',
            'accounts',
            'stories',
            'p',
            'reel',
            'tv',
            'about',
            'legal',
            'privacy',
            'terms',
            'create',
          ]);
          const navLinks = Array.from(document.querySelectorAll('nav a[href^="/"], a[role="link"][href^="/"]'));
          for (const a of navLinks) {
            const href = a.getAttribute('href') || '';
            const match = href.match(/^\/([a-zA-Z0-9._]{2,30})\/$/);
            if (match && !reserved.has(match[1].toLowerCase())) {
              // Link profil di sidebar biasanya memiliki avatar img di dalamnya
              if (a.querySelector('img')) {
                return match[1];
              }
            }
          }
          // Fallback: cek alt gambar profil "xxx's profile picture"
          const imgs = Array.from(document.querySelectorAll('nav img[alt]'));
          for (const img of imgs) {
            const alt = img.getAttribute('alt') || '';
            const m = alt.match(/^([a-zA-Z0-9._]{2,30})(?:'s profile picture| foto profil)/i);
            if (m && !reserved.has(m[1].toLowerCase())) {
              return m[1];
            }
          }
          return null;
        });

        if (detectedUsername) {
          myIgUsername = detectedUsername;
        }
      } catch { }
    }

    saveProfileIgInfo(getProfileDir(), {
      igUserId: myIgUserId,
      igUsername: myIgUsername,
    });
    if (IS_GUI_MODE && myIgUsername && myIgUsername !== lastGuiIgMeta) {
      lastGuiIgMeta = myIgUsername;
      originalLog(`[GUI_META] ig=${myIgUsername}`);
    }

    return { loggedIn: true, igUserId: myIgUserId, igUsername: myIgUsername };
  } catch {
    return { loggedIn: Boolean(myIgUserId), igUserId: myIgUserId, igUsername: myIgUsername };
  }
}

// Baca Env Cloudflare / Neon / Supabase Storage & AI Key
function parseEnvValue(line) {
  const eqIdx = line.indexOf('=');
  if (eqIdx === -1) return null;
  const key = line.slice(0, eqIdx).trim();
  let val = line.slice(eqIdx + 1).trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  }
  return { key, val };
}

function loadEnv() {
  const envPaths = [
    path.resolve(__dirname, '.env'),
    path.resolve(__dirname, '..', 'app', '.env.local'),
    path.resolve(__dirname, '..', '.env.local'),
  ];

  let siteUrl = sanitizeSiteUrl(process.env.SITE_URL || process.env.NEXT_PUBLIC_SITE_URL) || DEFAULT_SITE_URL;
  let neonAuthUrl = (process.env.NEON_AUTH_BASE_URL || '').trim();
  let neonDataApiUrl =
    (process.env.NEXT_PUBLIC_NEON_DATA_API_URL || process.env.NEON_DATA_API_URL || DEFAULT_NEON_DATA_API_URL).trim();
  let supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || DEFAULT_SUPABASE_URL;
  let supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY;
  let geminiApiKey = process.env.GEMINI_API_KEY || '';
  let nvidiaApiKey = process.env.NVIDIA_NIM_API_KEY || '';

  for (const p of envPaths) {
    if (fs.existsSync(p)) {
      const content = fs.readFileSync(p, 'utf-8');
      for (const rawLine of content.split('\n')) {
        const parsed = parseEnvValue(rawLine.trim());
        if (!parsed || !parsed.key || parsed.key.startsWith('#')) continue;
        const { key, val } = parsed;
        if (!val) continue;

        if (key === 'SITE_URL' || key === 'NEXT_PUBLIC_SITE_URL') {
          const clean = sanitizeSiteUrl(val);
          if (clean) siteUrl = clean;
        } else if (key === 'NEON_AUTH_BASE_URL') {
          // Gunakan proxy Cloudflare Workers /api/auth secara default agar 1 domain; override opsional via .env lokal bot
          if (p === envPaths[0]) neonAuthUrl = val;
        } else if (key === 'NEXT_PUBLIC_NEON_DATA_API_URL' || key === 'NEON_DATA_API_URL') {
          neonDataApiUrl = val;
        } else if (key === 'NEXT_PUBLIC_SUPABASE_URL') {
          supabaseUrl = val;
        } else if (key === 'NEXT_PUBLIC_SUPABASE_ANON_KEY') {
          supabaseAnonKey = val;
        } else if (key === 'GEMINI_API_KEY') {
          geminiApiKey = val;
        } else if (key === 'NVIDIA_NIM_API_KEY') {
          nvidiaApiKey = val;
        }
      }
    }
  }

  return {
    siteUrl,
    neonAuthUrl: neonAuthUrl || `${siteUrl}/api/auth`,
    neonDataApiUrl,
    supabaseUrl,
    supabaseAnonKey,
    geminiApiKey,
    nvidiaApiKey,
  };
}

let {
  siteUrl,
  neonAuthUrl,
  neonDataApiUrl,
  supabaseUrl,
  supabaseAnonKey,
  geminiApiKey,
  nvidiaApiKey,
} = loadEnv();

const cloud = createBotCloudClients({
  rootDir: __dirname,
  siteUrl,
  neonAuthUrl,
  neonDataApiUrl,
  supabaseUrl,
  supabaseAnonKey,
});
const db = cloud.db;
const storageClient = cloud.storage;
const realtimeClient = cloud.realtimeClient;

// Simpan / update file .env lokal secara otomatis jika belum ada atau diperbarui dari server
function saveLocalEnv(config) {
  try {
    const envPath = path.resolve(__dirname, '.env');
    const content = [
      '# Konfigurasi Koneksi Cloudflare + Neon + Supabase Storage & AI Gemini/Nemotron (Auto-Generated)',
      `SITE_URL=${config.siteUrl || DEFAULT_SITE_URL}`,
      `NEXT_PUBLIC_NEON_DATA_API_URL=${config.neonDataApiUrl || DEFAULT_NEON_DATA_API_URL}`,
      `NEXT_PUBLIC_SUPABASE_URL=${config.supabaseUrl || DEFAULT_SUPABASE_URL}`,
      `NEXT_PUBLIC_SUPABASE_ANON_KEY=${config.supabaseAnonKey || DEFAULT_SUPABASE_ANON_KEY}`,
      `GEMINI_API_KEY=${config.geminiApiKey || ''}`,
      `NVIDIA_NIM_API_KEY=${config.nvidiaApiKey || ''}`,
    ].join('\n') + '\n';
    fs.writeFileSync(envPath, content, 'utf-8');
    logEvent('[CONFIG] ✓ File .env lokal berhasil dibuat/disinkronkan secara otomatis.');
  } catch (e) {
    console.warn('⚠️ [CONFIG] Gagal menyimpan file .env lokal:', e.message);
  }
}

// Sinkronisasi otomatis konfigurasi & API Key AI (Gemini utama + NVIDIA backup) dari Neon Postgres
let lastConfigSyncTime = 0;
let queueWaitReminderMinutes = 2;
let globalAiAutoEnabled = true;
let cachedDailyIsActive = true;
let cachedDailySendTime = '18:00';
let cachedDailyLastSentDate = '';
let maxAiTurnsSetting = 4;

function parseQueueWaitMinutes(rawVal, fallback = 2) {
  const num = Number(rawVal);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.min(60, num);
}

function normalizeSettingString(rawVal) {
  if (rawVal === null || rawVal === undefined) return '';
  return (typeof rawVal === 'string' ? rawVal : JSON.stringify(rawVal))
    .replace(/^"|"$/g, '')
    .trim();
}

async function syncRemoteConfig() {
  lastConfigSyncTime = Date.now();
  try {
    const { data: settingsRows, error } = await db
      .from('ticketing_settings')
      .select('key, value')
      .in('key', [
        'gemini_api_key',
        'nvidia_nim_api_key',
        'queue_wait_reminder_minutes',
        'ai_auto_enabled',
        'max_ai_turns',
        'daily_recap_email_settings',
      ]);

    if (!error && Array.isArray(settingsRows)) {
      let keyUpdated = false;

      const geminiRow = settingsRows.find((r) => r.key === 'gemini_api_key');
      if (geminiRow?.value) {
        const serverGemini = normalizeSettingString(geminiRow.value);
        if (serverGemini && serverGemini !== geminiApiKey) {
          geminiApiKey = serverGemini;
          keyUpdated = true;
          logEvent(`[CONFIG] ✓ Gemini API Key disinkronkan dari server (${geminiApiKey.slice(0, 8)}...)`);
        }
      }

      const apiRow = settingsRows.find((r) => r.key === 'nvidia_nim_api_key');
      if (apiRow?.value) {
        const serverKey = normalizeSettingString(apiRow.value);
        if (serverKey && serverKey !== nvidiaApiKey) {
          nvidiaApiKey = serverKey;
          keyUpdated = true;
          logEvent(`[CONFIG] ✓ NVIDIA NIM API Key (backup) disinkronkan dari server (${nvidiaApiKey.slice(0, 10)}...)`);
        }
      }

      if (keyUpdated) {
        saveLocalEnv({ siteUrl, neonDataApiUrl, supabaseUrl, supabaseAnonKey, geminiApiKey, nvidiaApiKey });
      }

      const waitRow = settingsRows.find((r) => r.key === 'queue_wait_reminder_minutes');
      if (waitRow && waitRow.value !== null && waitRow.value !== undefined) {
        queueWaitReminderMinutes = parseQueueWaitMinutes(waitRow.value, queueWaitReminderMinutes);
      }

      const aiAutoRow = settingsRows.find((r) => r.key === 'ai_auto_enabled');
      if (aiAutoRow && typeof aiAutoRow.value === 'boolean') {
        globalAiAutoEnabled = aiAutoRow.value;
      }

      const maxTurnsRow = settingsRows.find((r) => r.key === 'max_ai_turns');
      if (maxTurnsRow && maxTurnsRow.value !== null && maxTurnsRow.value !== undefined) {
        const parsedTurns = Number(maxTurnsRow.value);
        if (Number.isFinite(parsedTurns) && parsedTurns > 0) {
          maxAiTurnsSetting = parsedTurns;
        }
      }

      const recapRow = settingsRows.find((r) => r.key === 'daily_recap_email_settings');
      if (recapRow?.value && typeof recapRow.value === 'object') {
        const rv = recapRow.value;
        cachedDailyIsActive = rv.dailyIsActive ?? true;
        if (typeof rv.dailySendTime === 'string' && rv.dailySendTime.trim()) {
          cachedDailySendTime = rv.dailySendTime.trim();
        }
        if (typeof rv.dailyAutoLastSentDate === 'string') {
          cachedDailyLastSentDate = rv.dailyAutoLastSentDate;
        }
      }
      if (lastGateResult?.configVersion) {
        lastSeenConfigVersion = lastGateResult.configVersion;
      }
    }
  } catch (e) {
    console.warn('⚠️ [CONFIG] Gagal menyinkronkan konfigurasi dari server:', e.message);
  }

  // Jika file .env lokal belum ada tapi kredensial tersedia, simpan otomatis
  const envPath = path.resolve(__dirname, '.env');
  if (!fs.existsSync(envPath) && (geminiApiKey || nvidiaApiKey)) {
    saveLocalEnv({ siteUrl, neonDataApiUrl, supabaseUrl, supabaseAnonKey, geminiApiKey, nvidiaApiKey });
  }
}

// Siarkan perubahan status tiket ke semua dashboard web yang sedang aktif (Supabase Broadcast)
async function broadcastTicketEvent(action = 'update', ticketId = null) {
  try {
    const ch = realtimeClient.channel('tickets-realtime-feed');
    await ch.send({
      type: 'broadcast',
      event: 'ticket_changed',
      payload: { action, ticketId, timestamp: Date.now() },
    });
  } catch { }
}

async function notifyWaGroupIfNeeded(ticketId, escalationReason = null) {
  if (!ticketId) return false;
  try {
    const { data: srcRow } = await db
      .from('ticketing_settings')
      .select('value')
      .eq('key', `wa_group_ticket_source_${ticketId}`)
      .maybeSingle();
    if (!srcRow?.value?.groupJid) return false;

    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const token = await cloud.getAccessToken();
        const endpoint = `${siteUrl.replace(/\/+$/, '')}/api/ticketing/${encodeURIComponent(ticketId)}/notify-wa`;
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(escalationReason ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(escalationReason ? { body: JSON.stringify({ reason: escalationReason }) } : {}),
          signal: AbortSignal.timeout(25000),
        });

        const payload = await res.json().catch(() => null);
        if (res.ok && payload?.notified) {
          if (payload?.forwardedToUser) {
            await broadcastTicketEvent('update', ticketId);
          }
          return true;
        }
        const reason = String(payload?.reason || '');
        if (res.ok && (reason === 'already_notified' || reason === 'not_from_wa_group' || reason === 'not_ready_for_reply')) {
          return true;
        }

        const errDetail = payload?.detail || payload?.error || reason || `HTTP ${res.status}`;
        console.warn(`⚠️ [WA NOTIFY] Percobaan ${attempt}/${maxAttempts} gagal untuk tiket ${ticketId}: ${String(errDetail).slice(0, 140)}`);
      } catch (err) {
        console.warn(`⚠️ [WA NOTIFY] Percobaan ${attempt}/${maxAttempts} error (${ticketId}):`, err?.message || err);
      }

      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, attempt * 2500));
      }
    }
    return false;
  } catch (err) {
    console.warn(`⚠️ [WA NOTIFY] Gagal memanggil notify-wa (${ticketId}):`, err?.message || err);
    return false;
  }
}

let lastWaRetrySweepTime = 0;
let hasDoneInitialWaRetrySweep = false;
async function retryPendingWaGroupNotifications() {
  if (hasDoneInitialWaRetrySweep && Date.now() - lastActivityOrTicketDoneAt > 10 * 60 * 1000) {
    return; // Jangan bangunkan Neon saat bot standby lama
  }
  if (Date.now() - lastWaRetrySweepTime < 120000) return;
  lastWaRetrySweepTime = Date.now();
  hasDoneInitialWaRetrySweep = true;

  try {
    const { data: sourceRows, error } = await db
      .from('ticketing_settings')
      .select('key, value, updated_at')
      .like('key', 'wa_group_ticket_source_%')
      .order('updated_at', { ascending: false })
      .limit(12);

    if (error || !Array.isArray(sourceRows) || sourceRows.length === 0) return;

    const sixHoursAgoMs = Date.now() - 6 * 60 * 60 * 1000;
    const pendingCandidates = sourceRows.filter((row) => {
      const val = row?.value;
      if (!val || typeof val !== 'object' || !val.groupJid || !val.ticketId) return false;
      if (val.lastNotifiedKey) return false;
      const ts = Date.parse(val.createdAt || row.updated_at || '');
      return Number.isFinite(ts) && ts >= sixHoursAgoMs;
    });

    for (const row of pendingCandidates) {
      const ticketId = String(row.value.ticketId);
      const { data: t } = await db
        .from('tickets')
        .select('id, status, ticket_number')
        .eq('id', ticketId)
        .maybeSingle();

      if (!t) continue;
      const isTerminal =
        t.status === 'ticket_issued' ||
        t.status === 'closed' ||
        t.status === 'failed' ||
        Boolean(String(t.ticket_number || '').trim());
      if (isTerminal) {
        logEvent(`🔁 [WA NOTIFY RETRY] Mengirim ulang notifikasi grup WA yang tertunda untuk tiket ${ticketId}...`);
        await notifyWaGroupIfNeeded(ticketId);
      }
    }
  } catch { }
}

// Utilitas Logging Bersih & Anti-Spam
const IS_GUI_MODE = process.env.BOT_GUI === '1';
const spinnerFrames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
let spinnerIdx = 0;
let lastReportedChatSig = '';
let lastGuiStatusText = '';
let lastGuiStatusAt = 0;
let lastGuiIgMeta = '';

function clearStatusLine() {
  if (IS_GUI_MODE) return;
  if (process.stdout.isTTY) {
    process.stdout.write('\r\x1b[2K');
  } else {
    process.stdout.write('\r');
  }
}

function truncateToTerminalCols(str, maxCols) {
  let cols = 0;
  let out = '';
  for (const ch of str) {
    const cp = ch.codePointAt(0) || 0;
    const chWidth = cp > 0x1f000 || (cp >= 0x2300 && cp <= 0x27bf) ? 2 : 1;
    if (cols + chWidth > maxCols) {
      return out.trimEnd() + '...';
    }
    cols += chWidth;
    out += ch;
  }
  return out;
}

const originalLog = console.log;
const originalError = console.error;
console.log = (...args) => {
  clearStatusLine();
  originalLog(...args);
};
console.error = (...args) => {
  clearStatusLine();
  originalError(...args);
};

function logEvent(...args) {
  clearStatusLine();
  originalLog(...args);
}

function updateStatusLine(text) {
  if (IS_GUI_MODE) {
    const now = Date.now();
    if (text !== lastGuiStatusText || now - lastGuiStatusAt > 5000) {
      lastGuiStatusText = text;
      lastGuiStatusAt = now;
      originalLog(`[GUI_STATUS] ${text}`);
    }
    return;
  }
  const spinner = spinnerFrames[spinnerIdx++ % spinnerFrames.length];
  const time = new Date().toLocaleTimeString();
  const width = process.stdout.columns || 80;
  const maxCols = Math.max(20, width - 5);
  const raw = `[${time}] ${spinner} ${text}`;
  const line = truncateToTerminalCols(raw, maxCols);
  if (process.stdout.isTTY) {
    process.stdout.write(`\r\x1b[2K${line}`);
  } else {
    process.stdout.write(`\r${line}`);
  }
}

// Cache pesan terakhir yang sudah dijawab agar tidak menjawab berulang-ulang
let lastAnsweredMessage = '';

// Format Pesan Pembuka Standar (Tanpa awalan dan akhiran kata)
// Jika complaint diawali [RAW_WA_TEXT], kirim teks mentahnya apa adanya ke CS iconnet.here
function buildFirstMessage(ticket) {
  const rawComplaint = String(ticket.complaint || '').trim();
  if (/^\[RAW_WA_TEXT\]/i.test(rawComplaint)) {
    return rawComplaint.replace(/^\[RAW_WA_TEXT\]\s*\n?/i, '').trim();
  }

  const parts = [];
  parts.push(`ID Pelanggan: ${ticket.customer_id || '-'}`);
  if (ticket.pln_id) parts.push(`ID PLN: ${ticket.pln_id}`);
  if (ticket.phone) parts.push(`No Telp/WA: ${ticket.phone}`);
  if (ticket.alt_phone) parts.push(`No Telp/CP Alternatif: ${ticket.alt_phone}`);
  parts.push(`Nama Pelanggan: ${ticket.name || '-'}`);
  if (ticket.address) parts.push(`Alamat: ${ticket.address}`);
  if (ticket.email) parts.push(`Email: ${ticket.email}`);
  if (ticket.regional) parts.push(`Regional: ${ticket.regional}`);
  if (ticket.office) parts.push(`Kantor Perwakilan: ${ticket.office}`);
  const complaintText = ticket.complaint || '-';
  const lowerComplaint = complaintText.toLowerCase();
  const isFixBilling =
    complaintText.toUpperCase().includes('[KATEGORI: FIX BILLING]') ||
    /(?:fix\s*billing|tanggal\s*bayar\s*terakhir)/.test(lowerComplaint);

  parts.push('');
  parts.push(`Keluhan: ${complaintText}`);
  if (isFixBilling && !lowerComplaint.includes('tiket fdb')) {
    parts.push('Permintaan: Buatkan Tiket FDB');
  }
  if (ticket.alt_phone) parts.push(`cp alt ${ticket.alt_phone}`);
  return parts.join('\n');
}

// Ekstraksi Nomor Tiket & Hasil Resolusi Otomatis
function isOfficialTicketCode(val) {
  if (!val || typeof val !== 'string') return false;
  const trimmed = val.trim().toUpperCase();
  return /^[A-Z0-9]{6,12}$/.test(trimmed) && (/\d/.test(trimmed) || /^(?:R[A-Z]{7}|IN[A-Z]{6})$/.test(trimmed));
}

function isCsAskingFollowUp(text) {
  if (!text) return false;
  const lower = String(text).toLowerCase().trim();
  if (!lower) return false;
  const cleanedForFollowUp = lower
    .replace(/apakah\s+ada\s+(?:hal|informasi)?\s*lain[\s\S]{0,80}?dapat\s+(?:kami\s+)?bantu(?:\s+(?:lagi|kembali|kak|kakak|ya))*\s*\??/gi, ' ')
    .replace(/ada\s+(?:hal\s+)?lagi\s+yang\s+(?:dapat|bisa)\s+kami\s+bantu(?:\s+(?:kak|kakak|ya))*\s*\??/gi, ' ')
    .trim();
  if (cleanedForFollowUp.includes('?')) return true;
  if (
    /\b(?:mohon|dibantu|harap|silakan|tolong)\s+(?:untuk\s+|bantu\s+|dibantu\s+)?(?:informasikan|diinformasikan|kirimkan|dikirimkan|lampirkan|dilampirkan|konfirmasi(?:kan)?|lengkapi|melengkapi)\b/i.test(
      cleanedForFollowUp
    )
  ) {
    return true;
  }
  return /\bapakah\s+(?:sudah\s+sesuai|data\s+sudah|bisa|dapat|masih)\b/i.test(cleanedForFollowUp);
}

function extractTicketOutcome(text, ticketCategory = 'gangguan') {
  if (!text) return null;
  const lower = text.toLowerCase();

  const blacklist = new Set([
    'ICONNET', 'WHATSAPP', 'INSTAGRAM', 'INTERNET', 'MODEMNYA',
    'PELAPORAN', 'PELAPORANNYA', 'GANGGUAN', 'INFORMASI', 'PERANGKAT',
    'PERBAIKAN', 'KENDALANYA', 'NOMORNYA', 'TERDAFTAR', 'PENGECEKAN',
    'SEBELUMNYA', 'TERHUBUNG', 'TERPUTUS', 'MENUNGGU', 'BANTUAN',
    'BERIKUT', 'DIBAWAH', 'DIATAS', 'TERSEBUT', 'DENGAN', 'UNTUK',
    'ADALAH', 'YAITU', 'SUDAH', 'TELAH', 'SILAKAN', 'MOHON',
    'DITERUSKAN', 'MELALUI', 'DENPASAR', 'MATARAM', 'TABANAN',
    'GIANYAR', 'BADUNG', 'BULELENG', 'JEMBRANA', 'KLUNGKUNG',
    'BANGLI', 'KARANGASEM', 'SINGARAJA'
  ]);

  // 1. Prioritas Utama: Cari nomor tiket yang didahului kata kunci penanda tiket
  // Mendukung kode alfanumerik maupun kode huruf kapital murni (contoh: RPHJLQEZ, RPHJKWHA)
  const prefixRegex = /(?:id\s*tiket|nomor\s*tiket|no\.?\s*tiket|tiket\s*(?:pelaporan)?|nomor\s*pelaporan|no\.?\s*pelaporan|id\s*pelaporan|nomor\s*laporan|no\.?\s*laporan|id\s*laporan)\s*[:#]?\s*(?:dengan\s*(?:nomor|no)\s*[:#]?)?\s*([A-Za-z0-9]{6,12})\b/gi;
  for (const match of text.matchAll(prefixRegex)) {
    const raw = match[1];
    const candidate = raw.toUpperCase();
    const isAllUpperCode = raw === candidate && /^[A-Z]{6,12}$/.test(raw);
    if ((/\d/.test(candidate) || isAllUpperCode) && !blacklist.has(candidate)) {
      return { type: 'ticket', value: candidate };
    }
  }

  // 1b. Pola kedua: format 6-10 karakter KAPITAL penuh (punya angka, atau pola 8 huruf kapital khas R.../IN...)
  // Abaikan pesan konfirmasi data pelanggan ("Apakah sudah sesuai?") & nilai WiFi/Password/Email agar tidak salah deteksi (misal "iphone13")
  const isConfirmationPrompt =
    lower.includes('apakah sudah sesuai') ||
    lower.includes('sudah sesuai?') ||
    lower.includes('menyetujui perubahan') ||
    lower.includes('setuju dengan perubahan');

  if (!isConfirmationPrompt) {
    const sanitizedForCode = text.replace(
      /(?:nama\s*wifi|ssid|username|kata\s*sandi|password|sandi|email|e-mail|alamat)\s*(?:baru|terdaftar)?\s*[:=-]\s*[^\n]+/gi,
      ' '
    );
    const standaloneRegex = /\b([A-Z][A-Z0-9]{6,9})\b/g;
    for (const match of sanitizedForCode.matchAll(standaloneRegex)) {
      const candidate = match[1];
      const looksLikeIconnetTicketPrefix =
        candidate.length === 8 && /^(?:R|IN)[A-Z]{6,7}$/.test(candidate);
      if ((/\d/.test(candidate) || looksLikeIconnetTicketPrefix) && !blacklist.has(candidate)) {
        return { type: 'ticket', value: candidate };
      }
    }
  }

  // 2. Cek tagihan belum bayar / isolir (hindari mencocokkan 'pada tagihan', info siklus tagihan umum, atau 'sudah melakukan pembayaran')
  const strippedForBilling = text
    .replace(/(?:tidak|bukan|sudah\s+tidak|telah\s+tidak)\s+(?:terisolir|diisolir|isolir)/gi, ' ')
    .replace(/(?:sudah|telah)\s+(?:melakukan|lakukan)\s+pembayaran/gi, ' ')
    .replace(/kendala\s+(?:pada\s+)?tagihan/gi, ' ')
    .replace(/jika\s+pembayaran\s+belum\s+dilakukan/gi, ' ')
    .replace(/siklus\s+tagihan[\s\S]{0,260}?(?:tanggal\s+6|akhir\s+bulan|setiap\s+bulan)/gi, ' ');

  const hasExplicitIsolationOrArrears =
    /\b(?:terisolir|diisolir|isolir)\b/i.test(strippedForBilling) ||
    /\b(?:belum\s+(?:melakukan\s+|ada\s+)?pembayaran|tagihan\s+(?:belum\s+(?:dibayar|terbayar|lunas)|tertunggak|menunggak)|masih\s+(?:ada\s+|memiliki\s+)?tunggakan|terdapat\s+tunggakan)\b/i.test(
      strippedForBilling
    ) ||
    /\b(?:ada|terdapat)\s+tagihan\s+(?:yang\s+)?(?:belum|tertunggak|menunggak)\b/i.test(strippedForBilling);

  const hasPaymentInstruction =
    ticketCategory !== 'fix_billing' &&
    /\b(?:menunggu\s+pembayaran|mohon\s+(?:segera\s+)?(?:melakukan|lakukan)\s+pembayaran|silakan\s+(?:melakukan|lakukan)\s+pembayaran|dibantu\s+(?:untuk\s+)?melakukan\s+pembayaran)\b/i.test(
      strippedForBilling
    );

  if (ticketCategory !== 'fix_billing' && (hasExplicitIsolationOrArrears || hasPaymentInstruction)) {
    return { type: 'billing', value: 'Belum Bayar / Tagihan Tertunggak' };
  }

  // 3. Cek perbaikan / restart dari sistem pusat
  // Hati-hati: JANGAN cocokkan pertanyaan diagnostik CS ("Apakah sudah dibantu restart perangkat modem...")
  const isModemRestartQuestion =
    lower.includes('apakah sudah dibantu restart') ||
    lower.includes('apakah sudah dicoba restart') ||
    lower.includes('apakah sudah di restart') ||
    lower.includes('restart perangkat modem') ||
    lower.includes('melepas pasang adaptor') ||
    lower.includes('adaptor listrik');

  if (
    !isModemRestartQuestion &&
    (lower.includes('perbaikan melalui sistem') ||
      lower.includes('perbaikan sistem') ||
      lower.includes('restart dari sistem') ||
      lower.includes('kami bantu restart') ||
      lower.includes('restart sistem') ||
      lower.includes('refresh sistem') ||
      lower.includes('refresh jaringan') ||
      lower.includes('refresh port') ||
      lower.includes('5-10 menit') ||
      lower.includes('5 hingga 10 menit') ||
      lower.includes('menunggu 5') ||
      lower.includes('10 menit setelah itu bisa mencoba'))
  ) {
    return { type: 'restart', value: 'Perbaikan Sistem (Tunggu 5-10 Menit)' };
  }

  // 4. Cek gangguan massal / pemeliharaan area
  if (lower.includes('gangguan massal') || lower.includes('pemeliharaan jaringan') || lower.includes('maintenance')) {
    return { type: 'mass_outage', value: 'Gangguan Massal di Area' };
  }

  // 4b. Cek perubahan data / ubah password / email / nomor / fix billing sudah selesai diproses CS
  // Abaikan baris/bubble konfirmasi ulang ("Apakah sudah sesuai?") agar tidak memblokir bubble berikutnya saat pesan digabung
  const lowerWithoutPrompts = String(text || '')
    .split(/\n+/)
    .map((line) => line.trim())
    .filter((line) => {
      const l = line.toLowerCase();
      return (
        l &&
        !l.includes('apakah sudah sesuai') &&
        !/apakah\s+[^?\n]{0,40}sudah\s+sesuai/i.test(l) &&
        !l.includes('sudah sesuai?') &&
        !l.includes('menyetujui perubahan') &&
        !l.includes('setuju dengan perubahan') &&
        !l.includes('konfirmasi kembali') &&
        !l.includes('kami bantu konfirmasi')
      );
    })
    .join('\n')
    .toLowerCase();
  const lowerWithoutBillingCycle = lowerWithoutPrompts
    .replace(/siklus\s+tagihan[\s\S]{0,260}?(?:tanggal\s+6|akhir\s+bulan|setiap\s+bulan)/gi, ' ')
    .replace(/perubahan\s+pada\s+siklus\s+tagihan/gi, ' ');
  const isPeriodAlreadyMatched =
    lowerWithoutPrompts.length > 0 &&
    !lowerWithoutBillingCycle.includes('lakukan pembayaran terlebih dahulu') &&
    /(?:periode\s+(?:tagihan|penggunaan|pembayaran)|status\s+pembayaran|tagihan(?:nya)?|pembayaran(?:nya)?|billing(?:nya)?)\s+(?:saat\s+ini\s+|memang\s+|juga\s+)?(?:sudah|telah)\s+sesuai\b/i.test(
      lowerWithoutBillingCycle
    );
  const isFixBillingResolvedPhrase =
    lowerWithoutPrompts.length > 0 &&
    (/(?:periode\s+penggunaan|layanan\s+iconnet|jaringan\s+iconnet|status\s+pembayaran|tagihan(?:\s+yang\s+terbit)?)[\s\S]{0,120}(?:sudah|telah)\s+(?:kami\s+|bantu\s+|berhasil\s+)?(?:di\s*)?(?:sesuaikan|aktifkan|normalkan|perbarui|update|proses)/.test(
      lowerWithoutBillingCycle
    ) ||
      /(?:sudah|telah)\s+(?:kami\s+|bantu\s+)?(?:di\s*)?(?:sesuaikan|aktifkan|normalkan)[\s\S]{0,80}(?:periode\s+penggunaan|sampai\s+(?:dengan\s+)?akhir\s+bulan|keadaan\s+aktif|aktif\s+kembali)/.test(
        lowerWithoutBillingCycle
      ) ||
      /\b(?:saat\s+ini\s+)?dalam\s+keadaan\s+aktif\b/.test(lowerWithoutBillingCycle));

  const hasDataActionVerb =
    /(?:sudah|telah)\s+(?:kami\s+|bantu\s+|kami\s+bantu\s+|berhasil\s+)?(?:di\s*)?(?:ubah|perbarui|ganti|update|sesuaikan|proses|aktifkan|normalkan|lakukan\s+(?:perubahan|pergantian|penggantian|pembaruan|pengubahan)|pergantian|penggantian|perubahan|pembaruan)/.test(
      lowerWithoutBillingCycle
    ) ||
    /(?:perubahan|pergantian|penggantian)\s+(?:untuk\s+)?(?:nama\s*wifi|ssid|password|kata\s*sandi|email|e-mail|nomor|data)[\s\S]{0,60}?(?:sudah|telah|berhasil|selesai)/.test(
      lowerWithoutBillingCycle
    );
  const hasDataTargetNoun =
    /(?:password|kata\s*sandi|wifi|ssid|email|e-mail|nomor|no\.?\s*(?:hp|telp|wa|telepon)|data|billing|tagihan|layanan|jaringan)/.test(
      lowerWithoutBillingCycle
    );
  const hasPassiveDataVerb =
    /(?:password\s*(?:wifi)?|kata\s*sandi(?:\s*wifi)?|nama\s*wifi|ssid|email|nomor|data|perubahan|pergantian)\s+(?:sudah|telah)\s+(?:berhasil\s+)?(?:di\s*)?(?:ubah|perbarui|ganti|terubah|proses|lakukan|dilakukan|selesai)/.test(
      lowerWithoutBillingCycle
    );
  const hasWifiReconnectInstruction =
    ticketCategory === 'ubah_data' &&
    /(?:lupakan\s+jaringan|forget\s+network|sambungkan\s+(?:ulang|kembali)|menghubungkan\s+kembali)[\s\S]{0,120}?(?:nama\s*wifi|password|kata\s*sandi|ssid|baru)/.test(
      lowerWithoutBillingCycle
    );
  const isWifiOrPasswordChange =
    ticketCategory === 'ubah_data' &&
    /(?:password|kata\s*sandi|nama\s*wifi|ssid)/.test(lowerWithoutBillingCycle);

  if (
    lowerWithoutPrompts.length > 0 &&
    (isPeriodAlreadyMatched ||
      isFixBillingResolvedPhrase ||
      (ticketCategory !== 'fix_billing' &&
        ((hasDataActionVerb && hasDataTargetNoun) ||
          hasPassiveDataVerb ||
          hasWifiReconnectInstruction)))
  ) {
    return {
      type: 'data_updated',
      value: isPeriodAlreadyMatched
        ? 'Periode Tagihan Sudah Sesuai'
        : ticketCategory === 'fix_billing' || isFixBillingResolvedPhrase
        ? 'Fix Billing Selesai / Layanan Aktif'
        : isWifiOrPasswordChange
        ? 'Berhasil Ganti Password / WiFi'
        : 'Perubahan Data Selesai Diproses',
    };
  }

  // 4c. Cek penolakan eksplisit CS (tidak bisa diproses / tidak dapat ditindaklanjuti)
  const hasExplicitRefusal =
    /(?:tidak|belum|tdk|blm|gak|gk)\s+(?:dapat|bisa)\s+(?:kami\s+|bantu\s+|kami\s+bantu\s+)?(?:tindak\s*lanjuti|diproses|proses|dibuatkan(?:\s*tiket)?|buatkan(?:\s*tiket)?|diajukan|diperpanjang|perpanjang|ubah|ganti|sesuaikan)/i.test(
      text
    ) ||
    /(?:permohonan|permintaan|pengajuan|perubahan|perpanjangan|tiket)\s+(?:tersebut\s+)?(?:tidak|belum)\s+(?:dapat|bisa)\s+(?:kami\s+)?(?:proses|tindak\s*lanjuti|buatkan|setujui|lakukan)/i.test(
      text
    );
  if (hasExplicitRefusal) {
    return { type: 'rejected', value: 'Tidak Dapat Ditindaklanjuti CS' };
  }

  // 5. Cek chat diakhiri oleh CS (hanya jika tidak ditemukan tiket atau output resolusi lain)
  if (
    lower.includes('chat akan kami akhiri') ||
    lower.includes('chat kami akan akhiri') ||
    lower.includes('percakapan kami akhiri') ||
    lower.includes('sesi kami akhiri')
  ) {
    return { type: 'closed_by_cs', value: 'Sesi Diakhiri oleh CS ICONNET' };
  }

  return null;
}

// Konteks Waktu WITA (UTC+8) untuk Salam Penutup Alami
function getWitaTimeContext() {
  const now = new Date();
  const witaHours = (now.getUTCHours() + 8) % 24;
  const minutes = now.getUTCMinutes().toString().padStart(2, '0');

  let period = 'Malam';
  if (witaHours >= 5 && witaHours < 11) {
    period = 'Pagi';
  } else if (witaHours >= 11 && witaHours < 15) {
    period = 'Siang';
  } else if (witaHours >= 15 && witaHours < 18) {
    period = 'Sore';
  }

  return {
    timeStr: `${witaHours.toString().padStart(2, '0')}:${minutes} WITA`,
    period,
    greeting: `Selamat ${period}`,
  };
}

function detectTicketCategory(complaint) {
  const raw = String(complaint || '').trim();
  const upper = raw.toUpperCase();
  if (upper.includes('[KATEGORI: FIX BILLING]') || /(?:fix\s*billing|tiket\s*fdb|tanggal\s*bayar\s*terakhir)/i.test(raw)) {
    return 'fix_billing';
  }
  if (
    upper.includes('[KATEGORI: UBAH DATA]') ||
    /(?:ubah|ganti|pergantian|perubahan|rubah)\s+(?:data(?:\s+pelanggan)?|password|pw|kata\s*sandi|sandi|nama\s*wi-?fi|ssid|username|email|e-mail|no\.?\s*(?:hp|telp|telepon|wa|kontak)|nomor(?:\s*(?:hp|telp|telepon|wa|kontak))?)/i.test(
      raw
    ) ||
    /(?:nama\s*wi-?fi|ssid|username|password|pw|kata\s*sandi|sandi|email|e-mail|(?:no|nomor)\.?\s*(?:hp|telp|telepon|wa))\s*(?:baru|lama|pengganti)\b/i.test(
      raw
    ) ||
    /(?:^|\n)\s*(?:username|ssid|nama\s*wi-?fi|password|pw|kata\s*sandi|sandi)\s*[:=-]\s*\S+/i.test(raw)
  ) {
    return 'ubah_data';
  }
  return 'gangguan';
}

const ticketVisionCache = new Map();

async function loadTicketImageParts(ticketImages = []) {
  const parts = [];
  for (const img of (ticketImages || []).slice(0, 2)) {
    if (!img?.storage_path) continue;
    try {
      const { data: fileData, error } = await storageClient
        .from('ticket-images')
        .download(img.storage_path);
      if (error || !fileData) continue;
      const buffer = Buffer.from(await fileData.arrayBuffer());
      if (!buffer.length || buffer.length > 4 * 1024 * 1024) continue;
      const lowerPath = img.storage_path.toLowerCase();
      const mimeType = lowerPath.endsWith('.png')
        ? 'image/png'
        : lowerPath.endsWith('.webp')
        ? 'image/webp'
        : 'image/jpeg';
      parts.push({
        inline_data: {
          mime_type: mimeType,
          data: buffer.toString('base64'),
        },
      });
    } catch { }
  }
  return parts;
}

function parseAiJsonResponse(rawText) {
  const cleaned = String(rawText || '').replace(/```json/gi, '').replace(/```/g, '').trim();
  if (!cleaned) return null;
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object') {
      if (!parsed.action) parsed.action = 'reply';
      return parsed;
    }
  } catch { }
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed === 'object') {
        if (!parsed.action) parsed.action = 'reply';
        return parsed;
      }
    } catch { }
  }
  if (cleaned.startsWith('{') && cleaned.includes('"text"')) {
    return null;
  }
  return { action: 'reply', text: cleaned, is_closing: false, ticket_number: null };
}

async function callGeminiFlash({ systemPrompt, userPrompt, imageParts = [] }) {
  if (!geminiApiKey) {
    return { ok: false, error: 'GEMINI_API_KEY kosong' };
  }

  const geminiModels = ['gemini-3.5-flash-lite', 'gemini-flash-latest'];
  let lastError = 'Error Gemini';

  for (const modelName of geminiModels) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 16000);
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-goog-api-key': geminiApiKey,
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [
              {
                role: 'user',
                parts: [...imageParts, { text: userPrompt }],
              },
            ],
            generationConfig: {
              responseMimeType: 'application/json',
              temperature: 0.1,
              maxOutputTokens: 2048,
            },
          }),
          signal: controller.signal,
        }
      );

      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const msg = data?.error?.message || `HTTP ${res.status}`;
        lastError = `${modelName} ${res.status}: ${msg}`;
        if (res.status === 401 || res.status === 403) {
          return { ok: false, error: lastError };
        }
        continue;
      }

      const rawText = (data?.candidates?.[0]?.content?.parts || [])
        .map((p) => p?.text || '')
        .join('')
        .trim();
      const parsed = parseAiJsonResponse(rawText);
      if (!parsed || !parsed.text) {
        lastError = `${modelName}: Respons Gemini kosong atau tidak valid`;
        continue;
      }
      return { ok: true, parsed, model: modelName };
    } catch (err) {
      const msg = err?.name === 'AbortError' ? 'Timeout (>16s)' : err?.message || 'Error koneksi Gemini';
      lastError = `${modelName}: ${msg}`;
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: false, error: lastError };
}

async function callNvidiaBackup({ systemPrompt, userPrompt }) {
  if (!nvidiaApiKey) {
    return { ok: false, error: 'NVIDIA_NIM_API_KEY kosong' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 18000);
  try {
    const res = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${nvidiaApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.1,
        max_tokens: 350,
        chat_template_kwargs: { enable_thinking: false },
      }),
      signal: controller.signal,
    });

    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = data?.error?.message || `HTTP ${res.status}`;
      return { ok: false, error: `${res.status}: ${msg}` };
    }

    const rawContent = data?.choices?.[0]?.message?.content || '';
    const parsed = parseAiJsonResponse(rawContent);
    if (!parsed || !parsed.text) {
      return { ok: false, error: 'Respons NVIDIA kosong atau tidak valid' };
    }
    return { ok: true, parsed, model: 'nvidia/nemotron-3.5-lightning-30b-a3b' };
  } catch (err) {
    const msg = err?.name === 'AbortError' ? 'Timeout (>18s)' : err?.message || 'Error koneksi NVIDIA';
    return { ok: false, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

// Penjaga Deterministik Anti-Ngaco: deteksi penolakan syarat data/password oleh CS atau permintaan data pengganti
function detectDeterministicEscalation(incomingText, ticket, ticketCategory) {
  const raw = String(incomingText || '').trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();

  // Jangan pernah men-trigger pada prompt konfirmasi ulang biasa ("Apakah sudah sesuai?")
  const isNormalConfirm =
    lower.includes('apakah sudah sesuai') ||
    lower.includes('sudah sesuai?') ||
    lower.includes('apakah data sudah benar') ||
    lower.includes('menyetujui perubahan') ||
    lower.includes('setuju dengan perubahan');
  if (isNormalConfirm) return null;

  // 1. Syarat panjang/format kata sandi atau nama WiFi ditolak oleh CS
  const hasPasswordConstraintRejection =
    /(?:minimal\s+\d+\s+karakter|maksimal\s+\d+\s+karakter|terdiri\s+dari\s+\d+\s+karakter|melebihi\s+(?:batas|maksimal)|terlalu\s+(?:pendek|panjang))/i.test(
      raw
    ) ||
    /(?:kata\s*sandi|password|ssid|nama\s*wi-?fi|email).{0,80}(?:tidak\s*(?:sesuai\s+ketentuan|valid|dapat\s+digunakan|diizinkan|memenuhi)|sudah\s+(?:digunakan|terdaftar)|harus\s+(?:mengandung|kombinasi|berisi|antara)|tidak\s+boleh\s+(?:mengandung|memakai|spasi))/i.test(
      raw
    );

  const asksReplacementCredential =
    /(?:mohon|silakan|dibantu).{0,70}(?:informasikan\s+(?:kembali\s+)?(?:kata\s*sandi|password|nama\s*wifi|ssid|email)(?:\s*(?:baru|lain|pengganti))?|mengganti\s+(?:kata\s*sandi|password|nama\s*wifi)|kata\s*sandi\s+(?:yang\s+baru|lain)|password\s+(?:yang\s+baru|lain))/i.test(
      raw
    );

  if (hasPasswordConstraintRejection || (ticketCategory === 'ubah_data' && asksReplacementCredential)) {
    return 'CS menolak/meminta ulang data perubahan (mis. batas panjang/format password atau WiFi tidak sesuai ketentuan). Butuh input manual dari Admin/pelanggan.';
  }

  // 2. CS meminta nomor HP/WA namun data tiket benar-benar tidak punya nomor telepon sama sekali
  const rawHasPhone =
    /^\[RAW_WA_TEXT\]/i.test(String(ticket.complaint || '').trim()) &&
    /(?:08|\+?62\s*8)\d[\d\s-]{6,14}/.test(String(ticket.complaint || ''));
  const hasPhone = Boolean((ticket.phone || '').trim() || (ticket.alt_phone || '').trim() || rawHasPhone);
  if (
    !hasPhone &&
    /(?:informasikan|kirimkan).{0,40}(?:nomor\s*(?:telepon|telp|hp|wa|whatsapp)|no\.?\s*(?:hp|wa|telp))/i.test(raw)
  ) {
    return 'CS meminta nomor WhatsApp/telepon pelanggan, namun data nomor telepon tidak tersedia di tiket.';
  }

  return null;
}

// Penjaga Pasca-LLM Anti-Ngaco: blokir balasan AI jika mengarang password/SSID/email baru yang tidak ada di tiket/riwayat admin
function findInventedCredentialsInReply(replyText, ticket, adminHistoryText = '') {
  const reply = String(replyText || '').trim();
  if (!reply) return null;

  const allowedSource = [
    ticket.complaint,
    ticket.customer_id,
    ticket.pln_id,
    ticket.phone,
    ticket.alt_phone,
    ticket.email,
    ticket.address,
    ticket.name,
    adminHistoryText,
  ]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
  const allowedTokens = new Set(
    allowedSource
      .split(/[\s:,;"'`()\[\]{}]+/)
      .map((t) => t.replace(/[.,!?]+$/, '').trim())
      .filter(Boolean)
  );

  const stopWords = new Set([
    'terdaftar', 'sesuai', 'pelanggan', 'adalah', 'berikut', 'mohon', 'sudah',
    'tetap', 'sama', 'dengan', 'menjadi', 'untuk', 'kakak', 'terima', 'kasih',
    'masih', 'belum', 'tidak', 'perubahan', 'katasandi', 'password', 'sandi',
    'wifi', 'ssid', 'email', 'nomor', 'proses', 'diproses', 'bantu', 'dibantu',
    'karakter', 'baru', 'lama', 'ya', 'kak', 'di', 'ke',
  ]);

  const patterns = [
    /(?:password|kata\s*sandi|sandi|pw|ssid|nama\s*wi-?fi|username)(?:\s+yang)?(?:\s+baru)?(?:\s+(?:kami\s+)?(?:ubah|ganti|ubah\s+menjadi|diganti\s+menjadi|menjadi|adalah|yaitu))?\s*[:=-]\s*["'`]?([A-Za-z0-9@#$_.\-!]{4,32})["'`]?/gi,
    /(?:diubah|ubah|diganti|ganti)\s+menjadi\s*[:=-]?\s*["'`]?([A-Za-z0-9@#$_.\-!]{4,32})["'`]?/gi,
  ];

  for (const re of patterns) {
    for (const match of reply.matchAll(re)) {
      const candidate = String(match[1] || '').trim().replace(/[.,;:!?]+$/, '');
      if (!candidate || candidate.length < 4) continue;
      const lowerCand = candidate.toLowerCase();
      if (stopWords.has(lowerCand)) continue;
      if (!allowedTokens.has(lowerCand)) {
        return candidate;
      }
    }
  }
  return null;
}

const RAW_WA_REPLY_STOPWORDS = new Set([
  'terdaftar', 'sesuai', 'pelanggan', 'adalah', 'berikut', 'mohon', 'sudah',
  'tetap', 'sama', 'dengan', 'menjadi', 'untuk', 'kakak', 'terima', 'kasih',
  'masih', 'belum', 'tidak', 'perubahan', 'katasandi', 'password', 'sandi',
  'wifi', 'ssid', 'email', 'nomor', 'proses', 'diproses', 'bantu', 'dibantu',
  'bantuan', 'bantuannya', 'karakter', 'baru', 'lama', 'data', 'baik', 'diatas',
  'lanjut', 'internet', 'jaringan', 'laporan', 'tiket', 'kendala', 'iconnet',
  'silakan', 'tolong', 'infokan', 'informasikan', 'konfirmasi', 'kirim', 'dikirim',
  'dikirimkan', 'mengirim', 'mengirimkan', 'selamat', 'pagi', 'siang', 'sore', 'malam',
]);

/** Build a safe non-copying reply that points CS to the raw WA text sent above. */
function buildRawWaSafeReply(csSalutation, ticketCategory) {
  if (ticketCategory === 'ubah_data') {
    return `Baik ${csSalutation}, untuk data perubahan sesuai seperti yang sudah dikirimkan di atas ya Kak. Mohon dibantu proses lebih lanjut ya Kak. Terima kasih.`;
  }
  if (ticketCategory === 'fix_billing') {
    return `Baik ${csSalutation}, untuk data pembayaran sesuai seperti yang sudah dikirimkan di atas ya Kak. Mohon dibantu Buatkan Tiket FDB ya Kak. Terima kasih.`;
  }
  return `Baik ${csSalutation}, untuk data sesuai seperti yang sudah dikirimkan di atas ya Kak. Mohon dibantu proses lebih lanjut ya Kak. Terima kasih.`;
}

function extractRawSensitiveValues(ticket) {
  const values = new Set();
  const addToken = (raw) => {
    const cleaned = String(raw || '').trim().replace(/^["'`]+|["'`.,;:!?]+$/g, '');
    if (!cleaned || cleaned.length < 4) return;
    const lower = cleaned.toLowerCase();
    if (RAW_WA_REPLY_STOPWORDS.has(lower)) return;
    values.add(lower);
  };

  for (const field of [ticket?.customer_id, ticket?.pln_id, ticket?.phone, ticket?.alt_phone, ticket?.email]) {
    addToken(field);
    const digits = String(field || '').replace(/\D+/g, '');
    if (digits.length >= 7) {
      values.add(digits);
      if (digits.startsWith('62') && digits.length >= 9) values.add(`0${digits.slice(2)}`);
      if (digits.startsWith('0') && digits.length >= 9) values.add(`62${digits.slice(1)}`);
    }
  }

  const rawText = String(ticket?.complaint || '').replace(/^\[RAW_WA_TEXT\]\s*\n?/i, '');
  const kvMatches = rawText.matchAll(
    /(?:username|ssid|nama\s*wi-?fi|password|kata\s*sandi|sandi|pw|email|id\s*pelanggan|id\s*pln|no\.?\s*(?:hp|telp|wa|telepon)|cp(?:\s*alt)?)\s*(?:baru|lama|terdaftar)?\s*[:=-]\s*([^\n]+)/gi
  );
  for (const m of kvMatches) {
    const val = String(m[1] || '').trim();
    addToken(val);
    const digits = val.replace(/\D+/g, '');
    if (digits.length >= 7) values.add(digits);
    for (const part of val.split(/[\s/,;]+/)) {
      if (part.length >= 5) addToken(part);
    }
  }
  return Array.from(values);
}

/** Detect if an AI draft copies/repeats raw WA data fields instead of referring to the opening message. */
function detectCopiedRawDataInReply(replyText, ticket, latestIncomingBubble = '') {
  const reply = String(replyText || '').trim();
  if (!reply) return null;
  const lowerReply = reply.toLowerCase();
  const incomingUpper = String(latestIncomingBubble || '').toUpperCase();

  const digitsMatches = reply.replace(/[\s\-+]/g, '').match(/\d{7,}/g) || [];
  for (const d of digitsMatches) {
    if (!incomingUpper.includes(d)) return d;
  }

  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/i.test(reply)) {
    return 'email';
  }

  const explicitKvCopy = reply.match(
    /(?:id\s*pelanggan|id\s*pln|no\.?\s*(?:hp|telp|wa|telepon)|username|ssid|nama\s*wi-?fi|password|kata\s*sandi|sandi|pw|email)\s*(?:baru|lama|terdaftar)?\s*(?::|=|\badalah\b|\byaitu\b|\bmenjadi\b)\s*["'`]?([^\s,.;!?]{3,40})/i
  );
  if (explicitKvCopy?.[1]) {
    const candidate = explicitKvCopy[1].toLowerCase();
    if (!RAW_WA_REPLY_STOPWORDS.has(candidate)) return explicitKvCopy[1];
  }

  const sensitiveValues = extractRawSensitiveValues(ticket);
  for (const val of sensitiveValues) {
    const escaped = val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i').test(lowerReply)) {
      return val;
    }
  }
  return null;
}

const SAFE_MAX_AI_OUTBOUND_DEFAULT = 4;
const SAFE_MAX_TOTAL_OUTBOUND_DEFAULT = 6;
const SPAM_BURST_WINDOW_MS = 90 * 1000;
const SPAM_BURST_MIN_COUNT = 3;

function normalizeOutboundForCompare(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/^baik\s+(?:kak|pak|ibu|bpk)(?:\s+[a-z]+)?[\s,.:!-]*/i, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const REPETITIVE_STOPWORDS = new Set([
  'baik',
  'kak',
  'kakak',
  'pak',
  'ibu',
  'terima',
  'kasih',
  'banyak',
  'mohon',
  'bantu',
  'bantuan',
  'bantuannya',
  'dibantu',
  'ya',
  'yah',
  'untuk',
  'yang',
  'sudah',
  'telah',
  'dari',
  'dengan',
  'atas',
  'ini',
  'itu',
  'dan',
  'nya',
  'proses',
  'pengecekan',
]);

function extractSemanticTokens(normText) {
  return new Set(
    String(normText || '')
      .split(' ')
      .filter((w) => w.length >= 3 && !REPETITIVE_STOPWORDS.has(w))
  );
}

/** Detect if a proposed reply repeats or forces the same request sent previously. */
function isRepetitiveOrForcingReply(proposedText, previousTexts = []) {
  if (!Array.isArray(previousTexts) || previousTexts.length < 2) {
    return false;
  }
  const normProposed = normalizeOutboundForCompare(proposedText);
  if (!normProposed || normProposed.length < 16) return false;
  const propTokens = extractSemanticTokens(normProposed);

  const isForcingFdbOrProcess = (norm) =>
    /(?:buatkan\s+tiket\s+fdb|sinkron(?:kan)?\s+status\s+pembayaran)/.test(norm);

  let consecutiveForcingCount = 0;
  for (let i = previousTexts.length - 1; i >= 0; i--) {
    if (isForcingFdbOrProcess(normalizeOutboundForCompare(previousTexts[i]))) {
      consecutiveForcingCount++;
    } else {
      break;
    }
  }
  if (consecutiveForcingCount >= 2 && isForcingFdbOrProcess(normProposed)) {
    return true;
  }

  let matchCount = 0;
  for (const prev of previousTexts.slice(-3)) {
    const normPrev = normalizeOutboundForCompare(prev);
    if (!normPrev) continue;
    if (normProposed === normPrev) {
      matchCount++;
      continue;
    }
    const prevTokens = extractSemanticTokens(normPrev);
    if (propTokens.size >= 4 && prevTokens.size >= 4) {
      let overlap = 0;
      for (const t of propTokens) {
        if (prevTokens.has(t)) overlap++;
      }
      const jaccard = overlap / (propTokens.size + prevTokens.size - overlap);
      if (jaccard >= 0.8) {
        matchCount++;
      }
    }
  }
  return matchCount >= 2;
}

/** Count outbound chats to CS and stop AI automatically on high volume, burst, or repetitive spam. */
function evaluateOutboundSafetyGuard({
  outMessages = [],
  proposedText = '',
  incomingText = '',
  isClosingReply = false,
  maxAiTurnsSetting: maxTurnsOverride = SAFE_MAX_AI_OUTBOUND_DEFAULT,
  globalAiAutoEnabled: globalEnabledOverride = true,
  nowMs = Date.now(),
}) {
  const safeOut = (Array.isArray(outMessages) ? outMessages : []).filter(
    (m) => !String(m?.ig_mid || '').startsWith('photo_upload_')
  );
  const totalOutboundCount = safeOut.length;
  const aiMessages = safeOut.filter(
    (m) => m?.sender === 'ai' && !String(m?.ig_mid || '').startsWith('queue_wait_')
  );
  const aiOutboundCount = aiMessages.length;
  const effectiveMaxAi = Math.min(
    Math.max(2, Number(maxTurnsOverride) || SAFE_MAX_AI_OUTBOUND_DEFAULT),
    SAFE_MAX_AI_OUTBOUND_DEFAULT
  );
  const effectiveMaxTotal = Math.max(effectiveMaxAi + 2, SAFE_MAX_TOTAL_OUTBOUND_DEFAULT);

  if (globalEnabledOverride === false && !isClosingReply) {
    return {
      blocked: true,
      code: 'global_ai_off',
      totalOutboundCount,
      aiOutboundCount,
      reason: `Mode AI global sedang OFF (Chat ke CS tercatat ${totalOutboundCount}x, AI ${aiOutboundCount}x). Mode AI tiket dimatikan otomatis ke Manual.`,
    };
  }

  const recentBurstCount = aiMessages.filter((m) => {
    const ts = Date.parse(m?.created_at || '');
    return Number.isFinite(ts) && nowMs - ts <= SPAM_BURST_WINDOW_MS;
  }).length;

  if (recentBurstCount >= SPAM_BURST_MIN_COUNT) {
    return {
      blocked: true,
      code: 'burst_spam',
      totalOutboundCount,
      aiOutboundCount,
      reason: `Indikasi spam: bot sudah mengirim ${recentBurstCount}x balasan AI dalam 90 detik (Total chat ke CS: ${totalOutboundCount}x). Mode AI dimatikan otomatis ke Manual.`,
    };
  }

  const csAskedQuestion =
    /[?]|(?:apakah\s+.*sesuai|konfirmasi|mohon\s+(?:info|informasikan)|boleh\s+diinfo|lampirkan|kirimkan)/i.test(
      String(incomingText || '')
    );

  if (
    !isClosingReply &&
    proposedText &&
    (aiOutboundCount >= 3 || (!csAskedQuestion && aiOutboundCount >= 2)) &&
    totalOutboundCount >= 3 &&
    isRepetitiveOrForcingReply(
      proposedText,
      aiMessages.map((m) => m?.body || '')
    )
  ) {
    return {
      blocked: true,
      code: 'repetitive_spam',
      totalOutboundCount,
      aiOutboundCount,
      reason: `Indikasi spam / memaksa: draf balasan AI mengulang atau memaksa permintaan yang sama (Total chat ke CS: ${totalOutboundCount}x, AI: ${aiOutboundCount}x). Mode AI dimatikan otomatis ke Manual.`,
    };
  }

  if (!isClosingReply && (aiOutboundCount >= effectiveMaxAi || totalOutboundCount >= effectiveMaxTotal)) {
    return {
      blocked: true,
      code: 'outbound_limit',
      totalOutboundCount,
      aiOutboundCount,
      reason: `Batas aman chat ke CS tercapai (Total terkirim: ${totalOutboundCount}x, Balasan AI: ${aiOutboundCount}x). Mode AI dimatikan otomatis ke Manual agar tidak spam.`,
    };
  }

  return {
    blocked: false,
    code: null,
    totalOutboundCount,
    aiOutboundCount,
    reason: null,
  };
}

// Otak AI: Gemini Flash Utama (+ Vision Warna Indikator & Jenis Foto Modem) dengan Backup NVIDIA Nemotron
async function generateAIReply(ticket, incomingMessage, latestIncomingBubble = '', fullConversationText = '') {
  const ticketCategory = detectTicketCategory(ticket.complaint);
  const isRawWaText = /^\[RAW_WA_TEXT\]/i.test(String(ticket.complaint || '').trim());
  const isLoss = (ticket.complaint || '').toLowerCase().includes('loss') || (ticket.complaint || '').toLowerCase().includes('los');
  const cachedVision = ticketVisionCache.get(ticket.id) || null;
  const statusIndikatorText = cachedVision?.indicatorSummary
    ? cachedVision.indicatorSummary
    : isLoss
    ? 'lampu indikator merah (LOS)'
    : 'tidak ada indikator merah';
  const timeContext = getWitaTimeContext();

  // Ekstrak nama CS jika ada di riwayat pesan masuk (contoh: "dengan Nia yang akan membantu")
  let csName = '';
  const csMatch = (fullConversationText || incomingMessage || '').match(/dengan\s+([A-Za-z]+)\s+yang\s+(?:akan\s+)?membantu/i);
  if (csMatch && csMatch[1]) {
    csName = csMatch[1].trim();
  }
  const csSalutation = csName ? `Kak ${csName}` : 'Kak';

  // Fast-path: Jika CS melakukan konfirmasi ulang data ubah data/billing dan bertanya "Apakah sudah sesuai?"
  const latestOnly = (latestIncomingBubble || incomingMessage || '').trim();
  const latestLower = latestOnly.toLowerCase();
  const isDataConfirmationPrompt =
    latestLower.includes('apakah sudah sesuai') ||
    latestLower.includes('apakah data sudah sesuai') ||
    latestLower.includes('apakah data tersebut sudah sesuai') ||
    latestLower.includes('sudah sesuai?') ||
    latestLower.includes('apakah data sudah benar') ||
    latestLower.includes('menyetujui perubahan') ||
    latestLower.includes('setuju dengan perubahan');

  if (isDataConfirmationPrompt && ticketCategory !== 'fix_billing') {
    const confirmText = `Baik ${csSalutation}, sudah sesuai. Silakan dibantu proses perubahannya ya Kak. Terima kasih.`;
    return {
      action: 'reply',
      text: confirmText,
      is_closing: false,
      ticket_number: null,
    };
  }

  // Penjaga Deterministik Anti-Ngaco: langsung tahan ke admin bila CS menolak syarat password/data atau minta pengganti
  const latestEscalationReason = detectDeterministicEscalation(latestOnly || incomingMessage, ticket, ticketCategory);
  if (latestEscalationReason) {
    logEvent(`🛡️ [ANTI-NGACO] Eskalasi ke Admin: ${latestEscalationReason}`);
    return {
      action: 'escalate',
      reason: latestEscalationReason,
      text: '',
      is_closing: false,
      ticket_number: null,
    };
  }

  // Ambil riwayat balasan manual Admin sebelumnya agar koreksi Admin diakui sebagai sumber data valid
  let adminHistoryText = '';
  try {
    const { data: adminMsgs } = await db
      .from('ticket_messages')
      .select('body')
      .eq('ticket_id', ticket.id)
      .eq('direction', 'out')
      .eq('sender', 'admin');
    if (Array.isArray(adminMsgs)) {
      adminHistoryText = adminMsgs.map((m) => m.body || '').filter(Boolean).join('\n');
    }
  } catch { }

  const contactInfo = ticket.alt_phone
    ? `nomor alternatif di ${ticket.alt_phone} dan nomor WhatsApp di ${ticket.phone || '-'}`
    : `nomor WhatsApp/telepon di ${ticket.phone || '-'}`;

  // Cek apakah tiket memiliki foto lampiran di database Neon
  let hasImages = false;
  let ticketImageRows = [];
  try {
    const { data: ticketImages } = await db
      .from('ticket_images')
      .select('id, storage_path')
      .eq('ticket_id', ticket.id);
    ticketImageRows = Array.isArray(ticketImages) ? ticketImages : [];
    hasImages = ticketImageRows.length > 0;
  } catch { }

  const photoInfo = cachedVision?.photoSummary
    ? cachedVision.photoSummary
    : hasImages
    ? 'foto lampiran sudah dikirim di atas (bedakan dengan jujur dari isi foto: jika hanya tampak lampu indikator modem depan, sampaikan foto lampu indikator modem sudah dilampirkan namun foto nomor SN tidak terlampir; JANGAN mengklaim nomor SN sudah dikirim bila tidak ada foto stiker SN belakang)'
    : 'untuk foto saat ini belum dapat kami lampirkan';

  const defaultPhotoSafeReply = hasImages
    ? 'foto lampiran sudah dikirimkan di atas (untuk foto lain yang belum terlampir belum tersedia saat ini)'
    : 'untuk foto saat ini belum dapat kami lampirkan';

  const cleanComplaintForReply = (ticket.complaint || '')
    .replace(/\[KATEGORI:[^\]]+\]\s*/gi, '')
    .trim();

  const strictRawNonCopy = isRawWaText && ticketCategory === 'ubah_data';

  const defaultSafeReply = strictRawNonCopy
    ? buildRawWaSafeReply(csSalutation, ticketCategory)
    : ticketCategory === 'ubah_data'
    ? `Baik ${csSalutation}, mohon bantuannya untuk proses perubahan data pelanggan sesuai rincian (${cleanComplaintForReply || 'perubahan data'}). Untuk ${contactInfo}. Mohon dibantu proses lebih lanjut ya Kak. Terima kasih.`
    : ticketCategory === 'fix_billing'
    ? `Baik ${csSalutation}, mohon bantuannya untuk proses Fix Billing / Buatkan Tiket FDB sesuai rincian pembayaran pelanggan. Untuk ${contactInfo}. Terima kasih.`
    : `Baik ${csSalutation}, kendala ${cleanComplaintForReply || 'internet'} (${statusIndikatorText}) terjadi sejak hari ini. Untuk ${contactInfo}, dan ${cachedVision?.photoSummary || defaultPhotoSafeReply}. Mohon bantuannya untuk diproses laporan gangguannya ya Kak. Terima kasih.`;

  const categoryGuidance =
    ticketCategory === 'ubah_data'
      ? `   - KATEGORI TIKET: UBAH DATA PELANGGAN (bukan gangguan jaringan). Jangan mengarang tentang restart modem atau lampu LOS merah. Jawab sesuai rincian permintaan ubah data pada kolom Keluhan (${ticket.complaint || '-'}) dan kontak (${contactInfo}).
   - Jika CS melakukan konfirmasi ulang data lalu bertanya "Apakah sudah sesuai?" atau "Menyetujui perubahan?", jawab tegas: "Baik ${csSalutation}, sudah sesuai. Silakan dibantu proses perubahannya ya Kak. Terima kasih." dengan is_closing: false (jangan tutup sesi dulu sebelum CS selesai memproses perubahan).
   - Jika CS menginformasikan perubahan nama WiFi / password / data SUDAH dilakukan/diproses atau meminta lupakan jaringan & hubungkan kembali (meski di akhir CS bertanya "ada lagi yang dapat kami bantu?"): JANGAN minta proses/pengecekan lagi! Balas ucapan penutup ramah ("Baik ${csSalutation}, sudah cukup dan terima kasih banyak atas bantuannya. Akan kami informasikan ke pelanggan. ${timeContext.greeting}!"), WAJIB set is_closing: true, dan ticket_number: "Berhasil Ganti Password / WiFi" (atau "Perubahan Data Selesai Diproses").`
      : ticketCategory === 'fix_billing'
      ? `   - KATEGORI TIKET: FIX BILLING / PEMBAYARAN (bukan gangguan fisik modem). Jangan mengarang tentang restart modem atau lampu LOS merah.
   - INGAT: Data lengkap (Invoice, nominal, tanggal bayar, status LUNAS, nomor WA) SUDAH terkirim di pesan pembuka paling atas. JANGAN ulangi semua angka/data itu lagi kecuali CS menanyakannya!
   - Baca pesan CS dengan cermat dan sesuaikan jawaban secara alami:
     1) Jika CS hanya menyapa ("dengan ... yang akan membantu"), berterima kasih atas data ("terima kasih atas data yang disampaikan"), atau meminta maaf atas kendala: balas SUPER SINGKAT 1 kalimat saja TANPA mengulang invoice/nominal/nomor HP (contoh: "Baik ${csSalutation}, terima kasih. Mohon bantuannya untuk cek dan Buatkan Tiket FDB ya Kak."). Set is_closing: false, ticket_number: null.
     2) Jika CS menjelaskan ketentuan umum siklus tagihan (tanggal 25/akhir bulan/tanggal 6) atau menyebut status isolir/belum bayar padahal sudah LUNAS: balas singkat TANPA spam invoice/HP (contoh: "Baik ${csSalutation}, pembayarannya sudah dilakukan (status LUNAS). Mohon bantu Buatkan Tiket FDB agar statusnya tersinkronkan ya Kak."), set is_closing: false, ticket_number: null.
     3) Jika CS secara spesifik menanyakan nomor kontak alternatif atau mengonfirmasi data ("Apakah sudah sesuai?"): jawab hanya yang ditanyakan (${contactInfo} / "sudah sesuai") + minta diproses / Buatkan Tiket FDB, set is_closing: false, ticket_number: null.
     4) Jika CS menginformasikan periode penggunaan/tagihan sudah disesuaikan, sudah sesuai (bukan bertanya "apakah sudah sesuai?"), layanan sudah aktif kembali, atau bertanya "Apakah ada hal lain yang dapat kami bantu?": ucapkan terima kasih penutup dengan ramah dan akhiri "${timeContext.greeting}!" (JANGAN meminta Buatkan Tiket FDB dan JANGAN menulis "Mohon bantuannya untuk diproses lebih lanjut"), WAJIB set is_closing: true, dan ticket_number: "Periode Tagihan Sudah Sesuai" (atau "Fix Billing Selesai / Layanan Aktif").
     5) Jika CS menolak atau menjelaskan alasan spesifik mengapa tidak bisa diproses/dibuatkan tiket FDB (misal layanan downgrade/tagihan baru memang wajib bayar atau "tidak dapat kami tindaklanjuti"): JANGAN MEMAKSA meminta Buatkan Tiket FDB dan JANGAN menulis "Mohon bantuannya untuk diproses lebih lanjut"! Terima penjelasan CS dengan sopan, sampaikan akan diinfokan ke pelanggan, akhiri "${timeContext.greeting}!", WAJIB set is_closing: true, dan ticket_number: "Tidak Dapat Ditindaklanjuti CS".
     6) Jika CS memberikan nomor tiket resmi baru (kode 8 karakter seperti RPH...): set is_closing: true dan ticket_number: "[KODE_TIKET]".`
      : `   - Pertanyaan sejak kapan kendala: Jawab "terjadi sejak hari ini / tadi siang".
   - Pertanyaan foto modem dan nomor SN: ${
     cachedVision?.photoSummary
       ? `Jawab jujur sesuai hasil foto: "${cachedVision.photoSummary}".`
       : hasImages
       ? 'PERIKSA foto yang dilampirkan! Jika foto hanya menampilkan lampu indikator modem depan dan TIDAK menampilkan stiker nomor SN bagian belakang, jawab jujur: "untuk foto lampu indikator modem sudah dilampirkan seperti di atas, sedangkan untuk foto nomor SN belum terlampirkan." Sebaliknya jika hanya foto stiker SN belakang, sebut hanya foto SN yang terlampir. JANGAN pernah mengklaim SN sudah dikirim bila fotonya bukan foto SN!'
       : 'Jawab "untuk foto modem dan nomor SN saat ini belum terlampirkan".'
   }
   - Kondisi modem: Jawab "${statusIndikatorText}".
   - Apakah sudah restart modem: Jawab "sudah dicoba matikan dan restart modem selama beberapa menit namun kendala tetap sama".`;

  const prompt = `Kamu sedang chat ke Customer Service (CS) ICONNET untuk melaporkan/menindaklanjuti kendala layanan pelanggan atas nama "${ticket.name}".

ATURAN PALING KRUSIAL:
0. ANTI-HALUSINASI / DILARANG KERAS MENGARANG DATA:
   - JANGAN PERNAH mengarang, memotong, menyingkat, mengubah, atau menebak password WiFi, nama WiFi/SSID, email, nomor HP, atau ID baru yang TIDAK ADA di DATA PELANGGAN KITA.${
     strictRawNonCopy
       ? `\n   - ATURAN MUTLAK FORMAT WA MENTAH (UBAH DATA): Tiket ini memakai teks WA mentah yang sudah dikirim di pesan pembuka paling atas. DILARANG KERAS menyalin, mengetik ulang, atau menyebutkan ulang ID pelanggan, nomor HP/WA, email, nama WiFi/SSID, maupun password/kata sandi di balasan! Jika CS menanyakan atau meminta rincian data (selain konfirmasi "apakah sudah sesuai?" / salam penutup / nomor tiket / penolakan), cukup rujuk ke data atas: "Baik ${csSalutation}, untuk data perubahan sesuai seperti yang sudah dikirimkan di atas ya Kak. Mohon dibantu proses lebih lanjut ya Kak. Terima kasih."`
       : isRawWaText
       ? `\n   - CATATAN FORMAT WA MENTAH: Data lengkap pelanggan sudah dikirim mentah di pesan pembuka paling atas, jadi JANGAN menyalin ulang data jika hanya sapaan awal CS; namun tetap jawab spesifik jika CS meminta foto modem/SN atau nomor alternatif.`
       : ''
   }
   - Jika CS menolak password/WiFi/data (misal terlalu panjang/pendek, minimal 8 maksimal 12 karakter, format ditolak) atau meminta data/password pengganti yang tidak tersedia di DATA PELANGGAN KITA -> WAJIB keluarkan {"action": "escalate", "reason": "penjelasan singkat untuk admin", "text": "", "is_closing": false, "ticket_number": null}.
1. GAYA BAHASA ON POINT, ANTI-SPAM DATA, & TIDAK AMBIGU:
   - Jawab langsung ke inti (to the point, maksimal 1-2 kalimat ringkas), sopan, alami, dan jelas.
   - DILARANG SPAM / MENGULANG DATA: Data pelanggan (ID, invoice, nominal, tanggal bayar, nomor WA) SUDAH dikirim lengkap di chat pembuka paling atas dan sudah dibaca CS. JANGAN mengulang nomor invoice, nominal, tanggal bayar, atau nomor telepon lagi KECUALI CS secara eksplisit menanyakannya!
   - Jika CS hanya menyapa, berterima kasih atas data yang disampaikan, atau meminta maaf atas kendala -> cukup balas 1 kalimat singkat natural (contoh: "Baik ${csSalutation}, terima kasih banyak. Mohon dibantu proses pengecekannya ya Kak.") tanpa membuang data lagi.
   - DILARANG KERAS mengklaim data/nomor sebagai milik pribadi atau menyebut "pelanggan saya", "nomor saya", "nomor kontak saya", "tagihan saya", "pembayaran saya", "status saya", atau "saya sudah membayar"!
   - DILARANG menulis kaku/bertele-tele, mengulang nama lengkap pelanggan, atau memakai kata "pelanggan tersebut", "atas nama pelanggan tersebut", maupun "minta bantuannya".
   - DILARANG KERAS mengucapkan "terima kasih telah menjadi pelanggan setia ICONNET" atau meminta maaf atas kendala ("kami mohon maaf atas ketidaknyamanan").
   - DILARANG menyapa dengan nama akun IG pelapor kita sendiri (${myIgUsername ? `"Kak ${myIgUsername}", ` : ''}"Kak Artha", "Kak Semadi", dsb).
   - DILARANG mengulang atau menjiplak template salam pembuka CS.
2. LAWAN BICARAMU ADALAH CS ICONNET:
   - Sapa CS dengan: "${csSalutation}".
3. TUGASMU ADALAH MEMBERIKAN DATA PELANGGAN SECARA ON POINT:
   - Pertanyaan nomor kontak alternatif: ${ticket.alt_phone ? `Jawab singkat: "Untuk kontak terdaftar di nomor alternatif ${ticket.alt_phone} dan nomor utama ${ticket.phone}."` : `Jawab singkat: "Tidak ada nomor alternatif, hanya nomor utama terdaftar di ${ticket.phone || '-'}."`}.
${categoryGuidance}
   - Jika percakapan BELUM selesai (is_closing: false), akhiri dengan meminta bantuan diproses lebih lanjut ya Kak. Terima kasih.

4. PENUTUPAN TIKET:
   - Jika CS SUDAH MEMBERIKAN NOMOR TIKET RESMI (misal 8 karakter seperti "R2J9KM3E" atau "IN..."):
     Set is_closing: true, ticket_number: "[KODE_TIKET]", dan jawab: "Baik ${csSalutation}, terima kasih banyak atas bantuannya. ${timeContext.greeting}!"
   - Jika CS menginfokan gangguan massal / terisolir / perbaikan sistem / perubahan sudah diproses / Fix Billing selesai atau ditolak:
     Set is_closing: true, ticket_number: "[Keterangan]", dan beri ucapan terima kasih penutup.
   - Jika belum ada nomor tiket DAN belum ada penyelesaian/penolakan akhir dari CS: DILARANG set is_closing: true!

DATA PELANGGAN KITA:
- Nama: ${ticket.name}
- ID Pelanggan: ${ticket.customer_id}
- No Telepon: ${ticket.phone || '-'}
- No Telepon Alternatif: ${ticket.alt_phone || 'Tidak Ada'}
- Keluhan / Permintaan: ${String(ticket.complaint || '').replace(/^\[RAW_WA_TEXT\]\s*\n?/i, '').trim()}
- Kondisi Indikator Modem (teks/cache): ${ticketCategory === 'gangguan' ? statusIndikatorText : 'Tidak relevan (bukan gangguan fisik)'}
- Foto Lampiran: ${hasImages ? 'SUDAH TERKIRIM' : 'BELUM TERSEDIA'}${hasImages && ticketCategory === 'gangguan' ? '\n- ANALISIS FOTO MODEM (WAJIB TELITI & JUJUR): Perhatikan gambar perangkat/modem yang dilampirkan!\n  1) Di "indicator_summary": simpulkan warna lampu indikator LED yang benar-benar terlihat (misal: "lampu indikator LOS menyala merah, lampu POWER hijau").\n  2) Di "photo_summary": bedakan dengan jelas apakah foto hanya menunjukkan bagian DEPAN / lampu indikator modem saja, stiker SN bagian BELAKANG saja, atau keduanya (contoh: "foto lampu indikator modem sudah dilampirkan seperti di atas, namun foto nomor SN tidak terlampir"). Gunakan kesimpulan jujur ini di jawaban "text" jika CS meminta foto SN atau foto modem!' : ''}

KELUARAN HANYA JSON VALID:
{
  "action": "reply" | "escalate",
  "reason": "isi alasan singkat jika action=escalate, selain itu null",
  "text": "isi balasan ke CS (kosongkan jika action=escalate)",
  "ticket_number": null,
  "is_closing": false,
  "indicator_summary": null,
  "photo_summary": null
}`;

  if (!geminiApiKey || !nvidiaApiKey) {
    await syncRemoteConfig();
  }

  if (!geminiApiKey && !nvidiaApiKey) {
    console.warn('⚠️ [AI] GEMINI_API_KEY dan NVIDIA_NIM_API_KEY belum tersedia di server maupun lokal.');
    return {
      action: 'reply',
      text: defaultSafeReply,
      is_closing: false,
      ticket_number: null,
    };
  }

  const rawIncomingLines = String(incomingMessage || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const normalizedLatest = latestOnly.replace(/\s+/g, ' ').trim();
  const priorLines = rawIncomingLines.filter((line) => {
    const normLine = line.replace(/\s+/g, ' ').trim();
    return normLine && normLine !== normalizedLatest;
  });
  const priorContextBlock = priorLines.slice(-2).join('\n');
  const structuredIncomingPrompt = `${
    priorContextBlock
      ? `Pesan CS sebelumnya (HANYA referensi konteks — JANGAN jawab ulang pertanyaan lama yang sudah terlewat/diterima CS):\n"""\n${priorContextBlock}\n"""\n\n`
      : ''
  }PESAN CS TERBARU (FOKUS UTAMA — JAWAB PESAN INI SAJA):\n"""\n${latestOnly || incomingMessage.trim()}\n"""`;

  const rawFormatReminder = strictRawNonCopy
    ? ' INGAT FORMAT WA MENTAH UBAH DATA: DILARANG menyalin atau menyebutkan ulang ID pelanggan, nomor HP, email, username/SSID, atau password di balasan! Cukup bilang data perubahan sesuai seperti yang sudah dikirimkan di atas ya Kak.'
    : '';

  const userPrompt =
    ticketCategory === 'gangguan'
      ? `${structuredIncomingPrompt}\n\nTugasmu: FOKUS menjawab "PESAN CS TERBARU" di atas secara langsung dan to the point sesuai data terdaftar pelanggan ${ticket.name} (sapa CS dengan "${csSalutation}"). Abaikan pertanyaan lama yang sudah dijawab sebelumnya. Berikan hanya info yang relevan dengan pesan terbaru (kendala indikator: ${statusIndikatorText} — jika ada foto terlampir utamakan hasil pengamatan warna LED dari foto, kontak terdaftar: ${contactInfo}, foto modem: ${photoInfo}).${rawFormatReminder} DILARANG menyebut "pelanggan saya" / "nomor saya" / "kontak saya". Kembalikan format JSON saja.`
      : `${structuredIncomingPrompt}\n\nTugasmu: FOKUS menjawab "PESAN CS TERBARU" di atas secara singkat dan natural (sapa CS dengan "${csSalutation}") untuk kategori ${ticketCategory === 'ubah_data' ? 'UBAH DATA' : 'FIX BILLING'}. Catatan: seluruh rincian pelanggan sudah dikirim di pesan pembuka paling atas, jadi JANGAN spam mengulang nomor telepon/invoice/nominal kecuali CS menanyakannya di pesan terbaru.${rawFormatReminder} Jika CS hanya berterima kasih atas data atau meminta maaf atas kendala, cukup balas singkat 1 kalimat (mis. "Oke Kak, terima kasih. Mohon dibantu proses ya Kak."). Abaikan pertanyaan lama di konteks sebelumnya. DILARANG menyebut "pelanggan saya", "nomor saya", "pelanggan tersebut", atau lampu modem. Jika CS sudah menyelesaikan penyesuaian atau menolak dengan alasan jelas, tutup ramah (is_closing: true). Kembalikan format JSON saja.`;

  try {
    let imageParts = [];
    if (
      geminiApiKey &&
      hasImages &&
      ticketCategory === 'gangguan' &&
      (!cachedVision?.indicatorSummary || !cachedVision?.photoSummary)
    ) {
      imageParts = await loadTicketImageParts(ticketImageRows);
    }

    let parsed = null;
    if (geminiApiKey) {
      const geminiRes = await callGeminiFlash({
        systemPrompt: prompt,
        userPrompt,
        imageParts,
      });
      if (geminiRes.ok && geminiRes.parsed) {
        parsed = geminiRes.parsed;
        logEvent(`✓ [AI GEMINI] Balasan dibuat via ${geminiRes.model}${imageParts.length > 0 ? ` (+${imageParts.length} foto modem)` : ''}.`);
        const summary = typeof parsed.indicator_summary === 'string' ? parsed.indicator_summary.trim() : '';
        const photoSum = typeof parsed.photo_summary === 'string' ? parsed.photo_summary.trim() : '';
        const nextIndicator = summary && summary.toLowerCase() !== 'null'
          ? summary
          : cachedVision?.indicatorSummary || '';
        const nextPhoto = photoSum && photoSum.toLowerCase() !== 'null'
          ? photoSum
          : cachedVision?.photoSummary || '';
        if (nextIndicator || nextPhoto) {
          ticketVisionCache.set(ticket.id, {
            indicatorSummary: nextIndicator,
            photoSummary: nextPhoto,
          });
          if (summary && summary.toLowerCase() !== 'null') {
            logEvent(`📷 [GEMINI VISION] Warna indikator modem: "${summary}"`);
          }
          if (photoSum && photoSum.toLowerCase() !== 'null') {
            logEvent(`📷 [GEMINI VISION] Isi foto lampiran: "${photoSum}"`);
          }
        }
      } else {
        console.warn(`⚠️ [AI GEMINI] Gagal (${geminiRes.error}), beralih ke backup NVIDIA Nemotron...`);
      }
    }

    if (!parsed && nvidiaApiKey) {
      const nvidiaRes = await callNvidiaBackup({
        systemPrompt: prompt,
        userPrompt,
      });
      if (nvidiaRes.ok && nvidiaRes.parsed) {
        parsed = nvidiaRes.parsed;
        logEvent(`✓ [AI BACKUP NVIDIA] Balasan dibuat via ${nvidiaRes.model}.`);
      } else {
        console.warn(`⚠️ [AI BACKUP NVIDIA] Gagal (${nvidiaRes.error}).`);
      }
    }

    if (!parsed) {
      parsed = { action: 'reply', text: defaultSafeReply, is_closing: false, ticket_number: null };
    }

    // Post-processing Sanitizer untuk menjamin 100% akurasi respon
    if (parsed.text) {
      const lower = parsed.text.toLowerCase();
      const lowerIncoming = incomingMessage.toLowerCase();

      // 1. Deteksi jika LLM tersesat/parroting menjiplak pesan CS
      const isParrotPhrase =
        lower.includes('pelanggan setia') ||
        lower.includes('mohon maaf atas ketidaknyamanan') ||
        lower.includes('mohon melengkapi informasi data pendukung') ||
        lower.includes('agar dapat dilakukan tindak lanjut') ||
        lower.includes('apakah dapat diinformasikan sejak kapan') ||
        lower.includes('apakah dapat dibantu informasikan nomor') ||
        lower.includes('mohon dibantu mengirimkan foto perangkat') ||
        lower.includes('mohon bantuannya untuk mengirimkan lampiran') ||
        lower.includes('mohon bantuannya untuk kirimkan lampiran') ||
        lower.includes('ada lagi yang dapat kami bantu') ||
        lower.includes('hal lain yang dapat kami bantu') ||
        lower.includes('ada informasi lain') ||
        lower.includes('kami masih menunggu jawaban') ||
        lower.includes('menunggu jawaban kakak') ||
        lower.includes('saat ini kami masih') ||
        lower.includes('akan kami bantu buatkan') ||
        lower.includes('id pelaporannya agar di lakukan') ||
        lower.includes('mohon kesediaannya menunggu');

      // Cek apakah LLM mengulang kalimat CS dengan panjang signifikan (> 40 karakter sama)
      const isVerbatimEcho =
        lowerIncoming.length > 50 &&
        lower.length > 50 &&
        (lowerIncoming.includes(lower.slice(0, 50)) || lower.includes(lowerIncoming.slice(0, 50)));

      if (isParrotPhrase || isVerbatimEcho) {
        logEvent('⚠️ [AI SANITIZER] Terdeteksi LLM menjiplak kalimat CS! Mengganti ke jawaban aman terstruktur.');
        const outcomePre = extractTicketOutcome(incomingMessage, ticketCategory);
        const isClosingPre =
          parsed.is_closing ||
          (ticketCategory === 'fix_billing' &&
            (outcomePre?.type === 'data_updated' || outcomePre?.type === 'rejected'));
        parsed.text = isClosingPre
          ? `Baik ${csSalutation}, sudah cukup dan terima kasih banyak atas bantuannya. ${timeContext.greeting}!`
          : defaultSafeReply;
      }

      // 2. Bersihkan jika LLM menyapa nama akun pelapor kita sendiri atau nama pelanggan
      if (myIgUsername) {
        const escapedIg = myIgUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        parsed.text = parsed.text.replace(new RegExp(`\\b(?:Kak|Pak|Ibu)?\\s*${escapedIg}\\b`, 'gi'), csSalutation);
      }
      parsed.text = parsed.text.replace(/\b(?:Kak|Pak|Ibu)?\s*(?:Artha|Semadi|Sanjaya)\b/gi, csSalutation);

      if (ticket.name) {
        const escapedName = ticket.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const nameRegex = new RegExp(`\\b(?:Kak|Pak|Ibu|Bpk)\\s+${escapedName}\\b`, 'gi');
        parsed.text = parsed.text.replace(nameRegex, csSalutation).trim();
        const redundantNameRegex = new RegExp(`\\b(?:pelanggan\\s+)?(?:atas\\s+nama\\s+)?${escapedName}\\b`, 'gi');
        parsed.text = parsed.text.replace(redundantNameRegex, '').trim();
      }

      // 3. Hindari klaim ambigu ("pelanggan saya", "nomor saya") atau kata kaku ("pelanggan tersebut")
      parsed.text = parsed.text
        .replace(/\batas\s+nama\s+pelanggan\s+tersebut\b/gi, '')
        .replace(/\b(?:layanan|tagihan|pembayaran|status|data)\s+pelanggan\s+tersebut\b/gi, (m) =>
          m.split(/\s+/)[0]
        )
        .replace(/\bpelanggan\s+tersebut\b/gi, '')
        .replace(/\bpelanggan\s+saya\b/gi, 'pelanggan')
        .replace(/\bnomor(?:\s+(?:telepon|telp|hp|wa|kontak|alternatif|utama|terdaftar)){0,3}\s+saya\b/gi, 'nomor terdaftar')
        .replace(/\b(?:no\.?\s*(?:hp|telp|wa|telepon)|kontak)(?:\s+(?:alternatif|utama))?\s+saya\b/gi, 'nomor kontak terdaftar')
        .replace(/\bsaya\s+(?:sudah|telah)\s+membayar\b/gi, 'pembayaran sudah dilakukan')
        .replace(/\bdata\s+pembayaran\s+saya\b/gi, 'data pembayaran terdaftar')
        .replace(/\b(tagihan|pembayaran|status|layanan|internet)\s+saya\b/gi, '$1')
        .replace(/\bminta\s+bantuannya\b/gi, 'mohon bantuannya')
        .replace(/\bKak\s+Kak\b/gi, 'Kak')
        .replace(/\s+([.,!?])/g, '$1')
        .replace(/\s{2,}/g, ' ')
        .trim();
    } else {
      parsed.text = defaultSafeReply;
    }

    // 4. Penjagaan ketat closing & ticket_number agar AI tidak pernah menutup sesi secara prematur
    const verifiedOutcome = extractTicketOutcome(incomingMessage, ticketCategory);
    const latestAskingFollowUp = isCsAskingFollowUp(latestOnly);
    const aiFixBillingOutcome =
      ticketCategory === 'fix_billing' &&
      parsed.is_closing === true &&
      !latestAskingFollowUp &&
      parsed.ticket_number &&
      String(parsed.ticket_number).trim().toLowerCase() !== 'null'
        ? String(parsed.ticket_number).trim().slice(0, 80)
        : null;

    if (
      !latestAskingFollowUp &&
      (verifiedOutcome?.type === 'data_updated' || verifiedOutcome?.type === 'rejected')
    ) {
      parsed.is_closing = true;
      parsed.ticket_number = verifiedOutcome.value;
      const lowerReply = (parsed.text || '').toLowerCase();
      const stillAskingProcess =
        lowerReply.includes('proses pengecekan') ||
        lowerReply.includes('mohon dibantu proses') ||
        lowerReply.includes('diproses lebih lanjut') ||
        lowerReply.includes('buatkan tiket');
      if (parsed.text === defaultSafeReply || stillAskingProcess) {
        parsed.text =
          verifiedOutcome.type === 'rejected'
            ? `Baik ${csSalutation}, terima kasih banyak atas penjelasan dan konfirmasinya. Akan kami informasikan ke pelanggan. ${timeContext.greeting}!`
            : `Baik ${csSalutation}, sudah cukup dan terima kasih banyak atas bantuannya. Akan kami informasikan ke pelanggan. ${timeContext.greeting}!`;
      }
    }

    if (parsed.ticket_number && !isOfficialTicketCode(parsed.ticket_number)) {
      parsed.ticket_number = verifiedOutcome ? verifiedOutcome.value : aiFixBillingOutcome;
    }
    if (!parsed.ticket_number && verifiedOutcome) {
      parsed.ticket_number = verifiedOutcome.value;
    }
    const hasOfficialCode = isOfficialTicketCode(parsed.ticket_number) || verifiedOutcome?.type === 'ticket';
    if (
      (!parsed.ticket_number && !verifiedOutcome && !aiFixBillingOutcome) ||
      (latestAskingFollowUp && !hasOfficialCode)
    ) {
      parsed.is_closing = false;
      if (!hasOfficialCode) {
        parsed.ticket_number = null;
      }
    }

    if (parsed.action === 'escalate') {
      const escReason =
        (typeof parsed.reason === 'string' && parsed.reason.trim()) ||
        'AI membutuhkan tindakan/konfirmasi manual dari Admin karena CS meminta data pengganti atau penyesuaian di luar formulir.';
      logEvent(`🛡️ [AI ESKALASI] ${escReason}`);
      return {
        action: 'escalate',
        reason: escReason,
        text: '',
        is_closing: false,
        ticket_number: null,
      };
    }

    // Cek Pasca-LLM: Blokir jika AI masih nekad mengarang password/SSID baru
    const inventedToken = findInventedCredentialsInReply(parsed.text, ticket, adminHistoryText);
    if (inventedToken) {
      const escReason = `Sistem Anti-Ngaco memblokir balasan AI karena terdeteksi mengarang nilai "${inventedToken}" yang tidak ada di data tiket. Butuh input manual dari Admin.`;
      logEvent(`🚫 [ANTI-NGACO] ${escReason}`);
      return {
        action: 'escalate',
        reason: escReason,
        text: '',
        is_closing: false,
        ticket_number: null,
      };
    }

    if (typeof parsed.text === 'string' && parsed.text.trim().startsWith('{') && parsed.text.includes('"action"')) {
      const reparsed = parseAiJsonResponse(parsed.text);
      parsed.text = reparsed?.text ? String(reparsed.text).trim() : defaultSafeReply;
    }

    if (strictRawNonCopy && !parsed.is_closing && parsed.text) {
      const copiedToken = detectCopiedRawDataInReply(parsed.text, ticket, latestOnly || incomingMessage);
      if (copiedToken) {
        logEvent(`🛡️ [ANTI-SALIN WA MENTAH] AI terdeteksi menyalin/menyebutkan "${copiedToken}" — diganti agar merujuk data di atas.`);
        parsed.text = buildRawWaSafeReply(csSalutation, ticketCategory);
      }
    }

    return parsed;
  } catch (err) {
    console.error('[AI Error]:', err.message);
    return {
      action: 'reply',
      text: defaultSafeReply,
      is_closing: false,
      ticket_number: null,
    };
  }
}

// Pastikan User Terautentikasi di Neon Auth (Cloudflare Workers /api/auth)
async function ensureAuthenticated() {
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const restored = await cloud.restoreSession();
      if (restored.ok) {
        myUserEmail = restored.email || cloud.getCachedUserEmail();
        console.log(`[AUTH] Sesi Neon Auth aktif untuk: ${myUserEmail || 'Petugas Piket'}`);
        if (IS_GUI_MODE && myUserEmail) {
          originalLog(`[GUI_META] email=${myUserEmail}`);
        }
        await syncRemoteConfig();
        return;
      }

      if (restored.reason === 'legacy_supabase') {
        console.log('[AUTH] Sesi Supabase lama terdeteksi. Membersihkan sesi untuk login ulang ke akun Cloudflare/Neon...');
        cloud.clearSessionFile();
        break;
      }

      if (restored.reason === 'missing') {
        break;
      }

      console.log(`[AUTH] Sesi Neon Auth kedaluwarsa (${restored.reason}). Memerlukan login ulang...`);
      cloud.clearSessionFile();
      break;
    } catch (err) {
      const msg = (err?.message || '').toLowerCase();
      const isTransient =
        msg.includes('fetch') || msg.includes('network') || msg.includes('timeout') || msg.includes('econn');
      if (isTransient && attempt < 5) {
        console.log(`[AUTH] Menunggu koneksi internet pulih (percobaan ${attempt}/5)...`);
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      cloud.clearSessionFile();
      break;
    }
  }

  let email = (process.env.BOT_AUTH_EMAIL || '').trim();
  let password = process.env.BOT_AUTH_PASSWORD || '';

  if (!email || !password) {
    console.log('\n======================================================');
    console.log('  SETUP PERANGKAT BARU: LOGIN SISTEM PIKET (CLOUDFLARE)');
    console.log('======================================================');
    console.log('Konfigurasi .env & Kunci AI akan otomatis diunduh dari server Neon.');
    console.log('Masukkan Email & Password akun web Absensi Piket Anda (cukup 1 kali):');
    console.log('(Catatan: Jika akun Anda pakai Login Google, buat password dulu di menu Web -> Profil Saya -> Keamanan & Password Akun)');

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

    email = await ask('Email: ');
    password = await ask('Password: ');
    rl.close();
  }

  try {
    const sessionObj = await cloud.signInWithEmailPassword(email, password);
    myUserEmail = sessionObj.user;
    console.log(`✓ Berhasil login Neon Auth sebagai: ${myUserEmail}\n`);
    if (IS_GUI_MODE && myUserEmail) {
      originalLog(`[GUI_META] email=${myUserEmail}`);
    }
    await syncRemoteConfig();
  } catch (err) {
    console.error('❌ Gagal login Neon Auth:', err?.message || 'Kredensial tidak valid');
    process.exit(1);
  }
}

// Luncurkan Browser Chrome (tahan terhadap sisa lockfile akibat laptop mati mendadak)
async function launchChrome(headless = true) {
  const profileDir = getProfileDir();
  const launchOpts = {
    executablePath: chromePath,
    userDataDir: profileDir,
    headless: headless,
    defaultViewport: { width: 1280, height: 960 },
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
      '--disable-notifications',
    ],
  };

  try {
    return await puppeteer.launch(launchOpts);
  } catch (err) {
    // Bersihkan sisa SingletonLock jika device sebelumnya mati mendadak saat Chrome berjalan
    const lockFiles = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'];
    let cleaned = false;
    for (const lf of lockFiles) {
      const lp = path.join(profileDir, lf);
      if (fs.existsSync(lp)) {
        try {
          fs.unlinkSync(lp);
          cleaned = true;
        } catch { }
      }
    }
    if (cleaned) {
      console.log('ℹ️ [CHROME] Membersihkan sisa lock profil Chrome setelah restart mendadak, mencoba ulang...');
      await new Promise((r) => setTimeout(r, 1000));
      return await puppeteer.launch(launchOpts);
    }
    throw err;
  }
}

// Browser & Tab Persistent Singleton (Membuat sinkronisasi chat instan ~100ms tanpa spawn/kill Chrome berulang kali)
let persistentBrowser = null;
let persistentPage = null;

async function scrollChatToBottom(page) {
  try {
    const didScroll = await page.evaluate(() => {
      let scrolled = false;
      const mainEl = document.querySelector('div[role="main"]') || document.body;
      const candidates = [
        mainEl.querySelector('div[role="grid"]'),
        ...Array.from(mainEl.querySelectorAll('div')).filter((d) => {
          if (d.closest('nav, aside, [role="navigation"], [role="complementary"]')) return false;
          if (d.scrollHeight <= d.clientHeight + 2 || d.clientHeight < 150) return false;
          const ov = window.getComputedStyle(d).overflowY;
          return ov === 'auto' || ov === 'scroll' || d.getAttribute('role') === 'grid';
        }),
      ];

      const seen = new Set();
      for (const c of candidates) {
        if (!c || seen.has(c)) continue;
        seen.add(c);
        const style = window.getComputedStyle(c);
        const isReverse = style.flexDirection === 'column-reverse';
        if (isReverse) {
          if (Math.abs(c.scrollTop) > 4) {
            c.scrollTop = 0;
            scrolled = true;
          }
        } else {
          const targetTop = Math.max(0, c.scrollHeight - c.clientHeight);
          if (Math.abs(c.scrollTop - targetTop) > 4) {
            c.scrollTop = c.scrollHeight;
            scrolled = true;
          }
        }
      }
      return scrolled;
    });
    if (didScroll) {
      await new Promise((r) => setTimeout(r, 350));
    }
  } catch { }
}

async function scrollChatUpStep(page, stepPx = 700) {
  try {
    const domResult = await page.evaluate((px) => {
      const mainEl = document.querySelector('div[role="main"]') || document.body;
      const candidates = [
        mainEl.querySelector('div[role="grid"]'),
        ...Array.from(mainEl.querySelectorAll('div')).filter((d) => {
          if (d.closest('nav, aside, [role="navigation"], [role="complementary"]')) return false;
          if (d.scrollHeight <= d.clientHeight + 2 || d.clientHeight < 150) return false;
          const ov = window.getComputedStyle(d).overflowY;
          return ov === 'auto' || ov === 'scroll' || d.getAttribute('role') === 'grid';
        }),
      ];

      let scrolled = false;
      let wheelPoint = null;
      const seen = new Set();
      for (const c of candidates) {
        if (!c || seen.has(c)) continue;
        seen.add(c);
        if (!wheelPoint) {
          const rect = c.getBoundingClientRect();
          if (rect.width > 120 && rect.height > 150) {
            wheelPoint = {
              x: Math.round(rect.left + rect.width / 2),
              y: Math.round(rect.top + rect.height / 2),
            };
          }
        }
        const style = window.getComputedStyle(c);
        const isReverse = style.flexDirection === 'column-reverse';
        if (isReverse) {
          const minTop = -Math.max(0, c.scrollHeight - c.clientHeight);
          if (c.scrollTop > minTop + 4) {
            c.scrollTop = Math.max(minTop, c.scrollTop - px);
            scrolled = true;
          }
        } else if (c.scrollTop > 4) {
          c.scrollTop = Math.max(0, c.scrollTop - px);
          scrolled = true;
        }
      }
      return { scrolled, wheelPoint };
    }, stepPx);

    let moved = Boolean(domResult?.scrolled);
    if (!moved && domResult?.wheelPoint) {
      await page.mouse.move(domResult.wheelPoint.x, domResult.wheelPoint.y);
      await page.mouse.wheel({ deltaY: -stepPx });
      moved = true;
    }

    if (moved) {
      // Beri waktu cukup agar virtual scroller & frame gambar Instagram ter-mount di DOM
      await new Promise((r) => setTimeout(r, 550));
    }
    return moved;
  } catch {
    return false;
  }
}

function hasOpeningInMessages(messages, activeTicket) {
  if (!messages || !activeTicket?.customer_id) return false;
  return messages.some(
    (item) => item?.direction === 'out' && !item?.isMedia && (item?.text || '').includes(activeTicket.customer_id)
  );
}

function hasPreviousTicketBarrier(messages, activeTicket) {
  if (!messages || messages.length === 0) return false;
  return messages.some((item) => {
    if (!item || item.isMedia) return false;
    const text = (item.text || '').trim();
    if (!text) return false;
    if (
      item.direction === 'out' &&
      activeTicket?.customer_id &&
      (text.includes('ID Pelanggan') || text.includes('Nama Pelanggan')) &&
      !text.includes(activeTicket.customer_id)
    ) {
      return true;
    }
    const low = text.toLowerCase();
    return (
      low.includes('omnichannel satisfaction') ||
      low.includes('memberikan rating atas pelayanan')
    );
  });
}

function mergeThreadSnapshots(olderMsgs, newerMsgs) {
  if (!olderMsgs || olderMsgs.length === 0) return newerMsgs || [];
  if (!newerMsgs || newerMsgs.length === 0) return olderMsgs;

  const keyOf = (m) =>
    m?.isMedia
      ? `__MEDIA__::${m.direction}`
      : `${m.direction}::${(m.text || '').replace(/\s+/g, ' ').trim()}`;
  const newerKeys = newerMsgs.map(keyOf);

  // Prioritaskan anchor pesan teks nyata (!isMedia) agar deretan foto identik tidak salah merge
  for (let i = olderMsgs.length - 1; i >= 0; i--) {
    if (olderMsgs[i]?.isMedia) continue;
    const k = keyOf(olderMsgs[i]);
    if (!k) continue;
    const matchInNewer = newerKeys.indexOf(k);
    if (matchInNewer !== -1) {
      return [...olderMsgs.slice(0, i), ...newerMsgs.slice(matchInNewer)];
    }
  }

  // Fallback jika batas snapshot jatuh tepat di deretan gambar: cocokkan suffix older == prefix newer terpanjang
  const maxOverlap = Math.min(olderMsgs.length, newerMsgs.length);
  for (let len = maxOverlap; len >= 1; len--) {
    let allMatch = true;
    for (let j = 0; j < len; j++) {
      if (keyOf(olderMsgs[olderMsgs.length - len + j]) !== newerKeys[j]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      return [...olderMsgs.slice(0, olderMsgs.length - len), ...newerMsgs];
    }
  }

  return [...olderMsgs, ...newerMsgs];
}

async function scrapeThreadWithScrollRecovery(page, activeTicket, initialMessages, maxSteps = 18) {
  let combined = Array.isArray(initialMessages) ? initialMessages : [];
  if (!activeTicket?.customer_id || hasOpeningInMessages(combined, activeTicket)) {
    return combined;
  }

  try {
    let stalledSteps = 0;
    for (let step = 0; step < maxSteps; step++) {
      const moved = await scrollChatUpStep(page, 700);
      if (!moved) {
        stalledSteps++;
        if (stalledSteps >= 2) break;
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      stalledSteps = 0;
      const snap = await scrapeRawThreadMessages(page);
      if (snap && snap.length > 0) {
        combined = mergeThreadSnapshots(snap, combined);
        if (hasOpeningInMessages(combined, activeTicket)) {
          break;
        }
        // Jika sudah mundur melewati batas tiket sebelumnya dan tidak ketemu opening, hentikan agar tidak bablas ke atas
        if (step >= 3 && hasPreviousTicketBarrier(snap, activeTicket)) {
          break;
        }
      }
    }
  } finally {
    await scrollChatToBottom(page);
  }

  return combined;
}

async function getDirectThreadPage() {
  if (persistentBrowser && persistentPage) {
    try {
      if (!persistentPage.isClosed()) {
        await persistentPage.evaluate(() => 1);
        if (persistentPage.url().includes('/direct/t/')) {
          await scrollChatToBottom(persistentPage);
          return persistentPage;
        }
      }
    } catch {
      console.log('\n⚠️ Tab Chrome tidak responsif, me-restart browser...');
      try { await persistentBrowser.close(); } catch { }
      persistentBrowser = null;
      persistentPage = null;
    }
  }

  // Buka sesi browser baru jika belum ada
  console.log('\n🌐 [CHROME LIVE] Menghubungkan sesi Chrome persistent ke Instagram DM...');
  persistentBrowser = await launchChrome(true);
  persistentPage = (await persistentBrowser.pages())[0] || (await persistentBrowser.newPage());

  await persistentPage.goto(DIRECT_THREAD_URL, { waitUntil: 'domcontentloaded', timeout: 40000 });
  await new Promise((r) => setTimeout(r, 2000));

  if (persistentPage.url().includes('/accounts/login')) {
    throw new Error(
      'Sesi login Instagram belum tersimpan. Silakan jalankan "login_instagram.bat" terlebih dahulu.'
    );
  }

  // Dismiss modal dialog jika ada
  try {
    const buttons = await persistentPage.$$('button');
    for (const btn of buttons) {
      const text = await persistentPage.evaluate((el) => el.textContent, btn);
      if (text && (text.includes('Not Now') || text.includes('Lain Kali') || text.includes('Batal'))) {
        await btn.click();
        await new Promise((r) => setTimeout(r, 600));
      }
    }
  } catch { }

  // Scroll ke paling bawah
  await scrollChatToBottom(persistentPage);

  return persistentPage;
}

// Antrean Mutex & In-Memory Claim untuk Pengiriman Pesan (Anti-Typo & Anti-Balapan Keystroke)
let typingChain = Promise.resolve();
const currentlySendingMsgIds = new Set();

async function sendMessageToDirectThread(page, text) {
  // Serialkan semua panggilan pengiriman pesan sehingga tidak pernah ada 2 proses mengetik di waktu yang sama
  const task = typingChain.then(() => _doSendMessage(page, text));
  typingChain = task.catch(() => {});
  return task;
}

// Ketikkan dan kirim pesan teks ke thread DM Instagram secara presisi (0% typo)
async function _doSendMessage(page, text) {
  const messageInputSelector =
    'div[role="textbox"][contenteditable="true"], div[aria-label="Message"], div[aria-label="Pesan"]';
  const messageBox = await page.waitForSelector(messageInputSelector, { timeout: 15000 });

  if (!messageBox) {
    throw new Error('Kotak ketik pesan Instagram DM tidak ditemukan.');
  }

  await messageBox.click();
  await new Promise((r) => setTimeout(r, 200));

  // 1. Bersihkan sisa isi kotak pesan terlebih dahulu
  await page.evaluate(() => {
    const el = document.querySelector(
      'div[role="textbox"][contenteditable="true"], div[aria-label="Message"], div[aria-label="Pesan"]'
    );
    if (el) {
      el.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('delete');
    }
  });
  await new Promise((r) => setTimeout(r, 100));

  // 2. Masukkan teks pesan secara instan, 100% presisi (0% typo) dengan format baris baru (Shift + Enter) yang rapi
  let insertSuccess = true;
  const lines = text.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 0) {
      const ok = await page.evaluate((val) => {
        const el = document.querySelector(
          'div[role="textbox"][contenteditable="true"], div[aria-label="Message"], div[aria-label="Pesan"]'
        );
        if (!el) return false;
        el.focus();
        return document.execCommand('insertText', false, val);
      }, line);

      if (!ok) {
        insertSuccess = false;
        break;
      }
    }

    // Jika masih ada baris berikutnya, tekan Shift + Enter untuk membuat baris baru yang rapi di Instagram DM
    if (i < lines.length - 1) {
      await page.keyboard.down('Shift');
      await page.keyboard.press('Enter');
      await page.keyboard.up('Shift');
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  // Fallback: Jika execCommand tidak didukung pada browser tertentu, bersihkan dan ketik dengan keyboard
  if (!insertSuccess) {
    await page.evaluate(() => {
      const el = document.querySelector(
        'div[role="textbox"][contenteditable="true"], div[aria-label="Message"], div[aria-label="Pesan"]'
      );
      if (el) {
        el.focus();
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('delete');
      }
    });

    for (const char of text) {
      if (char === '\n') {
        await page.keyboard.down('Shift');
        await page.keyboard.press('Enter');
        await page.keyboard.up('Shift');
      } else {
        await page.keyboard.sendCharacter(char);
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  await new Promise((r) => setTimeout(r, 400));
  await page.keyboard.press('Enter');
  await new Promise((r) => setTimeout(r, 800));

  // 3. Verifikasi apakah pesan terkirim; jika kotak masih berisi teks, klik tombol Send/Kirim
  await page.evaluate(() => {
    const el = document.querySelector(
      'div[role="textbox"][contenteditable="true"], div[aria-label="Message"], div[aria-label="Pesan"]'
    );
    const remainingText = (el?.innerText || '').trim();
    if (remainingText.length > 0) {
      const buttons = Array.from(document.querySelectorAll('div[role="button"], button'));
      for (const b of buttons) {
        const btnText = (b.innerText || b.getAttribute('aria-label') || '').trim();
        if (btnText === 'Send' || btnText === 'Kirim') {
          b.click();
          break;
        }
      }
    }
  });

  await new Promise((r) => setTimeout(r, 1000));
}

const uploadedImageIdsByTicket = new Map();

function getUploadedImagesSettingKey(ticketId) {
  return `uploaded_ig_images_${ticketId}`;
}

/** Determine which ticket_images rows have not yet been uploaded to Instagram DM. */
function filterPendingTicketImages({
  allImages = [],
  uploadedIds = [],
  hasTrackingRecord = false,
  openingCreatedAt = null,
  ticketStartedAt = null,
}) {
  const safeImages = Array.isArray(allImages) ? allImages : [];
  if (safeImages.length === 0) return [];
  const knownSet = new Set(Array.isArray(uploadedIds) ? uploadedIds.map((id) => String(id)) : []);
  if (hasTrackingRecord || knownSet.size > 0) {
    return safeImages.filter((img) => img?.id && !knownSet.has(String(img.id)));
  }

  const anchorIso = openingCreatedAt || ticketStartedAt;
  const anchorMs = anchorIso ? Date.parse(anchorIso) : NaN;
  if (!Number.isFinite(anchorMs)) {
    return [];
  }
  return safeImages.filter((img) => {
    const imgMs = Date.parse(img?.created_at || '');
    return Number.isFinite(imgMs) && imgMs > anchorMs + 20000;
  });
}

async function uploadTicketImagesToInstagram(page, imagesToUpload = []) {
  if (!Array.isArray(imagesToUpload) || imagesToUpload.length === 0) {
    return [];
  }

  const tempEntries = [];
  try {
    for (let i = 0; i < imagesToUpload.length; i++) {
      const img = imagesToUpload[i];
      if (!img?.storage_path) continue;
      const { data: fileData, error: downloadError } = await storageClient
        .from('ticket-images')
        .download(img.storage_path);

      if (!downloadError && fileData) {
        const lowerPath = img.storage_path.toLowerCase();
        const ext = lowerPath.endsWith('.png') ? '.png' : lowerPath.endsWith('.webp') ? '.webp' : '.jpg';
        const tempPath = path.resolve(__dirname, `temp_${Date.now()}_${i}${ext}`);
        const buffer = Buffer.from(await fileData.arrayBuffer());
        fs.writeFileSync(tempPath, buffer);
        tempEntries.push({ id: img.id, path: tempPath });
      } else {
        console.warn(
          `   ⚠️ Gagal mengunduh foto (${img.storage_path}): ${downloadError?.message || 'Data gambar kosong'}`
        );
      }
    }

    if (tempEntries.length === 0) {
      console.warn('   ⚠️ Tidak ada file foto yang berhasil diunduh untuk dilampirkan.');
      return [];
    }

    const fileInput = await page.$('input[type="file"]');
    if (!fileInput) {
      console.warn('   ⚠️ Input file upload Instagram DM tidak ditemukan di halaman.');
      return [];
    }

    await fileInput.uploadFile(...tempEntries.map((entry) => entry.path));
    await new Promise((r) => setTimeout(r, 3000));

    const sendClicked = await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('div[role="button"], button'));
      for (const b of buttons) {
        const text = (b.innerText || b.getAttribute('aria-label') || '').trim();
        if (text === 'Send' || text === 'Kirim') {
          b.click();
          return true;
        }
      }
      return false;
    });

    if (!sendClicked) {
      await page.keyboard.press('Enter');
    }
    await new Promise((r) => setTimeout(r, 4500));
    console.log(`   ✓ ${tempEntries.length} foto berhasil dilampirkan ke Instagram DM.`);
    return tempEntries.map((entry) => String(entry.id));
  } catch (err) {
    console.warn('   ⚠️ Gagal upload foto otomatis:', err.message);
    return [];
  } finally {
    for (const entry of tempEntries) {
      try {
        fs.unlinkSync(entry.path);
      } catch { }
    }
  }
}

async function saveUploadedImageTracking(ticketId, uploadedIds) {
  const uniqueIds = Array.from(new Set((uploadedIds || []).map((id) => String(id)).filter(Boolean)));
  uploadedImageIdsByTicket.set(ticketId, new Set(uniqueIds));
  try {
    await db.from('ticketing_settings').upsert({
      key: getUploadedImagesSettingKey(ticketId),
      value: uniqueIds,
      updated_at: new Date().toISOString(),
    });
  } catch { }
}

async function syncPendingTicketImagesToInstagram(page, activeTicket) {
  if (!activeTicket?.id) return;
  try {
    const { data: allImages, error: imgErr } = await db
      .from('ticket_images')
      .select('id, storage_path, created_at')
      .eq('ticket_id', activeTicket.id)
      .order('created_at', { ascending: true });
    if (imgErr || !Array.isArray(allImages) || allImages.length === 0) return;

    const cachedSet = uploadedImageIdsByTicket.get(activeTicket.id);
    let uploadedIds = cachedSet ? Array.from(cachedSet) : [];
    let hasTrackingRecord = Boolean(cachedSet);

    if (!hasTrackingRecord) {
      const { data: trackRow } = await db
        .from('ticketing_settings')
        .select('value')
        .eq('key', getUploadedImagesSettingKey(activeTicket.id))
        .maybeSingle();
      if (Array.isArray(trackRow?.value)) {
        hasTrackingRecord = true;
        uploadedIds = trackRow.value.map((id) => String(id));
        uploadedImageIdsByTicket.set(activeTicket.id, new Set(uploadedIds));
      }
    }

    let openingCreatedAt = null;
    if (!hasTrackingRecord) {
      const { data: firstOut } = await db
        .from('ticket_messages')
        .select('created_at')
        .eq('ticket_id', activeTicket.id)
        .eq('direction', 'out')
        .order('created_at', { ascending: true })
        .limit(1);
      openingCreatedAt = firstOut?.[0]?.created_at || null;
    }

    const pendingImages = filterPendingTicketImages({
      allImages,
      uploadedIds,
      hasTrackingRecord,
      openingCreatedAt,
      ticketStartedAt: activeTicket.started_at,
    });

    if (pendingImages.length === 0) return;

    logEvent(`\n📎 [FOTO TAMBAHAN] Mengirim ${pendingImages.length} foto baru ke DM Instagram untuk "${activeTicket.name}"...`);
    await scrollChatToBottom(page);
    const newlyUploadedIds = await uploadTicketImagesToInstagram(page, pendingImages);
    if (newlyUploadedIds.length > 0) {
      const baseIds = hasTrackingRecord
        ? uploadedIds
        : allImages
            .filter((img) => !pendingImages.some((p) => p.id === img.id))
            .map((img) => String(img.id));
      await saveUploadedImageTracking(activeTicket.id, [...baseIds, ...newlyUploadedIds]);
      ticketVisionCache.delete(activeTicket.id);
      await db.from('ticket_messages').insert({
        ticket_id: activeTicket.id,
        direction: 'out',
        sender: 'admin',
        body: `📎 [Mengirim ${newlyUploadedIds.length} foto tambahan ke CS ICONNET]`,
        ig_mid: `photo_upload_${activeTicket.id}_${Date.now()}`,
      });
      await broadcastTicketEvent('update', activeTicket.id);
    }
  } catch (err) {
    console.warn('⚠️ Gagal mengunggah foto tambahan ke IG DM:', err?.message || err);
  }
}

// Eksekusi Kirim Tiket Baru ke Instagram (tiket sudah diklaim atomik sebelumnya!)
async function dispatchTicket(ticket) {
  console.log(`\n🚀 [KIRIM TIKET] Memulai pengiriman: "${ticket.name}" (ID: ${ticket.customer_id}) via ${getRunnerLabel()}...`);
  const messageText = buildFirstMessage(ticket);
  let openingSent = false;

  try {
    const page = await getDirectThreadPage();

    await scrollChatToBottom(page);
    await new Promise((r) => setTimeout(r, 1000));

    // Upload foto keluhan LEBIH DULU agar teks pembuka (ID Pelanggan) tepat di atas balasan CS
    // dan tidak tergeser keluar DOM oleh virtual scroller Instagram ketika ada banyak foto.
    const { data: images } = await db
      .from('ticket_images')
      .select('*')
      .eq('ticket_id', ticket.id)
      .order('created_at', { ascending: true });

    let uploadedInitialIds = [];
    if (images && images.length > 0) {
      console.log(`   Mengunggah ${images.length} foto lampiran terlebih dahulu...`);
      uploadedInitialIds = await uploadTicketImagesToInstagram(page, images);
    }

    console.log('   Mengetik teks keluhan tiket baru...');
    await sendMessageToDirectThread(page, messageText);
    openingSent = true;
    console.log('   ✓ Teks pesan terkirim.');

    await saveUploadedImageTracking(ticket.id, uploadedInitialIds);

    const now = new Date().toISOString();
    const updatePayload = multiBotSchemaReady
      ? {
        status: 'in_conversation',
        runner_id: MY_BOT_ID,
        runner_ig_id: myIgUserId,
        runner_label: getRunnerLabel(),
        started_at: ticket.started_at || now,
        updated_at: now,
      }
      : {
        status: 'in_conversation',
        started_at: ticket.started_at || now,
        updated_at: now,
      };

    await db.from('tickets').update(updatePayload).eq('id', ticket.id);
    await broadcastTicketEvent('update', ticket.id);

    const { data: existingOutCheck } = await db
      .from('ticket_messages')
      .select('id')
      .eq('ticket_id', ticket.id)
      .eq('direction', 'out')
      .limit(1);

    if (!existingOutCheck || existingOutCheck.length === 0) {
      const { error: insertMsgErr } = await db.from('ticket_messages').insert({
        ticket_id: ticket.id,
        direction: 'out',
        sender: 'admin',
        body: messageText,
      });
      if (insertMsgErr) {
        console.warn('   ⚠️ Gagal mencatat pesan pembuka ke database Neon:', insertMsgErr.message);
      } else {
        openingConfirmedTicketIds.add(ticket.id);
      }
    } else {
      openingConfirmedTicketIds.add(ticket.id);
    }

    console.log(`✅ [SUKSES] Tiket "${ticket.name}" kini berstatus SEDANG BERJALAN di Instagram!\n`);
  } catch (err) {
    console.error(`❌ Gagal mengirim tiket: ${err.message}\n`);
    // Jika pesan pembuka belum sempat terkirim ke IG, lepas klaim tiket kembali ke antrean
    if (!openingSent) {
      try {
        const releasePayload = multiBotSchemaReady
          ? {
            status: 'queued',
            runner_id: null,
            runner_ig_id: null,
            runner_label: null,
            started_at: null,
            updated_at: new Date().toISOString(),
          }
          : { status: 'queued', started_at: null, updated_at: new Date().toISOString() };
        await db.from('tickets').update(releasePayload).eq('id', ticket.id);
        await broadcastTicketEvent('update', ticket.id);
        console.log(`↩️ [ROLLBACK] Tiket "${ticket.name}" dikembalikan ke antrean karena gagal kirim.`);
      } catch { }
    }
  }
}

// Kirim pesan manual yang diketik admin di Web Dashboard ke DM Instagram
async function sendPendingOutboundMessages(page, activeTicket) {
  try {
    const { data: pendingMsgs } = await db
      .from('ticket_messages')
      .select('*')
      .eq('ticket_id', activeTicket.id)
      .eq('direction', 'out')
      .eq('sender', 'admin')
      .like('ig_mid', 'pending%')
      .order('created_at', { ascending: true });

    if (!pendingMsgs || pendingMsgs.length === 0) return;

    for (const msg of pendingMsgs) {
      if (currentlySendingMsgIds.has(msg.id)) continue;
      currentlySendingMsgIds.add(msg.id);

      try {
        // Klaim secara atomik di database: hanya proses jika ig_mid masih 'pending%'
        const { data: claimed, error: claimErr } = await db
          .from('ticket_messages')
          .update({ ig_mid: `sending_${msg.id}` })
          .eq('id', msg.id)
          .like('ig_mid', 'pending%')
          .select('id');

        if (claimErr || !claimed || claimed.length === 0) {
          continue; // Sudah diklaim oleh realtime listener
        }

        console.log(`\n📤 [KIRIM MANUAL WEB -> IG] Mengirim pesan admin ke DM Instagram: "${msg.body}"`);
        await sendMessageToDirectThread(page, msg.body);

        await db
          .from('ticket_messages')
          .update({ ig_mid: `sent_${msg.id}` })
          .eq('id', msg.id);
        await broadcastTicketEvent('update', activeTicket.id);

        console.log(`   ✓ Pesan manual admin sukses terkirim ke Instagram DM.`);
      } finally {
        currentlySendingMsgIds.delete(msg.id);
      }
    }
  } catch (err) {
    console.error('⚠️ Gagal mengirim pesan manual pending ke Instagram:', err.message);
  }
}

function hasCsGoodbyePhrase(text, allowStandaloneGreeting = false) {
  const lower = (text || '').toLowerCase();
  if (!lower) return false;

  if (
    lower.includes('terima kasih telah menghubungi') ||
    lower.includes('terima kasih telah mengubungi') ||
    lower.includes('layanan instagram iconnet') ||
    lower.includes('chat akan kami akhiri') ||
    lower.includes('chat kami akan akhiri') ||
    lower.includes('percakapan kami akhiri') ||
    lower.includes('sesi kami akhiri') ||
    lower.includes('senang dapat membantu') ||
    lower.includes('selamat beraktivitas') ||
    lower.includes('sehat selalu') ||
    lower.includes('terima kasih kembali') ||
    lower.includes('sampai jumpa') ||
    lower.includes('membutuhkan bantuan lainnya dapat menghubungi kami kembali') ||
    lower.includes('dapat menghubungi kami kembali') ||
    lower.includes('memberikan rating atas pelayanan') ||
    lower.includes('omni.botika.online/satisfaction')
  ) {
    return true;
  }

  if (
    allowStandaloneGreeting &&
    (lower.includes('selamat pagi') ||
      lower.includes('selamat siang') ||
      lower.includes('selamat sore') ||
      lower.includes('selamat malam'))
  ) {
    return true;
  }

  return false;
}

const IGNORED_CHAT_KEYWORDS = new Set([
  'iconnet.here',
  'mitraiconnet.balinusra',
  'Primary',
  'General',
  'Requests',
  'Seen',
  'Delivered',
  'Sent',
  'Sending...',
  'Dashboard',
  'Active now',
  'Details',
  'Info',
  'WhatsApp',
  'Also from Meta',
  'Auto-detected outcome',
  'Auto-detected',
  'Outcome',
  'Your note',
  'New messages',
  'New Messages',
  'new messages',
  'Pesan baru',
  'Pesan Baru',
  'Unread messages',
  'Pesan belum dibaca',
  'Nomor telepon',
  'Nomor Telepon',
  'Phone number',
  'Phone Number',
  'Pesan WhatsApp',
  'Pesan Whatsapp',
  'Panggilan WhatsApp',
  'Panggilan Whatsapp',
  'Kirim pesan WhatsApp',
  'Today',
  'Yesterday',
  'Hari ini',
  'Kemarin',
  'Dilihat',
  'Terkirim',
]);

async function scrapeRawThreadMessages(page) {
  return await page.evaluate(() => {
    const isInsideIgnoredContainer = (el) => {
      if (
        el.closest('[role="textbox"], [aria-label="Message"], [aria-label="Pesan"], form')
      ) {
        return true;
      }

      if (
        el.closest('a[href*="whatsapp.com"], a[href*="wa.me"]') ||
        el.closest('[aria-label*="WhatsApp" i]')
      ) {
        return true;
      }

      let cardCheck = el.parentElement;
      for (let step = 0; step < 5 && cardCheck && cardCheck !== document.body; step++) {
        const roleAttr = cardCheck.getAttribute?.('role');
        if (roleAttr === 'row' || roleAttr === 'grid' || roleAttr === 'main') {
          break;
        }
        if (cardCheck.querySelector && cardCheck.querySelector('a[href*="whatsapp.com"], a[href*="wa.me"]')) {
          const cardText = (cardCheck.innerText || '').trim();
          if (cardText.length < 180 && /(whatsapp|phone number|nomor telepon)/i.test(cardText)) {
            return true;
          }
          break;
        }
        cardCheck = cardCheck.parentElement;
      }

      let p = el.parentElement;
      while (p && p !== document.body) {
        const tag = p.tagName;
        if (tag === 'NAV' || tag === 'ASIDE') return true;
        const role = p.getAttribute('role');
        if (role === 'complementary' || role === 'navigation') return true;
        const ariaLabel = p.getAttribute('aria-label');
        if (
          ariaLabel &&
          (ariaLabel === 'Details' ||
            ariaLabel === 'Rincian' ||
            ariaLabel === 'Info' ||
            ariaLabel === 'Thread details')
        ) {
          return true;
        }
        p = p.parentElement;
      }
      return false;
    };

    const ignored = new Set([
      'Home',
      'Search',
      'Explore',
      'Reels',
      'Messages',
      'Notifications',
      'Create',
      'Profile',
      'More',
      'Threads',
      'Phone number',
      'Phone Number',
      'Nomor telepon',
      'Nomor Telepon',
      'Pesan WhatsApp',
      'Pesan Whatsapp',
      'Panggilan WhatsApp',
      'Panggilan Whatsapp',
      'Kirim pesan WhatsApp',
      'New messages',
      'New Messages',
      'new messages',
      'Pesan baru',
      'Pesan Baru',
      'Unread messages',
      'Pesan belum dibaca',
      'Today',
      'Yesterday',
      'Hari ini',
      'Kemarin',
      'Seen',
      'Delivered',
      'Sent',
      'Sending...',
      'Dilihat',
      'Terkirim',
    ]);

    function isTimestampOrMeta(t) {
      if (!t) return true;
      const s = t
        .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
        .replace(/[\s\u202F\u00A0]+/g, ' ')
        .trim();
      if (!s) return true;
      if (/^\d{1,4}$/.test(s)) return true;
      if (/^\d+[smhdwy]$/i.test(s)) return true;
      if (/^\+?\d[\d\s\-()]{6,22}$/.test(s)) return true;
      if (/^\d{1,2}[:.]\d{2}(\s*(?:am|pm|wib|wita|wit))?$/i.test(s)) return true;
      if (/^(today|yesterday|hari ini|kemarin|\w+,\s*\d+\s*\w+|\d+\s*\w+(\s*\d{4})?)[,\s]+(\d{1,2}[:.]\d{2}(\s*(?:am|pm|wib|wita|wit))?)$/i.test(s)) return true;
      if (/^(seen|delivered|sent|sending|dilihat|terkirim|mengirim)[\s.]*$/i.test(s)) return true;
      if (/^dilihat\s*(oleh|pukul|\d)/i.test(s)) return true;
      if (/^seen\s*(by|\d)/i.test(s)) return true;

      const low = s.toLowerCase();
      if (
        low.includes('auto-detected outcome') ||
        low.includes('identified a lead') ||
        low.includes('labelled the chat') ||
        low.includes('labeled the chat') ||
        low.includes('mengidentifikasi prospek') ||
        low.includes('melabeli obrolan') ||
        low === 'learn more' ||
        low === 'pelajari selengkapnya' ||
        low.includes('you sent an attachment') ||
        low.includes('anda mengirim lampiran') ||
        low.includes('unsent a message') ||
        low.includes('batal mengirim pesan') ||
        low.includes('missed call') ||
        low.includes('panggilan tak terjawab') ||
        low.includes('call ended') ||
        low.includes('panggilan berakhir') ||
        low.includes('pesan whatsapp') ||
        low.includes('panggilan whatsapp') ||
        low.includes('whatsapp message') ||
        low.includes('whatsapp call') ||
        low === 'nomor telepon' ||
        low === 'phone number'
      ) {
        return true;
      }
      return false;
    }

    const inputBox = document.querySelector(
      'div[role="textbox"][contenteditable="true"], div[aria-label="Message"], div[aria-label="Pesan"]'
    );
    const chatBounds = inputBox ? inputBox.getBoundingClientRect() : null;

    function detectDirection(el) {
      let isBlue = false;
      let isNeutralBubble = false;
      let c = el;
      for (let i = 0; i < 6 && c && c !== document.body; i++) {
        if (c.getAttribute?.('role') === 'grid' || c.getAttribute?.('role') === 'main') {
          break;
        }
        const computed = window.getComputedStyle(c);
        const bg = computed.backgroundColor;
        const bgImg = computed.backgroundImage;

        if (bgImg && bgImg !== 'none' && /gradient/i.test(bgImg)) {
          // Bubble Instagram keluar sering memakai linear-gradient biru/ungu
          if (/(rgb|hsl|#)/i.test(bgImg)) {
            isBlue = true;
            break;
          }
        }

        if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') {
          const rgb = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
          if (rgb) {
            const r = parseInt(rgb[1], 10);
            const g = parseInt(rgb[2], 10);
            const b = parseInt(rgb[3], 10);
            if ((b > 140 && b > r + 20) || (b > 180 && g < 200) || (r > 120 && b > 200 && g < 150)) {
              isBlue = true;
              break;
            }
            if (Math.abs(r - g) < 25 && Math.abs(g - b) < 25) {
              isNeutralBubble = true;
            }
          }
        }
        c = c.parentElement;
      }
      if (isBlue) return 'out';

      // Cek avatar hanya di dalam batas row pesan (TIDAK boleh tembus ke kontainer thread!)
      let hasAvatarNearLeft = false;
      let rowAncestor = el;
      for (let i = 0; i < 8 && rowAncestor && rowAncestor !== document.body; i++) {
        const roleAttr = rowAncestor.getAttribute?.('role');
        if (roleAttr === 'grid' || roleAttr === 'main') break;
        if (
          rowAncestor.querySelector &&
          rowAncestor.querySelector('img[alt*="iconnet" i], img[alt*="profile" i], img[src*="cdninstagram"]')
        ) {
          hasAvatarNearLeft = true;
          break;
        }
        if (roleAttr === 'row') break;
        rowAncestor = rowAncestor.parentElement;
      }
      if (hasAvatarNearLeft) return 'in';

      const textLen = (el.innerText || '').trim().length;

      const selfStyle = window.getComputedStyle(el);
      const parentStyle = el.parentElement ? window.getComputedStyle(el.parentElement) : null;
      const isCenteredText = selfStyle.textAlign === 'center' || parentStyle?.textAlign === 'center';
      if (!isNeutralBubble && isCenteredText && textLen < 45) {
        return 'ignore';
      }

      if (chatBounds && chatBounds.width > 0) {
        const r = el.getBoundingClientRect();
        const chatLeft = chatBounds.left;
        const chatRight = chatBounds.left + chatBounds.width;
        const distFromLeft = r.left - chatLeft;
        const distFromRight = chatRight - r.right;

        const chatMid = chatLeft + chatBounds.width / 2;
        const bubbleCenter = (r.left + r.right) / 2;
        const isNarrowCentered =
          r.width > 0 &&
          r.width < chatBounds.width * 0.55 &&
          Math.abs(bubbleCenter - chatMid) < 30 &&
          distFromLeft > 100 &&
          distFromRight > 100;
        if (!isNeutralBubble && isCenteredText && textLen < 45 && isNarrowCentered) {
          return 'ignore';
        }

        if (distFromRight < 90 && distFromLeft > 120) {
          return 'out';
        }

        if (distFromLeft < 150) {
          return 'in';
        }

        if (distFromLeft < distFromRight) {
          return 'in';
        } else {
          return 'out';
        }
      }

      let isFlexEnd = false;
      let isFlexStart = false;
      let cp = el.parentElement;
      for (let i = 0; i < 6 && cp && cp !== document.body; i++) {
        if (cp.getAttribute?.('role') === 'grid' || cp.getAttribute?.('role') === 'main') break;
        const style = window.getComputedStyle(cp);
        const jc = style.justifyContent;
        const as = style.alignSelf;
        if (jc === 'flex-end' || jc === 'end' || as === 'flex-end') {
          isFlexEnd = true;
        }
        if (jc === 'flex-start' || jc === 'start' || as === 'flex-start') {
          isFlexStart = true;
        }
        if (cp.getAttribute?.('role') === 'row') break;
        cp = cp.parentElement;
      }
      if (isFlexEnd && !isFlexStart) return 'out';

      return 'in';
    }

    const allNodes = Array.from(document.querySelectorAll('div[dir="auto"], span[dir="auto"], img'));
    const acceptedSet = new Set();
    const items = [];
    for (const n of allNodes) {
      if (isInsideIgnoredContainer(n)) continue;

      if (n.tagName === 'IMG') {
        const altLow = (n.getAttribute('alt') || '').toLowerCase();
        if (altLow.includes('profile') || altLow.includes('avatar') || altLow.includes('iconnet')) {
          continue;
        }
        const rect = n.getBoundingClientRect();
        // Hanya tangkap gambar lampiran chat nyata (>= 90x90 px), bukan avatar atau ikon emoji kecil
        if (rect.width < 90 || rect.height < 90) continue;
        if (!n.closest('[role="grid"], [role="main"]')) continue;
        const direction = detectDirection(n);
        if (direction === 'ignore') continue;
        items.push({
          text: direction === 'out' ? '__IG_MEDIA_OUT__' : '__IG_MEDIA_IN__',
          direction,
          isMedia: true,
        });
        continue;
      }

      // Lewati jika node induknya sudah diambil sebagai bubble utuh
      let coveredByAncestor = false;
      let anc = n.parentElement;
      while (anc && anc !== document.body) {
        if (acceptedSet.has(anc)) {
          coveredByAncestor = true;
          break;
        }
        anc = anc.parentElement;
      }
      if (coveredByAncestor) continue;

      const nestedDirNodes = Array.from(n.querySelectorAll('div[dir="auto"], span[dir="auto"]')).filter(
        (child) => !child.parentElement?.closest('[dir="auto"]') || child.parentElement.closest('[dir="auto"]') === n
      );
      if (nestedDirNodes.length > 0) {
        const fullText = (n.innerText || '').replace(/\s+/g, ' ').trim();
        const nestedJoined = nestedDirNodes
          .map((child) => (child.innerText || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean)
          .join(' ');
        // Hanya lewati pembungkus luar bila 100% isinya hanya pengulangan child [dir="auto"] (selisih <= 1 char)
        if (Math.abs(fullText.length - nestedJoined.length) <= 1) {
          continue;
        }
      }

      acceptedSet.add(n);
      const text = n.innerText?.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const lower = text.toLowerCase();
      if (ignored.has(text) || ignored.has(lower)) continue;
      if (isTimestampOrMeta(text)) continue;

      const direction = detectDirection(n);
      if (direction === 'ignore') continue;
      items.push({ text, direction, isMedia: false });
    }

    return items;
  });
}

function normalizeOutboundForDedup(text) {
  return String(text || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function isKnownOutboundText(candidateText, outNormSet) {
  const norm = normalizeOutboundForDedup(candidateText);
  if (!norm) return true;
  if (outNormSet.has(norm)) return true;
  for (const existing of outNormSet) {
    if (!existing) continue;
    if (existing.length >= 40 && norm.length >= 40) {
      if (existing.includes(norm) || norm.includes(existing)) return true;
    }
  }
  return false;
}

async function extractTicketCsBubbles(messages, activeTicket, options = {}) {
  if (!messages || messages.length === 0 || !activeTicket) {
    return { csBubbles: [], openingMsgIndex: -1 };
  }

  let openingMsgIndex = -1;
  let otherTicketBarrierIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i];
    const text = item.text || '';
    const isOpeningReportShape =
      item.direction === 'out' &&
      (text.includes('ID Pelanggan') ||
        text.includes('Nama Pelanggan') ||
        text.includes('Keluhan:') ||
        text.includes('izin melaporkan') ||
        (activeTicket.customer_id && text.includes(activeTicket.customer_id)));
    if (isOpeningReportShape) {
      if (activeTicket.customer_id && text.includes(activeTicket.customer_id)) {
        openingMsgIndex = i;
        break;
      }
      if (otherTicketBarrierIdx === -1) {
        otherTicketBarrierIdx = i;
      }
    }
  }

  const { data: ticketDbMsgs, error: dbMsgsErr } = await db
    .from('ticket_messages')
    .select('direction, body')
    .eq('ticket_id', activeTicket.id)
    .order('created_at', { ascending: true });

  if (dbMsgsErr || !Array.isArray(ticketDbMsgs)) {
    console.warn('⚠️ [SYNC CHAT] Gagal membaca riwayat chat dari Neon DB (menunda siklus sinkronisasi agar tidak duplikat):', dbMsgsErr?.message || 'data kosong');
    return {
      csBubbles: [],
      unansweredCsBubbles: [],
      openingMsgIndex: -1,
      hasOutAfterLastCs: true,
      dbReadFailed: true,
    };
  }

  const outBodies = new Set(
    ticketDbMsgs
      .filter((m) => m.direction === 'out')
      .map((o) => (o.body || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
  );
  const outNormSet = new Set(
    ticketDbMsgs
      .filter((m) => m.direction === 'out')
      .map((o) => normalizeOutboundForDedup(o.body))
      .filter(Boolean)
  );
  const firstMsgNorm = normalizeOutboundForDedup(buildFirstMessage(activeTicket));
  if (firstMsgNorm) {
    outNormSet.add(firstMsgNorm);
  }

  let startIndex = openingMsgIndex + 1;

  // Fallback jika pesan pembuka ter-unmount oleh virtual scroller Instagram (misal saat chat sangat panjang)
  if (openingMsgIndex === -1) {
    const minIdx = otherTicketBarrierIdx >= 0 ? otherTicketBarrierIdx + 1 : 0;

    // Utamakan anchor unik milik tiket ini (bukan frasa generik yang bisa muncul di tiket sebelumnya)
    const isGenericBoilerplate = (norm) =>
      norm.includes('seluruh agent') ||
      norm.includes('melayani pelanggan lain') ||
      norm.includes('saat ini kami masih menunggu') ||
      norm.includes('ada lagi yang dapat kami bantu') ||
      norm.includes('siap melayani sepenuh hati') ||
      norm.includes('chat akan kami akhiri') ||
      norm.includes('sudah cukup dan tidak ada lagi');

    const knownAnchors = (ticketDbMsgs || [])
      .map((m) => ({
        direction: m.direction,
        norm: (m.body || '').replace(/\s+/g, ' ').trim().toLowerCase(),
      }))
      .filter(
        (a) =>
          (a.direction === 'out' && a.norm.length >= 10 && !isGenericBoilerplate(a.norm)) ||
          (a.direction === 'in' && a.norm.length >= 30 && !isGenericBoilerplate(a.norm))
      );

    const isClosingBoilerplate = (norm) =>
      norm.includes('chat akan kami akhiri') ||
      norm.includes('chat kami akan akhiri') ||
      norm.includes('sudah cukup dan tidak ada lagi') ||
      norm.includes('sudah tidak ada kak') ||
      norm.includes('memberikan rating atas pelayanan') ||
      norm.includes('omnichannel satisfaction') ||
      ((norm.includes('terima kasih telah menghubungi') ||
        norm.includes('terima kasih telah mengubungi')) &&
        (norm.includes('selamat pagi') ||
          norm.includes('selamat siang') ||
          norm.includes('selamat sore') ||
          norm.includes('selamat malam')));

    const secondaryAnchors = (ticketDbMsgs || [])
      .map((m) => ({
        direction: m.direction,
        norm: (m.body || '').replace(/\s+/g, ' ').trim().toLowerCase(),
      }))
      .filter((a) => a.norm.length >= 25 && !isClosingBoilerplate(a.norm));

    const findMatchInList = (msgItem, anchorList) => {
      const msgNorm = (msgItem.text || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (msgNorm.length < 10) return null;
      return (
        anchorList.find((a) => {
          if (a.direction !== msgItem.direction) return false;
          if (a.norm.length < 25 || msgNorm.length < 25) {
            return msgNorm === a.norm;
          }
          return (
            msgNorm === a.norm ||
            msgNorm.includes(a.norm.slice(0, 45)) ||
            a.norm.includes(msgNorm.slice(0, 45))
          );
        }) || null
      );
    };

    // Cari anchor paling awal (kronologis setelah barrier tiket sebelumnya) agar bubble CS di tengah tidak terlewati
    let anchorStart = -1;
    let anchorMsgIdx = -1;
    for (let i = minIdx; i < messages.length; i++) {
      const m = findMatchInList(messages[i], knownAnchors);
      if (m) {
        anchorMsgIdx = i;
        anchorStart = m.direction === 'out' ? i + 1 : i;
        break;
      }
    }

    // Cek juga kemunculan customer_id setelah barrier:
    // - jika milik bubble 'out', itu pesan keluar -> mulai setelahnya (i + 1)
    // - jika milik bubble 'in' (mis. konfirmasi CS yang mengulang ID Pelanggan), JANGAN dilewati (mulai dari i)
    let custStart = -1;
    let custMsgIdx = -1;
    if (activeTicket.customer_id) {
      for (let i = minIdx; i < messages.length; i++) {
        if ((messages[i].text || '').includes(activeTicket.customer_id)) {
          custMsgIdx = i;
          custStart = messages[i].direction === 'out' ? i + 1 : i;
          break;
        }
      }
    }

    // Fallback sekunder (mis. tiket baru hanya punya salam CS seperti "ICONNET siap melayani sepenuh hati, dengan Lily..."
    // dan pesan pembuka ter-unmount virtual scroller karena foto lampiran besar)
    if (anchorStart === -1 && custStart === -1 && secondaryAnchors.length > 0) {
      let secondaryFloor = minIdx;
      for (let i = messages.length - 1; i >= minIdx; i--) {
        const tLow = (messages[i].text || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (
          tLow.includes('omnichannel satisfaction') ||
          tLow.includes('memberikan rating atas pelayanan')
        ) {
          secondaryFloor = i + 1;
          break;
        }
      }
      for (let i = secondaryFloor; i < messages.length; i++) {
        if (messages[i]?.isMedia) continue;
        const m = findMatchInList(messages[i], secondaryAnchors);
        if (m) {
          anchorMsgIdx = i;
          anchorStart = m.direction === 'out' ? i + 1 : i;
          break;
        }
      }
    }

    // Fallback khusus tiket berlampiran foto: jika pesan pembuka terdorong keluar oleh deretan foto keluar ('out' media),
    // atau kita sudah menemukan penutup tiket sebelumnya (omnichannel satisfaction / otherTicketBarrier), mulai tepat setelah blok foto / barrier tsb.
    let mediaAnchorStart = -1;
    let mediaAnchorIdx = -1;
    if (anchorStart === -1 && custStart === -1) {
      let prevBarrierIdx = otherTicketBarrierIdx;
      for (let i = messages.length - 1; i >= minIdx; i--) {
        if (messages[i]?.isMedia) continue;
        const tLow = (messages[i].text || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (
          tLow.includes('omnichannel satisfaction') ||
          tLow.includes('memberikan rating atas pelayanan')
        ) {
          prevBarrierIdx = Math.max(prevBarrierIdx, i);
          break;
        }
      }

      const hasTicketMedia = (uploadedImageIdsByTicket.get(activeTicket.id)?.size || 0) > 0;
      const scanFrom = prevBarrierIdx >= 0 ? prevBarrierIdx + 1 : minIdx;
      const firstMediaAfter =
        hasTicketMedia || prevBarrierIdx >= 0
          ? messages.findIndex((m, idx) => idx >= scanFrom && m?.isMedia && m.direction === 'out')
          : -1;
      if (firstMediaAfter !== -1) {
        let lastContigMedia = firstMediaAfter;
        while (
          lastContigMedia + 1 < messages.length &&
          messages[lastContigMedia + 1]?.isMedia &&
          messages[lastContigMedia + 1].direction === 'out'
        ) {
          lastContigMedia++;
        }
        mediaAnchorIdx = lastContigMedia;
        mediaAnchorStart = lastContigMedia + 1;
      } else if (prevBarrierIdx >= 0 && prevBarrierIdx + 1 < messages.length) {
        mediaAnchorIdx = prevBarrierIdx;
        mediaAnchorStart = prevBarrierIdx + 1;
      }
    }

    if (anchorStart !== -1 && custStart !== -1) {
      if (custStart <= anchorStart) {
        openingMsgIndex = custMsgIdx;
        startIndex = custStart;
      } else {
        openingMsgIndex = anchorMsgIdx;
        startIndex = anchorStart;
      }
    } else if (anchorStart !== -1) {
      openingMsgIndex = anchorMsgIdx;
      startIndex = anchorStart;
    } else if (custStart !== -1) {
      openingMsgIndex = custMsgIdx;
      startIndex = custStart;
    } else if (mediaAnchorStart !== -1) {
      openingMsgIndex = mediaAnchorIdx;
      startIndex = mediaAnchorStart;
    } else if (activeTicket.started_at && !options.requireOpeningIndex) {
      openingMsgIndex = minIdx;
      startIndex = minIdx;
    } else {
      return { csBubbles: [], unansweredCsBubbles: [], openingMsgIndex: -1, hasOutAfterLastCs: false };
    }
  } else if (
    openingMsgIndex === 0 &&
    (!activeTicket.customer_id || !messages[0]?.text.includes(activeTicket.customer_id))
  ) {
    startIndex = 0;
  }

  const csBubbles = [];
  let unansweredCsBubbles = [];
  let hasOutAfterLastCs = false;

  for (let i = startIndex; i < messages.length; i++) {
    const item = messages[i];
    if (item?.isMedia) continue;
    const m = item.text?.trim();
    if (!m) continue;

    const normM = m.replace(/\s+/g, ' ').trim();
    const lowerPre = normM.toLowerCase();

    if (IGNORED_CHAT_KEYWORDS.has(normM)) continue;
    if (
      lowerPre.includes('auto-detected') ||
      lowerPre.includes('identified a lead') ||
      lowerPre.includes('labelled the chat') ||
      lowerPre.includes('labeled the chat') ||
      lowerPre.includes('mengidentifikasi prospek') ||
      lowerPre.includes('melabeli obrolan') ||
      lowerPre.includes('pesan whatsapp') ||
      lowerPre.includes('panggilan whatsapp') ||
      lowerPre.includes('whatsapp message') ||
      lowerPre.includes('whatsapp call') ||
      lowerPre === 'nomor telepon' ||
      lowerPre === 'phone number' ||
      lowerPre === 'learn more' ||
      lowerPre === 'pelajari selengkapnya'
    ) {
      continue;
    }

    if (/^\+?\d[\d\s\-()]{6,22}$/.test(normM)) {
      continue;
    }
    const cleanDigitsOnly = normM.replace(/\D/g, '');
    const isMostlyNumeric = cleanDigitsOnly.length >= 7 && normM.replace(/[\d\s\-+()]/g, '').length === 0;
    if (isMostlyNumeric) {
      const plnDigits = (activeTicket.pln_id || '').replace(/\D/g, '');
      const custDigits = (activeTicket.customer_id || '').replace(/\D/g, '');
      const ticketPhoneDigits = (activeTicket.phone || '').replace(/\D/g, '').slice(-8);
      const altPhoneDigits = (activeTicket.alt_phone || '').replace(/\D/g, '').slice(-8);
      if (
        (plnDigits && (cleanDigitsOnly === plnDigits || plnDigits.includes(cleanDigitsOnly))) ||
        (custDigits && (cleanDigitsOnly === custDigits || custDigits.includes(cleanDigitsOnly))) ||
        (ticketPhoneDigits && cleanDigitsOnly.includes(ticketPhoneDigits)) ||
        (altPhoneDigits && cleanDigitsOnly.includes(altPhoneDigits))
      ) {
        continue;
      }
    }

    if (item.direction === 'out') {
      hasOutAfterLastCs = true;
      unansweredCsBubbles = [];
      if (options.syncManualOut !== false && !outBodies.has(normM) && !isKnownOutboundText(normM, outNormSet)) {
        console.log(`\n💬 [SYNC IG MANUAL] Pesan manual admin dari Instagram terdeteksi: "${m}"`);
        const { error: manualOutErr } = await db.from('ticket_messages').insert({
          ticket_id: activeTicket.id,
          direction: 'out',
          sender: 'admin',
          body: m,
          ig_mid: `from_ig_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        });
        if (manualOutErr) {
          console.warn('   ⚠️ Gagal mencatat pesan manual IG ke database Neon:', manualOutErr.message);
        } else {
          outBodies.add(normM);
          outNormSet.add(normalizeOutboundForDedup(normM));
          await broadcastTicketEvent('update', activeTicket.id);
        }
      } else {
        outBodies.add(normM);
      }
      continue;
    }

    if (outBodies.has(normM) || isKnownOutboundText(normM, outNormSet)) continue;
    const isCsConfirmationBubble =
      lowerPre.includes('berikut data') ||
      lowerPre.includes('kami pastikan') ||
      lowerPre.includes('konfirmasi') ||
      lowerPre.includes('apakah sudah sesuai') ||
      lowerPre.includes('sudah sesuai?') ||
      lowerPre.includes('apakah saat ini') ||
      lowerPre.includes('apakah benar') ||
      lowerPre.includes('menyetujui perubahan') ||
      lowerPre.includes('dibantu informasikan');
    const looksLikePureOpeningTemplate =
      m.startsWith('ID Pelanggan:') &&
      (m.includes('Nama Pelanggan:') || m.includes('Keluhan:'));
    if (
      !isCsConfirmationBubble &&
      (looksLikePureOpeningTemplate || m.includes('Selamat Pagi/Siang Kak, izin melaporkan'))
    ) {
      continue;
    }

    const cleanMDigits = m.replace(/\D/g, '');
    const ticketPhoneDigits = (activeTicket.phone || '').replace(/\D/g, '').slice(-8);
    const altPhoneDigits = (activeTicket.alt_phone || '').replace(/\D/g, '').slice(-8);

    if (ticketPhoneDigits && cleanMDigits.length >= 7 && cleanMDigits.includes(ticketPhoneDigits) && m.length < 30) {
      continue;
    }
    if (altPhoneDigits && cleanMDigits.length >= 7 && cleanMDigits.includes(altPhoneDigits) && m.length < 30) {
      continue;
    }

    const lowerM = m.toLowerCase();
    if (
      lowerM === 'seen' ||
      lowerM.startsWith('seen ') ||
      lowerM === 'sent' ||
      lowerM.startsWith('sent ') ||
      lowerM === 'delivered' ||
      lowerM.startsWith('delivered ') ||
      lowerM === 'active now' ||
      lowerM.startsWith('active ') ||
      lowerM.includes('typing...') ||
      lowerM === 'new messages' ||
      lowerM === 'new message' ||
      lowerM === 'pesan baru' ||
      lowerM === 'unread messages' ||
      lowerM === 'pesan belum dibaca' ||
      lowerM === 'nomor telepon' ||
      lowerM === 'phone number' ||
      lowerM.includes('pesan whatsapp') ||
      lowerM.includes('panggilan whatsapp') ||
      lowerM.includes('whatsapp message') ||
      lowerM.includes('whatsapp call') ||
      lowerM === 'today' ||
      lowerM === 'yesterday' ||
      lowerM === 'hari ini' ||
      lowerM === 'kemarin' ||
      lowerM.includes('auto-detected') ||
      lowerM.includes('outcome') ||
      lowerM.startsWith('+55 ') ||
      lowerM.startsWith('phone number') ||
      lowerM.includes('business account') ||
      lowerM.includes('view profile') ||
      lowerM.includes('suggested')
    ) {
      continue;
    }

    if (csBubbles.length === 0 || csBubbles[csBubbles.length - 1] !== m) {
      csBubbles.push(m);
      unansweredCsBubbles.push(m);
      hasOutAfterLastCs = false;
    } else if (csBubbles.length > 0 && csBubbles[csBubbles.length - 1] === m) {
      hasOutAfterLastCs = false;
    }
  }

  return { csBubbles, unansweredCsBubbles, openingMsgIndex, hasOutAfterLastCs };
}

async function syncIncomingCsBubblesToDb(ticketId, csBubbles) {
  if (!ticketId || !csBubbles || csBubbles.length === 0) return 0;

  const { data: existingInMsgs, error: fetchErr } = await db
    .from('ticket_messages')
    .select('body')
    .eq('ticket_id', ticketId)
    .eq('direction', 'in');

  if (fetchErr) {
    console.warn('⚠️ Gagal membaca riwayat chat masuk dari Neon DB:', fetchErr.message);
    return 0;
  }

  const remainingExistingCounts = new Map();
  for (const row of existingInMsgs || []) {
    const norm = (row.body || '').replace(/\s+/g, ' ').trim();
    if (!norm) continue;
    remainingExistingCounts.set(norm, (remainingExistingCounts.get(norm) || 0) + 1);
  }

  let insertedCount = 0;
  for (const bubble of csBubbles) {
    const norm = (bubble || '').replace(/\s+/g, ' ').trim();
    if (!norm) continue;

    const existingLeft = remainingExistingCounts.get(norm) || 0;
    if (existingLeft > 0) {
      remainingExistingCounts.set(norm, existingLeft - 1);
      continue;
    }

    const { error: insertErr } = await db.from('ticket_messages').insert({
      ticket_id: ticketId,
      direction: 'in',
      sender: 'iconnet',
      body: bubble,
    });

    if (insertErr) {
      console.error(`⚠️ Gagal menyimpan chat CS ke Neon DB: ${insertErr.message}`);
    } else {
      insertedCount += 1;
    }
  }

  if (insertedCount > 0) {
    await broadcastTicketEvent('update', ticketId);
  }
  return insertedCount;
}

// Pantau sampai CS ICONNET mengirim salam penutup resmi (WAJIB menunggu tanpa batas 90 detik).
// Jika lebih dari 5 menit CS belum menutup sesi, tampilkan peringatan (UI menandai output merah) sambil tetap menunggu.
async function waitForCsSessionClose(page, closingText, activeTicket, closingStartedAtMs = Date.now()) {
  const activeTicketId = typeof activeTicket === 'string' ? activeTicket : activeTicket?.id;
  const ticketObj = typeof activeTicket === 'object' && activeTicket ? activeTicket : { id: activeTicketId };

  console.log(`⏳ [MENUNGGU PENUTUPAN CS] Wajib menunggu sampai CS ICONNET mengirim salam penutup resmi...`);

  const startWait = Number.isFinite(closingStartedAtMs) ? closingStartedAtMs : Date.now();
  const fiveMinutesMs = 5 * 60 * 1000;
  let answeredFollowUp = false;
  let loggedOver5Min = false;
  let loopCount = 0;

  // Bangun daftar anchor pesan keluar terbaru -> terlama untuk tahan terhadap virtual scroller Instagram
  const closingAnchors = [];
  const pushAnchor = (txt, direction = 'out', toFront = false) => {
    const norm = (txt || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (norm.length < 15) return;
    const snip = norm.slice(0, 40);
    if (!closingAnchors.some((a) => a.snip === snip && a.direction === direction)) {
      if (toFront) closingAnchors.unshift({ snip, direction });
      else closingAnchors.push({ snip, direction });
    }
  };

  pushAnchor(closingText, 'out');
  try {
    const { data: existingDbMsgs } = await db
      .from('ticket_messages')
      .select('direction, body, ig_mid')
      .eq('ticket_id', activeTicketId)
      .order('created_at', { ascending: false });

    for (const m of existingDbMsgs || []) {
      if ((m.ig_mid || '').startsWith('closing_followup_')) {
        answeredFollowUp = true;
      }
      if (m.direction === 'out') {
        pushAnchor(m.body, 'out');
      }
    }
    for (const m of existingDbMsgs || []) {
      if (m.direction === 'in') {
        pushAnchor(m.body, 'in');
      }
    }
  } catch { }

  while (true) {
    await new Promise((r) => setTimeout(r, 4000));
    loopCount++;

    // Jaga agar heartbeat worker tetap online selama menunggu salam penutup CS
    if (Date.now() - lastHeartbeatTime >= 10000 && myIgUserId) {
      lastHeartbeatTime = Date.now();
      await syncWorkerAndCheckConflict(activeTicketId);
    }

    // Periksa berkala (~12 detik) apakah tiket diselesaikan/dilepas manual dari Web Dashboard
    if (loopCount % 3 === 0) {
      try {
        const { data: ticketNow } = await db
          .from('tickets')
          .select('status, runner_ig_id')
          .eq('id', activeTicketId)
          .maybeSingle();

        if (
          !ticketNow ||
          !['in_conversation', 'needs_admin'].includes(ticketNow.status) ||
          (myIgUserId && ticketNow.runner_ig_id && ticketNow.runner_ig_id !== myIgUserId)
        ) {
          console.log(`ℹ️ [PENUTUPAN DIHENTIKAN] Status tiket berubah di Web Dashboard, keluar dari mode tunggu.`);
          return;
        }
      } catch { }
    }

    try {
      await scrollChatToBottom(page);
      if (ticketObj) {
        await sendPendingOutboundMessages(page, ticketObj);
      }
      let rawMsgs = await scrapeRawThreadMessages(page);

      // 0. Sinkronkan SELURUH pesan CS dari tiket ini ke database (agar tidak ada chat CS yang terlewat di Web!)
      let { csBubbles: allTicketCsBubbles, openingMsgIndex: closeOpeningIdx } = await extractTicketCsBubbles(rawMsgs, ticketObj, {
        syncManualOut: true,
        requireOpeningIndex: true,
      });
      if (closeOpeningIdx === -1 && ticketObj?.customer_id) {
        rawMsgs = await scrapeThreadWithScrollRecovery(page, ticketObj, rawMsgs, 8);
        const recovered = await extractTicketCsBubbles(rawMsgs, ticketObj, {
          syncManualOut: true,
          requireOpeningIndex: true,
        });
        allTicketCsBubbles = recovered.csBubbles;
      }
      if (allTicketCsBubbles.length > 0) {
        await syncIncomingCsBubblesToDb(activeTicketId, allTicketCsBubbles);
      }

      // Cari posisi anchor terbaru tiket ini di DOM (mulai dari pesan keluar terbaru seperti follow-up/closing),
      // lalu ambil semua pesan CS yang muncul SETELAHNYA
      let afterClosing = [];
      if (closingAnchors.length > 0 && rawMsgs.length > 0) {
        let anchorIdx = -1;
        let anchorDir = 'out';
        for (const anchor of closingAnchors) {
          for (let i = rawMsgs.length - 1; i >= 0; i--) {
            if (rawMsgs[i].direction !== anchor.direction) continue;
            const normText = (rawMsgs[i].text || '').replace(/\s+/g, ' ').trim().toLowerCase();
            if (normText.includes(anchor.snip)) {
              anchorIdx = i;
              anchorDir = anchor.direction;
              break;
            }
          }
          if (anchorIdx !== -1) break;
        }

        if (anchorIdx !== -1) {
          const sliceStart = anchorDir === 'out' ? anchorIdx + 1 : anchorIdx;
          afterClosing = rawMsgs
            .slice(sliceStart)
            .filter((item) => item.direction === 'in')
            .map((item) => item.text)
            .filter((txt) => {
              const low = txt.toLowerCase();
              if (low.includes('sudah cukup') || low.includes('tidak ada lagi')) return false;
              if (/^(seen|delivered|sent|sending|dilihat|terkirim|mengirim)$/i.test(low)) return false;
              return true;
            });
        }
      }

      // Pastikan pesan masuk setelah closing juga tersinkron walau opening message ter-scroll virtual scroller
      if (afterClosing.length > 0) {
        await syncIncomingCsBubblesToDb(activeTicketId, afterClosing);

        const afterLower = afterClosing.join(' ').toLowerCase();

        // 1. Cek apakah CS sudah mengirimkan salam perpisahan / penutupan sesi resmi
        if (hasCsGoodbyePhrase(afterLower, true)) {
          console.log(`🏁 [SESI CS RESMI DITUTUP] CS telah membalas salam penutup. Menunggu 8 detik agar sesi tertutup sempurna...`);
          await new Promise((r) => setTimeout(r, 8000));
          // Tangkap pesan penutup tambahan jika CS mengirim 2 bubble berurutan saat penutupan
          try {
            await scrollChatToBottom(page);
            const finalRaw = await scrapeRawThreadMessages(page);
            const { csBubbles: finalBubbles } = await extractTicketCsBubbles(finalRaw, ticketObj, {
              syncManualOut: false,
              requireOpeningIndex: true,
            });
            await syncIncomingCsBubblesToDb(activeTicketId, finalBubbles);
            const extraAfter = closingAnchors.length > 0
              ? finalRaw
                  .slice(Math.max(0, finalRaw.length - 6))
                  .filter((item) => item.direction === 'in')
                  .map((item) => item.text)
              : [];
            if (extraAfter.length > 0 && finalBubbles.length === 0) {
              await syncIncomingCsBubblesToDb(activeTicketId, extraAfter);
            }
          } catch { }
          return;
        }

        // 2. Jika CS menanyakan apakah ada hal lain yang dapat dibantu SETELAH salam penutup kita (maks 1x jawab)
        const isCsAskingMore =
          !answeredFollowUp &&
          (afterLower.includes('ada lagi yang dapat kami bantu') ||
            afterLower.includes('ada lagi yang bisa kami bantu') ||
            afterLower.includes('ada hal lain yang dapat kami bantu') ||
            afterLower.includes('ada hal lain yang bisa kami bantu') ||
            afterLower.includes('hal lain yang dapat kami bantu') ||
            afterLower.includes('hal lain yang bisa kami bantu') ||
            afterLower.includes('masih ada yang dapat kami bantu') ||
            afterLower.includes('masih ada yang bisa kami bantu') ||
            afterLower.includes('ada yang dapat kami bantu') ||
            afterLower.includes('ada yang bisa kami bantu') ||
            afterLower.includes('dapat kami bantu kembali') ||
            afterLower.includes('dapat dibantu kembali') ||
            afterLower.includes('bisa dibantu kembali') ||
            afterLower.includes('bisa kami bantu kembali') ||
            afterLower.includes('ada pertanyaan lain'));

        if (isCsAskingMore) {
          answeredFollowUp = true;
          const followUpMsg = `Sudah tidak ada Kak, sudah cukup. Terima kasih banyak atas bantuannya!`;
          console.log(`💬 [JAWAB KONFIRMASI CS] CS menanyakan bantuan lain. Menjawab 1x: "${followUpMsg}"`);
          await sendMessageToDirectThread(page, followUpMsg);
          await db.from('ticket_messages').insert({
            ticket_id: activeTicketId,
            direction: 'out',
            sender: 'ai',
            body: followUpMsg,
            ig_mid: `closing_followup_${activeTicketId}_${Date.now()}`,
          });
          pushAnchor(followUpMsg, 'out', true);
        }
      }
    } catch {
      // Abaikan error sementara saat polling penutupan
    }

    const elapsed = Date.now() - startWait;
    const waitMin = Math.floor(elapsed / 60000);
    const waitSecRem = Math.floor((elapsed % 60000) / 1000);

    if (elapsed >= fiveMinutesMs) {
      if (!loggedOver5Min) {
        loggedOver5Min = true;
        console.log(
          `\n🔴 [BELUM ADA RESPON CS > 5 MENIT] CS belum mengirim salam penutup lebih dari 5 menit! Tiket ditandai merah di Web sambil tetap menunggu salam penutup CS.`
        );
      }
      updateStatusLine(`[${getRunnerLabel()}] 🔴 Belum ada respon penutupan CS (${waitMin}m ${waitSecRem}d)...`);
    } else {
      updateStatusLine(`[${getRunnerLabel()}] ⏳ Menunggu salam penutup CS (${waitMin}m ${waitSecRem}d)...`);
    }
  }
}

const queueWaitSentTicketIds = new Set();

/** Sends a one-time "Baik, saat ini saya masih menunggu" reply after waiting X minutes on CS auto-queue. */
async function handleQueueWaitReminderIfDue(page, activeTicket) {
  if (!activeTicket?.id || activeTicket.mode === 'manual') return;
  if (queueWaitSentTicketIds.has(activeTicket.id)) return;

  let waitMinutes = queueWaitReminderMinutes;
  try {
    const { data: waitSetting } = await db
      .from('ticketing_settings')
      .select('value')
      .eq('key', 'queue_wait_reminder_minutes')
      .maybeSingle();
    if (waitSetting && waitSetting.value !== null && waitSetting.value !== undefined) {
      waitMinutes = parseQueueWaitMinutes(waitSetting.value, waitMinutes);
      queueWaitReminderMinutes = waitMinutes;
    }
  } catch { }

  if (!Number.isFinite(waitMinutes) || waitMinutes <= 0) return;

  const { data: msgs } = await db
    .from('ticket_messages')
    .select('direction, body, ig_mid, created_at')
    .eq('ticket_id', activeTicket.id)
    .order('created_at', { ascending: true });

  if (!msgs || msgs.length === 0) return;

  const alreadySent = msgs.some(
    (m) =>
      m.direction === 'out' &&
      ((m.ig_mid || '').startsWith('queue_wait_') ||
        (m.body || '').toLowerCase().includes('saat ini saya masih menunggu'))
  );
  if (alreadySent) {
    queueWaitSentTicketIds.add(activeTicket.id);
    return;
  }

  let latestQueueMsg = null;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    const low = (m.body || '').toLowerCase();
    if (
      m.direction === 'in' &&
      (low.includes('seluruh agent') || low.includes('melayani pelanggan lain'))
    ) {
      latestQueueMsg = m;
      break;
    }
  }
  if (!latestQueueMsg?.created_at) return;

  const queueTimeMs = new Date(latestQueueMsg.created_at).getTime();
  if (!Number.isFinite(queueTimeMs)) return;

  // Pastikan timer dihitung dari aktivitas terakhir setelah pesan antrean muncul
  let waitSinceMs = queueTimeMs;
  for (const m of msgs) {
    const ts = new Date(m.created_at).getTime();
    if (Number.isFinite(ts) && ts > waitSinceMs) {
      waitSinceMs = ts;
    }
  }

  const targetMs = waitMinutes * 60 * 1000;
  const elapsedMs = Date.now() - waitSinceMs;
  if (elapsedMs < targetMs) {
    const elapsedSec = Math.max(0, Math.floor(elapsedMs / 1000));
    const targetSec = Math.max(1, Math.round(targetMs / 1000));
    updateStatusLine(`[${getRunnerLabel()}] ⏳ Antrean CS (${elapsedSec}d / ${targetSec}d sebelum konfirmasi tunggu)...`);
    return;
  }

  const waitReplyText = 'Baik, saat ini saya masih menunggu';
  queueWaitSentTicketIds.add(activeTicket.id);
  logEvent(`\n⏳ [KONFIRMASI ANTREAN CS] Belum ada lanjutan chat CS selama ${waitMinutes} menit. Mengirim: "${waitReplyText}"`);

  try {
    await sendMessageToDirectThread(page, waitReplyText);
    await db.from('ticket_messages').insert({
      ticket_id: activeTicket.id,
      direction: 'out',
      sender: 'ai',
      body: waitReplyText,
      ig_mid: `queue_wait_${activeTicket.id}_${Date.now()}`,
    });
    lastAnsweredMessage = '';
  } catch (err) {
    queueWaitSentTicketIds.delete(activeTicket.id);
    console.warn('⚠️ Gagal mengirim konfirmasi menunggu antrean CS:', err.message);
  }
}

// Cek Pesan Masuk, Ekstrak Nomor Tiket, & Jalankan AI Auto-Reply
async function syncActiveChat(activeTicket) {
  try {
    const page = await getDirectThreadPage();

    // Pastikan container selalu di-scroll ke bawah agar pesan terbaru dari CS ter-render oleh virtual scroller Instagram
    await scrollChatToBottom(page);

    // 0. Cek dan kirim balasan manual dari Web Dashboard & foto tambahan yang baru diunggah
    await sendPendingOutboundMessages(page, activeTicket);
    await syncPendingTicketImagesToInstagram(page, activeTicket);

    let messages = await scrapeRawThreadMessages(page);
    if (!messages || messages.length === 0) return;

    let { csBubbles, unansweredCsBubbles, hasOutAfterLastCs, openingMsgIndex, dbReadFailed } = await extractTicketCsBubbles(messages, activeTicket, {
      syncManualOut: true,
      requireOpeningIndex: true,
    });
    if (dbReadFailed) return;

    if (openingMsgIndex === -1 && activeTicket.customer_id) {
      messages = await scrapeThreadWithScrollRecovery(page, activeTicket, messages, 18);
      ({ csBubbles, unansweredCsBubbles, hasOutAfterLastCs, openingMsgIndex, dbReadFailed } = await extractTicketCsBubbles(messages, activeTicket, {
        syncManualOut: true,
        requireOpeningIndex: true,
      }));
      if (dbReadFailed) return;
    }

    if (csBubbles.length === 0) return;

    const latestCsBubble = csBubbles[csBubbles.length - 1] || '';
    const ticketCategory = detectTicketCategory(activeTicket.complaint);

    // Cetak log HANYA jika ada pesan CS yang benar-benar baru masuk (anti-spam)
    const currentSig = `${activeTicket.id}::${csBubbles.length}::${latestCsBubble}`;
    if (currentSig !== lastReportedChatSig) {
      lastReportedChatSig = currentSig;
      logEvent(`\n📬 [PESAN CS MASUK] (${csBubbles.length} pesan): "${latestCsBubble.slice(0, 80)}"`);
    }

    // 1. Simpan bubble pesan CS baru ke tabel ticket_messages agar admin melihat isi chat CS di Web
    await syncIncomingCsBubblesToDb(activeTicket.id, csBubbles);

    // 2. DETEKSI OUTPUT TIKET SECARA UNIVERSAL (Nomor Tiket / Restart Sistem / Gangguan Massal / Tagihan)
    const combinedCsText = csBubbles.join('\n');
    const directOutcome = extractTicketOutcome(combinedCsText, ticketCategory);

    const hasExistingOfficialTicket = isOfficialTicketCode(activeTicket.ticket_number);
    if (
      directOutcome &&
      directOutcome.value !== activeTicket.ticket_number &&
      (!hasExistingOfficialTicket || directOutcome.type === 'ticket')
    ) {
      console.log(`\n🎉 [OUTPUT TERDETEKSI] "${directOutcome.value}" (Tipe: ${directOutcome.type})`);
      await db
        .from('tickets')
        .update({ ticket_number: directOutcome.value, updated_at: new Date().toISOString() })
        .eq('id', activeTicket.id);
      activeTicket.ticket_number = directOutcome.value;
    }

    // 2.1 JIKA TIKET INI MENDAPATKAN NOMOR TIKET RESMI CS ATAU RESOLUSI
    const isActualTicketFound =
      (directOutcome && directOutcome.type === 'ticket') ||
      isOfficialTicketCode(activeTicket.ticket_number);
    const confirmedNumber = directOutcome?.value || activeTicket.ticket_number;

    if (isActualTicketFound && confirmedNumber) {
      console.log(`\n🎉 [TIKET RESMI DIDAPATKAN] Tiket "${activeTicket.name}" mendapatkan nomor tiket resmi: ${confirmedNumber}`);

      // Cek apakah kita BENAR-BENAR sudah pernah mengirimkan salam penutup akhir (JANGAN cocokkan "terima kasih" dari jawaban tengah!)
      const { data: outMsgs, error: outMsgsErr } = await db
        .from('ticket_messages')
        .select('body, ig_mid, created_at')
        .eq('ticket_id', activeTicket.id)
        .eq('direction', 'out')
        .order('created_at', { ascending: true });
      if (outMsgsErr || !Array.isArray(outMsgs)) return;

      const closingMsgRow = (outMsgs || [])
        .slice()
        .reverse()
        .find(
          (m) =>
            (m.ig_mid || '').startsWith('closing_') ||
            (m.body || '').toLowerCase().includes('sudah cukup') ||
            (m.body || '').toLowerCase().includes('tidak ada lagi')
        );
      const hasSentClosing = Boolean(closingMsgRow);

      // Cek apakah CS sudah menutup sesi (misal saat bot sempat mati/off)
      const ticketAgeForCloseMs = activeTicket.started_at
        ? Date.now() - new Date(activeTicket.started_at).getTime()
        : 0;
      const isAlreadyClosedByCs =
        !(combinedCsText.toLowerCase().includes('tidak ada jawaban') && ticketAgeForCloseMs < 180000) &&
        (hasCsGoodbyePhrase(combinedCsText, false) ||
          (combinedCsText.toLowerCase().includes('terima kasih telah') &&
            (combinedCsText.toLowerCase().includes('selamat pagi') ||
              combinedCsText.toLowerCase().includes('selamat siang') ||
              combinedCsText.toLowerCase().includes('selamat sore') ||
              combinedCsText.toLowerCase().includes('selamat malam'))));

      if (isAlreadyClosedByCs) {
        console.log(`🏁 [SESI CS SUDAH DITUTUP] CS sudah mengirim salam penutup resmi.`);
      } else {
        let closingTextUsed = closingMsgRow?.body || '';
        let closingStartedAtMs = closingMsgRow?.created_at
          ? new Date(closingMsgRow.created_at).getTime()
          : Date.now();
        if (!hasSentClosing) {
          const timeCtx = getWitaTimeContext();
          const closingText = `Baik Kak, sudah cukup dan tidak ada lagi. Terima kasih banyak atas bantuannya. ${timeCtx.greeting}!`;
          closingTextUsed = closingText;
          closingStartedAtMs = Date.now();
          console.log(`💬 [KIRIM SALAM PENUTUP] Mengirim salam penutup resmi ke Instagram: "${closingText}"`);
          try {
            await sendMessageToDirectThread(page, closingText);
            await db.from('ticket_messages').insert({
              ticket_id: activeTicket.id,
              direction: 'out',
              sender: 'ai',
              body: closingText,
              ig_mid: `closing_${activeTicket.id}_${Date.now()}`,
            });
            console.log(`✓ Salam penutup terkirim ke CS ICONNET.`);
          } catch (e) {
            console.warn('⚠️ Gagal mengetikkan salam penutup:', e.message);
          }
        }

        // Tunggu sampai CS membalas salam penutup resmi sebelum memproses tiket antrean berikutnya
        await waitForCsSessionClose(
          page,
          closingTextUsed || 'sudah cukup dan tidak ada lagi',
          activeTicket,
          closingStartedAtMs
        );
      }

      const now = new Date().toISOString();
      await db
        .from('tickets')
        .update({
          status: 'ticket_issued',
          ticket_issued_at: now,
          ticket_number: confirmedNumber,
          ...(multiBotSchemaReady ? { pending_ai_reply: null } : {}),
          updated_at: now,
        })
        .eq('id', activeTicket.id);
      await broadcastTicketEvent('update', activeTicket.id);
      await notifyWaGroupIfNeeded(activeTicket.id);

      if (!multiBotSchemaReady) {
        await db
          .from('ticketing_settings')
          .delete()
          .eq('key', 'pending_ai_reply');
      }

      console.log(`✅ [TIKET SELESAI] Tiket "${activeTicket.name}" resmi ticket_issued dengan nomor ${confirmedNumber}. Sesi CS tuntas tertutup!\n`);
      return;
    }

    // 2.2 JIKA LAYANAN TERISOLIR (BELUM BAYAR), GANGGUAN MASSAL, ATAU PERBAIKAN / DATA SELESAI TERDETEKSI
    // Jangan tutup otomatis bila pesan terbaru CS masih bertanya/meminta data lanjutan dan belum mengirim salam penutup.
    const latestCsAskingQuestion = isCsAskingFollowUp(latestCsBubble);
    const csExplicitlyEnded = hasCsGoodbyePhrase(combinedCsText, false);
    const isSpecialResolution =
      ticketCategory !== 'fix_billing' &&
      directOutcome &&
      (directOutcome.type === 'billing' ||
        directOutcome.type === 'mass_outage' ||
        directOutcome.type === 'data_updated' ||
        directOutcome.type === 'rejected') &&
      (!latestCsAskingQuestion || csExplicitlyEnded);

    if (isSpecialResolution) {
      console.log(`\n📌 [RESOLUSI NON-TIKET] Terdeteksi status khusus: "${directOutcome.value}"`);

      // Cek apakah kita BENAR-BENAR sudah mengirim ucapan penutup resolusi (JANGAN cocokkan "terima kasih" biasa!)
      const { data: outMsgs, error: outResErr } = await db
        .from('ticket_messages')
        .select('body, ig_mid')
        .eq('ticket_id', activeTicket.id)
        .eq('direction', 'out');
      if (outResErr || !Array.isArray(outMsgs)) return;

      const hasSentAck = (outMsgs || []).some(
        (m) =>
          (m.ig_mid || '').startsWith('closing_') ||
          (m.body || '').toLowerCase().includes('sudah cukup') ||
          (m.body || '').toLowerCase().includes('akan kami koordinasikan ke pelanggan') ||
          (m.body || '').toLowerCase().includes('akan kami informasikan ke pelanggan') ||
          (m.body || '').toLowerCase().includes('terima kasih banyak atas penjelasan') ||
          (m.body || '').toLowerCase().includes('kami tunggu proses normalisasinya')
      );

      // Cek apakah sesi chat sudah diakhiri oleh CS
      const isAlreadyClosedByCs =
        hasCsGoodbyePhrase(combinedCsText, false) ||
        (combinedCsText.toLowerCase().includes('terima kasih telah') &&
          (combinedCsText.toLowerCase().includes('selamat pagi') ||
            combinedCsText.toLowerCase().includes('selamat siang') ||
            combinedCsText.toLowerCase().includes('selamat sore') ||
            combinedCsText.toLowerCase().includes('selamat malam')));

      if (isAlreadyClosedByCs) {
        console.log(`🏁 [SESI CS SUDAH DITUTUP] CS sudah mengirim salam penutup resmi.`);
      } else if (!hasSentAck) {
        const timeCtx = getWitaTimeContext();
        let replyMsg = `Baik Kak, sudah cukup dan terima kasih atas informasinya. Akan kami koordinasikan ke pelanggan. ${timeCtx.greeting}!`;
        if (directOutcome.type === 'billing') {
          replyMsg = `Baik Kak, sudah cukup dan terima kasih atas informasinya. Akan kami informasikan ke pelanggan terkait pembayaran. Terima kasih banyak Kak. ${timeCtx.greeting}!`;
        } else if (directOutcome.type === 'mass_outage') {
          replyMsg = `Baik Kak, sudah cukup dan terima kasih atas informasinya terkait pemeliharaan/gangguan massal. Kami tunggu proses normalisasinya Kak. ${timeCtx.greeting}!`;
        } else if (directOutcome.type === 'data_updated') {
          replyMsg = `Baik Kak, sudah cukup dan terima kasih banyak atas bantuannya. Akan kami informasikan ke pelanggan. ${timeCtx.greeting}!`;
        } else if (directOutcome.type === 'rejected') {
          replyMsg = `Baik Kak, terima kasih banyak atas penjelasan dan konfirmasinya. Akan kami informasikan ke pelanggan. ${timeCtx.greeting}!`;
        }

        console.log(`💬 [KIRIM BALASAN RESOLUSI] Mengirim balasan ke CS: "${replyMsg}"`);
        try {
          await sendMessageToDirectThread(page, replyMsg);
          await db.from('ticket_messages').insert({
            ticket_id: activeTicket.id,
            direction: 'out',
            sender: 'ai',
            body: replyMsg,
            ig_mid: `closing_${activeTicket.id}_${Date.now()}`,
          });
          console.log(`✓ Balasan resolusi terkirim.`);
        } catch (e) {
          console.warn('⚠️ Gagal mengirim balasan resolusi:', e.message);
        }

        await waitForCsSessionClose(page, replyMsg, activeTicket);
      }

      const now = new Date().toISOString();
      await db
        .from('tickets')
        .update({
          status: 'closed',
          ticket_number: directOutcome.value,
          ...(multiBotSchemaReady ? { pending_ai_reply: null } : {}),
          updated_at: now,
        })
        .eq('id', activeTicket.id);
      await broadcastTicketEvent('update', activeTicket.id);
      await notifyWaGroupIfNeeded(activeTicket.id);

      if (!multiBotSchemaReady) {
        await db
          .from('ticketing_settings')
          .delete()
          .eq('key', 'pending_ai_reply');
      }

      console.log(`✅ [TIKET SELESAI] Tiket "${activeTicket.name}" resmi closed dengan resolusi "${directOutcome.value}". Antrean baru dapat berjalan!\n`);
      return;
    }

    // 3. DETEKSI APAKAH SESI TELAH DITUTUP OLEH CS (misal: "chat akan kami akhiri", "tidak ada jawaban", dll)
    const lowerCombined = combinedCsText.toLowerCase();

    // Hitung durasi tiket aktif sejak started_at
    const ticketAgeMs = activeTicket.started_at ? (Date.now() - new Date(activeTicket.started_at).getTime()) : 0;
    // Jika pesan menyebutkan 'tidak ada jawaban' tetapi tiket baru berjalan < 3 menit, itu pesan basi dari sesi CS sebelumnya!
    const isStaleTimeoutMessage = lowerCombined.includes('tidak ada jawaban') && ticketAgeMs < 180000;

    const isClosedByCs =
      !isStaleTimeoutMessage &&
      (lowerCombined.includes('chat akan kami akhiri') ||
        lowerCombined.includes('chat kami akan akhiri') ||
        lowerCombined.includes('percakapan kami akhiri') ||
        lowerCombined.includes('sesi kami akhiri') ||
        ((lowerCombined.includes('terima kasih telah menghubungi') ||
          lowerCombined.includes('terima kasih telah mengubungi')) &&
          (lowerCombined.includes('selamat pagi') ||
            lowerCombined.includes('selamat siang') ||
            lowerCombined.includes('selamat sore') ||
            lowerCombined.includes('selamat malam'))));

    if (isClosedByCs) {
      console.log(`\n🏁 [SESI DITUTUP OLEH CS] CS ICONNET telah menutup percakapan.`);
      const finalNow = new Date().toISOString();
      const resolvedNumber =
        (directOutcome && directOutcome.type === 'ticket' ? directOutcome.value : null) ||
        activeTicket.ticket_number ||
        directOutcome?.value;
      const isActualTicket = isOfficialTicketCode(resolvedNumber);
      const finalStatus = isActualTicket ? 'ticket_issued' : 'closed';
      const finalOutcome = resolvedNumber || 'Sesi Diakhiri CS (Selesai)';

      await db
        .from('tickets')
        .update({
          status: finalStatus,
          ticket_issued_at: isActualTicket ? finalNow : null,
          ticket_number: finalOutcome,
          ...(multiBotSchemaReady ? { pending_ai_reply: null } : {}),
          updated_at: finalNow,
        })
        .eq('id', activeTicket.id);
      await broadcastTicketEvent('update', activeTicket.id);
      await notifyWaGroupIfNeeded(activeTicket.id);

      if (!multiBotSchemaReady) {
        await db
          .from('ticketing_settings')
          .delete()
          .eq('key', 'pending_ai_reply');
      }

      console.log(`✅ [TIKET SELESAI] Tiket "${activeTicket.name}" resmi ${finalStatus} dengan output: "${finalOutcome}". Antrean baru dapat berjalan!\n`);
      return;
    }

    // 4. BALASAN AI / ESCALATION UNTUK PERTANYAAN CS (JIKA CHAT BELUM BERAKHIR)
    const activeCsBubbles =
      unansweredCsBubbles && unansweredCsBubbles.length > 0
        ? unansweredCsBubbles
        : csBubbles.slice(-2);
    const lastCsMessage = activeCsBubbles.join('\n');

    // Jika pesan CS TERBARU adalah pesan antrean otomatis ("seluruh agent sedang melayani..."),
    // tunggu sesuai waktu pengaturan AI (default 2 menit); jika belum ada chat lanjutan, kirim konfirmasi menunggu.
    const lowerLatestCs = latestCsBubble.toLowerCase();
    const isQueueWaitingOnly =
      (lowerLatestCs.includes('seluruh agent') || lowerLatestCs.includes('melayani pelanggan lain')) &&
      !lowerLatestCs.includes('yang akan membantu') &&
      !lowerLatestCs.includes('apakah dapat') &&
      !lowerLatestCs.includes('nomor tiket') &&
      !lowerLatestCs.includes('bisa dibantu');

    if (isQueueWaitingOnly) {
      await handleQueueWaitReminderIfDue(page, activeTicket);
      return;
    }

    let alreadyRepliedAfterLastCs = hasOutAfterLastCs;
    if (!alreadyRepliedAfterLastCs) {
      try {
        const { data: latestDbMsgs, error: latestDbErr } = await db
          .from('ticket_messages')
          .select('direction, ig_mid')
          .eq('ticket_id', activeTicket.id)
          .order('created_at', { ascending: false })
          .limit(5);
        if (latestDbErr || !Array.isArray(latestDbMsgs)) {
          return;
        }
        const latestConvMsg = latestDbMsgs.find(
          (m) => !String(m?.ig_mid || '').startsWith('photo_upload_')
        );
        if (latestConvMsg?.direction === 'out') {
          alreadyRepliedAfterLastCs = true;
        }
      } catch {
        return;
      }
    }

    const turnOffAiModeWithReason = async (reason, eventTitle = 'Mode AI Dimatikan Otomatis (Anti-Spam)') => {
      const nowIso = new Date().toISOString();
      console.log(`\n🛑 [MODE AI OFF] ${reason}\n`);
      await db
        .from('tickets')
        .update({
          mode: 'manual',
          status: 'needs_admin',
          ...(multiBotSchemaReady ? { pending_ai_reply: null } : {}),
          updated_at: nowIso,
        })
        .eq('id', activeTicket.id);

      if (!multiBotSchemaReady) {
        await db.from('ticketing_settings').delete().eq('key', 'pending_ai_reply');
      }

      await db
        .from('ticket_events')
        .insert({
          ticket_id: activeTicket.id,
          event_type: 'needs_admin',
          title: eventTitle,
          description: reason,
          creator_name: getRunnerLabel(),
        })
        .then(() => undefined, () => undefined);

      activeTicket.mode = 'manual';
      activeTicket.status = 'needs_admin';
      lastAnsweredMessage = lastCsMessage;
      await broadcastTicketEvent('update', activeTicket.id);
      await notifyWaGroupIfNeeded(activeTicket.id, reason);
    };

    if (
      !alreadyRepliedAfterLastCs &&
      lastCsMessage &&
      lastCsMessage !== lastAnsweredMessage &&
      ['in_conversation', 'needs_admin'].includes(activeTicket.status) &&
      activeTicket.mode === 'ai'
    ) {
      let outboundHistory = [];
      try {
        const { data: outRows, error: outRowsErr } = await db
          .from('ticket_messages')
          .select('sender, body, ig_mid, created_at')
          .eq('ticket_id', activeTicket.id)
          .eq('direction', 'out')
          .order('created_at', { ascending: true });
        if (outRowsErr || !Array.isArray(outRows)) {
          console.warn('⚠️ [COUNTER CHAT] Gagal membaca riwayat chat keluar (menunda balasan AI 1 siklus):', outRowsErr?.message || 'data kosong');
          return;
        }
        outboundHistory = outRows;
      } catch {
        return;
      }

      let isMonitoring = false;
      let currentGlobalAiEnabled = globalAiAutoEnabled;
      let currentMaxAiTurns = maxAiTurnsSetting;
      try {
        const { data: liveSettings } = await db
          .from('ticketing_settings')
          .select('key, value')
          .in('key', ['ai_monitoring_enabled', 'ai_auto_enabled', 'max_ai_turns']);
        if (Array.isArray(liveSettings)) {
          const monRow = liveSettings.find((r) => r.key === 'ai_monitoring_enabled');
          if (monRow) isMonitoring = Boolean(monRow.value);
          const autoRow = liveSettings.find((r) => r.key === 'ai_auto_enabled');
          if (autoRow && typeof autoRow.value === 'boolean') currentGlobalAiEnabled = autoRow.value;
          const maxRow = liveSettings.find((r) => r.key === 'max_ai_turns');
          const parsedMax = Number(maxRow?.value);
          if (Number.isFinite(parsedMax) && parsedMax > 0) currentMaxAiTurns = parsedMax;
        }
      } catch { }

      const preCheckGuard = evaluateOutboundSafetyGuard({
        outMessages: outboundHistory,
        proposedText: '',
        isClosingReply: false,
        maxAiTurnsSetting: currentMaxAiTurns,
        globalAiAutoEnabled: currentGlobalAiEnabled,
      });

      console.log(
        `📊 [COUNTER CHAT KE CS] Terkirim: ${preCheckGuard.totalOutboundCount}x (AI: ${preCheckGuard.aiOutboundCount}x)`
      );

      if (preCheckGuard.blocked && (preCheckGuard.code === 'burst_spam' || preCheckGuard.code === 'global_ai_off')) {
        await turnOffAiModeWithReason(preCheckGuard.reason);
        return;
      }

      console.log(`\n💬 [PESAN CS MASUK] "${lastCsMessage.slice(0, 90)}..."`);
      console.log(`🤖 [AI MEMPROSES JAWABAN] Memanggil Gemini / Nemotron AI...`);

      const aiReply = await generateAIReply(activeTicket, lastCsMessage, latestCsBubble, combinedCsText);

      if (aiReply && aiReply.action === 'escalate') {
        const nowIso = new Date().toISOString();
        const escalationReason =
          aiReply.reason ||
          'CS meminta data baru atau menolak syarat data di formulir. Butuh tindakan manual dari Admin.';

        console.log(`\n🛑 [BUTUH ADMIN / ANTI-NGACO] ${escalationReason}\n`);

        await db
          .from('tickets')
          .update({
            status: 'needs_admin',
            ...(multiBotSchemaReady ? { pending_ai_reply: null } : {}),
            updated_at: nowIso,
          })
          .eq('id', activeTicket.id);

        if (!multiBotSchemaReady) {
          await db.from('ticketing_settings').delete().eq('key', 'pending_ai_reply');
        }

        await db
          .from('ticket_events')
          .insert({
            ticket_id: activeTicket.id,
            event_type: 'needs_admin',
            title: 'Butuh Tindakan Admin (Anti-Ngaco)',
            description: escalationReason,
            creator_name: getRunnerLabel(),
          })
          .then(() => undefined, () => undefined);

        activeTicket.status = 'needs_admin';
        lastAnsweredMessage = lastCsMessage;
        await broadcastTicketEvent('update', activeTicket.id);
        await notifyWaGroupIfNeeded(activeTicket.id, escalationReason);
      } else if (aiReply && aiReply.text) {
        console.log(`   Draf Balasan AI: "${aiReply.text}"`);

        // Hanya anggap sebagai balasan penutup jika SUDAH ADA nomor tiket atau resolusi valid
        const hasKnownOutcome = Boolean(aiReply.ticket_number) || Boolean(activeTicket.ticket_number);
        const isClosingReply = hasKnownOutcome && Boolean(aiReply.is_closing);

        const postCheckGuard = evaluateOutboundSafetyGuard({
          outMessages: outboundHistory,
          proposedText: aiReply.text,
          incomingText: lastCsMessage,
          isClosingReply,
          maxAiTurnsSetting: currentMaxAiTurns,
          globalAiAutoEnabled: currentGlobalAiEnabled,
        });

        if (postCheckGuard.blocked) {
          await turnOffAiModeWithReason(postCheckGuard.reason);
          return;
        }

        if (!isMonitoring && activeTicket.status === 'needs_admin' && !isClosingReply) {
          console.log(`⏸️ [MENUNGGU ADMIN] Tiket masih status needs_admin — AI menahan balasan otomatis sampai Admin menindaklanjuti.\n`);
          lastAnsweredMessage = lastCsMessage;
        } else if (isMonitoring && !isClosingReply) {
          const isDraftUpdate = activeTicket.status === 'needs_admin';
          if (isDraftUpdate) {
            console.log(`🔄 [DRAF AI DIPERBARUI] Mendeteksi pesan/pertanyaan baru dari CS, draf balasan AI berhasil diperbarui otomatis!\n`);
          } else {
            console.log(`🔔 [MODE MONITORING AKTIF] Balasan AI menunggu approval admin di Web!\n`);
          }
          const nowIso = new Date().toISOString();
          const draftPayload = {
            ticket_id: activeTicket.id,
            customer_name: activeTicket.name,
            reply_text: aiReply.text,
            incoming_text: lastCsMessage,
            created_at: nowIso,
            runner_label: activeTicket.runner_label || getRunnerLabel(),
          };

          if (multiBotSchemaReady) {
            const { error: draftErr } = await db
              .from('tickets')
              .update({
                status: 'needs_admin',
                pending_ai_reply: draftPayload,
                updated_at: nowIso,
              })
              .eq('id', activeTicket.id);

            if (draftErr) {
              // Fallback jika kolom pending_ai_reply belum dimigrasi
              await db.from('ticketing_settings').upsert(
                {
                  key: 'pending_ai_reply',
                  value: draftPayload,
                  updated_at: nowIso,
                },
                { onConflict: 'key' }
              );
              await db
                .from('tickets')
                .update({ status: 'needs_admin', updated_at: nowIso })
                .eq('id', activeTicket.id);
            }
          } else {
            await db.from('ticketing_settings').upsert(
              {
                key: 'pending_ai_reply',
                value: draftPayload,
                updated_at: nowIso,
              },
              { onConflict: 'key' }
            );
            await db
              .from('tickets')
              .update({ status: 'needs_admin', updated_at: nowIso })
              .eq('id', activeTicket.id);
          }

          activeTicket.status = 'needs_admin';
          lastAnsweredMessage = lastCsMessage;
          await broadcastTicketEvent('update', activeTicket.id);
        } else {
          // Mode AI Auto: Ketikkan balasan langsung ke Instagram DM
          console.log(`   Mengetikkan balasan ke DM Instagram...`);
          await sendMessageToDirectThread(page, aiReply.text);

          // Rekam ke ticket_messages dan update ai_turns
          const { error: aiInsertErr } = await db.from('ticket_messages').insert({
            ticket_id: activeTicket.id,
            direction: 'out',
            sender: 'ai',
            body: aiReply.text,
          });
          if (aiInsertErr) {
            console.warn('   ⚠️ Gagal mencatat balasan AI ke Neon DB:', aiInsertErr.message);
          }

          const nextAiTurns = (activeTicket.ai_turns || 0) + 1;
          await db
            .from('tickets')
            .update({
              ai_turns: nextAiTurns,
              updated_at: new Date().toISOString(),
            })
            .eq('id', activeTicket.id);
          activeTicket.ai_turns = nextAiTurns;
          await broadcastTicketEvent('update', activeTicket.id);

          lastAnsweredMessage = lastCsMessage;
          console.log(
            `✅ [AI TERKIRIM #${postCheckGuard.totalOutboundCount + 1}] Berhasil membalas ke CS ICONNET: "${aiReply.text}"\n`
          );

          // Cek apakah percakapan mencapai akhir sesi (closing / nomor tiket keluar / kesimpulan hasil)
          const fallbackOutcome = extractTicketOutcome(lastCsMessage, ticketCategory);
          const aiProvidedFixBillingOutcome =
            ticketCategory === 'fix_billing' &&
            aiReply.is_closing &&
            aiReply.ticket_number &&
            String(aiReply.ticket_number).trim().toLowerCase() !== 'null';
          const verifiedAiTicket =
            aiReply.ticket_number &&
            (isOfficialTicketCode(aiReply.ticket_number) || fallbackOutcome || aiProvidedFixBillingOutcome)
              ? aiReply.ticket_number
              : null;
          const detectedOutcome = verifiedAiTicket || (fallbackOutcome ? fallbackOutcome.value : null);

          // KUNCI PENGAMAN: Sesi HANYA boleh ditutup jika SUDAH ADA nomor tiket resmi atau output resolusi valid & CS tidak lagi bertanya!
          const hasFinalOutcome = Boolean(detectedOutcome) || Boolean(activeTicket.ticket_number);
          const canCloseNow =
            !isCsAskingFollowUp(latestCsBubble) ||
            isOfficialTicketCode(detectedOutcome || activeTicket.ticket_number);
          const isClosing = canCloseNow && hasFinalOutcome && (aiReply.is_closing || Boolean(detectedOutcome));

          if (detectedOutcome && detectedOutcome !== activeTicket.ticket_number) {
            console.log(`🎉 [OUTPUT / KESIMPULAN TIKET] Terdeteksi Output: "${detectedOutcome}"!`);
            await db
              .from('tickets')
              .update({ ticket_number: detectedOutcome })
              .eq('id', activeTicket.id);
            if (!isClosing) {
              await notifyWaGroupIfNeeded(activeTicket.id);
            }
          }

          if (isClosing) {
            console.log(`🏁 [SESI PENUTUPAN] AI telah menyampaikan salam penutup / merangkum resolusi sesi chat.`);
            await waitForCsSessionClose(page, aiReply.text, activeTicket);

            const finalNow = new Date().toISOString();
            const isActualTicket = isOfficialTicketCode(detectedOutcome || activeTicket.ticket_number);
            const finalStatus = isActualTicket ? 'ticket_issued' : 'closed';

            await db
              .from('tickets')
              .update({
                status: finalStatus,
                ticket_issued_at: isActualTicket ? finalNow : null,
                updated_at: finalNow,
                ticket_number: detectedOutcome || activeTicket.ticket_number,
                ...(multiBotSchemaReady ? { pending_ai_reply: null } : {}),
              })
              .eq('id', activeTicket.id);
            await notifyWaGroupIfNeeded(activeTicket.id);

            if (!multiBotSchemaReady) {
              await db
                .from('ticketing_settings')
                .delete()
                .eq('key', 'pending_ai_reply');
            }

            console.log(`✅ [SESI TUNTAS] Tiket "${activeTicket.name}" resmi ${finalStatus} dengan output: "${detectedOutcome || activeTicket.ticket_number}". Antrean baru aman diproses!\n`);
            return;
          }
        }
      }
    }
  } catch (err) {
    console.error('   ⚠️ Error sync chat:', err.message);
  }
}

// Verifikasi & Refresh Token Neon Auth Berkala (aman untuk multi-window yang berbagi .session.json)
async function checkAndRefreshSession() {
  try {
    const token = await cloud.getAccessToken();
    return Boolean(token);
  } catch {
    return false;
  }
}

// Cek Bentrok Akun Instagram & Kirim Heartbeat Multi-Bot (1 email petugas boleh jalankan >1 akun IG berbeda)
let lastHeartbeatTime = 0;
let currentActiveTicketId = null;
let cloudflareGateSupported = true;
let lastGateResult = null;
let lastSeenConfigVersion = 0;
let lastGatePollTime = 0;
let lastActivityOrTicketDoneAt = Date.now();
let forceCheckNeonUntilMs = 0;
let lastClaimQueueEmpty = false;
let runCycleFn = null;

async function callBotGateApi(payload) {
  if (!cloudflareGateSupported) return null;
  try {
    const token = await cloud.getAccessToken();
    const endpoint = `${siteUrl.replace(/\/+$/, '')}/api/ticketing/bot-gate`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 404) {
      cloudflareGateSupported = false;
      return null;
    }
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (data && data.gateAvailable === false) {
      cloudflareGateSupported = false;
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

async function syncWorkerAndCheckConflict(activeTicketId = null) {
  try {
    myUserEmail = (cloud.getCachedUserEmail() || myUserEmail || 'Petugas Piket').trim();
    const nowIso = new Date().toISOString();

    const gate = await callBotGateApi({
      action: 'heartbeat',
      bot_id: MY_BOT_ID,
      ig_user_id: myIgUserId,
      ig_username: myIgUsername,
      user_email: myUserEmail,
      hostname: os.hostname(),
      active_ticket_id: activeTicketId,
    });

    if (gate) {
      lastGateResult = gate;
      lastGatePollTime = Date.now();
      if (!gate.ok && gate.reason === 'conflict') {
        const igLabel = myIgUsername ? `@${myIgUsername}` : `ID ${myIgUserId}`;
        const conflictMsg = `⛔ [BENTROK AKUN INSTAGRAM] Akun IG ${igLabel} sedang aktif dipakai oleh device "${gate.conflict?.hostname || '-'}" (${gate.conflict?.user_email || '-'}). Gunakan akun IG lain atau tutup bot di device tersebut!`;
        if (conflictMsg !== lastConflictLog) {
          lastConflictLog = conflictMsg;
          logEvent(`\n${conflictMsg}`);
        }
        updateStatusLine('⏸️ Bot dijeda otomatis karena akun IG aktif di jendela/device lain. Menunggu akun dilepas...');
        return { ok: false, reason: 'conflict', gate };
      }
      lastConflictLog = '';
      return { ok: true, gate };
    }

    // Fallback ke Neon langsung hanya jika Cloudflare Bot Gate tidak tersedia (misal mode dev lokal)

    // Update legacy heartbeat untuk kompatibilitas mundur
    try {
      await db.from('ticketing_settings').upsert(
        {
          key: 'bot_runner_heartbeat',
          value: {
            online: true,
            user_email: myUserEmail,
            hostname: os.hostname(),
            ig_username: myIgUsername,
            timestamp: nowIso,
          },
          updated_at: nowIso,
        },
        { onConflict: 'key' }
      );
    } catch { }

    if (!multiBotSchemaReady) {
      return { ok: true };
    }

    if (!myIgUserId) {
      return { ok: false, reason: 'no_ig_login' };
    }

    // 1. Cek apakah ada worker LAIN yang masih online (< 45 detik terakhir) memakai Akun IG yang SAMA
    //    (1 email petugas diperbolehkan menjalankan lebih dari 1 akun IG berbeda secara paralel)
    const thresholdIso = new Date(Date.now() - 45000).toISOString();
    const { data: activeOthers, error: checkErr } = await db
      .from('bot_workers')
      .select('bot_id, ig_user_id, ig_username, user_email, hostname, last_heartbeat')
      .eq('status', 'online')
      .gte('last_heartbeat', thresholdIso)
      .neq('bot_id', MY_BOT_ID);

    if (checkErr) {
      // Jika tabel bot_workers belum dibuat di Neon, fallback mulus ke mode single-bot tanpa crash
      if (checkErr.code === '42P01' || (checkErr.message || '').includes('bot_workers')) {
        if (multiBotSchemaReady) {
          multiBotSchemaReady = false;
          logEvent('\nℹ️ [INFO] Tabel bot_workers belum tersedia di Neon. Menjalankan mode kompatibilitas single-bot.');
        }
        return { ok: true };
      }
      return { ok: true };
    }

    const others = activeOthers || [];
    const igConflict = others.find((w) => w.ig_user_id === myIgUserId);

    if (igConflict) {
      // Tandai diri sendiri paused agar tidak mengambil tiket
      try {
        await db.from('bot_workers').upsert(
          {
            bot_id: MY_BOT_ID,
            ig_user_id: myIgUserId,
            ig_username: myIgUsername,
            user_email: myUserEmail,
            hostname: os.hostname(),
            active_ticket_id: null,
            status: 'paused',
            last_heartbeat: nowIso,
          },
          { onConflict: 'bot_id' }
        );
      } catch { }

      const igLabel = myIgUsername ? `@${myIgUsername}` : `ID ${myIgUserId}`;
      const conflictMsg = `⛔ [BENTROK AKUN INSTAGRAM] Akun IG ${igLabel} sedang aktif dipakai oleh device "${igConflict.hostname}" (${igConflict.user_email}). Gunakan akun IG lain atau tutup bot di device tersebut!`;

      if (conflictMsg !== lastConflictLog) {
        lastConflictLog = conflictMsg;
        logEvent(`\n${conflictMsg}`);
      }
      updateStatusLine('⏸️ Bot dijeda otomatis karena akun IG aktif di jendela/device lain. Menunggu akun dilepas...');
      return { ok: false, reason: 'conflict' };
    }

    // Tidak ada bentrok -> daftarkan / perbarui status online worker ini
    lastConflictLog = '';
    await db.from('bot_workers').upsert(
      {
        bot_id: MY_BOT_ID,
        ig_user_id: myIgUserId,
        ig_username: myIgUsername,
        user_email: myUserEmail,
        hostname: os.hostname(),
        active_ticket_id: activeTicketId,
        status: 'online',
        last_heartbeat: nowIso,
      },
      { onConflict: 'bot_id' }
    );

    return { ok: true };
  } catch {
    return { ok: true };
  }
}

async function setWorkerOffline() {
  try {
    await callBotGateApi({ action: 'mark_offline', bot_id: MY_BOT_ID });
    if (cloudflareGateSupported && !currentActiveTicketId) {
      return; // Saat standby di Cloudflare Gate, tidak perlu membangunkan Neon ketika keluar
    }
    const nowIso = new Date().toISOString();
    if (multiBotSchemaReady) {
      await db
        .from('bot_workers')
        .update({
          status: 'offline',
          active_ticket_id: null,
          last_heartbeat: nowIso,
        })
        .eq('bot_id', MY_BOT_ID);
    }
    await db.from('ticketing_settings').upsert(
      {
        key: 'bot_runner_heartbeat',
        value: {
          online: false,
          user_email: myUserEmail || 'Petugas Piket',
          hostname: os.hostname(),
          timestamp: nowIso,
        },
        updated_at: nowIso,
      },
      { onConflict: 'key' }
    );
  } catch { }
}

// Pasang listener broadcast Web -> Bot (Supabase Broadcast Channel) agar respon admin langsung dipicu
// sementara polling Neon 4 detik tetap berjalan sebagai pengaman utama.
function setupRealtimeOutboundListener() {
  try {
    realtimeClient
      .channel('tickets-realtime-feed')
      .on('broadcast', { event: 'ticket_changed' }, async (msg) => {
        try {
          if (lastConflictLog) return;
          const payload = msg?.payload;
          if (!currentActiveTicketId) {
            if (payload?.action === 'create' || payload?.action === 'requeue' || payload?.action === 'sync') {
              forceCheckNeonUntilMs = Date.now() + 20000;
              if (typeof runCycleFn === 'function') {
                void runCycleFn();
              }
            }
            return;
          }
          if (payload?.ticketId && payload.ticketId !== currentActiveTicketId) return;

          const { data: activeTicket } = await db
            .from('tickets')
            .select('*')
            .eq('id', currentActiveTicketId)
            .maybeSingle();

          if (!activeTicket || !['in_conversation', 'needs_admin'].includes(activeTicket.status)) {
            return;
          }
          if (multiBotSchemaReady && myIgUserId && activeTicket.runner_ig_id && activeTicket.runner_ig_id !== myIgUserId) {
            return;
          }
          const page = await getDirectThreadPage();
          if (page) {
            await sendPendingOutboundMessages(page, activeTicket);
          }
        } catch { }
      })
      .subscribe();
  } catch (err) {
    console.warn('⚠️ Gagal memasang realtime outbound broadcast listener:', err.message);
  }
}

// Cari tiket aktif milik akun IG bot ini
async function findMyActiveTicket() {
  if (!multiBotSchemaReady || !myIgUserId) {
    const { data } = await db
      .from('tickets')
      .select('*')
      .in('status', ['in_conversation', 'needs_admin'])
      .order('started_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    return data || null;
  }

  // 1. Cari tiket yang sudah terikat dengan akun IG ini (lanjut otomatis walau restart/pindah PC!)
  const { data: ownTicket, error } = await db
    .from('tickets')
    .select('*')
    .in('status', ['in_conversation', 'needs_admin'])
    .eq('runner_ig_id', myIgUserId)
    .order('started_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (error) {
    // Fallback jika kolom runner_ig_id belum dimigrasi
    if ((error.message || '').includes('runner_ig_id')) {
      multiBotSchemaReady = false;
      return await findMyActiveTicket();
    }
    return null;
  }

  if (ownTicket) return ownTicket;

  // 2. Cek apakah ada tiket aktif lama tanpa runner_ig_id (transisi dari versi lama)
  const { data: unclaimed } = await db
    .from('tickets')
    .select('*')
    .in('status', ['in_conversation', 'needs_admin'])
    .is('runner_ig_id', null)
    .order('started_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (unclaimed) {
    // Klaim secara atomik tiket aktif legacy yang belum bertuan
    const { data: claimedLegacy } = await db
      .from('tickets')
      .update({
        runner_id: MY_BOT_ID,
        runner_ig_id: myIgUserId,
        runner_label: getRunnerLabel(),
      })
      .eq('id', unclaimed.id)
      .is('runner_ig_id', null)
      .select('*')
      .maybeSingle();
    if (claimedLegacy) return claimedLegacy;
  }

  return null;
}

// Klaim secara atomik tiket queued berikutnya SEBELUM mengetik ke Instagram
async function claimNextQueuedTicket() {
  lastClaimQueueEmpty = false;
  // Hormati switch "Antrean Otomatis" dari Dashboard Web
  if (lastGateResult && lastGateResult.autoQueueEnabled === false) {
    return null;
  }
  const { data: autoQueueSetting } = await db
    .from('ticketing_settings')
    .select('value')
    .eq('key', 'auto_queue_enabled')
    .maybeSingle();

  if (autoQueueSetting && autoQueueSetting.value === false) {
    return null;
  }

  const { data: candidates } = await db
    .from('tickets')
    .select('*')
    .eq('status', 'queued')
    .order('queue_order', { ascending: true })
    .order('created_at', { ascending: true })
    .limit(5);

  if (!candidates || candidates.length === 0) {
    lastClaimQueueEmpty = true;
    return null;
  }

  const nowIso = new Date().toISOString();

  for (let idx = 0; idx < candidates.length; idx++) {
    const candidate = candidates[idx];
    if (multiBotSchemaReady && myIgUserId) {
      // KLAIM ATOMIK: hanya 1 bot yang berhasil mengubah status queued + runner_ig_id IS NULL
      const { data: claimed, error: claimErr } = await db
        .from('tickets')
        .update({
          status: 'in_conversation',
          runner_id: MY_BOT_ID,
          runner_ig_id: myIgUserId,
          runner_label: getRunnerLabel(),
          started_at: nowIso,
          updated_at: nowIso,
        })
        .eq('id', candidate.id)
        .eq('status', 'queued')
        .is('runner_ig_id', null)
        .select('*')
        .maybeSingle();

      if (claimErr && (claimErr.message || '').includes('runner_ig_id')) {
        multiBotSchemaReady = false;
        return candidate;
      }

      if (claimed) {
        lastClaimQueueEmpty = candidates.length <= 1;
        return claimed;
      }
      // Jika null berarti sudah diambil bot lain 1 milidetik lalu -> lanjut ke kandidat berikutnya
    } else {
      const { data: claimed } = await db
        .from('tickets')
        .update({
          status: 'in_conversation',
          started_at: nowIso,
          updated_at: nowIso,
        })
        .eq('id', candidate.id)
        .eq('status', 'queued')
        .select('*')
        .maybeSingle();
      if (claimed) {
        lastClaimQueueEmpty = candidates.length <= 1;
        return claimed;
      }
    }
  }

  lastClaimQueueEmpty = true;
  return null;
}

// Pemeriksaan & Pemicu Otomatis Rekapan Absensi Harian (Backup Cloudflare Workers Cron)
let lastRecapCheckTime = 0;
const RECAP_TRIGGER_JITTER_MS = Math.floor(Math.random() * 45000);
async function checkAndTriggerDailyAttendanceRecap() {
  if (Date.now() - lastRecapCheckTime < 60000) return; // Maksimal cek 1 menit sekali
  lastRecapCheckTime = Date.now();

  try {
    // 1. Hitung waktu WITA (UTC+8)
    const nowUtc = Date.now() + new Date().getTimezoneOffset() * 60000;
    const wita = new Date(nowUtc + 8 * 3600000);
    const dayOfWeek = wita.getDay() === 0 ? 7 : wita.getDay(); // 1=Senin, 7=Minggu
    if (dayOfWeek === 6 || dayOfWeek === 7) return; // Libur akhir pekan

    const yyyy = wita.getFullYear();
    const mm = String(wita.getMonth() + 1).padStart(2, '0');
    const dd = String(wita.getDate()).padStart(2, '0');
    const todayWitaStr = `${yyyy}-${mm}-${dd}`;

    // Skip cepat tanpa menyentuh Neon jika rekap hari ini sudah selesai atau belum jam kirimnya
    if (!cachedDailyIsActive) return;
    if (cachedDailyLastSentDate === todayWitaStr || lastGateResult?.dailyRecapDateDone === todayWitaStr) {
      return;
    }
    const [cachedHour, cachedMin] = (cachedDailySendTime || '18:00').split(':').map(Number);
    const cachedTargetMins = cachedHour * 60 + (cachedMin || 0);
    const nowWitaMins = wita.getHours() * 60 + wita.getMinutes();
    if (nowWitaMins < cachedTargetMins) {
      return;
    }

    // 2. Baca pengaturan rekapan harian dari ticketing_settings
    const { data: settingRow } = await db
      .from('ticketing_settings')
      .select('value')
      .eq('key', 'daily_recap_email_settings')
      .maybeSingle();

    const val = (settingRow?.value && typeof settingRow.value === 'object' ? settingRow.value : {}) || {};
    const dailyIsActive = val.dailyIsActive ?? true;
    if (!dailyIsActive) return;

    // Cek apakah hari ini sudah pernah berhasil dikirim otomatis
    const isAlreadySentToday = Boolean(val.dailyAutoLastSentDate === todayWitaStr);
    if (isAlreadySentToday) {
      cachedDailyLastSentDate = todayWitaStr;
      await callBotGateApi({ action: 'mark_recap_done', dailyRecapDateDone: todayWitaStr });
      return;
    }

    // Anti-bentrok jika baru dicoba < 90 detik lalu
    if (val.dailyLastAttemptAt) {
      const elapsedMs = Date.now() - new Date(val.dailyLastAttemptAt).getTime();
      if (!Number.isNaN(elapsedMs) && elapsedMs >= 0 && elapsedMs < 90000) {
        return;
      }
    }

    // Cek apakah jam sekarang sudah mencapai target pengiriman (default 18:00 WITA)
    const [targetHour, targetMin] = (val.dailySendTime || '18:00').split(':').map(Number);
    const targetMinutes = targetHour * 60 + (targetMin || 0);
    const currentMinutes = wita.getHours() * 60 + wita.getMinutes();

    if (currentMinutes < targetMinutes) return;
    if (currentMinutes === targetMinutes && wita.getSeconds() * 1000 < RECAP_TRIGGER_JITTER_MS) {
      return; // Jitter non-blocking agar multi-instance bot tidak memicu pada detik yang sama
    }

    // Cek apakah hari ini tanggal merah
    const { data: holidayData } = await db
      .from('holidays')
      .select('name')
      .eq('holiday_date', todayWitaStr)
      .maybeSingle();

    if (holidayData) {
      return; // Libur nasional, lewati
    }

    logEvent(`\n[REKAP ABSEN] ⏰ Waktu pengiriman rekapan absen harian (${val.dailySendTime || '18:00'} WITA) tercapai! Memproses pengiriman...`);

    const token = await cloud.getAccessToken();
    const endpoint = `${siteUrl.replace(/\/+$/, '')}/api/cron/send-recap`;

    const res = await fetch(endpoint, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });

    const result = await res.json().catch(() => null);
    const harianResult = Array.isArray(result?.results)
      ? result.results.find((r) => r.type === 'harian')
      : null;

    if (res.ok && result?.success && harianResult?.alreadySent) {
      cachedDailyLastSentDate = todayWitaStr;
      await callBotGateApi({ action: 'mark_recap_done', dailyRecapDateDone: todayWitaStr });
      logEvent(`[REKAP ABSEN] ℹ️ Rekap absen harian sudah diproses/terkirim oleh proses lain.`);
    } else if (res.ok && result?.success && (!harianResult || harianResult.success !== false)) {
      cachedDailyLastSentDate = todayWitaStr;
      await callBotGateApi({ action: 'mark_recap_done', dailyRecapDateDone: todayWitaStr });
      logEvent(`[REKAP ABSEN] ✓ Rekap absen harian berhasil diproses otomatis oleh Bot Runner!`);
    } else {
      const errDetail =
        harianResult?.error || result?.error || result?.message || res.statusText || 'Unknown error';
      console.warn(`[REKAP ABSEN] ⚠️ Gagal mengirim rekapan:`, errDetail);
    }
  } catch (err) {
    console.warn(`[REKAP ABSEN] ⚠️ Gagal memeriksa jadwal rekapan:`, err.message);
  }
}

const openingConfirmedTicketIds = new Set();

// Pastikan tiket yang sedang berjalan (misal setelah device restart/nyala lagi) benar-benar sudah mengirim pesan pembuka
async function ensureOpeningMessageSent(activeTicket) {
  if (!activeTicket?.id) return false;
  if (openingConfirmedTicketIds.has(activeTicket.id)) return false;

  try {
    const { data: existingOut, error: existingErr } = await db
      .from('ticket_messages')
      .select('id')
      .eq('ticket_id', activeTicket.id)
      .eq('direction', 'out')
      .limit(1);

    if (existingErr || !Array.isArray(existingOut)) {
      console.warn('⚠️ [RESUME TIKET] Gagal memeriksa riwayat pesan pembuka (menunda agar tidak duplikat):', existingErr?.message || 'data kosong');
      return false;
    }

    if (existingOut.length > 0) {
      openingConfirmedTicketIds.add(activeTicket.id);
      return false; // Sudah pernah dikirim, lanjutkan sinkronisasi chat biasa
    }

    // Cek juga di DM Instagram apakah pesan pembuka sebenarnya sudah terkirim sebelum database sempat mencatat
    const page = await getDirectThreadPage();
    const alreadyInIg = await page.evaluate((custId) => {
      if (!custId) return false;
      const nodes = Array.from(document.querySelectorAll('div[dir="auto"], span[dir="auto"]'))
        .filter((n) => !n.querySelector('div[dir="auto"], span[dir="auto"]'))
        .slice(-20);
      return nodes.some((n) => (n.innerText || '').includes(custId));
    }, activeTicket.customer_id);

    if (alreadyInIg) {
      const { data: recheckOut, error: recheckErr } = await db
        .from('ticket_messages')
        .select('id')
        .eq('ticket_id', activeTicket.id)
        .eq('direction', 'out')
        .limit(1);
      if (recheckErr || !Array.isArray(recheckOut)) return false;
      if (recheckOut.length > 0) {
        openingConfirmedTicketIds.add(activeTicket.id);
        return false;
      }

      await db.from('ticket_messages').insert({
        ticket_id: activeTicket.id,
        direction: 'out',
        sender: 'admin',
        body: buildFirstMessage(activeTicket),
      });
      openingConfirmedTicketIds.add(activeTicket.id);
      return false;
    }

    logEvent(`\n🔄 [RESUME TIKET] Bot kembali online! Melanjutkan tiket "${activeTicket.name}" dengan mengirim pesan pembuka...`);
    await dispatchTicket(activeTicket);
    return true;
  } catch (err) {
    console.warn('⚠️ Gagal memeriksa status pesan pembuka saat resume:', err.message);
    return false;
  }
}

// Loop Utama Bot
async function startBotLoop() {
  const profileDir = getProfileDir();
  const lockRes = acquireProfileLock(profileDir, {
    profile: SELECTED_PROFILE,
    botId: MY_BOT_ID,
  });
  if (!lockRes.ok) {
    console.error(`\n⛔ [PROFIL SEDANG AKTIF] Profil "${SELECTED_PROFILE}" sudah berjalan di jendela lain (PID ${lockRes.lock?.pid}).`);
    console.error('   Pilih profil akun lain atau tutup jendela bot lama terlebih dahulu.');
    process.exit(1);
  }

  console.log('=======================================================');
  console.log('   ICONNET AUTO-TICKET BOT RUNNER (CLOUDFLARE + NEON)   ');
  console.log('=======================================================');
  console.log(`[INFO] Bot ID       : ${MY_BOT_ID}`);
  console.log(`[INFO] Slot Profil  : ${SELECTED_PROFILE}`);
  console.log(`[INFO] Hostname     : ${os.hostname()}`);
  console.log(`[INFO] Web / Auth   : ${cloud.siteUrl}`);
  console.log(`[INFO] Neon Data API: ${cloud.neonDataApiUrl}`);
  console.log(`[INFO] Storage URL  : ${cloud.supabaseUrl}`);
  console.log(`[INFO] Profil Chrome: ${profileDir}`);
  console.log(`[INFO] Lokasi Chrome: ${chromePath}`);
  console.log(`[INFO] Aturan Tunggu: WAJIB menunggu salam penutup resmi CS (peringatan >5 menit jika belum ditutup)\n`);

  await ensureAuthenticated();

  if (IS_GUI_MODE) {
    try {
      process.stdin.setEncoding('utf-8');
      process.stdin.resume();
      process.stdin.on('data', (chunk) => {
        if (String(chunk || '').includes('__BOT_STOP__')) {
          cleanup();
        }
      });
    } catch { }
  }

  // Buka thread DM & deteksi identitas akun Instagram (cookie ds_user_id) saat startup
  try {
    const page = await getDirectThreadPage();
    const igInfo = await detectInstagramIdentity(page);
    if (igInfo.loggedIn) {
      console.log(`[IG]   Akun IG aktif: ${igInfo.igUsername ? `@${igInfo.igUsername}` : 'Terdeteksi'} (ds_user_id: ${igInfo.igUserId})`);
    } else {
      console.warn('⚠️ [IG] Belum terdeteksi login Instagram (cookie ds_user_id kosong). Silakan login lewat 1_LOGIN_INSTAGRAM.bat!');
    }
  } catch (e) {
    console.warn('⚠️ [IG] Gagal mendeteksi sesi awal Instagram:', e.message);
  }

  await syncWorkerAndCheckConflict(null);
  setupRealtimeOutboundListener();
  console.log('[INFO] Bot siap memantau antrean & balasan AI (Cloudflare + Neon Aktif)...\n');

  let isChecking = false;
  let isHeartbeatRunning = false;
  let resumedAnnouncedTicketId = null;

  // Heartbeat independen agar status bot tetap Online di Web walau sedang menunggu CS / proses panjang
  setInterval(async () => {
    if (isHeartbeatRunning || !myIgUserId || lastConflictLog) return;
    if (Date.now() - lastHeartbeatTime < 12000) return;
    isHeartbeatRunning = true;
    try {
      lastHeartbeatTime = Date.now();
      await syncWorkerAndCheckConflict(currentActiveTicketId);
    } catch { } finally {
      isHeartbeatRunning = false;
    }
  }, 12000);

  const runCycle = async () => {
    if (isChecking) return;
    isChecking = true;

    try {
      const isAuthValid = await checkAndRefreshSession();
      if (!isAuthValid) {
        updateStatusLine('⚠️ [SESI EXPIRED] Sesi login Neon Auth habis. Tutup dan buka kembali bot untuk login!');
        return;
      }

      // Saat standby penuh di Cloudflare Gate, cek DO tiap ~10 detik (0 query ke Neon!)
      if (
        !currentActiveTicketId &&
        cloudflareGateSupported &&
        lastGateResult &&
        !lastGateResult.shouldCheckNeon &&
        Date.now() > forceCheckNeonUntilMs &&
        Date.now() - lastGatePollTime < 9000
      ) {
        await checkAndTriggerDailyAttendanceRecap();
        return;
      }

      // Cek sinkronisasi konfigurasi AI hanya saat startup atau ada perubahan di Cloudflare Gate (atau 5 menit jika tanpa Gate)
      const needsConfigSync =
        lastSeenConfigVersion === 0 ||
        (lastGateResult?.configVersion && lastGateResult.configVersion !== lastSeenConfigVersion) ||
        (!cloudflareGateSupported && Date.now() - lastConfigSyncTime > 300000);
      if (needsConfigSync) {
        await syncRemoteConfig();
      }

      // Cek dan picu pengiriman rekapan absensi harian otomatis jika waktu target tiba
      await checkAndTriggerDailyAttendanceRecap();

      // Cek & kirim ulang notifikasi WA grup yang tertunda hanya saat startup / baru selesai tiket
      await retryPendingWaGroupNotifications();

      const maybeApplySelfUpdate = async () => {
        const diskVersionSha = readCurrentVersionSha();
        const updatedBySibling = Boolean(
          BOOT_VERSION_SHA && diskVersionSha && diskVersionSha !== BOOT_VERSION_SHA
        );

        let shouldSelfRestart = updatedBySibling;
        if (!shouldSelfRestart && Date.now() - lastUpdateCheckTime > UPDATE_CHECK_INTERVAL_MS) {
          lastUpdateCheckTime = Date.now();
          try {
            const updateRes = await checkForUpdates(true);
            if (updateRes?.updated) {
              shouldSelfRestart = true;
            }
          } catch { }
        }

        if (!shouldSelfRestart) return false;

        logEvent(
          updatedBySibling
            ? '\n🚀 [AUTO-UPDATE] File bot telah diperbarui oleh proses lain. Merestart otomatis ke versi terbaru...'
            : '\n🚀 [AUTO-UPDATE] Versi baru bot berhasil diunduh dari GitHub! Merestart otomatis...'
        );
        try {
          await setWorkerOffline();
        } catch { }
        if (persistentBrowser) {
          try {
            await Promise.race([
              persistentBrowser.close(),
              new Promise((r) => setTimeout(r, 4000)),
            ]);
          } catch { }
          persistentBrowser = null;
          persistentPage = null;
        }
        await new Promise((r) => setTimeout(r, 1000));
        releaseProfileLock(getProfileDir());

        if (process.env.BOT_LAUNCHER === 'bat' || process.env.BOT_LAUNCHER === 'gui') {
          process.exit(42);
        }

        // Fallback jika dijalankan langsung via `node runner.mjs` tanpa launcher .bat
        const child = spawn(
          process.execPath,
          [__filename, `--profile=${SELECTED_PROFILE}`],
          {
            cwd: __dirname,
            stdio: 'inherit',
            detached: true,
          }
        );
        child.unref();
        process.exit(0);
      };

      // Cek pembaruan bot otomatis dari GitHub (~2 menit sekali saat idle, atau langsung jika jendela lain sudah update disk)
      if (!currentActiveTicketId) {
        if (await maybeApplySelfUpdate()) return;
      }

      // Pastikan identitas IG (ds_user_id) sudah terdeteksi
      if (!myIgUserId) {
        const page = await getDirectThreadPage();
        const igInfo = await detectInstagramIdentity(page);
        if (!igInfo.loggedIn) {
          updateStatusLine('⚠️ Belum login Instagram di Chrome! Silakan login di jendela Chrome atau jalankan 1_LOGIN_INSTAGRAM.bat.');
          return;
        }
        logEvent(`\n✅ [IG TERDETEKSI] Akun Instagram aktif: ${getRunnerLabel()} (ID: ${igInfo.igUserId})`);
      }

      // Cek bentrok akun (Opsi A: IG + Email) dan perbarui heartbeat/status Cloudflare Gate berkala
      let activeGate = lastGateResult;
      if (Date.now() - lastHeartbeatTime > 9000 || lastConflictLog || Date.now() <= forceCheckNeonUntilMs) {
        lastHeartbeatTime = Date.now();
        const statusRes = await syncWorkerAndCheckConflict(currentActiveTicketId);
        if (statusRes.gate) activeGate = statusRes.gate;
        if (!statusRes.ok) {
          return; // Berhenti memproses tiket selama masih bentrok atau belum login IG
        }
      }

      // Bila Cloudflare Gate aktif, tidak sedang pegang tiket, dan antrean kosong -> lewati Neon (biarkan Neon Scale-to-Zero!)
      if (
        !currentActiveTicketId &&
        cloudflareGateSupported &&
        activeGate &&
        !activeGate.shouldCheckNeon &&
        Date.now() > forceCheckNeonUntilMs
      ) {
        if (await maybeApplySelfUpdate()) return;
        updateStatusLine(`[${getRunnerLabel()}] Standby | Cloudflare Gate aktif (Neon hemat)...`);
        return;
      }

      // 1. Cek apakah ada tiket aktif MILIK AKUN IG INI
      const activeTicket = await findMyActiveTicket();

      if (activeTicket) {
        const wasIdle = currentActiveTicketId !== activeTicket.id;
        currentActiveTicketId = activeTicket.id;
        lastActivityOrTicketDoneAt = Date.now();

        if (wasIdle) {
          lastHeartbeatTime = Date.now();
          await syncWorkerAndCheckConflict(activeTicket.id);
          if (resumedAnnouncedTicketId !== activeTicket.id) {
            resumedAnnouncedTicketId = activeTicket.id;
            logEvent(`\n🔄 [MELANJUTKAN TIKET AKTIF] Tiket "${activeTicket.name}" (ID: ${activeTicket.customer_id}) dilanjutkan otomatis.`);
          }
        }

        const dispatchedJustNow = await ensureOpeningMessageSent(activeTicket);
        if (dispatchedJustNow) {
          return;
        }

        updateStatusLine(`[${getRunnerLabel()}] Tiket aktif: "${activeTicket.name}" | Memeriksa chat...`);
        await syncActiveChat(activeTicket);
      } else {
        const wasActive = Boolean(currentActiveTicketId);
        currentActiveTicketId = null;
        resumedAnnouncedTicketId = null;
        lastReportedChatSig = '';
        if (wasActive) {
          lastActivityOrTicketDoneAt = Date.now();
        }

        // Cek pembaruan SEBELUM mengklaim tiket antrean berikutnya agar versi lama tidak memproses tiket baru
        if (await maybeApplySelfUpdate()) return;

        // 2. Tidak ada tiket aktif milik bot ini -> klaim atomik antrean berikutnya
        const claimedTicket = await claimNextQueuedTicket();

        if (claimedTicket) {
          currentActiveTicketId = claimedTicket.id;
          lastActivityOrTicketDoneAt = Date.now();
          forceCheckNeonUntilMs = 0;
          clearStatusLine();
          lastHeartbeatTime = Date.now();
          await syncWorkerAndCheckConflict(claimedTicket.id);
          if (lastClaimQueueEmpty && cloudflareGateSupported && activeGate?.workVersion) {
            const idleRes = await callBotGateApi({
              action: 'mark_idle',
              bot_id: MY_BOT_ID,
              workVersion: activeGate.workVersion,
            });
            if (idleRes?.accepted && lastGateResult) {
              lastGateResult = { ...lastGateResult, shouldCheckNeon: false };
            }
          }
          await dispatchTicket(claimedTicket);
        } else {
          forceCheckNeonUntilMs = 0;
          if (cloudflareGateSupported && activeGate?.workVersion && activeGate.shouldCheckNeon) {
            const idleRes = await callBotGateApi({
              action: 'mark_idle',
              bot_id: MY_BOT_ID,
              workVersion: activeGate.workVersion,
            });
            if (idleRes?.accepted && lastGateResult) {
              lastGateResult = { ...lastGateResult, shouldCheckNeon: false };
            }
          }
          updateStatusLine(`[${getRunnerLabel()}] Standby | Menunggu tiket antrean baru...`);
        }
      }
    } catch (err) {
      console.error('\n⚠️ Error di loop utama:', err.message);
    } finally {
      isChecking = false;
    }
  };

  runCycleFn = runCycle;
  await runCycle();
  setInterval(runCycle, 4000);
}

let isCleaningUp = false;
const cleanup = async () => {
  if (isCleaningUp) return;
  isCleaningUp = true;
  console.log('\n🛑 Menutup bot dan menandai worker offline...');
  try {
    await setWorkerOffline();
  } catch { }
  if (persistentBrowser) {
    try { await persistentBrowser.close(); } catch { }
  }
  releaseProfileLock(getProfileDir());
  process.exit(0);
};

process.on('exit', () => {
  releaseProfileLock(getProfileDir());
});
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
process.on('SIGHUP', cleanup);
process.on('SIGBREAK', cleanup);

export {
  buildFirstMessage,
  buildRawWaSafeReply,
  detectCopiedRawDataInReply,
  detectTicketCategory,
  evaluateOutboundSafetyGuard,
  filterPendingTicketImages,
  hasOpeningInMessages,
  isKnownOutboundText,
  isRepetitiveOrForcingReply,
  mergeThreadSnapshots,
  normalizeOutboundForDedup,
};

if (process.env.RUNNER_LIBRARY_ONLY !== '1') {
  startBotLoop().catch((err) => {
    releaseProfileLock(getProfileDir());
    console.error('Fatal bot error:', err);
    process.exit(1);
  });
}