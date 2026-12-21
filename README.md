# Video Splitter

A local desktop tool for cutting any video into named sections and exporting each
section as **audio only** or **video + audio** — frame-accurate, on Mac and Windows.

Built with Electron + ffmpeg (bundled — no system install required).

![timeline](docs/screenshot.png)

## Features

- **Open any media file** — mp4, mov, mkv, webm, avi, mp3, wav, and almost anything ffmpeg can read
- **Zoomable timeline** — from sub-second precision to multi-hour videos (⌘+scroll or pinch to zoom, scroll to pan, `0` to fit)
- **Audio scrubbing** — drag the playhead and hear the audio as you go
- **Sections** — mark as many sections as you want; each gets a name, start/end, and its own export format
- **Frame-accurate cuts** — sections are re-encoded, so cuts land exactly where you set them
- **Export formats** — video: MP4 / MOV / WebM · audio: M4A / MP3 / WAV
- **Batch export** with per-section progress, cancel, and "Show in Finder/Explorer"

## Keyboard shortcuts

| Key | Action |
|---|---|
| `Space` | Play / pause |
| `N` | Add section |
| `I` / `O` | Set selected section's start / end at playhead |
| `←` / `→` | Move playhead ±1s (hold `Shift` for ±1 frame) |
| `+` / `−` | Zoom in / out |
| `0` | Fit whole video |
| `⌘O` | Open video |

## Run from source

Requires [Node.js](https://nodejs.org) 18+.

```sh
npm install
npm start
```

## Build installers

```sh
npm run build:mac   # .dmg + .zip (run on macOS)
npm run build:win   # NSIS .exe installer (run on Windows)
```

Prebuilt installers for both platforms are attached to every
[GitHub Release](../../releases) — download instead of building.

## Notes

- Cuts re-encode with H.264 (CRF 18) + AAC for frame accuracy; audio-only exports
  re-encode the audio stream so section boundaries are sample-accurate.
- macOS builds are unsigned — on first launch right-click the app → **Open** if
  Gatekeeper complains.
- Files never leave your machine; all processing is local via bundled ffmpeg.