// web.stremio.com içinde <video> elementini bulur, olayları senkronlar; oda, davet linki ve sohbet panelini çizer.
(() => {
  if (window.__stremioSyncLoaded) return;
  window.__stremioSyncLoaded = true;

  const SEEK_TOLERANCE = 1.0;    // sn: uzaktan gelen konuma bundan küçük farkta seek yapma
  const ECHO_WINDOW = 1.5;       // sn: ortak duruma bu kadar yakın yerel olay = bizim uyguladığımızın yankısı
  const DRIFT_LIMIT = 3;         // sn: oynarken önde olan taraf bu kadar kayarsa geri çekilir
  const GRACE_MS = 10000;        // son değişiklikten sonra bu süre kayma düzeltmesi yapma (buffer payı)
  const TICK_MS = 5000;

  let port = null;
  let video = null;
  let pending = null;            // video yokken gelen durum
  let status = { state: 'disconnected', peers: 0, names: [] };
  // Odadaki son ortak durum (gönderdiğimiz ya da aldığımız). Yankı tespiti buna göre yapılır.
  let shared = null;             // { paused, time, at }
  let lastChange = 0;
  let sendTimer = null;

  // ---------- Port ----------
  function connectPort() {
    try {
      port = chrome.runtime.connect({ name: 'sync' });
    } catch {
      return; // eklenti yeniden yüklendi; sayfa yenilenmeli
    }
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(() => {
      port = null;
      setTimeout(connectPort, 1000);
    });
  }
  function post(msg) {
    if (msg.type !== 'tick') dlog('giden', msg);
    try { port && port.postMessage(msg); } catch {}
  }

  // ---------- Yerel kayıt ----------
  // Senkron sorunlarını anlamak için: son 500 olay sadece bu cihazda (sunucuya gitmez), mesaj metinleri yazılmaz.
  // Oda sayfasındaki "Kaydı kopyala" panoya alır.
  let ssLog = [];
  let ssLogTimer = 0;
  chrome.storage.local.get('ssLog').then((d) => { if (Array.isArray(d.ssLog)) ssLog = d.ssLog.concat(ssLog).slice(-500); });
  function dlog(kind, data) {
    const d = data && typeof data === 'object' ? { ...data } : data;
    if (d && typeof d === 'object') {
      if ('text' in d) d.text = '[' + String(d.text || '').length + ' harf]';
      if (typeof d.href === 'string') d.href = contentKey(d.href) || d.href.slice(0, 24);
      if (d.status) d.status = { state: d.status.state, peers: d.status.peers, names: d.status.names };
    }
    ssLog.push(new Date().toISOString().slice(11, 23) + ' ' + kind + ' ' + JSON.stringify(d));
    if (ssLog.length > 500) ssLog.splice(0, ssLog.length - 500);
    clearTimeout(ssLogTimer);
    ssLogTimer = setTimeout(() => chrome.storage.local.set({ ssLog }), 1000);
  }

  // ---------- İçerik takibi ----------
  // Oynatıcı adresi: #/player/series/tt1442437/tt1442437:7:1/<stream> (shell-v4) ya da
  // #/player/<stream>/<transport>/<transport>/series/tt…/tt…:7:1 (web v5). İçerik anahtarı = tür/id/bölüm;
  // stream ve addon adresleri atılır, böylece aynı bölümün farklı kaynağı "başka içerik" sayılmaz.
  const isPlayer = (h) => !!h && h.startsWith('#/player/');
  function contentKey(h) {
    if (!isPlayer(h)) return '';
    return h.slice(9).split('/')
      .map((x) => { try { return decodeURIComponent(x); } catch { return x; } })
      .filter((x) => x && x.length < 80 && !x.includes('://') && !x.startsWith('eJ')) // eJ… = sıkıştırılmış stream
      .join('/');
  }
  let roomKey = contentKey(location.hash);                       // odada izlenen içerik
  let videoHref = isPlayer(location.hash) ? location.hash : '';  // şu anki videonun ait olduğu adres
  let awaitingLoad = false;                                      // karşı tarafı takip ediyoruz, yeni video bekleniyor
  let navAt = 0;                                                // son içerik geçişinin zamanı
  let joinedRoom = '';                                          // son girilen oda (oda değişince ortak durum sıfırlanır)
  let awaitTimer = null;
  let notifiedKey = '';
  let settleUntil = 0;                                           // takip sonrası Stremio'nun "kaldığın yerden devam" atlamasını bastır

  // İki Stremio adresi oynatıcı adresini farklı yazar:
  //   app.strem.io/shell-v4.4 -> #/player/<tür>/<id>/<bölüm>/<stream>
  //   web.stremio.com (v5)    -> #/player/<stream>/<addon>/<addon>/<tür>/<id>/<bölüm>
  const TYPES = ['movie', 'series', 'channel', 'tv', 'anime', 'other', 'events'];
  const myShell = /shell-v4/.test(location.pathname) ? 'v4' : 'v5';
  function playerParts(h) {
    if (!isPlayer(h)) return null;
    const seg = h.slice(9).split('/').map((x) => { try { return decodeURIComponent(x); } catch { return x; } });
    const i = seg.findIndex((x) => TYPES.includes(x));
    if (i < 0 || !seg[i + 1]) return null;
    return { shell: i === 0 ? 'v4' : 'v5', type: seg[i], id: seg[i + 1], videoId: seg[i + 2] || '' };
  }

  // Karşı tarafın açtığı içeriğe geç. Aynı Stremio adresindeysek oynatıcıyı doğrudan açar (true);
  // farklı adresteysek oynatıcı adresi bu sayfada çalışmaz, içeriğin detay sayfasını açar (false).
  function navTo(href) {
    dlog('icerige-gec', { href });
    // Aynı bölüm zaten yüklü (başka kaynak olabilir): Stremio mpv'yi yeniden yüklemiyor, "yüklendi" hiç gelmiyor ve
    // gelen her komut 60 sn bekliyordu. Bölüm aynıysa olduğu yerde kal, komutlar hemen uygulanır.
    const same = isPlayer(location.hash) && contentKey(href) && contentKey(href) === contentKey(location.hash); // oynatıcıdaysak
    if (same && video && video.readyState >= 1 && !awaitingLoad) { roomKey = contentKey(href); dlog('ayni-icerik', {}); return true; }
    roomKey = contentKey(href);
    shared = null; // önceki içeriğin durumu yeni içeriğe uygulanmasın
    pending = null;
    awaitingLoad = true;
    navAt = Date.now();
    clearTimeout(awaitTimer);
    awaitTimer = setTimeout(() => { awaitingLoad = false; }, 60000);
    const p = playerParts(href);
    if (p && p.shell !== myShell) {
      location.hash = `#/detail/${p.type}/${p.id}${p.videoId ? '/' + p.videoId : ''}`;
      return false;
    }
    location.hash = href;
    // Stremio açılırken adresi kendi başlangıç sayfasına (#/?streamingServerUrl=...) geri çevirebiliyor;
    // ilk saniyelerde ana sayfaya düşersek içeriği yeniden aç. Kullanıcı başka sayfaya geçtiyse ellenmez.
    const key = roomKey;
    for (const ms of [1500, 4000, 8000]) setTimeout(() => {
      if (roomKey === key && contentKey(location.hash) !== key && /^#\/?(\?|$)/.test(location.hash)) location.hash = href;
    }, ms);
    return true;
  }

  // Biz başka içerik açtık: odaya bildir (time: -1 = sadece içerik değişimi)
  function onHash() {
    const key = contentKey(location.hash);
    if (!key || key === roomKey) return; // oynatıcı dışı, aynı içerik ya da bizim takip ettiğimiz
    roomKey = key;
    shared = null;
    if (inRoom()) post({ type: 'state', paused: true, time: -1, href: location.hash });
  }
  // Stremio adresi history.pushState ile değiştirirse 'hashchange' gelmez; adres ayrıca yarım saniyede bir kontrol edilir
  let lastHash = location.hash;
  function checkHash() {
    if (location.hash === lastHash) return;
    lastHash = location.hash;
    onHash();
  }
  window.addEventListener('hashchange', checkHash);
  window.addEventListener('popstate', checkHash);
  setInterval(checkHash, 500);

  // ---------- Video ----------
  // Oynatıcının kendi kontrollerini dinliyoruz: play / pause / seeking / ratechange (oynatma hızı).
  // 'seeking' anında gelir; 'seeked' bazı kaynaklarda buffer bitene kadar gecikir, o yüzden kullanılmıyor.
  const handlers = { play: onLocal, pause: onLocal, seeking: onLocal, ratechange: onLocal, loadedmetadata: onLoaded };

  // Oynatma hızı (0.1x-16x arası geçerli, iki ondalığa yuvarlanır)
  const normRate = (r) => (Number.isFinite(r) && r >= 0.1 && r <= 16 ? Math.round(r * 100) / 100 : null);
  const curRate = () => (video && normRate(video.playbackRate)) || 1;
  const fmtRate = (r) => `${String(r).replace('.', ',')}x`;

  function findVideo() {
    // Masaüstü uygulamasında video mpv'de oynar; desktop/mpv.js yerine geçen nesneyi verir
    if (window.__stremioSyncVideo) return window.__stremioSyncVideo();
    const vids = [...document.querySelectorAll('video')];
    return vids.find((v) => v.duration > 0 || v.src || v.currentSrc) || vids[0] || null;
  }

  function attach(v) {
    if (video === v) return;
    if (video) for (const [e, h] of Object.entries(handlers)) video.removeEventListener(e, h);
    video = v;
    if (!video) return;
    for (const [e, h] of Object.entries(handlers)) video.addEventListener(e, h);
    if (!video.__ssLogged) {
      video.__ssLogged = true;
      for (const e of ['play', 'pause', 'seeking', 'ratechange', 'loadedmetadata']) video.addEventListener(e, () => dlog('oynatici', { e, t: Math.round(video.currentTime * 10) / 10, rate: video.playbackRate, paused: video.paused }));
    }
    if (video.readyState >= 1) onLoaded();
    render();
  }

  setInterval(() => {
    attach(findVideo());
    // Aynı bölüme dönüşte Stremio mpv'yi yeniden yüklemeyebiliyor ve "yüklendi" olayı gelmiyor. Video bu bölümün
    // videosuysa ve hazırsa beklemeyi bitir (farklı bölümde mpv yeni dosyayı yükler, olay gelir).
    if (awaitingLoad && video && video.readyState >= 1 && Date.now() - navAt > 1500 && isPlayer(location.hash)
      && contentKey(location.hash) === roomKey && contentKey(videoHref) === roomKey) { dlog('yuklu-sayildi', {}); onLoaded(); }
  }, 1000);

  // Yeni kaynak yüklendi: videonun hangi içeriğe ait olduğunu kaydet, bekleyen durumu uygula
  function onLoaded() {
    if (isPlayer(location.hash)) videoHref = location.hash;
    if (awaitingLoad) settleUntil = Date.now() + 3000;
    awaitingLoad = false;
    clearTimeout(awaitTimer);
    if (pending) {
      const p = pending;
      pending = null;
      const k = contentKey(p.href);
      if (!k || k === contentKey(videoHref)) apply(p);
    }
    // Tarayıcı yeni kaynakta hızı 1x'e sıfırlayabilir; odanın hızını geri uygula
    if (shared && shared.rate && Math.abs(video.playbackRate - shared.rate) > 0.01) { dlog('hiz-geri', { from: video.playbackRate, to: shared.rate }); video.playbackRate = shared.rate; }
  }

  function sharedTimeNow() {
    return shared.paused ? shared.time : shared.time + ((Date.now() - shared.at) / 1000) * (shared.rate || 1);
  }

  // Yerel olay, uzaktan uyguladığımız durumun yankısı mı?
  function isEcho() {
    if (!shared) return false;
    return video.paused === shared.paused
      && Math.abs(video.currentTime - sharedTimeNow()) < ECHO_WINDOW
      && Math.abs(curRate() - (shared.rate || 1)) < 0.01;
  }

  function onLocal(e) {
    if (!video || counting) return;
    if (e && e.type === 'ratechange' && (video.readyState < 1 || awaitingLoad)) return;
    if (maybeCountdown(e)) return;
    // Bekleme sırasında bizim yaptığımız pause gönderilmez; kullanıcı play'e basarsa bilgi verilir
    if (holding && e && (e.type === 'pause' || e.type === 'play')) {
      if (e.type === 'play') {
        toast(`${loadingPeer() || 'Arkadaşın'} henüz hazır değil, hazır olunca başlayacak.`);
        video.pause();
      }
      return;
    }
    // Seek çubuğunu sürükleme / seek+play gibi art arda olayları tek mesajda birleştir
    clearTimeout(sendTimer);
    sendTimer = setTimeout(() => {
      if (!video || awaitingLoad || !video.isConnected) return;
      // Adres başka içeriğe geçti ama video hâlâ eskisi: kapanan videonun olayı, gönderme
      if (isPlayer(location.hash) && contentKey(location.hash) !== contentKey(videoHref)) return;
      // Karşı tarafı takip edip yeni yükledik: Stremio'nun kendi atlaması/otomatik oynatması gönderilmez,
      // açan tarafın durumu geri uygulanır
      if (Date.now() < settleUntil) { enforce(); return; }
      if (isEcho()) return;
      sendState();
    }, 150);
  }

  function sendState(force = false) {
    if (!video) return;
    // Bekliyorsak video yerel olarak durdurulmuştur; odanın niyeti (oynat/durdur) korunur
    const paused = holding && shared ? shared.paused : video.paused;
    const rate = curRate();
    shared = { paused, time: video.currentTime, at: Date.now(), rate };
    lastChange = Date.now();
    post({ type: 'state', paused, time: video.currentTime, rate, href: videoHref || location.hash, force });
  }

  function enforce() {
    if (!shared || !video || isEcho()) return;
    const target = sharedTimeNow();
    if (shared.rate && Math.abs(video.playbackRate - shared.rate) > 0.01) { dlog('hiz-zorla', { from: video.playbackRate, to: shared.rate }); video.playbackRate = shared.rate; }
    if (Math.abs(video.currentTime - target) > SEEK_TOLERANCE) { dlog('kayma-duzelt', { from: Math.round(video.currentTime), to: Math.round(target) }); video.currentTime = target; }
    if (shared.paused && !video.paused) video.pause();
    else if (!shared.paused && video.paused) video.play().catch(() => {});
  }

  function apply(s) {
    if (!video || video.readyState < 1 || awaitingLoad) { dlog('uygula-bekliyor', { awaitingLoad, rs: video ? video.readyState : -1 }); pending = s; return; }
    dlog('uygula', { paused: s.paused, time: s.time, rate: s.rate, from: video.playbackRate });
    // Mesajda hız yoksa (eski sunucu) mevcut hız korunur
    const rate = normRate(s.rate) || curRate();
    const target = s.time + (s.paused ? 0 : ((s.lat || 0) + 0.05) * rate);
    shared = { paused: !!s.paused, time: target, at: Date.now(), rate };
    lastChange = Date.now();
    if (Math.abs(video.playbackRate - rate) > 0.01) video.playbackRate = rate;
    if (Math.abs(video.currentTime - target) > SEEK_TOLERANCE) video.currentTime = target;
    if (s.paused && !video.paused) {
      video.pause();
    } else if (!s.paused && video.paused) {
      video.play().catch(() => toast('Tarayıcı otomatik oynatmayı engelledi, videoya bir kez tıkla'));
    }
  }

  // ---------- Film başında 3-2-1 ----------
  // İçerik başından (ilk 3 sn) ilk kez oynatılınca: video durur, iki ekranda 3-2-1, sonra birlikte başlar.
  // Her içerik için bir kez; sonraki durdur/oynatlarda olmaz.
  const counted = new Set();
  let counting = false;
  function maybeCountdown(e) {
    if (!e || e.type !== 'play' || !inRoom() || status.state !== 'connected' || status.peers < 2) return false;
    if (awaitingLoad || Date.now() < settleUntil || holding || video.currentTime > 3 || isEcho()) return false;
    const key = contentKey(videoHref || location.hash);
    if (!key || counted.has(key)) return false;
    counted.add(key);
    counting = true;
    video.pause();
    post({ type: 'fx', kind: 'countdown' });
    showCountdown(() => {
      counting = false;
      video.play().catch(() => {});
      // Odaya açıkça bildir: masaüstünde (mpv) programla oynatma 'play' olayı üretmez, karşı taraf beklemede kalıyordu
      sendState();
    });
    return true;
  }
  function onRemoteCountdown(by) {
    const key = contentKey(videoHref || location.hash);
    if (key) counted.add(key);
    counting = true;
    if (video && !video.paused) video.pause(); // otomatik oynatma başladıysa bekle; başlatan tarafın 'play'i gelecek
    showCountdown(() => { counting = false; }, by);
  }
  function showCountdown(done, by = '') {
    const el = document.createElement('div');
    el.className = 'countdown';
    el.setAttribute('aria-live', 'assertive');
    shadow.querySelector('.ui').appendChild(el);
    const steps = ['3', '2', '1'];
    const tick = (i) => {
      if (i >= steps.length) { el.remove(); done(); return; }
      el.replaceChildren();
      const n = document.createElement('div');
      n.className = 'cd-num';
      n.textContent = steps[i];
      el.appendChild(n);
      if (by && i === 0) {
        const s = document.createElement('div');
        s.className = 'cd-by';
        s.textContent = `${by} filmi başlatıyor`;
        el.appendChild(s);
      }
      setTimeout(() => tick(i + 1), 1000);
    };
    tick(0);
  }

  // ---------- Hazır olma bekleme ve katılımcı durumu ----------
  // Her taraf durumunu bildirir: izliyor / durdurdu / yükleniyor %x (hız) / bekliyor / göz atıyor.
  // Karşı taraf yükleniyorsa hazır olan taraf yerel olarak durur; ikisi de hazır olunca birlikte devam eder.
  const presence = new Map(); // isim -> { loading, phase, progress, info, time, at }
  let holding = false;
  let loadingSince = 0;
  let mine = { loading: false, phase: '', progress: 0, info: '' };
  let sentSig = '';
  let sentAt = 0;
  let streamInfo = '';
  const NEED_AHEAD = 4; // sn: oynamaya başlamak için önde yüklü olması beklenen süre (yüzde hesabı)

  // Oynarken yeterli veri (HAVE_FUTURE_DATA) gerekir; duraklatılmışken o anki kare yeterli.
  // Böylece iki taraf da beklerken birbirini sonsuza kadar beklemez.
  function myLoading() {
    if (!isPlayer(location.hash)) return false;
    if (awaitingLoad || !video || video.seeking) return true;
    return video.readyState < (video.paused ? 2 : 3);
  }

  // Yükleme yüzdesi: oynatma konumunun önünde yüklü olan verinin NEED_AHEAD saniyeye oranı
  function bufferProgress() {
    if (!video || awaitingLoad || video.readyState < 1) return 0;
    const t = video.currentTime;
    let ahead = 0;
    const ranges = video.buffered;
    for (let i = 0; ranges && i < ranges.length; i++) {
      const start = ranges.start(i), end = ranges.end(i);
      if (t >= start - 0.3 && t <= end) { ahead = end - t; break; }
    }
    return Math.max(1, Math.min(99, Math.round((ahead / NEED_AHEAD) * 100)));
  }

  // Stremio'nun yerel sunucusundan akış istatistiği: indirme hızı (Mbps) ve peer sayısı.
  // Video adresinde bu bilgi yoksa ya da istek başarısız olursa boş kalır.
  async function pollStreamStats() {
    if (!mine.loading || !video) { streamInfo = ''; return; }
    let src = video.currentSrc || video.src || '';
    try { src = decodeURIComponent(src); } catch {}
    const m = src.match(/(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?)\/.*?([a-f0-9]{40})\/(\d+)/i)
      || src.match(/(https?:\/\/[^/]+)\/([a-f0-9]{40})\/(\d+)/i);
    if (!m) { streamInfo = ''; return; }
    try {
      const r = await fetch(`${m[1]}/${m[2]}/${m[3]}/stats.json`, { cache: 'no-store' });
      const st = await r.json();
      const parts = [];
      if (Number.isFinite(st.downloadSpeed)) parts.push(`${((st.downloadSpeed * 8) / 1e6).toFixed(1)} Mbps`);
      if (Number.isFinite(st.peers)) parts.push(`${st.peers} peer`);
      streamInfo = parts.join(', ');
    } catch {
      streamInfo = '';
    }
  }
  setInterval(pollStreamStats, 1500);

  function myPhase(loading) {
    if (!isPlayer(location.hash)) return 'browsing';
    if (loading) return 'loading';
    if (holding) return 'waiting';
    if (!video) return 'loading';
    return video.paused ? 'paused' : 'playing';
  }

  function reportReady() {
    const raw = myLoading();
    if (raw) { if (!loadingSince) loadingSince = Date.now(); } else loadingSince = 0;
    // Kısa takılmalarda karşıyı durdurmamak için yükleme 700 ms sürerse "yükleniyor" sayılır
    const loading = raw && Date.now() - loadingSince >= 700;
    const phase = myPhase(loading);
    const progress = loading ? bufferProgress() : 100;
    const info = loading ? streamInfo : '';
    const changed = phase !== mine.phase || progress !== mine.progress || info !== mine.info;
    if (phase === 'playing' && mine.phase !== 'playing' && inRoom()) onStartedPlaying();
    mine = { loading, phase, progress, info };
    if (changed && panelOpen) renderPeople();
    if (!inRoom() || status.state !== 'connected') { sentSig = ''; return; }
    // Yükleniyor/hazır değişimi hemen; yüzde ve hız en fazla saniyede bir gönderilir
    const sig = `${loading}|${phase}|${progress}|${info}`;
    const urgent = !sentSig || !sentSig.startsWith(`${loading}|${phase}|`);
    if (sig !== sentSig && (urgent || Date.now() - sentAt > 1000)) {
      sentSig = sig;
      sentAt = Date.now();
      post({ type: 'ready', loading, phase, progress, info, time: video ? video.currentTime : 0 });
    }
  }

  // Yükleniyor olan ilk katılımcı (bekleme için)
  function loadingPeer() {
    for (const name of status.names || []) {
      const p = presence.get(name);
      if (p && p.loading) return name;
    }
    return '';
  }

  // Karşı taraf yüklenirken hazır olan tarafı beklet. Kendisi hâlâ yüklenen taraf asla durdurulmaz:
  // duraklatılan video veri çekmeyi bırakabildiği için buffer'ın dolmasını engelliyordu.
  const WAIT_FOR_PEERS = true;

  function barrier() {
    const waitingFor = WAIT_FOR_PEERS && inRoom() && status.state === 'connected' && status.peers > 1 ? loadingPeer() : '';
    const meReady = video && !video.paused && !video.seeking && video.readyState >= 3 && !awaitingLoad;
    if (waitingFor && !holding && meReady) {
      holding = true;
      video.pause();
      toast(`${waitingFor} yükleniyor, hazır olunca birlikte devam edeceksiniz.`);
      render();
    } else if (!waitingFor && holding) {
      holding = false;
      if (video && shared && !shared.paused && video.paused) {
        // Beklerken öne geçtiysek karşı tarafın hazır olduğu konuma geri dön (o kısım bizde zaten yüklü).
        // play olayı yankı sayılır, gönderilmez.
        let theirs = Infinity;
        for (const p of presence.values()) {
          if (Number.isFinite(p.time)) theirs = Math.min(theirs, p.time + (Date.now() - p.at) / 1000);
        }
        if (Number.isFinite(theirs) && video.currentTime - theirs > 0.5) video.currentTime = theirs;
        shared = { paused: false, time: video.currentTime, at: Date.now() };
        lastChange = Date.now();
        video.play().catch(() => toast('Tarayıcı otomatik oynatmayı engelledi, videoya bir kez tıkla'));
        toast('Herkes hazır, devam ediliyor.');
      }
      render();
    }
  }

  setInterval(() => { reportReady(); barrier(); }, 300);

  // Video sorunsuz oynuyor mu (seek/buffer halinde değil)?
  const steady = () => video && !video.paused && !video.seeking && video.readyState >= 3;

  // Oynarken periyodik konum paylaşımı -> kayma düzeltme.
  // Sadece iki taraf da sorunsuz oynarken ve son değişiklikten GRACE_MS sonra çalışır.
  // Kural: önde olan taraf geride olana çekilir (ping-pong olmaz).
  setInterval(() => {
    if (steady() && status.state === 'connected' && status.peers > 1 && Date.now() - lastChange > GRACE_MS) {
      post({ type: 'tick', paused: false, time: video.currentTime, href: videoHref || location.hash });
    }
  }, TICK_MS);

  function onTick(t) {
    // "Kim nerede" çizgisi için karşı tarafın konumu taze kalsın
    const p = presence.get(t.by);
    if (p && Number.isFinite(t.time)) { p.time = t.time + (t.lat || 0); p.at = Date.now(); }
    if (!steady() || t.paused || Date.now() - lastChange < GRACE_MS) return;
    if (t.href && contentKey(t.href) !== contentKey(videoHref || location.hash)) return;
    const theirs = t.time + (t.lat || 0) * curRate();
    if (video.currentTime - theirs > DRIFT_LIMIT) {
      shared = { paused: false, time: theirs, at: Date.now(), rate: curRate() };
      lastChange = Date.now();
      video.currentTime = theirs;
      toast(`${t.by} geride kaldı, beklemek için geri alındı`);
    }
  }

  // ---------- Oda ----------
  let cfg = { room: '', name: '', enabled: false };

  function newRoomId() {
    const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
  }

  // Link sunucudaki davet sayfasına gider (masaüstü uygulaması ya da tarayıcı seçilir) ve açık içeriği taşır;
  // arkadaş linki açınca aynı içerik (oynatıcı ya da detay sayfası) açılır.
  // shortcut: tarayıcı yolu hep web.stremio.com'a gider, app.strem.io kullanan çıkarsa origin'i de linke ekle.
  const isContent = (h) => h.startsWith('#/player/') || h.startsWith('#/detail/');
  function inviteLink() {
    const hash = isContent(location.hash) ? location.hash : '#/';
    return `https://stremio-sync-8u1a.onrender.com/j/${encodeURIComponent(cfg.room)}${hash}`;
  }

  // Oda kodu ya da yapıştırılmış davet linkinden (…?sync=ODA ya da …/j/ODA) oda kodunu çıkarır
  function parseRoom(value) {
    let v = value.trim();
    try { const u = new URL(v); v = u.searchParams.get('sync') || (/\/j\/([^/]+)/.exec(u.pathname) || [])[1] || v; } catch {}
    v = v.trim().toLowerCase();
    return /^[a-z0-9-]{4,64}$/.test(v) ? v : '';
  }

  async function joinByCode() {
    const room = parseRoom($('code-input').value);
    $('code-error').hidden = !!room;
    if (!room) return;
    const name = $('name-input').value.trim() || cfg.name || 'Misafir';
    $('code-input').value = '';
    await chrome.storage.local.set({ room, name, enabled: true });
  }
  const inRoom = () => cfg.enabled && !!cfg.room;

  async function loadCfg() {
    const d = await chrome.storage.local.get(['room', 'name', 'enabled', 'avatar']);
    cfg = { room: d.room || '', name: d.name || '', enabled: !!d.enabled, avatar: d.avatar || '' };
  }

  chrome.storage.onChanged.addListener((c, area) => {
    if (area !== 'local' || !(c.room || c.name || c.enabled || c.avatar)) return;
    const prevRoom = inRoom() ? cfg.room : '';
    loadCfg().then(() => {
      const room = inRoom() ? cfg.room : '';
      if (room !== prevRoom) {
        clearLog();
        if (room) sys('Odadasın. Davet linkini yukarıdaki bağlantı ikonuyla kopyalayıp arkadaşına gönder.');
        // Odaya ilk girişte avatar seçtir
        if (room && !cfg.avatar) { setPanel(true); setAvatarPicker(true); }
      }
      render();
    });
  });

  async function createRoom() {
    const name = $('name-input').value.trim() || cfg.name || 'Misafir';
    cfg = { ...cfg, room: newRoomId(), name, enabled: true };
    await chrome.storage.local.set({ room: cfg.room, name, enabled: true });
    clearLog();
    render();
    await copyLink();
    sys('Oda oluşturuldu ve davet linki kopyalandı. Arkadaşına gönder.');
    if (!cfg.avatar) setAvatarPicker(true);
  }

  async function leaveRoom() {
    await chrome.storage.local.set({ room: '', enabled: false });
  }

  async function copyLink() {
    const link = inviteLink();
    let ok = false;
    try {
      await navigator.clipboard.writeText(link);
      ok = true;
    } catch {
      const el = $('link');
      el.value = link;
      el.focus();
      el.select();
      try { ok = document.execCommand('copy'); } catch {}
    }
    const label = $('copy').querySelector('span');
    label.textContent = ok ? 'Kopyalandı' : 'Seçip kopyala';
    clearTimeout(copyLink.t);
    copyLink.t = setTimeout(() => (label.textContent = 'Kopyala'), 1800);
  }

  // ---------- Sohbet ----------
  const QUICK = ['😂', '😮', '😍', '👏', '😱', '🔥'];
  const EMOJIS = ['😀', '😁', '😂', '🤣', '😊', '😍', '🥰', '😘', '😎', '🤩', '🤔', '🙄', '😏', '😴', '😢', '😭',
    '😡', '🤯', '😱', '🥶', '🤢', '😇', '🥳', '🙈', '👍', '👎', '👏', '🙏', '💪', '👀', '❤️', '💔',
    '🔥', '💯', '✨', '🎉', '🍿', '🥤', '🍕', '🎬', '📺', '⏸️', '▶️', '⏩', '💤', '👻', '💀', '🤡'];
  // ---------- Avatarlar ----------
  // DiceBear çizimleri (CC BY 4.0): "Emoji" = Fun Emoji (Davis Uche), "Çizgi roman" = Adventurer (Lisa Wischofsky).
  // 96px WebP olarak koda gömülü: üçüncü bir siteye istek gitmez, internetsiz de görünür.
  // Sunucuya sadece kısa anahtar (n1, c4, s2) gider.
  const AVATAR_SETS = [
    { title: 'Emoji', prefix: 'n', urls: [
      'data:image/webp;base64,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',
      'data:image/webp;base64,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',
      'data:image/webp;base64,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',
      'data:image/webp;base64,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',
      'data:image/webp;base64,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',
      'data:image/webp;base64,UklGRrgFAABXRUJQVlA4WAoAAAAwAAAAXwAAXwAASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBIzAAAAAF/oLaNJDV4z0whQ0wRESD5zi59TE/jCTO4rbXtSV4ydCxg6CMj0DMAJWxARc0IsAAbmHWKrCVTUJlz1ncAT0T/JwCPZjg6X36cN10Br63sQplKL8rbC2ksPhteaJ0n/oVYfVgzBQDsC7UM9LkqwJYrhnUhlxI2Y8lWWLF5G7Zoz9Y5ss3PbPnl7/kzW35km+/ZOhu2aMXmLdkKCZthsUnYcsVAn6sC2FwygDVTAAA+k/qAIY+Dp+UtSyw+g5VxpBJem+Ho/Ku86Qp4BFZQOCD2AgAAUBMAnQEqYABgAD5JII1FoqGhEyts+CgEhKANQRV/6B+KuxIcz+gDjAoHbtbkj+5fZn7gP8B7APtV9QD/GfZnwgP1m9ADqAP6r/a+sA9AD9gPUn/x/6tfAb+x369fAB+r3//vFvvncAYt9ms1AOiT+zPoZk+5Zp3xQESN+NdlPwU9O5X/c8NQDZiWVqzRbkGDjTJ6Y0dVt735U39eI0abnIamyAD+6p8VWiytvOk8si8wS4G7/mkflTsENxglMgKlpt9f/F15ODLEE55Nw3kXUW6N2c8WJUybQUIYyAGK/c5hejhfdv/Li3+64V36bHetSwC5p0MB6+x7eB9l8G+LUn19P1ohum2ul6Vkrx0Jb4z2FBGNqoMjiKUYMitmldAUlx/C+6Mxsn0DZnW4qCJ7/JT2nJKezimw+r5HBZwc6wNW7qvSQ59GJ6i4f+++RiUelfvqfZ0F9sPMD4Thnk841c1l2PMOv8Nrfr0AJio+vXPIM/ydTZIXkLBQlQ/kt/5ycf/mpj6Tg66Mmr7pqGnhGkWYmDiKR93vkalXwm9pJDX6lfJqInSKd9ZVyHKOMFcQ/4xhbWr3lA0CcHlKVgGHs4WsTYPqCZSM+Gw1kf/8whnWv1muOS8wsEwo++lGp0HPOtl3OpW3iLVTJC2HrBnn1XRqNv68wqOLfevecxnBMUpnG+ljkiX+RjVWMFWIOcf2x/nzty1HAdUFIh4pvRUTkYHGs8SeZEAACQ9jjXNX+u6T/pZiYhD5N3vM5kiTd7FkXvoVBDfUcvvJ+qFe6c6648o1++ZGjTjMdUoV/if5zRGR/Mz5L/EdNj0B5h17pZiiWaThJCefX9nvubDAbma6s5MuDVabIkZqrf2NDP/Py7CUUr4FK9+sloypHTAOQ24ASpkLuSGqPdkcQnem3qTIu3TH0V51vi/Igg6QH+/LnGDXgz81ow2kI4xzR/8WHXclxXX4MreEsV8KY1V0Dum5F/ugOpt9jbb4TI/bV0Qy+c8YA7XQAAA=',
      'data:image/webp;base64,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',
      'data:image/webp;base64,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',
      'data:image/webp;base64,UklGRmYFAABXRUJQVlA4WAoAAAAwAAAAXwAAXwAASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBIzAAAAAF/oLaNJDV4z0whQ0wRESD5zi59TE/jCTO4rbXtSV4ydCxg6CMj0DMAJWxARc0IsAAbmHWKrCVTUJlz1ncAT0T/JwCPZjg6X36cN10Br63sQplKL8rbC2ksPhteaJ0n/oVYfVgzBQDsC7UM9LkqwJYrhnUhlxI2Y8lWWLF5G7Zoz9Y5ss3PbPnl7/kzW35km+/ZOhu2aMXmLdkKCZthsUnYcsVAn6sC2FwygDVTAAA+k/qAIY+Dp+UtSyw+g5VxpBJem+Ho/Ku86Qp4BFZQOCCkAgAAEBEAnQEqYABgAD5JIo5EoqIhFHps7CgEhKANH11H7HriPY7+O3v49/0H3Ado/bHeYDoe/8D1AP871DvPg/rz8IXkiasZi73gd5mYPzgfSXTSesYt3oQ2RzLjm/78HVlHzh5gIYYnIqrHZ1udn/zJJgErBUkmO4nK2gXrUAGxJXcp+TMmnbHTjHQurmuEOad2wAD+6tRq8kWsI4j2b/5VX/yqv9QYryoVIpsLOgA0/TkW9AqzAdpk3DFYOZsAmr9HhjFw5l7IANryeZhhYid3CmekHOFawcdo3tdHjfVv5wEu+Z2il1eMYuiT1wyN1vGcW+SRz89hKGh6eBxkuX9w0v7n6OixRPB/NBrDEZbCexDPkmOF1lujNErBycM7q+zYBc0FdIyO+U66VyyklPujFoDgCkutYMZ3BNYNQyN+HTyP7rKmBufK9L2HM8AAj8TcOsJ3/S5M8fxv8dbEU+40Zv5ofKPjYoDpdjLlBeTMXki4lp9LvwPgfTEFXBGeAKgJvdN37C6UG8O/60/9qXv3XR/9s885xHetENX4vR/8S+1qxL+hn4Q1ahlJUww+rJEpQlFwRunEkCbzfZZovlcscxmqX1kwNJjcDnU4bTXV39TVO28OoX0Zr9CVyDB40kl9AmAyRcJv2j4rHTkmQZJ0JjlA9jlij4TZ0C3uvBvWpBg1B8TVytwFcazsZNPJXO5GjXWzYqGTMo5fp1+tnRh5Au+C8t6G9wSCOlTertFB1I6m1GjQJcPxme7lOfgkdrfmG8XjjekN49Q5t2JtXe/Z6a+3oZ9Bbmqd9leSYTJWW58j6yGrj7oc35K1Hfe346MMjkJ99VVjIcG7+/dWGhQ5+6ZZ1Ppyk+KVe/+3qWQ2xLc2fQBtenIt4or8g7O3jMtxw0aAAA==',
      'data:image/webp;base64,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',
      'data:image/webp;base64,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',
      'data:image/webp;base64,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'] },
    { title: 'Çizgi roman', prefix: 'c', urls: [
      'data:image/webp;base64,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',
      'data:image/webp;base64,UklGRjIOAABXRUJQVlA4WAoAAAAwAAAAXwAAXwAASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBIAAMAAA2Qe23b+qbzeha0lrq3ac/BcqqLTopbBdcUTyasgrvr9PvhpME97YJDpuCaHtzd3Rljv9/3PRExARA0LMfUwZgYbQhqhf8/v7x/+eT+retfwTKqa3FRMvxsFWSITjR2MOU8dzlPfpAvYUBFJrTOKCru6nYcfCVVP3M+dC6pGHDB1iyNxQohK83piiqFpRbCZlh7rFKF6z8PQqfVFixoEiphRQhEz533vf6VOKPqIOOIhpV2UTa2hZzh6/9MFMK0HfJOGFtzS7+esyBz3tolR/UaNQRyh+/aa9fHUgDpG8+relgyQVBxq9qNKgBF5bxdq55DQLJx71FtTLNAc9eSW5psB8/wtTVabATTvLETAxvVlgom/LEHklAHsutXvgpgBdiGN9T71z+EDkZ8b/JrHgjPW+CPBYxzC1Q/aimhdpUvCzin9VB9WEnBqnjrB9YZ6c1ezLRgtnkk5POqvPAKwAAQH3AQQAWzCgcQlcmsxP0BXUG960kUcyt2oohbkSssmVvG8xyQzzGxM3Vg18HIzpjILjGaXbSBnSGIXVArdq1A/38rcv9/BpH7+cVA7sv7aHLvXyaSe/nESO7J/Q7k7t8ykbt1PYfc9a/PM6i1AK4iai7AWUzNCZzsSu0k8MFdQuwsADgqiDk8Dg4gdtDj1YVKWkfg1WamZfPWnJ5BquWRNyhWUgp8qj3SKD0+5guraimtgp9qQS6ha+f9wYJ5hBbA76bvI+jsRID1DeFkPi8P5NXK9WQmI2D7nwlUNkHDiWPziFzcqgVq1obT+DwVmt5asovGcGh8dG8jidHQ3H5eoWCFjqpbIWCFrur5RulGQ2f73l3hUn0eDt2PLlmbJ9HFqRDwVs3YCdJs2goxJ/5ZHy7F58kQ1r6yYYQEO5dD4Ff13+flCnZtAQRvWlBQmybQ41XnIb66qoc1Q5AW5RjkVJV0c6UAR2yPIG+z7cKAihJdzjoOQvJXBx3ursVFGZq0uJwnQfHDSafreY6pgzEx2hDUCv9/fnn/8sn9W9chKFZQOCA8CQAAsCUAnQEqYABgAD5JHItDoqGhGOmfPCgEhLYBjAH6AZ4BAAH4ATtkQjCo/fsPmWV5+z/hXiOzx9gP9Tz7/4j2AeYB+mX6/dYnzAfrf+4vvd+hT/G+oB/Rf8H1gvoI/tv6av7O/B9+3f7jfAb+xH/y6wD//8Sr2bc8r6s9pOQ4879ufyfCDr+7x1kbiI7arjKaAH5k/3Xp7/7/lK+k//P/jfgK/mf9t/3fXR/cv2LP2NX78BzpvySn6J3jmeyHFH/SK5kdShjhcNZey8Cu+P/dmBpgOHZfjH/KNE/0IhU3LDe+8vfnw/FqNW6zbn6sGa+BlkVAFB2dTqLZ2RBRcwgV7fvQA9pMCCIEYAay5Q+DhkN6BPEoe5//HZnFUi9I3Ue71fGmu+6BzwMHtooXFnscvT423GdHgAD+/WuONB/Xj2XANLEOv9IHtWk62Rj/AKqCwKuHEAFFerMZbbPgr3WrAEGqDzwbPFnEh+gOLMZWdnLNMh0ylv/3tXck/S+U3GGMU2yojSAP5ae9vjuTnQ2f/vR9O5yH8GFa1tO7b5gfv8mBKx4E6736CaHfYD/1i/yK3nKJASurJUOnMRyty/r9uc0htbJ2LZAW/FQwhFTg/mORDFq7P8VUCfOPOwn4yO13M3pp5P/Q8lNTayOzF1/yuAOJfURcPYag1hts4uGwrnZyQfK4qAcF9vAHZZZP7v+wPwZ5uN1LUjE7BCV/KcoXM/vVe6m/jJ66nG8bGC50EmyUz9efEXb0WW9GnbqkN+1AKBoDlctA2UIewPwo2tGqP4gkcPKeX/co2MvYopQVblFhTvTFJuUuoSNeXlirO+08nwrYeg2i/Twvo8t/i8QvIZeFoAsbmeo1f8VU4ejaZ3dWcurnQH/Apf8w/jErFON9NeQC1JZiZjfYfuDRPL0so1+vqbQVoJrS9JmwxOs9u49sl5vUoSwqzN7GyRO3gL926OGKfWQ52dVor06zWBQgsvRCRkZIkNfIyS4ETm/h78y5e5ZtBM0QjaGEQ83tzpSSJmClYro8+eaJPBSZ8wNUMKdI166n/6GT06cGK+uA9MhpcLu73Xt0w7kSHP0bbVq+eno+tlHodDU7joNH+pdD4Ka4EMZ/NSG0nVQ8bAvqWFly/IW64eeSEJsV9tAOGpg0bb6fuz0/p6vfEV2VHlDfDhwAysqTJ2jX1x1f1fFYWfGJzyoSP6jfzee1fOYs3yn9mp15I7/FBAyf/rl19o24MwsYWeM0ztVl7yEN+dgX0Qzu++W4LHcKRwViwDKLsxlC3wYB76PVjzNJeOzZpYV7qYZxbDox+2uEx8jixxwx43AbCfYV3Xy1m+LQvZZu0sfUVYh0goRxePLL1dsXXlEKcTeU+BwcnB20Kw/m6hdsdmkSz/aNwGfBluyx/5DC+50meWe5z/mKE9a1vYPUObrnwzPxWgMisoKftYPrC6dK+2tUYZq/kTOW2H6/ai8e6d8pKmCcv//2uQFsXXQmRb/so5lnm/36KR3nhzqZJtYxI9K6EdmxIWCxk61UjZoUzxWmgIa4lgvPI0pYwsYRbYLacmOIC/jL6LKMe6Iu84/F/0J/TkMUPxLH1bBdOVx0e8/ngVLH1W9aDPu0zC1V+KMNsbpaDN0FrBQmH6870PJAE/2QCDJmPKUaL4A3tKZQcb0Dfs4epafvfJ8MEyyE9ej4yB+A14RLw4AgUtJCRjbvrhNoTw7w40I9wgnl8AMfuS5f5awIYDUjz/JLqhUnynJT6VZIcPsDi7ssAsSZPTagwD1FAzzFrKSb5gCzOsXFwn5NYBrK+8nFE3aV202m/dnHGn+BLdHZpBJltAGr0sBJprp2UiSOlT4n0zkjatAvvs6LagskJcJZO0ud2GZ78/ePaNpn0emKM+GvHK34vxuEJ1Kaj8O+YdZNkrGUeIpd8AtTAslK/PROhJHD1uIVymp8t+u5sdMac5JAxv+9EngFp5Evv0ZOOle27iB1dNP/pZnOf7uuDQ0zXqqpjP7Z0Vg/eQ0myvgZZ920opniQc0cfuCALsV80cnHUbrNXOHU/wgP8k8S728wFrd+3GBaGM54tkhXWR+bKT3/z5wSIX45ZMzeLHNvzQhq5lia2MA6s1SlueI8Ud9dfbzAa50P4dbdGqq9BX34poExETcZxL9zxocRh/RzUbbDShr7GRNwaVB9z2X+obhIlbHKNcoe2diy6pJDVj1oxlvE3kWjVOf4EoUXlhxYM2PQwLg2f1nzO3zjnM0FWhwBzIlhsq32opzlM3S6QoVNBZ8o0l6kV1QtHAs6nEB5eqUSiKYxvqbA0l94ObARawLwYUfHqP2HIXIDCa7FustveIEc/drxRCKlBM5lK+tnxsWB73f0zXbarCEq8ZK9M/lfo0bMHWzzxPnRlVAqwTXM7y7JcpyTIkrERN4ke4tkX4STiuasOVuOT2/ZyXrLF7xogaWzh9I8LLkXehmCYITcvWG8Go4/0HPRdI57W3TGOPvWXLGl56aeN24NpPJOAL48vzx6eHv21Oyq42MQPyZMG9VtUAMssu/eC7SeE1MlBK3nEFg+ZeQIZvOF8YZaLT4akslMYd07++JPDQUsJY6bx0JLoqp1zXEoYQDXdIzB7vV1/Lb5NAx6mEA89UnN+p8tA6aJ3tNbct15HCjPgT5ZpK8BvqbchLt2L/QQDnVVzYPWmw8O+vapinf7CmjkHdjvdU/C3FKUM6/Cpq9JzJ7hy9S4bBjnQDl/1Hs2GvxjmdWTK3vSxZGIAuYifV/YCIifE1l/DdiMqK7bRPlXRM+KjbxkZ0MlGWtRrjlkH5h6S6jBmX6X7b6imMy8LG9Z2ga92iDd3+mhD+F+IMlf5J60GKR5h1T72soeIvX8oGvk0RVi+fY/lNSUkE/U8HUMHkRyVAv/+BUsVbMbTt4RSZo7I0NioVyJYStQCUDTnqzijSd+5OA0EJHTiGtFg91PsJUD4L7MUpk+KH8KDDv/CBOM8tpChjqw4T6Ohltb/rexZI6Ph7O9n5y3Yfvac2PjO/y5jws/AOPqV9qcn8Rvto0GjHaW0q5DRc3xUSpnWQdl6NUBQ3LgoyaoUhKj++aS3NS8M2dNpz7teQ2g2WeR71hEf71RLJX1bKf/yN/GAfrmrLgwtRVrF0hIt8brZB8cE8ZrMBjoAAAA',
      'data:image/webp;base64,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',
      'data:image/webp;base64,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',
      'data:image/webp;base64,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',
      'data:image/webp;base64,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',
      'data:image/webp;base64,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',
      'data:image/webp;base64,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',
      'data:image/webp;base64,UklGRsIPAABXRUJQVlA4WAoAAAAwAAAAXwAAXwAASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBIAAMAAA2Qe23b+qbzeha0lrq3ac/BcqqLTopbBdcUTyasgrvr9PvhpME97YJDpuCaHtzd3Rljv9/3PRExARA0LMfUwZgYbQhqhf8/v7x/+eT+retfwTKqa3FRMvxsFWSITjR2MOU8dzlPfpAvYUBFJrTOKCru6nYcfCVVP3M+dC6pGHDB1iyNxQohK83piiqFpRbCZlh7rFKF6z8PQqfVFixoEiphRQhEz533vf6VOKPqIOOIhpV2UTa2hZzh6/9MFMK0HfJOGFtzS7+esyBz3tolR/UaNQRyh+/aa9fHUgDpG8+relgyQVBxq9qNKgBF5bxdq55DQLJx71FtTLNAc9eSW5psB8/wtTVabATTvLETAxvVlgom/LEHklAHsutXvgpgBdiGN9T71z+EDkZ8b/JrHgjPW+CPBYxzC1Q/aimhdpUvCzin9VB9WEnBqnjrB9YZ6c1ezLRgtnkk5POqvPAKwAAQH3AQQAWzCgcQlcmsxP0BXUG960kUcyt2oohbkSssmVvG8xyQzzGxM3Vg18HIzpjILjGaXbSBnSGIXVArdq1A/38rcv9/BpH7+cVA7sv7aHLvXyaSe/nESO7J/Q7k7t8ykbt1PYfc9a/PM6i1AK4iai7AWUzNCZzsSu0k8MFdQuwsADgqiDk8Dg4gdtDj1YVKWkfg1WamZfPWnJ5BquWRNyhWUgp8qj3SKD0+5guraimtgp9qQS6ha+f9wYJ5hBbA76bvI+jsRID1DeFkPi8P5NXK9WQmI2D7nwlUNkHDiWPziFzcqgVq1obT+DwVmt5asovGcGh8dG8jidHQ3H5eoWCFjqpbIWCFrur5RulGQ2f73l3hUn0eDt2PLlmbJ9HFqRDwVs3YCdJs2goxJ/5ZHy7F58kQ1r6yYYQEO5dD4Ff13+flCnZtAQRvWlBQmybQ41XnIb66qoc1Q5AW5RjkVJV0c6UAR2yPIG+z7cKAihJdzjoOQvJXBx3ursVFGZq0uJwnQfHDSafreY6pgzEx2hDUCv9/fnn/8sn9W9chKFZQOCDMCgAAEC0AnQEqYABgAD5JHItDoqGhGHtelCgEhLYATpnJno/Uvxa/Kb5O6w/Pful+N/OLGb9Vvd39N+Zn+S7S/5w/3vuAfol/ov75+5n9u7h3mA/m/9d/aj3k/QB/kP7B7AH85/rX/Z9qT1EfQA/ZX1Vf9v+0XwT/td+2nwBf0D+2/9/8//kA9AD//8RH/h/gA9W/8Z0OXlj2Lyhf6jzH/uXgDtb/4LeqbCegF66fI/9Dxl/XTzRP9nxg1AD+V/1f/rf3L8VfpP/k/9//hfyR9qH5l/gP+x/kvgD/lP9P/3v96/JH5h/WF+2HsffrY5Yrp2FLzLtzhz/+R3dWngFidx27jxe4chXkJT/ku6SGXzfuU4+HUUyoCvtpuaHizXT3IULhrNzWJv6Jf/sbPH6VI8t5h8qYyRTydSRV8bb6H7NThFuVIcepOCON6SsDgtjDWMeJr43Q+i+y2UXblHiuAAIbXsnoX/Tg09SSy9H+aDIWb6nAAP7ggn/xpg+TN1Y/SsNECgGcEhEUmhV+c8b3c7oWcNyMit2sbhp/l12anhQ4J6lq36xXKFCgJNjll2Sp3RIgwZ6oaz9xFuqJzHkwfdWqD9yQfE0yAhLsk399bFXT3HFEKOX/0P2viBGAHftDQgmeT6KI5I8w6o0caQg3U4TeP9uZhqENZeEaEF9qbbdmj2VcXrA+tFcwygC1yRCG8ukvR9dj5CU+2qc+//88zdzNra//DRxb9wj9IOfELVEIX//68Iq94+5J9bqAi2JEAZ0/yxpCB5b+ZxYs+xRzMcprU2mu56B7P2dVcpJNU+L2iKZ8Icp2jTjKo1BSrcb9x0pSMAvtlyPXJoWf98PTXNUoGSfPUpr6XiXfHG38zSfGuqvcBhwEQbrfozDSO/QKbv2nqvvi382UwrB9UbdFp9Y9RQhTWnPI0QEd1MjXkdJwNL74CwaU0ByIUe2XPhgb9rDMPRYPqzxAGo/36FL39K3C49/mZ+t4nQDS/5O///opP/9GI//+ilyTg9Dl6bnZHVb/m9cbIpBlYOMlOxIr3TWnq9J2g+0UPMurPGeW23yuXZ0pS1v0oxYmWVoJNGEzVHlEUj+qdSYpWw2gOHYHuvuPagRUo4ZA8bONwlS8erZuRTs8TOQakXvvxR/NJgWjDEiFwll50KEbn8wzp6/ah++QrLEIGTRgUiOzEO1h9KPrVnAbSpfrKCtg3CeC8JwnXZ6czQ/1WDCS3oatwggvyEeuvdZOlq8Lw5my6Qhqil5//kNc2Vu15ZKGY5SBTMTFgq4eSOSvO7lYbfZbwsCceNvzxDzGHj/BbJYmQ/wN8Mbm+cCWLm3NgQj0FukjNSlrE42Ew2ZfI4ftEnJZWL6Ps3NtusTMJMoLxbggb3JbQYbJlXjTAK/JF4af0gKr8ExBaAHGV0hjdIgqry8BHThAQ7LfQTnL05QAOEDxuiMpRg6rYj/L305A/elkZR8/CKHANZhp1U+B2emVhYmZ1jFU6o+tUUEi/v3vNzBOWk/Wtx86mC8+lUieeJG86ZlgXEsaIminflsNEk9lEDQ3QDEGYVUix0+9ihkvec8tmSQNzcpxKMd8ahY0XY5Nyh9WT/Hs7HmGMzg70X4UwN7zM0W6cVH/CAus24tdnUP6vkJXb0Dhb+2mA5femZ1tNnTTBNlqRmbY0jnWrfVFnXXz89/irU1rBgOrPXcPya7UO8DgaQVAen3X3y/OYHBL7ZmbTMMrAwkieYL//TKgfJCR3e/x3d2bt/GLovyoy5xMtOv7Of9DtVi7U6SCM40uXbXb9U9VU0DGnSKfuFBSTqvxJtRhtlNqtOh/1zf5tn9FSMG+0JGHeqHzeC3Ixk0b7tkeLQpKR5pA6T+P2mhafLARYinJ0E93gPptTP74c1K7xRFJwE8dQn8Lwpnk6/F+kPt9oEC8RIqwxm/1jv8Kdr/GE/djjFt85KpN3S2EHBlY6/eP47FXvMc0sMd7ia3rjlKVdFDbGkfXh2bUSQC3jX/lj9Y6+dAXsWIvinkWE2O7WKf8s8CAJPFt2Tg30ZvZvZOVmxS8Hyulo9CrjRdMG+OtgzDLBQWA0VoZKOqED0ux5SWKxeo0aiwAiDdi8X8wVSDACJf9K/btTj2QQfRxVS7TfMsCO2cwSnGpY6/x8bjXPZ4OBwY4y0b4Kro3z5XbCmeUz+QEBj0TyO6gzSZaDEQEYa3j4pO8pedCac/1IVisxafa75ZBx2uxlGoB8QrTTsvycHwnaX+zkdwPoFqR9TPwVOegJ07UH//JAZO/c16HApggSkcq/O9Ec7YugISxvol5XVeKehSxc9YZH1gLMox2Sx+J6cA/Ny9bKVvMmDI2sSp4sLS9L328UPcSXcSGSDG/wh3Bz1AkYkeSh959WNX6f73+hwM+jifwJYjIoR19EpftDb/6uP8n9jXL93qcRx3xpg6qnHNOaCkuhS/uQzN579tBDgpv/nPUzZ0FfaHJ1SEEZ4ggVXhzWM7/vZGSYW7o8FQgq3G20sp0rN1dR/zswsvZ10xhxPjxpv/2sBJ8bksKXKaHsY5QECz308/nhGMROMXzCxbrvU/2UIdeqV+HNPDpyltE0N32mPjDonl7DzeKDgCo1HXqIEzKdT9re5mw7gB1DdiROftH7ixBc/rL8M+kNZXrOSObpiDLcW9AyS9KbE3GwsMb+D20RJLwQbx65rvtKEIh/C5k2BC7kv9x858w8ESkz/nVijBc01L2ywcIU4lP+kTKIjNaYuh7Baqkx1xjkfav/QWcvlBCPuLgc3OSrrocBxQn6Pebq/z7xVt/CVzQ+Vf1ZJGsKvaSuk4WZg5tKROsAVwosLub9IcS19ZVA247tcwjdd8ssbP8X1soF0iHvvSRhADdfN/jbj5n1uetnWhUE3pwyljLUEgfkutSiqeGB/HvcViHwc6DaYWbIen168/ygUX/BL8P4lvkh8TEhVx22KibuOjqMxP9E/6zzsKe5TXbtWUhGuurNqZUlkVOFsY8U3q3DNz9/Ax0gPWSSMhE5Dyc6BoAnNBH8E9ZB+fQRUZY0e8rKFfRsoJCVxgrNLiv6Y/i9RdqKOjl31PGGFwIlrP76sZblOu0H38DcgDvvomj7g1T5AVzUlPnQ+NRy1bSO+8J3s23QgX9jNkmrDTpnqbUA/2mwdeIKBGOOBSIE8OvwQx0gyp7vW9CZJzFRy7VXD1GfZapVB9foG1NvKMzjEUDZpKG9SfQ7UK0/pbxzkZywbtqUlbddqn9KPm/JWuM+x1GLjpZ2ZFAP83gv+f9CisVB6nX9foQKipERIeNqGgieGvdWoL6M6sFLv1HM/3rDyPN+79tHY36QRd2wM0L9OeRJjea5HzJum6lbWUfG0qK4GHlOw9GLlzSWz2+ykSDMC0Ntdc2r1+cXoBVjhJu1kEU2uU2bub4w/DQQQPv1VMzuJarIfJtFB6HGu8//Hi//9Gz//oj3//0UzYVWME90axkJoCq5AJrOZka6pBopv5DDvH/b8Ia1CV+7LivhXfDSJ540vJ2QmOb+FlEBTvB8eMJPp/zOTXamU+qY0mdc7oryRZP44x+7WZpQgEXC+A4js/E7JAyFrm/gs+HaCbFge7TnVVB+Jxwq01OXuvCJA2fq7XHt5V/iJ33A0efCBhLVlqmJb8hxh/LwgxB3BdzbdDm2uly9VYMLgZxdqPhhblTMcZwq0na6sBAAA==',
      'data:image/webp;base64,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',
      'data:image/webp;base64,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',
      'data:image/webp;base64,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'] },
    // Kendi çıkartmalarımız
    { title: 'Çıkartmalar', prefix: 's', urls: [
      'data:image/webp;base64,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',
      'data:image/webp;base64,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'] },
  ];
  const AVATARS = {};
  for (const s of AVATAR_SETS) s.urls.forEach((url, i) => { AVATARS[s.prefix + (i + 1)] = url; });
  // Kişinin avatar resmi (yoksa ''): kendimiz için ayardan, diğerleri için sunucunun listesinden
  function avatarUrl(name, isMe) {
    if (isMe) return AVATARS[cfg.avatar] || '';
    const i = (status.names || []).indexOf(name);
    return AVATARS[(status.avatars || [])[i]] || '';
  }
  function avatarEl(name, isMe, cls = 'avatar') {
    const el = document.createElement('span');
    el.className = cls;
    const url = avatarUrl(name, isMe);
    if (url) {
      const img = document.createElement('img');
      img.src = url;
      img.alt = '';
      img.onerror = () => { img.remove(); el.textContent = initial(name); };
      el.appendChild(img);
    } else el.textContent = initial(name);
    return el;
  }
  const initial = (name) => (name || '?').trim().charAt(0).toLocaleUpperCase('tr');

  const EMOJI_ONLY = /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|‍|️|⃣)+$/u;
  const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let unread = 0;

  // 1-3 emojiden oluşan mesaj = tepki: büyük gösterilir ve ekranda uçar
  function isReaction(text) {
    const t = text.replace(/\s+/g, '');
    if (!t || !EMOJI_ONLY.test(t)) return false;
    return [...graphemes.segment(t)].length <= 3;
  }

  function sendChat(text, inputId = 'msg') {
    const fromInput = text === undefined;
    text = (fromInput ? $(inputId).value : text).trim().slice(0, 300);
    if (!text || !inRoom()) return;
    // Oynatıcıdaysak mesaja videonun o anki konumu eklenir; tıklanınca oraya sarılır
    // Video yüklenmeden konum 0'dır; o zaman zaman damgası eklenmez
    const t = video && video.readyState >= 1 && isPlayer(location.hash) && !isReaction(text) ? video.currentTime : null;
    const href = videoHref || location.hash;
    post({ type: 'chat', text, t, href });
    addMsg({ mine: true, by: cfg.name || 'Sen', text, t, href, onScreen: inputId === 'quick-msg' });
    if (fromInput) $(inputId).value = '';
  }

  function addMsg({ mine, by, text, t = null, href = '', onScreen = !mine }) {
    const log = $('log');
    const prev = log.lastElementChild;
    const big = isReaction(text);
    const row = document.createElement('div');
    row.className = `msg ${mine ? 'mine' : 'theirs'}${big ? ' big' : ''}`;
    row.dataset.by = by;
    // WhatsApp düzeni: benimkiler sağda, diğerleri solda. İsim sadece diğerlerinde ve art arda mesajların ilkinde.
    const first = !(prev && prev.classList.contains('msg') && prev.classList.contains(mine ? 'mine' : 'theirs') && prev.dataset.by === by);
    if (first) row.classList.add('first');
    if (!mine && first) {
      const name = document.createElement('div');
      name.className = 'by';
      name.append(avatarEl(by, false, 'mini-avatar'), by);
      row.appendChild(name);
    }
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    const body = document.createElement('span');
    body.textContent = text;
    bubble.appendChild(body);
    // Zaman balonun sağ altında; tıklanınca herkes o ana sarılır
    if (Number.isFinite(t) && t > 0) {
      const ts = document.createElement('button');
      ts.className = 'ts';
      ts.textContent = fmt(t);
      ts.title = 'Bu ana sar (herkeste)';
      ts.addEventListener('click', () => seekToMsg(t, href));
      bubble.appendChild(ts);
    }
    row.appendChild(bubble);
    append(row);
    if (big) float(text);
    // Panel açıkken mesaj zaten panelde görünüyor; video üstüne ikinci kopya çıkmaz
    else if (onScreen && prefs.showBubbles && !panelOpen) showBubble(by, text, mine);
    if (!mine) notify(`${by}: ${text}`, { quiet: true });
  }

  // Zaman damgasına tıklama: aynı içerikteysek o ana sar ve odaya gönder
  function seekToMsg(t, href) {
    if (!video || !isPlayer(location.hash)) { toast('Zamana gitmek için önce videoyu aç.'); return; }
    if (href && contentKey(href) && contentKey(href) !== contentKey(videoHref || location.hash)) {
      toast('Bu mesaj başka bir içerikte yazıldı.');
      return;
    }
    video.currentTime = t;
    sendState(); // masaüstünde (mpv) programla sarma olay üretmez; odaya biz bildiririz
  }

  // sync: oynatma olayları (durdurdu, sardı, hız). Art arda gelenler sohbeti boğmasın diye son satır güncellenir.
  function sys(text, { sync = false } = {}) {
    const last = $('log').lastElementChild;
    if (sync && last && last.classList.contains('sync')) { last.textContent = text; return; }
    const row = document.createElement('div');
    row.className = 'sys' + (sync ? ' sync' : '');
    row.textContent = text;
    append(row);
  }

  function append(el) {
    const log = $('log');
    const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    log.appendChild(el);
    while (log.childElementCount > 200) log.firstElementChild.remove();
    if (stick) log.scrollTop = log.scrollHeight;
  }

  function clearLog() {
    $('log').replaceChildren();
  }

  function float(emoji) {
    const el = document.createElement('div');
    el.className = 'reaction';
    el.textContent = emoji;
    el.style.setProperty('--x', `${Math.round(Math.random() * 60 - 30)}px`);
    layoutOverlays();
    $('reactions').appendChild(el);
    setTimeout(() => el.remove(), 2600);
    maybeRain(emoji);
  }

  // Tepki yağmuru: aynı emoji 3 saniye içinde 3 kez gelirse (kimden olursa olsun) ekrana emoji yağar.
  // Her iki taraf aynı mesajları aldığı için yağmur ikisinde de kendiliğinden olur.
  const RAIN_HITS = 3, RAIN_WINDOW = 3000, RAIN_COOLDOWN = 4000;
  let rainHits = [];
  let rainUntil = 0;
  function maybeRain(emoji) {
    const now = Date.now();
    rainHits = rainHits.filter((h) => now - h.at < RAIN_WINDOW && h.emoji === emoji);
    rainHits.push({ emoji, at: now });
    if (rainHits.length < RAIN_HITS || now < rainUntil) return;
    rainHits = [];
    rainUntil = now + RAIN_COOLDOWN;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    for (let i = 0; i < 28; i++) {
      const d = document.createElement('div');
      d.className = 'rain';
      d.textContent = emoji;
      d.style.left = `${Math.random() * 96}vw`;
      d.style.fontSize = `${28 + Math.random() * 28}px`;
      d.style.animationDelay = `${Math.random() * 1200}ms`;
      d.style.animationDuration = `${1800 + Math.random() * 1200}ms`;
      shadow.querySelector('.ui').appendChild(d);
      setTimeout(() => d.remove(), 4400);
    }
  }

  // Panel kapalıyken başlatıcının altında kısa bildirim (quiet: sadece okunmamış sayacı).
  // sync: oynatma olayı; okunmamış sayılmaz, art arda gelenler tek balonu günceller.
  function notify(text, { quiet = false, sync = false } = {}) {
    if (panelOpen) return;
    if (!sync) { unread += 1; renderLauncher(); }
    if (quiet) return;
    const box = $('toasts');
    const last = box.lastElementChild;
    const el = sync && last && last.classList.contains('sync') ? last : document.createElement('div');
    el.className = 'toast' + (sync ? ' sync' : '');
    el.textContent = text.length > 90 ? text.slice(0, 89) + '…' : text;
    clearTimeout(el.timer);
    if (!el.isConnected) box.appendChild(el);
    while (box.childElementCount > 3) box.firstElementChild.remove();
    el.timer = setTimeout(() => el.remove(), 4000);
  }

  // Sohbet mesajı videonun üstünde (sağda) emoji tepkileri gibi belirir; uzunluğa göre 3-6 sn kalır
  function showBubble(by, text, mine) {
    layoutOverlays();
    const box = $('bubbles');
    const el = document.createElement('div');
    el.className = 'bubble-on' + (mine ? ' mine' : '');
    el.dataset.by = by;
    const body = document.createElement('div');
    body.className = 'bubble-text';
    body.textContent = text;
    el.appendChild(body);
    box.appendChild(el);
    while (box.childElementCount > 4) box.firstElementChild.remove();
    nameBubbles(box);
    const ms = Math.min(6000, Math.max(3000, 2500 + text.length * 60));
    setTimeout(() => {
      el.classList.add('out');
      nameBubbles(box);
      setTimeout(() => el.remove(), 320);
    }, ms);
  }

  // Paneldeki gibi: kendi mesajında isim yok; aynı kişinin art arda mesajlarında isim sadece ilkinde.
  // Baştaki isimli balon kaybolursa isim sıradakine geçer.
  function nameBubbles(box) {
    let prev = null;
    for (const b of box.children) {
      if (b.classList.contains('out')) continue;
      const mine = b.classList.contains('mine');
      const first = !(prev && prev.dataset.by === b.dataset.by && prev.classList.contains('mine') === mine);
      if (!mine && first && !b.querySelector('.bubble-by')) {
        const name = document.createElement('div');
        name.className = 'bubble-by';
        name.append(avatarEl(b.dataset.by, false, 'mini-avatar'), b.dataset.by);
        b.prepend(name);
      }
      prev = b;
    }
  }

  // ---------- Sohbet tercihleri (kişiye özel) ----------
  const prefs = { showBubbles: true, sound: false };
  chrome.storage.local.get(['showBubbles', 'sound']).then((d) => {
    prefs.showBubbles = d.showBubbles !== false;
    prefs.sound = !!d.sound;
    renderPrefs();
  });
  function renderPrefs() {
    $('opt-bubbles').checked = prefs.showBubbles;
    $('opt-sound').checked = prefs.sound;
  }

  // Yeni mesaj sesi: kısa, yumuşak iki notalı "ding" (dosya gerekmez)
  let audioCtx = null;
  function ding() {
    try {
      audioCtx = audioCtx || new AudioContext();
      const t0 = audioCtx.currentTime;
      [880, 1320].forEach((f, i) => {
        const o = audioCtx.createOscillator(), g = audioCtx.createGain();
        o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t0 + i * 0.09);
        g.gain.exponentialRampToValueAtTime(0.12, t0 + i * 0.09 + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.09 + 0.25);
        o.connect(g).connect(audioCtx.destination);
        o.start(t0 + i * 0.09);
        o.stop(t0 + i * 0.09 + 0.3);
      });
    } catch {}
  }

  // ---------- Yazıyor… ----------
  const typing = new Map(); // isim -> ne zamana kadar gösterilecek
  function showTyping(by) {
    typing.set(by, Date.now() + 3500);
    renderTyping();
    setTimeout(renderTyping, 3600);
  }
  function renderTyping() {
    const now = Date.now();
    for (const [n, until] of typing) if (until <= now) typing.delete(n);
    const names = [...typing.keys()];
    const text = !names.length ? '' : names.length === 1 ? `${names[0]} yazıyor…` : `${names.join(', ')} yazıyor…`;
    $('typing').textContent = text;
    $('typing').hidden = !text;
    $('quick-msg').placeholder = text || 'Mesaj yaz';
  }
  let typingSentAt = 0;
  function onTypingInput() {
    if (!inRoom() || Date.now() - typingSentAt < 2500) return;
    typingSentAt = Date.now();
    post({ type: 'typing' });
  }

  // Senkron kodu bunu çağırır: sohbete sistem satırı + panel kapalıysa bildirim
  function toast(text, opts = {}) {
    sys(text, opts);
    notify(text, opts);
  }

  // ---------- Mesajlar ----------
  function onMessage(msg) {
    if (msg.type !== 'tick') dlog('gelen', msg);
    // Başka odaya geçtik: önceki odanın oynat/durdur durumu yeni odaya uygulanmasın (aynı odaya yeniden bağlanınca korunur)
    if (msg.type === 'joined' && msg.room !== joinedRoom) { joinedRoom = msg.room; shared = null; pending = null; }
    switch (msg.type) {
      case 'status': {
        const was = status.state;
        status = msg.status;
        // Odadan çıkanların durumunu unut
        for (const name of [...presence.keys()]) if (!(status.names || []).includes(name)) presence.delete(name);
        if (status.state !== 'connected' || status.peers < 2) { presence.clear(); barrier(); }
        if (was !== 'error' && status.state === 'error' && status.error) sys(status.error);
        render();
        break;
      }
      case 'state': {
        // Odaya dönünce sunucu bizim eski durumumuzu "ilk durum" olarak geri yollayabiliyor; ona gitme
        if (msg.initial && cfg.name && msg.by === cfg.name && status.peers > 1) { dlog('kendi-eski-durumum', {}); break; }
        const key = contentKey(msg.href);
        const nav = msg.time < 0;
        const here = awaitingLoad ? roomKey : contentKey(location.hash);
        if (key && key !== here) {
          // İçerik açıldı, odaya yeni katıldık ya da biz de bir şey izliyoruz: aynı içeriğe geç.
          // Sadece göz atıyorsak (oynatıcı dışında) ve bu sıradan bir durumsa zorla açma.
          if (nav || msg.initial || here) {
            const direct = navTo(msg.href);
            notifiedKey = key;
            if (!direct) {
              toast(`${msg.by} farklı bir Stremio adresinde (${myShell === 'v4' ? 'web.stremio.com' : 'app.strem.io'}). İçeriğin sayfası açıldı, kaynak seçip oynat; senkron oradan devam eder. Aynı adresi kullanırsanız otomatik açılır.`);
            } else {
              toast(msg.initial ? `${msg.by} bir içerik izliyor, sende de açılıyor.` : `${msg.by} başka bir içerik açtı, sende de açılıyor.`);
            }
          } else if (notifiedKey !== key) {
            notifiedKey = key;
            toast(`${msg.by} başka bir içerik izliyor.`);
          }
        } else if (key) {
          roomKey = key;
        }
        if (nav) break;
        if (!msg.initial && !msg.force && !awaitingLoad) {
          const r = normRate(msg.rate);
          if (r && video && Math.abs(video.playbackRate - r) > 0.01) toast(`${msg.by} oynatma hızını ${fmtRate(r)} yaptı.`, { sync: true });
          else toast(describe(msg), { sync: true });
        }
        apply(msg);
        break;
      }
      case 'tick':
        onTick(msg);
        break;
      case 'ready':
        presence.set(msg.by, {
          loading: !!msg.loading,
          phase: msg.phase || (msg.loading ? 'loading' : ''),
          progress: Number.isFinite(msg.progress) ? msg.progress : null,
          info: msg.info || '',
          time: Number.isFinite(msg.time) ? msg.time + (msg.lat || 0) : NaN,
          at: Date.now(),
        });
        barrier();
        render();
        break;
      case 'peers':
        if (msg.joined) {
          toast(`${msg.joined} odaya katıldı.`);
          // Yeni gelen bizim konumumuzu ve hazır olma durumumuzu alsın
          if (video) setTimeout(() => sendState(true), 300);
          sentSig = '';
        }
        if (msg.renamed) {
          toast(`${msg.renamed.from} adını ${msg.renamed.to} olarak değiştirdi.`);
          const p = presence.get(msg.renamed.from);
          if (p) { presence.delete(msg.renamed.from); presence.set(msg.renamed.to, p); }
        }
        if (msg.left) {
          toast(`${msg.left} odadan ayrıldı.`);
          presence.delete(msg.left);
          barrier();
        }
        break;
      case 'chat':
        typing.delete(msg.by);
        renderTyping();
        addMsg({ mine: false, by: msg.by, text: msg.text, t: Number.isFinite(msg.t) ? msg.t : null, href: msg.href || '' });
        if (prefs.sound) ding();
        break;
      case 'fx':
        if (msg.kind === 'countdown') onRemoteCountdown(msg.by);
        break;
      case 'denied':
        // Sunucu oynatma değişikliğimizi reddetti (sadece sahip kontrol ediyor); arkasından odanın durumu gelip geri sarar
        if (Date.now() - (onMessage.deniedAt || 0) > 4000) toast(`Oynatmayı sadece ${msg.owner || 'oda sahibi'} kontrol ediyor.`);
        onMessage.deniedAt = Date.now();
        break;
      case 'typing':
        showTyping(msg.by);
        break;
    }
  }

  function describe(m) {
    if (video && Math.abs(video.currentTime - m.time) > 2) {
      const dir = m.time > video.currentTime ? 'ileri sardı' : 'geri sardı';
      return `${m.by} ${fmt(m.time)} konumuna ${dir}${m.paused ? ' (durdurulmuş)' : ''}.`;
    }
    return `${m.by} ${m.paused ? 'durdurdu' : 'oynattı'}, ${fmt(m.time)}.`;
  }

  function fmt(t) {
    t = Math.max(0, Math.floor(t));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
  }

  // ---------- Arayüz ----------
  // Tasarım: Hallmark kuralları, "Dusk" teması (OKLCH token'lar, tek accent, tek gölge, emoji ikon değil SVG)
  const ICON = {
    people: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 19v-1.5a3.5 3.5 0 0 0-3.5-3.5h-5A3.5 3.5 0 0 0 4 17.5V19"/><circle cx="10" cy="7.5" r="3.5"/><path d="M20 19v-1.5a3.5 3.5 0 0 0-2.5-3.35M15.5 4.15a3.5 3.5 0 0 1 0 6.7"/></svg>',
    close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M15 9V6.5A2.5 2.5 0 0 0 12.5 4h-6A2.5 2.5 0 0 0 4 6.5v6A2.5 2.5 0 0 0 6.5 15H9"/></svg>',
    smile: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M8.5 14a4 4 0 0 0 7 0"/><path d="M9 9.5h.01M15 9.5h.01" stroke-width="2.4"/></svg>',
    send: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h13M13 6l6 6-6 6"/></svg>',
    grip: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01" stroke-width="3"/></svg>',
    link: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1"/><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1"/></svg>',
    check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    sliders: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg>',
  };

  const host = document.createElement('div');
  host.id = 'stremio-sync-root';
  host.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      /* Hallmark · checked: 2026-11-21 · genre: modern-minimal · theme: brand (Stremio) · shape: app screen · scope: app · signature: kim-nerede çizgisi · built: the project · redesign: restyle */
      /* Not: 30a emoji seçicide yanlış alarm; oradaki emoji ikon değil, gönderilen mesajın kendisi. */
      :host { all: initial; }
      /* Token bloğu: gölge DOM'da :root yok, .ui data-theme taşır. Stremio'nun tema değişkenleri sayfadan miras gelir. */
      [data-theme] {
        --color-base: var(--modal-background-color, rgb(15, 13, 32));
        --color-ink: var(--foreground-color-primary, rgb(235, 233, 240));
        --color-paper: var(--color-base);
        --color-paper-2: color-mix(in srgb, white 4%, var(--color-base));
        --color-paper-3: color-mix(in srgb, white 8%, var(--color-base));
        --color-ink-2: var(--foreground-color-secondary, rgb(202, 196, 208));
        --color-muted: color-mix(in srgb, var(--color-ink) 58%, var(--color-base));
        --color-rule: color-mix(in srgb, white 9%, var(--color-base));
        --color-edge: color-mix(in srgb, var(--color-ink) 32%, var(--color-base)); /* alan kenarı: 3:1 */
        --color-accent: var(--accent-color, #7b5bf5);
        /* Yazı taşıyan mor dolgular bir ton koyu: beyaz yazı 4.5:1 geçsin (Stremio moru odak ve işaretlerde aynen) */
        --color-accent-fill: color-mix(in srgb, var(--color-accent) 84%, black);
        --color-accent-hi: color-mix(in srgb, var(--color-accent) 92%, black);
        --color-selection: color-mix(in srgb, var(--color-accent) 45%, transparent);
        --color-accent-ink: rgb(250, 249, 252);
        --color-focus: var(--color-accent);
        --color-live: var(--success-color, rgb(34, 179, 101));
        --color-wait: var(--warning-color, rgb(220, 151, 24));
        --color-error: var(--danger-color, rgb(232, 72, 72));
        --overlay: color-mix(in srgb, var(--color-base) 78%, transparent); /* video üstü okunurluk */
        --overlay-soft: color-mix(in srgb, var(--color-base) 50%, transparent);
        --overlay-faint: color-mix(in srgb, var(--color-base) 8%, transparent);
        --hairline-video: rgb(255 255 255 / 0.05);  /* video üstü balonların ince kenarı */
        --hairline-faint: rgb(255 255 255 / 0.03);
        --wash: rgb(255 255 255 / 0.08);            /* renkli yüzey üstünde üzerine gelme */
        --shade: rgb(0 0 0 / 0.55);                 /* panelin parlak afişlerden ayrışması için tek gölge */
        --scrim: rgb(0 0 0 / 0.4);                  /* 3-2-1 arkasındaki karartma */
        --text-shadow-video: 0 1px 2px rgb(0 0 0 / 0.6);
        --color-mine: color-mix(in srgb, var(--color-accent) 30%, var(--color-base));
        --font-body: PlusJakartaSans, "Inter", ui-sans-serif, system-ui, "Segoe UI", sans-serif;
        --text-xs: 12px; --text-sm: 13px; --text-md: 14px; --text-lg: 16px;
        --space-3xs: 2px; --space-2xs: 4px; --space-xs: 8px; --space-sm: 12px; --space-md: 16px; --space-lg: 24px;
        --launcher-top: 96px; /* Stremio'nun üst çubuğu (88px) altında; düğme çubuktaysa .in-header bunu yukarı çeker */
        --radius-card: 12px; --radius-inner: 8px; --radius-small: 6px;
        --control: 36px;
        --dur-micro: 120ms; --dur-short: 220ms; --dur-exit: 150ms;
        --ease-out: cubic-bezier(0.22, 1, 0.36, 1);
        --ease-in: cubic-bezier(0.55, 0, 1, 0.45);
      }
      /* Apple TV görünümü (masaüstü teması açıkken): nötr siyah, ana eylem beyaz dolgu + koyu yazı, kendi mesajın yarı saydam beyaz, SF Pro/Inter, daha yuvarlak köşe */
      [data-theme="tv"] {
        /* beyaz dolgunun yazısı koyu: dolgulu her öğe (.primary, .send, rozet, anahtar topu) accent-ink kullanır */
        --color-accent-fill: oklch(97% 0.003 260);
        --color-accent-ink: oklch(14% 0.004 260);
        --color-base: oklch(17% 0.005 260);
        --color-ink: oklch(97% 0.003 260);
        --color-ink-2: oklch(84% 0.005 260);
        --color-accent: oklch(97% 0.003 260);
        --color-accent-hi: oklch(88% 0.004 260);
        --color-selection: oklch(100% 0 0 / 0.18);
        --color-mine: color-mix(in srgb, white 16%, var(--color-base));
        --font-body: "SF Pro Text", -apple-system, "Inter", ui-sans-serif, system-ui, "Segoe UI", sans-serif;
        --radius-card: 20px; --radius-inner: 12px; --radius-small: 8px;
      }
      .ui {
        font: 400 var(--text-md)/1.5 var(--font-body);
        color: var(--color-ink);
        font-synthesis: none;
        -webkit-font-smoothing: antialiased;
      }
      * { box-sizing: border-box; }
      [hidden] { display: none !important; }
      ::selection { background: var(--color-selection); }
      input { caret-color: var(--color-accent); }
      svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; flex: none; }
      button { font: inherit; color: inherit; border: 0; background: none; cursor: pointer; padding: 0; }
      button:focus-visible, summary:focus-visible { outline: 2px solid var(--color-focus); outline-offset: 2px; }
      /* Nokta sadece yedek başlatıcıda: orada yazı yok, odadaki bağlantı durumunun tek işareti */
      .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--color-muted); flex: none; }
      .dot.connected { background: var(--color-live); }
      .dot.connecting { background: var(--color-wait); }
      .dot.error { background: var(--color-error); }
      /* Durum yazısı: bağlantı sorunu ve bekleme renkle de ayrılır (nokta yerine) */
      .t2.error { color: var(--color-error); }
      .t2.wait { color: var(--color-wait); }

      /* Yedek başlatıcı (Stremio'nun üst çubuğu bulunamazsa): sadece ikon */
      .launcher {
        position: fixed; top: var(--launcher-top); right: var(--space-sm);
        display: flex; align-items: center; gap: var(--space-xs);
        height: var(--control); padding: 0 var(--space-sm);
        background: var(--color-paper); border-radius: var(--radius-inner); box-shadow: 0 0 0 1px var(--color-rule);
        color: var(--color-ink-2);
        transition: opacity var(--dur-short) var(--ease-out), background-color var(--dur-micro) var(--ease-out);
      }
      .launcher:hover { background: var(--color-paper-3); color: var(--color-ink); }
      .launcher.idle { opacity: 0; }
      .count {
        min-width: 18px; height: 18px; padding: 0 var(--space-2xs); border-radius: 9px;
        background: var(--color-accent-fill); color: var(--color-accent-ink);
        font-size: 11px; font-weight: 600; line-height: 18px; text-align: center; font-variant-numeric: tabular-nums;
      }

      .ui.in-header { --launcher-top: 28px; }
      .toasts { position: fixed; top: calc(var(--launcher-top) + 48px); right: var(--space-sm); display: flex; flex-direction: column; align-items: flex-end; gap: var(--space-xs); pointer-events: none; }
      .toast {
        max-width: 300px; padding: var(--space-xs) var(--space-sm); border-radius: var(--radius-inner);
        background: var(--color-paper-2); box-shadow: 0 0 0 1px var(--color-rule);
        font-size: var(--text-sm); color: var(--color-ink-2); text-wrap: pretty;
        animation: rise var(--dur-short) var(--ease-out);
      }

      /* Panel: düz yüzey, bir ince çizgi, tek ve hafif gölge (parlak afişlerin üstünde ayrışsın) */
      .panel {
        position: fixed; top: calc(var(--launcher-top) + 48px); right: var(--space-sm);
        width: min(352px, calc(100% - 24px)); height: min(600px, calc(100% - var(--launcher-top) - 64px));
        display: flex; flex-direction: column;
        background: var(--color-paper); color: var(--color-ink); border-radius: var(--radius-card);
        box-shadow: 0 0 0 1px var(--color-rule), 0 16px 40px -16px var(--shade);
        overflow: hidden;
        opacity: 0; transform: translateY(-4px); visibility: hidden; pointer-events: none;
        transition: opacity var(--dur-exit) var(--ease-in), transform var(--dur-exit) var(--ease-in), visibility 0s linear var(--dur-exit);
      }
      .panel.open {
        opacity: 1; transform: none; visibility: visible; pointer-events: auto;
        transition: opacity var(--dur-short) var(--ease-out), transform var(--dur-short) var(--ease-out), visibility 0s;
      }

      .head { display: flex; align-items: center; gap: var(--space-sm); padding: var(--space-sm) var(--space-xs) var(--space-sm) var(--space-md); border-bottom: 1px solid var(--color-rule); }
      .head-text { flex: 1; min-width: 0; }
      .t1 { font-size: var(--text-lg); font-weight: 600; letter-spacing: -0.01em; line-height: 1.3; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .t2 { display: flex; align-items: center; gap: var(--space-2xs); font-size: var(--text-sm); color: var(--color-muted); }
      .t2 span:last-child { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .icon-btn {
        position: relative; width: var(--control); height: var(--control); display: grid; place-items: center; flex: none;
        border-radius: var(--radius-inner); color: var(--color-muted);
        transition: background-color var(--dur-micro) var(--ease-out), color var(--dur-micro) var(--ease-out);
      }
      .icon-btn:hover { background: var(--color-paper-3); color: var(--color-ink); }
      .icon-btn[aria-expanded="true"] { color: var(--color-ink); background: var(--color-paper-3); }

      /* Lobi */
      .lobby { padding: var(--space-md); display: flex; flex-direction: column; gap: var(--space-md); overflow-y: auto; }
      .lead { margin: 0; color: var(--color-ink-2); text-wrap: pretty; }
      .note { margin: 0; font-size: var(--text-sm); color: var(--color-muted); text-wrap: pretty; }
      .field { display: flex; flex-direction: column; gap: var(--space-2xs); font-size: var(--text-sm); color: var(--color-ink-2); }
      .adv { border-top: 1px solid var(--color-rule); padding-top: var(--space-sm); display: flex; flex-direction: column; gap: var(--space-xs); }
      .adv summary { cursor: pointer; width: fit-content; border-radius: var(--radius-small); font-size: var(--text-sm); color: var(--color-muted); }
      .adv summary:hover { color: var(--color-ink-2); }
      .adv[open] summary { margin-bottom: var(--space-2xs); }
      .row { display: flex; gap: var(--space-xs); }
      .row input { flex: 1; min-width: 0; }
      #code-error { color: var(--color-error); }

      /* Alanlar: kenar kalınlığı hiç değişmez, odak halkası içeride */
      input:not([type="checkbox"]) {
        font: inherit; font-size: var(--text-md); color: var(--color-ink);
        height: var(--control); padding: 0 var(--space-sm); border-radius: var(--radius-inner);
        background: var(--color-paper); border: 1px solid var(--color-edge);
        outline: 2px solid transparent; outline-offset: -2px;
        transition: background-color var(--dur-micro) var(--ease-out), border-color var(--dur-micro) var(--ease-out);
      }
      input:not([type="checkbox"]):hover { background: var(--color-paper-2); }
      input:not([type="checkbox"]):focus-visible { outline-color: var(--color-focus); border-color: var(--color-ink-2); }
      input[readonly] { background: var(--color-paper-2); color: var(--color-ink-2); border-color: var(--color-rule); }
      input::placeholder { color: var(--color-muted); }

      .primary {
        height: 40px; border-radius: var(--radius-inner);
        background: var(--color-accent-fill); color: var(--color-accent-ink); font-weight: 600;
        transition: background-color var(--dur-micro) var(--ease-out), transform var(--dur-micro) var(--ease-out);
      }
      .primary:hover { background: var(--color-accent-hi); }
      .primary:active { transform: translateY(1px); }
      .secondary {
        display: flex; align-items: center; gap: var(--space-xs); height: var(--control); padding: 0 var(--space-sm);
        border-radius: var(--radius-inner); box-shadow: inset 0 0 0 1px var(--color-edge);
        font-size: var(--text-sm); font-weight: 600; white-space: nowrap; color: var(--color-ink);
        transition: background-color var(--dur-micro) var(--ease-out);
      }
      .secondary:hover { background: var(--color-paper-3); }
      .secondary:active { transform: translateY(1px); }
      .secondary:disabled { opacity: 0.55; cursor: not-allowed; }
      .secondary svg { width: 16px; height: 16px; }

      /* Oda bilgisi */
      .room { flex: 1; min-height: 0; display: flex; flex-direction: column; position: relative; }
      /* İmza: "kim nerede" çizgisi. İnce bir ray, izlenen kısım hafif dolu, üstünde herkesin avatarı */
      .track { position: relative; height: 40px; border-bottom: 1px solid var(--color-rule); }
      .rail { position: absolute; left: var(--space-md); right: var(--space-md); top: 50%; height: 2px; margin-top: -1px; border-radius: 1px; background: var(--color-rule); overflow: hidden; }
      .rail i { display: block; width: 100%; height: 100%; background: var(--color-edge); transform-origin: left; }
      #track-marks { position: absolute; inset: 0 var(--space-md); }
      .mark { position: absolute; top: 50%; transform: translate(-50%, -50%); line-height: 0; }
      .mark .mini-avatar { width: 22px; height: 22px; font-size: 10px; box-shadow: 0 0 0 2px var(--color-paper); }
      .mark.me .mini-avatar { box-shadow: 0 0 0 2px var(--color-paper), 0 0 0 4px var(--color-accent); }
      .mark.loading { opacity: 0.55; }

      /* Başlıktaki avatar yığını: üst üste binen küçük avatarlar */
      .stack { display: flex; flex: none; }
      .stack .mini-avatar { width: 28px; height: 28px; font-size: var(--text-xs); box-shadow: 0 0 0 2px var(--color-paper); }
      .stack .mini-avatar + .mini-avatar { margin-left: calc(-1 * var(--space-xs)); }
      .head .icon-btn + .icon-btn { margin-left: calc(-1 * var(--space-2xs)); }
      /* Oda sayfası: sohbetin üstüne açılır */
      .sheet {
        position: absolute; inset: 0; z-index: 9; overflow-y: auto; padding: var(--space-xs) 0 var(--space-md);
        background: var(--color-paper); scrollbar-width: thin; scrollbar-color: var(--color-rule) transparent;
        animation: rise var(--dur-short) var(--ease-out);
      }
      .sheet-block { padding: var(--space-sm) var(--space-md) 0; border-top: 1px solid var(--color-rule); }
      .sheet-foot { padding: var(--space-xs) var(--space-sm) 0; border-top: 1px solid var(--color-rule); }
      .people { list-style: none; margin: 0; padding: 0 var(--space-md) var(--space-xs); display: flex; flex-direction: column; gap: var(--space-2xs); }
      .person { display: grid; grid-template-columns: 28px minmax(0, 1fr) auto; align-items: center; column-gap: var(--space-sm); min-height: 40px; }
      .avatar { width: 28px; height: 28px; border-radius: 50%; display: grid; place-items: center; background: var(--color-paper-3); color: var(--color-ink-2); font-size: var(--text-xs); font-weight: 600; }
      .pmain { min-width: 0; }
      .pname { display: flex; align-items: baseline; gap: var(--space-xs); min-width: 0; font-size: var(--text-md); font-weight: 600; line-height: 1.3; }
      .pname > :first-child { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .you, .tag { flex: none; font-size: var(--text-xs); font-weight: 400; color: var(--color-muted); }
      .pinfo { font-size: var(--text-xs); color: var(--color-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
      .pstate { display: flex; align-items: center; gap: var(--space-xs); font-size: var(--text-sm); color: var(--color-muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
      .bar { grid-column: 2 / 4; height: 2px; margin-top: var(--space-2xs); border-radius: 1px; background: var(--color-rule); overflow: hidden; }
      .bar i { display: block; height: 100%; background: var(--color-wait); transform-origin: left; transition: transform var(--dur-short) var(--ease-out); }
      .invite { display: flex; gap: var(--space-xs); padding: var(--space-xs) var(--space-md); }
      .invite input { flex: 1; min-width: 0; font-size: var(--text-sm); }
      .foot { display: flex; align-items: center; gap: var(--space-2xs); padding: var(--space-2xs) var(--space-sm) var(--space-xs) var(--space-md); font-size: var(--text-sm); color: var(--color-muted); }
      .foot .me { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .foot input { height: 32px; font-size: var(--text-sm); flex: 1; min-width: 0; }
      .text-btn {
        height: 32px; padding: 0 var(--space-xs); border-radius: var(--radius-small);
        font-size: var(--text-sm); color: var(--color-ink-2);
        transition: background-color var(--dur-micro) var(--ease-out), color var(--dur-micro) var(--ease-out);
      }
      .text-btn:hover { background: var(--color-paper-3); color: var(--color-ink); }
      .text-btn.danger { color: var(--color-error); }

      /* Ayarlar: anahtar (switch) = aynı sözleşmeli checkbox */
      .opts { display: flex; flex-direction: column; padding: var(--space-2xs) var(--space-md) var(--space-xs); border-top: 1px solid var(--color-rule); }
      .opt { display: flex; align-items: center; justify-content: space-between; gap: var(--space-sm); min-height: 36px; font-size: var(--text-sm); color: var(--color-ink-2); cursor: pointer; }
      .opts .note { padding: var(--space-xs) 0 var(--space-2xs); }
      .switch {
        appearance: none; -webkit-appearance: none; position: relative; flex: none; margin: 0; cursor: pointer;
        width: 32px; height: 18px; border-radius: 9px; background: var(--color-paper-3); box-shadow: inset 0 0 0 1px var(--color-edge);
        transition: background-color var(--dur-micro) var(--ease-out), box-shadow var(--dur-micro) var(--ease-out);
      }
      .switch::before {
        content: ""; position: absolute; top: 3px; left: 3px; width: 12px; height: 12px; border-radius: 50%;
        background: var(--color-ink-2); transition: transform var(--dur-short) var(--ease-out), background-color var(--dur-micro) var(--ease-out);
      }
      .switch:checked { background: var(--color-accent); box-shadow: none; }
      .switch:checked::before { transform: translateX(14px); background: var(--color-accent-ink); }
      .switch:focus-visible { outline: 2px solid var(--color-focus); outline-offset: 2px; }

      /* Sohbet: WhatsApp düzeni. Benimkiler sağda (moruna hafif boyalı), diğerleri solda; zaman balonun sağ altında */
      .log {
        flex: 1; min-height: 0; overflow-y: auto; padding: var(--space-sm) var(--space-sm);
        display: flex; flex-direction: column; gap: var(--space-3xs);
        scrollbar-width: thin; scrollbar-color: var(--color-rule) transparent; overscroll-behavior: contain;
      }
      .msg { display: flex; flex-direction: column; max-width: 82%; animation: rise var(--dur-short) var(--ease-out); }
      .msg.first { margin-top: var(--space-xs); }
      .msg.theirs { align-self: flex-start; align-items: flex-start; }
      .msg.mine { align-self: flex-end; align-items: flex-end; }
      .by { display: flex; align-items: center; gap: var(--space-2xs); margin: 0 0 var(--space-2xs) var(--space-3xs); font-size: var(--text-xs); font-weight: 600; color: var(--color-ink-2); }
      .by .mini-avatar { width: 16px; height: 16px; font-size: 9px; }
      .bubble {
        display: flex; flex-wrap: wrap; align-items: flex-end; column-gap: var(--space-xs);
        max-width: 100%; padding: var(--space-xs) var(--space-sm); border-radius: var(--radius-card);
        overflow-wrap: anywhere; white-space: pre-wrap; text-wrap: pretty; color: var(--color-ink);
      }
      .bubble > span { flex: 1 1 auto; min-width: 0; }
      .theirs .bubble { background: var(--color-paper-3); }
      .mine .bubble { background: var(--color-mine); }
      .pstate.live { color: var(--color-live); }
      .pstate.wait { color: var(--color-wait); }
      .theirs.first .bubble { border-top-left-radius: 4px; }
      .mine.first .bubble { border-top-right-radius: 4px; }
      .msg.big .bubble { background: none; padding: 0 var(--space-3xs); font-size: 30px; line-height: 1.2; }
      .ts {
        margin: 0 calc(-1 * var(--space-2xs)) calc(-1 * var(--space-3xs)) auto; padding: 0 var(--space-2xs); border-radius: 4px;
        font-size: 11px; line-height: 18px; color: var(--color-muted); font-variant-numeric: tabular-nums;
        transition: color var(--dur-micro) var(--ease-out), background-color var(--dur-micro) var(--ease-out);
      }
      .mine .ts { color: color-mix(in srgb, var(--color-ink) 70%, transparent); }
      .ts:hover { color: var(--color-ink); background: var(--wash); }
      .sys { align-self: center; max-width: 90%; margin: var(--space-sm) 0 var(--space-2xs); text-align: center; font-size: var(--text-xs); color: var(--color-muted); text-wrap: balance; }
      .typing { padding: 0 var(--space-md) var(--space-2xs); font-size: var(--text-xs); color: var(--color-muted); }
      /* Henüz mesaj yoksa ne yapılacağını söyle */
      .log:not(:has(.msg))::after { content: "Henüz mesaj yok. Bir şey yaz; zaman damgası videonun o anına götürür."; align-self: center; max-width: 90%; margin-top: var(--space-sm); text-align: center; font-size: var(--text-sm); color: var(--color-muted); text-wrap: balance; }
      .quickbox:not(:hover):not(:focus-within) input::placeholder { color: transparent; }

      /* Emoji seçici: panelde yazma alanının üstünde bir kuyu */
      .picker {
        position: absolute; left: var(--space-sm); right: var(--space-sm); bottom: 60px; z-index: 10;
        padding: var(--space-sm); border-radius: var(--radius-inner);
        background: var(--color-paper-2); box-shadow: 0 0 0 1px var(--color-rule);
        animation: rise var(--dur-short) var(--ease-out);
      }
      .picker-label { font-size: var(--text-xs); color: var(--color-muted); margin: 0 0 var(--space-xs) var(--space-3xs); }
      .quick { display: flex; justify-content: space-between; margin-bottom: var(--space-sm); padding-bottom: var(--space-sm); border-bottom: 1px solid var(--color-rule); }
      .grid { display: grid; grid-template-columns: repeat(8, minmax(0, 1fr)); gap: var(--space-3xs); }
      .e {
        height: 34px; border-radius: var(--radius-small); font-size: 20px; line-height: 1;
        transition: background-color var(--dur-micro) var(--ease-out), transform var(--dur-micro) var(--ease-out);
      }
      .quick .e { width: 40px; height: 40px; font-size: 24px; }
      .e:hover { background: var(--color-paper-3); }
      .e:active { transform: scale(0.92); }

      .composer { display: flex; align-items: center; gap: var(--space-xs); padding: var(--space-xs) var(--space-sm) var(--space-sm); }
      .composer input { flex: 1; min-width: 0; }
      .send {
        width: var(--control); height: var(--control); display: grid; place-items: center; flex: none; border-radius: var(--radius-inner);
        background: var(--color-accent-fill); color: var(--color-accent-ink);
        transition: background-color var(--dur-micro) var(--ease-out), transform var(--dur-micro) var(--ease-out);
      }
      .send:hover { background: var(--color-accent-hi); }
      .send:active { transform: translateY(1px); }
      .send svg { width: 16px; height: 16px; stroke-width: 2; }

      /* Avatarlar */
      .avatar, .mini-avatar { overflow: hidden; flex: none; }
      .avatar img, .mini-avatar img { width: 100%; height: 100%; display: block; object-fit: cover; }
      .avatar-btn { position: relative; padding: 0; border-radius: 50%; flex: none; }
      .avatar-btn .avatar { transition: box-shadow var(--dur-micro) var(--ease-out); }
      .avatar-btn:hover .avatar { box-shadow: 0 0 0 2px var(--color-edge); }
      .mini-avatar { width: 20px; height: 20px; border-radius: 50%; display: inline-grid; place-items: center; background: var(--color-paper-3); font-size: 10px; font-weight: 600; }
      .avpick {
        position: absolute; inset: 0; z-index: 11; overflow-y: auto; padding: var(--space-sm) var(--space-md) var(--space-md);
        background: var(--color-paper); animation: rise var(--dur-short) var(--ease-out);
      }
      .avpick-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: var(--space-xs); font-size: var(--text-lg); font-weight: 600; }
      .avgrid { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: var(--space-xs); margin-bottom: var(--space-md); }
      .av { aspect-ratio: 1; padding: var(--space-3xs); border-radius: var(--radius-inner); transition: background-color var(--dur-micro) var(--ease-out); }
      .av img { width: 100%; height: 100%; display: block; border-radius: var(--radius-small); }
      .av:hover { background: var(--color-paper-3); }
      .av.on { box-shadow: 0 0 0 2px var(--color-accent); }

      /* Video üstü: hızlı kutu, ekrandaki mesajlar, tepkiler. Okunurluk için yarı saydam koyu zemin (bulanıklık yok) */
      .reactions { position: fixed; right: 380px; bottom: 170px; width: 0; height: 0; pointer-events: none; z-index: 2; }
      .reactions.wide { right: 72px; }
      .reaction { position: absolute; bottom: 0; left: var(--x); font-size: 44px; line-height: 1; opacity: 0; animation: float 2400ms var(--ease-out) forwards; }
      .quickbox {
        position: fixed; right: var(--space-lg); bottom: 104px; width: min(320px, calc(100% - 48px));
        display: flex; align-items: center; gap: var(--space-2xs); padding: var(--space-2xs);
        border-radius: var(--radius-card);
        /* Dinlenirken neredeyse görünmez: videoyu örtmesin; fare gelince ya da yazarken belirir */
        background: color-mix(in srgb, var(--color-base) 8%, transparent);
        box-shadow: 0 0 0 1px var(--hairline-faint);
        opacity: 0.45;
        transition: opacity var(--dur-short) var(--ease-out), background-color var(--dur-short) var(--ease-out), box-shadow var(--dur-short) var(--ease-out);
      }
      .quickbox:hover, .quickbox:focus-within { opacity: 1; background: var(--overlay); box-shadow: 0 0 0 1px var(--color-rule); }
      .quickbox:focus-within { box-shadow: 0 0 0 1px var(--color-edge); }
      .quickbox.idle:not(:focus-within):not(:hover) { opacity: 0; }
      .quickbox.dragging, .quickbox.dragging .grip { cursor: grabbing; transition: none; }
      .grip {
        width: 20px; height: var(--control); flex: none; display: grid; place-items: center;
        color: var(--color-ink-2); cursor: grab; touch-action: none; user-select: none;
        opacity: 0.4; transition: opacity var(--dur-short) var(--ease-out);
      }
      .grip svg { width: 16px; height: 16px; }
      .q-emoji, .quickbox .send { opacity: 0.4; transition: opacity var(--dur-short) var(--ease-out), background-color var(--dur-micro) var(--ease-out); }
      .quickbox:hover :is(.grip, .q-emoji, .send), .quickbox:focus-within :is(.grip, .q-emoji, .send) { opacity: 1; }
      .quickbox input {
        flex: 1; min-width: 0; height: var(--control); padding: 0 var(--space-2xs); border: 0; background: transparent; outline: none;
        font-size: var(--text-md); color: var(--color-ink); text-shadow: var(--text-shadow-video);
      }
      .quickbox input:hover { background: transparent; }
      .qpicker { left: 0; right: 0; bottom: calc(100% + var(--space-xs)); }
      .bubbles {
        position: fixed; right: 380px; bottom: 170px; width: min(400px, calc(100% - 48px));
        display: flex; flex-direction: column; align-items: flex-end; gap: var(--space-xs); pointer-events: none;
      }
      .bubbles.wide { right: var(--space-lg); }
      .bubble-on {
        max-width: 100%; padding: var(--space-xs) var(--space-sm); border-radius: var(--radius-inner);
        background: var(--overlay-soft); box-shadow: 0 0 0 1px var(--hairline-video);
        text-shadow: var(--text-shadow-video);
        animation: bubble-in 300ms var(--ease-out);
        transition: opacity 220ms var(--ease-in), transform 220ms var(--ease-in);
      }
      .bubble-on.out { animation: bubble-out 220ms var(--ease-in) forwards; }
      @keyframes bubble-out { to { opacity: 0; transform: translateY(-12px); } }
      @keyframes bubble-in { from { opacity: 0; transform: translateY(12px); } }
      .bubble-by { display: flex; align-items: center; gap: var(--space-2xs); font-size: var(--text-xs); font-weight: 600; color: var(--color-muted); }
      .bubble-text { font-size: var(--text-lg); line-height: 1.4; color: var(--color-ink); overflow-wrap: anywhere; white-space: pre-wrap; }
      .bubble-by + .bubble-text { margin-top: var(--space-3xs); }
      .bubble-on.mine { background: color-mix(in srgb, var(--color-mine) 55%, transparent); }

      /* Film başında 3-2-1 */
      .countdown {
        position: fixed; inset: 0; z-index: 20; display: grid; place-content: center; justify-items: center;
        pointer-events: none; background: var(--scrim);
      }
      .cd-num { font-size: 144px; font-weight: 600; line-height: 1; letter-spacing: -0.04em; color: var(--color-ink); font-variant-numeric: tabular-nums; animation: cd-pop 1000ms var(--ease-out); }
      .cd-by { margin-top: var(--space-sm); font-size: var(--text-lg); color: var(--color-ink-2); }
      @keyframes cd-pop {
        0% { opacity: 0; transform: scale(1.15); }
        18% { opacity: 1; transform: scale(1); }
        82% { opacity: 1; }
        100% { opacity: 0; }
      }

      /* Tepki yağmuru */
      .rain { position: fixed; top: -64px; z-index: 19; pointer-events: none; animation-name: rain-fall; animation-timing-function: linear; animation-fill-mode: forwards; }
      @keyframes rain-fall { to { transform: translateY(calc(100vh + 128px)) rotate(25deg); } }

      @keyframes rise { from { opacity: 0; transform: translateY(4px); } }
      @keyframes float {
        0% { opacity: 0; transform: translateY(0) scale(0.7); }
        12% { opacity: 1; transform: translateY(-30px) scale(1); }
        75% { opacity: 1; }
        100% { opacity: 0; transform: translateY(-240px) scale(1); }
      }
      @keyframes fade { 0%, 80% { opacity: 1; } 100% { opacity: 0; } }
      @media (prefers-reduced-motion: reduce) {
        .msg, .toast, .picker, .bubble-on, .avpick, .cd-num { animation: none; }
        .bubble-on, .quickbox, .switch, .switch::before { transition: none; }
        .sheet { animation: none; }
        .panel, .panel.open, .launcher { transition: none; }
        .reaction { transform: translateY(-60px); animation: fade 2400ms linear forwards; }
      }
    </style>
    <div class="ui" data-theme="stremio">
      <button class="launcher" id="launcher" aria-expanded="false" aria-controls="panel" aria-label="Birlikte izle" title="Birlikte izle">
        <span class="dot" id="launch-dot" hidden></span>
        ${ICON.people}
        <span class="count" id="unread" hidden></span>
      </button>
      <div class="toasts" id="toasts" aria-live="polite"></div>
      <div class="reactions wide" id="reactions"></div>
      <div class="bubbles wide" id="bubbles" aria-live="polite"></div>
      <div class="quickbox" id="quickbox" hidden>
        <span class="grip" id="quick-grip" title="Sürükleyerek taşı, çift tıkla: varsayılan yer" aria-hidden="true">${ICON.grip}</span>
        <button class="icon-btn q-emoji" id="quick-emoji" aria-label="Emoji" aria-expanded="false">${ICON.smile}</button>
        <div class="picker qpicker" id="qpicker" hidden>
          <div class="quick" id="qquick"></div>
          <div class="grid" id="qgrid"></div>
        </div>
        <input id="quick-msg" maxlength="300" autocomplete="off" placeholder="Mesaj yaz" aria-label="Hızlı mesaj, Enter ile gönder">
        <button class="send" id="quick-send" aria-label="Gönder">${ICON.send}</button>
      </div>

      <section class="panel" id="panel" aria-label="Birlikte izle">
        <header class="head">
          <div class="stack" id="stack" aria-hidden="true"></div>
          <div class="head-text">
            <div class="t1" id="title">Birlikte izle</div>
            <div class="t2" id="status-line"><span id="subtitle">Henüz bir odada değilsin</span></div>
          </div>
          <button class="icon-btn" id="invite-btn" title="Davet linkini kopyala" aria-label="Davet linkini kopyala" hidden>${ICON.link}</button>
          <button class="icon-btn" id="sheet-btn" title="Oda" aria-label="Oda ve ayarlar" aria-expanded="false" hidden>${ICON.sliders}</button>
          <button class="icon-btn" id="close" aria-label="Paneli kapat">${ICON.close}</button>
        </header>
        <!-- İmza: "kim nerede" çizgisi. Oynatıcıdayken herkesin bölümdeki konumu tek çizgide -->
        <div class="track" id="track" hidden role="img" aria-label="Katılımcıların bölümdeki konumu">
          <div class="rail"><i id="track-fill"></i></div>
          <div id="track-marks"></div>
        </div>

        <div class="lobby" id="lobby">
          <p class="lead">Bir oda oluştur, linki arkadaşına gönder. Linki açan doğrudan odana katılır, oynatma iki tarafta da senkron olur.</p>
          <label class="field">Adın
            <input id="name-input" maxlength="32" placeholder="Arkadaşın seni bu isimle görür" autocomplete="off">
          </label>
          <button class="primary" id="create">Oda oluştur</button>
          <p class="note">Arkadaşında da bu eklenti kurulu ve Stremio uygulaması açık olmalı.</p>
          <details class="adv">
            <summary>Gelişmiş</summary>
            <label class="field" for="code-input">Oda koduyla katıl</label>
            <div class="row">
              <input id="code-input" maxlength="300" placeholder="Oda kodu ya da davet linki" autocomplete="off" spellcheck="false">
              <button class="secondary" id="join">Katıl</button>
            </div>
            <p class="note" id="code-error" hidden>Bu bir oda kodu değil. Kod 4 ile 64 arası harf ve rakamdan oluşur.</p>
            <label class="field" for="server-input">Sunucu adresi</label>
            <div class="row">
              <input id="server-input" readonly autocomplete="off" spellcheck="false">
              <button class="secondary" id="server-edit">Değiştir</button>
            </div>
            <p class="note" id="server-note" hidden></p>
            <label class="opt" data-tv hidden><span>Apple TV görünümü</span><input type="checkbox" class="switch tv-switch"></label>
          </details>
        </div>

        <div class="room" id="room" hidden>
          <!-- Oda sayfası: ana ekranda sadece sohbet kalsın diye kişiler, davet ve ayarlar burada -->
          <div class="sheet" id="sheet" hidden>
            <ul class="people" id="people" aria-label="Katılımcılar"></ul>
            <div class="foot">
              <span class="me" id="me"></span>
              <input id="rename-input" maxlength="32" hidden aria-label="Yeni adın">
              <button class="text-btn" id="rename">Adını değiştir</button>
            </div>
            <label class="field sheet-block" for="link">Davet linki</label>
            <div class="invite">
              <input id="link" readonly>
              <button class="secondary" id="copy">${ICON.copy}<span>Kopyala</span></button>
            </div>
            <div class="opts">
              <label class="opt" id="opt-host-wrap" hidden><span>Oynatmayı sadece ben kontrol edeyim</span><input type="checkbox" class="switch" id="opt-host"></label>
              <p class="note" id="host-note" hidden></p>
              <label class="opt"><span>Mesajları videonun üstünde göster</span><input type="checkbox" class="switch" id="opt-bubbles"></label>
              <label class="opt"><span>Yeni mesajda ses çal</span><input type="checkbox" class="switch" id="opt-sound"></label>
              <label class="opt" data-tv hidden><span>Apple TV görünümü</span><input type="checkbox" class="switch tv-switch"></label>
            </div>
            <div class="sheet-foot"><button class="text-btn" id="copy-log">Kaydı kopyala</button><button class="text-btn danger" id="leave">Odadan ayrıl</button></div>
          </div>
          <div class="avpick" id="avpick" hidden>
            <div class="avpick-head">
              <span>Avatarını seç</span>
              <button class="icon-btn" id="avpick-close" aria-label="Kapat">${ICON.close}</button>
            </div>
            <div id="avpick-sets"></div>
            <p class="note">Çizimler DiceBear’dan: Fun Emoji (Davis Uche) ve Adventurer (Lisa Wischofsky), CC BY 4.0.</p>
          </div>
          <div class="log" id="log" role="log" aria-live="polite"></div>
          <div class="picker" id="picker" hidden>
            <div class="picker-label">Hızlı tepki, herkesin ekranında uçar</div>
            <div class="quick" id="quick"></div>
            <div class="picker-label">Mesaja ekle</div>
            <div class="grid" id="grid"></div>
          </div>
          <div class="typing" id="typing" hidden aria-live="polite"></div>
          <div class="composer">
            <button class="icon-btn" id="emoji" aria-label="Emoji" aria-expanded="false">${ICON.smile}</button>
            <input id="msg" maxlength="300" placeholder="Mesaj yaz" autocomplete="off" aria-label="Mesaj">
            <button class="send" id="send" aria-label="Gönder">${ICON.send}</button>
          </div>
        </div>
      </section>
    </div>`;
  const $ = (id) => shadow.getElementById(id);

  // Emoji seçicileri: paneldeki (msg) ve sağ alttaki hızlı kutudaki (quick-msg)
  function fillEmojis(quickId, gridId, inputId, onPick) {
    for (const e of QUICK) {
      const b = document.createElement('button');
      b.className = 'e';
      b.textContent = e;
      b.setAttribute('aria-label', `${e} tepkisi gönder`);
      b.addEventListener('click', () => { sendChat(e, inputId); onPick(); });
      $(quickId).appendChild(b);
    }
    for (const e of EMOJIS) {
      const b = document.createElement('button');
      b.className = 'e';
      b.textContent = e;
      b.setAttribute('aria-label', `${e} ekle`);
      b.addEventListener('click', () => insertEmoji(e, inputId));
      $(gridId).appendChild(b);
    }
  }
  fillEmojis('quick', 'grid', 'msg', () => {});
  // Tepki gönderince seçici açık kalır: üst üste basılabilsin (3 kez aynı emoji = yağmur)
  fillEmojis('qquick', 'qgrid', 'quick-msg', () => armQuickBlur());

  function toggleQuickPicker(open = $('qpicker').hidden) {
    $('qpicker').hidden = !open;
    $('quick-emoji').setAttribute('aria-expanded', String(open));
  }

  // Avatar seçici: iki set, tıklayınca kaydedilir (background sunucuya bildirir)
  for (const s of AVATAR_SETS) {
    const title = document.createElement('div');
    title.className = 'picker-label';
    title.textContent = s.title;
    const grid = document.createElement('div');
    grid.className = 'avgrid';
    s.urls.forEach((_, i) => {
      const id = s.prefix + (i + 1);
      const b = document.createElement('button');
      b.className = 'av';
      b.dataset.id = id;
      b.setAttribute('aria-label', `${s.title} avatar ${i + 1}`);
      const img = document.createElement('img');
      img.src = AVATARS[id];
      img.alt = '';
      img.loading = 'lazy';
      b.appendChild(img);
      b.addEventListener('click', async () => {
        await chrome.storage.local.set({ avatar: id });
        setAvatarPicker(false);
      });
      grid.appendChild(b);
    });
    $('avpick-sets').append(title, grid);
  }
  function setAvatarPicker(open) {
    $('avpick').hidden = !open;
    for (const b of shadow.querySelectorAll('.av')) b.classList.toggle('on', b.dataset.id === cfg.avatar);
  }
  $('avpick-close').addEventListener('click', () => setAvatarPicker(false));

  function insertEmoji(e, inputId = 'msg') {
    const input = $(inputId);
    const s = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? s;
    input.value = input.value.slice(0, s) + e + input.value.slice(end);
    input.focus();
    input.setSelectionRange(s + e.length, s + e.length);
  }

  function togglePicker(open = $('picker').hidden) {
    $('picker').hidden = !open;
    $('emoji').setAttribute('aria-expanded', String(open));
  }

  let panelOpen = false;
  function setPanel(open) {
    panelOpen = open;
    $('panel').classList.toggle('open', open);
    $('launcher').setAttribute('aria-expanded', String(open));
    $('reactions').classList.toggle('wide', !open);
    $('bubbles').classList.toggle('wide', !open);
    if (typeof layoutOverlays === 'function') setTimeout(layoutOverlays, 0);
    if (open) {
      unread = 0;
      $('toasts').replaceChildren();
      $('log').scrollTop = $('log').scrollHeight;
      setTimeout(() => {
        if (!$('rename-input').hidden) return; // ad soruluyorsa odağı oradan alma
        (inRoom() ? $('msg') : $('name-input')).focus();
      }, 50);
    } else {
      togglePicker(false);
    }
    renderLauncher();
  }

  function startRename() {
    setSheet(true); // ad kutusu oda sayfasında
    $('me').hidden = true;
    $('rename').hidden = true;
    const input = $('rename-input');
    input.hidden = false;
    input.value = cfg.name;
    input.focus();
    input.select();
  }

  async function finishRename(save) {
    const input = $('rename-input');
    if (input.hidden) return;
    const name = input.value.trim().slice(0, 32);
    input.hidden = true;
    $('me').hidden = false;
    $('rename').hidden = false;
    if (save && name && name !== cfg.name) await chrome.storage.local.set({ name });
  }

  $('launcher').addEventListener('click', () => setPanel(!panelOpen));

  // Oda sayfası (kişiler, davet, ayarlar): ana ekranda sadece sohbet kalır
  function setSheet(open) {
    $('sheet').hidden = !open;
    $('sheet-btn').setAttribute('aria-expanded', String(open));
    if (open) renderPeople();
  }
  $('sheet-btn').addEventListener('click', () => setSheet($('sheet').hidden));
  // Başlıktaki davet düğmesi: linki kopyalar, ikon bir an onaya döner
  $('invite-btn').addEventListener('click', async () => {
    const link = inviteLink();
    let ok = false;
    try { await navigator.clipboard.writeText(link); ok = true; } catch {}
    const b = $('invite-btn');
    b.innerHTML = ok ? ICON.check : ICON.link;
    b.title = ok ? 'Kopyalandı' : 'Kopyalanamadı, Oda sayfasından kopyala';
    clearTimeout(b.t);
    b.t = setTimeout(() => { b.innerHTML = ICON.link; b.title = 'Davet linkini kopyala'; }, 1600);
    if (!ok) setSheet(true);
  });

  // Film oynamaya başlayınca oda sayfası kapanır, sadece sohbet kalır
  function onStartedPlaying() {
    if (!$('sheet').hidden) setSheet(false);
  }
  $('close').addEventListener('click', () => setPanel(false));
  // Panelin dışına tıklanınca kapanır. Kendi arayüzümüz (panel, hızlı kutu) ve üst çubuktaki düğme hariç;
  // düğme paneli kendisi açıp kapatıyor.
  document.addEventListener('pointerdown', (e) => {
    if (!panelOpen) return;
    const path = e.composedPath();
    if (path.includes(host) || (headerBtn && path.includes(headerBtn))) return;
    setPanel(false);
  }, true);
  $('create').addEventListener('click', createRoom);
  $('join').addEventListener('click', joinByCode);
  // Apple TV teması anahtarı: sadece masaüstünde (desktop/theme.js varsa); iki yerde aynı ayar
  if (window.__stremioSyncTheme) {
    const tvSwitches = [...shadow.querySelectorAll('.tv-switch')];
    for (const w of shadow.querySelectorAll('[data-tv]')) w.hidden = false;
    const showTv = (on) => { tvSwitches.forEach((x) => { x.checked = on; }); shadow.querySelector('.ui').dataset.theme = on ? 'tv' : 'stremio'; };
    chrome.storage.local.get('tvTheme').then((d) => showTv(d.tvTheme !== false));
    chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && c.tvTheme) showTv(c.tvTheme.newValue !== false); });
    tvSwitches.forEach((x) => x.addEventListener('change', () => chrome.storage.local.set({ tvTheme: x.checked })));
  }
  // Sunucu adresi: sunucu taşınırsa her bilgisayarda sadece adresi değiştirip devam edebilmek için.
  // Kazara değişmesin diye kilitli; "Değiştir" ile açılır, kaydetmeden önce adres biçimi ve sunucunun
  // gerçekten cevap verdiği (ping -> pong) denenir. Cevap vermeyen adres kaydedilmez.
  const DEFAULT_SERVER = 'wss://stremio-sync-8u1a.onrender.com';
  const SERVER_RE = /^wss?:\/\/[a-z0-9.-]+(:\d{1,5})?(\/\S*)?$/i;
  let savedServer = DEFAULT_SERVER;
  chrome.storage.local.get('server').then((d) => { savedServer = d.server || DEFAULT_SERVER; $('server-input').value = savedServer; });
  // Ayar başka yerden değişirse (popup, başka sekme) alan eski adreste kalmasın; düzenlenirken dokunma
  chrome.storage.onChanged.addListener((c, area) => {
    if (area !== 'local' || !c.server) return;
    savedServer = c.server.newValue || DEFAULT_SERVER;
    if ($('server-input').readOnly) $('server-input').value = savedServer;
  });
  const serverNote = (text) => { $('server-note').textContent = text; $('server-note').hidden = !text; };
  function lockServer(value) {
    $('server-input').value = value;
    $('server-input').readOnly = true;
    $('server-edit').textContent = 'Değiştir';
    $('server-edit').disabled = false;
  }
  // Sunucu ayakta mı: bağlan, ping gönder, pong bekle (Render ücretsiz planda uyanması ~1 dk sürebilir)
  function probeServer(url, ms = 70000) {
    return new Promise((resolve) => {
      let ws;
      const done = (ok) => { clearTimeout(timer); try { ws.close(); } catch {} resolve(ok); };
      const timer = setTimeout(() => done(false), ms);
      try { ws = new WebSocket(url); } catch { done(false); return; }
      ws.onopen = () => ws.send(JSON.stringify({ type: 'ping', t: Date.now() }));
      ws.onmessage = (e) => { try { if (JSON.parse(e.data).type === 'pong') done(true); } catch {} };
      ws.onerror = () => done(false);
    });
  }
  $('server-edit').addEventListener('click', async () => {
    const input = $('server-input');
    if (input.readOnly) {
      input.readOnly = false;
      $('server-edit').textContent = 'Dene ve kaydet';
      serverNote('Yanlış adres bağlantını keser. Kaydetmeden önce sunucu denenir. Vazgeçmek için Esc.');
      input.focus();
      input.select();
      return;
    }
    const v = input.value.trim();
    if (v === savedServer) { lockServer(savedServer); serverNote(''); return; }
    if (!SERVER_RE.test(v)) { serverNote('Adres ws:// ya da wss:// ile başlamalı (ör. wss://sunucu.onrender.com).'); return; }
    $('server-edit').disabled = true;
    serverNote('Sunucu deneniyor… Uyuyan sunucu 1 dakika sürebilir.');
    const ok = await probeServer(v);
    if (!ok) {
      $('server-edit').disabled = false;
      serverNote('Sunucu cevap vermedi, kaydedilmedi. Adresi kontrol et.');
      return;
    }
    savedServer = v;
    await chrome.storage.local.set({ server: v });
    lockServer(v);
    serverNote('Kaydedildi, yeni sunucu kullanılıyor.');
  });

  // Oda ayarları
  $('opt-host').addEventListener('change', () => post({ type: 'settings', hostOnly: $('opt-host').checked }));
  $('opt-bubbles').addEventListener('change', () => { prefs.showBubbles = $('opt-bubbles').checked; chrome.storage.local.set({ showBubbles: prefs.showBubbles }); });
  $('opt-sound').addEventListener('change', () => {
    prefs.sound = $('opt-sound').checked;
    chrome.storage.local.set({ sound: prefs.sound });
    if (prefs.sound) ding(); // tıklama sesi açmaya izin verir ve sesi duyurur
  });
  for (const id of ['msg', 'quick-msg']) $(id).addEventListener('input', onTypingInput);
  $('copy').addEventListener('click', copyLink);
  $('link').addEventListener('focus', () => $('link').select());
  $('send').addEventListener('click', () => sendChat());
  $('emoji').addEventListener('click', () => togglePicker());
  $('rename').addEventListener('click', startRename);
  $('rename-input').addEventListener('blur', () => finishRename(true));
  $('leave').addEventListener('click', leaveRoom);
  $('copy-log').addEventListener('click', async () => {
    const head = `Stremio Sync ${chrome.runtime.getManifest ? chrome.runtime.getManifest().version : ''} | ${navigator.userAgent.slice(0, 60)} | ${location.hash.slice(0, 30)}`;
    try { await navigator.clipboard.writeText(head + '\n' + ssLog.join('\n')); toast(`Kayıt kopyalandı (${ssLog.length} satır).`); }
    catch { toast('Panoya kopyalanamadı.'); }
  });
  $('quick-send').addEventListener('click', () => { sendChat(undefined, 'quick-msg'); toggleQuickPicker(false); $('quick-msg').focus(); armQuickBlur(); });
  $('quick-emoji').addEventListener('click', () => { toggleQuickPicker(); $('quick-msg').focus(); armQuickBlur(); });

  // Hızlı kutu sürüklenip ekranın istenen yerine konabilir; konum ekran oranı olarak hatırlanır.
  // Tutma noktasına çift tıklayınca varsayılan yerine (sağ alt) döner.
  const qb = $('quickbox');
  let quickPos = null; // { fx, fy }: 0..1, sol-üst köşenin ekrandaki oranı
  function placeQuick(x, y) {
    const r = qb.getBoundingClientRect();
    const maxX = Math.max(8, window.innerWidth - r.width - 8);
    const maxY = Math.max(8, window.innerHeight - r.height - 8);
    x = Math.max(8, Math.min(maxX, x));
    y = Math.max(8, Math.min(maxY, y));
    qb.style.left = `${x}px`;
    qb.style.top = `${y}px`;
    qb.style.right = 'auto';
    qb.style.bottom = 'auto';
    layoutOverlays();
  }
  // Ekrandaki mesajlar ve uçan emojiler hızlı kutuya bağlıdır: kutunun üstünde (yer yoksa altında),
  // kutuyla aynı kenara hizalı çıkar. Panel açıkken kutu gizlidir; o zaman CSS'teki varsayılan yer (panelin solu) kullanılır.
  function layoutOverlays() {
    const bubbles = $('bubbles'), reactions = $('reactions');
    const reset = () => {
      for (const el of [bubbles, reactions]) el.style.left = el.style.right = el.style.top = el.style.bottom = '';
      bubbles.style.alignItems = bubbles.style.flexDirection = '';
    };
    if (panelOpen || qb.hidden) { reset(); return; }
    const b = qb.getBoundingClientRect();
    if (!b.width) { reset(); return; }
    const W = window.innerWidth, H = window.innerHeight, GAP = 12;
    const alignRight = b.left + b.width / 2 > W / 2;
    const above = b.top >= 220 || b.top >= H - b.bottom;
    // Mesajlar
    if (alignRight) {
      bubbles.style.right = `${Math.max(8, W - b.right)}px`;
      bubbles.style.left = 'auto';
      bubbles.style.alignItems = 'flex-end';
    } else {
      bubbles.style.left = `${Math.max(8, b.left)}px`;
      bubbles.style.right = 'auto';
      bubbles.style.alignItems = 'flex-start';
    }
    if (above) {
      bubbles.style.bottom = `${H - b.top + GAP}px`;
      bubbles.style.top = 'auto';
      bubbles.style.flexDirection = 'column';          // en yeni en altta, kutuya yakın
    } else {
      bubbles.style.top = `${b.bottom + GAP}px`;
      bubbles.style.bottom = 'auto';
      bubbles.style.flexDirection = 'column-reverse';  // en yeni en üstte, kutuya yakın
    }
    // Uçan emojiler: kutunun gönder butonu tarafından yükselir
    const x = alignRight ? b.right - 40 : b.left + 40;
    reactions.style.left = 'auto';
    reactions.style.right = `${W - x}px`;
    reactions.style.top = 'auto';
    reactions.style.bottom = above ? `${H - b.top + GAP}px` : `${Math.max(0, H - b.bottom - 300)}px`;
  }

  function applyQuickPos() {
    if (!quickPos || qb.hidden) return;
    const r = qb.getBoundingClientRect();
    placeQuick(quickPos.fx * (window.innerWidth - r.width), quickPos.fy * (window.innerHeight - r.height));
  }
  function resetQuickPos() {
    quickPos = null;
    qb.style.left = qb.style.top = qb.style.right = qb.style.bottom = '';
    layoutOverlays();
    chrome.storage.local.remove('quickPos').catch(() => {});
  }
  $('quick-grip').addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const grip = $('quick-grip');
    const r = qb.getBoundingClientRect();
    const dx = e.clientX - r.left, dy = e.clientY - r.top;
    qb.classList.add('dragging');
    try { grip.setPointerCapture(e.pointerId); } catch {}
    const move = (ev) => placeQuick(ev.clientX - dx, ev.clientY - dy);
    const end = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', end);
      grip.removeEventListener('pointercancel', end);
      qb.classList.remove('dragging');
      const b = qb.getBoundingClientRect();
      quickPos = {
        fx: b.left / Math.max(1, window.innerWidth - b.width),
        fy: b.top / Math.max(1, window.innerHeight - b.height),
      };
      chrome.storage.local.set({ quickPos }).catch(() => {});
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
  });
  $('quick-grip').addEventListener('dblclick', resetQuickPos);
  window.addEventListener('resize', () => { applyQuickPos(); layoutOverlays(); });
  document.addEventListener('fullscreenchange', () => setTimeout(applyQuickPos, 50));
  chrome.storage.local.get('quickPos').then((d) => {
    if (d.quickPos && Number.isFinite(d.quickPos.fx) && Number.isFinite(d.quickPos.fy)) {
      quickPos = d.quickPos;
      applyQuickPos();
    }
  }).catch(() => {});

  // Hızlı kutu bir süre yazılmazsa odaktan çıkar; böylece klavye kısayolları tekrar Stremio'ya gider.
  // Yazılan ama gönderilmeyen metin kutuda kalır.
  const QUICK_IDLE_MS = 5000;
  let quickBlurTimer = null;
  function armQuickBlur() {
    clearTimeout(quickBlurTimer);
    quickBlurTimer = setTimeout(() => {
      if (shadow.activeElement === $('quick-msg')) $('quick-msg').blur();
      toggleQuickPicker(false);
    }, QUICK_IDLE_MS);
  }
  $('quick-msg').addEventListener('focus', armQuickBlur);
  $('quick-msg').addEventListener('input', armQuickBlur);
  $('quick-msg').addEventListener('blur', () => clearTimeout(quickBlurTimer));

  // Klavye: join.js Stremio kısayollarını (boşluk, oklar) engelleyip olayı buraya yönlendirir.
  // join.js yoksa (eklenti sayfa yenilenmeden güncellendiyse) olay shadow içinden gelir.
  function onKey(e) {
    const id = e.composedPath()[0]?.id;
    if (e.key === 'Enter' && !e.isComposing) {
      if (id === 'msg') { e.preventDefault(); sendChat(); }
      else if (id === 'quick-msg') { e.preventDefault(); sendChat(undefined, 'quick-msg'); armQuickBlur(); }
      else if (id === 'name-input') { e.preventDefault(); createRoom(); }
      else if (id === 'code-input') { e.preventDefault(); joinByCode(); }
      else if (id === 'rename-input') { e.preventDefault(); finishRename(true); }
      else if (id === 'server-input') { e.preventDefault(); if (!$('server-input').readOnly) $('server-edit').click(); }
    } else if (e.key === 'Escape') {
      if (id === 'server-input' && !$('server-input').readOnly) { lockServer(savedServer); serverNote(''); }
      else if (id === 'quick-msg') { toggleQuickPicker(false); $('quick-msg').blur(); }
      else if (id === 'rename-input') finishRename(false);
      else if (!$('avpick').hidden) setAvatarPicker(false);
      else if (!$('sheet').hidden) setSheet(false);
      else if (!$('picker').hidden) togglePicker(false);
      else setPanel(false);
    }
  }
  window.__stremioSyncKey = onKey;
  shadow.addEventListener('keydown', onKey);
  for (const t of ['keydown', 'keyup', 'keypress']) host.addEventListener(t, (e) => e.stopPropagation());

  (document.body || document.documentElement).appendChild(host);

  // Tam ekranda da görünür kalsın
  document.addEventListener('fullscreenchange', () => {
    const fe = document.fullscreenElement;
    const parent = fe && fe !== document.documentElement && fe.tagName !== 'VIDEO' ? fe : document.body;
    if (parent && host.parentNode !== parent) parent.appendChild(host);
  });

  // Fare durunca başlatıcı her sayfada gizlenir (oynatıcı kontrolleri gibi); panel açıkken gizlenmez
  let idleTimer = null;
  function wake() {
    $('launcher').classList.remove('idle');
    $('quickbox').classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (!panelOpen) {
        $('launcher').classList.add('idle');
        $('quickbox').classList.add('idle');
      }
    }, 2500);
  }
  document.addEventListener('mousemove', wake, { passive: true });
  wake();

  function renderLauncher() {
    const room = inRoom();
    $('launch-dot').hidden = !room;
    $('launch-dot').className = 'dot ' + (room ? status.state : '');
    $('unread').hidden = !unread || panelOpen;
    const quickWasHidden = $('quickbox').hidden;
    $('quickbox').hidden = !room || panelOpen;
    if (quickWasHidden && !$('quickbox').hidden && typeof applyQuickPos === 'function') { applyQuickPos(); layoutOverlays(); }
    $('unread').textContent = unread > 9 ? '9+' : String(unread);
    renderHeaderBtn();
  }

  // Stremio'nun üst çubuğunda tam ekran düğmesinin soluna "Birlikte izle" düğmesi; tam ekran düğmesi kopyalanır ki
  // Stremio'nun kendi düğmesi gibi görünsün (oynatıcıda kontrollerle birlikte gizlenir). Bulunamazsa yüzen buton kalır.
  let headerBtn = null;
  // Düğme Stremio'nun kendi DOM'unda: renkler Stremio'nun tema değişkenlerinden
  const HDR_DOT = { connected: 'var(--success-color)', connecting: 'var(--warning-color)', error: 'var(--danger-color)' };
  function renderHeaderBtn() {
    // Stremio önceki sayfaları gizli tutar: sadece görünen (genişliği olan) üst çubuk düğmesi
    const fs = [...document.querySelectorAll('[title]')].find((e) => {
      if (!/full ?screen|tam ekran/i.test(e.title) || e === headerBtn) return false;
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.top < 120;
    });
    if (fs && (!headerBtn || headerBtn.nextElementSibling !== fs)) {
      headerBtn?.remove();
      const oldIcon = fs.querySelector('svg');
      headerBtn = fs.cloneNode(true);
      headerBtn.title = 'Birlikte izle';
      headerBtn.style.position = 'relative';
      const t = document.createElement('template');
      t.innerHTML = ICON.people;
      const icon = t.content.firstElementChild;
      if (oldIcon) {
        icon.setAttribute('class', oldIcon.getAttribute('class') || '');
        const c = getComputedStyle(oldIcon);
        // Stremio ikonları dolgulu, bizimki çizgili: dolgu rengini çizgiye ver
        const color = c.fill && c.fill !== 'none' && c.fill !== 'rgb(0, 0, 0)' ? c.fill : c.color;
        icon.style.cssText = `fill: none; stroke: ${color}; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round;`;
        headerBtn.querySelector('svg')?.replaceWith(icon);
      } else headerBtn.replaceChildren(icon);
      const badge = document.createElement('span');
      badge.style.cssText = 'position: absolute; top: 22%; right: 22%; min-width: 9px; height: 9px; border-radius: 9px;'
        + 'font: 700 10px/14px system-ui, sans-serif; color: #fff; text-align: center; pointer-events: none;';
      headerBtn.appendChild(badge);
      // Stremio'nun kendi tıklama yakalayıcılarına (oynat/durdur vb.) gitmesin
      headerBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); setPanel(!panelOpen); });
      fs.before(headerBtn);
    }
    const shown = !!(fs && headerBtn && headerBtn.isConnected);
    $('launcher').hidden = shown;
    $('launcher').parentElement.classList.toggle('in-header', shown);
    if (!headerBtn) return;
    const badge = headerBtn.lastElementChild;
    const n = !panelOpen ? unread : 0;
    badge.textContent = n ? (n > 9 ? '9+' : String(n)) : '';
    badge.style.height = n ? '14px' : '9px';
    badge.style.padding = n ? '0 4px' : '0';
    badge.style.background = n ? 'var(--accent-color)' : inRoom() ? HDR_DOT[status.state] || 'var(--color-placeholder)' : 'transparent';
  }
  // Stremio sayfa değişince üst çubuğu yeniden çizer
  setInterval(renderHeaderBtn, 1000);

  const PHASE_TEXT = { playing: 'İzliyor', paused: 'Durdurdu', waiting: 'Bekliyor', browsing: 'Göz atıyor', loading: 'Yükleniyor' };

  function personRow(name, p, isMe) {
    const li = document.createElement('li');
    li.className = 'person' + (isMe ? ' me' : '');
    let avatar = avatarEl(name, isMe);
    if (isMe) {
      // Kendi avatarına tıklayınca seçici açılır
      const b = document.createElement('button');
      b.className = 'avatar-btn';
      b.title = 'Avatarını değiştir';
      b.setAttribute('aria-label', 'Avatarını değiştir');
      b.appendChild(avatar);
      b.addEventListener('click', () => setAvatarPicker(true));
      avatar = b;
    }
    const main = document.createElement('div');
    main.className = 'pmain';
    const nm = document.createElement('div');
    nm.className = 'pname';
    const nmText = document.createElement('span');
    nmText.textContent = name;
    nm.appendChild(nmText);
    if (isMe) {
      const you = document.createElement('span');
      you.className = 'you';
      you.textContent = 'sen';
      nm.appendChild(you);
    }
    main.appendChild(nm);
    const phase = p && p.phase ? p.phase : '';
    if (phase === 'loading' && p.info) {
      const info = document.createElement('div');
      info.className = 'pinfo';
      info.textContent = p.info;
      main.appendChild(info);
    }
    const state = document.createElement('span');
    // Durum sadece yazı; yükleniyor/bekliyor sarı, izliyor yeşil (dekoratif nokta yok)
    state.className = 'pstate' + (phase === 'playing' ? ' live' : phase === 'loading' || phase === 'waiting' ? ' wait' : '');
    state.textContent = !phase ? 'Bağlı'
      : phase === 'loading' && Number.isFinite(p.progress) && p.progress > 0 ? `Yükleniyor %${p.progress}`
      : PHASE_TEXT[phase] || 'Bağlı';
    li.append(avatar, main, state);
    if (phase === 'loading' && Number.isFinite(p.progress)) {
      const bar = document.createElement('div');
      bar.className = 'bar';
      const fill = document.createElement('i');
      fill.style.transform = `scaleX(${Math.max(0.02, p.progress / 100)})`;
      bar.appendChild(fill);
      li.appendChild(bar);
    }
    return li;
  }

  function renderPeople() {
    const list = $('people');
    if (!inRoom()) { list.replaceChildren(); return; }
    const myName = cfg.name || 'Misafir';
    const names = status.state === 'connected' && status.names && status.names.length ? status.names : [myName];
    let meShown = false;
    const rows = names.map((name, i) => {
      const isMe = status.me >= 0 ? i === status.me : !meShown && name === myName;
      if (isMe) meShown = true;
      const row = personRow(name, isMe ? mine : presence.get(name), isMe);
      if (i === status.owner && names.length > 1) {
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = 'oda sahibi';
        row.querySelector('.pname').appendChild(tag);
      }
      return row;
    });
    list.replaceChildren(...rows);
  }

  // İmza: "kim nerede" çizgisi. Herkesin avatarı bölümdeki konumunda; senkronken üst üste biner,
  // biri geride ya da yükleniyorsa tek bakışta görünür. Konumlar gerçek: kendi videomuz, karşıdan 'ready'/'tick'.
  function renderTrack() {
    const names = status.state === 'connected' ? status.names || [] : [];
    const dur = video ? video.duration : 0;
    const show = inRoom() && names.length > 1 && isPlayer(location.hash) && dur > 0;
    $('track').hidden = !show;
    if (!show) return;
    const now = Date.now();
    const pos = (t) => `${Math.max(0, Math.min(100, (t / dur) * 100))}%`;
    const parts = [];
    const marks = names.map((name, i) => {
      const me = i === status.me;
      const p = me ? null : presence.get(name);
      const t = me ? video.currentTime
        : p && Number.isFinite(p.time) ? p.time + (p.phase === 'playing' ? ((now - p.at) / 1000) * curRate() : 0) : null;
      if (t === null) return null;
      parts.push(`${me ? 'sen' : name} ${fmt(t)}`);
      const m = document.createElement('span');
      m.className = 'mark' + (me ? ' me' : '') + (p && p.loading ? ' loading' : '');
      m.style.left = pos(t);
      m.title = `${me ? 'Sen' : name}: ${fmt(t)}${p && p.loading ? ', yükleniyor' : ''}`;
      m.appendChild(avatarEl(name, me, 'mini-avatar'));
      return m;
    }).filter(Boolean);
    // Kendi konumumuz sağda öne çıksın: önce diğerleri, en son biz
    marks.sort((a, b) => a.classList.contains('me') - b.classList.contains('me'));
    $('track-marks').replaceChildren(...marks);
    $('track-fill').style.transform = `scaleX(${Math.max(0, Math.min(1, video.currentTime / dur))})`;
    $('track').setAttribute('aria-label', `Bölümdeki konumlar: ${parts.join(', ')}`);
  }
  setInterval(() => { if (panelOpen) renderTrack(); }, 1000);

  // Başlık: diğerlerinin avatarları üst üste, adları ve tek satırlık durum (yükleniyor olan öne çıkar)
  function renderHead() {
    const names = status.state === 'connected' ? status.names || [] : [];
    const others = names.filter((_, i) => i !== status.me);
    const stack = (others.length ? others : [cfg.name || 'Misafir']).slice(0, 3)
      .map((n) => avatarEl(n, !others.length, 'mini-avatar'));
    $('stack').replaceChildren(...stack);
    $('title').textContent = !others.length ? 'Oda hazır'
      : others.length === 1 ? `${others[0]} ile izliyorsun`
      : others.length === 2 ? `${others[0]} ve ${others[1]}`
      : `${others[0]} ve ${others.length - 1} kişi`;
    let loading = '';
    for (const n of others) {
      const p = presence.get(n);
      if (p && p.phase === 'loading') { loading = `${n} yükleniyor${Number.isFinite(p.progress) && p.progress > 0 ? ' %' + p.progress : ''}`; break; }
    }
    const ownerName = names[status.owner];
    return loading || (status.hostOnly && !amOwner() && ownerName ? `Oynatmayı ${ownerName} kontrol ediyor` : '');
  }

  // Oda sahibi: sunucu her kişiye kendi sırasını (me) ve sahibin sırasını (owner) yollar
  const amOwner = () => status.state === 'connected' && status.me >= 0 && status.me === status.owner;
  function renderRoomOpts() {
    const owner = amOwner();
    $('opt-host-wrap').hidden = !owner;
    $('opt-host').checked = !!status.hostOnly;
    const ownerName = (status.names || [])[status.owner];
    $('host-note').hidden = owner || !status.hostOnly;
    $('host-note').textContent = `Oynatmayı sadece ${ownerName || 'oda sahibi'} kontrol ediyor.`;
  }

  function render() {
    const room = inRoom();
    renderRoomOpts();
    $('lobby').hidden = room;
    $('room').hidden = !room;
    for (const id of ['invite-btn', 'sheet-btn', 'stack']) $(id).hidden = !room;
    if (!room) {
      setSheet(false);
      $('track').hidden = true;
      $('title').textContent = 'Birlikte izle';
      $('subtitle').textContent = 'Henüz bir odada değilsin';
      $('status-line').className = 't2';
      if (!$('name-input').value) $('name-input').value = cfg.name;
    } else {
      const together = status.state === 'connected' && status.peers > 1;
      const extra = renderHead();
      renderTrack();
      $('status-line').className = 't2' + (status.state === 'error' ? ' error' : status.state === 'connecting' || holding ? ' wait' : '');
      $('subtitle').textContent =
        status.state === 'connected'
          ? (!together ? 'Arkadaşın bekleniyor, davet linkini gönder'
            : holding ? `${loadingPeer() || 'Arkadaşın'} bekleniyor`
            : extra || `${status.peers} kişi bağlı`)
          : status.state === 'connecting' ? 'Bağlanıyor, ilk açılış 1 dakika sürebilir'
          : status.state === 'error' ? (status.error || 'Bağlantı hatası')
          : 'Stremio sekmesi bağlanıyor';
      if (!$('sheet').hidden) renderPeople();
      $('link').value = inviteLink();
      $('me').textContent = ''; // adın zaten kişi listesinde "sen" etiketiyle yazıyor
    }
    renderLauncher();
  }

  // Davet linki alanı açık sayfayla güncel kalsın (pushState ile değişen adresler dahil)
  let linkHash = location.hash;
  setInterval(() => {
    if (location.hash === linkHash) return;
    linkHash = location.hash;
    if (inRoom()) $('link').value = inviteLink();
  }, 500);

  // attach() video bulunca render() çağırır; render'ın kullandığı her şey yukarıda tanımlı.
  connectPort();
  attach(findVideo());
  loadCfg().then(async () => {
    const { joinedAt } = await chrome.storage.local.get('joinedAt');
    render();
    if (inRoom()) sys('Odadasın. Mesajlar ve oynatma iki tarafa da gider.');
    // Davet linkiyle yeni geldiyse paneli aç, ad yoksa sor
    if (joinedAt && Date.now() - joinedAt < 15000) {
      chrome.storage.local.remove('joinedAt');
      setPanel(true);
      if (!cfg.name) startRename();
    }
  });
})();
