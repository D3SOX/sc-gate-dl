# 🧠 How it works

- [🔍 Finding the source](#-finding-the-source)
- [⚡ Hypeddit without a browser](#-hypeddit-without-a-browser)
- [🚪 Gates in the browser](#-gates-in-the-browser)
- [💿 Bandcamp](#-bandcamp)
- [🎧 Converting and tagging](#-converting-and-tagging)

## 🔍 Finding the source

sc-gate-dl reads the SoundCloud track and looks for a download source in this order:

1. A download the creator enabled on SoundCloud. yt-dlp fetches the original upload with your SoundCloud cookies and skips the gate. Without working cookies, sc-gate-dl warns and continues with the gate.
2. A supported gate URL in the purchase link or track description (purchase link first). Gate URLs win over Bandcamp and direct file links.
3. A Bandcamp link or direct file URL in the purchase link or track description (purchase link first).
4. Unrecognized HTTP links in the purchase link or track description, followed through redirects and smart-link pages to find a gate, Bandcamp release, or direct file link behind them.
5. When the track has no purchase link and nothing above matched, the link behind SoundCloud's Free download box.

If nothing is found, the CLI and Web UI ask for a gate link, or offer to download the SoundCloud track itself with yt-dlp. A gate link can also be a direct file URL: a Dropbox share link, a Google Drive file link, or any http(s) URL that ends in a common audio or archive extension. sc-gate-dl downloads it without a browser, which helps when a gate isn't supported but you already have the link.

## ⚡ Hypeddit without a browser

Hypeddit only checks most of its gates in the browser: email, skippable donations, visit-only X/Twitter steps, and the follow, like, comment and repost steps for SoundCloud, Instagram, TikTok, YouTube and Facebook. When a post offers either-or step groups, sc-gate-dl picks a browserless option (avoiding Spotify or email when possible). It passes these steps with plain HTTP requests and downloads the file directly, with live progress in the CLI and Web UI. If a post has a gate that Hypeddit checks server-side, such as a mandatory Spotify gate or OAuth X/Twitter step, sc-gate-dl falls back to the browser.

## 🚪 Gates in the browser

Supported gate sites combine the same kinds of steps. In the browser, sc-gate-dl handles each type like this:

| Step type | What sc-gate-dl does | Sites that use it |
| --- | --- | --- |
| Email | Enters `GATE_EMAIL` (and `GATE_NAME` when asked). | Hypeddit, Droploud, GateRush, DownloadGater, StillHype, PumpYourSound, MyPressKit, Backyard Mix |
| Unchecked social visits | Skips the step when allowed, or opens and confirms honor-system links for Instagram, TikTok, YouTube, Facebook, Twitter/X, websites, and visit-only Spotify steps. StillHype's enhanced follow checks also submit your configured social handle. | All gate sites |
| SoundCloud OAuth and actions | Connects your SoundCloud account, posts `SC_COMMENT`, and completes follows, likes, or reposts. Hypeddit skips unchecked SoundCloud steps and only uses OAuth on legacy gates. | Droploud, GateRush, DownloadGater, StillHype, PumpYourSound, MyPressKit, Fangate, Backyard Mix, Hypeddit |
| Spotify OAuth | Authorizes Spotify access with `spotify-cookies.json` so the gate can follow artists or save tracks, albums and playlists. | Hypeddit, DownloadGater, PumpYourSound, MyPressKit, Fangate |
| Download | Downloads the unlocked file through the browser, from a returned direct link, or from an unlocked [Bandcamp](#-bandcamp) page. | All gate sites |

Fangate and Backyard Mix drive their sessions through their JSON APIs, use the browser only for OAuth (SoundCloud and Spotify on Fangate; SoundCloud on Backyard Mix), and download the returned file link directly. If a gate asks for an unsupported step, or a mandatory step like a non-skippable Bandcamp follow needs manual input, sc-gate-dl stops with the step name or asks for attention in the headed browser.

After a browser gate, sc-gate-dl can undo the follows, likes, comments and reposts on your SoundCloud account (`cleanupSoundCloudAccount` in [`config.json`](configuration.md#-configjson) for the CLI).

## 💿 Bandcamp

When the purchase link or description points at Bandcamp, yt-dlp downloads the file without a browser. Gates on Hypeddit, GateRush and PumpYourSound can also unlock a Bandcamp page instead of a file. For free Bandcamp releases, sc-gate-dl downloads MP3 320 through the browser and pauses in headed mode if Bandcamp asks for an email address. In headless mode or for paid releases, it falls back to the yt-dlp stream. For an album link, sc-gate-dl picks the track that matches the SoundCloud title. If that fails, the CLI and Web UI let you pick the track from the album.

## 🎧 Converting and tagging

When a gate delivers a ZIP archive, sc-gate-dl unpacks it and picks the audio file, preferring a lossless one.

| Source | Result |
| --- | --- |
| Lossless (WAV, AIFF, FLAC, ALAC) | Converted to the chosen format: MP3 or AAC at `SC_GATE_DL_BITRATE`, or FLAC. |
| MP3 and AAC | Retagged without re-encoding for MP3 and M4A/AAC output. A raw `.aac` stream goes into an `.m4a` file. FLAC output converts them. |
| Other lossy formats (Ogg, Opus, WebM) | Converted at their own bitrate, up to `SC_GATE_DL_BITRATE`. |

sc-gate-dl keeps existing tags that the SoundCloud metadata doesn't replace, and the comment tag links back to the SoundCloud track. The `original` format skips conversion and tagging.

---

## 👉 Read next

**[🏠 Running on a server](server.md)**  
Run sc-gate-dl on another machine, with a remote headed browser over noVNC and private access through Tailscale.

<sub>⬅️ Previous: [Configuration](configuration.md) · 📚 [All docs](README.md)</sub>
