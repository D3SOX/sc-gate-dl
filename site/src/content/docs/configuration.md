---
title: Configuration
description: "Reference for every `.env` variable and `config.json` key: accounts, output formats, proxies, browsers, and server options."
order: 3
---

Create `.env` from [`.env.example`](https://github.com/D3SOX/sc-gate-dl/blob/release/.env.example).

- **Precedence:** Shell/systemd environment variables override `.env`.
- **Web UI editing:** Most gate, audio, and proxy settings can also be edited live in [Web UI Settings](/docs/usage/#web-ui).
- **Server settings:** Variables marked *(server)* apply to `bun webui` and `bun run serve`.

## Gates and accounts

| Variable | Meaning |
| --- | --- |
| `GATE_NAME`, `GATE_EMAIL` | Name and email for gate forms (optional until a gate asks; email must look valid). |
| `SC_COMMENT` | Text for SoundCloud comment gates *(required, at least 2 characters)*. |
| `INSTAGRAM_HANDLE`, `TIKTOK_HANDLE`, `X_HANDLE`, `YOUTUBE_HANDLE` | Handles for StillHype follow checks. Unset ones are prompted in the headed browser. |
| `SC_CLIENT_ID`, `SC_REFRESH_TOKEN`, `SC_OAUTH_TOKEN` | SoundCloud login credentials, filled by `bun start --login` ([Installation](/docs/installation/#2-log-in)). |
| `MANAGED_SC_CLIENT_ID`, `MANAGED_SC_REFRESH_TOKEN`, `MANAGED_SC_OAUTH_TOKEN` | [Your own account](/docs/usage/#your-own-account), filled by signing in to **SoundCloud feed** or by `bun manage-acc --login`. Gates never use it. |

## Output

| Variable | Meaning |
| --- | --- |
| `SC_GATE_DL_CLI_FORMAT` | CLI format: `mp3` *(default)*, `m4a-aac`, `flac`, or `original` (no conversion/tagging). |
| `SC_GATE_DL_CLI_DIR` | Destination folder for finished CLI files (e.g. `~/Music/SoundCloud`). Never overwrites existing files; duplicates get ` (2)`. |
| `SC_GATE_DL_NO_INPUT` | Set to `1` or `true` to disable CLI prompts (same as `--no-input`). |
| `SC_GATE_DL_REVIEW_TAGS` | Set to `false` to skip tag review in the CLI and Web UI and use SoundCloud's tags directly. |
| `SC_GATE_DL_BITRATE` | MP3/AAC bitrate in kbps for lossless sources, `64`–`320` *(default `320`)*. Lossy sources keep their own bitrate, up to this cap. |

## Sign-in, browser and network

| Variable | Meaning |
| --- | --- |
| `SC_GATE_DL_FIREFOX` | Path or command for Firefox (e.g. `librewolf`), used for SoundCloud sign-ins and Droploud reposts. Set to `off` to use CloakBrowser for both. |
| `SC_API_PROXY`, `CLOAKBROWSER_PROXY`, `PROXY_URL` | Residential proxy for when SoundCloud blocks your IP. The gate browser uses `CLOAKBROWSER_PROXY` (SOCKS5 preferred) or `PROXY_URL`; SoundCloud API requests use the first set in this order. Cleanup doesn't need a proxy. |
| `CLOAKBROWSER_GEOIP` | Set to `false` to stop matching browser timezone/locale to the proxy's location. |
| `SC_GATE_DL_CLI_BROWSER` | CLI gate browser mode: `headless`, `xvfb` (Linux), `headed`, or `ask` *(default: uses `config.json`, or prompts in a terminal)*. |
| `SC_GATE_DL_PYS_FAST` | Set to `false` to load PumpYourSound pages in full (by default, images, media, fonts, and analytics are blocked for speed). |
| `BROWSER_HEADLESS` | *(Server)* Set to `true` to run jobs that don't pick a browser mode headless *(default: a visible window, or headless without a display)*. |
| `SC_GATE_DL_DISABLE_GPU` | Set to `true` to disable Chromium GPU access (for virtual displays without a GPU). |
| `SC_GATE_DL_DISABLE_DEV_SHM` | Set to `true` to avoid `/dev/shm` in Chromium (for containers with a small `/dev/shm`). |
| `BROWSER_VIEW_URL` | *(Server)* noVNC URL for the [remote headed browser](/docs/server/#remote-headed-browser-with-novnc). |

## Server

| Variable | Meaning |
| --- | --- |
| `SC_GATE_DL_PORT` | API port *(default `3000`)*. Also update `PUBLIC_API_BASE_URL` and the userscript if changed. |
| `PUBLIC_API_BASE_URL` | API URL for the Web UI when it isn't on port `3000` of the same host. |
| `SC_GATE_DL_ALLOWED_ORIGINS` | Comma-separated extra origins allowed to send `POST` requests (e.g. a reverse-proxied Web UI). The API also answers to their hostnames, which [your own domain](/docs/server/#network-access) needs. |
| `SC_GATE_DL_DELETE_AFTER_DOWNLOAD` | Set to `true` to delete finished files after a completed transfer. |
| `SC_GATE_DL_LIBRARY_DIR` | Music folder on the server that the Web UI and [library jobs](/docs/api/#jobs) can save into (e.g. `/home/YOUR_USER/Music/SoundCloud`). |
| `SC_GATE_DL_KEEP_HISTORY` | Set to `false` to stop recording downloads in Web UI history. |
| `SC_GATE_DL_HISTORY_FILE` | Path to the history file *(default `data/download-history.json`)*. |

## `config.json`

Copy [`config.example.json`](https://github.com/D3SOX/sc-gate-dl/blob/release/config.example.json) to `config.json` so the CLI doesn't prompt for these answers on every run:

| Key | Meaning |
| --- | --- |
| `headless` | Run the gate browser without a visible window. |
| `xvfb` | When `headless` is `true`, run a normal browser on an invisible Xvfb display to avoid headless detection *(Linux; requires `xorg-server-xvfb` / `xvfb`; default `false`)*. |
| `initializeLogins` | Re-sign in inside the gate browser before running a gate *(requires `headless: false`; resets to `false` afterwards)*. Leave `false` normally. |
| `deleteLosslessAfterConversion` | Delete the lossless source file after converting. |
| `cleanupSoundCloudAccount` | Undo follows, likes, comments, and reposts after a browser gate. |
