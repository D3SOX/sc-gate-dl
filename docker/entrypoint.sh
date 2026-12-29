#!/usr/bin/env bash
# Runs the whole stack in the container. When the display, the API or the Web UI
# ends, the container ends too, and Docker's restart policy starts it again.
set -euo pipefail

if [ -z "${VNC_PASSWORD-}" ]; then
	echo 'Set VNC_PASSWORD, the password for the remote browser view.' >&2
	exit 1
fi
x11vnc -storepasswd "$VNC_PASSWORD" /tmp/vncpasswd >/dev/null 2>&1
unset VNC_PASSWORD

# Defaults go into .env instead of the environment, which would override what
# the Web UI's Settings save there.
if [ ! -e .env ]; then
	(
		umask 077
		cp /app/.env.example .env
		echo SC_GATE_DL_DISABLE_GPU=true >>.env
	)
fi

# Leftovers of a killed container. Chromium's lock names the old container's
# hostname, and Chromium would refuse the profile because of it.
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99 /tmp/dbus.sock browser-data/Singleton*

# These restart on their own, so a crash of one doesn't stop a download.
keep_running() {
	while :; do
		"$@" || true
		sleep 1
	done
}

keep_running dbus-daemon --session --address="$DBUS_SESSION_BUS_ADDRESS" --nofork --nopidfile &
# Xvfb 26.1 confines the pointer to 1280x1024 without -crtcs, which older
# versions do not know.
crtcs=()
if [[ $(Xvfb -help 2>&1) == *-crtcs* ]]; then crtcs=(-crtcs 1); fi
Xvfb :99 -noreset -screen 0 1920x1080x24 "${crtcs[@]}" -nolisten tcp &
for _ in {1..100}; do
	[ -S /tmp/.X11-unix/X99 ] && break
	sleep 0.1
done
if [ ! -S /tmp/.X11-unix/X99 ]; then
	echo 'Xvfb did not start.' >&2
	exit 1
fi
keep_running x11vnc -display :99 -forever -shared -localhost -rfbauth /tmp/vncpasswd \
	-rfbport 5900 -noxdamage -repeat -quiet &
keep_running websockify --web /usr/share/novnc 6080 localhost:5900 &

bun /app/src/webuiServer.ts &
bun /app/src/server.ts &
server=$!

# Stop the API first, so it closes its browsers while the display still runs.
stop_server() {
	kill -TERM "$server" 2>/dev/null || true
	wait "$server" || true
}
trap 'stop_server; exit 0' TERM INT

status=0
wait -n || status=$?
stop_server
exit "$status"
