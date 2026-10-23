#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
export CARGO_HOME="$PWD/.tools/cargo"
export RUSTUP_HOME="$PWD/.tools/rustup"
export PATH="$CARGO_HOME/bin:$PATH"
if ! test -x "$CARGO_HOME/bin/cargo"; then
    mkdir -p .tools
    curl --fail --location https://sh.rustup.rs --output .tools/rustup-init.sh
    sh .tools/rustup-init.sh -y --no-modify-path --profile minimal --default-toolchain 1.98.1
fi
rustup target add wasm32-unknown-unknown
if ! test -d vendor/surfer/.git; then
    git clone https://gitlab.com/surfer-project/surfer.git vendor/surfer
    git -C vendor/surfer checkout db1ca915a989860f11c440b0a932b1f5fbce71b2
fi
python3 - <<'PY'
import json,subprocess,hashlib,pathlib
lock=json.load(open('integration/surfer.lock.json'))
actual=subprocess.check_output(['git','-C','vendor/surfer','rev-parse','HEAD'],text=True).strip()
assert actual==lock['commit'], 'Surfer revision differs from lock file'
patch=pathlib.Path(lock['patch']);assert hashlib.sha256(patch.read_bytes()).hexdigest()==lock['patchSha256']
reverse=subprocess.run(['git','-C','vendor/surfer','apply','--reverse','--check',str(patch.resolve())],capture_output=True)
if reverse.returncode:
    subprocess.run(['git','-C','vendor/surfer','apply','--check',str(patch.resolve())],check=True)
    subprocess.run(['git','-C','vendor/surfer','apply',str(patch.resolve())],check=True)
rust=subprocess.check_output(['rustc','--version'],text=True).split()[1]
assert rust==lock['rust'], f"Expected Rust {lock['rust']}, found {rust}"
PY
if ! command -v wasm-bindgen >/dev/null 2>&1 && ! test -x .tools/bin/wasm-bindgen; then
    cargo install wasm-bindgen-cli --version 0.2.126 --locked
fi
cargo build --manifest-path vendor/surfer/Cargo.toml --locked -p libsurfer --target wasm32-unknown-unknown --release --no-default-features -j 4
mkdir -p public/surfer
if test -x .tools/bin/wasm-bindgen; then bindgen="$PWD/.tools/bin/wasm-bindgen"; else bindgen=wasm-bindgen; fi
"$bindgen" vendor/surfer/target/wasm32-unknown-unknown/release/libsurfer.wasm --target web --out-dir public/surfer --out-name surfer
cp integration/surfer-host.html public/surfer/index.html
cp integration/surfer-host.js public/surfer/host.js
cp vendor/surfer/LICENSE-EUPL-1.2.txt public/surfer/LICENSE.txt
