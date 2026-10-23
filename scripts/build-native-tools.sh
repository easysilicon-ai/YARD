#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
export CARGO_HOME="$PWD/.tools/cargo"
export RUSTUP_HOME="$PWD/.tools/rustup"
export PATH="$CARGO_HOME/bin:$PATH"
cargo build --manifest-path vendor/surfer/Cargo.toml --locked -p surver --release --no-default-features -j 4
cargo build --manifest-path tools/wave-metrics/Cargo.toml --locked --release -j 4
