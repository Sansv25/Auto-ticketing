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
call :FIND_NODE
if errorlevel 1 goto NO_NODE

:NODE_READY
for /f "delims=" %%v in ('node -v 2^>nul') do set "NODE_VER=%%v"
echo Node.js terdeteksi ^(%NODE_VER%^)!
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

:FIND_NODE
where node >nul 2>nul
if not errorlevel 1 exit /b 0
if exist "%ProgramFiles%\nodejs\node.exe" (
    set "PATH=%ProgramFiles%\nodejs;%PATH%"
    exit /b 0
)
if exist "%ProgramFiles(x86)%\nodejs\node.exe" (
    set "PATH=%ProgramFiles(x86)%\nodejs;%PATH%"
    exit /b 0
)
if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" (
    set "PATH=%LOCALAPPDATA%\Programs\nodejs;%PATH%"
    exit /b 0
)
exit /b 1

:NO_NODE
color 0E
echo.
echo [PERINGATAN] Node.js belum terpasang di komputer ini!
echo Bot Piket membutuhkan Node.js ^(LTS^) untuk berjalan.
echo.
echo Apakah Anda ingin mengunduh ^& menginstal Node.js LTS secara otomatis sekarang?
choice /c YN /n /m "Tekan [Y] untuk Ya (Install Otomatis) atau [N] untuk Batal: "
if errorlevel 2 goto NODE_INSTALL_CANCELLED

echo.
echo ========================================================
echo   MENGINSTAL NODE.JS LTS SECARA OTOMATIS...
echo ========================================================
echo Mohon tunggu dan klik "Yes" jika muncul jendela izin Administrator ^(UAC^).
echo.

set "NODE_INSTALLED=0"
where winget >nul 2>nul
if not errorlevel 1 (
    echo [1/2] Mencoba instalasi cepat lewat Windows Package Manager ^(winget^)...
    winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
    call :FIND_NODE
    if not errorlevel 1 set "NODE_INSTALLED=1"
)

if "%NODE_INSTALLED%"=="0" (
    echo [2/2] Mengunduh installer resmi Node.js LTS lewat PowerShell...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') {'arm64'} else {'x64'}; $idx = Invoke-RestMethod 'https://nodejs.org/dist/index.json'; $lts = $idx | Where-Object { $_.lts -ne $false } | Select-Object -First 1; if (-not $lts) { throw 'Gagal mengambil info versi Node.js LTS' }; $ver = $lts.version; $url = 'https://nodejs.org/dist/' + $ver + '/node-' + $ver + '-' + $arch + '.msi'; $msi = Join-Path $env:TEMP ('node-' + $ver + '.msi'); Write-Host ('Mengunduh Node.js ' + $ver + ' (' + $arch + ')...'); Invoke-WebRequest -Uri $url -OutFile $msi -UseBasicParsing; Write-Host 'Menjalankan installer Node.js...'; $q = [char]34; $p = Start-Process msiexec.exe -ArgumentList ('/i ' + $q + $msi + $q + ' /passive /norestart') -Wait -PassThru; Remove-Item $msi -Force -ErrorAction SilentlyContinue; if ($p.ExitCode -ne 0) { exit $p.ExitCode }"
    if errorlevel 1 (
        color 0C
        echo.
        echo [ERROR] Instalasi otomatis Node.js gagal atau dibatalkan.
        echo Pastikan internet aktif dan izinkan prompt Administrator ^(UAC^), lalu jalankan ulang file ini.
        pause
        exit /b 1
    )
)

call :FIND_NODE
if errorlevel 1 (
    color 0E
    echo.
    echo [INFO] Node.js selesai dipasang, silakan tutup dan buka kembali 2_MULAI_PIKET.bat agar PATH terbarui.
    pause
    exit /b 0
)

color 0B
echo.
echo [SUKSES] Node.js berhasil dipasang otomatis! Melanjutkan ke bot...
echo.
goto NODE_READY

:NODE_INSTALL_CANCELLED
color 0C
echo.
echo [BATAL] Instalasi Node.js dibatalkan. Bot tidak dapat berjalan tanpa Node.js.
echo Jalankan ulang 2_MULAI_PIKET.bat dan tekan Y kapan saja untuk menginstal otomatis.
pause
exit /b 1
