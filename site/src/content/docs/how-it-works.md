---
title: How it works
description: "How sc-gate-dl locates download gates, unlocks them over HTTP or in the browser, and converts and tags the audio."
order: 4
---

## Finding the source

sc-gate-dl checks a SoundCloud track for a download source in this order:

1. **Creator-enabled SoundCloud download:** Fetched directly as the original upload via `yt-dlp` using your SoundCloud cookies (skips any gate).
2. **Supported gate URL:** Taken from the purchase link or track description (purchase link first).
3. **Bandcamp or direct file link:** Taken from the purchase link or track description.
4. **Short links and smart-link pages:** Unrecognized HTTP links are followed through redirects to uncover a gate, Bandcamp page, or direct file link.
5. **SoundCloud's Free download box:** Checked when the track has no purchase link and nothing above matched.

If nothing is found, the CLI and Web UI let you paste a gate/file link or download the SoundCloud stream with `yt-dlp`. Direct file links (Dropbox, Google Drive, or any URL ending in an audio/archive extension) download without a browser.

## Hypeddit without a browser

Most Hypeddit steps are only verified client-side, so sc-gate-dl completes them over plain HTTP and downloads the file directly.

- **Handled over HTTP:** Email, skippable donations, visit-only X/Twitter, and SoundCloud, Instagram, TikTok, YouTube, and Facebook steps. On either-or step groups, sc-gate-dl picks a browserless option when available.
- **Falls back to browser:** Server-verified steps such as mandatory Spotify or X/Twitter OAuth.

## Gates in the browser

When a browser is needed, sc-gate-dl handles each step type automatically:

| Step type | What sc-gate-dl does | Sites |
| --- | --- | --- |
| Email | Submits `GATE_EMAIL` (and `GATE_NAME` if asked). | All except Fangate |
| Social visits | Skips when allowed, or opens and confirms honor-system links. Submits configured social handles on StillHype follow checks. | All gate sites |
| SoundCloud OAuth & actions | Authorizes SoundCloud, posts `SC_COMMENT`, and completes follows, likes, or reposts. | All gate sites |
| Spotify OAuth | Authorizes Spotify using `spotify-cookies.json` to follow artists or save tracks/playlists. | Hypeddit, DownloadGater, PumpYourSound, MyPressKit, Fangate |
| Download | Downloads via browser, direct link, or unlocked [Bandcamp](#bandcamp) page. | All gate sites |

- **API-driven gates:** Fangate, Backyard Mix and Artistfy run over their JSON APIs. They only start a browser when a SoundCloud or Spotify account has to be connected.
- **Artistfy's SoundCloud steps:** Artistfy only checks the follow, like, repost and comment on the connected account, so sc-gate-dl makes them itself over the SoundCloud API. A refused write is retried through [curl-impersonate](/docs/installation/) on your `PATH`; `SC_API_PROXY` (see [configuration](/docs/configuration/#sign-in-browser-and-network)) sends only that retry through a residential proxy. SoundCloud's bot protection refuses both for most connections; then the steps happen in a regular Firefox, like Droploud's repost. That needs Windows or Linux, and a browser proxy without credentials. On Windows, Firefox comes to the front and sc-gate-dl moves the mouse until the steps are done, so leave both alone and the screen unlocked. On Linux, it needs `at-spi2-core`, `libxtst` and Xvfb (`xorg-server-xvfb` / `xvfb`), which the [server](/docs/server/) setup has, and an `SC_COMMENT` in plain ASCII. Firefox then runs invisibly on a display of its own, not in the remote browser view. Without Xvfb, it opens in your X11 session instead: leave the mouse and keyboard alone there too, and use a US keyboard layout for the comment. Wayland sessions always need Xvfb.
- **Manual steps:** If a gate requires an unsupported step or manual input (like a non-skippable Bandcamp follow), sc-gate-dl pauses in headed mode or stops with the step name.
- **Account cleanup:** After a browser gate, sc-gate-dl can undo the follows, likes, comments, and reposts ([`SC_GATE_DL_CLI_CLEANUP`](/docs/configuration/#gates-and-accounts) in the CLI, or via the Web UI).

## Bandcamp

- **Direct Bandcamp links:** Downloaded with `yt-dlp` (no browser).
- **Unlocked via gates** (Hypeddit, GateRush, PumpYourSound, StillHype): Free releases download as MP3 320 in the browser (pausing in headed mode for up to 3 minutes if an email is asked). Paid releases, headless runs and forms nobody fills in fall back to `yt-dlp`.
- **Album links:** Downloads the track with the SoundCloud title and version. Unless exactly one track fits, you pick it from the track list; batch and non-interactive runs fail instead.

## Converting and tagging

If a gate delivers a ZIP archive, sc-gate-dl unpacks it and selects the audio file (preferring lossless).

| Source | Result |
| --- | --- |
| Lossless (`WAV`, `AIFF`, `FLAC`, `ALAC`) | Converted to MP3/AAC at `SC_GATE_DL_BITRATE`, or FLAC. |
| `MP3`, `AAC` | Retagged without re-encoding for MP3 or M4A/AAC (raw `.aac` is wrapped in `.m4a`). Converted if FLAC is selected. |
| Other lossy (`Ogg`, `Opus`, `WebM`) | Converted at their own bitrate, up to `SC_GATE_DL_BITRATE`. |

Existing tags not replaced by SoundCloud metadata are preserved, and the comment tag links back to the SoundCloud track. Choosing `original` skips conversion and tagging completely.
