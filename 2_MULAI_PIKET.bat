@echo off
if exist "%~dp02_MULAI_PIKET.bat.pending" ( move /y "%~dp02_MULAI_PIKET.bat.pending" "%~dp02_MULAI_PIKET.bat" >nul 2>nul && "%~f0" %* )
title 2. Menjalankan Bot Piket ICONNET
color 0B
cls
echo ========================================================
echo           BOT OTOMASI TIKET PIKET ICONNET
echo ========================================================
echo.
echo Memeriksa instalasi Node.js...
where node >nul 2>nul
if errorlevel 1 goto NO_NODE

echo Node.js terdeteksi!
cd /d "%~dp0"

if not exist "node_modules\@supabase\supabase-js" goto INSTALL_DEPS
if not exist "node_modules\@neon\postgrest-js" goto INSTALL_DEPS
goto DEPS_OK

:INSTALL_DEPS
echo Mengunduh dependensi bot ^(Neon & Supabase^) - cukup sekali...
call npm install --omit=dev

:DEPS_OK

set "BOT_PROFILE="
set "BOT_DISPLAY=Utama"
if "%~1"=="" goto SELECT_PROFILE

set "RAW_ARG=%~1"
set "BOT_PROFILE=%RAW_ARG:--profile=%"
if "%BOT_PROFILE:~0,1%"=="=" set "BOT_PROFILE=%BOT_PROFILE:~1%"
set "BOT_PROFILE=%BOT_PROFILE:~0,40%"

:SELECT_PROFILE
if not exist "profiles.mjs" goto FALLBACK_DEFAULT

echo.
set "BOT_SEL_ENV=%TEMP%\bot_sel_%RANDOM%_%RANDOM%.cmd"
if defined BOT_PROFILE goto RUN_SELECTOR_CURRENT
node profiles.mjs select-bot --out="%BOT_SEL_ENV%"
goto CHECK_SELECTOR_RESULT

:RUN_SELECTOR_CURRENT
node profiles.mjs select-bot --current="%BOT_PROFILE%" --out="%BOT_SEL_ENV%"

:CHECK_SELECTOR_RESULT
if errorlevel 1 goto SELECT_CANCELLED
if exist "%BOT_SEL_ENV%" (
    call "%BOT_SEL_ENV%"
    del /q "%BOT_SEL_ENV%" >nul 2>nul
)
goto START_TITLE

:FALLBACK_DEFAULT
set "BOT_PROFILE=default"
set "BOT_DISPLAY=Utama"

:START_TITLE
if not defined BOT_PROFILE set "BOT_PROFILE=default"
title Bot Piket ICONNET - [%BOT_DISPLAY%]

:RUN_BOT
echo.
echo [PROFIL AKTIF] %BOT_DISPLAY% ^(slot: %BOT_PROFILE%^)
echo Memeriksa pembaruan bot otomatis...
node updater.mjs
echo.
echo Menjalankan bot runner...
set "BOT_LAUNCHER=bat"
node runner.mjs --profile="%BOT_PROFILE%"

if %errorlevel% equ 42 (
    echo.
    echo ========================================================
    echo [UPDATE] Memuat ulang bot [%BOT_DISPLAY%] dengan versi terbaru...
    echo ========================================================
    timeout /t 2 >nul
    cls
    goto RUN_BOT
)

pause
exit /b 0

:SELECT_CANCELLED
if exist "%BOT_SEL_ENV%" del /q "%BOT_SEL_ENV%" >nul 2>nul
echo.
pause
exit /b 1

:NO_NODE
color 0C
echo [ERROR] Node.js belum terpasang di komputer ini!
echo Silakan unduh dan instal Node.js dari: https://nodejs.org/ - pilih versi LTS
echo Setelah instal, tutup dan buka kembali file ini.
pause
exit /b 1
