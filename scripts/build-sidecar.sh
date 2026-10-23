#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

python_bin="${PYTHON:-python3}"
venv="$PWD/.tools/sidecar-python"
if ! test -x "$venv/bin/python"; then
    "$python_bin" -m venv "$venv"
fi
"$venv/bin/python" -m pip install --disable-pip-version-check -r packaging/requirements-build.txt

export CARGO_HOME="$PWD/.tools/cargo"
export RUSTUP_HOME="$PWD/.tools/rustup"
export PATH="$CARGO_HOME/bin:$PATH"
target="$(rustc -vV | sed -n 's/^host: //p')"
test -n "$target"

rm -rf .tools/sidecar-dist .tools/sidecar-build .tools/sidecar-spec
"$venv/bin/pyinstaller" \
    --clean --noconfirm --onefile \
    --name yard-adapter \
    --paths scripts \
    --distpath .tools/sidecar-dist \
    --workpath .tools/sidecar-build \
    --specpath .tools/sidecar-spec \
    scripts/yard.py

mkdir -p src-tauri/binaries
suffix=""
case "$target" in *windows*) suffix=".exe";; esac
cp ".tools/sidecar-dist/yard-adapter$suffix" "src-tauri/binaries/yard-adapter-$target$suffix"
chmod +x "src-tauri/binaries/yard-adapter-$target$suffix"
printf '%s\n' "Built Yard adapter for $target"
