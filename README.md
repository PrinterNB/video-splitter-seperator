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
- **Export formats** — video: MP4 / MOV / WebM · audio: **FLAC / WAV / ALAC (lossless, full source bit depth)** / AAC (M4A) / MP3
- **Project files** (`.vsplit`) — save your sections + source-video reference and reopen later;
  double-click a project file to open it. Warns if the source video moved or changed.
- **Batch export** with per-section progress, cancel, and "Show in Finder/Explorer"

### Audio quality

Audio-only sections default to **FLAC (lossless)** — the decoded source audio is
encoded without any quality loss, at the source's sample rate, channel count, and
bit depth (WAV export matches the source's sample format, including 24-bit and
float). AAC/MP3 remain available when you need a smaller, compatible file, but
they are lossy. Cuts are sample-accurate in every audio format.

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
| `⌘⇧O` | Open project (`.vsplit`) |
| `⌘S` | Save project |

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

## Downloading on macOS

These builds are **ad-hoc signed but not notarized** (notarization requires a paid
Apple Developer account), so Gatekeeper will intervene on first launch. That's
expected — the app is safe, it just isn't verified by Apple:

- If macOS says the app **"can't be opened because the developer cannot be
  verified"**: open **System Settings → Privacy & Security**, scroll down, and
  click **Open Anyway** next to the Video Splitter message. Then it launches
  normally forever after.
- Or, once in Terminal:

  ```sh
  xattr -cr /Applications/Video\ Splitter.app
  ```

  (adjust the path if you didn't move it to /Applications)

If you see **"is damaged and can't be opened"** on a download, you have a build
from v0.1.0 or earlier — those shipped with a broken signature. Grab **v0.1.1
or later**.

### Windows

SmartScreen may show "Windows protected your PC" — click **More info →
Run anyway**. Unsigned installers always do this.

## Notes

- Cuts re-encode with H.264 (CRF 18) + AAC for frame accuracy; audio-only exports
  re-encode the audio stream so section boundaries are sample-accurate.
- Files never leave your machine; all processing is local via bundled ffmpeg.

## License

The application's own source code is MIT-licensed. The app **bundles unmodified
FFmpeg/ffprobe binaries**, which are GPL-licensed (the upstream builds enable
`--enable-gpl`); they run as separate processes and are not linked into this
code. Full attribution, the exact build configurations, the corresponding-source
offer, and the complete GPL-2.0 text are in [LICENSE](LICENSE).

### Releasing (maintainers)

Tags matching `v*` build both platforms in CI and attach the installers to a
GitHub Release. macOS signing is ad-hoc via `scripts/adhoc-sign.js` (no
certificate needed). To make downloads frictionless for everyone, notarize
instead: requires an Apple Developer Program account — add the
`Developer ID Application` certificate to CI keychains and set the
`APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` / `APPLE_TEAM_ID` secrets plus
`mac.notarize: true`; electron-builder then notarizes and staples
automatically.