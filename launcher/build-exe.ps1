param(
  [switch]$BuildPortableZip
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$RepoRoot = Split-Path -Parent $PSScriptRoot
$LauncherCs = Join-Path $PSScriptRoot 'BotPiketLauncher.cs'
$IconBot = Join-Path $PSScriptRoot 'bot.ico'
$IconLogin = Join-Path $PSScriptRoot 'login.ico'
$OutBotExe = Join-Path $RepoRoot 'BotPiketICONNET.exe'
$OutLoginExe = Join-Path $RepoRoot 'LoginInstagram.exe'

$Csc = Get-ChildItem "C:\Windows\Microsoft.NET\Framework64\v4*" -Filter "csc.exe" -Recurse -ErrorAction SilentlyContinue |
  Sort-Object FullName -Descending |
  Select-Object -First 1 -ExpandProperty FullName

if (-not $Csc) {
  throw "Compiler C# (.NET Framework csc.exe) tidak ditemukan di C:\Windows\Microsoft.NET\Framework64."
}

function New-BadgeIcon {
  param(
    [string]$OutPath,
    [System.Drawing.Color]$BgStart,
    [System.Drawing.Color]$BgEnd,
    [string]$GlyphText
  )
  Add-Type -AssemblyName System.Drawing
  $size = 64
  $bmp = New-Object System.Drawing.Bitmap($size, $size)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit

  $rect = New-Object System.Drawing.Rectangle(2, 2, 60, 60)
  $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    (New-Object System.Drawing.Point(0, 0)),
    (New-Object System.Drawing.Point(64, 64)),
    $BgStart,
    $BgEnd
  )

  # Rounded square badge
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $r = 16
  $path.AddArc($rect.X, $rect.Y, $r, $r, 180, 90)
  $path.AddArc($rect.Right - $r, $rect.Y, $r, $r, 270, 90)
  $path.AddArc($rect.Right - $r, $rect.Bottom - $r, $r, $r, 0, 90)
  $path.AddArc($rect.X, $rect.Bottom - $r, $r, $r, 90, 90)
  $path.CloseFigure()
  $g.FillPath($brush, $path)

  $borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(200, 255, 255, 255), 2)
  $g.DrawPath($borderPen, $path)

  $font = New-Object System.Drawing.Font('Segoe UI', 22, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
  $sf = New-Object System.Drawing.StringFormat
  $sf.Alignment = [System.Drawing.StringAlignment]::Center
  $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
  $g.DrawString($GlyphText, $font, [System.Drawing.Brushes]::White, (New-Object System.Drawing.RectangleF(0, 1, 64, 64)), $sf)

  # Write PNG-inside-ICO container (supported natively by Vista+ / Win10 / Win11)
  $pngStream = New-Object System.IO.MemoryStream
  $bmp.Save($pngStream, [System.Drawing.Imaging.ImageFormat]::Png)
  $pngBytes = $pngStream.ToArray()

  $fs = New-Object System.IO.FileStream($OutPath, [System.IO.FileMode]::Create)
  $bw = New-Object System.IO.BinaryWriter($fs)
  # ICONDIR header (6 bytes)
  $bw.Write([uint16]0)   # Reserved
  $bw.Write([uint16]1)   # Type: Icon
  $bw.Write([uint16]1)   # Count: 1 image
  # ICONDIRENTRY (16 bytes)
  $bw.Write([byte]$size) # Width
  $bw.Write([byte]$size) # Height
  $bw.Write([byte]0)     # ColorCount
  $bw.Write([byte]0)     # Reserved
  $bw.Write([uint16]1)   # Planes
  $bw.Write([uint16]32)  # BitCount
  $bw.Write([uint32]$pngBytes.Length) # BytesInRes
  $bw.Write([uint32]22)  # ImageOffset (6 + 16)
  $bw.Write($pngBytes)
  $bw.Flush()
  $fs.Close()

  $pngStream.Dispose()
  $font.Dispose()
  $borderPen.Dispose()
  $brush.Dispose()
  $path.Dispose()
  $g.Dispose()
  $bmp.Dispose()
}

Write-Host "Generating icons..."
New-BadgeIcon -OutPath $IconBot -BgStart ([System.Drawing.Color]::FromArgb(37, 99, 235)) -BgEnd ([System.Drawing.Color]::FromArgb(16, 185, 129)) -GlyphText "BOT"
New-BadgeIcon -OutPath $IconLogin -BgStart ([System.Drawing.Color]::FromArgb(225, 29, 72)) -BgEnd ([System.Drawing.Color]::FromArgb(245, 158, 11)) -GlyphText "IG"

Write-Host "Compiling BotPiketICONNET.exe (WinForms GUI)..."
& $Csc /nologo /optimize+ /platform:anycpu /target:winexe /win32icon:"$IconBot" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll /out:"$OutBotExe" "$LauncherCs"
if ($LASTEXITCODE -ne 0) { throw "Gagal compile BotPiketICONNET.exe" }

Write-Host "Compiling LoginInstagram.exe (WinForms GUI)..."
& $Csc /nologo /optimize+ /platform:anycpu /target:winexe /win32icon:"$IconLogin" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll /out:"$OutLoginExe" "$LauncherCs"
if ($LASTEXITCODE -ne 0) { throw "Gagal compile LoginInstagram.exe" }

Write-Host "Berhasil:"
Get-Item $OutBotExe, $OutLoginExe | Select-Object Name, Length

if ($BuildPortableZip) {
  $DistDir = Join-Path $RepoRoot 'dist'
  $StageDir = Join-Path $DistDir 'BotPiketICONNET-Portable'
  $ZipPath = Join-Path $DistDir 'BotPiketICONNET-Portable.zip'

  if (Test-Path $StageDir) { Remove-Item -Recurse -Force $StageDir }
  New-Item -ItemType Directory -Path $StageDir -Force | Out-Null

  $FilesToCopy = @(
    'BotPiketICONNET.exe',
    'LoginInstagram.exe',
    'runner.mjs',
    'neon-client.mjs',
    'profiles.mjs',
    'updater.mjs',
    'package.json',
    'package-lock.json',
    'PETUNJUK_PENGGUNAAN.txt',
    '1_LOGIN_INSTAGRAM.bat',
    '2_MULAI_PIKET.bat'
  )
  foreach ($f in $FilesToCopy) {
    $src = Join-Path $RepoRoot $f
    if (Test-Path $src) {
      Copy-Item -LiteralPath $src -Destination (Join-Path $StageDir $f) -Force
    }
  }

  # Sertakan .node_runtime lokal (node.exe + npm) bila tersedia atau unduh versi LTS portable
  $LocalNodeDir = Join-Path $RepoRoot '.node_runtime'
  $TargetNodeDir = Join-Path $StageDir '.node_runtime'
  if (-not (Test-Path (Join-Path $LocalNodeDir 'node.exe'))) {
    Write-Host "Mengunduh Node.js LTS portable untuk paket ZIP..."
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $idx = Invoke-RestMethod 'https://nodejs.org/dist/index.json'
    $lts = $idx | Where-Object { $_.lts -ne $false } | Select-Object -First 1
    $ver = $lts.version
    $zipUrl = "https://nodejs.org/dist/$ver/node-$ver-win-x64.zip"
    $tmpZip = Join-Path $env:TEMP "node-$ver-win-x64.zip"
    $tmpExt = Join-Path $env:TEMP "node-$ver-ext"
    Invoke-WebRequest -Uri $zipUrl -OutFile $tmpZip -UseBasicParsing
    if (Test-Path $tmpExt) { Remove-Item -Recurse -Force $tmpExt }
    Expand-Archive -Path $tmpZip -DestinationPath $tmpExt -Force
    $sub = Get-ChildItem $tmpExt -Directory | Select-Object -First 1
    New-Item -ItemType Directory -Path $LocalNodeDir -Force | Out-Null
    Copy-Item -Path (Join-Path $sub.FullName '*') -Destination $LocalNodeDir -Recurse -Force
    Remove-Item $tmpZip -Force -ErrorAction SilentlyContinue
    Remove-Item $tmpExt -Recurse -Force -ErrorAction SilentlyContinue
  }
  Write-Host "Menyalin .node_runtime ke paket portable..."
  Copy-Item -Path $LocalNodeDir -Destination $TargetNodeDir -Recurse -Force

  # Sertakan node_modules agar langsung siap jalan tanpa npm install
  $SrcModules = Join-Path $RepoRoot 'node_modules'
  if (Test-Path $SrcModules) {
    Write-Host "Menyalin node_modules ke paket portable..."
    Copy-Item -Path $SrcModules -Destination (Join-Path $StageDir 'node_modules') -Recurse -Force
  }

  # Bersihkan file sesi / lock / .env jika ada agar tidak ikut terbawa ke komputer lain
  @('.env', '.session.json', '.bot_id', '.bot_state.json') | ForEach-Object {
    $p = Join-Path $StageDir $_
    if (Test-Path $p) { Remove-Item $p -Force }
  }

  if (Test-Path $ZipPath) { Remove-Item $ZipPath -Force }
  Write-Host "Membuat ZIP portable: $ZipPath ..."
  Compress-Archive -Path (Join-Path $StageDir '*') -DestinationPath $ZipPath -CompressionLevel Optimal
  Remove-Item -Recurse -Force $StageDir
  Get-Item $ZipPath | Select-Object Name, Length
}
