# 🚀 Usage

- [💻 CLI](#-cli)
- [🌐 Web UI](#-web-ui)
- [🧩 Userscript](#-userscript)
- [📤 Exporting a second account](#-exporting-a-second-account)

Set up sc-gate-dl as described in [Installation](installation.md) first.

## 💻 CLI

```bash
bun start                                   # open the interactive menu
bun start https://soundcloud.com/artist/track
bun start URL1 URL2 URL3                    # download several tracks in order
bun start -i tracks.txt                     # read URLs from a file
bun start -f flac -o ~/Music URL            # override format and output folder
bun start -b headed URL                     # show the gate browser window
bun start --login                           # only log in
bun start --login https://soundcloud.com/artist/track  # log in first
bun start --dry-run URL                     # check gates without downloading
bun start --json --yes -i - < tracks.txt    # non-interactive JSON run
bun start --help
bun start --version
```

| Option | Effect |
| --- | --- |
| `-i`, `--input <file>` | Reads track URLs from `<file>`, one per line (`-` reads stdin). Skips blank lines, `#` comments, and duplicate URLs. |
| `-f`, `--format <format>` | Sets the output format (`mp3`, `m4a-aac`, `flac`, or `original`) for this run, overriding `SC_GATE_DL_CLI_FORMAT`. |
| `-o`, `--output-dir <dir>` | Moves finished files into `<dir>` for this run, overriding `SC_GATE_DL_CLI_DIR`. |
| `-b`, `--browser <mode>` | Sets the gate browser (`headless`, `xvfb` on Linux, or `headed`). Overrides `SC_GATE_DL_CLI_BROWSER` and `config.json`'s browser mode, and skips the browser mode prompts. |
| `--fallback <action>` | Handles tracks with no gate: `ytdlp` downloads the SoundCloud stream, `skip` fails the track. Without it, the CLI asks interactively, fails when non-interactive, or reports no gate in `--dry-run`. |
| `-y`, `--yes` | Runs SoundCloud account cleanup after browser gates without asking, overriding `config.json`. |
| `--dry-run` | Resolves each track's gate and prints the result without downloading or cleaning up. |
| `--json` | Writes one JSON object to stdout, sends progress and errors to stderr, and disables prompts. |
| `-q`, `--quiet` | Hides banners, progress, and next steps. Keeps results, warnings, and errors (full output still goes to `logs/last-run.log`). |
| `--no-input` | Disables all prompts. Uses defaults where possible and fails when input is required. `SC_GATE_DL_NO_INPUT=1` and `CI=true` do the same. |
| `--login` | Signs in to any missing or invalid SoundCloud or Spotify account and offers to refresh valid ones. Without a terminal, it only reports the login state, because signing in needs someone at the browser. Without a URL, exits after logging in. |
| `--debug` | Prints full stack traces to stderr on failure (they always go to `logs/last-run.log`). |
| `-V`, `--version` | Prints the commit hash, Bun version, OS, and architecture. |
| `-h`, `--help` | Prints usage and options. |

### Interactive menu

Running `bun start` without URLs in an interactive terminal opens a menu:

- **Download a track.** Paste a SoundCloud URL, or enter search words and pick from the results. Each search result shows its duration and a badge: `FREE DL` (creator-enabled download), `GATE` (supported gate link), or `NO LINK`.
- **Download several tracks.** Paste one or more URLs per line (separated by spaces or commas), then press Enter on an empty line to start the queue.
- **Download from a list file.** Prompts for a file path (default `tracks.txt`), reads URLs like `--input`, and confirms the track count before starting.
- **Settings.** Change the output format, output folder, or gate browser mode, with an option to save the value to `.env`.
- **Open the output folder**, **Log in again**, **Command-line help**, and **Exit**.

After a download finishes, the CLI prints a result card (for one track) or a summary box (for a queue) and returns to the menu. Exiting after downloading more than one track prints a session summary. Press Ctrl+C at a prompt to return to the menu, or at the main menu to exit. Terminal colors respect `NO_COLOR` and `FORCE_COLOR`.

### Multiple tracks and logs

When you pass multiple URLs or a list file, the CLI removes duplicates, asks browser mode questions at most once if a track needs a browser gate, and continues to the next track if one fails. If any browser gate used your SoundCloud account, cleanup runs once after the last track.

At the end of the run, the CLI prints a summary of downloaded and failed tracks. If two or more tracks fail, it writes their URLs to `logs/failed-urls.txt` so you can retry them with `bun start -i logs/failed-urls.txt`. In a non-quiet terminal run, it also prints suggested next commands, such as opening the output folder or retrying failures.

Errors include a `Fix:` line with the next step. Every CLI run (except `--help` and `--version`) overwrites `logs/last-run.log` with plain-text console output, including stack traces and lines hidden by `--quiet`, and redacts URL tokens and passwords.

### Scripting and JSON output

When stdout is piped or redirected, the CLI disables prompts, sends progress and errors to stderr, and writes only finished file paths to stdout, one per line.

Pass `--json` to write one JSON object to stdout instead:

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

Each track `status` is `"downloaded"`, `"planned"` (during `--dry-run`), or `"failed"`. When a track fails, the top-level `status` becomes `"error"` and both the top-level object and each failed track include `error: { code, message, fix, transient }`. If the run fails before processing tracks (for example, bad arguments or a missing login), the JSON contains `status`, `error`, and `warnings` without `data`. `transient: true` means retrying the same command later may succeed. For `bun start --login --json` without URLs, `data` contains `{ "soundcloud_login": "..." }` on success. The CLI only adds new JSON fields and never renames existing ones.

| Exit code | Meaning |
| --- | --- |
| 0 | Success (all tracks downloaded, dry run completed with no errors, or `--login` succeeded) |
| 1 | Track or run failure (including multi-track runs with at least one non-transient failure) |
| 2 | Invalid arguments, URL, or input file (empty `--input`), or a required prompt when non-interactive |
| 4 | Missing or invalid SoundCloud login (`bun start --login`), or permission denied creating the output folder |
| 66 | Track, gate, `--input` file, or matching Bandcamp album track not found |
| 75 | Network error, server error (5xx), or rate limit (safe to retry; also used when all multi-track failures are transient) |
| 78 | Invalid `.env` setting or unusable output folder |
| 130 | Cancelled with Ctrl+C |

sc-gate-dl leaves exit code 3 unused. On Windows, a Bun runtime crash exits with code 3, and the `bun start` wrapper reports unexpected exits as crashes on stderr and in `logs/last-run.log`.

Share links from the SoundCloud app (`https://on.soundcloud.com/…`) and mobile links (`m.soundcloud.com`) work too, in the CLI, the Web UI, and the API.

The finished file lands in `./downloads` with tags and artwork. The [output settings](configuration.md#-output) change the format, the folder, and whether the CLI asks you to review the tags. When the track has no gate, the CLI offers to download it from SoundCloud with yt-dlp, or asks you for a gate, Bandcamp or direct file link.

## 🌐 Web UI

Start the Web UI with:

```bash
bun webui
```

Once Astro is up, it prints its address, usually [`http://localhost:4321`](http://localhost:4321). If the gate browser's SoundCloud session expires later, choose **Initialize logins** from the menu next to the title to refresh it without restarting. `bun webui` runs Astro's dev server. For a production build, which you want on a server, use `bun run serve` as described in [Running on a server](server.md).

You can paste a SoundCloud URL or type search terms to search SoundCloud with your account. A playlist or album link lists its tracks, so you can pick one. In the results, a **Free download** badge marks a track the creator made downloadable on SoundCloud, and a **Gate** badge marks a track whose listing links a supported gate. Tracks without a badge can still hide a gate behind a short link, which sc-gate-dl checks when the job starts. When it finds no gate, you can paste a gate or direct file link, or download the SoundCloud stream with yt-dlp.

Links can start a job directly. `?url=` (or `?soundcloudUrl=`) sets the track, `outputFormat` the format (`mp3-320`, `m4a-aac`, `flac` or `original`), and `browserMode` the gate browser (`headless`, `xvfb` or `headed`):

```text
http://localhost:4321/?url=https://soundcloud.com/artist/track&outputFormat=mp3-320
```

After a gate ran in the browser, **Undo this gate on SoundCloud** on the finished screen unfollows the users that gate followed and removes your like, repost and comments on that track. The rest of the account stays as it is. **Clean up SoundCloud** in the menu undoes everything on the account instead.

The menu next to the title also has:

- **History**, a list of finished, failed and cancelled downloads that you can search, download again or clear. The server keeps it in `data/download-history.json`.
- **Settings**, which shows whether the server's SoundCloud and Spotify logins work and signs in to them again in a browser on the server, which you can watch in the [browser view](server.md#-using-the-browser-view). It also edits the gate details, social handles, bitrate, proxies, the GPU switch and the history in `.env`. The next download uses the new values, without a restart. Proxy values never reach the browser. The library folder is not among these settings, so nobody with the Web UI can choose where the server writes files.

If the server crashed and its service restarted it, the next page that opens says why.

FLAC output keeps lossless sources lossless. Converting a lossy source to FLAC only changes the container and doesn't bring back the lost quality.

The Web UI also listens on your local network. To open it from other devices or through a reverse proxy, see [Network access](server.md#-network-access).

## 🧩 Userscript

The userscript adds a download icon next to the store and buy links on SoundCloud's feed and track pages. Clicking it opens the Web UI in a floating panel that you can move and resize, while the page behind stays usable. Clicking another track's download icon while a download is running adds it to a queue that starts automatically once the current download finishes.

[![Install userscript](https://img.shields.io/badge/Install%20userscript-Violentmonkey-3b3b3b?style=for-the-badge&logo=firefoxbrowser&logoColor=white)](https://raw.githubusercontent.com/D3SOX/sc-gate-dl/master/userscript/sc-gate-dl.user.js)

1. Install [Violentmonkey](https://violentmonkey.github.io/). Tampermonkey works too.
2. Click **Install userscript** above, or open [`userscript/sc-gate-dl.user.js`](https://raw.githubusercontent.com/D3SOX/sc-gate-dl/master/userscript/sc-gate-dl.user.js), and confirm.
3. Start the Web UI with `bun webui`.
4. On SoundCloud, click the download icon next to the store or cart button.

Chrome may ask once whether the page may access your local network. If the panel stays blank, use **open in tab** in its toolbar.

The panel toolbar and the Violentmonkey menu (**Choose output format…**, **Choose browser mode…**) set the output format and browser mode. The script remembers both, and the panel's size and position (`sc-gate-dl-panel-geom` in `localStorage`). Other menu options:

- **Always open downloads in new tab** skips the panel.
- **Auto-close after browser download** closes the panel after you save the file or click **Start New Download**. It is on by default.
- **Feed position controls…** opens a box on your SoundCloud Stream that remembers the newest and the oldest track you played there. Its links scroll the Stream back to either one, **Find track URL…** scrolls to any track, and **Reset up** and **Reset down** start the newest or oldest position over.

Closing the panel (× or Escape) or clicking **Cancel download** stops a running job and closes its browser.

### 🔗 Using a Web UI on another machine

Click the gear button in the panel header, or choose **Configure server…** in the Violentmonkey menu, and enter one or more Web UI addresses, one per line:

```text
http://192.168.178.57:4321
http://100.x.y.z:8123
```

Before a download opens, the script tries the addresses in order and uses the first one that answers. It checks them through Violentmonkey (`GM_xmlhttpRequest`), so LAN and Tailscale addresses work even where the browser blocks pages from reaching private networks (Private Network Access in Chrome and Cromite). After a userscript update, approve the new network permission if Violentmonkey asks. An empty field resets to localhost.

You can also set the list from the console of a SoundCloud tab:

```js
localStorage.setItem(
  'sc-gate-dl-webui-base',
  'http://192.168.178.57:4321\nhttp://100.x.y.z:8123',
)
```

## 📤 Exporting a second account

`bun manage-acc` exports the followed users, liked tracks, reposted tracks and playlists of the account in `MANAGED_SC_CLIENT_ID` and `MANAGED_SC_OAUTH_TOKEN`. Get those values the [manual way](installation.md#-logging-in-manually). The export goes to a timestamped folder in `./exports` and includes `playlists.json` with the playlists' tracks and `reposted-playlists.json`. The downloader doesn't use this account.

---

## 👉 Read next

**[🔧 Configuration](configuration.md)**  
Change the output format or folder, add a proxy, or look up any `.env` variable or `config.json` key.

<sub>⬅️ Previous: [Installation](installation.md) · 📚 [All docs](README.md)</sub>
