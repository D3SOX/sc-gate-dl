---
title: Usage
description: "Download tracks from the CLI, Web UI, or SoundCloud userscript, plus scripting flags and batch queues."
order: 2
---

Complete [Installation](/docs/installation/) first. All interfaces accept regular SoundCloud URLs, mobile links (`m.soundcloud.com`), and app share links (`on.soundcloud.com`).

## CLI

```bash
bun start                                              # interactive menu
bun start https://soundcloud.com/artist/track          # single track
bun start URL1 URL2 URL3                               # batch queue
bun start https://soundcloud.com/artist/sets/name      # every track of a playlist or album
bun start -i tracks.txt                                # URLs from a file
bun start -f flac -o ~/Music URL                       # override format & folder
bun start -b headed URL                                # show the gate browser
bun start --dry-run URL                                # check gates only
bun start --json --yes -i - < tracks.txt               # non-interactive JSON run
bun start --login                                      # sign in only
```

Finished files land in `./downloads` with SoundCloud tags and cover art (customizable in [Output settings](/docs/configuration/#output)). When a track has no gate, the CLI lets you enter a gate/file link or download the SoundCloud stream with `yt-dlp`.

| Option | Effect |
| --- | --- |
| `-i`, `--input <file>` | Read URLs from `<file>`, one per line (`-` for stdin). Ignores blank lines, `#` comments, and duplicates. |
| `-f`, `--format <format>` | Output format: `mp3`, `m4a-aac`, `flac`, or `original`. |
| `-o`, `--output-dir <dir>` | Move finished files into `<dir>`. |
| `-b`, `--browser <mode>` | Gate browser mode: `headless`, `xvfb` (Linux), or `headed`. |
| `--fallback <action>` | When no gate is found: `ytdlp` (download SoundCloud stream) or `skip` (fail the track). |
| `-y`, `--yes` | Run SoundCloud account cleanup after browser gates without asking. |
| `--dry-run` | Resolve gates and print results without downloading. |
| `--json` | Write one JSON object to stdout, progress/errors to stderr, and disable prompts. |
| `-q`, `--quiet` | Hide banners and progress; keep results, warnings, and errors. |
| `--no-input` | Disable all prompts (also triggered by `SC_GATE_DL_NO_INPUT=1` or `CI=true`). |
| `--login` | Sign in to missing/invalid accounts or refresh valid ones. Exits after login if no URL is given. |
| `--debug` | Print full stack traces on failure. |
| `-V`, `--version` | Print the version, commit hash, Bun version, OS, and architecture. |
| `-h`, `--help` | Print usage and options. |

### Interactive menu

Running `bun start` with no arguments opens a menu where you can:

- **Download a track** by pasting a URL or searching SoundCloud (`FREE DL`, `GATE`, and `NO LINK` badges mark each result).
- **Download several tracks** by pasting URLs (one or more per line), or **from a list file** (defaults to `tracks.txt`).
- **Change settings** (output format, folder, browser mode, account cleanup) and optionally save them to `.env`.
- **Open the output folder** or **log in again**.

Press `Ctrl+C` at a prompt to return to the menu, or at the main menu to exit.

### Multiple tracks and logs

- **Playlists:** Playlist and album links work wherever track links do, also in list files. The CLI replaces them with their tracks.
- **Batch queues:** Duplicates are skipped, failed tracks don't stop the queue, and SoundCloud cleanup runs once after the last track.
- **Retrying failures:** If 2 or more tracks fail, their URLs are saved to `logs/failed-urls.txt` so you can re-run with `bun start -i logs/failed-urls.txt`.
- **Run logs:** Every run overwrites `logs/last-run.log` with full plain-text output and stack traces.

### Scripting and JSON output

When stdout is piped or redirected, prompts are disabled, progress/errors go to stderr, and stdout outputs only finished file paths (one per line).

Pass `--json` for structured output instead:

```json
{
  "status": "ok",
  "data": {
    "dry_run": false,
    "downloaded": 1,
    "failed": 0,
    "tracks": [
      {
        "url": "https://soundcloud.com/artist/track",
        "status": "downloaded",
        "title": "Artist – Track",
        "path": "downloads/Artist - Track.mp3",
        "size_bytes": 9123456,
        "format": "mp3",
        "gate": { "provider": "hypeddit", "url": "https://hypeddit.com/track/example" },
        "error": null
      }
    ]
  },
  "warnings": []
}
```

- **Track `status`:** `"downloaded"`, `"planned"` (`--dry-run`), or `"failed"`.
- **Errors:** On failure, top-level `status` is `"error"` and `error: { code, message, fix, transient }` is included on the root object and failed tracks (`transient: true` means retrying may succeed). Pre-run failures omit `data`.
- **`--login --json`:** Returns `{ "soundcloud_login": "..." }` in `data` when run without URLs.

| Exit code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | Track or run failure |
| `2` | Invalid arguments/URL, empty `--input`, or required prompt in non-interactive mode |
| `4` | Missing/invalid SoundCloud login, or output folder permission error |
| `66` | Track, gate, `--input` file, or matching Bandcamp album track not found |
| `75` | Transient network, server (5xx), or rate-limit error (safe to retry) |
| `78` | Invalid `.env` setting or unusable output folder |
| `130` | Cancelled with `Ctrl+C` |

## Web UI

Start the local Web UI (usually at [`http://localhost:4321`](http://localhost:4321)):

```bash
bun webui
```

For production on a server, use `bun run serve` instead (see [Running on a server](/docs/server/)). To access the Web UI from other devices or behind a reverse proxy, see [Network access](/docs/server/#network-access).

- **Search & playlists:** Paste a track URL, a playlist/album URL, or search terms. **Free download** and **Gate** badges mark known sources (unbadged tracks may still hide a gate behind a short link). If no gate is found, you can paste one or download via `yt-dlp`. Tracks in your history are marked **Downloaded**.
- **Feed:** **Your feed** on the start page lists the newest tracks and reposts of [your own account](#your-own-account), once you signed in to it. Close the section to stop loading it.
- **Feed position:** The browser remembers the newest and oldest track you played from the feed. **Position** above the feed jumps back to either, loading more of the feed as needed, or finds any track of the feed by its link. Click the `×` next to one to forget it, and the next track you play sets it again. Signing out forgets both.
- **Listening:** Click a cover in the feed, in search results, or in a playlist to play the track, followed by the ones below it. The rest of the row downloads it, and the link icon at its end copies the track's SoundCloud link. The player at the bottom keeps playing while you download, and reacts to media keys. Click the `i` in it, or the title in a narrow window, to read the track's tags and description. Its volume starts at 50%, and your browser remembers what you change it to. On iPhones and iPads, use the device's volume buttons instead. The audio comes through the server, so your browser never contacts SoundCloud for it. Some tracks only have a 30-second preview, and copy-protected ones cannot play.
- **Whole playlists:** Select tracks of a playlist and click **Download** to queue them (see [Playlist downloads](#playlist-downloads)).
- **Server music folder:** With [`SC_GATE_DL_LIBRARY_DIR`](/docs/configuration/#server) set, **Save to** lets you keep finished files in that folder on the server instead of downloading them to your device.
- **SoundCloud cleanup:** Click **Undo this gate on SoundCloud** on the finished screen to revert just that track's follows, likes, reposts, and comments, or use **Clean up SoundCloud** in the menu to undo everything on the account.
- **History:** Search, re-download, or clear past jobs from the menu (saved in `data/download-history.json`).
- **Settings & logins:** Open **Settings** in the menu to check login status, sign in to SoundCloud/Spotify in the [browser view](/docs/server/#using-the-browser-view), or edit gate, audio, and proxy `.env` settings without restarting. If the gate account isn't signed in or its session has expired, the start page asks you to sign in too.

### Playlist downloads

Paste a playlist or album link and select the tracks you want. All tracks start selected, except the ones you already downloaded. The server then downloads them one after another, so you can close the page and come back later.

- **Tags:** The files get SoundCloud's tags without a review. Texts like `[FREE DL]` are removed.
- **Where the files go:** Into the server's music folder if it has one, or into the queue, where you download each file.
- **Tracks without a gate:** The queue sets them aside. You can then get the SoundCloud stream or continue by hand with your own gate link. To get the stream for all of them, turn that on before you start.
- **Failed tracks:** They don't stop the others. Retry them in the queue, or continue by hand with another gate link or browser mode.
- **Other downloads:** A track you start yourself goes ahead of the waiting playlist tracks.

The queue survives a restart of the server. A download that was running then starts over.

### Direct links

Start a job from a URL using `url` (or `soundcloudUrl`), `outputFormat` (`mp3-320`, `m4a-aac`, `flac`, `original`), and `browserMode` (`headless`, `xvfb`, `headed`):

```text
http://localhost:4321/?url=https://soundcloud.com/artist/track&outputFormat=mp3-320
```

## Userscript

Adds a download icon next to store/buy links on SoundCloud. Clicking it opens the Web UI in a movable floating panel; clicking more tracks queues them automatically.

<a class="button" href="https://raw.githubusercontent.com/D3SOX/sc-gate-dl/release/userscript/sc-gate-dl.user.js">Install userscript</a>

1. Install [Violentmonkey](https://violentmonkey.github.io/) (or Tampermonkey).
2. Click **Install userscript** above and confirm.
3. Start the Web UI (`bun webui` or a server).
4. Click the download icon next to any track's store/cart button on SoundCloud.

If Chrome asks for local network access, allow it. If the panel stays blank, click **open in tab** in its toolbar. Closing the panel (`×`, or `Esc` while its toolbar has the focus) cancels any running job.

Menu options (in Violentmonkey or the panel toolbar):

- **Choose output format / browser mode:** Remembered across downloads.
- **Always open downloads in new tab:** Skips the floating panel.
- **Auto-close after browser download:** Closes the panel after saving (on by default).
- **Feed position controls…:** Tracks the newest and oldest played track on your SoundCloud Stream so you can jump back to either, or search for any track URL on the feed.

### Using a Web UI on another machine

Click the gear icon in the panel header (or **Configure server…** in Violentmonkey) and enter one or more Web UI URLs, one per line:

```text
http://192.168.178.57:4321
http://100.x.y.z:8123
```

The script checks each address in order via Violentmonkey and uses the first reachable one, so LAN and Tailscale addresses work even when the browser blocks private network requests. Clear the field to reset to localhost.

## Your own account

Gates like, repost, and follow with the throwaway account. You can also sign in to your own account, which sc-gate-dl only reads and never uses for gates:

- **Feed:** The [Web UI](#web-ui) shows and plays its feed, and so do [clients](/docs/api/#feed-and-streaming) such as [Nevumi](https://github.com/D3SOX/Nevumi).
- **Export:** `bun manage-acc` writes its follows, likes, reposts, and playlists to a timestamped folder in `./exports`.

Sign in under **Your feed** or in the **Settings** of the Web UI, or run `bun manage-acc --login` and restart the server if it is running. The login renews itself. **Sign out** in the Web UI removes it from the server.

Like the rest of the API, the feed has no login of its own. Everyone who can reach the server can read it, so keep the server on a [network you trust](/docs/server/#network-access).
