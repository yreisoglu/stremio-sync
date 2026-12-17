// Masaüstü: Stremio'ya Apple TV tarzı tema (desktop/theme-tv.css; build.ps1 THEME_CSS olarak gömer).
// Stil sayfanın kendi belgesine eklenir (DOM ortak); açık/kapalı ayarı 'tvTheme', varsayılan açık.
const tvFont = document.createElement('link');
tvFont.rel = 'stylesheet';
tvFont.href = 'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap';
const tvStyle = document.createElement('style');
tvStyle.id = 'stremio-sync-tv-theme';
tvStyle.textContent = THEME_CSS;
let tvWanted = true;
function applyTvTheme(on) {
  tvWanted = on;
  const head = document.head;
  if (!head) return; // sayfanın başı henüz yok: aşağıdaki kontrol ekler
  if (on) { if (!tvFont.isConnected) head.appendChild(tvFont); if (!tvStyle.isConnected) head.appendChild(tvStyle); }
  else { tvFont.remove(); tvStyle.remove(); }
}
chrome.storage.local.get('tvTheme').then((d) => applyTvTheme(d.tvTheme !== false));
chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && c.tvTheme) applyTvTheme(c.tvTheme.newValue !== false); });
// Çok erken eklenen stil sayfa yüklenirken kaybolabiliyor: hazır olunca ve sonra saniyede bir yerinde mi bak
document.addEventListener('DOMContentLoaded', () => applyTvTheme(tvWanted), { once: true });
setInterval(() => { if (tvWanted && !tvStyle.isConnected) applyTvTheme(true); }, 1000);
// content.js anahtarı bunu görünce gösterir (Chrome eklentisinde tema yok)
window.__stremioSyncTheme = true;
