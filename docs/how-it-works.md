# 🧠 How it works

- [🔍 Finding the source](#-finding-the-source)
- [⚡ Hypeddit without a browser](#-hypeddit-without-a-browser)
- [🚪 Gates in the browser](#-gates-in-the-browser)
- [💿 Bandcamp](#-bandcamp)
- [🎧 Converting and tagging](#-converting-and-tagging)

## 🔍 Finding the source

sc-gate-dl reads the SoundCloud track and looks for a download source in this order:

1. A download the creator enabled on SoundCloud. yt-dlp fetches the original upload with your SoundCloud cookies and skips the gate. Without working cookies, sc-gate-dl warns and continues with the gate.
2. A gate URL in the track description. These win over store links.
3. The track's purchase link, which can point at a gate or at Bandcamp.
4. When there is no purchase link and no gate in the description, the gate behind the track's Free download box.

Short links and smart links in these places are followed to the gate behind them. If nothing is found, the CLI and Web UI ask for a gate link, or offer to download the SoundCloud track itself with yt-dlp. A gate link can also be a direct file URL: a Dropbox link with `dl=1`, a Google Drive file link, or any http(s) URL that ends in a common audio or archive extension. sc-gate-dl downloads it without a browser, which helps when a gate isn't supported but you already have the link.

## ⚡ Hypeddit without a browser

Hypeddit only checks most of its gates in the browser: email, and the follow, like, comment and repost steps for SoundCloud, Instagram, TikTok, YouTube and Facebook. sc-gate-dl first tries to pass them with plain HTTP requests and downloads the file directly, with live progress in the CLI and Web UI. If a post has a gate that Hypeddit really checks, such as a Spotify gate that can't be skipped, sc-gate-dl falls back to the browser.

## 🚪 Gates in the browser

Supported gate sites combine the same kinds of steps. In the browser, sc-gate-dl handles each type like this:

| Step type | What sc-gate-dl does | Sites that use it |
| --- | --- | --- |
| Email | Enters your name and email. | Hypeddit, Droploud, GateRush, DownloadGater, MyPressKit |
| Unchecked social visits | Skips the step when allowed, or opens and confirms honor-system links for Instagram, TikTok, YouTube, Facebook, Twitter/X, websites, and visit-only Spotify steps. StillHype's enhanced follow checks also submit your configured social handle. | All gate sites |
| SoundCloud OAuth and actions | Connects your SoundCloud account, posts `SC_COMMENT`, and completes follows, likes, or reposts. Hypeddit skips unchecked SoundCloud steps and only uses OAuth on legacy gates. | Droploud, GateRush, DownloadGater, StillHype, PumpYourSound, MyPressKit, Fangate, Hypeddit |
| Spotify OAuth | Authorizes Spotify access with `spotify-cookies.json` so the gate can follow artists or save tracks and albums. | Hypeddit, DownloadGater, PumpYourSound, MyPressKit, Fangate |
| Download | Downloads the unlocked file through the browser or from the returned direct link. | All gate sites |

Fangate drives its session through its JSON API and only opens the browser for SoundCloud and Spotify OAuth. If a gate asks for an unsupported step, or a mandatory step like a non-skippable Bandcamp follow needs manual input, sc-gate-dl stops with the step name or asks for attention in the headed browser.

After a browser gate, sc-gate-dl can undo the follows, likes, comments and reposts on your SoundCloud account (`cleanupSoundCloudAccount` in [`config.json`](configuration.md#-configjson) for the CLI).

## 💿 Bandcamp

When the purchase link or description points at Bandcamp, yt-dlp downloads the file without a browser. For an album link, sc-gate-dl picks the track that matches the SoundCloud title. If that fails, the CLI and Web UI let you pick the track from the album.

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
