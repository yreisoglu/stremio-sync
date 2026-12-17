# Stremio Sync

Teleparty-style watch party for Stremio Web (web.stremio.com and app.strem.io/shell-v4.4). Both sides control playback.

## Layout
- `extension/`: Chrome MV3 extension. `join.js` (document_start: `?sync=` invite links, blocks Stremio shortcuts while typing), `content.js` (sync, content follow, panel, chat), `background.js` (WebSocket), `popup.*`.
- `server/server.js`: Node `ws` relay. Rooms are kept in memory, max 2 per room (`MAX_PER_ROOM`).
- `desktop/`: Stremio desktop (mpv) work. The `.ps1` scripts are Windows-only.
- `render.yaml`: Render free plan. Pushing to `main` deploys `wss://stremio-sync-8u1a.onrender.com`.

## Protocol
Message types: `join` (room, name, id), `state` (paused, time, rate, href; `time: -1` = content change only), `tick` (drift), `ready` (loading, phase, progress, info), `chat`, `rename`. Changing a message field needs a server change and a push (redeploy).

## Gotchas
- Stremio may change URLs with pushState, so `hashchange` is not enough. content.js polls the hash every 500 ms.
- The two shells write player URLs differently. Matching uses `contentKey()` (type/id/videoId). On a shell mismatch the follower opens the detail page.
- A side that is still loading is never paused (paused video can stop buffering). `WAIT_FOR_PEERS` holds only the side that is ready.
- Echo suppression compares local events with the last shared state (`shared`). It does not use flags.
- Test without real Stremio: use headless Chrome with fake `<video>` harness pages (two iframes plus a fake bus).

## Release
Bump `extension/manifest.json` version. Zip the `extension/` contents for the friend. Push from a shell that has GitHub auth.
