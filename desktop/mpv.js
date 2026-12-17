// Masaüstü Stremio'da <video> yok, video mpv'de oynar. content.js'e <video> gibi davranan bir nesne verir.
// Durum mpv-bridge.js'ten 'ss-mpv' olaylarıyla gelir; komutlar 'ss-mpv-cmd' ile gider.
const mpv = {};
const mpvEvents = new EventTarget();
const mpvFire = (type) => mpvEvents.dispatchEvent(new Event(type));
const mpvSet = (name, value) => {
  mpv[name] = value; // hemen yansıt: kendi komutumuzun mpv'den dönen yankısı yeni olay üretmez
  document.dispatchEvent(new CustomEvent('ss-mpv-cmd', { detail: JSON.stringify(['mpv-set-prop', [name, value]]) }));
};
let mpvLoaded = false;
let firstPos = null; // yeni içerikte görülen ilk konum; ondan ilerleme = oynuyor

const mpvVideo = {
  get paused() { return mpv.pause !== false; },
  get currentTime() { return Number(mpv['time-pos']) || 0; },
  set currentTime(t) { mpvSet('time-pos', t); },
  get playbackRate() { return Number(mpv.speed) || 1; },
  set playbackRate(r) { mpvSet('speed', r); },
  get duration() { return Number(mpv.duration) || 0; },
  get seeking() { return !!mpv.seeking; },
  // Oynarken yeterli veri = 3+, duraklatılmışken kare = 2 (content.js myLoading ile aynı ölçü)
  get readyState() { return !mpvLoaded ? 0 : mpv.seeking || mpv['paused-for-cache'] ? 1 : 4; },
  get buffered() {
    const s = this.currentTime, e = Math.max(s, Number(mpv['demuxer-cache-time']) || 0);
    return { length: 1, start: () => s, end: () => e };
  },
  get src() { return mpv.path || ''; },
  get currentSrc() { return mpv.path || ''; },
  get isConnected() { return !!mpv.path; },
  play() { mpvSet('pause', false); return Promise.resolve(); },
  pause() { mpvSet('pause', true); },
  addEventListener: (t, h) => mpvEvents.addEventListener(t, h),
  removeEventListener: (t, h) => mpvEvents.removeEventListener(t, h),
};

document.addEventListener('ss-mpv', (e) => {
  let name, data;
  try { ({ name, data } = JSON.parse(e.detail).args[1]); } catch { return; }
  const old = mpv[name];
  mpv[name] = data;
  if (name === 'path' && old !== data) { mpvLoaded = false; firstPos = null; return; }
  // Aynı bölüm yeniden açılınca süre aynı kaldığı için hiç gelmiyor; duraklatılmışsa konum da ilerlemiyor.
  // mpv dosyayı açmadan konum bildirmez: path değiştikten sonraki ilk geçerli konum + bilinen süre = yüklendi.
  // (Konum eskisiyle aynı olabilir; bu yüzden "değişmedi" kontrolünden önce bakılır.)
  if (!mpvLoaded && name === 'time-pos' && Number.isFinite(data) && firstPos === null && Number(mpv.duration) > 0) {
    firstPos = data; mpvLoaded = true; mpvFire('loadedmetadata'); return;
  }
  if (old === data) return;
  // Yüklendi sayılır: süre geldiğinde ya da konum ilerlediğinde. mpv oynatıcıdan çıkınca path/duration'ı
  // boşaltmıyor; yeni içerikte süre path'ten önce gelirse ya da aynı çıkarsa "yüklendi" kaçıyordu ve
  // oynayan taraf kendini sonsuza kadar "yükleniyor" bildiriyordu (karşı taraf bekliyordu).
  if (name === 'time-pos' && Number.isFinite(data) && firstPos === null) firstPos = data;
  const progressed = name === 'time-pos' && Number.isFinite(data) && firstPos !== null && Math.abs(data - firstPos) > 0.2;
  if (!mpvLoaded && ((name === 'duration' && data > 0) || progressed)) { mpvLoaded = true; mpvFire('loadedmetadata'); }
  else if (name === 'pause') mpvFire(data ? 'pause' : 'play');
  else if (name === 'seeking' && data) mpvFire('seeking');
  else if (name === 'speed') mpvFire('ratechange');
});

window.__stremioSyncVideo = () => (mpv.path ? mpvVideo : null);
