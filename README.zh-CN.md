<div align="center">

<img src="integration/yard-icon.svg" alt="Yard Logo" width="68" height="68" />

# YARD

**Yi’s Anywhere RTL Debugger**

*Index once. Debug anywhere.* · 一次建索引，随处调试。

**离线 HDL 调试工作台 — Verilator 语义展开 × Surfer 波形联动**

[![Version](https://img.shields.io/badge/version-0.2.0-235b62?style=flat-square)](package.json)
[![License](https://img.shields.io/badge/license-EUPL--1.2-2ea043?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20Web-1f6feb?style=flat-square)](#平台与依赖矩阵)
[![Waveforms](https://img.shields.io/badge/waveforms-FST%20%7C%20VCD%20%7C%20GHW-7c3aed?style=flat-square)](#波形格式支持)
[![Verilator](https://img.shields.io/badge/Verilator-5.050%2B%20%7C%20YAS-0e8a16?style=flat-square)](#生成设计索引designsqlite)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6?style=flat-square&logo=typescript&logoColor=white)](src/main.ts)
[![Tauri](https://img.shields.io/badge/Tauri-v2-24c8db?style=flat-square&logo=tauri&logoColor=black)](src-tauri/tauri.conf.json)
[![Python](https://img.shields.io/badge/Python-3.10%2B%20标准库-3776ab?style=flat-square&logo=python&logoColor=white)](scripts/yard.py)
[![Milestones](https://img.shields.io/badge/MVP-M0--M4%20已完成-2ea043?style=flat-square)](docs/IMPLEMENTATION_STATUS.md)

[English](README.md) · **简体中文**

</div>

---

**Yard** 是一款对标 Verdi 交互体验的离线 SystemVerilog / Verilog 调试工作台，融合 **Verilator Elaborated AST**、**Monaco 源码编辑器** 与 **Surfer WASM 波形引擎**。它把展开后的实例层级、只读源码快照、静态 Driver/Load 依赖图和波形映射写入便携的 SQLite 数据库（`design.sqlite`），实现**索引构建与日常调试彻底解耦**。

<p align="center">
  <img src="docs/screenshots/demo.png" alt="Yard HDL 调试工作台 — 层级、源码与 FST 波形联动" width="100%" />
</p>

## 核心特性

- **真实 Elaborated 语义层级** — 严格区分展开后的设计实例（含参数化模块、`generate` 块、实例数组）与波形 dump scopes，支持 SoC 规模的服务端分页浏览。
- **Verdi 风格源码 ↔ 波形双向导航** — 单击源码信号自动按当前实例语义高亮全部引用并聚焦 Surfer 对应波形行；**在源码中双击信号，或在波形跳变沿双击信号行**，直接跳转到第一个静态 Driver（`Driver 1/N`）并自动吸附游标到最近边沿。
- **跨端口静态追踪** — `Driver` / `Loads` 自动穿透连续模块端口边界，支持 `↑上层`（`Alt+U`）回溯父实例连接或例化点、保留 `if`/`case`/时钟/复位控制依赖，并支持函数/task 调用与定义往返跳转。
- **离线免 Verilator 查看（构建与调试解耦）** — 在仿真机或 CI 上使用官方 Verilator（≥ 5.050）或 YASimulator（简称 YAS）生成一次 `design.sqlite`，之后可在**没有 Verilator 甚至没有原始 RTL 文件**的任意机器上直接打开 `.sqlite` + `.fst`/`.vcd` 完整调试。
- **零安装远端调试（告别 X11 / VNC 卡顿）** — `design.sqlite`、源码快照与波形文件全部留在服务器端即可；工程师在**任意电脑和系统**（Windows / macOS / Linux）上通过 SSH 端口转发即可用本地浏览器直接打开完整工作台，本地零文件拷贝、零工具链安装、原生浏览器流畅渲染。
- **Web + 原生桌面双形态** — 既可作为轻量 Server + 浏览器工作台运行，也可打包为 Tauri v2 独立桌面应用（macOS `.app`/`.dmg`、Linux `.deb`/AppImage）。
- **可验证与可复现** — SQLite 内嵌构建时源码快照，Yard 仿真生成的 FST 通过 `.fst.yard.json` 校验构建身份与波形哈希，会话完整保存任意精度整数游标与视口状态。

## 架构概览

```mermaid
flowchart LR
  subgraph Build["构建侧（仿真机 / CI）"]
    RTL["SystemVerilog / Filelists"] --> VER["Verilator 5.050+ / YAS<br/>--json-only --debug-exit-elab"]
    VER --> PY["scripts/yard.py"]
    PY --> DB[("design.sqlite<br/>层级 · 符号 · 静态追踪 · 源码快照")]
    VER -. "--simulate" .-> WAVE["wave.fst / wave.vcd"]
  end

  subgraph Debug["调试侧 — Server + 任意浏览器（无需 Verilator · 无需 X11/VNC）"]
    DB --> SRV["Yard Server / Tauri IPC<br/>（SQLite 与波形文件全留服务端）"]
    WAVE --> SRV
    SRV <-->|"HTTP / SSH 隧道<br/>（按需 RPC + 波形）"| UI["任意设备浏览器（本地零文件）<br/>Monaco 源码 + 层级树 + Surfer WASM"]
  end
```

## 快速开始

### 1. 从干净代码库安装并启动

```sh
npm ci
./scripts/build-surfer.sh   # 自动在 .tools/ 安装锁定版 Rust/wasm-bindgen 并构建 public/surfer/
npm run demo                # 构建示例索引并运行仿真生成 FST 波形
npm run dev                 # 启动本地 Web 工作台：http://127.0.0.1:1420
```

浏览器打开 **http://127.0.0.1:1420**，点击「打开/索引」（默认 `examples/demo/yard.json`），展开 `tb`，选择 `u0` 或 `u1`，选中 `count` 后点击「＋波形」。在 Surfer 左侧单击信号名可选中该行，源码区保持原位。双击总线名可展开或折叠各位，双击右侧波形可跳到对应的 Driver。

### 2. 远端服务器调试（本地零文件 · 无需 X11/VNC）

`design.sqlite`、`bindings.sqlite` 和 `.fst`/`.vcd` 波形文件**只需存在远端 Linux 服务器上**——本地电脑无需拷贝代码或波形、无需装 Verilator/Python/Node，也不用开 X11 或 VNC：

```sh
# 在存放 design.sqlite 和波形的 Linux 服务器上启动：
npm run dev

# 在任意本地电脑（Windows / macOS / Linux）建立 SSH 隧道：
ssh -L 1420:127.0.0.1:1420 user@eda-host
```

随后直接用本地 Chrome / Edge / Firefox / Safari 打开 **http://127.0.0.1:1420** 即可流畅调试。Server 默认仅监听 `127.0.0.1`，所有查询与波形传输均走 SSH 加密隧道，不对外暴露端口。

### 3. 离线免 Verilator 查看

已有 `design.sqlite` 后，查看和调试不再依赖 Verilator、`yard.json` 或原始 RTL 目录：

- 在顶栏直接输入 `design.sqlite` 路径（例如 `examples/demo/.yard/design.sqlite`）并点击「打开/索引」；
- 或在无 Verilator 的机器上直接打开 `yard.json`，Yard 会自动降级复用已有 `design.sqlite` 进入只读离线模式，并自动禁用「重新索引 / 编译仿真」按钮；
- 同目录或 `run/` 下的 `.fst` / `.vcd` / `.ghw` 波形会自动发现，也可在波形栏手动填写任意本地波形路径加载。

### 4. 原生桌面版（Tauri v2）

```sh
# 桌面开发模式
./scripts/desktop.sh dev

# 构建独立发布包（自带 PyInstaller sidecar，不要求用户安装 Python）
./scripts/package.sh

# 命令行直接打开项目配置或离线索引文件
yard-desktop "$PWD/examples/demo/yard.json"
yard-desktop "$PWD/examples/demo/.yard/design.sqlite"
```

Linux/macOS 桌面打包系统依赖见 [packaging/README.md](packaging/README.md)。

## 平台与依赖矩阵

| 使用模式 | Linux | macOS | Windows |
| --- | --- | --- | --- |
| **浏览器端**（连接本地或远端 Server） | Chrome / Firefox | Safari / Chrome / Firefox | Chrome / Edge / Firefox |
| **Server + Web（离线查看 `.sqlite`）** | Node 22+、Python 3.10+（纯标准库） | Node 22+、Python 3.10+（纯标准库） | WSL2（同 Linux） |
| **构建设计索引（`design.sqlite`）** | + Verilator ≥ 5.050（或 YAS） | + Verilator ≥ 5.050（或 YAS） | WSL2 + Verilator ≥ 5.050 |
| **内置 FST 仿真（`--simulate`）** | + `g++`/`clang++`、`make`、`liblz4-dev`、`zlib1g-dev` | + Xcode CLT、`lz4`、`zlib` | WSL2 |
| **编译 Tauri 原生桌面版** | + `libwebkit2gtk-4.1-dev`、`libappindicator3-dev`、`librsvg2-dev`、`patchelf`、`pkg-config` | + Xcode CLT | 暂未打包 |

> `public/surfer/` 是跨平台的静态 WASM 产物，使用预构建分发包的用户无需安装 Rust。

## 生成设计索引（`design.sqlite`）

可在 CI 或仿真机上脱离 Node/GUI 独立执行 CLI：

```sh
python3 scripts/yard.py build examples/demo/yard.json             # 生成/复用 design.sqlite
python3 scripts/yard.py build examples/demo/yard.json --force     # 强制重新索引
python3 scripts/yard.py build examples/demo/yard.json --simulate  # 索引 + 编译仿真生成 FST
python3 scripts/yard.py info  examples/demo/yard.json             # 查看索引元信息
```

**官方 Verilator 与 YASimulator (YAS) 兼容性**：索引流程全部使用上游官方 Verilator 参数（`--json-only --debug-exit-elab --no-json-edit-nums --no-json-ids` 与 `-E`）。**官方 Verilator ≥ 5.050**（含上游 commit `bd87dfc57`）即可直接生成 `design.sqlite`；仅当设计本身使用了 **YASimulator (YAS)** 扩展的 SV/UVM 特性时才需要用 YAS 生成，两者产出的 `design.sqlite` 格式完全一致。

## 项目配置（`yard.json`）

最小示例（[examples/demo/yard.json](examples/demo/yard.json)）：

```json
{
  "schema": 1,
  "name": "Counter lanes · 双向导航示例",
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

- `verilator`：Verilator 路径（相对工程根目录或绝对路径）；若本机路径不存在，自动依次回退到 `YARD_VERILATOR`、`VERILATOR_BIN`、同级 `YASimulator/bin/verilator`（`yas/bin/verilator`）和 `PATH`（若仍不存在但已有 `design.sqlite`，自动降级为离线只读打开）。
- `flags`：只填语言、时序和 trace 选项，输出模式与 `--Mdir` 由 Yard 统一管理；命令通过参数数组执行，不拼入 shell。
- `cache`：可选缓存目录，默认位于 manifest 旁的 `.yard`。
- `simulation.harness` / `simulation.args`：可选自定义 C++ harness；未指定时使用 Verilator `--binary`。

## 波形格式支持

| 格式 | 加载与渲染 | 信号绑定与源码双向联动 | 内置 `--simulate` 输出 |
| --- | :---: | :---: | :---: |
| **FST** | 支持（推荐） | 完整支持（Yard 仿真带构建身份校验） | 默认输出（`--trace-fst`） |
| **VCD** | 支持 | 完整支持（外部波形标为 `unverified`） | 外部仿真器生成 |
| **GHW** | 支持 | 完整支持 | 外部仿真器生成 |

> 浏览器 WASM 模式会将波形文件加载进浏览器 WASM 内存；大波形强烈建议使用 **FST**（体积远小于纯文本 VCD）。仓库内已实现并压测了 `surver` 服务端流式波形原型（见 [scripts/benchmark.mjs](scripts/benchmark.mjs)），后续可直接接入前端支持超大型波形。

## 导航、静态追踪与快捷键

<p align="center">
  <img src="docs/screenshots/trace.png" alt="Yard 静态 Driver/Load 追踪面板" width="100%" />
</p>

- **选中高亮与悬停提示**：源码单击选中信号按语义身份高亮当前文件全部引用并联动聚焦 Surfer 波形行；悬停显示方向、类型、位宽、完整层级路径、声明行与波形绑定状态。
- **双击直达 Driver**：在源码中双击信号或在波形跳变沿双击信号行，直接跳到第一个静态 Driver（`logic clk = 0;` 等声明初始化排在真实赋值之后），同时吸附游标到最近跳变沿；`↑` / `↓` 遍历其余候选。
- **源码游标值** — 在波形区设置游标，再在源码区按 `X`，即可在信号名下方显示或隐藏当前值。悬停查看完整数值、实例路径和 tick。显示期间会暂停源码自动换行。
  - 在层级树选择 generate 实例，或在波形区选中具体数组元素，可以切换查看的下标。动态下标取同一时刻的地址值。遇到缺少采样、下标未知或映射有歧义时，对应位置留空。
  - `≈` 表示过程循环的首轮预览。FST 和 VCD 记录游标时刻的信号值，通常无法还原循环每次迭代的中间值。
- **数组 Loads**：选中 `arr` 或 `arr[i]` 查看整个数组的使用位置。选中固定下标 `arr[2]` 时，只查看可能读到该元素的位置，包括整数组读取和可能命中的动态访问。
- **全设计搜索与批量加波形**：左上角切至「信号」支持通配符（`cnt*`、`*.data?`）与层级片段（`tb.u0.cou*`）全设计检索；实例信号支持过滤、`端口` 筛选及 `→波形` 批量加入。
- **快捷键**（源码区）：
  - `Alt+D` Driver · `Alt+L` Loads · `Alt+W` 加入波形
  - `Alt+U` 上层连接 / 例化点 · `Alt+←` / `Alt+→` 导航历史 · `Ctrl/Cmd+F` 查找

> 静态追踪展示结构候选关系（含 `if`/`case`/时钟/复位控制依赖与切片/拼接表达式）；单次跳变的动态因果推断、完整 UVM 对象图与逐 bit 追踪属于后续范围。

## 大工程性能

基于 [scripts/benchmark-m4.py](scripts/benchmark-m4.py) 与 [scripts/benchmark-ui.mjs](scripts/benchmark-ui.mjs) 实测：

| 设计规模 | 首次索引 | 缓存打开 | 层级 / 信号分页 | 全设计信号搜索 | 静态追踪 | 峰值内存 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **4,096 叶子**（8,193 实例 · 45,062 信号） | **2.9 s** | < 100 ms | 0.2 – 13 ms (P95) | < 15 ms | < 15 ms | — |
| **8 倍规模**（65,537 实例 · 360,454 信号 · 720,899 条边） | **25 s** | **122 ms** | **< 3 ms** | **5 – 100 ms** | **~52 ms** | **0.88 GiB** |

## 验证与测试

```sh
npm test                          # Python 后端与追踪单元测试
npm run build                     # TypeScript 类型检查 + Vite 生产构建
NO_PROXY=127.0.0.1,localhost npm run test:e2e   # 真实 Verilator FST + Surfer WASM 端到端测试
npm run benchmark:m4              # M4 容量、后端延迟与 UI 帧预算基准
```

内置与已接入示例工程：

| 配置文件 | 设计说明 | 用途 |
| --- | --- | --- |
| `examples/demo/yard.json` | 参数化多通道计数器 | 最小 FST 与双向导航演示 |
| `examples/trace/yard.json` | 跨端口流水线 + 函数/task | 静态 Driver/Load 闭包与调用导航 |
| `examples/complex_soc/yard.json` | 迷你 SoC（APB、双 FIFO、FSM、generate） | 复杂层级、追踪与 FST 联动测试 |
| `examples/spi/yard.json` | PULPino APB SPI Master | 真实 RTL 与 5 万次 APB 事务 FST 负载 |
| `examples/uvm/yard.json` | UVM Pipe（`data0_test`） | UVM class/interface 索引与 RTL 波形 |
| `examples/axi/yard.json` | AXI-Lite 控制包装层 | 真实 RTL 索引与外部 VCD 波形 |

## 目录结构

```text
YARD/
├── src/                  # TypeScript 前端、Monaco 集成、导航与 Surfer 桥接
├── src-tauri/            # Rust Tauri v2 桌面宿主、异步任务与本地文件协议
├── scripts/
│   ├── yard.py           # 纯标准库 Verilator AST 索引器与 SQLite RPC 服务
│   ├── trace_index.py    # 实例化静态 Driver/Load 图与有预算查询
│   ├── dev.mjs           # 本地 Vite + HTTP RPC / 波形开发服务器
│   └── build-surfer.sh   # 锁定版 Surfer WASM 构建脚本
├── integration/          # Surfer 版本锁文件与 iframe 宿主脚本
├── patches/              # 针对锁定版 Surfer 的最小化集成补丁
├── examples/             # 自包含及真实 HDL 示例配置
├── tests/                # Python 回归单测与 Playwright 浏览器端到端测试
└── docs/                 # 验收报告、性能基准数据与界面截图
```

完整路线图见 [DEVELOPMENT_PLAN.md](DEVELOPMENT_PLAN.md)，各阶段验收证据见 [docs/IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md)。

## 许可证

YARD 采用 [欧盟公共许可证 1.2（EUPL-1.2）](LICENSE)。著作权声明和源码地址见 [NOTICE](NOTICE)。

- **Surfer**（`vendor/surfer`、`public/surfer/`）采用 **EUPL-1.2** 许可证（许可证文件随 WASM 资产保留）。
- **Monaco Editor**、**Tauri** 等依赖各自保留其上游开源许可证。
