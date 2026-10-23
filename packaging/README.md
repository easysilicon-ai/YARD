# Yard release packaging

Yard releases contain the Python semantic adapter as a PyInstaller sidecar, so
the installed application does not require a system Python. A compatible custom
Verilator executable is still selected by each project manifest.

Run `./scripts/package.sh` on the target operating system. PyInstaller and Tauri
produce platform-specific binaries and are not cross-compilers. macOS produces
an `.app` and `.dmg`; Ubuntu 22.04 produces `.deb` and AppImage artifacts.

Build requirements are Node 22+, Python 3.10+, Rust 1.98.1, C/C++ tools, and the
Tauri v2 system dependencies. On Ubuntu 22.04 install:

```sh
sudo apt-get update
sudo apt-get install -y libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf
```

The GitHub Actions workflow builds both operating systems and uploads unsigned
artifacts. Public macOS releases can enable Tauri's signing and notarization by
providing the standard Apple certificate, signing identity, Apple ID, password,
and team ID secrets to the workflow environment.
