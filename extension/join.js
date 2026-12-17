// document_start: sayfa scriptlerinden önce çalışır.
// 1) Davet linkindeki ?sync=ODA parametresini yakalar, odaya katılır, parametreyi adresten siler.
// 2) Panelde yazı yazarken Stremio'nun klavye kısayollarının (boşluk = durdur, oklar = sar) tetiklenmesini engeller.
(() => {
  if (window.top !== window) return;

  try {
    const params = new URLSearchParams(location.search);
    const room = (params.get('sync') || '').trim().toLowerCase();
    if (/^[a-z0-9-]{4,64}$/.test(room)) {
      chrome.storage.local.set({ room, enabled: true, joinedAt: Date.now() });
      params.delete('sync');
      const q = params.toString();
      history.replaceState(history.state, '', location.pathname + (q ? '?' + q : '') + location.hash);
    }
  } catch {}

  const guard = (e) => {
    const path = e.composedPath ? e.composedPath() : [];
    const target = path[0];
    const root = target && target.getRootNode ? target.getRootNode() : null;
    if (!root || !root.host || root.host.id !== 'stremio-sync-root') return;
    e.stopImmediatePropagation();
    if (e.type === 'keydown' && typeof window.__stremioSyncKey === 'function') window.__stremioSyncKey(e);
  };
  for (const type of ['keydown', 'keyup', 'keypress']) window.addEventListener(type, guard, true);
})();
