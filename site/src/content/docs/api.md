---
title: HTTP API
description: "HTTP and SSE endpoints for download jobs, tag review, SoundCloud search, feed, streaming, and artwork, used by clients like Nevumi."
order: 6
---

The API runs on port `3000` (started by `bun webui` or `bun run serve`) and supports external clients like [Nevumi](https://github.com/D3SOX/Nevumi). Cross-origin browser `POST` requests and requests to an unknown hostname are blocked by default (see [Network access](/docs/server/#network-access)), and pages on `soundcloud.com` can only use `GET /api/capabilities` and `POST /api/job/:id/cancel`, which are for the userscript.

## Jobs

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
| `soundcloudUrl` | Track URL *(required)*. |
| `outputFormat` | `mp3-320` *(default)*, `m4a-aac`, `flac`, or `original`. |
| `destination` | `library` or `client` for headless API jobs (see below). |
| `browserMode` | `headless`, `xvfb`, or `headed` (available modes in `GET /api/capabilities`). Defaults to `headed`, or `headless` without a display or with [`BROWSER_HEADLESS=true`](/docs/configuration/#sign-in-browser-and-network). |
| `reviewTags` | Set `true` to pause for a [tag review](#reviewing-tags) *(requires `destination`)*. |
| `skipAutomaticGateFetch` | Set `true` to skip automatic gate lookup and wait for a manual gate URL. |

The response includes `jobId`, track info, `gateUrl` (if found), and `needsGateUrl` (stage `waiting_gate` when `true`). Poll `GET /api/job/:id` or stream progress via SSE on `GET /api/job/:id/events`.

How `destination` affects the job lifecycle:

- **`library`:** Starts automatically once a source is known, tags with SoundCloud metadata, and saves to `SC_GATE_DL_LIBRARY_DIR` as `Artist - Title` (duplicates get ` (2)`).
- **`client`:** Starts automatically and serves the finished file at `GET /api/job/:id/file`.
- **Omitted (Web UI mode):** Waits for `POST /api/job/:id/start`.

If `needsGateUrl` is `true`, send `POST /api/job/:id/gate` with `{ "gateUrl": "…" }` and then call `POST /api/job/:id/start`.

## Playlist batches

`POST /api/batch` queues the tracks of a playlist or album. Each track looks for its gate when its turn comes, and other jobs go ahead of waiting batch jobs:

```json
{
  "playlistUrl": "https://soundcloud.com/artist/sets/name",
  "trackIds": [123, 456],
  "fallback": "ytdlp"
}
```

| Field | Meaning |
| --- | --- |
| `playlistUrl` | Playlist or album URL *(required)*. |
| `trackIds` | The `id`s of the tracks to download, from `GET /api/playlist`. Defaults to all tracks. |
| `outputFormat`, `browserMode` | Same as for [single jobs](#jobs). |
| `destination` | `library` *(default if the server has a library)* or `client`. |
| `fallback` | For tracks without a gate: `skip` *(default, the job stops at `waiting_gate`)* or `ytdlp` (download the SoundCloud stream). |

The response lists the `jobIds`. Batch jobs are normal jobs, so every `/api/job/:id` endpoint works with them. They never stop at `waiting_metadata` or `waiting_bandcamp_track`.

Jobs with a `destination`, which includes all batch jobs, keep their ID when the server restarts. One that was running or waiting for a [tag review](#reviewing-tags) then starts over.

`GET /api/jobs` returns the queue as `jobs`: every batch job until you clear it, and other jobs while they wait or run. Each has its `title`, `artist`, `artworkUrl`, `destination`, `progress` and `filename`. `downloadable` says whether `GET /api/job/:id/file` has the file.

## Reviewing tags

Web UI jobs pause for tag review unless `SC_GATE_DL_REVIEW_TAGS=false`. API jobs pause when `"reviewTags": true` is passed.

At the `waiting_metadata` stage, `GET /api/job/:id` returns:

- `defaultMetadata` (SoundCloud tags) and `existingMetadata` (embedded MP3 tags)
- `downloadFilename`, `fileSize`, `outputFormat`, `sourceIsLossless`, `hasArtwork`, and `hasExistingArtwork`

Fetch the covers via `GET /api/job/:id/artwork` and `GET /api/job/:id/existing-artwork`.

Submit tags with `POST /api/job/:id/metadata`:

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

- An empty tag (`""`) removes the tag from the file. A missing one keeps the file's own.
- Set `preserveMetadata: true` to keep existing MP3 tags (`nameAsArtistTitle` defaults to `true`). With this, or with `original` output, the tags you send only name the file.
- To replace the cover art, send the same fields as `multipart/form-data` with an `artwork` file.
- Responds `{ "success": true }` immediately and continues through `processing_audio` to `ready` or `error`. Call `POST /api/job/:id/cancel` to abort.

### Cleaning up tags

SoundCloud titles often carry promo text such as `[FREE DL]` or repeat the artist. `POST /api/job/:id/metadata/preview` returns the tags without either, and the name the file will get. It takes the same fields as above and does not change the job. Call it with `defaultMetadata` when your form opens, and again after every edit:

```json
{
  "title": "Artist - Track title [FREE DL]",
  "artist": "Artist",
  "album": "",
  "nameAsArtistTitle": true
}
```

The response:

```json
{
  "cleanedMetadata": {
    "title": "Track title",
    "artist": "Artist",
    "album": ""
  },
  "filename": "Artist - Artist - Track title [FREE DL].mp3"
}
```

- `cleanedMetadata` only has the tags you sent. An empty tag stays empty, and a missing one stays missing.
- `filename` is for the tags as sent, not for the cleaned ones. If the name is taken, it includes the suffix the file gets. Another download can still take the name before you submit the tags.
- Answers `400` for a request that `POST /api/job/:id/metadata` would refuse, such as an invalid body, `404` for an unknown job, and `409` when the job is not waiting for tags.

## Search and artwork

- **`GET /api/search?q=…&limit=…&offset=…`:** Searches SoundCloud, or resolves a track/share link (`on.soundcloud.com`) or playlist/album link. Each item has a `source` hint: `download`, `gate`, or `none` (tracks marked `none` may still hide a gate behind a short link), and a `playback` hint: `full`, `preview` (30 seconds), or `none`. `genre`, `tags` (a list), and `description` are what the uploader entered. Tracks in the server's history have `downloaded: true`.
- **`GET /api/playlist?url=…`:** Returns playlist metadata (`title`, `url`, `uploader`, `trackCount`) and playable `results` in search format. (`POST /api/job` returns `400` with `playlistUrl` for playlists.)
- **`GET /api/artwork?url=…`:** Proxies cover images from SoundCloud's CDN so clients never contact SoundCloud directly.

## Feed and streaming

- **`GET /api/feed?limit=…&cursor=…`:** The feed of [your own account](/docs/usage/#your-own-account), newest first. Each item has the search fields plus `postedAt` and `repostedBy` (`null` when the uploader posted it). Playlists and ads are left out. Pass `nextCursor` as `cursor` for the next page. Answers `409` until you sign in, and `401` once SoundCloud no longer accepts the sign-in; `feed` in `GET /api/capabilities` says whether you are.
- **`GET /api/stream?url=…`:** A track's audio as one AAC MP4 file with range support, so any player can play it and seek without contacting SoundCloud. It plays with your own account when you are signed in, and otherwise as a visitor. Answers `409` for tracks SoundCloud blocks or only offers with copy protection.

## Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /api/capabilities` | Available browser modes, `BROWSER_VIEW_URL`, library/tag-review flags, and Firefox status |
| `GET /api/version` | Running `version`, `latestVersion` released on GitHub, its `releaseUrl`, and `outdated` flag (`commit` and `latestCommit` repeat the versions for clients such as Nevumi) |
| `GET /api/search`, `GET /api/playlist`, `GET /api/artwork` | [Search, playlists, and artwork](#search-and-artwork) |
| `GET /api/feed`, `GET /api/stream` | [Feed and streaming](#feed-and-streaming) |
| `POST /api/job` | Create a job |
| `GET /api/jobs` | [The queue](#playlist-batches) |
| `POST /api/batch` | [Queue a playlist](#playlist-batches) |
| `POST /api/batch/cancel` | Cancel every waiting or running batch job |
| `DELETE /api/batch?id=…` | Remove a finished batch job from the queue, or all of them without `id` (files stay) |
| `GET /api/job/:id` | Job state and progress |
| `GET /api/job/:id/events` | Progress stream (SSE) |
| `POST /api/job/:id/gate` | Provide `{ "gateUrl": "…" }` when `needsGateUrl` is `true` |
| `POST /api/job/:id/start` | Start a waiting job |
| `POST /api/job/:id/bandcamp-track` | Select `{ "trackUrl": "…" }` when waiting at `waiting_bandcamp_track` |
| `POST /api/job/:id/metadata` | Submit tags to finish a [tag review](#reviewing-tags) |
| `POST /api/job/:id/metadata/preview` | [Clean up tags](#cleaning-up-tags) and predict the file name |
| `GET /api/job/:id/artwork`, `GET /api/job/:id/existing-artwork` | Cover images for tag review |
| `GET /api/job/:id/file` | Download the finished file |
| `POST /api/job/:id/library` | Move the finished file of a Web UI job into the server's music folder |
| `POST /api/job/:id/cancel` | Cancel the job and close its browser |
| `POST /api/job/:id/soundcloud-cleanup` | Undo only this job's SoundCloud follows, like, repost, and comments |
| `POST /api/soundcloud/cleanup` | Undo all gate actions on the SoundCloud account |
| `GET /api/history`, `DELETE /api/history?id=…` | List finished downloads (newest first); `DELETE` without `id` clears all |
| `GET /api/settings`, `PUT /api/settings` | Read/update editable `.env` settings (`""` clears a key; `null` keeps a proxy; proxy values are never returned) |
| `GET /api/logins` | Login status of `soundcloud`, `spotify`, and `feed` (your own account, named in `feedAccount`), and active `signingIn` state |
| `POST /api/logins/:provider` | Start server-side login for `soundcloud`, `feed`, or `spotify` (`202`; poll `GET /api/logins`) |
| `DELETE /api/logins/feed` | Sign out of your own account |
| `GET /api/last-crash`, `DELETE /api/last-crash` | The last server crash, or `{ "crash": null }`; `DELETE` returns it and removes it |
