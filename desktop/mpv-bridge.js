// Sayfanın kendi dünyasında çalışır (chrome.webview sadece burada var).
// Masaüstü Stremio videoyu mpv ile oynatır; kabukla konuşma chrome.webview mesajlarıyla olur.
// mpv durum değişikliklerini 'ss-mpv' olayıyla yalıtılmış dünyaya aktarır, 'ss-mpv-cmd' ile gelen komutları kabuğa yollar.
(() => {
  const wv = window.chrome && window.chrome.webview;
  if (!wv || window.__ssMpvBridge) return;
  window.__ssMpvBridge = true;
  wv.addEventListener('message', (e) => {
    const d = typeof e.data === 'string' ? e.data : JSON.stringify(e.data);
    if (d.includes('"mpv-prop-change"')) document.dispatchEvent(new CustomEvent('ss-mpv', { detail: d }));
  });
  // Stremio Web'in kendi gönderdiği biçim: {id, type: 6, args: [olay, veri]}
  document.addEventListener('ss-mpv-cmd', (e) => wv.postMessage(JSON.stringify({ id: 0, type: 6, args: JSON.parse(e.detail) })));
})();
