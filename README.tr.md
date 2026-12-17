# Stremio Sync

> **Uyarı:** Bu proje, arkadaşlarla kişisel kullanım için yapılmış ticari amacı olmayan bir hobi projesidir. Stremio ile bağlantılı değildir, onaylanmamıştır ve desteklenmemektedir. "Stremio" ilgili sahibinin ticari markasıdır. Proje hiçbir medya içeriği barındırmaz, sunmaz, dizinlemez veya dağıtmaz; yalnızca Stremio kullanan kişiler arasında oynatma durumunu (oynat, durdur, konum) senkronize eder. İzlenen içerikten ve ilgili yasalara uyumdan kullanıcı sorumludur. Olduğu gibi, garanti verilmeden sunulur.

Stremio Web'de iki kişinin aynı içeriği senkron izlemesi için tarayıcı eklentisi ve WebSocket sunucusu (Teleparty benzeri).

- **İki taraf da kontrol eder:** durdurma, oynatma, ileri/geri sarma ve oynatma hızı iki tarafa birden uygulanır.
- **Davet linki:** oda oluşturunca link kopyalanır, linki açan doğrudan odaya ve aynı içeriğe gelir.
- **İçerik takibi:** biri başka bölüm veya film açarsa diğerinde de açılır.
- **Hazır olma bekleme:** içeriği hâlâ yüklenen taraf varsa hazır olan bekler, ikisi de hazır olunca birlikte devam eder.
  Kapatmak için `content.js` içinde `WAIT_FOR_PEERS = false`.
- **Katılımcılar:** panelin üstünde herkes alt alta, karşısında durumu: izliyor, durdurdu, bekliyor, göz atıyor ya da
  yükleniyor (yüzde, indirme hızı Mbps ve peer sayısıyla).
- **Sohbet:** karşı tarafın mesajları videonun üstünde sağda kısa süre belirir (emoji tepkileri gibi); emoji seçici ve
  uçan hızlı tepkiler. Panel kapalıyken sağ alttaki neredeyse saydam kutudan (üzerine gelince belirginleşir) paneli
  açmadan mesaj yazılır; bu kutudan gönderilen kendi mesajın ekranda da görünür, panelden gönderilen görünmez.
  Kutu soldaki tutma noktasından sürüklenip ekranın istenen yerine konabilir (konum hatırlanır, çift tıklama varsayılana döndürür).
  Ekrandaki mesajlar ve uçan emojiler kutuyla birlikte taşınır: kutunun üstünde (yer yoksa altında), aynı kenara hizalı çıkar.
  Katılımcılar, davet linki ve oda ayarları açılır kapanır "Oda" bölümünde; film oynamaya başlayınca bu bölüm kendiliğinden
  kapanır, panelde yalnızca sohbet kalır.

Web.stremio.com ve app.strem.io (shell-v4.4) üzerinde çalışır.

## Ekran görüntüleri

Görüntülerde "video" yerine üretilmiş bir test deseni var.

| | |
|---|---|
| ![Senkron paneli ve sohbet](docs/screenshots/panel-chat.png)<br>Senkron paneli: kim izliyor, ortak konum, zaman damgalı sohbet. | ![Oda sayfası](docs/screenshots/panel-room.png)<br>Oda sayfası: katılımcılar ve durumları, davet linki, ayarlar. |
| ![Karşı tarafı bekleme](docs/screenshots/panel-waiting.png)<br>Biri hâlâ yükleniyor (yüzde, hız, peer); hazır olan bekliyor. | ![Videonun üstünde sohbet ve tepkiler](docs/screenshots/overlay-chat-reactions.png)<br>Videonun üstünde mesajlar ve uçan emoji tepkileri. |
| ![Davet linkli açılır pencere](docs/screenshots/popup-room.png)<br>Eklenti penceresi, odada: davet linki ve oda kodu. | ![Açılır pencere, giriş](docs/screenshots/popup-lobby.png)<br>Eklenti penceresi, odaya girmeden: ad ve oda oluştur. |

> **Neden Stremio addon değil?** Stremio'nun addon sistemi yalnızca katalog, stream ve altyazı sağlar,
> oynatıcıyı kontrol edemez. Bu yüzden tarayıcı eklentisi ve WebSocket sunucusu kullanılıyor.

## Parçalar

| Klasör | Ne |
|---|---|
| `extension/` | Chrome / Edge eklentisi (Manifest V3). Firefox'a geçici eklenti olarak da yüklenir. |
| `server/` | Node.js WebSocket relay sunucusu. Oda başına varsayılan 2 kişi (`MAX_PER_ROOM`). |
| `render.yaml` | Render Blueprint (ücretsiz plan) |

## Kurulum

### 1. Sunucu

Eklentinin varsayılan sunucusu Render'da çalışıyor: `wss://stremio-sync-8u1a.onrender.com`.
Kendi sunucunu kurmak istersen:

- **Render (kalıcı, ücretsiz):** Repoyu GitHub'a gönder, Render Dashboard'da **New → Blueprint** ile repoyu seç ve **Apply** de.
  Adres `wss://<servis-adı>.onrender.com` olur. `main` dalına her push otomatik deploy edilir.
  Ücretsiz planda 15 dakika boşta kalınca uyur; ilk bağlantı 30 ile 60 saniye sürebilir, eklenti bu sırada kendisi tekrar dener.
- **Yerelde:**
  ```bash
  cd server
  npm install
  npm start          # ws://localhost:8080
  ```
  Arkadaşının erişmesi için tünel gerekir: `cloudflared tunnel --url http://localhost:8080`, sonra verilen adresi `wss://…` olarak kullan.

Kendi sunucunu kullanıyorsan eklentide **Gelişmiş → Sunucu adresi** alanına yaz.

### 2. Eklenti (iki kişi de)

- **Chrome / Edge:** `chrome://extensions` → Geliştirici modu → "Paketlenmemiş öğe yükle" → `extension` klasörü
- **Firefox:** `about:debugging#/runtime/this-firefox` → "Geçici eklenti yükle" → `extension/manifest.json`

Eklentiyi güncelledikten sonra `chrome://extensions` sayfasında yenile (↻) ve Stremio sekmesini de yenile.

### 3. Stremio

İki tarafta da **Stremio masaüstü uygulaması açık olmalı**. Uygulama, içeriği oynatan yerel streaming server'ı
(`http://127.0.0.1:11470`) çalıştırır. İzleme tarayıcıda, Stremio Web üzerinden yapılır.

### Tarayıcısız: Stremio masaüstü uygulaması (Windows, Stremio 5)

Stremio 5 aslında WebView2 içinde `https://web.stremio.com/` açar. Tek dosyalık `Stremio Sync.cmd` Stremio'yu
yerel hata ayıklama portuyla (`127.0.0.1:9333`) başlatır ve eklenti kodunu sayfaya ekler. Panel uygulamanın içinde çıkar.

- Üret: `powershell -ExecutionPolicy Bypass -File desktop\build.ps1` → masaüstüne `Stremio Sync.cmd` (eklenti kodu içinde).
  Eklenti değişince yeniden üret.
- Kullan: Stremio'yu tamamen kapat (tepsiden de), `Stremio Sync.cmd`'ye çift tıkla. Arka plandaki gizli PowerShell
  Stremio kapanınca kendisi çıkar.
- İlk çalıştırmada kendini `%LOCALAPPDATA%\StremioSync` altına kopyalar, masaüstüne Stremio ikonlu "Stremio Sync"
  kısayolu koyar ve `stremiosync://` linklerini o kopyaya bağlar (HKCU, yönetici izni gerekmez). Sonra indirilen
  `.cmd` silinebilir; kısayol kullanılır. Yeni sürümün `.cmd`'si bir kez çalıştırılınca kopya güncellenir.
- Apple TV görünümü: masaüstü sürümü Stremio'ya tvOS tarzı bir tema ekler (`desktop/theme-tv.css`, SF Pro, yoksa Inter yazı tipi,
  nötr siyah zemin, beyaz ana düğme). Panelde "Apple TV görünümü" anahtarıyla kapatılabilir.
- Davet linki `https://stremio-sync-8u1a.onrender.com/j/ODA#<içerik>`. Sayfa önce uygulamayı açar
  (`stremiosync://ODA/?h=…`), ayrıca "Tarayıcıda aç" butonu da gösterir. Stremio Sync ile zaten açıksa sadece odaya geçer.
- `desktop/shim.js`, `chrome.storage` ve port yerine `localStorage` ve sayfa içi port kullanır. Popup yok; oda paneldeki
  butonlarla kurulur.
- Port açıkken bu bilgisayardaki her program Stremio sayfasını kontrol edebilir. Güvenmediğin bir bilgisayarda kullanma.

## Kullanım

1. Stremio Web'de sağ üstteki **Birlikte izle** butonuna tıkla, adını yaz, **Oda oluştur** de. Davet linki panoya kopyalanır.
   Eklenti ikonundaki popup'tan da oda oluşturulabilir.
2. Linki arkadaşına gönder. Eklentisi kurulu olan linki açınca doğrudan odaya katılır.
   Link, kullandığın Stremio adresini ve açık içeriği (oynatıcı ya da detay sayfası) taşır, böylece aynı içerik açılır.
3. Biri durdurur, oynatır ya da sararsa diğerinde de aynısı olur. Biri başka bölüm veya film açarsa diğerinde de açılır.
4. Sohbet sağdaki panelde. Tek emojilik mesajlar iki ekranda da uçar. Panelde yazarken Stremio kısayolları
   (boşluk, oklar) tetiklenmez.

**Oda koduyla katılma:** Panelde ya da popup'ta **Gelişmiş → Oda koduyla katıl** alanına kodu ya da davet linkini yapıştır.

**Aynı bilgisayarda test:** Aynı tarayıcı profilinde iki sekme çalışmaz, çünkü ikisi tek bağlantıyı paylaşır.
İki farklı tarayıcı (Chrome ve Edge) ya da iki ayrı Chrome profili kullan.

## Nasıl senkron kalıyor

- **Oynatıcı olayları:** `play`, `pause`, `seeking` ve `ratechange` (oynatma hızı) dinlenir. `seeking` sarma anında gelir. `seeked` ise bazı kaynaklarda
  buffer dolana kadar gecikir, o yüzden kullanılmaz. Ağ gecikmesi (RTT/2) telafi edilir.
- **Yankı engelleme:** Karşıdan gelen değişikliği uyguladıktan sonra oluşan yerel olay, odanın son ortak durumuyla
  aynıysa geri gönderilmez.
- **Kayma düzeltme:** Oynarken her 5 saniyede konum paylaşılır. İki taraf da sorunsuz oynuyorsa ve son değişiklikten
  10 saniye geçtiyse, 3 saniyeden fazla önde olan taraf geridekine çekilir.
- **İçerik takibi:** Oynatıcıda başka bir içerik açılınca odaya bildirilir, karşı taraf aynı oynatıcı adresine geçer
  ve açanın konumundan başlar. Takip edenin "kaldığın yerden devam" atlaması 3 saniye boyunca bastırılır.
  Aynı bölümün başka kaynağı ya da detay sayfalarında gezinme takip edilmez.
  İki taraf farklı Stremio adreslerindeyse (biri web.stremio.com, diğeri app.strem.io) oynatıcı adresleri farklı
  biçimde olduğu için karşı tarafta içeriğin detay sayfası açılır; kaynak seçip oynatınca senkron devam eder.
  Tam otomatik takip için iki taraf da aynı adresi kullanmalı.
- **Hazır olma bekleme (`WAIT_FOR_PEERS`):** Video yüklenirken (ilk açılış, sarma sonrası, oynarken buffer) taraf "yükleniyor" bildirir.
  0,7 saniyeden kısa takılmalar bildirilmez. Hazır olan taraf yerel olarak durur, karşı taraf hazır olunca onun konumundan
  birlikte devam edilir. Kendisi hâlâ yüklenen taraf asla duraklatılmaz (duraklatılan video veri çekmeyi
  bırakabilir). Duraklatılmış video o anki karesi hazırsa "hazır" sayılır, böylece iki taraf birbirini sonsuza kadar beklemez.
- **Yükleme yüzdesi ve hız:** Yüzde, oynatma konumunun önünde yüklü olan verinin 4 saniyeye oranıdır.
  Hız ve peer sayısı Stremio'nun yerel sunucusundan okunur; kaynak bu bilgiyi vermezse gösterilmez.
- **Geç katılma:** Sunucu odanın son durumunu tutar. Sonradan katılan, izlenen içeriğe ve mevcut konuma otomatik gelir.

## Sunucu mesajları

| Tip | Yön | İçerik |
|---|---|---|
| `join` | istemci → sunucu | `room`, `name`, `id`. Aynı `id` ile tekrar gelen, eski bağlantısının yerine geçer. |
| `state` | iki yön | `paused`, `time`, `rate`, `href`. `time: -1` yalnızca içerik değişimi demektir. |
| `tick` | iki yön | Oynarken periyodik konum (kayma düzeltme) |
| `ready` | iki yön | `loading`, `phase`, `progress`, `info`, `time` (hazır olma bekleme ve katılımcı durumu) |
| `chat` | iki yön | `text` (en fazla 300 karakter) |
| `rename` | istemci → sunucu | `name`. Bağlantı kopmadan isim değiştirir. |
| `peers` / `joined` / `error` | sunucu → istemci | Odadakiler, katılma onayı, hata |

## Sorun giderme

- **Stremio Web "server is not available" diyor:** Bu bizim sunucumuzla değil, Stremio'nun yerel streaming server'ıyla ilgili.
  - Stremio uygulamasının açık olduğundan emin ol. `http://127.0.0.1:11470` adresi tarayıcıda açılmalı.
  - Chrome'da web.stremio.com için site ayarlarından "Yerel ağ erişimi" iznini ver.
  - Stremio Web'de Settings → Streaming server URL değeri `http://127.0.0.1:11470` olmalı.
  - Safari yerel sunucuya bağlanmayı engelliyor, Chrome ya da Edge kullan.
- **Panelde "Bağlanıyor" uzun sürüyor:** Render sunucusu uykudan uyanıyor olabilir, 1 dakikaya kadar bekle.
- **Video kendiliğinden başlamıyor:** Tarayıcı otomatik oynatmayı engellemiş olabilir, videoya bir kez tıkla.
- **Linke tıklayınca odaya girmiyor:** Eklenti kurulu mu ve güncel mi kontrol et, sonra sayfayı yenile.

## Gizlilik

Oynatıcıdayken kopyalanan davet linki, adresteki stream bilgisini içerir. Kullandığın kaynağa göre bu kişisel bir oynatma linki olabilir, bu yüzden linki yalnızca güvendiğin kişilerle paylaş. Sunucu mesajları yalnızca aktarır ve odanın son durumu dışında hiçbir şey saklamaz.
Avatar resimleri eklentinin içine gömülüdür, hiçbir siteden yüklenmez; sunucuya sadece seçilen avatarın kısa anahtarı (ör. `n3`) gider.

## Avatarlar

Çizimler [DiceBear](https://www.dicebear.com) ile üretilir, ikisi de CC BY 4.0:
- "Emoji": [Fun Emoji Set](https://www.dicebear.com/styles/fun-emoji/), Davis Uche
- "Çizgi roman": [Adventurer](https://www.dicebear.com/styles/adventurer/), Lisa Wischofsky

## Sınırlar

- Stremio mobil uygulamasında çalışmaz. Masaüstünde yalnızca Windows'ta Stremio 5 ile (`Stremio Sync.cmd`) çalışır.
- Varsayılan olarak oda başına en fazla 8 kişi (`MAX_PER_ROOM`). Odayı açan kişi oda sahibidir; isterse oynatmayı sadece kendisi kontrol eder.
- Sohbet geçmişi saklanmaz; sayfa yenilenince temizlenir.
