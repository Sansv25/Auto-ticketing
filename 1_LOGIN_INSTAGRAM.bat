@echo off
title 1. Login Akun Instagram (Multi-Akun) - Bot Piket ICONNET
color 0E
cls
cd /d "%~dp0"

echo ========================================================
echo   LANGKAH 1: LOGIN AKUN INSTAGRAM (SUPPORT MULTI-AKUN)
echo ========================================================
echo.

set "CHROME_EXE="
if exist "C:\Program Files\Google\Chrome\Application\chrome.exe" set "CHROME_EXE=C:\Program Files\Google\Chrome\Application\chrome.exe"
if not defined CHROME_EXE if exist "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe" set "CHROME_EXE=C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
if not defined CHROME_EXE if exist "%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe" set "CHROME_EXE=%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"
if not defined CHROME_EXE if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "CHROME_EXE=%ProgramFiles%\Google\Chrome\Application\chrome.exe"

if not defined CHROME_EXE goto NO_CHROME

set "SELECTED_PROFILE=default"
set "SELECTED_DISPLAY=Profil Utama"
set "PROFILE_DIR=%~dp0.chrome_profile"

where node >nul 2>nul
if errorlevel 1 goto FALLBACK_MENU
if not exist "profiles.mjs" goto FALLBACK_MENU

set "SEL_ENV=%TEMP%\ig_login_sel_%RANDOM%_%RANDOM%.cmd"
node profiles.mjs select-login --out="%SEL_ENV%"
if errorlevel 1 goto LOGIN_CANCELLED
if not exist "%SEL_ENV%" goto LAUNCH_CHROME
call "%SEL_ENV%"
del /q "%SEL_ENV%" >nul 2>nul
goto LAUNCH_CHROME

:FALLBACK_MENU
REM Fallback jika Node.js belum terpasang di komputer
echo [1] Profil Utama ^(.chrome_profile^)
echo [2] Tambah / Buka Profil Akun Lain ^(.chrome_profiles^)
echo.
set "LOGIN_CHOICE=1"
set /p "LOGIN_CHOICE=Pilih nomor [Enter=1]: "
if not "%LOGIN_CHOICE%"=="2" goto LAUNCH_CHROME

set "SLOT_NAME="
set /p "SLOT_NAME=Masukkan nama singkat akun ^(contoh: akun2^): "
if not defined SLOT_NAME (
    echo [ERROR] Nama profil tidak boleh kosong.
    pause
    exit /b 1
)
set "SELECTED_PROFILE=%SLOT_NAME%"
set "SELECTED_DISPLAY=%SLOT_NAME%"
set "PROFILE_DIR=%~dp0.chrome_profiles\%SLOT_NAME%"
if not exist "%PROFILE_DIR%" mkdir "%PROFILE_DIR%" >nul 2>nul

:LAUNCH_CHROME
echo.
echo Profil dipilih     : %SELECTED_DISPLAY%
echo Membuka Chrome dari: %CHROME_EXE%
echo Sesi disimpan di   : %PROFILE_DIR%
echo.
echo Silakan login akun Instagram di jendela Chrome yang terbuka.
echo Setelah berhasil masuk ke Beranda / DM, TUTUP jendela Chrome.
echo.

"%CHROME_EXE%" --user-data-dir="%PROFILE_DIR%" --no-first-run --no-default-browser-check --new-window "https://www.instagram.com/accounts/login/"

echo.
echo ========================================================
echo Selesai! Sesi Instagram untuk "%SELECTED_DISPLAY%" tersimpan.
echo Jalankan 2_MULAI_PIKET.bat untuk mulai menjalankan bot.
echo ^(Anda bisa membuka 2_MULAI_PIKET.bat di beberapa window
echo  untuk menjalankan beberapa akun Instagram sekaligus.^)
echo ========================================================
pause
exit /b 0

:LOGIN_CANCELLED
if exist "%SEL_ENV%" del /q "%SEL_ENV%" >nul 2>nul
echo.
pause
exit /b 1

:NO_CHROME
color 0C
echo [ERROR] Google Chrome tidak ditemukan di komputer ini!
echo Silakan instal Google Chrome terlebih dahulu.
pause
exit /b 1
