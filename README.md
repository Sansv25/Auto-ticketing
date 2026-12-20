# 🤖 Bot Runner Otomasi Tiket ICONNET (Instagram DM)

Aplikasi bot lokal untuk petugas piket magang ICONNET Bali & Nusa Tenggara. Bot ini berjalan di laptop petugas piket untuk:
1. Memantau antrean pelaporan tiket dari web Cloudflare/Neon secara otomatis.
2. Mengetikkan data pelanggan dan keluhan ke DM Instagram `@iconnet.here`.
3. Menjawab pertanyaan CS secara cerdas menggunakan AI Gemini / Nemotron.
4. Mengekstrak nomor tiket resmi atau resolusi (terisolir/gangguan massal) dan menutup sesi chat dengan aman.

---

## 💻 Syarat di Komputer/Laptop Petugas
1. **Google Chrome** sudah terpasang.
2. **Tidak perlu instal Node.js secara terpisah** bila menjalankan **`BotPiketICONNET.exe`** (paket portable sudah membawa runtime Node.js di `.node_runtime`, atau launcher akan otomatis mengunduh runtime Node.js LTS portable tanpa perlu hak Administrator).

---

## 🚀 Panduan Penggunaan Singkat

### Langkah 1: Login Akun Instagram (Hanya Sekali di Awal)
1. Klik ganda **`LoginInstagram.exe`** *(alternatif: `1_LOGIN_INSTAGRAM.bat`)*.
2. Masuk ke akun Instagram pelapor tim di jendela browser Chrome yang terbuka.
3. Setelah masuk ke Beranda / DM, **tutup jendela Chrome** tersebut. Sesi login akan tersimpan permanen di laptop Anda.

### Langkah 2: Mulai Shift Piket
1. Klik ganda **`BotPiketICONNET.exe`** *(cukup buka **1 jendela saja** — bisa menyalakan 1 atau beberapa akun IG piket secara bersamaan; alternatif: `2_MULAI_PIKET.bat` yang terpisah per jendela terminal)*.
2. *(Pertama kali saja)*: Masukkan email & password akun web Absensi Piket (`https://absen-icnt.madesanjaya255.workers.dev`) di terminal.
   - Jika biasa login web menggunakan tombol **Google**, buat password akun terlebih dahulu lewat menu **Profil Saya → Keamanan & Password Akun**.
   - **Zero-Manual Config**: Anda tidak perlu memindahkan file `.env` secara manual! Bot otomatis mendownload konfigurasi dan kunci AI dari server Neon.
3. Bot langsung aktif! Di halaman Web Ticketing akan muncul lencana:
   `🟢 Bot Piket Online (Nama Anda)`.
4. Biarkan jendela tetap terbuka selama jam kerja piket Anda.

### Langkah 3: Selesai Piket
Tutup jendela **`BotPiketICONNET.exe`** (atau tekan `Ctrl + C`). Status di web dashboard otomatis menjadi `Offline`.

---

## 🔄 Fitur Auto-Update Otomatis
- Anda **tidak perlu menjalankan `git pull`** manual maupun mengganti file `.exe` untuk pembaruan logika bot.
- Setiap kali `BotPiketICONNET.exe` dijalankan, `updater.mjs` otomatis memeriksa versi skrip terbaru di GitHub dan mengunduhnya mandiri.
- Saat bot sedang berjalan dan idle, bot juga otomatis mengecek update berkala dan melakukan restart aman tanpa mengganggu tiket aktif.

---

## 🛠️ Build Ulang Launcher `.exe` & Paket Portable (Developer)
```powershell
# Compile BotPiketICONNET.exe & LoginInstagram.exe
powershell -NoProfile -ExecutionPolicy Bypass -File launcher/build-exe.ps1

# Compile + buat paket siap sebar dist/BotPiketICONNET-Portable.zip
powershell -NoProfile -ExecutionPolicy Bypass -File launcher/build-exe.ps1 -BuildPortableZip
```
