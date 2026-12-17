// WebSocket bağlantısı burada tutulur (sayfa CSP'sine takılmamak için).
// Content script'ler port üzerinden konuşur.
const DEFAULT_SERVER = 'wss://stremio-sync-8u1a.onrender.com';
const ports = new Set();
let ws = null;
let cfg = null;
let status = { state: 'disconnected', peers: 0, names: [], error: '' };
let rtt = 0;
let retryTimer = null;
let pingTimer = null;
let joinedName = null;   // sunucuya en son bildirilen isim

// Eklentinin kalıcı kimliği: yeniden bağlanınca sunucu eski bağlantının yerine koyar
async function clientId() {
  const { clientId } = await chrome.storage.local.get('clientId');
  if (clientId) return clientId;
  const id = crypto.randomUUID();
  await chrome.storage.local.set({ clientId: id });
  return id;
}

function emit(msg) {
  for (const p of ports) {
    try { p.postMessage(msg); } catch {}
  }
}

function setStatus(patch) {
  status = { ...status, ...patch };
  emit({ type: 'status', status });
  chrome.storage.local.set({ status }).catch?.(() => {});
}

async function loadCfg() {
  const d = await chrome.storage.local.get(['server', 'room', 'name', 'enabled', 'avatar']);
  d.server = d.server || DEFAULT_SERVER;
  cfg = d;
  return d;
}

function closeWs() {
  clearTimeout(retryTimer);
  clearInterval(pingTimer);
  if (ws) {
    ws.onclose = null;
    try { ws.close(); } catch {}
    ws = null;
  }
}

async function connect() {
  closeWs();
  await loadCfg();
  if (!cfg.enabled || !cfg.server || !cfg.room || ports.size === 0) {
    setStatus({ state: 'disconnected', peers: 0, names: [], error: '' });
    return;
  }
  setStatus({ state: 'connecting', error: '' });
  const id = await clientId();
  let sock;
  try {
    sock = new WebSocket(cfg.server);
  } catch (e) {
    setStatus({ state: 'error', error: 'Geçersiz sunucu adresi' });
    return;
  }
  ws = sock;
  sock.onopen = () => {
    joinedName = cfg.name || 'Misafir';
    sock.send(JSON.stringify({ type: 'join', room: cfg.room, name: joinedName, id, avatar: cfg.avatar || '' }));
    pingTimer = setInterval(() => {
      if (sock.readyState === 1) sock.send(JSON.stringify({ type: 'ping', t: Date.now() }));
    }, 10000);
    sock.send(JSON.stringify({ type: 'ping', t: Date.now() }));
  };
  sock.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'pong') { rtt = Date.now() - msg.t; return; }
    if (msg.type === 'joined') setStatus({ state: 'connected', error: '' });
    else if (msg.type === 'peers') {
      setStatus({ peers: msg.count, names: msg.names, avatars: msg.avatars || [], me: msg.me ?? -1, owner: msg.owner ?? -1, hostOnly: !!msg.hostOnly });
    }
    else if (msg.type === 'error') setStatus({ state: 'error', error: msg.message });
    emit(msg);
  };
  sock.onclose = () => {
    clearInterval(pingTimer);
    ws = null;
    if (status.state !== 'error') setStatus({ state: 'disconnected', peers: 0, names: [] });
    // Oda dolu gibi hatalarda tekrar deneme; aksi halde 3 sn sonra tekrar bağlan
    if (status.state !== 'error' && cfg?.enabled && ports.size > 0) {
      retryTimer = setTimeout(connect, 3000);
    }
  };
  sock.onerror = () => {
    if (status.state === 'connecting') setStatus({ error: 'Sunucuya ulaşılamadı' });
  };
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'sync') return;
  ports.add(port);
  port.postMessage({ type: 'status', status });
  if (!ws) connect();
  port.onMessage.addListener((msg) => {
    if (!msg || !ws || ws.readyState !== 1) return;
    if (msg.type === 'state' || msg.type === 'tick' || msg.type === 'ready') {
      ws.send(JSON.stringify({ ...msg, lat: rtt / 2000 }));
    } else if (msg.type === 'chat' || msg.type === 'fx' || msg.type === 'settings' || msg.type === 'typing') {
      ws.send(JSON.stringify(msg));
    }
  });
  port.onDisconnect.addListener(() => {
    ports.delete(port);
    if (ports.size === 0) closeWs();
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.server || changes.room || changes.enabled) { connect(); return; }
  if (changes.avatar) {
    if (cfg) cfg.avatar = changes.avatar.newValue || '';
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'avatar', avatar: changes.avatar.newValue || '' }));
  }
  if (changes.name) {
    const name = changes.name.newValue || 'Misafir';
    if (cfg) cfg.name = name;
    // Bağlıysak sadece ismi güncelle; yeniden bağlanma (oda doluluk yarışına yol açıyordu)
    if (ws && ws.readyState === 1 && status.state === 'connected') {
      if (name !== joinedName) {
        joinedName = name;
        ws.send(JSON.stringify({ type: 'rename', name }));
      }
    } else {
      connect();
    }
  }
});
