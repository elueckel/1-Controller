#!/usr/bin/env bash
# Builds the installable plugin archive for the HCU.
#   ./build.sh          - build and save the image
#   ./build.sh --check   - additionally run the image locally WITHOUT /TOKEN and
#                          assert both that it stays up and that the web UI answers;
#                          also prints the version of the bundled cloudflared
set -euo pipefail

cd "$(dirname "$0")"

VERSION="$(node -p "require('./package.json').version")"
PLUGIN_ID="de.lueckel.advanced-controller"
IMAGE="advanced-controller"
ADMIN_PORT=8820
USER_PORT=8821
OUTPUT="AdvancedController_${VERSION}.tar.gz"
BUILD_DATE="$(date -u +%Y-%m-%d)"

echo "==> Tests"
npm test

echo "==> Metadaten"
METADATA="$(PLUGIN_ID="${PLUGIN_ID}" node generate-metadata.js)"

echo "==> Lizenzdateien aus legal.js erzeugen"
node -e "
const fs = require('fs');
const { legal } = require('homematic-tools');
fs.writeFileSync('LICENSE', legal.LICENSE_FULL_TEXT + '\n');
"

echo "==> Image bauen (linux/arm64, wie die HCU)"
# --provenance=false is mandatory: without it buildx produces a manifest list
# the HCU rejects on upload.
# GH_TOKEN_FOR_BUILD: homematic-tools is a private git+https dependency: the
# Dockerfile's npm install needs a GitHub token inside the isolated build
# container, which has no gh credential helper of its own. Passed as a
# BuildKit secret (env=, not a file) so it never touches disk and is never
# baked into an image layer - see the Dockerfile's own comment on this.
export GH_TOKEN_FOR_BUILD="$(gh auth token)"
docker buildx build \
  --platform linux/arm64 \
  --provenance=false \
  --secret id=gh_token,env=GH_TOKEN_FOR_BUILD \
  --load \
  --build-arg "BUILD_DATE=${BUILD_DATE}" \
  --label "de.eq3.hmip.plugin.metadata=${METADATA}" \
  -t "${IMAGE}:${VERSION}" .
unset GH_TOKEN_FOR_BUILD

echo "==> Archiv schreiben"
docker save "${IMAGE}:${VERSION}" | gzip > "${OUTPUT}"
ls -lh "${OUTPUT}"

if [[ "${1:-}" == "--check" ]]; then
  echo "==> cloudflared im Image (Version der festen Pin-Version, nur ein Aufruf, kein Tunnel)"
  docker run --rm --platform linux/arm64 --entrypoint /usr/local/bin/cloudflared "${IMAGE}:${VERSION}" --version
  echo "==> Testlauf ohne /TOKEN"
  NAME="advanced-controller-check-$$"
  docker rm -f "${NAME}" >/dev/null 2>&1 || true
  docker run -d --name "${NAME}" --platform linux/arm64 -p "${ADMIN_PORT}:${ADMIN_PORT}" -p "${USER_PORT}:${USER_PORT}" "${IMAGE}:${VERSION}" >/dev/null

  ok=1
  for _ in $(seq 1 20); do
    if curl -fsS "http://127.0.0.1:${ADMIN_PORT}/health" >/dev/null 2>&1 && \
       curl -fsS "http://127.0.0.1:${USER_PORT}/health" >/dev/null 2>&1; then ok=0; break; fi
    sleep 1
  done

  if [[ $ok -ne 0 ]]; then
    echo "FEHLER: /health antwortet nicht auf beiden Ports"; docker logs "${NAME}" || true
    docker rm -f "${NAME}" >/dev/null; exit 1
  fi

  # Without a token the plugin must keep waiting, never exit.
  sleep 5
  if [[ "$(docker inspect -f '{{.State.Running}}' "${NAME}")" != "true" ]]; then
    echo "FEHLER: Container ist ohne /TOKEN beendet worden"; docker logs "${NAME}" || true
    docker rm -f "${NAME}" >/dev/null; exit 1
  fi

  echo "    Admin:       $(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${ADMIN_PORT}/")"
  echo "    User:        $(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${USER_PORT}/")"
  docker logs "${NAME}" 2>&1 | tail -5
  docker rm -f "${NAME}" >/dev/null
  echo "==> Testlauf bestanden: Container laeuft ohne /TOKEN, Weboberflaeche antwortet"
fi

echo "==> Fertig: ${OUTPUT}"
