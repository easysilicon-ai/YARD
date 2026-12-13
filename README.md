<div align="center">

<img src="integration/yard-icon.svg" alt="Yard Logo" width="68" height="68" />

# YARD

**Yi’s Anywhere RTL Debugger**

*Index once. Debug anywhere.*

**Offline HDL Debug Workbench — Verilator Elaborated Semantics × Surfer Waveforms**

[![Version](https://img.shields.io/badge/version-0.2.0-235b62?style=flat-square)](package.json)
[![License](https://img.shields.io/badge/license-EUPL--1.2-2ea043?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20Web-1f6feb?style=flat-square)](#platform--dependencies)
[![Waveforms](https://img.shields.io/badge/waveforms-FST%20%7C%20VCD%20%7C%20GHW-7c3aed?style=flat-square)](#waveform-support)
[![Verilator](https://img.shields.io/badge/Verilator-5.050%2B%20%7C%20YAS-0e8a16?style=flat-square)](#building-the-design-index)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6?style=flat-square&logo=typescript&logoColor=white)](src/main.ts)
[![Tauri](https://img.shields.io/badge/Tauri-v2-24c8db?style=flat-square&logo=tauri&logoColor=black)](src-tauri/tauri.conf.json)
[![Python](https://img.shields.io/badge/Python-3.10%2B%20stdlib-3776ab?style=flat-square&logo=python&logoColor=white)](scripts/yard.py)
[![Milestones](https://img.shields.io/badge/MVP-M0--M4%20Complete-2ea043?style=flat-square)](docs/IMPLEMENTATION_STATUS.md)

**English** · [简体中文](README.zh-CN.md)

</div>

---

**Yard** is a fast, Verdi-inspired offline SystemVerilog / Verilog debug workbench combining **Verilator's elaborated AST**, **Monaco Editor**, and **Surfer WASM** into a unified, dense, keyboard-driven UI. It indexes elaborated instance hierarchies, read-only source snapshots, static driver/load graphs, and waveform bindings into a portable SQLite database (`design.sqlite`) — allowing build-time elaboration and debug-time viewing to run completely decoupled.

<p align="center">
  <img src="docs/screenshots/demo.png" alt="Yard HDL Debug Workbench — Hierarchy, Source, and FST Waveform" width="100%" />
</p>

## Highlights

- **Elaborated Semantic Hierarchy** — Real elaborated instances (including parameterized modules, `generate` blocks, and instance arrays) separated cleanly from dumped waveform scopes, with server-side pagination for SoC-scale designs.
- **Verdi-Style Source ↔ Waveform Navigation** — Click a signal in source to highlight all semantic references in the active instance and focus it in Surfer; **double-click a signal in source or on a waveform edge** to jump directly to its first static driver (`Driver 1/N`) with edge-snapped cursor alignment.
- **Cross-Port Static Tracing** — Transparently trace `Driver` / `Loads` across module port boundaries, step up parent connections (`Alt+U`), inspect control dependencies (`if`/`case`/clock/reset), and jump between static function/task calls and definitions.
- **Decoupled Offline Viewing (No Verilator Required at Debug Time)** — Build `design.sqlite` once on your simulation or CI server (with official Verilator ≥ 5.050 or YASimulator / YAS), then open the standalone `.sqlite` + `.fst`/`.vcd` directly on any machine with zero simulator dependency.
- **Zero-Install Remote Debugging (No X11 / No VNC)** — `design.sqlite`, source snapshots, and waveforms only need to exist on the server. Engineers can debug from **any laptop or OS** (macOS / Windows / Linux) in a local browser over SSH port forwarding — zero local files, zero local simulator/toolchain install, and smooth native browser rendering instead of laggy X11/VNC forwarding.
- **Web + Native Desktop** — Run as a lightweight Server + Browser workbench or package as a standalone Tauri v2 desktop app (macOS `.app`/`.dmg`, Linux `.deb`/AppImage).
- **Verifiable & Reproducible** — Stores source snapshots inside SQLite, verifies Yard-generated FST provenance via build/wave hashes (`.fst.yard.json`), and saves exact arbitrary-precision cursor/session state.

## Architecture

```mermaid
flowchart LR
  subgraph Build["Build Side (Simulation / CI Host)"]
    RTL["SystemVerilog / Filelists"] --> VER["Verilator 5.050+ / YAS<br/>--json-only --debug-exit-elab"]
    VER --> PY["scripts/yard.py"]
    PY --> DB[("design.sqlite<br/>Hierarchy · Symbols · Trace · Snapshots")]
    VER -. "--simulate" .-> WAVE["wave.fst / wave.vcd"]
  end

  subgraph Debug["Debug Side — Server + Any Browser (No Verilator · No X11/VNC)"]
    DB --> SRV["Yard Server / Tauri IPC<br/>(SQLite + Waveform Files Stay on Server)"]
    WAVE --> SRV
    SRV <-->|"HTTP / SSH Tunnel<br/>(On-Demand RPC + Wave)"| UI["Any Browser Anywhere (Zero Local Files)<br/>Monaco Source + Hierarchy + Surfer WASM"]
  end
```

## Quick Start

### 1. Install & Build from a Clean Checkout

```sh
npm ci
./scripts/build-surfer.sh   # Installs pinned Rust/wasm-bindgen into .tools/ and builds public/surfer/
npm run demo                # Builds index + runs demo FST simulation
npm run dev                 # Starts local web workbench on http://127.0.0.1:1420
```

Open **http://127.0.0.1:1420**, click **Open / Index** (`examples/demo/yard.json`), expand `tb`, select `u0` or `u1`, click `count`, and click **+Wave**. In Surfer, click a signal name to focus its row while keeping your place in the source. Double-click a bus name to expand or collapse its bits. Double-click the waveform itself to jump to its driver.

### 2. Remote Server Debugging (Zero Local Files · No X11/VNC)

All design data (`design.sqlite`, `bindings.sqlite`, and `.fst`/`.vcd` waveforms) stays on your Linux EDA server — your local laptop needs **no RTL checkout, no database copy, no Verilator, and no X11/VNC server**:

```sh
# On the Linux EDA server (where design.sqlite & waveforms live):
npm run dev

# On any local laptop (macOS / Windows / Linux):
ssh -L 1420:127.0.0.1:1420 user@eda-host
```

Then open **http://127.0.0.1:1420** in your local Chrome, Edge, Firefox, or Safari. Because the server binds `127.0.0.1` by default, all RPC and waveform traffic stays encrypted inside SSH with zero exposed ports.

### 3. Offline / Verilator-Free Viewing

Once `design.sqlite` has been generated, you do **not** need Verilator, `yard.json`, or even the original RTL files to inspect the design and waveforms:

- Enter the path to `design.sqlite` (e.g. `examples/demo/.yard/design.sqlite`) directly in the top bar and click **Open / Index**.
- Or open an existing `yard.json` on a machine without Verilator — Yard automatically falls back to read-only offline mode using the existing `design.sqlite` and disables rebuild/simulation controls.
- Sibling `.fst` / `.vcd` / `.ghw` waveforms are auto-discovered, or any local waveform path can be loaded from the waveform bar.

### 4. Native Desktop App (Tauri v2)

```sh
# Desktop development mode
./scripts/desktop.sh dev

# Build standalone release bundle (includes PyInstaller sidecar)
./scripts/package.sh

# Launch directly from CLI with a manifest or standalone index
yard-desktop "$PWD/examples/demo/yard.json"
yard-desktop "$PWD/examples/demo/.yard/design.sqlite"
```

See [packaging/README.md](packaging/README.md) for Ubuntu/macOS desktop system dependencies and release packaging details.

## Platform & Dependencies

| Mode | Linux | macOS | Windows |
| --- | --- | --- | --- |
| **Browser Client** (connecting to local or remote server) | Chrome / Firefox | Safari / Chrome / Firefox | Chrome / Edge / Firefox |
| **Server + Web (Offline `.sqlite` viewer)** | Node 22+, Python 3.10+ (stdlib) | Node 22+, Python 3.10+ (stdlib) | WSL2 (same as Linux) |
| **Building Index (`design.sqlite`)** | + Verilator ≥ 5.050 (or YAS) | + Verilator ≥ 5.050 (or YAS) | WSL2 + Verilator ≥ 5.050 |
| **Built-in FST Simulation (`--simulate`)** | + `g++`/`clang++`, `make`, `liblz4-dev`, `zlib1g-dev` | + Xcode CLT, `lz4`, `zlib` | WSL2 |
| **Tauri Native Desktop Build** | + `libwebkit2gtk-4.1-dev`, `libappindicator3-dev`, `librsvg2-dev`, `patchelf`, `pkg-config` | + Xcode CLT | Not yet packaged |

> `public/surfer/` is a platform-independent WASM bundle — end users running a pre-built release do not need Rust installed.

## Building the Design Index

`design.sqlite` can be generated standalone in CI or on a simulation machine without Node or any GUI:

```sh
python3 scripts/yard.py build examples/demo/yard.json             # Build/reuse design.sqlite
python3 scripts/yard.py build examples/demo/yard.json --force     # Force rebuild
python3 scripts/yard.py build examples/demo/yard.json --simulate  # Index + compile & simulate FST
python3 scripts/yard.py info  examples/demo/yard.json             # Query index metadata
```

**Verilator compatibility**: Yard uses upstream Verilator flags (`--json-only --debug-exit-elab --no-json-edit-nums --no-json-ids` and `-E`). Any recent official Verilator (≥ 5.050, containing upstream commit `bd87dfc57`) works out of the box; **YASimulator (YAS)** is only needed if your RTL/testbench relies on YAS-specific SystemVerilog/UVM extensions.

## Project Manifest (`yard.json`)

Minimal example ([examples/demo/yard.json](examples/demo/yard.json)):

```json
{
  "schema": 1,
  "name": "Counter lanes · Bidirectional navigation demo",
  "root": ".",
  "verilator": "../../../verilator/bin/verilator",
  "top": "tb",
  "filelists": ["files.f"],
  "sources": [],
  "include_dirs": [],
  "defines": [],
  "parameters": {},
  "flags": ["--timing", "-Wno-fatal"],
  "waveform": ".yard/run/wave.fst"
}
```

- `verilator`: Optional path to Verilator; if missing on the current machine, Yard falls back to `YARD_VERILATOR`, `VERILATOR_BIN`, sibling `YASimulator/bin/verilator` (`yas/bin/verilator`), or `PATH` (and falls back to offline read-only mode if `design.sqlite` already exists).
- `flags`: Language, timing, and trace options only; output modes and `--Mdir` are managed by Yard. Arguments are passed as exec arrays (never shell-interpolated).
- `cache`: Optional cache directory (defaults to `.yard` beside the manifest).
- `simulation.harness` / `simulation.args`: Optional custom C++ harness; otherwise uses Verilator `--binary`.

## Waveform Support

| Format | Loading & Display | Signal Binding & Bidirectional Nav | Built-in `--simulate` Output |
| --- | :---: | :---: | :---: |
| **FST** | Supported (recommended) | Full (verified provenance for Yard runs) | Default (`--trace-fst`) |
| **VCD** | Supported | Full (marked `unverified` for external dumps) | External simulator dump |
| **GHW** | Supported | Full | External simulator dump |

> In browser WASM mode, waveform files are loaded into WASM memory; **FST** is strongly recommended over text VCD for large dumps. Server-side streaming via `surver` has been benchmarked (see [scripts/benchmark.mjs](scripts/benchmark.mjs)) and is planned for future UI integration.

## Navigation, Static Tracing & Shortcuts

<p align="center">
  <img src="docs/screenshots/trace.png" alt="Yard Static Driver/Load Trace View" width="100%" />
</p>

- **Source Selection & Hover**: Single-click highlights all semantic references in the active instance and syncs focus to Surfer; hover displays direction, data type, width, full hierarchical path, declaration line, and waveform binding state.
- **Double-Click to Driver**: Double-clicking a signal in source or on a waveform edge jumps to its first static driver (ranking real assignments ahead of declaration initializers like `logic clk = 0;`) and snaps the cursor to the nearest transition edge.
- **Inline waveform values** — Set the waveform cursor, then press `X` in the source editor to toggle values below each signal. Hover a value for its full text, instance path and tick. Word wrap pauses while values are on.
  - Select a generate instance in the hierarchy or focus a waveform row to inspect a specific array element. Dynamic indices use the address sampled at the same tick. Missing samples, unknown indices and ambiguous bindings stay blank.
  - `≈` marks a first-iteration preview for a procedural loop. FST and VCD record the signal at the cursor time and generally cannot recover individual loop iterations.
- **Array Loads**: Select `arr` or `arr[i]` to see loads across the array. Select a fixed unpacked element such as `arr[2]` to see only reads that can touch it, including whole-array reads and possible dynamic accesses.
- **Design-Wide & Instance Search**: Switch the sidebar search bar to **Signal** mode for wildcard (`cnt*`, `*.data?`) or scoped (`tb.u0.cou*`) searches across the entire elaborated design; filter instance signals by pattern or ports-only and batch-add matched signals to waveforms.
- **Shortcuts** (in source editor):
  - `Alt+D` — Jump to Driver · `Alt+L` — Jump to Loads · `Alt+W` — Add to Waveform
  - `Alt+U` — Jump to Parent Connection / Instantiation · `Alt+←` / `Alt+→` — Navigation History · `Ctrl/Cmd+F` — Find

> Static tracing reports structural candidates including `if`/`case`/clock/reset controls and slice/concat expressions; dynamic per-edge causality, full UVM object graphs, and per-bit slicing are outside the current MVP scope.

## Performance at Scale

Measured with [scripts/benchmark-m4.py](scripts/benchmark-m4.py) and [scripts/benchmark-ui.mjs](scripts/benchmark-ui.mjs):

| Design Scale | First Index | Cached Open | Hierarchy / Signal Page | Signal Search | Static Trace | Peak RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **4,096 leaves** (8,193 inst · 45,062 sig) | **2.9 s** | < 100 ms | 0.2 – 13 ms (P95) | < 15 ms | < 15 ms | — |
| **8× stress** (65,537 inst · 360,454 sig · 720,899 edges) | **25 s** | **122 ms** | **< 3 ms** | **5 – 100 ms** | **~52 ms** | **0.88 GiB** |

## Verification & Testing

```sh
npm test                          # Python adapter & trace unit tests
npm run build                     # TypeScript typecheck + Vite production bundle
NO_PROXY=127.0.0.1,localhost npm run test:e2e   # Playwright E2E with real Verilator FST + Surfer WASM
npm run benchmark:m4              # M4 capacity, backend latency & UI frame-budget benchmark
```

Included example configurations:

| Manifest | Design | Purpose |
| --- | --- | --- |
| `examples/demo/yard.json` | Parameterized counter lanes | Minimal FST & bidirectional navigation demo |
| `examples/trace/yard.json` | Cross-port pipeline + function/task | Static driver/load closure & call navigation |
| `examples/complex_soc/yard.json` | Mini SoC (APB, dual FIFO, FSM, generate) | Complex hierarchy, trace, and FST integration |
| `examples/spi/yard.json` | PULPino APB SPI Master | Real RTL & 50k APB transaction FST workload |
| `examples/uvm/yard.json` | UVM Pipe (`data0_test`) | UVM class/interface indexing + RTL waveform |
| `examples/axi/yard.json` | AXI-Lite control wrapper | Real RTL indexing with external VCD waveform |

## Repository Structure

```text
YARD/
├── src/                  # TypeScript UI, Monaco integration, navigation & Surfer bridge
├── src-tauri/            # Rust Tauri v2 desktop host, async jobs & asset protocol
├── scripts/
│   ├── yard.py           # Pure-stdlib Verilator AST indexer & SQLite RPC service
│   ├── trace_index.py    # Instantiated static driver/load graph & budgeted queries
│   ├── dev.mjs           # Local Vite + HTTP RPC / waveform dev server
│   └── build-surfer.sh   # Pinned Surfer WASM build script
├── integration/          # Pinned Surfer lockfile & iframe host wrapper
├── patches/              # Minimal Yard integration patch against pinned Surfer commit
├── examples/             # Self-contained and real-world HDL example manifests
├── tests/                # Python elaboration/trace tests & Playwright browser E2E suite
└── docs/                 # Status reports, benchmarks, and UI screenshots
```

See [DEVELOPMENT_PLAN.md](DEVELOPMENT_PLAN.md) and [docs/IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md) for roadmap and milestone verification records.

## License

YARD is licensed under the [European Union Public Licence v1.2](LICENSE). See [NOTICE](NOTICE) for attribution and source locations.

- **Surfer** (`vendor/surfer`, `public/surfer/`) is licensed under **EUPL-1.2** (license retained with WASM assets).
- **Monaco Editor**, **Tauri**, and other dependencies retain their respective upstream licenses.
