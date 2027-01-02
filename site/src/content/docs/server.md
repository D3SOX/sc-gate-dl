---
title: Running on a server
description: "Deploy with Docker, or with `bun run serve` and systemd, watch a remote browser over noVNC, and expose it privately with Tailscale."
order: 5
---

Run sc-gate-dl with [Docker](#docker), or directly on the host with the [install script](#install-script).

Without Docker, use `bun run serve` instead of `bun webui` on a server. It builds the production Web UI and serves it on port `4321` alongside the API on port `3000`.

## Network access

- **Auto-detected API host:** The Web UI listens on all interfaces and calls port `3000` on whatever host you opened it from (e.g. `http://192.168.1.50:4321` → `http://192.168.1.50:3000`). Set `PUBLIC_API_BASE_URL` if the API lives elsewhere.
- **Cross-origin protection:** The API blocks `POST` requests from other browser origins (`403`). If you serve the Web UI behind a reverse proxy on another origin, add that origin to `SC_GATE_DL_ALLOWED_ORIGINS`. Non-browser clients without an `Origin` header are unaffected.
- **Your own domain:** The API answers to IP addresses, machine names like `raspberrypi`, and local names (`.local`, `.lan`, `.home`, `.home.arpa`, `.internal`, `.localdomain`, `.fritz.box` and Tailscale's `.ts.net`). It refuses any other hostname (`403`), because a website could point its own domain at your server. If you reach the server under your own domain, add it to `SC_GATE_DL_ALLOWED_ORIGINS`, such as `https://downloads.example.com`.

## Docker

The image for `amd64` and `arm64` holds everything the install script sets up: the API, the Web UI, ffmpeg, yt-dlp, Firefox, and the remote browser view. It has no CloakBrowser, whose license forbids redistributing it, so the first gate that needs a browser downloads it into the volume (about 200 MB, 700 MB unpacked).

The API and Web UI have no login, the browser view is unencrypted, and ports that Docker publishes bypass firewalls such as `ufw`. Use the default ports only on a trusted network. On a server that is reachable from the internet, change the published address (see below) before you start the container.

Download [`compose.yaml`](https://github.com/D3SOX/sc-gate-dl/blob/release/compose.yaml) into a new folder, choose a password for the remote browser view (only the first 8 characters count), and start it:

```bash
mkdir sc-gate-dl && cd sc-gate-dl
curl -fsSLO https://raw.githubusercontent.com/D3SOX/sc-gate-dl/release/compose.yaml
echo 'VNC_PASSWORD=CHANGE_ME' > .env
docker compose up -d
```

Then open the Web UI at `http://SERVER:4321` and sign in to SoundCloud on the start page. The sign-in window opens in the [browser view](#using-the-browser-view). Fill in the gate name, email, and comment under **Settings**.

- **Data:** Logins, settings, history, the queue, and downloads are in the `data` volume, mounted at `/data`. Its `.env` holds what you save in **Settings**.
- **Other settings:** Add [variables](/docs/configuration/) that **Settings** doesn't show under `environment` in `compose.yaml`. Variables set there override **Settings**.
- **Server music folder:** To save finished files into a folder on the server, uncomment the two `/music` lines in `compose.yaml`. The folder must be writable for UID `1000`.
- **Ports:** The Web UI calls the API on port `3000` of its own host. If you change host port `3000`, set `PUBLIC_API_BASE_URL` too (e.g. `http://192.168.1.50:4000`). If you change `4321`, add the new address to `SC_GATE_DL_ALLOWED_ORIGINS`, and if you change `6080`, set `BROWSER_VIEW_URL`.
- **Published address:** For [Tailscale](#private-access-with-tailscale) or a reverse proxy running directly on the host, publish the ports as `127.0.0.1:3000:3000` and so on. A Tailscale container with bridge networking can't reach `127.0.0.1` of the host, so publish them on the address of Docker's bridge instead, usually `172.17.0.1:3000:3000`.

The Web UI tells you when a new version is out. Update to the newest image, which is also rebuilt once a week for a current yt-dlp and Firefox:

```bash
docker compose pull && docker compose up -d
```

Show the logs with `docker compose logs -f`.

## Remote headed browser with noVNC

The Docker image already includes this.

Run headed browsers on a headless Linux server using a virtual display (`Xvfb`), and control them from the Web UI over `noVNC`. You need this for signing in, OAuth consent, captchas, and manual gate steps.

### Install script

On **Arch Linux** or **Debian**, run this as the user that should own the services:

```bash
curl -fsSL https://raw.githubusercontent.com/D3SOX/sc-gate-dl/release/install-server.sh | bash
```

What it does:

- Installs required packages and Bun, and clones sc-gate-dl to `~/sc-gate-dl` (override with `SC_GATE_DL_DIR`).
- Creates `.env`, prompts for a VNC password, and sets up the systemd user services.
- Runs `bun start --login` so you can sign in through noVNC at `http://SERVER:6080/vnc.html`.

Afterwards, fill in the gate variables in `.env` (see [Installation](/docs/installation/#1-create-the-env-file)) and restart `sc-gate-app.service`.

**To update,** run the same command again. It installs the newest release, updates noVNC, curl-impersonate and (on Debian) yt-dlp, rewrites the systemd unit files, and restarts the stack. Your `.env`, logins, and VNC password stay.

To see what the script does before you run it, [read it first](https://github.com/D3SOX/sc-gate-dl/blob/release/install-server.sh). It also works on other distributions with systemd and takes over an existing manual setup: it asks you to install the packages it names, and keeps your `.env` and VNC password.

The browser view's VNC server listens on port `5900` on localhost only; keep it that way. To change the VNC password, run `x11vnc -storepasswd` and `systemctl --user restart sc-gate-x11vnc.service`. Only its first 8 characters count, and anyone who can read `~/.vnc/passwd` can recover it.

### Managing the services

**Status and logs:**

```bash
systemctl --user status sc-gate-dl.target
journalctl --user -u sc-gate-app.service -f
```

**Update sc-gate-dl** when the Web UI tells you that a new version is out by running the [install script](#install-script) again:

```bash
curl -fsSL https://raw.githubusercontent.com/D3SOX/sc-gate-dl/release/install-server.sh | bash
```

**Restart the whole stack:**

```bash
systemctl --user stop sc-gate-dl.target
systemctl --user start sc-gate-dl.target
```

## Private access with Tailscale

Expose the API, Web UI, and noVNC inside your tailnet while keeping LAN access:

```bash
tailscale serve --bg --http=3000 http://127.0.0.1:3000
tailscale serve --bg --http=4321 http://127.0.0.1:4321
tailscale serve --bg --http=6080 http://127.0.0.1:6080
tailscale serve status
```

Use **Serve**, not **Funnel**. Funnel exposes the services to the public internet.

<details>
<summary>Tailscale in Docker</summary>

Run the commands inside the container (`docker exec tailscaled tailscale serve ...`). With bridge networking instead of host networking, map the host gateway and point Serve to `host.docker.internal`:

```yaml
extra_hosts:
  - "host.docker.internal:host-gateway"
```

```bash
docker exec tailscaled tailscale serve --bg --http=3000 http://host.docker.internal:3000
docker exec tailscaled tailscale serve --bg --http=4321 http://host.docker.internal:4321
docker exec tailscaled tailscale serve --bg --http=6080 http://host.docker.internal:6080
```

</details>

## Using the browser view

When `BROWSER_VIEW_URL` is configured, a monitor icon appears in the top-right corner of the Web UI to open the remote display in a floating panel.

- **Auto-open:** Opens automatically when a headed gate or login flow needs interaction, and closes when done.
- **VNC password:** Prompted on first connect. **Remember on this device** stores it in your browser's `localStorage` only (never sent to the API or logs). **Forget saved password** in the panel's **⋯** menu removes it.
- **Security:** VNC is unencrypted. Keep port `6080` on a trusted LAN or Tailscale, or put the stack behind an HTTPS reverse proxy with auth. If the Web UI is served over HTTPS, `BROWSER_VIEW_URL` must also use HTTPS (`wss://`).
