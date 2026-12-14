# 🔌 HTTP API

- [📨 Jobs](#-jobs)
- [🔖 Reviewing tags](#-reviewing-tags)
- [🔎 Search and artwork](#-search-and-artwork)
- [📋 Endpoints](#-endpoints)

The API that `bun webui` and `bun run serve` start on port 3000 also serves other clients, such as [Nevumi](https://github.com/D3SOX/Nevumi). Browser pages on other origins can't send it `POST` requests, as described in [Network access](server.md#-network-access). Pages on soundcloud.com, where the userscript runs, can't read or change the settings or start a sign-in.

## 📨 Jobs

Create a job with `POST /api/job`:

```json
{
  "soundcloudUrl": "https://soundcloud.com/artist/track",
  "outputFormat": "mp3-320",
  "destination": "library"
}
```

| Field | Meaning |
| --- | --- |
| `soundcloudUrl` | The track. Required. |
| `outputFormat` | `mp3-320` (default), `m4a-aac`, `flac` or `original`. |
| `destination` | `library` or `client`, for jobs that run without the Web UI. See below. |
| `browserMode` | `headless`, `xvfb` or `headed`, as listed by `GET /api/capabilities`. Without it, the server's `BROWSER_HEADLESS` default applies. A headed browser can be watched through `BROWSER_VIEW_URL`. |
| `reviewTags` | `true` stops the job for a [tag review](#-reviewing-tags). Needs a `destination`. |
| `skipAutomaticGateFetch` | `true` skips the gate lookup (when no creator-enabled SoundCloud download is available), so the job waits for a gate link. |

The response has the `jobId`, the track, the gate it found (`gateUrl`), and `needsGateUrl` when there is none (stage `waiting_gate`). `GET /api/job/:id` returns the job, and `GET /api/job/:id/events` streams its progress as server-sent events. For compatibility with older clients, the server also accepts `skipAutomaticHypedditFetch`, `POST /api/job/:id/hypeddit`, and `{ "hypedditUrl": "…" }`, and still includes `hypedditUrl` and `needsHypedditUrl` in responses.

A job created with `"destination": "library"` starts as soon as sc-gate-dl knows the source (if `needsGateUrl` is `true`, send `POST /api/job/:id/gate` and then `POST /api/job/:id/start`). It tags the file with SoundCloud's metadata and artwork and moves it to `SC_GATE_DL_LIBRARY_DIR` as `Artist - Title`. It never replaces a file and names a second copy `Artist - Title (2)`. A job with `"destination": "client"` runs the same way but keeps the file for `GET /api/job/:id/file`. A job without a `destination`, like the ones the Web UI creates, waits for `POST /api/job/:id/start`.

## 🔖 Reviewing tags

Web UI jobs stop for a tag review unless the server sets `SC_GATE_DL_REVIEW_TAGS=false`. API jobs stop for one with `"reviewTags": true`.

Once the file is downloaded, such a job waits at the `waiting_metadata` stage. `GET /api/job/:id` then returns:

- `defaultMetadata`: SoundCloud's tags
- `existingMetadata`: the tags already in an MP3
- `downloadFilename`, `fileSize` (in bytes), `outputFormat`, `sourceIsLossless`, `hasArtwork` and `hasExistingArtwork`

`GET /api/job/:id/artwork` and `GET /api/job/:id/existing-artwork` return the two covers.

Finish the job with `POST /api/job/:id/metadata`:

```json
{
  "title": "Track title",
  "artist": "Artist",
  "album": "Album",
  "genre": "Genre",
  "nameAsArtistTitle": true,
  "preserveMetadata": false
}
```

`preserveMetadata: true` keeps the MP3's own tags. `nameAsArtistTitle` defaults to `true` for these jobs. To use a different cover, send the same fields as `multipart/form-data` with an `artwork` file. The endpoint answers `{ "success": true }` right away, and the job continues through `processing_audio` to `ready` or `error`. A second submit gets a 409. `POST /api/job/:id/cancel` drops the waiting file.

## 🔎 Search and artwork

`GET /api/search?q=…&limit=…&offset=…` searches SoundCloud tracks with the configured account. When `q` is a SoundCloud track link, including an `on.soundcloud.com` share link, the only result is that track. A playlist or album link returns all its tracks on one page, as `GET /api/playlist` lists them. Each result has a `source` hint: `download` for a download the creator enabled, `gate` when the listing links a supported gate, and `none` otherwise. A track marked `none` can still have a gate behind a short link, which sc-gate-dl finds when the job starts.

`GET /api/playlist?url=…` returns a playlist or album: its `title`, `url`, `uploader`, `trackCount` and its tracks as `results`, in the same form as search results. Tracks SoundCloud doesn't return, such as private ones, are left out of `results`. `POST /api/job` answers a playlist link with a 400 that has its `playlistUrl`.

`GET /api/artwork?url=…` returns a result's cover, so clients never contact SoundCloud themselves. It only fetches from SoundCloud's image CDN.

## 📋 Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /api/capabilities` | Browser modes, `BROWSER_VIEW_URL`, whether library jobs and tag review are on, and a warning when Firefox is missing |
| `GET /api/version` | The `commit` the server started from, the `latestCommit` on origin's default branch, and whether the server is `outdated` |
| `GET /api/search`, `GET /api/artwork` | [Search and artwork](#-search-and-artwork) |
| `POST /api/job` | Create a job |
| `GET /api/job/:id` | The job and its progress |
| `GET /api/job/:id/events` | Progress as server-sent events |
| `POST /api/job/:id/gate` | Set the gate link with `{ "gateUrl": "…" }` when none was found (legacy alias: `POST /api/job/:id/hypeddit` with `hypedditUrl`) |
| `POST /api/job/:id/start` | Start a job without a `destination` |
| `POST /api/job/:id/bandcamp-track` | Pick the album track with `{ "trackUrl": "…" }` when the job waits at `waiting_bandcamp_track` |
| `POST /api/job/:id/metadata` | Finish a [tag review](#-reviewing-tags) |
| `GET /api/job/:id/artwork`, `GET /api/job/:id/existing-artwork` | The covers for the tag review |
| `GET /api/job/:id/file` | Download the finished file |
| `POST /api/job/:id/cancel` | Cancel the job and close its browser |
| `POST /api/job/:id/soundcloud-cleanup` | Undo what this job's gate did on SoundCloud: unfollow the users it followed, and remove the account's like, repost and comments on the track. Answers like `POST /api/soundcloud/cleanup`, with `unfollowsSkipped: true` when the server could not tell whom the gate followed. Fails without changing anything when another SoundCloud account is signed in than the one the gate ran on |
| `POST /api/soundcloud/cleanup` | Undo the gate actions on the SoundCloud account |
| `GET /api/playlist` | [A playlist's tracks](#-search-and-artwork) |
| `GET /api/history`, `DELETE /api/history?id=…` | Finished downloads, newest first; `DELETE` without `id` clears the list |
| `GET /api/settings`, `PUT /api/settings` | The `.env` settings the Web UI edits, with their `fields`. `PUT` takes `{ "KEY": value }` for any of them; an empty string clears a key, and `null` keeps a proxy. Proxy values are never returned |
| `GET /api/logins` | Whether the SoundCloud and Spotify logins work, and the sign-in that is open |
| `POST /api/logins/:provider` | Sign in to `soundcloud` or `spotify` in a browser on the server. Answers 202 at once; poll `GET /api/logins` until `signingIn` is `null` |
| `GET /api/last-crash` | Why the server last crashed, once, then `{ "crash": null }` |
| `POST /api/logins/initialize` | Refresh the gate browser's SoundCloud session (and load existing `spotify-cookies.json`), as **Initialize logins** in the Web UI does |

---

## 👉 Read next

**[📚 Documentation](README.md)**  
That was the last page. Head back to the overview of all pages.

<sub>⬅️ Previous: [Running on a server](server.md)</sub>
