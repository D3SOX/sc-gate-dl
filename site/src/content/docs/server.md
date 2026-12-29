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

Then open the Web UI at `http://SERVER:4321`, go to **Settings**, and sign in to SoundCloud. The sign-in window opens in the [browser view](#using-the-browser-view). Fill in the gate name, email, and comment there too.

- **Data:** Logins, settings, history, the queue, and downloads are in the `data` volume, mounted at `/data`. Its `.env` holds what you save in **Settings**.
- **Other settings:** Add [variables](/docs/configuration/) that **Settings** doesn't show under `environment` in `compose.yaml`. Variables set there override **Settings**.
- **Server music folder:** To save finished files into a folder on the server, uncomment the two `/music` lines in `compose.yaml`. The folder must be writable for UID `1000`.
- **Ports:** Keep the host ports `3000` and `4321`, because the Web UI calls the API on port `3000` of its own host. If you change `6080`, set `BROWSER_VIEW_URL` too.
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

**To update,** run the same command again. It installs the newest release, updates yt-dlp on Debian, rewrites the systemd unit files, and restarts the stack. Your `.env`, logins, and VNC password stay.

### Manual setup

Requires a Linux host with systemd user services, `~/sc-gate-dl` [installed](/docs/installation/), and LAN/proxy access to ports `3000` (API), `4321` (Web UI), and `6080` (noVNC). Keep raw VNC (`5900`) bound to localhost.

#### 1. Install packages

On Arch Linux / Arch Linux ARM (`at-spi2-core` and `libxtst` are only needed for Droploud Firefox reposts):

```bash
sudo pacman -S --needed xorg-server-xvfb xorg-xauth x11vnc python at-spi2-core libxtst
```

#### 2. Install noVNC and set a VNC password

```bash
mkdir -p ~/.local/share/sc-gate-dl ~/.vnc
git clone --depth 1 --branch v1.7.0 https://github.com/novnc/noVNC.git \
  ~/.local/share/sc-gate-dl/noVNC
~/sc-gate-dl/tools/unblock-novnc.sh ~/.local/share/sc-gate-dl/noVNC
x11vnc -storepasswd
chmod 600 ~/.vnc/passwd
```

`unblock-novnc.sh` renames a noVNC script that some ad blockers block, which would leave the page empty.

VNC passwords only use the first 8 characters and `~/.vnc/passwd` is trivially reversible, so keep it mode `600`. To change it later, run `x11vnc -storepasswd` and `systemctl --user restart sc-gate-x11vnc.service`.

#### 3. Create a private Xauthority file

```bash
mkdir -p ~/.local/state/sc-gate-dl
sh -c 'umask 077; touch "$HOME/.local/state/sc-gate-dl/xauthority"; chmod 600 "$HOME/.local/state/sc-gate-dl/xauthority"; xauth -f "$HOME/.local/state/sc-gate-dl/xauthority" add :99 . "$(mcookie)"'
```

#### 4. Add display settings to `.env`

```dotenv
DISPLAY=:99
XAUTHORITY=/home/YOUR_USER/.local/state/sc-gate-dl/xauthority
XDG_SESSION_TYPE=x11
OZONE_PLATFORM=x11
SC_GATE_DL_DISABLE_GPU=true
SC_GATE_DL_DISABLE_DEV_SHM=true
BROWSER_VIEW_URL="http://{host}:6080/vnc.html?autoconnect=true&resize=scale"
```

`{host}` is replaced with the Web UI's hostname/IP so both LAN and Tailscale work automatically. Drop `SC_GATE_DL_DISABLE_DEV_SHM` if your host doesn't have a constrained `/dev/shm`.

#### 5. Create systemd user services

Create these files in `~/.config/systemd/user/`, replacing `YOUR_USER` and `/home/YOUR_USER/sc-gate-dl`:

<details>
<summary><code>sc-gate-xvfb.service</code></summary>

```ini
[Unit]
Description=sc-gate-dl virtual X server
PartOf=sc-gate-dl.target

[Service]
Type=simple
# -noreset keeps the display up when its last client disconnects, so a
# restarted x11vnc can connect right away.
# Xvfb 26.1 confines the pointer to 1280x1024 without -crtcs, which older
# versions do not know.
ExecStart=/bin/sh -c 'if Xvfb -help 2>&1 | grep -q -e -crtcs; then set -- -crtcs 1; fi; \
  exec Xvfb :99 -noreset -screen 0 1920x1080x24 "$$@" -nolisten tcp \
  -auth /home/YOUR_USER/.local/state/sc-gate-dl/xauthority'
Restart=on-failure
RestartSec=2
```

</details>

<details>
<summary><code>sc-gate-x11vnc.service</code></summary>

```ini
[Unit]
Description=sc-gate-dl VNC server
Requires=sc-gate-xvfb.service
After=sc-gate-xvfb.service
PartOf=sc-gate-dl.target

[Service]
Type=simple
# Wait for display :99 before starting x11vnc.
ExecStartPre=/usr/bin/timeout 10 /bin/sh -c 'until [ -S /tmp/.X11-unix/X99 ]; do sleep 0.1; done'
ExecStart=/usr/bin/x11vnc -display :99 \
  -auth /home/YOUR_USER/.local/state/sc-gate-dl/xauthority \
  -forever -shared -localhost -usepw -rfbport 5900 -noxdamage -repeat
Restart=on-failure
RestartSec=2
SuccessExitStatus=2
```

</details>

<details>
<summary><code>sc-gate-novnc.service</code></summary>

```ini
[Unit]
Description=sc-gate-dl noVNC web gateway
# Wants=, not Requires=: restarting x11vnc shouldn't stop noVNC.
Wants=sc-gate-x11vnc.service
After=sc-gate-x11vnc.service
PartOf=sc-gate-dl.target

[Service]
Type=simple
ExecStart=/home/YOUR_USER/.local/share/sc-gate-dl/noVNC/utils/novnc_proxy \
  --listen 6080 --vnc localhost:5900
Restart=on-failure
RestartSec=2
SuccessExitStatus=143
TimeoutStopSec=10
```

</details>

<details>
<summary><code>sc-gate-app.service</code></summary>

```ini
[Unit]
Description=sc-gate-dl API and Web UI
Requires=sc-gate-xvfb.service
Wants=sc-gate-novnc.service
After=sc-gate-xvfb.service sc-gate-novnc.service
PartOf=sc-gate-dl.target

[Service]
Type=simple
WorkingDirectory=/home/YOUR_USER/sc-gate-dl
Environment=PATH=/home/YOUR_USER/.bun/bin:/usr/local/bin:/usr/bin
Environment=DISPLAY=:99
Environment=XAUTHORITY=/home/YOUR_USER/.local/state/sc-gate-dl/xauthority
Environment=XDG_SESSION_TYPE=x11
Environment=OZONE_PLATFORM=x11
ExecStart=/home/YOUR_USER/.bun/bin/bun run serve
Restart=on-failure
RestartSec=3
```

</details>

<details>
<summary><code>sc-gate-dl.target</code></summary>

```ini
[Unit]
Description=sc-gate-dl remote headed browser stack
Wants=sc-gate-xvfb.service sc-gate-x11vnc.service \
  sc-gate-novnc.service sc-gate-app.service
After=sc-gate-xvfb.service sc-gate-x11vnc.service \
  sc-gate-novnc.service sc-gate-app.service

[Install]
WantedBy=default.target
```

</details>

Enable lingering (so services start at boot) and start the stack:

```bash
systemd-analyze --user verify ~/.config/systemd/user/sc-gate-*.service \
  ~/.config/systemd/user/sc-gate-dl.target
sudo loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user enable --now sc-gate-dl.target
```

### Managing the services

**Status and logs:**

```bash
systemctl --user status sc-gate-dl.target
journalctl --user -u sc-gate-app.service -f
```

**Update sc-gate-dl** when the Web UI tells you that a new version is out. If you used the [install script](#install-script), run it again:

```bash
curl -fsSL https://raw.githubusercontent.com/D3SOX/sc-gate-dl/release/install-server.sh | bash
```

After a manual setup, pull the new version and restart the app, which rebuilds it:

```bash
cd ~/sc-gate-dl
git pull --ff-only
bun install --frozen-lockfile
systemctl --user restart sc-gate-app.service
```

If you installed it before version 1.0.0, [switch to releases](/docs/installation/#updating) first. The install script does this for you.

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
