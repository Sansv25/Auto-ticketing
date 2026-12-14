import fs from 'fs';
import path from 'path';
import { NeonPostgrestClient, fetchWithToken } from '@neon/postgrest-js';
import { createClient } from '@supabase/supabase-js';

export const DEFAULT_SITE_URL = 'https://absen-icnt.madesanjaya255.workers.dev';
export const DEFAULT_NEON_DATA_API_URL =
  'https://ep-weathered-field-binuscti.apirest.c-5.ap-southeast-1.aws.neon.tech/neondb/rest/v1';
export const DEFAULT_SUPABASE_URL = 'https://osaliefiqfydqibwfafl.supabase.co';
export const DEFAULT_SUPABASE_ANON_KEY = 'sb_publishable__9cQZi4_08SGPlkjwxj2Kg_HPOkWMw-';

export function sanitizeSiteUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (
    !trimmed ||
    trimmed.includes('localhost') ||
    trimmed.includes('127.0.0.1') ||
    trimmed.endsWith('.vercel.app') ||
    trimmed.includes('magang-iconnet.online')
  ) {
    return '';
  }
  return trimmed;
}

export function parseJwtPayload(token) {
  try {
    const part = String(token || '').split('.')[1];
    if (!part) return null;
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (base64.length % 4)) % 4;
    const json = Buffer.from(base64 + '='.repeat(padLen), 'base64').toString('utf-8');
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export function isJwtFresh(token, bufferSec = 60) {
  const payload = parseJwtPayload(token);
  if (!payload || typeof payload.exp !== 'number') return false;
  return payload.exp - Math.floor(Date.now() / 1000) > bufferSec;
}

function parseCookieString(cookieStr) {
  const jar = new Map();
  if (!cookieStr) return jar;
  for (const part of String(cookieStr).split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (name && val) jar.set(name, val);
  }
  return jar;
}

function serializeCookieJar(jar) {
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function extractSetCookies(response) {
  if (!response?.headers) return [];
  if (typeof response.headers.getSetCookie === 'function') {
    return response.headers.getSetCookie();
  }
  const single = response.headers.get('set-cookie');
  return single ? [single] : [];
}

function mergeSetCookies(existingCookieStr, response) {
  const jar = parseCookieString(existingCookieStr);
  for (const rawHeader of extractSetCookies(response)) {
    const firstPart = String(rawHeader || '').split(';')[0]?.trim();
    if (!firstPart) continue;
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = firstPart.slice(0, eqIdx).trim();
    const val = firstPart.slice(eqIdx + 1).trim();
    if (!val || val === '""' || val.toLowerCase() === 'deleted') {
      jar.delete(name);
    } else {
      jar.set(name, val);
    }
  }
  return serializeCookieJar(jar);
}

export function writeJsonAtomic(filePath, data) {
  const tmpFile = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmpFile, filePath);
}

export function createBotCloudClients(config) {
  const siteUrl = sanitizeSiteUrl(config.siteUrl) || DEFAULT_SITE_URL;
  const neonAuthUrl = String(config.neonAuthUrl || `${siteUrl}/api/auth`).trim().replace(/\/+$/, '');
  const neonDataApiUrl = String(config.neonDataApiUrl || DEFAULT_NEON_DATA_API_URL).trim().replace(/\/+$/, '');
  const supabaseUrl = String(config.supabaseUrl || DEFAULT_SUPABASE_URL).trim();
  const supabaseAnonKey = String(config.supabaseAnonKey || DEFAULT_SUPABASE_ANON_KEY).trim();
  const sessionFile = path.resolve(config.rootDir, '.session.json');

  let cachedSession = null;
  let inflightRefresh = null;

  function readSessionFileSafe() {
    try {
      if (!fs.existsSync(sessionFile)) return null;
      const parsed = JSON.parse(fs.readFileSync(sessionFile, 'utf-8'));
      if (!parsed || typeof parsed !== 'object') return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function persistSession(nextSess) {
    cachedSession = nextSess;
    try {
      writeJsonAtomic(sessionFile, nextSess);
    } catch { }
  }

  async function fetchNeonTokenWithCookie(cookieStr) {
    if (!cookieStr) return null;
    const res = await fetch(`${neonAuthUrl}/token`, {
      method: 'GET',
      headers: {
        Cookie: cookieStr,
        Origin: siteUrl,
        Accept: 'application/json',
      },
    });
    const updatedCookie = mergeSetCookies(cookieStr, res);
    if (!res.ok) {
      return { ok: false, status: res.status, cookie: updatedCookie };
    }
    const json = await res.json().catch(() => null);
    const token = json?.token || json?.data?.token || null;
    if (!token) {
      return { ok: false, status: res.status, cookie: updatedCookie };
    }
    const payload = parseJwtPayload(token);
    return {
      ok: true,
      token,
      cookie: updatedCookie,
      expires_at: typeof payload?.exp === 'number' ? payload.exp : Math.floor(Date.now() / 1000) + 600,
      email: typeof payload?.email === 'string' ? payload.email : undefined,
    };
  }

  async function signInWithEmailPassword(email, password) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPassword = String(password || '').trim();
    const res = await fetch(`${neonAuthUrl}/sign-in/email`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: siteUrl,
        Accept: 'application/json',
      },
      body: JSON.stringify({
        email: cleanEmail,
        password: cleanPassword,
      }),
    });

    const json = await res.json().catch(() => null);
    if (!res.ok) {
      const code = String(json?.code || '').toLowerCase();
      const msg = String(json?.message || json?.error || '');
      if (code.includes('email_not_verified') || msg.toLowerCase().includes('not verified')) {
        throw new Error('Email akun Anda belum terverifikasi. Silakan login dulu di website untuk verifikasi OTP.');
      }
      if (res.status === 400 || res.status === 401 || code.includes('invalid') || msg.toLowerCase().includes('invalid')) {
        throw new Error('Email atau password tidak valid.');
      }
      throw new Error(msg || `Gagal login Neon Auth (HTTP ${res.status})`);
    }

    const cookieStr = mergeSetCookies('', res);
    if (!cookieStr) {
      throw new Error('Login berhasil namun server tidak mengembalikan cookie sesi Neon Auth.');
    }

    const tokenRes = await fetchNeonTokenWithCookie(cookieStr);
    if (!tokenRes?.ok || !tokenRes.token) {
      throw new Error('Gagal mengambil token akses Neon Data API dari sesi login.');
    }

    const resolvedEmail = json?.user?.email || tokenRes.email || cleanEmail;
    const sessionObj = {
      provider: 'neon',
      site_url: siteUrl,
      cookie: tokenRes.cookie,
      access_token: tokenRes.token,
      expires_at: tokenRes.expires_at,
      user: resolvedEmail,
    };
    persistSession(sessionObj);
    return sessionObj;
  }

  async function refreshSessionToken() {
    if (inflightRefresh) return inflightRefresh;

    inflightRefresh = (async () => {
      try {
        const diskSess = readSessionFileSafe();
        const activeSess = diskSess?.provider === 'neon' ? diskSess : cachedSession;
        if (!activeSess || activeSess.provider !== 'neon') {
          return null;
        }

        if (activeSess.access_token && isJwtFresh(activeSess.access_token, 60)) {
          cachedSession = activeSess;
          return activeSess;
        }

        if (!activeSess.cookie) {
          return null;
        }

        const tokenRes = await fetchNeonTokenWithCookie(activeSess.cookie);
        if (tokenRes?.ok && tokenRes.token) {
          const nextSess = {
            ...activeSess,
            cookie: tokenRes.cookie || activeSess.cookie,
            access_token: tokenRes.token,
            expires_at: tokenRes.expires_at,
            user: activeSess.user || tokenRes.email || '',
          };
          persistSession(nextSess);
          return nextSess;
        }

        // Cek ulang apakah jendela bot lain baru saja memperbarui .session.json
        const latestDisk = readSessionFileSafe();
        if (
          latestDisk?.provider === 'neon' &&
          latestDisk.access_token &&
          latestDisk.access_token !== activeSess.access_token &&
          isJwtFresh(latestDisk.access_token, 30)
        ) {
          cachedSession = latestDisk;
          return latestDisk;
        }

        return null;
      } catch {
        return null;
      } finally {
        inflightRefresh = null;
      }
    })();

    return inflightRefresh;
  }

  async function getAccessToken() {
    if (cachedSession?.access_token && isJwtFresh(cachedSession.access_token, 60)) {
      return cachedSession.access_token;
    }
    const diskSess = readSessionFileSafe();
    if (diskSess?.provider === 'neon' && diskSess.access_token && isJwtFresh(diskSess.access_token, 60)) {
      cachedSession = diskSess;
      return diskSess.access_token;
    }
    const refreshed = await refreshSessionToken();
    return refreshed?.access_token || null;
  }

  async function restoreSession() {
    const diskSess = readSessionFileSafe();
    if (!diskSess) return { ok: false, reason: 'missing' };
    if (diskSess.provider !== 'neon' || !diskSess.cookie) {
      return { ok: false, reason: 'legacy_supabase' };
    }
    cachedSession = diskSess;
    const token = await getAccessToken();
    if (!token) {
      return { ok: false, reason: 'expired' };
    }
    return {
      ok: true,
      session: cachedSession,
      email: cachedSession?.user || parseJwtPayload(token)?.email || '',
    };
  }

  function getCachedUserEmail() {
    return (
      cachedSession?.user ||
      parseJwtPayload(cachedSession?.access_token)?.email ||
      readSessionFileSafe()?.user ||
      ''
    );
  }

  const db = new NeonPostgrestClient({
    dataApiUrl: neonDataApiUrl,
    options: {
      db: { schema: 'public' },
      global: {
        fetch: fetchWithToken(getAccessToken),
      },
    },
  });

  // Supabase Client KHUSUS untuk Broadcast (`tickets-realtime-feed`) & fallback Storage lama
  const supabaseRealtimeAndStorage = createClient(supabaseUrl, supabaseAnonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });

  // Storage wrapper: prioritaskan Neon `public.evidence_files` & `/api/media`, lalu fallback ke Supabase Storage lama
  const neonAwareStorage = {
    from(bucket) {
      const legacyBucket = supabaseRealtimeAndStorage.storage.from(bucket);
      if (bucket !== 'ticket-images' && bucket !== 'evidence') {
        return legacyBucket;
      }

      return {
        ...legacyBucket,
        async download(rawPath) {
          const cleanPath = String(rawPath || '')
            .trim()
            .replace(/\\/g, '/')
            .replace(/^\/+/, '');
          const storedPath =
            bucket === 'ticket-images' && !cleanPath.startsWith('ticket-images/')
              ? `ticket-images/${cleanPath}`
              : cleanPath;

          // 1. Baca langsung dari tabel public.evidence_files di Neon via authenticated Data API
          try {
            const { data: row, error: dbErr } = await db
              .from('evidence_files')
              .select('data_base64, content_type')
              .eq('path', storedPath)
              .maybeSingle();

            if (!dbErr && row?.data_base64) {
              const buf = Buffer.from(row.data_base64, 'base64');
              return {
                data: new Blob([buf], { type: row.content_type || 'image/jpeg' }),
                error: null,
              };
            }
          } catch { }

          // 2. Fallback: ambil lewat endpoint /api/media dengan Bearer JWT
          try {
            const token = await getAccessToken().catch(() => null);
            if (token && siteUrl) {
              const mediaUrl = `${siteUrl}/api/media?p=${encodeURIComponent(cleanPath)}&b=${encodeURIComponent(bucket)}`;
              const res = await fetch(mediaUrl, {
                headers: { Authorization: `Bearer ${token}` },
              });
              if (res.ok) {
                const buf = Buffer.from(await res.arrayBuffer());
                return {
                  data: new Blob([buf], {
                    type: res.headers.get('content-type') || 'image/jpeg',
                  }),
                  error: null,
                };
              }
            }
          } catch { }

          // 3. Fallback terakhir untuk gambar lama yang masih tersimpan di Supabase Storage
          return legacyBucket.download(rawPath);
        },
      };
    },
  };

  return {
    siteUrl,
    neonAuthUrl,
    neonDataApiUrl,
    supabaseUrl,
    db,
    storage: neonAwareStorage,
    realtimeClient: supabaseRealtimeAndStorage,
    signInWithEmailPassword,
    refreshSessionToken,
    getAccessToken,
    restoreSession,
    getCachedUserEmail,
    hasLegacySession: () => {
      const diskSess = readSessionFileSafe();
      return Boolean(diskSess && diskSess.provider !== 'neon');
    },
    clearSessionFile: () => {
      cachedSession = null;
      try {
        if (fs.existsSync(sessionFile)) fs.unlinkSync(sessionFile);
      } catch { }
    },
  };
}
