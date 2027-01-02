---
title: Installation
description: "Required tools, throwaway accounts, setting up `.env`, and signing in for the first time."
order: 1
---

## Requirements

| Tool | Needed for |
| --- | --- |
| [Bun](https://bun.sh) | Running sc-gate-dl. |
| [ffmpeg](https://ffmpeg.org) | Converting and tagging audio (must be on your `PATH`). |
| [unzip](https://infozip.sourceforge.net/UnZip.html) | Unpacking ZIP archives from gates (`bsdtar` and built-in `tar` work as fallbacks). |
| [yt-dlp](https://github.com/yt-dlp/yt-dlp) | Bandcamp links and direct SoundCloud downloads. Bandcamp also needs `curl_cffi >= 0.10` (bundled in standalone `yt-dlp` builds, or `python-curl_cffi` on Arch / `pip install -U "yt-dlp[default,curl-cffi]"`). |
| [Firefox](https://www.mozilla.org/firefox/) *(recommended)* | More reliable SoundCloud sign-ins than an automated browser. Droploud gates that require a repost, and most Artistfy gates, need it. Set `SC_GATE_DL_FIREFOX` if it isn't on your `PATH` or, on Windows and macOS, in its default install folder. On Linux, those gates need [a few more packages](/docs/how-it-works/#gates-in-the-browser). |
| [curl-impersonate](https://github.com/lexiforest/curl-impersonate) *(recommended)* | Can get through SoundCloud's 403 blocks on follows, likes, reposts, and comments. Uses the newest `curl_chrome*` wrapper on your `PATH`. |

### Accounts

- **SoundCloud (required):** Use a throwaway account. Gates follow, like, comment, and repost on your behalf.
- **Spotify (optional):** Only needed for gates with Spotify OAuth (Hypeddit, DownloadGater, PumpYourSound, MyPressKit, Fangate). Use a throwaway account here too, as gates follow artists and save tracks and playlists.

## Install

```bash
git clone -b release https://github.com/D3SOX/sc-gate-dl
cd sc-gate-dl
bun install
```

Setting up a server with a remote browser? Use [Docker](/docs/server/#docker) or the [install script](/docs/server/#install-script) instead.

## 1. Create the `.env` file

```bash
cp .env.example .env
```

Before your first run, check these variables (see [Configuration](/docs/configuration/) for the full list):

- `SC_COMMENT`: Text posted for SoundCloud comment gates *(required, at least 2 characters)*.
- `GATE_NAME`, `GATE_EMAIL`: Used for gate name/email forms *(optional until a gate asks)*. Any name and valid-looking email work (e.g. [temp-mail.org](https://temp-mail.org)).
- `INSTAGRAM_HANDLE`, `TIKTOK_HANDLE`, `X_HANDLE`, `YOUTUBE_HANDLE`: Optional handles for StillHype follow checks. If unset, the headed browser pauses and asks.

The login step below fills in the SoundCloud credentials automatically.

## 2. Log in

```bash
bun start --login
```

This opens Firefox (or CloakBrowser if Firefox isn't installed) so you can sign in to SoundCloud and optionally Spotify. On a server, the window appears in the [remote browser view](/docs/server/#remote-headed-browser-with-novnc).

Logins are saved to:

| File | Contents |
| --- | --- |
| `.env` | `SC_CLIENT_ID`, `SC_REFRESH_TOKEN`, and `SC_OAUTH_TOKEN` |
| `soundcloud-token.json` | Active SoundCloud tokens (renewed automatically) |
| `soundcloud-managed-token.json` | The same for [your own account](/docs/usage/#your-own-account), if you sign in to it |
| `soundcloud-cookies.json` | SoundCloud cookies for the gate browser and `yt-dlp` |
| `spotify-cookies.json` | Spotify cookies |

Good to know:

- **Automatic renewal:** SoundCloud tokens expire every 24 hours and renew automatically. Each renewal rotates the refresh token, so **log in separately on each machine**; sharing tokens between machines logs the other one out.
- **Blocked during sign-in:** Reload the page if SoundCloud says "You have been blocked". If it persists, try another network or set a [proxy](/docs/configuration/#sign-in-browser-and-network) with `CLOAKBROWSER_PROXY`. Firefox can't use one that needs a login.
- **Switching or refreshing logins:** Run `bun start --login` again (and restart the server if one is running). On a live server, sign in again under **Settings** in the Web UI, which needs no restart.

### Logging in manually

Only needed if guided login doesn't work for you. The `SC_` values below are the gate account's; [your own account](/docs/usage/#your-own-account) uses the same ones with `MANAGED_SC_`.

<details>
<summary>SoundCloud API credentials</summary>

1. Sign in at [soundcloud.com](https://soundcloud.com).
2. Open DevTools (`F12`) → **Network**, reload, and filter for `session`.
3. Open the `session` request → **Payload**:
   - Copy `client_id` from **Query String Parameters** → `SC_CLIENT_ID`.
   - Copy `access_token` from **Request Payload** → `SC_OAUTH_TOKEN`.
4. Open **Application** (**Storage** in Firefox) → **Cookies** → `https://soundcloud.com` and copy `oauth_refresh_token` → `SC_REFRESH_TOKEN`.
5. Delete SoundCloud's cookies in that browser **without** clicking Sign out (otherwise your browser and sc-gate-dl will invalidate each other's tokens).

</details>

<details>
<summary>Cookies (SoundCloud & Spotify)</summary>

Install a cookie export extension: [EditThisCookie2](https://addons.mozilla.org/en-US/firefox/addon/etc2/) (Firefox) or [EditThisCookie (fork)](https://chromewebstore.google.com/detail/editthiscookie-fork/ihfmcbadakjehneaijebhpogkegajgnk) (Chromium).

1. Sign in at [soundcloud.com](https://soundcloud.com) (or [accounts.spotify.com](https://accounts.spotify.com)).
2. Export the cookies and save them as `soundcloud-cookies.json` (or `spotify-cookies.json`) in the project root.

</details>

## 3. Save CLI answers (optional)

By default, the CLI asks a few setup questions on each run. To answer them once, pick the answers in the menu of `bun start` under **Settings**, which saves them to `.env`, or set [`SC_GATE_DL_CLI_BROWSER`](/docs/configuration/#sign-in-browser-and-network), [`SC_GATE_DL_CLI_DELETE_SOURCE`](/docs/configuration/#output), and [`SC_GATE_DL_CLI_CLEANUP`](/docs/configuration/#gates-and-accounts) yourself.

## Updating

The Web UI tells you when a new version is out. Pull it in your sc-gate-dl folder, then restart sc-gate-dl:

```bash
git pull
bun install
```

On a server, see [Docker](/docs/server/#docker) or [Managing the services](/docs/server/#managing-the-services).

If you installed sc-gate-dl before version 1.0.0, it follows the development branch. Switch it to releases once:

```bash
git remote set-branches --add origin release
git fetch
git switch release
```
