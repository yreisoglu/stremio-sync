const $ = (id) => document.getElementById(id);
let cfg = {};
let contentHash = '';

function newRoomId() {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
}

// Link, açık sekmedeki içeriği (detay ya da oynatıcı) taşır.
const isContent = (h) => h.startsWith('#/player/') || h.startsWith('#/detail/');
// Sunucudaki davet sayfası masaüstü uygulamasını ya da tarayıcıyı seçtirir
const inviteLink = () => `https://stremio-sync-8u1a.onrender.com/j/${encodeURIComponent(cfg.room)}${contentHash || '#/'}`;

function parseRoom(value) {
  let v = value.trim();
  try { const u = new URL(v); v = u.searchParams.get('sync') || (/\/j\/([^/]+)/.exec(u.pathname) || [])[1] || v; } catch {}
  v = v.trim().toLowerCase();
  return /^[a-z0-9-]{4,64}$/.test(v) ? v : '';
}
const inRoom = () => cfg.enabled && !!cfg.room;

async function load() {
  cfg = await chrome.storage.local.get(['server', 'room', 'name', 'enabled', 'status']);
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = tab && tab.url ? new URL(tab.url) : null;
    if (url && /^(web\.stremio\.com|app\.strem\.io)$/.test(url.hostname)) {
      if (isContent(url.hash)) contentHash = url.hash;
    }
  } catch {}
  if (!$('name').value) $('name').value = cfg.name || '';
  render();
}

function render() {
  const room = inRoom();
  $('lobby').hidden = room;
  $('room').hidden = !room;
  const s = cfg.status || {};
  $('code-show').hidden = !room;
  $('code').textContent = cfg.room || '';
  if (!room) {
    $('title').textContent = 'Birlikte izle';
    $('dot').className = 'dot';
    $('status').textContent = 'Henüz bir odada değilsin';
    return;
  }
  $('link').value = inviteLink();
  const together = s.state === 'connected' && s.peers > 1;
  $('title').textContent = together ? s.names.join(' ve ') : 'Oda hazır';
  $('dot').className = 'dot ' + (s.state || '');
  $('status').textContent =
    s.state === 'connected' ? (together ? 'Senkron izliyorsunuz' : 'Arkadaşın bekleniyor')
    : s.state === 'connecting' ? 'Bağlanıyor, ilk açılış 1 dakika sürebilir'
    : s.state === 'error' ? (s.error || 'Bağlantı hatası')
    : 'Stremio Web sekmesini aç';
}

async function copy() {
  try {
    await navigator.clipboard.writeText(inviteLink());
    $('copy').textContent = 'Kopyalandı';
  } catch {
    $('link').select();
    $('copy').textContent = 'Linki seçip kopyala';
  }
  setTimeout(() => ($('copy').textContent = 'Linki kopyala'), 1800);
}

$('create').addEventListener('click', async () => {
  const name = $('name').value.trim() || cfg.name || 'Misafir';
  await chrome.storage.local.set({ room: newRoomId(), name, enabled: true });
  cfg = await chrome.storage.local.get(['server', 'room', 'name', 'enabled', 'status']);
  render();
  copy();
});
$('name').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('create').click(); });
$('copy').addEventListener('click', copy);
async function joinByCode() {
  const room = parseRoom($('code-input').value);
  $('code-error').hidden = !!room;
  if (!room) return;
  const name = $('name').value.trim() || cfg.name || 'Misafir';
  $('code-input').value = '';
  await chrome.storage.local.set({ room, name, enabled: true });
}
$('join').addEventListener('click', joinByCode);
$('code-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinByCode(); });
$('link').addEventListener('focus', () => $('link').select());
$('leave').addEventListener('click', () => chrome.storage.local.set({ room: '', enabled: false }));

chrome.storage.onChanged.addListener(async (c, area) => {
  if (area !== 'local') return;
  cfg = await chrome.storage.local.get(['server', 'room', 'name', 'enabled', 'status']);
  render();
});

load();
