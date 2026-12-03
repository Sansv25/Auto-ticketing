/**
 * ICONNET TICKET RUNNER BOT (LOCAL PUPPETEER + AI AUTO-RESPONDER)
 * Memantau antrean tiket Supabase, mengetikkan pesan pembuka ke DM Instagram @iconnet.here,
 * menjawab pertanyaan CS secara cerdas menggunakan AI Nemotron, dan mengekstrak nomor tiket resmi.
 */

import puppeteer from 'puppeteer-core';
import { createClient } from '@supabase/supabase-js';
import path from 'path';
import fs from 'fs';
import readline from 'readline';
import os from 'os';
import { fileURLToPath } from 'url';
import { checkForUpdates } from './updater.mjs';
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

    return { loggedIn: true, igUserId: myIgUserId, igUsername: myIgUsername };
  } catch {
    return { loggedIn: Boolean(myIgUserId), igUserId: myIgUserId, igUsername: myIgUsername };
  }
}

// Default fallback kredensial Supabase publik (client-side / anon)
const DEFAULT_SUPABASE_URL = 'https://osaliefiqfydqibwfafl.supabase.co';
const DEFAULT_SUPABASE_ANON_KEY = 'sb_publishable__9cQZi4_08SGPlkjwxj2Kg_HPOkWMw-';

// Baca Env Supabase & AI Key
function loadEnv() {
  const envPaths = [
    path.resolve(__dirname, '.env'),
    path.resolve(__dirname, '..', 'app', '.env.local'),
    path.resolve(__dirname, '..', '.env.local'),
  ];

  let supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || DEFAULT_SUPABASE_URL;
  let supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY;
  let serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  let nvidiaApiKey = process.env.NVIDIA_NIM_API_KEY || '';

  for (const p of envPaths) {
    if (fs.existsSync(p)) {
      const content = fs.readFileSync(p, 'utf-8');
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.startsWith('NEXT_PUBLIC_SUPABASE_URL=')) {
          supabaseUrl = trimmed.split('=')[1].trim();
        }
        if (trimmed.startsWith('NEXT_PUBLIC_SUPABASE_ANON_KEY=')) {
          supabaseAnonKey = trimmed.split('=')[1].trim();
        }
        if (trimmed.startsWith('SUPABASE_SERVICE_ROLE_KEY=')) {
          serviceRoleKey = trimmed.split('=')[1].trim();
        }
        if (trimmed.startsWith('NVIDIA_NIM_API_KEY=')) {
          nvidiaApiKey = trimmed.split('=')[1].trim();
        }
      }
    }
  }

  return { supabaseUrl, supabaseAnonKey, serviceRoleKey, nvidiaApiKey };
}

let { supabaseUrl, supabaseAnonKey, serviceRoleKey, nvidiaApiKey } = loadEnv();
const activeKey = serviceRoleKey || supabaseAnonKey;

const supabase = createClient(supabaseUrl, activeKey, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
  },
});

// Simpan / update file .env lokal secara otomatis jika belum ada atau diperbarui dari server
function saveLocalEnv(config) {
  try {
    const envPath = path.resolve(__dirname, '.env');
    const content = [
      '# Konfigurasi Koneksi Supabase & AI Nemotron (Auto-Generated)',
      `NEXT_PUBLIC_SUPABASE_URL=${config.supabaseUrl || DEFAULT_SUPABASE_URL}`,
      `NEXT_PUBLIC_SUPABASE_ANON_KEY=${config.supabaseAnonKey || DEFAULT_SUPABASE_ANON_KEY}`,
      `NVIDIA_NIM_API_KEY=${config.nvidiaApiKey || ''}`,
    ].join('\n') + '\n';
    fs.writeFileSync(envPath, content, 'utf-8');
    logEvent('[CONFIG] ✓ File .env lokal berhasil dibuat/disinkronkan secara otomatis.');
  } catch (e) {
    console.warn('⚠️ [CONFIG] Gagal menyimpan file .env lokal:', e.message);
  }
}

// Sinkronisasi otomatis konfigurasi & NVIDIA_NIM_API_KEY dari Supabase
let lastConfigSyncTime = 0;
let queueWaitReminderMinutes = 2;

function parseQueueWaitMinutes(rawVal, fallback = 2) {
  const num = Number(rawVal);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.min(60, num);
}

async function syncRemoteConfig() {
  lastConfigSyncTime = Date.now();
  try {
    const { data: settingsRows, error } = await supabase
      .from('ticketing_settings')
      .select('key, value')
      .in('key', ['nvidia_nim_api_key', 'queue_wait_reminder_minutes']);

    if (!error && Array.isArray(settingsRows)) {
      const apiRow = settingsRows.find((r) => r.key === 'nvidia_nim_api_key');
      if (apiRow?.value) {
        const rawVal = apiRow.value;
        const serverKey = (typeof rawVal === 'string' ? rawVal : JSON.stringify(rawVal))
          .replace(/^"|"$/g, '')
          .trim();

        if (serverKey && serverKey !== nvidiaApiKey) {
          nvidiaApiKey = serverKey;
          logEvent(`[CONFIG] ✓ NVIDIA NIM API Key disinkronkan dari server (${nvidiaApiKey.slice(0, 10)}...)`);
          saveLocalEnv({ supabaseUrl, supabaseAnonKey, nvidiaApiKey });
        }
      }

      const waitRow = settingsRows.find((r) => r.key === 'queue_wait_reminder_minutes');
      if (waitRow && waitRow.value !== null && waitRow.value !== undefined) {
        queueWaitReminderMinutes = parseQueueWaitMinutes(waitRow.value, queueWaitReminderMinutes);
      }
    }
  } catch (e) {
    console.warn('⚠️ [CONFIG] Gagal menyinkronkan konfigurasi dari server:', e.message);
  }

  // Jika file .env lokal belum ada tapi kredensial tersedia, simpan otomatis
  const envPath = path.resolve(__dirname, '.env');
  if (!fs.existsSync(envPath) && nvidiaApiKey) {
    saveLocalEnv({ supabaseUrl, supabaseAnonKey, nvidiaApiKey });
  }
}

// Otomatis perbarui file sesi jika token Supabase diperbarui
supabase.auth.onAuthStateChange((event, session) => {
  if (session) {
    try {
      const sessionFile = path.resolve(__dirname, '.session.json');
      fs.writeFileSync(
        sessionFile,
        JSON.stringify(
          {
            access_token: session.access_token,
            refresh_token: session.refresh_token,
            user: session.user?.email || '',
          },
          null,
          2
        )
      );
    } catch { }
  }
});

// Siarkan perubahan status tiket ke semua dashboard web yang sedang aktif
async function broadcastTicketEvent(action = 'update', ticketId = null) {
  try {
    const ch = supabase.channel('tickets-realtime-feed');
    await ch.send({
      type: 'broadcast',
      event: 'ticket_changed',
      payload: { action, ticketId, timestamp: Date.now() },
    });
  } catch { }
}

// Utilitas Logging Bersih & Anti-Spam
const spinnerFrames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
let spinnerIdx = 0;
let lastReportedChatSig = '';

function clearStatusLine() {
  const width = process.stdout.columns || 80;
  process.stdout.write('\r' + ' '.repeat(Math.max(0, width - 1)) + '\r');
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
  const spinner = spinnerFrames[spinnerIdx++ % spinnerFrames.length];
  const time = new Date().toLocaleTimeString();
  const width = process.stdout.columns || 80;
  const raw = `[${time}] ${spinner} ${text}`;
  const truncated = raw.length >= width ? raw.slice(0, width - 4) + '...' : raw;
  const padding = ' '.repeat(Math.max(0, width - 1 - truncated.length));
  process.stdout.write(`\r${truncated}${padding}`);
}

// Cache pesan terakhir yang sudah dijawab agar tidak menjawab berulang-ulang
let lastAnsweredMessage = '';

// Format Pesan Pembuka Standar (Tanpa awalan dan akhiran kata)
function buildFirstMessage(ticket) {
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
  parts.push('');
  parts.push(`Keluhan: ${ticket.complaint || '-'}`);
  if (ticket.alt_phone) parts.push(`cp alt ${ticket.alt_phone}`);
  return parts.join('\n');
}

// Ekstraksi Nomor Tiket & Hasil Resolusi Otomatis
function extractTicketOutcome(text) {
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

  // 1b. Pola kedua: format 6-10 karakter (punya angka, atau pola 8 huruf kapital khas kode tiket R.../IN...)
  const standaloneRegex = /\b([A-Za-z][A-Za-z0-9]{6,9})\b/g;
  for (const match of text.matchAll(standaloneRegex)) {
    const raw = match[1];
    const candidate = raw.toUpperCase();
    const looksLikeIconnetTicketPrefix =
      raw === candidate &&
      candidate.length === 8 &&
      (/^(?:R|IN)[A-Z]{6,7}$/.test(candidate));
    if ((/\d/.test(candidate) || looksLikeIconnetTicketPrefix) && !blacklist.has(candidate)) {
      return { type: 'ticket', value: candidate };
    }
  }

  // 2. Cek tagihan belum bayar / isolir (hindari mencocokkan kata biasa/password seperti 'bayardong')
  if (
    /\b(?:terisolir|isolir)\b/i.test(text) ||
    /(?:belum\s*(?:melakukan\s*)?pembayaran|tagihan\s*(?:belum\s*dibayar|tertunggak|menunggak))/i.test(text) ||
    /(?:ada\s*tagihan|menunggu\s*pembayaran)/i.test(text) ||
    /(?:melakukan\s*pembayaran|lakukan\s*pembayaran)/i.test(text)
  ) {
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

// Otak AI: Menjawab Pertanyaan CS ICONNET Sesuai Data Tiket & Deteksi Penutupan Percakapan
async function generateAIReply(ticket, incomingMessage) {
  const isLoss = (ticket.complaint || '').toLowerCase().includes('loss') || (ticket.complaint || '').toLowerCase().includes('los');
  const statusIndikatorText = isLoss ? 'lampu indikator merah (LOS)' : 'tidak ada indikator merah';
  const timeContext = getWitaTimeContext();

  // Ekstrak nama CS jika ada di pesan masuk (contoh: "dengan Nia yang akan membantu")
  let csName = '';
  const csMatch = (incomingMessage || '').match(/dengan\s+([A-Za-z]+)\s+yang\s+(?:akan\s+)?membantu/i);
  if (csMatch && csMatch[1]) {
    csName = csMatch[1].trim();
  }
  const csSalutation = csName ? `Kak ${csName}` : 'Kak';

  // Cek apakah tiket memiliki foto lampiran di Supabase
  let hasImages = false;
  try {
    const { data: ticketImages } = await supabase
      .from('ticket_images')
      .select('id')
      .eq('ticket_id', ticket.id);
    hasImages = Boolean(ticketImages && ticketImages.length > 0);
  } catch { }

  const contactInfo = ticket.alt_phone
    ? `nomor alternatif di ${ticket.alt_phone} dan nomor WhatsApp di ${ticket.phone || '-'}`
    : `nomor WhatsApp/telepon di ${ticket.phone || '-'}`;

  const photoInfo = hasImages
    ? 'foto lampu indikator modem dan nomor SN di bagian belakang sudah kami kirimkan di atas ya Kak'
    : 'untuk foto saat ini belum dapat kami lampirkan';

  const defaultSafeReply = `Baik ${csSalutation}, kendala ${ticket.complaint || 'internet'} (${statusIndikatorText}) terjadi sejak hari ini. Untuk ${contactInfo}, dan ${photoInfo}. Mohon bantuannya untuk diproses laporan gangguannya ya Kak. Terima kasih.`;

  const prompt = `Kamu adalah PELAPOR / KONSUMEN (Pelanggan) yang sedang chat ke Customer Service (CS) ICONNET untuk meminta bantuan perbaikan gangguan internet pelanggan kita "${ticket.name}".

ATURAN PALING KRUSIAL:
1. KAMU ADALAH PELANGGAN / PELAPOR, BUKAN CS ICONNET!
   - DILARANG KERAS mengucapkan "terima kasih telah menjadi pelanggan setia ICONNET"!
   - DILARANG KERAS meminta maaf atas kendala ("kami mohon maaf atas ketidaknyamanan")!
   - DILARANG menyapa dengan nama akun IG pelapor kita sendiri (${myIgUsername ? `"Kak ${myIgUsername}", ` : ''}"Kak Artha", "Kak Semadi", dsb)!
   - DILARANG mengulang atau menjiplak template salam pembuka CS!
2. LAWAN BICARAMU ADALAH CS ICONNET:
   - Sapa CS dengan: "${csSalutation}".
3. TUGASMU ADALAH MEMBERIKAN DATA PELANGGAN:
   - Pertanyaan sejak kapan kendala: Jawab "terjadi sejak hari ini / tadi siang".
   - Pertanyaan nomor kontak alternatif: ${ticket.alt_phone ? `Jawab "ada nomor alternatif di ${ticket.alt_phone} dan nomor utama di ${ticket.phone}"` : `Jawab "tidak ada nomor alternatif, hanya ada nomor utama terdaftar di ${ticket.phone || '-'}"`}.
   - Pertanyaan foto modem dan nomor SN: Jawab "${photoInfo}".
   - Kondisi modem: Jawab "${statusIndikatorText}".
   - Apakah sudah restart modem: Jawab "sudah dicoba matikan dan restart modem selama beberapa menit namun kendala tetap sama".
   - Selalu akhiri dengan: "Mohon bantuannya untuk diproses laporan gangguannya ya Kak. Terima kasih."

4. PENUTUPAN TIKET:
   - Jika CS SUDAH MEMBERIKAN NOMOR TIKET RESMI (misal 8 karakter seperti "R2J9KM3E" atau "IN..."):
     Set is_closing: true, ticket_number: "[KODE_TIKET]", dan jawab: "Baik ${csSalutation}, terima kasih banyak atas bantuannya. ${timeContext.greeting}!"
   - Jika CS menginfokan gangguan massal / terisolir / perbaikan sistem:
     Set is_closing: true, ticket_number: "[Keterangan]", dan beri ucapan terima kasih penutup.
   - JIKA BELUM ADA NOMOR TIKET: DILARANG set is_closing: true dan DILARANG mengirim salam penutup!

DATA PELANGGAN KITA:
- Nama: ${ticket.name}
- ID Pelanggan: ${ticket.customer_id}
- No Telepon: ${ticket.phone || '-'}
- No Telepon Alternatif: ${ticket.alt_phone || 'Tidak Ada'}
- Keluhan: ${ticket.complaint}
- Kondisi Indikator Modem: ${statusIndikatorText}
- Foto Lampiran: ${hasImages ? 'SUDAH TERKIRIM' : 'BELUM TERSEDIA'}

KELUARAN HANYA JSON VALID:
{
  "action": "reply",
  "text": "isi balasan ke CS",
  "ticket_number": null,
  "is_closing": false
}`;

  if (!nvidiaApiKey) {
    await syncRemoteConfig();
  }

  if (!nvidiaApiKey) {
    console.warn('⚠️ [AI] NVIDIA_NIM_API_KEY belum tersedia di server maupun lokal.');
    return {
      action: 'reply',
      text: defaultSafeReply,
      is_closing: false,
      ticket_number: null,
    };
  }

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
          { role: 'system', content: prompt },
          {
            role: 'user',
            content: `Pesan/pertanyaan dari CS ICONNET kepada kita:\n"""\n${incomingMessage.trim()}\n"""\n\nTugasmu: Jawab pertanyaan CS di atas sebagai KONSUMEN / PELANGGAN ${ticket.name} (sapa CS dengan "${csSalutation}"). Berikan jawaban data kendala (${statusIndikatorText}), kontak (${contactInfo}), dan foto modem (${photoInfo}). JANGAN menyapa dengan nama akun pelapor sendiri dan JANGAN menjiplak salam/kata CS. Kembalikan format JSON saja.`,
          },
        ],
        temperature: 0.1,
        max_tokens: 300,
        chat_template_kwargs: { enable_thinking: false },
      }),
    });

    const data = await res.json();
    const rawContent = data.choices?.[0]?.message?.content || '';
    const cleaned = rawContent.replace(/```json/gi, '').replace(/```/g, '').trim();

    let parsed;
    try {
      parsed = JSON.parse(cleaned);
      if (!parsed.action) parsed.action = 'reply';
    } catch {
      parsed = { action: 'reply', text: cleaned, is_closing: false, ticket_number: null };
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
        parsed.text = defaultSafeReply;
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
      }

      // 3. Rapikan spasi dan sapaan berulang ("Kak Kak")
      parsed.text = parsed.text.replace(/\bKak\s+Kak\b/gi, 'Kak').replace(/\s{2,}/g, ' ').trim();
    } else {
      parsed.text = defaultSafeReply;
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

// Pastikan User Terautentikasi di Supabase
async function ensureAuthenticated() {
  if (serviceRoleKey) {
    console.log('[AUTH] Menggunakan SUPABASE_SERVICE_ROLE_KEY.');
    await syncRemoteConfig();
    return;
  }

  const sessionFile = path.resolve(__dirname, '.session.json');

  const writeSessionSafe = (sess, email) => {
    const tmpFile = `${sessionFile}.${process.pid}.tmp`;
    fs.writeFileSync(
      tmpFile,
      JSON.stringify(
        {
          access_token: sess.access_token,
          refresh_token: sess.refresh_token,
          user: email,
        },
        null,
        2
      )
    );
    fs.renameSync(tmpFile, sessionFile);
  };

  if (fs.existsSync(sessionFile)) {
    try {
      let sessionData = JSON.parse(fs.readFileSync(sessionFile, 'utf-8'));
      if (sessionData?.refresh_token) {
        for (let attempt = 1; attempt <= 5; attempt++) {
          sessionData = JSON.parse(fs.readFileSync(sessionFile, 'utf-8'));
          const { data, error } = await supabase.auth.setSession({
            access_token: sessionData.access_token,
            refresh_token: sessionData.refresh_token,
          });
          if (!error && data?.user) {
            myUserEmail = data.user.email;
            console.log(`[AUTH] Sesi tersimpan aktif untuk: ${data.user.email}`);
            await syncRemoteConfig();
            return;
          }

          // Coba refreshToken eksplisit jika access_token kadaluarsa setelah device mati lama
          const { data: refData, error: refErr } = await supabase.auth.refreshSession({
            refresh_token: sessionData.refresh_token,
          });
          if (!refErr && refData?.user && refData?.session) {
            myUserEmail = refData.user.email;
            writeSessionSafe(refData.session, refData.user.email);
            console.log(`[AUTH] Sesi diperbarui otomatis setelah restart untuk: ${refData.user.email}`);
            await syncRemoteConfig();
            return;
          }

          // Jika window bot lain baru saja memperbarui .session.json pada detik yang sama, pakai token baru tersebut
          try {
            await new Promise((r) => setTimeout(r, 400));
            const latestData = JSON.parse(fs.readFileSync(sessionFile, 'utf-8'));
            if (latestData?.refresh_token && latestData.refresh_token !== sessionData.refresh_token) {
              const { data: syncData, error: syncErr } = await supabase.auth.setSession({
                access_token: latestData.access_token,
                refresh_token: latestData.refresh_token,
              });
              if (!syncErr && syncData?.user) {
                myUserEmail = syncData.user.email;
                console.log(`[AUTH] Sesi tersinkron dari jendela bot aktif: ${syncData.user.email}`);
                await syncRemoteConfig();
                return;
              }
            }
          } catch { }

          const errMsg = (refErr?.message || error?.message || '').toLowerCase();
          const isTransientNetwork =
            errMsg.includes('fetch') ||
            errMsg.includes('network') ||
            errMsg.includes('timeout') ||
            errMsg.includes('econn') ||
            errMsg.includes('enotfound');

          if (isTransientNetwork && attempt < 5) {
            console.log(`[AUTH] Menunggu koneksi internet pulih (percobaan ${attempt}/5)...`);
            await new Promise((r) => setTimeout(r, 3000));
            continue;
          }

          console.log(`[AUTH] Sesi tersimpan sudah kedaluwarsa (${refErr?.message || error?.message}). Memerlukan login ulang...`);
          try {
            fs.unlinkSync(sessionFile);
          } catch { }
          break;
        }
      }
    } catch { }
  }

  console.log('\n======================================================');
  console.log('  SETUP PERANGKAT BARU: LOGIN SISTEM PIKET');
  console.log('======================================================');
  console.log('Konfigurasi .env & Kunci AI akan otomatis diunduh dari server.');
  console.log('Masukkan akun login Absensi Piket Anda (cukup 1 kali):');

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

  const email = await ask('Email: ');
  const password = await ask('Password: ');
  rl.close();

  const { data, error } = await supabase.auth.signInWithPassword({
    email: email.trim(),
    password: password.trim(),
  });

  if (error || !data?.session) {
    console.error('❌ Gagal login Supabase:', error?.message || 'Kredensial tidak valid');
    process.exit(1);
  }

  myUserEmail = data.user.email;
  fs.writeFileSync(
    sessionFile,
    JSON.stringify(
      {
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
        user: data.user.email,
      },
      null,
      2
    )
  );

  console.log(`✓ Berhasil login sebagai: ${data.user.email}\n`);
  await syncRemoteConfig();
}

// Luncurkan Browser Chrome (tahan terhadap sisa lockfile akibat laptop mati mendadak)
async function launchChrome(headless = true) {
  const profileDir = getProfileDir();
  const launchOpts = {
    executablePath: chromePath,
    userDataDir: profileDir,
    headless: headless,
    defaultViewport: { width: 1280, height: 800 },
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
    await page.evaluate(() => {
      const scrollContainers = [
        document.querySelector('div[role="grid"]'),
        document.querySelector('div[role="main"] div[style*="overflow"]'),
        ...Array.from(document.querySelectorAll('div')).filter(
          (d) => d.scrollHeight > d.clientHeight && d.clientHeight > 150
        ),
      ];
      for (const c of scrollContainers) {
        if (c) c.scrollTop = c.scrollHeight;
      }
    });
  } catch { }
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

// Eksekusi Kirim Tiket Baru ke Instagram (tiket sudah diklaim atomik sebelumnya!)
async function dispatchTicket(ticket) {
  console.log(`\n🚀 [KIRIM TIKET] Memulai pengiriman: "${ticket.name}" (ID: ${ticket.customer_id}) via ${getRunnerLabel()}...`);
  const messageText = buildFirstMessage(ticket);
  let openingSent = false;

  try {
    const page = await getDirectThreadPage();

    await scrollChatToBottom(page);
    await new Promise((r) => setTimeout(r, 1000));

    console.log('   Mengetik teks keluhan tiket baru...');
    await sendMessageToDirectThread(page, messageText);
    openingSent = true;
    console.log('   ✓ Teks pesan terkirim.');

    // Upload foto keluhan jika ada
    const { data: images } = await supabase
      .from('ticket_images')
      .select('*')
      .eq('ticket_id', ticket.id);

    if (images && images.length > 0) {
      console.log(`   Mengunggah ${images.length} foto lampiran...`);
      const tempPaths = [];
      try {
        for (let i = 0; i < images.length; i++) {
          const img = images[i];
          const { data: fileData, error: downloadError } = await supabase.storage
            .from('ticket-images')
            .download(img.storage_path);

          if (!downloadError && fileData) {
            const ext = img.storage_path.endsWith('.png') ? '.png' : '.jpg';
            const tempPath = path.resolve(__dirname, `temp_${Date.now()}_${i}${ext}`);
            const buffer = Buffer.from(await fileData.arrayBuffer());
            fs.writeFileSync(tempPath, buffer);
            tempPaths.push(tempPath);
          }
        }

        if (tempPaths.length > 0) {
          const fileInput = await page.$('input[type="file"]');
          if (fileInput) {
            await fileInput.uploadFile(...tempPaths);
            await new Promise((r) => setTimeout(r, 2500));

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
            await new Promise((r) => setTimeout(r, 4000));
            console.log('   ✓ Foto berhasil dilampirkan.');
          }
        }
      } catch (err) {
        console.warn('   ⚠️ Gagal upload foto otomatis:', err.message);
      } finally {
        for (const p of tempPaths) {
          try {
            fs.unlinkSync(p);
          } catch { }
        }
      }
    }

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

    await supabase.from('tickets').update(updatePayload).eq('id', ticket.id);
    await broadcastTicketEvent('update', ticket.id);

    await supabase.from('ticket_messages').insert({
      ticket_id: ticket.id,
      direction: 'out',
      sender: 'admin',
      body: messageText,
    });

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
        await supabase.from('tickets').update(releasePayload).eq('id', ticket.id);
        await broadcastTicketEvent('update', ticket.id);
        console.log(`↩️ [ROLLBACK] Tiket "${ticket.name}" dikembalikan ke antrean karena gagal kirim.`);
      } catch { }
    }
  }
}

// Kirim pesan manual yang diketik admin di Web Dashboard ke DM Instagram
async function sendPendingOutboundMessages(page, activeTicket) {
  try {
    const { data: pendingMsgs } = await supabase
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
        const { data: claimed, error: claimErr } = await supabase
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

        await supabase
          .from('ticket_messages')
          .update({ ig_mid: `sent_${msg.id}` })
          .eq('id', msg.id);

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
      if (/^\d+$/.test(s)) return true;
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
        const bg = window.getComputedStyle(c).backgroundColor;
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

      let hasAvatarNearLeft = false;
      let rowAncestor = el;
      for (let i = 0; i < 8 && rowAncestor && rowAncestor !== document.body; i++) {
        if (rowAncestor.querySelector && rowAncestor.querySelector('img[alt*="iconnet" i], img[alt*="profile" i], img[src*="cdninstagram"]')) {
          hasAvatarNearLeft = true;
          break;
        }
        rowAncestor = rowAncestor.parentElement;
      }
      if (hasAvatarNearLeft) return 'in';

      const textLen = (el.innerText || '').trim().length;

      const selfStyle = window.getComputedStyle(el);
      const parentStyle = el.parentElement ? window.getComputedStyle(el.parentElement) : null;
      const isCenteredText = selfStyle.textAlign === 'center' || parentStyle?.textAlign === 'center';
      if (!isNeutralBubble && isCenteredText && textLen < 70) {
        return 'ignore';
      }

      if (chatBounds && chatBounds.width > 0) {
        const r = el.getBoundingClientRect();
        const chatLeft = chatBounds.left;
        const chatRight = chatBounds.left + chatBounds.width;
        const distFromLeft = r.left - chatLeft;
        const distFromRight = chatRight - r.right;

        const chatMid = chatLeft + (chatBounds.width / 2);
        const bubbleCenter = (r.left + r.right) / 2;
        if (!isNeutralBubble && textLen < 70 && Math.abs(bubbleCenter - chatMid) < 35 && distFromLeft > 80 && distFromRight > 80) {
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
        const style = window.getComputedStyle(cp);
        const jc = style.justifyContent;
        const as = style.alignSelf;
        if (jc === 'flex-end' || jc === 'end' || as === 'flex-end') {
          isFlexEnd = true;
        }
        if (jc === 'flex-start' || jc === 'start' || as === 'flex-start') {
          isFlexStart = true;
        }
        cp = cp.parentElement;
      }
      if (isFlexEnd && !isFlexStart) return 'out';

      return 'in';
    }

    const allNodes = Array.from(document.querySelectorAll('div[dir="auto"], span[dir="auto"]'));
    const acceptedSet = new Set();
    const leafNodes = [];
    for (const n of allNodes) {
      if (isInsideIgnoredContainer(n)) continue;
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
        const fullLen = (n.innerText || '').replace(/\s+/g, ' ').trim().length;
        const nestedLen = nestedDirNodes.reduce(
          (sum, child) => sum + (child.innerText || '').replace(/\s+/g, ' ').trim().length,
          0
        );
        // Hanya ambil node induk bila punya teks signifikan di luar child [dir="auto"] (misal link/nomor HP inline)
        if (fullLen - nestedLen < 12) {
          continue;
        }
      }

      acceptedSet.add(n);
      leafNodes.push(n);
    }

    const items = [];
    for (const n of leafNodes) {
      const text = n.innerText?.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const lower = text.toLowerCase();
      if (ignored.has(text) || ignored.has(lower)) continue;
      if (isTimestampOrMeta(text)) continue;

      const direction = detectDirection(n);
      if (direction === 'ignore') continue;
      items.push({ text, direction });
    }

    return items;
  });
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
        text.includes('izin melaporkan'));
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

  if (openingMsgIndex === -1 && activeTicket.customer_id) {
    const minSearchIdx = otherTicketBarrierIdx >= 0 ? otherTicketBarrierIdx + 1 : 0;
    for (let i = minSearchIdx; i < messages.length; i++) {
      if (messages[i].text.includes(activeTicket.customer_id)) {
        openingMsgIndex = i;
        break;
      }
    }
  }

  const { data: ticketDbMsgs } = await supabase
    .from('ticket_messages')
    .select('direction, body')
    .eq('ticket_id', activeTicket.id)
    .order('created_at', { ascending: true });

  const outBodies = new Set(
    (ticketDbMsgs || [])
      .filter((m) => m.direction === 'out')
      .map((o) => (o.body || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
  );

  let startIndex = openingMsgIndex + 1;

  // Fallback jika pesan pembuka ter-unmount oleh virtual scroller Instagram (misal saat chat sangat panjang)
  if (openingMsgIndex === -1) {
    const minIdx = otherTicketBarrierIdx >= 0 ? otherTicketBarrierIdx + 1 : 0;
    const knownAnchors = (ticketDbMsgs || [])
      .map((m) => ({
        direction: m.direction,
        norm: (m.body || '').replace(/\s+/g, ' ').trim().toLowerCase(),
      }))
      .filter((a) => a.norm.length >= 25);

    const isKnownMatch = (msgItem) => {
      const msgNorm = (msgItem.text || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (msgNorm.length < 25) return null;
      return (
        knownAnchors.find(
          (a) =>
            a.direction === msgItem.direction &&
            (msgNorm === a.norm ||
              msgNorm.includes(a.norm.slice(0, 45)) ||
              a.norm.includes(msgNorm.slice(0, 45)))
        ) || null
      );
    };

    // Cari dari pesan paling bawah agar tidak salah mengaitkan bubble milik tiket sebelumnya
    let anchorIdx = -1;
    let anchorDir = null;
    for (let i = messages.length - 1; i >= minIdx; i--) {
      const m = isKnownMatch(messages[i]);
      if (m) {
        anchorIdx = i;
        anchorDir = m.direction;
        // Mundur selama masih berada di rangkaian bubble tiket ini yang ter-render di DOM
        for (let j = i - 1; j >= minIdx; j--) {
          const prevMatch = isKnownMatch(messages[j]);
          if (prevMatch) {
            anchorIdx = j;
            anchorDir = prevMatch.direction;
          } else {
            break;
          }
        }
        break;
      }
    }

    if (anchorIdx !== -1) {
      openingMsgIndex = anchorIdx;
      startIndex = anchorDir === 'out' ? anchorIdx + 1 : anchorIdx;
    } else if (activeTicket.started_at && !options.requireOpeningIndex) {
      openingMsgIndex = minIdx;
      startIndex = minIdx;
    } else {
      return { csBubbles: [], openingMsgIndex: -1 };
    }
  } else if (
    openingMsgIndex === 0 &&
    (!activeTicket.customer_id || !messages[0]?.text.includes(activeTicket.customer_id))
  ) {
    startIndex = 0;
  }

  const csBubbles = [];

  for (let i = startIndex; i < messages.length; i++) {
    const item = messages[i];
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
      if (options.syncManualOut !== false && !outBodies.has(normM)) {
        console.log(`\n💬 [SYNC IG MANUAL] Pesan manual admin dari Instagram terdeteksi: "${m}"`);
        await supabase.from('ticket_messages').insert({
          ticket_id: activeTicket.id,
          direction: 'out',
          sender: 'admin',
          body: m,
          ig_mid: `from_ig_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        });
        outBodies.add(normM);
      }
      continue;
    }

    if (outBodies.has(normM)) continue;
    const isCsConfirmationBubble =
      lowerPre.includes('berikut data yang dikirimkan') ||
      lowerPre.includes('apakah saat ini') ||
      lowerPre.includes('menyetujui perubahan');
    if (
      !isCsConfirmationBubble &&
      ((m.includes('ID Pelanggan') && (m.includes('Keluhan:') || m.includes('Nama Pelanggan:'))) ||
        m.includes('Selamat Pagi/Siang Kak, izin melaporkan'))
    ) {
      continue;
    }
    if (!isCsConfirmationBubble && activeTicket.pln_id && m.includes(activeTicket.pln_id) && m.includes('ID PLN')) continue;
    if (!isCsConfirmationBubble && activeTicket.name && m.includes(activeTicket.name) && (m.includes('Keluhan:') || m.includes('Alamat:'))) continue;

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
    }
  }

  return { csBubbles, openingMsgIndex };
}

async function syncIncomingCsBubblesToDb(ticketId, csBubbles) {
  if (!ticketId || !csBubbles || csBubbles.length === 0) return;
  const { data: existingInMsgs } = await supabase
    .from('ticket_messages')
    .select('body')
    .eq('ticket_id', ticketId)
    .eq('direction', 'in');

  const existingNormSet = new Set(
    (existingInMsgs || []).map((r) => (r.body || '').replace(/\s+/g, ' ').trim())
  );

  for (const bubble of csBubbles) {
    const norm = (bubble || '').replace(/\s+/g, ' ').trim();
    if (!norm || existingNormSet.has(norm)) continue;

    await supabase.from('ticket_messages').insert({
      ticket_id: ticketId,
      direction: 'in',
      sender: 'iconnet',
      body: bubble,
    });
    existingNormSet.add(norm);
  }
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
    const { data: existingDbMsgs } = await supabase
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
        const { data: ticketNow } = await supabase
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
      const rawMsgs = await scrapeRawThreadMessages(page);

      // 0. Sinkronkan SELURUH pesan CS dari tiket ini ke database (agar tidak ada chat CS yang terlewat di Web!)
      const { csBubbles: allTicketCsBubbles } = await extractTicketCsBubbles(rawMsgs, ticketObj, {
        syncManualOut: true,
        requireOpeningIndex: true,
      });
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
          await supabase.from('ticket_messages').insert({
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
    const { data: waitSetting } = await supabase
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

  const { data: msgs } = await supabase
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
    await supabase.from('ticket_messages').insert({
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

    // 0. Cek dan kirim balasan manual dari Web Dashboard jika ada yang berstatus pending
    await sendPendingOutboundMessages(page, activeTicket);

    const messages = await scrapeRawThreadMessages(page);
    if (!messages || messages.length === 0) return;

    const { csBubbles } = await extractTicketCsBubbles(messages, activeTicket, {
      syncManualOut: true,
      requireOpeningIndex: false,
    });

    if (csBubbles.length === 0) return;

    // Cetak log HANYA jika ada pesan CS yang benar-benar baru masuk (anti-spam)
    const currentSig = `${activeTicket.id}::${csBubbles.length}::${csBubbles[csBubbles.length - 1]}`;
    if (currentSig !== lastReportedChatSig) {
      lastReportedChatSig = currentSig;
      logEvent(`\n📬 [PESAN CS MASUK] (${csBubbles.length} pesan): "${csBubbles[csBubbles.length - 1].slice(0, 80)}"`);
    }

    // 1. Simpan bubble pesan CS baru ke tabel ticket_messages agar admin melihat isi chat CS di Web
    await syncIncomingCsBubblesToDb(activeTicket.id, csBubbles);

    // 2. DETEKSI OUTPUT TIKET SECARA UNIVERSAL (Nomor Tiket / Restart Sistem / Gangguan Massal / Tagihan)
    const combinedCsText = csBubbles.join('\n');
    const directOutcome = extractTicketOutcome(combinedCsText);

    if (directOutcome && directOutcome.value !== activeTicket.ticket_number) {
      console.log(`\n🎉 [OUTPUT TERDETEKSI] "${directOutcome.value}" (Tipe: ${directOutcome.type})`);
      await supabase
        .from('tickets')
        .update({ ticket_number: directOutcome.value, updated_at: new Date().toISOString() })
        .eq('id', activeTicket.id);
      activeTicket.ticket_number = directOutcome.value;
    }

    // 2.1 JIKA TIKET INI MENDAPATKAN NOMOR TIKET RESMI CS ATAU RESOLUSI
    const isActualTicketFound =
      (directOutcome && directOutcome.type === 'ticket') ||
      (activeTicket.ticket_number && /^[A-Z0-9]{8}$/.test(activeTicket.ticket_number));
    const confirmedNumber = directOutcome?.value || activeTicket.ticket_number;

    if (isActualTicketFound && confirmedNumber) {
      console.log(`\n🎉 [TIKET RESMI DIDAPATKAN] Tiket "${activeTicket.name}" mendapatkan nomor tiket resmi: ${confirmedNumber}`);

      // Cek apakah kita BENAR-BENAR sudah pernah mengirimkan salam penutup akhir (JANGAN cocokkan "terima kasih" dari jawaban tengah!)
      const { data: outMsgs } = await supabase
        .from('ticket_messages')
        .select('body, ig_mid, created_at')
        .eq('ticket_id', activeTicket.id)
        .eq('direction', 'out')
        .order('created_at', { ascending: true });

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
            await supabase.from('ticket_messages').insert({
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
      await supabase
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

      if (!multiBotSchemaReady) {
        await supabase
          .from('ticketing_settings')
          .delete()
          .eq('key', 'pending_ai_reply');
      }

      console.log(`✅ [TIKET SELESAI] Tiket "${activeTicket.name}" resmi ticket_issued dengan nomor ${confirmedNumber}. Sesi CS tuntas tertutup!\n`);
      return;
    }

    // 2.2 JIKA LAYANAN TERISOLIR (BELUM BAYAR) ATAU GANGGUAN MASSAL TERDETEKSI
    const isSpecialResolution =
      directOutcome && (directOutcome.type === 'billing' || directOutcome.type === 'mass_outage');

    if (isSpecialResolution) {
      console.log(`\n📌 [RESOLUSI NON-TIKET] Terdeteksi status khusus: "${directOutcome.value}"`);

      // Cek apakah kita BENAR-BENAR sudah mengirim ucapan penutup resolusi (JANGAN cocokkan "terima kasih" biasa!)
      const { data: outMsgs } = await supabase
        .from('ticket_messages')
        .select('body, ig_mid')
        .eq('ticket_id', activeTicket.id)
        .eq('direction', 'out');

      const hasSentAck = (outMsgs || []).some(
        (m) =>
          (m.ig_mid || '').startsWith('closing_') ||
          (m.body || '').toLowerCase().includes('sudah cukup') ||
          (m.body || '').toLowerCase().includes('akan kami koordinasikan ke pelanggan') ||
          (m.body || '').toLowerCase().includes('akan kami informasikan ke pelanggan') ||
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
        }

        console.log(`💬 [KIRIM BALASAN RESOLUSI] Mengirim balasan ke CS: "${replyMsg}"`);
        try {
          await sendMessageToDirectThread(page, replyMsg);
          await supabase.from('ticket_messages').insert({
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
      await supabase
        .from('tickets')
        .update({
          status: 'closed',
          ticket_number: directOutcome.value,
          ...(multiBotSchemaReady ? { pending_ai_reply: null } : {}),
          updated_at: now,
        })
        .eq('id', activeTicket.id);
      await broadcastTicketEvent('update', activeTicket.id);

      if (!multiBotSchemaReady) {
        await supabase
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
      const isActualTicket = resolvedNumber && /^[A-Z0-9]{8}$/.test(resolvedNumber);
      const finalStatus = isActualTicket ? 'ticket_issued' : 'closed';
      const finalOutcome = resolvedNumber || 'Sesi Diakhiri CS (Selesai)';

      await supabase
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

      if (!multiBotSchemaReady) {
        await supabase
          .from('ticketing_settings')
          .delete()
          .eq('key', 'pending_ai_reply');
      }

      console.log(`✅ [TIKET SELESAI] Tiket "${activeTicket.name}" resmi ${finalStatus} dengan output: "${finalOutcome}". Antrean baru dapat berjalan!\n`);
      return;
    }

    // 4. BALASAN AI / ESCALATION UNTUK PERTANYAAN CS (JIKA CHAT BELUM BERAKHIR)
    const recentCsBubbles = csBubbles.slice(-4);
    const lastCsMessage = recentCsBubbles.join('\n');
    const latestCsBubble = csBubbles[csBubbles.length - 1] || '';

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

    if (
      lastCsMessage &&
      lastCsMessage !== lastAnsweredMessage &&
      ['in_conversation', 'needs_admin'].includes(activeTicket.status) &&
      activeTicket.mode === 'ai' &&
      (activeTicket.ai_turns || 0) < 12
    ) {
      console.log(`\n💬 [PESAN CS MASUK] "${lastCsMessage.slice(0, 90)}..."`);
      console.log(`🤖 [AI MEMPROSES JAWABAN] Memanggil Nemotron AI...`);

      const aiReply = await generateAIReply(activeTicket, lastCsMessage);

      if (aiReply && aiReply.text) {
        console.log(`   Draf Balasan AI: "${aiReply.text}"`);

        // Periksa apakah Mode Monitoring Aktif
        const { data: monSetting } = await supabase
          .from('ticketing_settings')
          .select('value')
          .eq('key', 'ai_monitoring_enabled')
          .maybeSingle();

        const isMonitoring = monSetting ? Boolean(monSetting.value) : false;

        // Hanya anggap sebagai balasan penutup jika SUDAH ADA nomor tiket atau resolusi valid
        const hasKnownOutcome = Boolean(aiReply.ticket_number) || Boolean(activeTicket.ticket_number);
        const isClosingReply = hasKnownOutcome && Boolean(aiReply.is_closing);

        if (isMonitoring && !isClosingReply) {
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
            const { error: draftErr } = await supabase
              .from('tickets')
              .update({
                status: 'needs_admin',
                pending_ai_reply: draftPayload,
                updated_at: nowIso,
              })
              .eq('id', activeTicket.id);

            if (draftErr) {
              // Fallback jika kolom pending_ai_reply belum dimigrasi
              await supabase.from('ticketing_settings').upsert({
                key: 'pending_ai_reply',
                value: draftPayload,
                updated_at: nowIso,
              });
              await supabase
                .from('tickets')
                .update({ status: 'needs_admin', updated_at: nowIso })
                .eq('id', activeTicket.id);
            }
          } else {
            await supabase.from('ticketing_settings').upsert({
              key: 'pending_ai_reply',
              value: draftPayload,
              updated_at: nowIso,
            });
            await supabase
              .from('tickets')
              .update({ status: 'needs_admin', updated_at: nowIso })
              .eq('id', activeTicket.id);
          }

          activeTicket.status = 'needs_admin';
          lastAnsweredMessage = lastCsMessage;
        } else {
          // Mode AI Auto: Ketikkan balasan langsung ke Instagram DM
          console.log(`   Mengetikkan balasan ke DM Instagram...`);
          await sendMessageToDirectThread(page, aiReply.text);

          // Rekam ke ticket_messages dan update ai_turns
          await supabase.from('ticket_messages').insert({
            ticket_id: activeTicket.id,
            direction: 'out',
            sender: 'ai',
            body: aiReply.text,
          });

          await supabase
            .from('tickets')
            .update({
              ai_turns: (activeTicket.ai_turns || 0) + 1,
              updated_at: new Date().toISOString(),
            })
            .eq('id', activeTicket.id);

          lastAnsweredMessage = lastCsMessage;
          console.log(`✅ [AI TERKIRIM] Berhasil membalas ke CS ICONNET: "${aiReply.text}"\n`);

          // Cek apakah percakapan mencapai akhir sesi (closing / nomor tiket keluar / kesimpulan hasil)
          const fallbackOutcome = extractTicketOutcome(lastCsMessage);
          const detectedOutcome =
            aiReply.ticket_number || (fallbackOutcome ? fallbackOutcome.value : null);

          // KUNCI PENGAMAN: Sesi HANYA boleh ditutup jika SUDAH ADA nomor tiket resmi atau output resolusi!
          const hasFinalOutcome = Boolean(detectedOutcome) || Boolean(activeTicket.ticket_number);
          const isClosing = hasFinalOutcome && (aiReply.is_closing || Boolean(detectedOutcome));

          if (detectedOutcome && detectedOutcome !== activeTicket.ticket_number) {
            console.log(`🎉 [OUTPUT / KESIMPULAN TIKET] Terdeteksi Output: "${detectedOutcome}"!`);
            await supabase
              .from('tickets')
              .update({ ticket_number: detectedOutcome })
              .eq('id', activeTicket.id);
          }

          if (isClosing) {
            console.log(`🏁 [SESI PENUTUPAN] AI telah menyampaikan salam penutup / merangkum resolusi sesi chat.`);
            await waitForCsSessionClose(page, aiReply.text, activeTicket);

            const finalNow = new Date().toISOString();
            const isActualTicket = detectedOutcome && /^[A-Z0-9]{8}$/.test(detectedOutcome);
            const finalStatus = isActualTicket ? 'ticket_issued' : 'closed';

            await supabase
              .from('tickets')
              .update({
                status: finalStatus,
                ticket_issued_at: isActualTicket ? finalNow : null,
                updated_at: finalNow,
                ticket_number: detectedOutcome || activeTicket.ticket_number,
                ...(multiBotSchemaReady ? { pending_ai_reply: null } : {}),
              })
              .eq('id', activeTicket.id);

            if (!multiBotSchemaReady) {
              await supabase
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

// Verifikasi & Refresh Sesi Supabase Berkala (aman untuk multi-window yang berbagi .session.json)
async function checkAndRefreshSession() {
  if (serviceRoleKey) return true;

  try {
    const { data: { session } } = await supabase.auth.getSession();
    if (session && session.expires_at) {
      const nowSec = Math.floor(Date.now() / 1000);
      // Jika token masih berlaku lebih dari 60 detik, sesi aman
      if (session.expires_at - nowSec > 60) {
        return true;
      }
    }

    const sessionFile = path.resolve(__dirname, '.session.json');
    if (!fs.existsSync(sessionFile)) return false;

    const fileData = JSON.parse(fs.readFileSync(sessionFile, 'utf-8'));
    if (!fileData?.refresh_token) return false;

    // Jika window bot lain sudah me-refresh token terlebih dahulu, cukup muat ulang dari .session.json
    if (fileData.access_token && (!session || fileData.access_token !== session.access_token)) {
      const { data: synced, error: syncErr } = await supabase.auth.setSession({
        access_token: fileData.access_token,
        refresh_token: fileData.refresh_token,
      });
      const nowSec = Math.floor(Date.now() / 1000);
      if (!syncErr && synced?.session?.expires_at && synced.session.expires_at - nowSec > 60) {
        return true;
      }
    }

    const { data, error } = await supabase.auth.refreshSession({
      refresh_token: fileData.refresh_token,
    });

    if (error || !data?.session) {
      // Cek lagi apakah jendela lain baru saja menulis token baru saat kita memanggil refreshSession
      try {
        const latestData = JSON.parse(fs.readFileSync(sessionFile, 'utf-8'));
        if (latestData?.refresh_token && latestData.refresh_token !== fileData.refresh_token) {
          const { data: retrySynced, error: retryErr } = await supabase.auth.setSession({
            access_token: latestData.access_token,
            refresh_token: latestData.refresh_token,
          });
          if (!retryErr && retrySynced?.session) {
            return true;
          }
        }
      } catch { }
      return false;
    }

    const tmpFile = `${sessionFile}.${process.pid}.tmp`;
    fs.writeFileSync(
      tmpFile,
      JSON.stringify(
        {
          access_token: data.session.access_token,
          refresh_token: data.session.refresh_token,
          user: data.session.user.email,
        },
        null,
        2
      )
    );
    fs.renameSync(tmpFile, sessionFile);
    return true;
  } catch {
    return false;
  }
}

// Cek Bentrok Akun Instagram & Kirim Heartbeat Multi-Bot (1 email petugas boleh jalankan >1 akun IG berbeda)
let lastHeartbeatTime = 0;
let currentActiveTicketId = null;

async function syncWorkerAndCheckConflict(activeTicketId = null) {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    myUserEmail = (session?.user?.email || 'Petugas Piket').trim();
    const nowIso = new Date().toISOString();

    // Update legacy heartbeat untuk kompatibilitas mundur
    try {
      await supabase.from('ticketing_settings').upsert({
        key: 'bot_runner_heartbeat',
        value: {
          online: true,
          user_email: myUserEmail,
          hostname: os.hostname(),
          ig_username: myIgUsername,
          timestamp: nowIso,
        },
        updated_at: nowIso,
      });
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
    const { data: activeOthers, error: checkErr } = await supabase
      .from('bot_workers')
      .select('bot_id, ig_user_id, ig_username, user_email, hostname, last_heartbeat')
      .eq('status', 'online')
      .gte('last_heartbeat', thresholdIso)
      .neq('bot_id', MY_BOT_ID);

    if (checkErr) {
      // Jika tabel bot_workers belum dibuat di Supabase, fallback mulus ke mode single-bot tanpa crash
      if (checkErr.code === '42P01' || (checkErr.message || '').includes('bot_workers')) {
        if (multiBotSchemaReady) {
          multiBotSchemaReady = false;
          logEvent('\nℹ️ [INFO] Tabel bot_workers belum dimigrasi di Supabase. Menjalankan mode kompatibilitas single-bot.');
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
        await supabase.from('bot_workers').upsert({
          bot_id: MY_BOT_ID,
          ig_user_id: myIgUserId,
          ig_username: myIgUsername,
          user_email: myUserEmail,
          hostname: os.hostname(),
          active_ticket_id: null,
          status: 'paused',
          last_heartbeat: nowIso,
        });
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
    await supabase.from('bot_workers').upsert({
      bot_id: MY_BOT_ID,
      ig_user_id: myIgUserId,
      ig_username: myIgUsername,
      user_email: myUserEmail,
      hostname: os.hostname(),
      active_ticket_id: activeTicketId,
      status: 'online',
      last_heartbeat: nowIso,
    });

    return { ok: true };
  } catch {
    return { ok: true };
  }
}

async function setWorkerOffline() {
  try {
    const nowIso = new Date().toISOString();
    if (multiBotSchemaReady) {
      await supabase
        .from('bot_workers')
        .update({
          status: 'offline',
          active_ticket_id: null,
          last_heartbeat: nowIso,
        })
        .eq('bot_id', MY_BOT_ID);
    }
    await supabase.from('ticketing_settings').upsert({
      key: 'bot_runner_heartbeat',
      value: {
        online: false,
        user_email: myUserEmail || 'Petugas Piket',
        hostname: os.hostname(),
        timestamp: nowIso,
      },
      updated_at: nowIso,
    });
  } catch { }
}

// Pasang listener realtime agar respon manual admin dari Web langsung terkirim seketika
// KHUSUS untuk tiket milik bot/akun IG ini saja!
function setupRealtimeOutboundListener() {
  try {
    supabase
      .channel(`bot-runner-outbound-${MY_BOT_ID}`)
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'ticket_messages',
          filter: 'direction=eq.out',
        },
        async (payload) => {
          const msg = payload.new;
          if (msg && msg.sender === 'admin' && typeof msg.ig_mid === 'string' && msg.ig_mid.startsWith('pending')) {
            if (currentlySendingMsgIds.has(msg.id)) return;
            currentlySendingMsgIds.add(msg.id);

            try {
              // Pastikan tiket ini memang milik akun IG bot ini (anti-salah kirim antar laptop!)
              if (multiBotSchemaReady && myIgUserId && msg.ticket_id) {
                const { data: ticketRow } = await supabase
                  .from('tickets')
                  .select('id, runner_ig_id')
                  .eq('id', msg.ticket_id)
                  .maybeSingle();

                if (ticketRow && ticketRow.runner_ig_id && ticketRow.runner_ig_id !== myIgUserId) {
                  return; // Tiket ini milik bot/akun IG lain, abaikan!
                }
              }

              // Jangan kirim jika bot sedang dijeda akibat bentrok akun
              if (lastConflictLog) return;

              // Klaim secara atomik di database: hanya proses jika ig_mid masih 'pending%'
              const { data: claimed, error: claimErr } = await supabase
                .from('ticket_messages')
                .update({ ig_mid: `sending_${msg.id}` })
                .eq('id', msg.id)
                .like('ig_mid', 'pending%')
                .select('id');

              if (claimErr || !claimed || claimed.length === 0) {
                return; // Sudah diklaim oleh polling loop
              }

              const page = await getDirectThreadPage();
              if (page) {
                console.log(`\n⚡ [REALTIME WEB -> IG] Mengirim pesan manual admin: "${msg.body}"`);
                await sendMessageToDirectThread(page, msg.body);

                await supabase
                  .from('ticket_messages')
                  .update({ ig_mid: `sent_${msg.id}` })
                  .eq('id', msg.id);

                console.log(`   ✓ Pesan admin berhasil diketikkan ke Instagram DM secara instan.`);
              }
            } catch (e) {
              console.warn('⚠️ Realtime outbound tertunda, akan dikirim pada siklus periksa berikutnya:', e.message);
            } finally {
              currentlySendingMsgIds.delete(msg.id);
            }
          }
        }
      )
      .subscribe();
  } catch (err) {
    console.warn('⚠️ Gagal memasang realtime outbound listener:', err.message);
  }
}

// Cari tiket aktif milik akun IG bot ini
async function findMyActiveTicket() {
  if (!multiBotSchemaReady || !myIgUserId) {
    const { data } = await supabase
      .from('tickets')
      .select('*')
      .in('status', ['in_conversation', 'needs_admin'])
      .order('started_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    return data || null;
  }

  // 1. Cari tiket yang sudah terikat dengan akun IG ini (lanjut otomatis walau restart/pindah PC!)
  const { data: ownTicket, error } = await supabase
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
  const { data: unclaimed } = await supabase
    .from('tickets')
    .select('*')
    .in('status', ['in_conversation', 'needs_admin'])
    .is('runner_ig_id', null)
    .order('started_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (unclaimed) {
    // Klaim secara atomik tiket aktif legacy yang belum bertuan
    const { data: claimedLegacy } = await supabase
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
  // Hormati switch "Antrean Otomatis" dari Dashboard Web
  const { data: autoQueueSetting } = await supabase
    .from('ticketing_settings')
    .select('value')
    .eq('key', 'auto_queue_enabled')
    .maybeSingle();

  if (autoQueueSetting && autoQueueSetting.value === false) {
    return null;
  }

  const { data: candidates } = await supabase
    .from('tickets')
    .select('*')
    .eq('status', 'queued')
    .order('queue_order', { ascending: true })
    .order('created_at', { ascending: true })
    .limit(5);

  if (!candidates || candidates.length === 0) return null;

  const nowIso = new Date().toISOString();

  for (const candidate of candidates) {
    if (multiBotSchemaReady && myIgUserId) {
      // KLAIM ATOMIK: hanya 1 bot yang berhasil mengubah status queued + runner_ig_id IS NULL
      const { data: claimed, error: claimErr } = await supabase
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
        return claimed;
      }
      // Jika null berarti sudah diambil bot lain 1 milidetik lalu -> lanjut ke kandidat berikutnya
    } else {
      const { data: claimed } = await supabase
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
      if (claimed) return claimed;
    }
  }

  return null;
}

// Pemeriksaan & Pemicu Otomatis Rekapan Absensi Harian (Backup Cloud Vercel Cron)
let lastRecapCheckTime = 0;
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

    // 2. Baca pengaturan rekapan harian dari ticketing_settings
    const { data: settingRow } = await supabase
      .from('ticketing_settings')
      .select('value')
      .eq('key', 'daily_recap_email_settings')
      .maybeSingle();

    const val = (settingRow?.value && typeof settingRow.value === 'object' ? settingRow.value : {}) || {};
    const dailyIsActive = val.dailyIsActive ?? true;
    if (!dailyIsActive) return;

    // Cek apakah hari ini sudah pernah berhasil dikirim otomatis
    const isAlreadySentToday = Boolean(val.dailyAutoLastSentDate === todayWitaStr);
    if (isAlreadySentToday) return;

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

    // Cek apakah hari ini tanggal merah
    const { data: holidayData } = await supabase
      .from('holidays')
      .select('name')
      .eq('holiday_date', todayWitaStr)
      .maybeSingle();

    if (holidayData) {
      return; // Libur nasional, lewati
    }

    logEvent(`\n[REKAP ABSEN] ⏰ Waktu pengiriman rekapan absen harian (${val.dailySendTime || '18:00'} WITA) tercapai! Memproses pengiriman...`);

    const sess = await supabase.auth.getSession();
    const token = sess?.data?.session?.access_token;
    const endpoint = 'https://www.magang-iconnet.online/api/cron/send-recap';

    const res = await fetch(endpoint, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });

    const result = await res.json().catch(() => null);
    const harianResult = Array.isArray(result?.results)
      ? result.results.find((r) => r.type === 'harian')
      : null;

    if (res.ok && result?.success && (!harianResult || harianResult.success !== false)) {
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

// Pastikan tiket yang sedang berjalan (misal setelah device restart/nyala lagi) benar-benar sudah mengirim pesan pembuka
async function ensureOpeningMessageSent(activeTicket) {
  try {
    const { data: existingOut } = await supabase
      .from('ticket_messages')
      .select('id')
      .eq('ticket_id', activeTicket.id)
      .eq('direction', 'out')
      .limit(1);

    if (existingOut && existingOut.length > 0) {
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
      await supabase.from('ticket_messages').insert({
        ticket_id: activeTicket.id,
        direction: 'out',
        sender: 'admin',
        body: buildFirstMessage(activeTicket),
      });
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
  console.log('   ICONNET AUTO-TICKET BOT RUNNER (MULTI-DEVICE POOL)  ');
  console.log('=======================================================');
  console.log(`[INFO] Bot ID       : ${MY_BOT_ID}`);
  console.log(`[INFO] Slot Profil  : ${SELECTED_PROFILE}`);
  console.log(`[INFO] Hostname     : ${os.hostname()}`);
  console.log(`[INFO] Supabase URL : ${supabaseUrl}`);
  console.log(`[INFO] Profil Chrome: ${profileDir}`);
  console.log(`[INFO] Lokasi Chrome: ${chromePath}`);
  console.log(`[INFO] Aturan Tunggu: WAJIB menunggu salam penutup resmi CS (peringatan >5 menit jika belum ditutup)\n`);

  await ensureAuthenticated();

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
  console.log('[INFO] Bot siap memantau antrean & balasan AI (Mode Multi-Bot Aktif)...\n');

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
        updateStatusLine('⚠️ [SESI EXPIRED] Sesi login Supabase habis. Tutup dan buka kembali bot untuk login!');
        return;
      }

      // Cek sinkronisasi konfigurasi AI berkala (~5 menit sekali)
      if (Date.now() - lastConfigSyncTime > 300000) {
        await syncRemoteConfig();
      }

      // Cek dan picu pengiriman rekapan absensi harian otomatis jika waktu target tiba (~1 menit sekali)
      await checkAndTriggerDailyAttendanceRecap();

      // Cek pembaruan bot otomatis dari GitHub (~15 menit sekali, hanya saat antrean idle)
      if (!currentActiveTicketId && Date.now() - lastUpdateCheckTime > 900000) {
        lastUpdateCheckTime = Date.now();
        try {
          const updateRes = await checkForUpdates(true);
          if (updateRes?.updated) {
            logEvent('\n🚀 [UPDATE] Bot telah diperbarui ke versi terbaru dari GitHub! Memuat ulang bot...');
            await new Promise((r) => setTimeout(r, 2000));
            releaseProfileLock(getProfileDir());
            process.exit(42);
          }
        } catch { }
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

      // Cek bentrok akun (Opsi A: IG + Email) dan perbarui heartbeat berkala (~10 detik atau saat sedang konflik)
      if (Date.now() - lastHeartbeatTime > 10000 || lastConflictLog) {
        lastHeartbeatTime = Date.now();
        const statusRes = await syncWorkerAndCheckConflict(currentActiveTicketId);
        if (!statusRes.ok) {
          return; // Berhenti memproses tiket selama masih bentrok atau belum login IG
        }
      }

      // 1. Cek apakah ada tiket aktif MILIK AKUN IG INI
      const activeTicket = await findMyActiveTicket();

      if (activeTicket) {
        const wasIdle = currentActiveTicketId !== activeTicket.id;
        currentActiveTicketId = activeTicket.id;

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
        currentActiveTicketId = null;
        resumedAnnouncedTicketId = null;
        lastReportedChatSig = '';

        // 2. Tidak ada tiket aktif milik bot ini -> klaim atomik antrean berikutnya
        const claimedTicket = await claimNextQueuedTicket();

        if (claimedTicket) {
          currentActiveTicketId = claimedTicket.id;
          clearStatusLine();
          lastHeartbeatTime = Date.now();
          await syncWorkerAndCheckConflict(claimedTicket.id);
          await dispatchTicket(claimedTicket);
        } else {
          updateStatusLine(`[${getRunnerLabel()}] Standby | Menunggu tiket antrean baru...`);
        }
      }
    } catch (err) {
      console.error('\n⚠️ Error di loop utama:', err.message);
    } finally {
      isChecking = false;
    }
  };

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

startBotLoop().catch((err) => {
  releaseProfileLock(getProfileDir());
  console.error('Fatal bot error:', err);
  process.exit(1);
});
