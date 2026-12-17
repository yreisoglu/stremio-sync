// Masaüstü Stremio (WebView2) için chrome.* yerine geçer.
// storage.local = localStorage, runtime.connect = sayfa içi port (background.js aynı sayfada çalışır).
const KEY = 'stremioSync:';
const storeListeners = [];
const connectListeners = [];

const read = (k) => {
  try {
    const v = localStorage.getItem(KEY + k);
    return v == null ? undefined : JSON.parse(v);
  } catch { return undefined; }
};
const fire = (changes) => {
  if (!Object.keys(changes).length) return;
  for (const f of storeListeners) setTimeout(() => f(changes, 'local'));
};
const keyList = (keys) => typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys || {});

const local = {
  async get(keys) {
    const out = keys && !Array.isArray(keys) && typeof keys === 'object' ? { ...keys } : {};
    for (const k of keyList(keys)) {
      const v = read(k);
      if (v !== undefined) out[k] = v;
    }
    return out;
  },
  async set(obj) {
    const changes = {};
    for (const [k, v] of Object.entries(obj)) {
      const old = read(k);
      const s = JSON.stringify(v);
      if (JSON.stringify(old) === s) continue; // Chrome da değişmeyen değerde onChanged atmaz
      localStorage.setItem(KEY + k, s);
      changes[k] = { oldValue: old, newValue: v };
    }
    fire(changes);
  },
  async remove(keys) {
    const changes = {};
    for (const k of keyList(keys)) {
      const old = read(k);
      if (old === undefined) continue;
      localStorage.removeItem(KEY + k);
      changes[k] = { oldValue: old };
    }
    fire(changes);
  },
};

function end(name) {
  const msgL = [], discL = [];
  return { msgL, discL, port: { name, onMessage: { addListener: (f) => msgL.push(f) }, onDisconnect: { addListener: (f) => discL.push(f) } } };
}

function connect({ name = '' } = {}) {
  const a = end(name), b = end(name);
  let open = true;
  const wire = (from, to) => {
    from.port.postMessage = (m) => {
      if (!open) throw new Error('Port kapalı');
      const copy = structuredClone(m);
      setTimeout(() => open && to.msgL.forEach((f) => f(copy, to.port)));
    };
    from.port.disconnect = () => {
      if (!open) return;
      open = false;
      setTimeout(() => to.discL.forEach((f) => f(to.port)));
    };
  };
  wire(a, b);
  wire(b, a);
  setTimeout(() => connectListeners.forEach((f) => f(b.port)));
  return a.port;
}

window.chrome = {
  storage: { local, onChanged: { addListener: (f) => storeListeners.push(f) } },
  runtime: { connect, onConnect: { addListener: (f) => connectListeners.push(f) } },
};
