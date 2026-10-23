#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

./scripts/build-surfer.sh
./scripts/build-sidecar.sh
npm run build

case "$(uname -s)" in
    Darwin) bundles="app,dmg" ;;
    Linux) bundles="deb,appimage" ;;
    *) echo "Packaging is supported on macOS and Linux" >&2; exit 2 ;;
esac
./scripts/desktop.sh build --bundles "$bundles" "$@"
