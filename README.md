<picture><img src=".github/banner.webp" alt="sc-gate-dl: Unlock gated SoundCloud tracks." width="1280"></picture>

<a href="https://sc-gate-dl.d3sox.me/docs/"><img src=".github/badge-docs.webp" alt="Read the docs" height="40"></a> <a href="https://raw.githubusercontent.com/D3SOX/sc-gate-dl/release/userscript/sc-gate-dl.user.js"><img src=".github/badge-userscript.webp" alt="Install the userscript" height="40"></a> <a href="LICENSE"><img src=".github/badge-license.webp" alt="License: AGPL-3.0" height="40"></a>

sc-gate-dl downloads SoundCloud tracks that sit behind a download gate and tags them with the track's SoundCloud metadata and artwork. You give it a SoundCloud link, and it finds the gate, unlocks it, and saves the file. It works from the command line, from a Web UI, and from a userscript on soundcloud.com.

<picture><img src=".github/gates.webp" alt="Supported sources: Hypeddit, Droploud, GateRush, DownloadGater, StillHype, PumpYourSound, MyPressKit, Fangate, Backyard Mix, Artistfy, Bandcamp, direct file links, and SoundCloud's own downloads." width="1280"></picture>

## ✨ Features

- 🎵 Unlocks Hypeddit, Droploud, GateRush, DownloadGater, StillHype, PumpYourSound, MyPressKit, Fangate, Backyard Mix and Artistfy gates, and downloads Bandcamp releases and direct file links such as Dropbox and Google Drive links.
- 🔄 Uses creator-enabled SoundCloud downloads directly, or finds the gate in the purchase link, track description, or SoundCloud's Free download box.
- ⚡ Skips the browser for gates that are only checked in the browser, which covers most Hypeddit gates and makes them much faster.
- 🎧 Unpacks ZIP downloads, prefers the lossless file, and converts it to MP3, M4A/AAC or FLAC.
- 🏷️ Tags MP3, M4A and FLAC files with SoundCloud's metadata and artwork, and lets you correct the tags before saving.
- 🧹 Can undo the gate actions on your SoundCloud account afterwards (unfollow, unlike, delete comments and reposts).
- 🔎 Web UI with SoundCloud search, your own feed, and a player to listen before you download.
- 📃 Downloads whole playlists in the background, into your music library if you want.
- 🧩 Userscript that adds a download button next to SoundCloud's buy links and opens the Web UI in a floating panel.
- 🔌 HTTP API for other clients, such as [Nevumi](https://github.com/D3SOX/Nevumi).

<picture><img src=".github/webui.webp" alt="The Web UI with a finished download, ready to review its artwork, title, artist, album and genre before writing the tags." width="1280"></picture>

## 🚀 Getting started

sc-gate-dl needs [Bun](https://bun.sh), ffmpeg, unzip and yt-dlp, and a throwaway SoundCloud account. [Installation](https://sc-gate-dl.d3sox.me/docs/installation/) lists everything and walks through the setup. On a server, you can run it with [Docker](https://sc-gate-dl.d3sox.me/docs/server/#docker) instead.

```bash
git clone -b release https://github.com/D3SOX/sc-gate-dl
cd sc-gate-dl
bun install
cp .env.example .env
bun start --login
```

## 📚 Documentation

The [documentation](https://sc-gate-dl.d3sox.me/docs/) covers installation, usage, configuration, how sc-gate-dl works, running it on a server, and the HTTP API, with the order to read them in.
