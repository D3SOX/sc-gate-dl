---
title: Configuration
description: "Reference for every `.env` variable: accounts, output formats, proxies, browsers, and server options."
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
| `SC_GATE_DL_CLI_CLEANUP` | CLI: `true` undoes follows, likes, comments, and reposts after browser gates, `false` keeps them, `ask` *(default)* prompts in a terminal and skips it elsewhere. |
| `INSTAGRAM_HANDLE`, `TIKTOK_HANDLE`, `X_HANDLE`, `YOUTUBE_HANDLE` | Handles for StillHype follow checks. Unset ones are prompted in the headed browser. |
| `SC_CLIENT_ID`, `SC_REFRESH_TOKEN`, `SC_OAUTH_TOKEN` | SoundCloud login credentials, filled by `bun start --login` ([Installation](/docs/installation/#2-log-in)). |
| `MANAGED_SC_CLIENT_ID`, `MANAGED_SC_REFRESH_TOKEN`, `MANAGED_SC_OAUTH_TOKEN` | [Your own account](/docs/usage/#your-own-account), filled by signing in to **SoundCloud feed** or by `bun manage-acc --login`. Gates never use it. |

## Output

| Variable | Meaning |
| --- | --- |
| `SC_GATE_DL_CLI_FORMAT` | CLI format: `mp3` *(default)*, `m4a-aac`, `flac`, or `original` (no conversion/tagging). |
| `SC_GATE_DL_CLI_DIR` | Destination folder for finished CLI files (e.g. `~/Music/SoundCloud`). Never overwrites existing files; duplicates get ` (2)`. |
| `SC_GATE_DL_NO_INPUT` | Set to `1` or `true` to disable CLI prompts (same as `--no-input`). |
| `SC_GATE_DL_CLI_DELETE_SOURCE` | CLI: `true` deletes the source file after converting it, `false` keeps it, `ask` *(default)* prompts in a terminal and keeps it elsewhere. |
| `SC_GATE_DL_REVIEW_TAGS` | Set to `false` to skip tag review in the CLI and Web UI and use SoundCloud's tags directly. |
| `SC_GATE_DL_BITRATE` | MP3/AAC bitrate in kbps for lossless sources, `64`–`320` *(default `320`)*. Lossy sources keep their own bitrate, up to this cap. |

## Sign-in, browser and network

| Variable | Meaning |
| --- | --- |
| `SC_GATE_DL_FIREFOX` | Path or command for Firefox (e.g. `librewolf`), used for SoundCloud sign-ins and for the SoundCloud steps of Droploud and Artistfy. Set to `off` to sign in with CloakBrowser instead; those steps then only try the SoundCloud API, which refuses most connections. |
| `SC_API_PROXY`, `CLOAKBROWSER_PROXY`, `PROXY_URL` | Residential proxy for when SoundCloud blocks your IP. The gate browser uses `CLOAKBROWSER_PROXY` (SOCKS5 preferred) or `PROXY_URL`, and so does Firefox if the proxy needs no login. When SoundCloud refuses a follow, like, repost, comment, or cleanup, the retry through curl-impersonate uses the first one set in this order, and so does reading the client ID at sign-in (HTTP proxies only). Lookups, search, and streaming don't use a proxy. |
| `CLOAKBROWSER_GEOIP` | Set to `false` to stop matching browser timezone/locale to the proxy's location. |
| `SC_GATE_DL_CLI_BROWSER` | CLI gate browser mode: `headless`, `xvfb` (Linux), `headed`, or `ask` *(default: prompts in a terminal, else `headless`)*. |
| `SC_GATE_DL_CLI_SIGN_IN` | CLI: `true` signs in again inside the gate browser before the first gate of a run *(needs `headed`)*, `false` never asks, `ask` *(default)* prompts in headed mode. Leave it on `false` or `ask` normally. |
| `SC_GATE_DL_PYS_FAST` | Set to `false` to load PumpYourSound pages in full (by default, images, media, fonts, and analytics are blocked for speed). |
| `BROWSER_HEADLESS` | *(Server)* Set to `true` to run jobs that don't pick a browser mode headless *(default: a visible window, or headless without a display)*. |
| `SC_GATE_DL_DISABLE_GPU` | Set to `true` to disable Chromium GPU access (for virtual displays without a GPU). |
| `BROWSER_VIEW_URL` | *(Server)* noVNC URL for the [remote headed browser](/docs/server/#remote-headed-browser-with-novnc). `{host}` stands for the host you opened the Web UI from, so LAN and Tailscale both work. |

## Server

| Variable | Meaning |
| --- | --- |
| `SC_GATE_DL_PORT` | API port *(default `3000`)*. Also update `PUBLIC_API_BASE_URL` if changed. |
| `PUBLIC_API_BASE_URL` | API URL for the Web UI when it isn't on port `3000` of the same host. |
| `SC_GATE_DL_ALLOWED_ORIGINS` | Comma-separated extra origins allowed to send `POST` requests (e.g. a reverse-proxied Web UI). The API also answers to their hostnames, which [your own domain](/docs/server/#network-access) needs. |
| `SC_GATE_DL_DELETE_AFTER_DOWNLOAD` | Set to `true` to delete finished files after a completed transfer. |
| `SC_GATE_DL_LIBRARY_DIR` | Music folder on the server that the Web UI and [library jobs](/docs/api/#jobs) can save into (e.g. `/home/YOUR_USER/Music/SoundCloud`). |
| `SC_GATE_DL_KEEP_HISTORY` | Set to `false` to stop recording downloads in Web UI history. |
| `SC_GATE_DL_HISTORY_FILE` | Path to the history file *(default `data/download-history.json`)*. |

## Moving from `config.json`

The CLI no longer reads `config.json`. If you have one, add its answers to `.env` and delete the file:

| Key | `.env` variable |
| --- | --- |
| `headless`, `xvfb` | `SC_GATE_DL_CLI_BROWSER`: `headed` for `"headless": false`, `xvfb` when both are `true`, else `headless` |
| `initializeLogins` | `SC_GATE_DL_CLI_SIGN_IN` |
| `deleteLosslessAfterConversion` | `SC_GATE_DL_CLI_DELETE_SOURCE` |
| `cleanupSoundCloudAccount` | `SC_GATE_DL_CLI_CLEANUP` |
