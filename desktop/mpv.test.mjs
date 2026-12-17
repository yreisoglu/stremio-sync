// mpv.js'in "yüklendi" kararını sahte olaylarla dener: node desktop/mpv.test.mjs
import fs from 'fs';
const src = fs.readFileSync(new URL('./mpv.js', import.meta.url), 'utf8');
const doc = new EventTarget();
globalThis.document = doc; globalThis.window = globalThis;
globalThis.CustomEvent = class extends Event { constructor(t, o) { super(t); this.detail = o?.detail; } };
new Function(src)();
const send = (name, data) => doc.dispatchEvent(new CustomEvent('ss-mpv', { detail: JSON.stringify({ args: ['mpv-prop-change', { name, data }] }) }));
const v = () => window.__stremioSyncVideo();
let loaded = 0; const on = () => v() && v().addEventListener('loadedmetadata', () => loaded++);
const ok = (c, m) => { console.log((c ? 'GEÇTİ ' : 'KALDI ') + m); if (!c) process.exitCode = 1; };
// 1) ilk açılış: süre gelir
send('path', 'a.mkv'); on(); send('duration', 1260); send('time-pos', 0);
ok(v().readyState === 4 && loaded === 1, 'ilk açılış: süre gelince yüklendi');
// 2) aynı bölüm yeniden açılır, süre aynı (olay yok), duraklatılmış 0'da
send('path', 'b.mkv'); send('path', 'a.mkv'); loaded = 0;
ok(v().readyState === 0, 'yeniden açılış: önce yükleniyor');
send('duration', 1260); send('time-pos', 0.0);
ok(v().readyState === 4 && loaded === 1, 'yeniden açılış, aynı süre, duraklatılmış: ilk konumla yüklendi');
// 3) süre bilinmiyorken konum gelirse hemen yüklendi sayılmaz
send('path', 'c.mkv'); send('duration', 0); loaded = 0; send('time-pos', 5);
ok(v().readyState === 0, 'süre yokken tek konum: henüz yüklenmedi');
send('duration', 900);
ok(v().readyState === 4, 'süre gelince yüklendi');
