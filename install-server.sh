#!/usr/bin/env bash
# Sets up sc-gate-dl with the remote headed browser stack from
# https://sc-gate-dl.d3sox.me/docs/server/:
# Xvfb, x11vnc, noVNC and the app as systemd user services.
#
#   curl -fsSL https://raw.githubusercontent.com/D3SOX/sc-gate-dl/release/install-server.sh | bash
#
# Supports Arch Linux and Debian. Run it as the user the services should run
# as, not as root. Running it again updates sc-gate-dl, rewrites the unit files
# and restarts the stack, and keeps .env, the VNC password and the Xauthority
# file.
#
# SC_GATE_DL_DIR sets the checkout folder (default: ~/sc-gate-dl).

set -euo pipefail

# Everything runs from main, so a download that breaks off runs nothing.
main() {
	local repo_url=https://github.com/D3SOX/sc-gate-dl.git
	local websockify_version=v0.13.0
	local app_dir=${SC_GATE_DL_DIR:-$HOME/sc-gate-dl}
	local share_dir=$HOME/.local/share/sc-gate-dl
	local state_dir=$HOME/.local/state/sc-gate-dl
	local xauthority=$state_dir/xauthority
	local unit_dir=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user

	if [ "$(id -u)" -eq 0 ]; then
		fail "Run this as the user the services should run as, not as root."
	fi
	command -v systemctl >/dev/null || fail "This needs systemd."
	command -v sudo >/dev/null || fail "This needs sudo to install packages and enable lingering."
	# Prompts read from the terminal, because stdin is the script under curl | bash.
	{ : </dev/tty; } 2>/dev/null || fail "Run this from an interactive terminal."
	export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}

	step "Installing packages"
	install_packages "$share_dir/bin"
	install_curl_impersonate "$share_dir/bin" ||
		echo "Could not install curl-impersonate, continuing without it." >&2

	if ! command -v bun >/dev/null && [ ! -x "$HOME/.bun/bin/bun" ]; then
		step "Installing Bun"
		curl -fsSL https://bun.sh/install | bash
	fi
	local bun
	bun=$(command -v bun || echo "$HOME/.bun/bin/bun")

	if [ -d "$app_dir/.git" ]; then
		step "Updating $app_dir"
		# Installs from before version 1.0.0 follow master.
		if [ "$(git -C "$app_dir" branch --show-current)" = master ]; then
			git -C "$app_dir" remote set-branches --add origin release
			git -C "$app_dir" fetch origin
			git -C "$app_dir" switch release
		fi
		git -C "$app_dir" pull --ff-only
	else
		step "Cloning sc-gate-dl to $app_dir"
		git clone --branch release "$repo_url" "$app_dir"
	fi
	# When this runs from an older local copy, such as $app_dir/install-server.sh
	# before the pull, bash has already read the old script and would still write
	# the old unit files. Start the updated script instead.
	if [ -n "$self_hash" ] && [ -z "${SC_GATE_DL_UPDATED-}" ] &&
		[ "$(sha256sum <"$app_dir/install-server.sh")" != "$self_hash" ]; then
		step "Restarting with the updated install-server.sh"
		SC_GATE_DL_UPDATED=1 exec bash "$app_dir/install-server.sh" "$@"
	fi
	# systemd needs an absolute WorkingDirectory.
	app_dir=$(cd "$app_dir" && pwd)
	(cd "$app_dir" && "$bun" install --frozen-lockfile)

	step "Configuring .env"
	[ -f "$app_dir/.env" ] || cp "$app_dir/.env.example" "$app_dir/.env"
	set_env "$app_dir/.env" DISPLAY :99
	set_env "$app_dir/.env" XAUTHORITY "$xauthority"
	set_env "$app_dir/.env" XDG_SESSION_TYPE x11
	set_env "$app_dir/.env" SC_GATE_DL_DISABLE_GPU true
	set_env "$app_dir/.env" BROWSER_VIEW_URL '"http://{host}:6080/vnc.html?autoconnect=true&resize=scale"'

	# The noVNC page, in the version the Web UI's own viewer uses.
	local novnc_version
	novnc_version=v$(cd "$app_dir" && "$bun" -p "require('./webui/package.json').dependencies['@novnc/novnc']")
	clone_tag https://github.com/novnc/noVNC.git "$novnc_version" "$share_dir/noVNC"
	# novnc_proxy uses this copy instead of cloning the newest one itself.
	clone_tag https://github.com/novnc/websockify.git "$websockify_version" \
		"$share_dir/noVNC/utils/websockify"
	"$app_dir/tools/unblock-novnc.sh" "$share_dir/noVNC"

	if [ ! -f "$HOME/.vnc/passwd" ]; then
		step "Setting the VNC password (only the first 8 characters count)"
		mkdir -p "$HOME/.vnc"
		x11vnc -storepasswd </dev/tty
	fi
	chmod 600 "$HOME/.vnc/passwd"

	if [ ! -s "$xauthority" ]; then
		mkdir -p "$state_dir"
		(umask 077 && touch "$xauthority")
		xauth -f "$xauthority" add :99 . "$(mcookie)"
	fi
	chmod 600 "$xauthority"

	step "Writing systemd user services to $unit_dir"
	mkdir -p "$unit_dir"
	write_units "$unit_dir" "$app_dir" "$bun" "$share_dir" "$xauthority"

	step "Starting the services"
	# Lingering starts the services at boot without a login. It also starts the
	# user's service manager now if this session didn't.
	[ -e "/var/lib/systemd/linger/$USER" ] || sudo loginctl enable-linger "$USER"
	wait_for "the systemd user manager" test -S "$XDG_RUNTIME_DIR/bus"
	systemd-analyze --user verify "$unit_dir"/sc-gate-*.service "$unit_dir/sc-gate-dl.target"
	systemctl --user daemon-reload
	systemctl --user enable sc-gate-dl.target
	# Stopping the target stops every service through PartOf=, so a rerun
	# restarts the whole stack.
	systemctl --user stop sc-gate-dl.target
	systemctl --user start sc-gate-dl.target

	local host
	host=$(ip -4 -o route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' || true)
	host=${host:-$(uname -n)}

	# Downloads need a SoundCloud login, so the first one runs here, in a
	# browser on the virtual display that noVNC shows.
	if ! has_login "$app_dir" "$bun"; then
		step "Logging in to SoundCloud and Spotify"
		printf 'Open http://%s:6080/vnc.html?autoconnect=true&resize=scale in a browser\n' "$host"
		printf 'and enter the VNC password. The sign-in windows open there.\n'
		printf 'Press Enter to start.'
		read -r </dev/tty
		wait_for "the virtual display" test -S /tmp/.X11-unix/X99
		# bun start --login exits with 1 when SoundCloud is still not logged in.
		if ! (cd "$app_dir" && env -u WAYLAND_DISPLAY DISPLAY=:99 XAUTHORITY="$xauthority" \
			XDG_SESSION_TYPE=x11 "$bun" start --login </dev/tty); then
			fail "The SoundCloud login failed. Run this script again to retry, or sign in under Settings in the Web UI."
		fi
		systemctl --user restart sc-gate-app.service
	fi

	cat <<EOF

sc-gate-dl is running. The Web UI builds on each start, which takes a moment.

  Web UI:  http://$host:4321
  Logs:    journalctl --user -u sc-gate-app.service -f
  Update:  run this script again

$app_dir/.env holds the gate settings. Restart the app after changing it:
  systemctl --user restart sc-gate-app.service

Keep ports 4321, 3000 and 6080 on a trusted network. Private access with
Tailscale: https://sc-gate-dl.d3sox.me/docs/server/#private-access-with-tailscale
EOF
}

step() {
	printf '\n\033[1m==> %s\033[0m\n' "$1"
}

# Polls a check for up to 10 seconds.
wait_for() {
	local what=$1 tries=0
	shift
	until "$@"; do
		tries=$((tries + 1))
		[ "$tries" -le 50 ] || fail "Timed out waiting for $what."
		sleep 0.2
	done
}

fail() {
	printf '\033[31merror:\033[0m %s\n' "$1" >&2
	exit 1
}

install_packages() {
	if command -v pacman >/dev/null; then
		# --needed only skips the exact package name, so an AUR build such as
		# yt-dlp-nightly-bin would conflict. Keep any yt-dlp or Firefox the
		# services find on their PATH.
		local optional=() cmd
		for cmd in yt-dlp firefox; do
			PATH=/usr/local/bin:/usr/bin command -v "$cmd" >/dev/null || optional+=("$cmd")
		done
		# pacman -T prints the packages nothing installed provides, so a rerun
		# needs no sudo.
		local missing
		mapfile -t missing < <(pacman -T git curl unzip ffmpeg python-curl_cffi "${optional[@]}" \
			xorg-server-xvfb xorg-xauth x11vnc python iproute2 at-spi2-core libxtst || true)
		[ "${#missing[@]}" -gt 0 ] || return 0
		# pacman asks for confirmation on the terminal; sudo needn't open it.
		# shellcheck disable=SC2024
		sudo pacman -S --needed "${missing[@]}" </dev/tty
	elif command -v apt-get >/dev/null; then
		# Debian's yt-dlp lags behind the sites it downloads from, and Debian
		# doesn't package curl_cffi, which Bandcamp needs. yt-dlp's standalone
		# builds bundle it, so the services use one of those where it exists.
		local ytdlp_asset=
		case $(uname -m) in
		x86_64) ytdlp_asset=yt-dlp_linux ;;
		aarch64) ytdlp_asset=yt-dlp_linux_aarch64 ;;
		esac
		# libnss3 is the one CloakBrowser library firefox-esr doesn't pull in.
		# SoundCloud steps in Firefox need AT-SPI, XTest and a user session bus.
		local packages=(git curl unzip ffmpeg xvfb xauth x11vnc python3 libnss3 iproute2
			firefox-esr at-spi2-core libxtst6 dbus-user-session)
		[ -n "$ytdlp_asset" ] || packages+=(yt-dlp)
		local missing=() pkg
		for pkg in "${packages[@]}"; do
			[ "$(dpkg-query -W -f='${db:Status-Status}' "$pkg" 2>/dev/null)" = installed ] ||
				missing+=("$pkg")
		done
		if [ "${#missing[@]}" -gt 0 ]; then
			sudo apt-get update
			sudo apt-get install -y "${missing[@]}"
		fi
		[ -n "$ytdlp_asset" ] || return 0
		if [ -x "$1/yt-dlp" ]; then
			"$1/yt-dlp" -U
		else
			mkdir -p "$1"
			curl -fsSL -o "$1/yt-dlp.part" \
				"https://github.com/yt-dlp/yt-dlp/releases/latest/download/$ytdlp_asset"
			chmod 755 "$1/yt-dlp.part"
			mv "$1/yt-dlp.part" "$1/yt-dlp"
		fi
	else
		printf 'Unknown package manager. Install git, curl, unzip, ffmpeg, yt-dlp with curl_cffi,\n'
		printf 'Firefox, Xvfb, xauth, x11vnc, python3, AT-SPI (at-spi2-core) and XTest (libXtst)\n'
		printf 'yourself, then press Enter.\n'
		read -r </dev/tty
	fi
}

# SoundCloud often refuses writes that don't have a browser's TLS fingerprint.
install_curl_impersonate() {
	local arch tag releases=https://github.com/lexiforest/curl-impersonate/releases
	arch=$(uname -m)
	case $arch in x86_64 | aarch64) ;; *) return 0 ;; esac
	tag=$(basename "$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$releases/latest")")
	# A download that breaks off must not damage the installed files.
	local part=$1/curl-impersonate.part
	rm -rf "$part" && mkdir -p "$part" &&
		curl -fsSL "$releases/download/$tag/curl-impersonate-$tag.$arch-linux-gnu.tar.gz" | tar -xzf - -C "$part" &&
		mv -f "$part"/* "$1" && rm -rf "$part"
}

# Clones one tag of a repository, replacing a copy of another version.
clone_tag() {
	local url=$1 tag=$2 dir=$3
	if [ "$(git -C "$dir" describe --tags 2>/dev/null)" != "$tag" ]; then
		step "Installing $(basename "$url" .git) $tag"
		# The old copy stays until the new one is complete.
		rm -rf "$dir.part" &&
			git clone --depth 1 --branch "$tag" "$url" "$dir.part" &&
			rm -rf "$dir" && mv "$dir.part" "$dir"
	fi
}

# Sets KEY=VALUE in a dotenv file unless the key already has an uncommented line.
set_env() {
	local file=$1 key=$2 value=$3
	if ! grep -q "^$key=" "$file"; then
		# Don't append to a last line without a newline.
		if [ -s "$file" ] && [ -n "$(tail -c 1 "$file")" ]; then
			echo >>"$file"
		fi
		printf '%s=%s\n' "$key" "$value" >>"$file"
	fi
}

# True when .env holds a SoundCloud login, as the app parses it.
has_login() {
	(cd "$1" && env -u SC_CLIENT_ID -u SC_OAUTH_TOKEN -u SC_REFRESH_TOKEN "$2" -e \
		"import { hasSoundcloudLogin } from './src/soundcloud'; process.exit(hasSoundcloudLogin() ? 0 : 1);")
}

write_units() {
	local dir=$1 app_dir=$2 bun=$3 share_dir=$4 xauthority=$5

	cat >"$dir/sc-gate-xvfb.service" <<EOF
[Unit]
Description=sc-gate-dl virtual X server
PartOf=sc-gate-dl.target

[Service]
Type=simple
# -noreset keeps the display up when its last client disconnects, so a
# restarted x11vnc can connect right away.
# Xvfb 26.1 confines the pointer to 1280x1024 without -crtcs, which older
# versions do not know.
ExecStart=/bin/sh -c 'if Xvfb -help 2>&1 | grep -q -e -crtcs; then set -- -crtcs 1; fi; exec Xvfb :99 -noreset -screen 0 1920x1080x24 "\$\$@" -nolisten tcp -auth $xauthority'
Restart=on-failure
RestartSec=2
EOF

	cat >"$dir/sc-gate-x11vnc.service" <<EOF
[Unit]
Description=sc-gate-dl VNC server
Requires=sc-gate-xvfb.service
After=sc-gate-xvfb.service
PartOf=sc-gate-dl.target

[Service]
Type=simple
# Xvfb is Type=simple, so systemd starts x11vnc before display :99 exists.
# Wait for its socket instead of failing and restarting.
ExecStartPre=/usr/bin/timeout 10 /bin/sh -c 'until [ -S /tmp/.X11-unix/X99 ]; do sleep 0.1; done'
ExecStart=/usr/bin/x11vnc -display :99 -auth $xauthority -forever -shared -localhost -usepw -rfbport 5900 -noxdamage -repeat
Restart=on-failure
RestartSec=2
# x11vnc exits with 2 when stopped; that is not a failure.
SuccessExitStatus=2
EOF

	cat >"$dir/sc-gate-novnc.service" <<EOF
[Unit]
Description=sc-gate-dl noVNC web gateway
# Wants=, not Requires=: a restart of x11vnc would otherwise stop noVNC too.
# noVNC reconnects to x11vnc for each viewer, so it can keep running.
Wants=sc-gate-x11vnc.service
After=sc-gate-x11vnc.service
PartOf=sc-gate-dl.target

[Service]
Type=simple
ExecStart=$share_dir/noVNC/utils/novnc_proxy --listen 6080 --vnc localhost:5900
Restart=on-failure
RestartSec=2
# novnc_proxy exits with 143 (SIGTERM) when stopped; that is not a failure.
SuccessExitStatus=143
# novnc_proxy can ignore SIGTERM while it starts; don't wait the default 90 s.
TimeoutStopSec=10
EOF

	cat >"$dir/sc-gate-app.service" <<EOF
[Unit]
Description=sc-gate-dl API and Web UI
Requires=sc-gate-xvfb.service
Wants=sc-gate-novnc.service
After=sc-gate-xvfb.service sc-gate-novnc.service
PartOf=sc-gate-dl.target

[Service]
Type=simple
WorkingDirectory=$app_dir
# $share_dir/bin holds curl-impersonate and, on Debian, the yt-dlp build.
Environment=PATH=$(dirname "$bun"):$share_dir/bin:/usr/local/bin:/usr/bin
Environment=DISPLAY=:99
Environment=XAUTHORITY=$xauthority
Environment=XDG_SESSION_TYPE=x11
ExecStart=$bun run serve
Restart=on-failure
RestartSec=3
EOF

	cat >"$dir/sc-gate-dl.target" <<EOF
[Unit]
Description=sc-gate-dl remote headed browser stack
# Wants=, not Requires=: with Requires=, every automatic restart of the app
# would restart the target and, through PartOf=, the display and VNC servers.
Wants=sc-gate-xvfb.service sc-gate-x11vnc.service sc-gate-novnc.service sc-gate-app.service
After=sc-gate-xvfb.service sc-gate-x11vnc.service sc-gate-novnc.service sc-gate-app.service

[Install]
WantedBy=default.target
EOF
}

# The script as bash read it, before main's git pull can replace the file. Empty
# under curl | bash, which already runs the latest script.
self_hash=
if [ -f "${BASH_SOURCE[0]-}" ]; then
	self_hash=$(sha256sum <"${BASH_SOURCE[0]}")
fi

main "$@"
