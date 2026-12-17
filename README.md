# Stremio Sync

Watch party for [Stremio](https://www.stremio.com/): two or more people watch the same title in sync, with chat and emoji reactions (think Teleparty, but for Stremio). Everyone controls playback.

> Turkish version: [README.tr.md](README.tr.md)

> **Disclaimer:** This is a non-commercial hobby project made for personal use with friends. It is not affiliated with, endorsed by or sponsored by Stremio. "Stremio" is a trademark of its respective owner. The project does not host, provide, index or distribute any media content; it only synchronises playback state (play, pause, position) between people who already use Stremio. Users are responsible for what they watch and for following the laws and terms of service that apply to them. Provided as is, without warranty.

## Features

- **Shared controls:** play, pause, seek and playback speed apply to everyone in the room.
- **Invite links:** creating a room copies a link; opening it joins the room and the same title.
- **Content follow:** when someone opens another episode or movie, the others follow.
- **Wait for peers:** if a peer is still buffering, the ready ones wait and resume together.
- **Presence panel:** shows who is watching, paused, waiting or loading (with progress, speed and peer count).
- **Chat and reactions:** short on-screen messages, emoji picker, floating reactions. The chat box can be dragged and remembers its position.
- **Desktop mode (Windows, Stremio 5):** a single `.cmd` launcher injects the sync code into the Stremio desktop app.

Works on `web.stremio.com` and `app.strem.io`.

## Screenshots

Images use a generated test pattern as the "video". The extension UI itself is in Turkish; these images show the same screens with English text (Turkish versions are in [README.tr.md](README.tr.md)).

| | |
|---|---|
| ![Sync panel with chat](docs/screenshots/en/panel-chat.png)<br>Sync panel: who is watching, shared position, chat with timestamps. | ![Room page](docs/screenshots/en/panel-room.png)<br>Room page: participants and their state, invite link, options. |
| ![Waiting for a peer](docs/screenshots/en/panel-waiting.png)<br>A peer is still loading (progress, speed, peers); the ready side waits. | ![Chat and reactions over the video](docs/screenshots/en/overlay-chat-reactions.png)<br>Chat messages and floating emoji reactions over the video. |
| ![Popup with invite link](docs/screenshots/en/popup-room.png)<br>Extension popup inside a room: invite link and room code. | ![Popup lobby](docs/screenshots/en/popup-lobby.png)<br>Extension popup before joining: name and create room. |

## Why not a Stremio addon?

Addons can only provide catalogs, streams and subtitles. They cannot control the player, so this project uses a browser extension plus a WebSocket relay server.

## Architecture

| Folder | What it is |
|---|---|
| `extension/` | Chrome/Edge extension (Manifest V3); also loads in Firefox as a temporary add-on |
| `server/` | Node.js WebSocket relay (`ws`). Rooms live in memory, nothing is persisted |
| `desktop/` | Windows launcher and mpv bridge for the Stremio 5 desktop app |
| `render.yaml` | [Render](https://render.com) Blueprint for one-click deploy |

## Getting started

### 1. Server

Run it locally:

```bash
cd server
npm install
npm start   # ws://localhost:8080
```

or deploy it on Render (**New -> Blueprint**, pick this repo). Environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | Listen port |
| `MAX_PER_ROOM` | `8` | Maximum people per room |

Point the extension at your server under **Advanced -> Server address** (`wss://your-host`).

### 2. Extension (everyone in the room)

- **Chrome / Edge:** `chrome://extensions` -> Developer mode -> Load unpacked -> select `extension/`
- **Firefox:** `about:debugging#/runtime/this-firefox` -> Load Temporary Add-on -> `extension/manifest.json`

### 3. Stremio

The Stremio desktop app must be running on each machine (it provides the local streaming server on `http://127.0.0.1:11470`). You then watch in Stremio Web.

### Desktop mode (Windows, Stremio 5)

```powershell
powershell -ExecutionPolicy Bypass -File desktop\build.ps1
```

This builds a single `Stremio Sync.cmd`. Close Stremio completely, then run it. Note: it starts Stremio with a local debug port, so any program on that machine can control the Stremio page while it runs. Do not use it on machines you do not trust.

## How sync works

- Listens to `play`, `pause`, `seeking` and `ratechange` on the video element and compensates for network latency (RTT/2).
- **Echo suppression:** a local event that matches the last shared room state is not sent back.
- **Drift correction:** while playing, positions are shared every 5 s; a peer more than 3 s ahead is pulled back.
- **Late joiners:** the server keeps the room's last state, so newcomers land on the same title and position.

### Protocol

| Message | Direction | Payload |
|---|---|---|
| `join` | client -> server | `room`, `name`, `id` |
| `state` | both | `paused`, `time`, `rate`, `href` |
| `tick` | both | periodic position (drift correction) |
| `ready` | both | `loading`, `phase`, `progress`, `info`, `time` |
| `chat` | both | `text` (max 300 chars) |
| `rename` | client -> server | `name` |

## Limitations

- No mobile support. Desktop mode is Windows + Stremio 5 only.
- Chat history is not stored.
- The free Render plan sleeps after 15 minutes idle, so the first connection can take up to a minute.

## Privacy

The server only relays messages and keeps the room's last state in memory. An invite link contains the current stream info from the page address, which can include a personal playback link depending on the source you use, so share it only with people you trust.

## Credits

Avatars are generated with [DiceBear](https://www.dicebear.com) (CC BY 4.0): Fun Emoji by Davis Uche, Adventurer by Lisa Wischofsky.
