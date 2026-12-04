#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="${ROOT_DIR}/dist"
UUID="topbar-lyrics@local"
BUNDLE_PATH="${DIST_DIR}/${UUID}.shell-extension.zip"

mkdir -p "${DIST_DIR}"

glib-compile-schemas "${ROOT_DIR}/schemas"

gnome-extensions pack "${ROOT_DIR}" \
    --force \
    --out-dir="${DIST_DIR}" \
    --extra-source="${ROOT_DIR}/src" \
    --schema="${ROOT_DIR}/schemas/org.gnome.shell.extensions.topbar-lyrics.gschema.xml"

echo "Built bundle: ${BUNDLE_PATH}"
if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${BUNDLE_PATH}"
fi

if [[ "${1:-}" == "--pack-only" ]]; then
    exit 0
fi

gnome-extensions install --force "${BUNDLE_PATH}"
echo "Installed ${UUID}."
echo "Enable with: gnome-extensions enable ${UUID}"
echo "Note: On Wayland, log out and log back in (or test with: dbus-run-session -- gnome-shell --devkit) before enabling a newly installed extension."
