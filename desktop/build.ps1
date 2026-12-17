# Arkadaşa gönderilecek tek dosyayı üretir: masaüstüne "Stremio Sync.cmd".
# İçinde eklenti kodu ve başlatıcı var; çift tıklayınca Stremio'yu Sync ile açar, stremiosync:// linklerini kaydeder.
param([string]$Out = (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Stremio Sync.cmd'))
$ErrorActionPreference = 'Stop'
$utf8 = New-Object Text.UTF8Encoding $false
$ext = Join-Path $PSScriptRoot '..\extension'
function Read-Src($dir, $name) { [IO.File]::ReadAllText((Join-Path $dir $name), $utf8) }

# Sıra önemli: shim -> mpv (sahte video) -> tema -> background (onConnect dinler) -> join -> content (DOM hazır olunca)
# Tema CSS'i JSON metni olarak gömülür (kaçış karakterleri güvenli)
$themeCss = (Read-Src $PSScriptRoot 'theme-tv.css') | ConvertTo-Json
$bundle = @"
(() => {
if (window.top !== window || window.__stremioSyncDesktop) return;
window.__stremioSyncDesktop = true;
$(Read-Src $PSScriptRoot 'shim.js')
$(Read-Src $PSScriptRoot 'mpv.js')
const THEME_CSS = $themeCss;
$(Read-Src $PSScriptRoot 'theme.js')
(() => {
$(Read-Src $ext 'background.js')
})();
$(Read-Src $ext 'join.js')
const startContent = () => {
$(Read-Src $ext 'content.js')
};
if (document.readyState === 'loading') addEventListener('DOMContentLoaded', startContent, { once: true }); else startContent();
})();
"@
$bridge = Read-Src $PSScriptRoot 'mpv-bridge.js'
if (($bundle + $bridge) -match "(?m)^'@") { throw "Eklenti kodunda satır başında '@ var; tek dosyaya gömülemez." }

# Üst kısım hem cmd hem PowerShell: cmd ilk satırları çalıştırır, PowerShell <# #> arasını yorum sayar.
$head = @'
<# :
@echo off
set "SS_FILE=%~f0"
set "SS_ARG=%~1"
start "" powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command "iex ([IO.File]::ReadAllText($env:SS_FILE, [Text.Encoding]::UTF8))"
exit /b
#>
'@ -replace "(?<!\r)\n", "`r`n"   # cmd satır sonu CRLF ister
$launcher = (Read-Src $PSScriptRoot 'stremio-sync.ps1').TrimStart([char]0xFEFF)
$text = $head + "`r`n`$bundle = @'`r`n" + $bundle + "`r`n'@`r`n`$bridge = @'`r`n" + $bridge + "`r`n'@`r`n" + $launcher
[IO.File]::WriteAllText($Out, $text, $utf8)
"Yazıldı: $Out"
