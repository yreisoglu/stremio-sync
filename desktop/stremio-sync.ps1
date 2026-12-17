# Stremio masaüstü uygulamasını Stremio Sync ile açar.
# WebView2'ye yerel hata ayıklama portu açtırır; eklenti kodunu CDP ile sayfaya ekler.
# Stremio kapanana kadar açık kalmalı (bağlantı kopunca eklenen kod da gider).
# Tek başına çalışmaz: build.ps1 bunu tek dosyalık "Stremio Sync.cmd" yapar.
# Orada $bundle (eklenti kodu) hazır gelir; SS_FILE (dosya yolu) ve SS_ARG (davet linki) .cmd başlığından gelir.
$ErrorActionPreference = 'Stop'
$exe  = Join-Path $env:LOCALAPPDATA 'Programs\Stremio\stremio-shell-ng.exe'
$port = 9333

function Show-Error($msg) { (New-Object -ComObject WScript.Shell).Popup($msg, 0, 'Stremio Sync', 16) | Out-Null; exit 1 }
trap { Show-Error "Beklenmeyen hata: $_" }

# Davet linkinden gelirse: stremiosync://ODA/?h=<içerik adresi>
$link = "$env:SS_ARG"
$room = $null
$hash = '#/'
if ($link -match '^stremiosync:/*([a-z0-9-]{4,64})') {
  $room = $Matches[1].ToLower()
  if ($link -match '[?&]h=([^&]+)') {
    $h = [Uri]::UnescapeDataString($Matches[1])
    if ($h -match '^#/\S*$') { $hash = $h }
  }
}
# join.js ?sync=ODA'yı yakalayıp odaya katar (tarayıcıdaki davet linkiyle aynı yol)
$joinJs = 'location.href = ' + ("https://web.stremio.com/?sync=$room$hash" | ConvertTo-Json)

# Kurulum (yönetici izni gerekmez): kendini kalıcı bir yere kopyalar, masaüstüne Stremio ikonlu kısayol koyar,
# stremiosync:// linklerini o kopyaya bağlar. Bir .cmd ikon taşıyamaz; ikon kısayolda, Stremio'nun kendi dosyasından.
# Yeni sürüm indirilip çalıştırılınca kalıcı kopya güncellenir; indirilen dosya sonra silinebilir.
if ($env:SS_FILE) {
  $home2 = Join-Path $env:LOCALAPPDATA 'StremioSync'
  $installed = Join-Path $home2 'Stremio Sync.cmd'
  if ($env:SS_FILE -ne $installed) {
    New-Item -ItemType Directory -Force $home2 | Out-Null
    Copy-Item -LiteralPath $env:SS_FILE -Destination $installed -Force
  }
  $lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Stremio Sync.lnk'
  if (-not (Test-Path $lnk)) {
    $sc = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
    $sc.TargetPath = $installed
    $sc.WorkingDirectory = $home2
    $sc.IconLocation = "$exe,0"
    $sc.WindowStyle = 7 # küçültülmüş: cmd penceresi bir an bile görünmesin
    $sc.Description = 'Stremio''yu birlikte izleme ile açar'
    $sc.Save()
  }
  $key = 'HKCU:\Software\Classes\stremiosync'
  New-Item "$key\shell\open\command" -Force | Out-Null
  Set-ItemProperty $key '(default)' 'URL:Stremio Sync'
  Set-ItemProperty $key 'URL Protocol' ''
  Set-ItemProperty "$key\shell\open\command" '(default)' "`"$installed`" `"%1`""
}

$script:ws = $null
$script:id = 0
function Send-Cdp($method, $params) {
  $script:id++
  $json = @{ id = $script:id; method = $method; params = $params } | ConvertTo-Json -Depth 5 -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($json)
  $script:ws.SendAsync([ArraySegment[byte]]::new($bytes), 'Text', $true, [Threading.CancellationToken]::None).Wait()
}

function Get-Target {
  try {
    $list = Invoke-RestMethod "http://127.0.0.1:$port/json/list" -TimeoutSec 2 -UseBasicParsing
    $list | Where-Object { $_.type -eq 'page' -and $_.url -like 'https://web.stremio.com/*' } | Select-Object -First 1
  } catch { $null }
}

function Open-Ws($t) {
  $script:ws = New-Object Net.WebSockets.ClientWebSocket
  $script:ws.ConnectAsync([Uri]$t.webSocketDebuggerUrl, [Threading.CancellationToken]::None).Wait()
}

if (Get-Process stremio-shell-ng -ErrorAction SilentlyContinue) {
  $t = Get-Target
  if (-not $t) { Show-Error 'Stremio, Sync olmadan açık. Tamamen kapat (sistem tepsisinden de), sonra tekrar dene.' }
  # Zaten Sync ile açık: linkten geldiyse sadece odaya geç, ilk başlatıcı çalışmaya devam eder
  if ($room) { Open-Ws $t; Send-Cdp 'Runtime.evaluate' @{ expression = $joinJs } }
  exit
}
if (-not (Test-Path $exe)) { Show-Error "Stremio kurulu değil. Önce stremio.com'dan Stremio'yu kur.`n($exe)" }

if (-not $bundle) { Show-Error 'Bu dosya tek başına çalışmaz; build.ps1 ile "Stremio Sync.cmd" üret.' }

# Stremio'nun kendi argümanları korunur; ortam değişkeni onları ezer
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$port --autoplay-policy=no-user-gesture-required --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection"
Start-Process $exe

function Connect-Page($first) {
  $t = $null
  for ($i = 0; $i -lt 60 -and -not $t; $i++) {
    if (-not (Get-Process stremio-shell-ng -ErrorAction SilentlyContinue)) { return $false }
    $t = Get-Target
    if (-not $t) { Start-Sleep 1 }
  }
  if (-not $t) { Show-Error 'Stremio sayfasına bağlanılamadı (hata ayıklama portu açılmadı).' }
  Open-Ws $t
  # WebView2'de Page.enable olmadan eklenen script çalışmıyor (Page.reload da etkisiz)
  Send-Cdp 'Page.enable' @{}
  # Ayrı dünya: eklentideki gibi sayfanın kendi JS'inden yalıtılmış
  Send-Cdp 'Page.addScriptToEvaluateOnNewDocument' @{ source = $bundle; worldName = 'stremio-sync' }
  # mpv köprüsü sayfanın kendi dünyasında olmalı: kabuğun chrome.webview'i sadece orada
  Send-Cdp 'Page.addScriptToEvaluateOnNewDocument' @{ source = $bridge }
  Send-Cdp 'Runtime.evaluate' @{ expression = $(if ($first -and $room) { $joinJs } else { 'location.reload()' }) }
  $true
}

if (-not (Connect-Page $true)) { exit }
$buf = New-Object byte[] 65536
$recv = $null
while (Get-Process stremio-shell-ng -ErrorAction SilentlyContinue) {
  if ($script:ws.State -ne 'Open') {
    $script:ws.Dispose()
    if (-not (Connect-Page $false)) { break }
    $recv = $null
  }
  # Gelen CDP mesajlarını boşalt; bağlantı kopunca State değişir
  try {
    while (-not $recv -or $recv.IsCompleted) { $recv = $script:ws.ReceiveAsync([ArraySegment[byte]]::new($buf), [Threading.CancellationToken]::None) }
  } catch {}
  Start-Sleep 1
}
