# Yard

Verilator + Surfer 的离线 HDL 调试工作台。已实现项目索引、展开实例 hierarchy、只读源码、符号引用、FST/VCD 波形与源码双向导航。源码区不显示运行时信号值。

开发计划 M0–M4 已完成：包含静态 driver/load、跨端口追踪、静态函数/task 调用导航、大型 hierarchy 分页、后台进度/取消、诊断和 macOS/Linux 打包链路。完整 UVM 对象、SVA attempt 和动态因果追踪属于 MVP 后续范围。

## 启动

当前工作区已安装依赖并构建 Surfer。运行：

```sh
npm run demo
npm run dev
```

打开 http://127.0.0.1:1420，点击“打开 / 索引”。示例配置为 `examples/demo/yard.json`。展开 `tb`，选择 `u0` 或 `u1`，点击 `count`，点击“加入波形”。在 Surfer 波形区点击另一信号行，会同步实例与源码。

桌面开发模式：

```sh
./scripts/desktop.sh dev
```

本工作区已有 macOS 发布包：`src-tauri/target/release/bundle/macos/Yard.app` 和 `src-tauri/target/release/bundle/dmg/Yard_0.2.0_aarch64.dmg`。应用自带 Python adapter，不要求用户安装 Python；工程 manifest 仍需指向兼容的本地 Verilator。可以从终端传入项目配置的绝对路径：

```sh
src-tauri/target/release/bundle/macos/Yard.app/Contents/MacOS/yard-desktop "$PWD/examples/demo/yard.json"
```

首次从干净 checkout 安装：

```sh
npm ci
./scripts/build-surfer.sh
npm run demo
./scripts/package.sh
```

构建要求 Node 22+、Python 3.10+、本地 Verilator 5.051 兼容 JSON 导出和 C/C++ 工具。Rust 与 WASM 工具由 `build-surfer.sh` 安装到项目 `.tools`。Surfer 的源码版本和桥接补丁锁在 `integration/surfer.lock.json`；npm、Cargo 和 PyInstaller 均固定版本。Linux 系统依赖和 CI 说明见 `packaging/README.md`。

## 项目配置

`examples/demo/yard.json` 是最小样例：

- `schema`: 当前为 1。
- `root`: 相对 manifest 所在目录的工程根目录。
- `verilator`: 相对工程根目录或绝对路径，指定你的仿真器。
- `top`、`sources`、`filelists`、`include_dirs`、`defines`、`parameters`、`flags`: 实际 elaboration 配置。filelist 交给 Verilator 解释。
- `waveform`: 相对工程根目录或绝对路径；支持 FST/VCD/GHW，由 Surfer 读取。
- `cache`: 可选，默认 manifest 旁边的 `.yard`。缓存、编译和仿真输出都在这里。
- `simulation.harness`: 可选 C++ harness，配合 `simulation.args` 使用；否则使用 Verilator 自动 main 与 HDL 中的 dump 语句。

工程配置中的 `flags` 应包含语言、时序和 trace 参数；输出模式与 `--Mdir` 由 Yard 管理。程序通过参数数组执行 Verilator，不把 manifest 拼进 shell。

CLI 可独立用于 CI：

```sh
python3 scripts/yard.py build examples/demo/yard.json
python3 scripts/yard.py build examples/demo/yard.json --force
python3 scripts/yard.py build examples/demo/yard.json --simulate
python3 scripts/yard.py info examples/demo/yard.json
```

已接入本机的真实工程：

| 配置                             | 来源                                      | 用途                                                                                                         |
| -------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `examples/complex_soc/yard.json` | Yard 自检 fixture                         | APB、双 FIFO、packet FSM、函数、4 路 generate telemetry、中断和 SVA；用于复杂 hierarchy/trace/FST 联动测试   |
| `examples/spi/yard.json`         | `../pulpino__spi_master__ip_verification` | 原始 SPI RTL，5 万次 APB 写读检查，FST 性能与联动                                                            |
| `examples/uvm/yard.json`         | `../GettingVerilatorStartedWithUVM`       | 原始 UVM pipe `data0_test`，class/include 索引、interface 与 RTL 波形                                        |
| `examples/axi/yard.json`         | `../axi-matrix-accelerator`               | AXI-Lite wrapper 索引与已有 VCD                                                                              |

SPI/UVM 可用相同的 `build ... --simulate` 命令生成波形。依赖目录仍引用本机现有工程；没有把这些工程复制到 Yard，也没有修改它们。

## 导航和一致性

- hierarchy 表示 elaborated 设计，和 Surfer 中的 dumped scopes 分开。
- 源码、实例化位置和引用都来自 Verilator AST；同一模块有多个实例时保留独立上下文。
- 源码区单击标识符选中信号后，会按 Verilator 语义身份高亮当前文件中的声明和全部引用；双击直接跳到第一个 Driver。顶部 `Driver` / `Loads` 会把连续模块端口视为透明连接，进入父/子实例中的第一个实际驱动或读取语句，`↑` / `↓` 遍历其余位置。只要当前实例不是根层，`↑ 上层连接` 就保持可用：选中输入/输出端口时回到父实例中 `.port(actual_signal)` 的实际信号位置，未选信号或选中内部信号时回到当前实例的例化位置，并可继续逐层向上。点击带点状下划线的实例名可直接进入该实例与模块定义。TRACE sheet 用于展开完整依赖图、深度限制、环路和控制依赖。
- 从文件选择器浏览被多次实例化的源码时，可用上下文下拉框切换实例。
- “保存会话”保存实例、源码位置、波形列表、整数游标和 Surfer 视口。重开同一构建与同一波形时恢复；手动“加载 / 重载”清空旧波形行再重新绑定。
- SQLite 保存构建时源码，文件变更或删除后依然能查看快照，并提示变更。重新索引会检查源码、include 和嵌套 filelist 内容；失败编译不覆盖可用的旧索引。
- 通过 Yard 仿真生成的 FST 有 `.fst.yard.json` 记录构建和波形哈希。外部波形标为 `unverified`；旧构建/文件变化标为 `mismatch`，不会把路径匹配当成构建身份验证。
- 波形别名按具体层级路径保留；缺失、歧义和位宽不一致分别展示。转义名字保留结构化源码路径，并单独记录本地 Verilator `prettyName` 波形命名转换；发生碰撞时标为歧义。

追踪展示静态候选关系，保留 if/case、时钟/复位及切片/拼接表达式；函数和 task 提供调用点与定义往返导航。当前不推断某次跳变实际执行的语句。未 dump 的符号可以浏览源码，但不能添加不存在的波形。数组字段/动态对象的完整展开和逐 bit 连接追踪尚未实现。

静态追踪演示：打开 `examples/trace/yard.json`，选择顶层 `result`，点击 Drivers；深度设为 12 可追到顶层 `data`。选中 `trace_top.a.dout` 后可进入 `increment` 定义。真实 SPI 的 `spi_sdo0` 可以追到发送寄存器、FIFO 和 `PWDATA`。

## 验证

```sh
npm test
npx playwright install chromium
npm run test:e2e
npm run build
# M4 容量、后端延迟和 UI 帧预算：
npm run benchmark:m4
# macOS 独立包构建后：
python3 scripts/smoke-native.py
```

端到端测试加载真正的 Surfer WASM 和本地 Verilator 生成的 FST，并点击真实波形画布；不以假波形组件代替。测试会重置演示配置的会话文件。

SPI 波形性能对比：

```sh
# 构建 Surver 与独立波形统计工具
./scripts/build-native-tools.sh
# 已构建后的服务器：
vendor/surfer/target/release/surver --port 8911 --bind-address 127.0.0.1 --token yard-local examples/spi/.yard/run/wave.fst
# 在另一个终端（npm run dev 运行中）：
node scripts/benchmark.mjs
```

开发服务器的 `/surver` 代理解决本机跨域访问。Surver 性能对比已实现，桌面里直接打开远端 Surver URL 尚未作为产品功能交付。

完整计划见 [DEVELOPMENT_PLAN.md](DEVELOPMENT_PLAN.md)，当前验收证据见 [docs/IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md)。

## 目录与依赖边界

- `src/`: TypeScript UI、Monaco、导航与 Surfer adapter。
- `src-tauri/`: Rust 桌面宿主、异步进程桥接与本地文件协议。
- `scripts/yard.py`: Python 标准库实现的 Verilator JSON adapter 与 SQLite 索引服务；桌面发行包通过长驻的 PyInstaller sidecar 自包含分发，避免为每个源码查询重复解包启动。
- `scripts/trace_index.py`: 实例化静态依赖图、端口表达式、调用索引及有预算的查询。
- `integration/`、`patches/`: 固定版本的 Surfer 宿主脚本、锁文件与小补丁。
- `tools/wave-metrics/`: 基于 wellen 的独立波形统计工具。
- `tests/`: 真实 elaboration 回归及浏览器端到端测试。

Surfer 源码采用 EUPL-1.2，许可证随 WASM 资产保留。Monaco/Tauri 等依赖各保留原许可证。Yard 的项目级发行许可证尚未确定。
