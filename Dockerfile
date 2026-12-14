# 1 Controller -- Homematic IP Connect API Plugin
#
# Build and produce the package: ./build.sh
# Then upload it in HCUweb under Plugins.
#
# Base image from eQ-3 (ARM64), as used in the official examples under
# github.com/homematicip/connect-api. Using a plain node:* image instead makes
# the HCU reject the upload with "Plugin nicht valide" - that cost one failed
# installation. It ships Node 22.15, which is new enough for node:sqlite.

FROM --platform=linux/arm64 ghcr.io/homematicip/alpine-node-simple:0.0.1

WORKDIR /app

# openssl: the HTTPS assistant on /tls creates the user-port certificate (owner-approved new image dependency, 2026-11-25)
RUN apk add --no-cache git samba-client openssl
# name, version and licence of every installed package, shown on the /about page
RUN mkdir -p /app/third_party && apk list -I > /app/third_party/apk-installed.txt

COPY package.json ./
# homematic-tools is a private repo, pulled by npm as a git+https dependency.
# The gh credential helper that makes that work on the host does not exist
# in this isolated build container, so a GitHub token is passed in as a
# BuildKit secret (never written to a file, never in an image layer) and fed
# to git ONLY as env vars scoped to this one RUN - not git config --global,
# which would persist the token (with the embedded credential) into
# ~/.gitconfig and thus into the layer. build.sh supplies the secret.
RUN --mount=type=secret,id=gh_token,required=true \
    GH_TOKEN="$(cat /run/secrets/gh_token)" && \
    GIT_CONFIG_COUNT=1 \
    GIT_CONFIG_KEY_0="url.https://x-access-token:${GH_TOKEN}@github.com/.insteadOf" \
    GIT_CONFIG_VALUE_0="https://github.com/" \
    npm install --omit=dev

# cloudflared for the opt-in Cloudflare tunnel (owner-approved 2026-11-29): ONE pinned release, fetched from the official GitHub release,
# SHA-256 verified at build time (the build fails on a mismatch), never "latest", never auto-updated at run time (--no-autoupdate).
# Apache-2.0 (licence text copied below). It runs unprivileged (uid 65534), only while settings.tunnel.enabled is on. Cloudflare stops
# supporting old versions after about a year: rebuild with a newer pin at least yearly (docs/architecture.md, "Updating cloudflared").
ARG CLOUDFLARED_VERSION=2026.11.2
ARG CLOUDFLARED_SHA256=04a7b7f08bce85d56b26ffe1fdbfbb21a074495a363d16f0783c40e25b5c5281
# downloaded with Node's fetch (verifies the TLS certificate and follows the GitHub redirect; busybox wget may do neither), then SHA-256 checked
RUN node -e 'fetch(process.argv[1]).then((r) => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); }).then((b) => require("fs").writeFileSync("/usr/local/bin/cloudflared", Buffer.from(b)))' \
      "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-arm64" && \
    echo "${CLOUDFLARED_SHA256}  /usr/local/bin/cloudflared" | sha256sum -c - && \
    chmod 0755 /usr/local/bin/cloudflared && \
    /usr/local/bin/cloudflared --version
COPY third_party/cloudflared-LICENSE /usr/share/licenses/cloudflared/LICENSE

COPY index.js ./
COPY lib/ ./lib/
# release notes, project licence and third-party licence texts (/about); LICENSE is written by build.sh before the build
COPY CHANGELOG.md LICENSE ./
COPY third_party/ ./third_party/

RUN mkdir -p /data

ENV NODE_ENV=production

# Set by build.sh (--build-arg), shown on the Version tab. Empty when built
# manually without build.sh -- the Version tab falls back to "unknown" then.
ARG BUILD_DATE=""
ENV BUILD_DATE=${BUILD_DATE}

EXPOSE 8820 8821 9821

# Start convention shared by all HCU plugins: <script> <plugin-id> <hcu-host> <token-file>
ENTRYPOINT ["node", "index.js", "de.lueckel.advanced-controller", "host.containers.internal", "/TOKEN"]

# Fallback label for a build without build.sh. build.sh sets the full metadata
# (including the icon) via --label.
LABEL de.eq3.hmip.plugin.metadata='{"pluginId":"de.lueckel.advanced-controller","issuer":"Enno Lueckel","version":"0.1.0","hcuMinVersion":"1.4.7","scope":"LOCAL","logsEnabled":true}'
