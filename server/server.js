// Stremio Sync - WebSocket relay server
// Odalar: aynı oda kodunu giren kişiler birbirinin play/pause/seek olaylarını alır.
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 8080;
const MAX_PER_ROOM = Number(process.env.MAX_PER_ROOM) || 8;

/** room -> { clients: Set<ws>, state: {paused,time,at,href,by} | null, ownerId, hostOnly } */
const rooms = new Map();

// Davet linki /j/ODA#<içerik>: masaüstü uygulamasını (stremiosync://) dener, tarayıcı yolunu da sunar.
const joinPage = (room) => `<!doctype html><html lang="tr"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Stremio Sync daveti</title>
<style>body{font:16px system-ui,sans-serif;background:#141221;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0}
main{max-width:420px;padding:24px;text-align:center}a{display:block;margin:12px 0;padding:14px;border-radius:10px;background:#7b5bf5;color:#fff;text-decoration:none;font-weight:600}
a.alt{background:#2a2740}p{color:#aaa;font-size:14px}</style>
<main><h2>Odaya katıl: ${room}</h2>
<a id="desk" href="#">Stremio uygulamasında aç</a>
<a id="web" class="alt" href="#">Tarayıcıda aç (Chrome eklentisi)</a>
<p>Uygulama açılmadıysa önce masaüstündeki "Stremio Sync" dosyasını bir kez çift tıkla, sonra bu linke tekrar gel.</p></main>
<script>
const h = /^#\\/\\S*$/.test(location.hash) ? location.hash : '#/';
const desk = 'stremiosync://${room}/?h=' + encodeURIComponent(h);
document.getElementById('desk').href = desk;
document.getElementById('web').href = 'https://web.stremio.com/?sync=${room}' + h;
location.href = desk;
</script></html>`;

const server = http.createServer((req, res) => {
  // Oda kodu regex ile sınırlı; HTML'e güvenle girer
  const m = /^\/j\/([a-z0-9-]{4,64})\/?$/.exec(req.url.split('?')[0]);
  if (m) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(joinPage(m[1]));
  }
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(`stremio-sync ok - ${rooms.size} oda aktif\n`);
});

const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });

function send(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function broadcast(room, msg, except) {
  for (const c of room.clients) if (c !== except) send(c, msg);
}

// Oda sahibi: odayı ilk açan (istemci kimliğiyle; yeniden bağlanınca sahiplik korunur). Ayrılırsa sıradaki devralır.
const isOwner = (room, ws) => !!room.ownerId && ws.clientId === room.ownerId;

function peersMsg(room) {
  const list = [...room.clients];
  return {
    type: 'peers', count: list.length, names: list.map((c) => c.name), avatars: list.map((c) => c.avatar || ''),
    owner: list.findIndex((c) => isOwner(room, c)), hostOnly: !!room.hostOnly,
  };
}

// Katılımcı listesi herkese, her birine kendi sırası (me) ile gider: istemci sahip olup olmadığını buradan anlar
function sendPeers(room, extra = {}, except) {
  const base = peersMsg(room);
  [...room.clients].forEach((c, i) => { if (c !== except) send(c, { ...base, ...extra, me: i }); });
}

// Sadece sahip kontrol ediyorsa: reddet ve gönderene odanın durumunu geri yolla (onu geri sarar)
function deny(room, ws) {
  send(ws, { type: 'denied', owner: [...room.clients].find((c) => isOwner(room, c))?.name || '' });
  const s = room.state;
  if (!s) return;
  const elapsed = s.paused ? 0 : ((Date.now() - s.at) / 1000) * (s.rate || 1);
  send(ws, { type: 'state', paused: s.paused, time: s.time + elapsed, rate: s.rate, href: s.href, by: s.by, lat: 0, initial: true });
}

// Avatar kimliği istemcideki listeden kısa bir anahtar (ör. n3, c7); URL değil
const cleanAvatar = (v) => (typeof v === 'string' && /^[a-z0-9]{1,8}$/.test(v) ? v : '');

function leave(ws) {
  const room = ws.roomId && rooms.get(ws.roomId);
  if (!room) return;
  room.clients.delete(ws);
  if (room.clients.size === 0) rooms.delete(ws.roomId);
  else {
    if (isOwner(room, ws)) {
      room.ownerId = [...room.clients][0].clientId;
      room.hostOnly = false; // yeni sahip kendisi açsın
    }
    sendPeers(room, { left: ws.name });
  }
  ws.roomId = null;
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'ping') return send(ws, { type: 'pong', t: msg.t });

    if (msg.type === 'join') {
      leave(ws);
      const roomId = String(msg.room || '').trim().toLowerCase().slice(0, 64);
      if (!roomId) return send(ws, { type: 'error', message: 'Oda kodu boş' });
      let room = rooms.get(roomId);
      if (!room) rooms.set(roomId, (room = { clients: new Set(), state: null, ownerId: '', hostOnly: false }));
      // Aynı eklenti yeniden bağlandıysa (isim değişimi, internet kopması) eski bağlantısının yerine geçer
      const id = typeof msg.id === 'string' && msg.id ? msg.id.slice(0, 64) : `anon-${Math.random().toString(36).slice(2)}`;
      if (id) {
        for (const old of room.clients) {
          if (old !== ws && old.clientId === id) {
            room.clients.delete(old);
            old.roomId = null;
            old.terminate();
          }
        }
      }
      if (room.clients.size >= MAX_PER_ROOM)
        return send(ws, { type: 'error', message: `Oda dolu (en fazla ${MAX_PER_ROOM} kişi)` });
      ws.roomId = roomId;
      ws.clientId = id;
      ws.name = String(msg.name || 'Misafir').slice(0, 32);
      ws.avatar = cleanAvatar(msg.avatar);
      room.clients.add(ws);
      if (!room.ownerId || ![...room.clients].some((c) => isOwner(room, c))) room.ownerId = id;
      send(ws, { type: 'joined', room: roomId });
      sendPeers(room, { joined: ws.name }, ws);
      send(ws, { ...peersMsg(room), me: [...room.clients].indexOf(ws) });
      // Geç katılan son durumu alır
      if (room.state) {
        const s = room.state;
        const elapsed = s.paused ? 0 : ((Date.now() - s.at) / 1000) * (s.rate || 1);
        send(ws, { type: 'state', paused: s.paused, time: s.time + elapsed, rate: s.rate, href: s.href, by: s.by, lat: 0, initial: true });
      }
      return;
    }

    const room = ws.roomId && rooms.get(ws.roomId);
    if (!room) return;

    const locked = room.hostOnly && !isOwner(room, ws);

    if (msg.type === 'state') {
      if (locked) return deny(room, ws);
      const time = Number(msg.time);
      if (!Number.isFinite(time)) return;
      // Oynatma hızı: 0.1x-16x arası geçerli; yoksa odanın önceki hızı korunur
      const r = Number(msg.rate);
      const rate = Number.isFinite(r) && r >= 0.1 && r <= 16 ? r : (room.state && room.state.rate) || 1;
      room.state = { paused: !!msg.paused, time, rate, at: Date.now(), href: String(msg.href || ''), by: ws.name };
      broadcast(room, { type: 'state', paused: !!msg.paused, time, rate, href: room.state.href, by: ws.name, lat: Number(msg.lat) || 0, force: !!msg.force }, ws);
    } else if (msg.type === 'tick') {
      if (locked) return; // kayma düzeltmesi de sahibi geri çekmesin
      const time = Number(msg.time);
      if (!Number.isFinite(time)) return;
      broadcast(room, { type: 'tick', paused: !!msg.paused, time, href: String(msg.href || ''), by: ws.name, lat: Number(msg.lat) || 0 }, ws);
    } else if (msg.type === 'rename') {
      const name = String(msg.name || '').trim().slice(0, 32);
      if (!name || name === ws.name) return;
      const from = ws.name;
      ws.name = name;
      sendPeers(room, { renamed: { from, to: name } }, ws);
      send(ws, { ...peersMsg(room), me: [...room.clients].indexOf(ws) });
    } else if (msg.type === 'ready') {
      // Hazır olma durumu: içerik yükleniyorsa karşı taraf bekler
      const time = Number(msg.time);
      const progress = Number(msg.progress);
      broadcast(room, {
        type: 'ready',
        loading: !!msg.loading,
        phase: String(msg.phase || '').slice(0, 16),
        progress: Number.isFinite(progress) ? Math.max(0, Math.min(100, Math.round(progress))) : null,
        info: String(msg.info || '').slice(0, 60),
        time: Number.isFinite(time) ? time : null,
        by: ws.name,
        lat: Number(msg.lat) || 0,
      }, ws);
    } else if (msg.type === 'avatar') {
      const avatar = cleanAvatar(msg.avatar);
      if (avatar === (ws.avatar || '')) return;
      ws.avatar = avatar;
      sendPeers(room);
    } else if (msg.type === 'chat') {
      const text = String(msg.text || '').slice(0, 300);
      // t: mesaj yazıldığında videonun konumu (sn), href: hangi içerik; tıklanınca oraya sarılır
      const t = msg.t == null ? NaN : Number(msg.t); // Number(null) 0 olur; zamansız mesaj "0:00" göstermesin
      if (text) broadcast(room, {
        type: 'chat', text, by: ws.name,
        t: Number.isFinite(t) && t >= 0 ? t : null,
        href: String(msg.href || '').slice(0, 2000),
      }, ws);
    } else if (msg.type === 'fx') {
      // Görsel efektler (ör. 3-2-1 geri sayım); sadece aktarılır
      const kind = String(msg.kind || '');
      if (kind === 'countdown' && !locked) broadcast(room, { type: 'fx', kind, by: ws.name }, ws);
    } else if (msg.type === 'settings') {
      // Oda ayarları sadece sahipten: hostOnly = oynatmayı sadece sahip kontrol eder
      if (!isOwner(room, ws)) return;
      room.hostOnly = !!msg.hostOnly;
      sendPeers(room);
    } else if (msg.type === 'typing') {
      broadcast(room, { type: 'typing', by: ws.name }, ws);
    }
  });

  ws.on('close', () => leave(ws));
  ws.on('error', () => leave(ws));
});

// Ölü bağlantıları temizle
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, () => console.log(`stremio-sync sunucusu :${PORT} portunda çalışıyor`));
