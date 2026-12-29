# sc-gate-dl with the remote headed browser stack: Xvfb, x11vnc, noVNC, the API
# and the Web UI. See https://sc-gate-dl.d3sox.me/docs/server/#docker

# Nothing built here depends on the architecture, so it never runs emulated.
FROM --platform=$BUILDPLATFORM docker.io/oven/bun:1.5.0-slim AS manifests
WORKDIR /app
COPY package.json bun.lock ./
COPY webui/package.json webui/
COPY site/package.json site/

FROM manifests AS dependencies
RUN bun install --frozen-lockfile --production --filter './'

FROM manifests AS build
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl
RUN bun install --frozen-lockfile --filter webui

# The noVNC page, in the version the Web UI's own viewer uses.
COPY tools/unblock-novnc.sh tools/
RUN version=$(bun -p "require('./webui/package.json').dependencies['@novnc/novnc']") \
	&& mkdir /novnc \
	&& curl -fsSL -o /tmp/novnc.tar.gz "https://github.com/novnc/noVNC/archive/refs/tags/v$version.tar.gz" \
	&& tar -xzf /tmp/novnc.tar.gz -C /novnc --strip-components=1 \
	&& tools/unblock-novnc.sh /novnc

COPY . .
RUN bun run build:webui

FROM docker.io/oven/bun:1.5.0-slim
LABEL org.opencontainers.image.source=https://github.com/D3SOX/sc-gate-dl
LABEL org.opencontainers.image.licenses=AGPL-3.0-or-later

# libnss3 is the one CloakBrowser library firefox-esr doesn't pull in. The
# Firefox reposts need AT-SPI, XTest and a session bus.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends \
		ca-certificates curl unzip ffmpeg firefox-esr libnss3 \
		xvfb x11vnc websockify tini \
		at-spi2-core libatspi2.0-0t64 libxtst6 dbus-daemon \
	&& rm -rf /var/lib/apt/lists/*

# The newest yt-dlp and curl-impersonate, because older ones stop working as
# sites change. The yt-dlp build bundles the curl_cffi that Bandcamp needs.
RUN case $(uname -m) in \
		x86_64) ytdlp=yt-dlp_linux ;; \
		aarch64) ytdlp=yt-dlp_linux_aarch64 ;; \
		*) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;; \
	esac \
	&& curl -fsSL -o /usr/local/bin/yt-dlp \
		"https://github.com/yt-dlp/yt-dlp/releases/latest/download/$ytdlp" \
	&& chmod 755 /usr/local/bin/yt-dlp \
	&& releases=https://github.com/lexiforest/curl-impersonate/releases \
	&& tag=$(basename "$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$releases/latest")") \
	&& curl -fsSL -o /tmp/curl-impersonate.tar.gz \
		"$releases/download/$tag/curl-impersonate-$tag.$(uname -m)-linux-gnu.tar.gz" \
	&& tar -xzf /tmp/curl-impersonate.tar.gz -C /usr/local/bin --no-same-owner \
	&& rm /tmp/curl-impersonate.tar.gz

COPY --from=build /novnc /usr/share/novnc
COPY --from=dependencies /app/node_modules /app/node_modules
COPY --from=build /app/webui/dist /app/webui/dist
COPY package.json tsconfig.json .env.example /app/
COPY docker /app/docker
COPY src /app/src

# The app keeps its state in the working directory. CloakBrowser's license
# forbids shipping its browser, so the app downloads it there on first use.
RUN install -d -o bun -g bun /data && install -d -m 1777 /tmp/.X11-unix
VOLUME /data
WORKDIR /data
USER bun

# Without a UTF-8 locale, unzip writes `ø` in file names as `#U00f8`.
ENV LANG=C.UTF-8 \
	DISPLAY=:99 \
	XDG_SESSION_TYPE=x11 \
	DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/dbus.sock \
	CLOAKBROWSER_CACHE_DIR=/data/.cloakbrowser \
	BROWSER_VIEW_URL="http://{host}:6080/vnc.html?autoconnect=true&resize=scale"

EXPOSE 3000 4321 6080
ENTRYPOINT ["tini", "--", "/app/docker/entrypoint.sh"]
